import passport from "passport";
import { Strategy as LocalStrategy } from "passport-local";
import session from "express-session";
import type { Express, NextFunction, Request, Response, RequestHandler } from "express";
import connectPg from "connect-pg-simple";
import bcrypt from "bcryptjs";
import { ethers } from "ethers";
import rateLimit from "express-rate-limit";
import crypto from "crypto";
import { totp } from "./totp";
import { pool } from "./db";
import { storage } from "./storage";
import { sendPasswordResetEmail, sendEmailVerification } from "./email";
import { sendWhatsAppMessage } from "./whatsapp";
import { verifyCaptcha, generateChallenge, captchaMode, onFallbackAttempt, fallbackAttemptLog } from "./captcha";
import { recordAlertSignal, alertConfig, alertLog } from "./captchaAlerts";
import {
  getCaptchaSettings, getCaptchaSettingsDefaults, updateCaptchaSettings, resetCaptchaSettings,
  recordAttackSignal, setManualAttackMode, attackState, isFallbackAllowed,
} from "./captchaSettings";
import { hasAdminRole } from "./roles";
import { securityEventSummaries } from './securityEventSummaries';
import { toSafeAuthUser } from "./authUser";
const pgPool = pool;

// ── WhatsApp OTP store (in-memory, short-lived) ───────────────────────────────
interface WaOtpEntry { otp: string; userId: string; expiresAt: number; }
const waOtpStore = new Map<string, WaOtpEntry>(); // key = username (lowercased)
type CaptchaMonitorEvent = 'html_response' | 'retry' | 'fallback_activated' | 'recovered' | 'captcha_failed' | 'blocked_login';
type CaptchaMonitorEntry = {
  requestId: string;
  event: CaptchaMonitorEvent;
  at: string;
  ip: string;
  challengeId?: string;
  details?: Record<string, unknown>;
};
const BUCKET_MS = 60_000;
const BUCKET_RETENTION = 180; // 3 hours of 1-minute buckets
const captchaMonitor = {
  startedAt: new Date().toISOString(),
  counts: {} as Record<CaptchaMonitorEvent, number>,
  recent: [] as CaptchaMonitorEntry[],
  buckets: [] as Array<{ t: number } & Partial<Record<CaptchaMonitorEvent, number>>>,
};

function bucketFor(now: number) {
  const t = Math.floor(now / BUCKET_MS) * BUCKET_MS;
  let bucket = captchaMonitor.buckets[captchaMonitor.buckets.length - 1];
  if (!bucket || bucket.t !== t) {
    bucket = { t };
    captchaMonitor.buckets.push(bucket);
    if (captchaMonitor.buckets.length > BUCKET_RETENTION) captchaMonitor.buckets.shift();
  }
  return bucket;
}

function recordCaptchaMonitorEvent(event: CaptchaMonitorEvent, ip: string, details?: Record<string, unknown>) {
  const now = Date.now();
  captchaMonitor.counts[event] = (captchaMonitor.counts[event] ?? 0) + 1;
  const bucket = bucketFor(now);
  bucket[event] = (bucket[event] ?? 0) + 1;
  const requestId = crypto.randomBytes(8).toString('hex');
  const challengeId = typeof details?.challengeId === 'string' ? (details.challengeId as string) : undefined;
  captchaMonitor.recent.unshift({ requestId, event, at: new Date(now).toISOString(), ip, challengeId, details });
  captchaMonitor.recent = captchaMonitor.recent.slice(0, 200);
  if (event === 'html_response' || event === 'fallback_activated' || event === 'blocked_login') {
    console.warn(`[captcha-monitor] ${event} req=${requestId} ip=${ip}`, details ?? {});
  }
  if (event === 'html_response' || event === 'blocked_login' || event === 'captcha_failed' || event === 'retry') {
    void recordAlertSignal(event, { ip, requestId, challengeId, ...(details ?? {}) });
    // Feed the attack detector — it can auto-disable the offline fallback.
    recordAttackSignal();
  }
  return requestId;
}

// Fallback-challenge attempts (by challenge ID) feed the same monitor stream.
onFallbackAttempt((attempt) => {
  if (attempt.outcome === 'accepted') return;
  recordCaptchaMonitorEvent('captcha_failed', 'server', {
    source: 'fallback',
    challengeId: attempt.challengeId,
    outcome: attempt.outcome,
  });
});

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of waOtpStore) if (v.expiresAt < now) waOtpStore.delete(k);
}, 60_000);

// Auth endpoints: 20 attempts per 15 min per IP.
// Admin/founder accounts are meant to be exempt from lockouts/bans (see
// isPrivilegedUsername in security.ts), but that exemption only ran *inside*
// the route handlers — this limiter sits in front of them and was blocking
// privileged users with a blunt 429 before their exemption ever got checked.
// Skip the count entirely for privileged usernames/wallets so admin/founder
// never stall here, no matter how many legitimate attempts they make.
async function isPrivilegedAuthRequest(req: Request): Promise<boolean> {
  try {
    const { isPrivilegedUsername, isPrivilegedWallet } = await import("./security");
    const username = req.body?.username ?? req.body?.email;
    if (username && (await isPrivilegedUsername(String(username)).catch(() => false))) return true;
    const address = req.body?.address ?? req.query?.address;
    if (address && (await isPrivilegedWallet(String(address)).catch(() => false))) return true;
  } catch {
    // Best-effort side effects must not block the primary authentication response.
  }
  return false;
}
const authLimiter = rateLimit({
  windowMs: 15 * 60_000, max: 20, standardHeaders: true, legacyHeaders: false,
  message: { error: "Too many requests, please try again later." },
  skip: (req) => isPrivilegedAuthRequest(req),
});
// TOTP / backup-code verify: tighter (10 per 15 min) — brute-force protection
const totpLimiter = rateLimit({ windowMs: 15 * 60_000, max: 10, standardHeaders: true, legacyHeaders: false, message: { error: "Too many 2FA attempts. Please wait 15 minutes." } });
// Password-reset confirm: even tighter (5 per 30 min) — token enumeration protection
const resetConfirmLimiter = rateLimit({ windowMs: 30 * 60_000, max: 5, standardHeaders: true, legacyHeaders: false, message: { error: "Too many reset attempts. Please wait 30 minutes." } });

function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (!req.isAuthenticated()) return res.status(401).json({ error: "Unauthorized" });
  next();
}

export function getSession(): RequestHandler {
  const PgSession = connectPg(session);
  const secret = process.env.SESSION_SECRET ?? "chaincore-secret-" + (process.env.REPL_ID ?? "local");
  // Each middleware needs its own store instance: express-session attaches its
  // cookie settings to store.generate, which is used on login (regenerate).
  const base = () => ({ store: new PgSession({ pool, createTableIfMissing: true }), secret, resave: false, saveUninitialized: false, proxy: true });
  const maxAge = 7 * 24 * 60 * 60 * 1000;

  // HTTPS (preview iframe, production behind a TLS proxy): the app is often
  // embedded cross-site, so the cookie must be Secure + SameSite=None or the
  // browser drops it and the user bounces back to the login page.
  const secureSession = session({
    ...base(),
    cookie: { httpOnly: true, secure: true, sameSite: "none", maxAge },
  });
  // Plain HTTP (local dev): browsers reject SameSite=None without Secure.
  const plainSession = session({
    ...base(),
    cookie: { httpOnly: true, secure: false, sameSite: "lax", maxAge },
  });

  return (req, res, next) => {
    const proto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim();
    const isHttps = req.secure || proto === "https";
    return (isHttps ? secureSession : plainSession)(req, res, next);
  };
}

export async function setupAuth(app: Express): Promise<void> {
  // trust proxy is already set in index.ts before middleware — do not set again here
  app.use(getSession());
  app.use(passport.initialize());
  app.use(passport.session());

  // ── Local (username + password) strategy ───────────────────────────────────
  passport.use(new LocalStrategy(
    { usernameField: "username", passwordField: "password" },
    async (username, password, done) => {
      try {
        const user = await storage.getUserByUsernameOrEmail(username.trim().toLowerCase());
        if (!user) return done(null, false, { message: "Invalid username or password" });
        if (!user.passwordHash) return done(null, false, { message: "Invalid username or password" });
        const ok = await bcrypt.compare(password, user.passwordHash);
        if (!ok) return done(null, false, { message: "Invalid username or password" });
        return done(null, user);
      } catch (err) {
        return done(err);
      }
    }
  ));

  passport.serializeUser((user: any, done) => done(null, user.id));
  passport.deserializeUser(async (id: string, done) => {
    try {
      const user = await storage.getUser(id);
      done(null, user ?? false);
    } catch (err) {
      done(err);
    }
  });

  // ── Captcha challenge endpoint ─────────────────────────────────────────────
  // GET /api/auth/captcha → { challengeId, question, mode }
  // Called by the frontend CaptchaWidget to get a fresh math challenge.
  // Returns the current mode so the frontend can confirm which widget to show.
  app.get("/api/auth/captcha", (req, res) => {
    const mode = captchaMode();
    if (mode === 'hcaptcha') {
      // hCaptcha mode: challenges are issued client-side; nothing to generate here
      return res.json({ mode: 'hcaptcha' });
    }
    const { challengeId, question } = generateChallenge();
    res.json({ mode: 'math', challengeId, question, fallbackAllowed: isFallbackAllowed() });
  });

  app.get("/api/auth/captcha/health", (_req, res) => {
    const mode = captchaMode();
    res.json({
      ok: true,
      service: 'captcha',
      mode,
      contentType: 'application/json',
      serverVerification: true,
      fallbackAllowed: isFallbackAllowed(),
      attack: attackState(),
      checkedAt: new Date().toISOString(),
    });
  });

  // ── Runtime security-check settings (admin/founder only) ───────────────────
  const requireCaptchaAdmin = async (req: any, res: any): Promise<boolean> => {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return false;
    }
    let roles: Array<{ role: string }>;
    try {
      // Auth routes are registered before the admin routes' role-enrichment
      // middleware, so the Passport session may not contain roles. The
      // user_roles table is the source of truth for current privileges.
      const result = await pgPool.query<{ role: string }>(
        `SELECT role FROM user_roles WHERE user_id = $1`,
        [userId],
      );
      roles = result.rows;
    } catch (error: any) {
      console.error('[auth] Could not verify captcha-admin role:', error?.message ?? error);
      res.status(503).json({ error: 'Could not verify admin access. Please retry.' });
      return false;
    }
    if (!hasAdminRole(roles)) {
      res.status(403).json({ error: 'Admin access required' });
      return false;
    }
    return true;
  };

  app.get("/api/auth/captcha/settings", requireAuth, async (req: any, res) => {
    if (!await requireCaptchaAdmin(req, res)) return;
    res.json({
      settings: getCaptchaSettings(),
      aiSummaries: await securityEventSummaries.snapshot(),
      defaults: getCaptchaSettingsDefaults(),
      attack: attackState(),
      fallbackAllowed: isFallbackAllowed(),
    });
  });

  app.put("/api/auth/captcha/settings", requireAuth, async (req: any, res) => {
    if (!await requireCaptchaAdmin(req, res)) return;
    const settings = updateCaptchaSettings(req.body ?? {});
    res.json({ ok: true, settings, attack: attackState(), fallbackAllowed: isFallbackAllowed() });
  });

  app.post("/api/auth/captcha/settings/reset", requireAuth, async (req: any, res) => {
    if (!await requireCaptchaAdmin(req, res)) return;
    res.json({ ok: true, settings: resetCaptchaSettings(), attack: attackState(), fallbackAllowed: isFallbackAllowed() });
  });

  // Manual attack-mode override: { minutes: number } (0 clears it)
  app.post("/api/auth/captcha/attack-mode", requireAuth, async (req: any, res) => {
    if (!await requireCaptchaAdmin(req, res)) return;
    const minutes = Number(req.body?.minutes ?? 0);
    const state = setManualAttackMode(Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : 0);
    res.json({ ok: true, attack: state, fallbackAllowed: isFallbackAllowed() });
  });

  app.post("/api/auth/captcha/events", authLimiter, (req: any, res) => {
    const allowed = new Set<CaptchaMonitorEvent>(['html_response', 'retry', 'fallback_activated', 'recovered', 'blocked_login']);
    const event = String(req.body?.event ?? '') as CaptchaMonitorEvent;
    if (!allowed.has(event)) return res.status(400).json({ error: 'Unknown monitoring event' });
    const ip = String(req.ip ?? req.socket?.remoteAddress ?? 'unknown');
    const details = req.body?.details && typeof req.body.details === 'object' ? req.body.details : undefined;
    const requestId = recordCaptchaMonitorEvent(event, ip, details);
    res.status(202).json({ ok: true, requestId });
  });


  app.get("/api/auth/captcha/monitor", requireAuth, async (req: any, res) => {
    if (!await requireCaptchaAdmin(req, res)) return;
    const failures = (captchaMonitor.counts.html_response ?? 0) + (captchaMonitor.counts.fallback_activated ?? 0);
    const requestId = typeof req.query.requestId === 'string' ? req.query.requestId : null;
    res.json({
      status: failures > 0 ? 'degraded' : 'healthy',
      alerts: { config: alertConfig(), recent: alertLog.slice(0, 20) },
      fallbackAttempts: fallbackAttemptLog.slice(0, 50),
      fallbackAllowed: isFallbackAllowed(),
      attack: attackState(),
      settings: getCaptchaSettings(),
      drilldown: requestId ? captchaMonitor.recent.find(e => e.requestId === requestId) ?? null : undefined,
      ...captchaMonitor,
    });
  });


  app.post('/api/auth/captcha/summaries', requireAuth, async (req: any, res) => {
    if (!await requireCaptchaAdmin(req, res)) return;
    const origin = req.get('origin');
    if (origin && origin !== `${req.protocol}://${req.get('host')}`) return res.status(403).json({ error: 'Same-origin requests required.' });
    const started = await securityEventSummaries.start(captchaMonitor.recent);
    res.status(started ? 202 : 200).json(await securityEventSummaries.snapshot());
  });

  // ── Register ───────────────────────────────────────────────────────────────
  app.post("/api/auth/register", authLimiter, async (req, res) => {
    try {
      // Verify captcha FIRST — before doing any DB work
      const captchaResult = await verifyCaptcha(req.body ?? {}, req.ip);
      if (!captchaResult.ok) {
        recordCaptchaMonitorEvent('captcha_failed', String(req.ip ?? 'unknown'), { username: req.body?.username, challengeId: req.body?.challengeId, route: 'register' });
        return res.status(400).json({ error: captchaResult.error, code: "CAPTCHA_FAILED" });
      }

      const { username, password, email, phone } = req.body ?? {};
      if (!username || !password) return res.status(400).json({ error: "Username and password required" });
      if (String(password).length < 6) return res.status(400).json({ error: "Password must be at least 6 characters" });

      const slug = String(username).trim().toLowerCase();
      const existing = await storage.getUserByUsername(slug);
      if (existing) return res.status(409).json({ error: "Username already taken" });

      const passwordHash = await bcrypt.hash(password, 12);
      const user = await storage.createLocalUser({ username: slug, passwordHash, email: email ?? null });

      // Save optional phone number
      if (phone) {
        await pgPool.query(
          `UPDATE users SET phone=$1 WHERE id=$2`,
          [String(phone).trim(), user.id]
        ).catch(() => {});
        // Also store in profile metadata for WhatsApp use
        await pgPool.query(
          `UPDATE profiles SET metadata = jsonb_set(COALESCE(metadata,'{}'), '{phone}', $1::jsonb) WHERE user_id=$2`,
          [JSON.stringify(String(phone).trim()), user.id]
        ).catch(() => {});
      }

      // Generate email verification token (stored; actual email delivery requires SMTP configuration)
      if (email) {
        const token = crypto.randomBytes(32).toString('hex');
        await pgPool.query(
          `INSERT INTO email_verification_tokens (user_id, token) VALUES ($1, $2)`,
          [user.id, token]
        ).catch(() => {});
        sendEmailVerification(email, token).catch(() => {});
        console.log('[email-verify] Verification email queued');
      }

      await new Promise<void>((resolve, reject) =>
        req.login(user, (err) => (err ? reject(err) : resolve()))
      );
      res.json({ ok: true, email_verification: email ? 'pending' : 'not_required' });
    } catch (err: any) {
      console.error("Register error:", err.message);
      res.status(500).json({ error: "Registration failed" });
    }
  });

  // ── Email Verification ─────────────────────────────────────────────────────
  app.post("/api/auth/verify-email", authLimiter, async (req, res) => {
    try {
      const { token } = req.body;
      if (!token) return res.status(400).json({ error: "token required" });
      const row = (await pgPool.query(
        `SELECT * FROM email_verification_tokens WHERE token=$1 AND used_at IS NULL AND expires_at > NOW() LIMIT 1`,
        [token]
      ).catch(() => ({ rows: [] }))).rows[0];
      if (!row) return res.status(400).json({ error: "Invalid or expired token" });
      await pgPool.query(`UPDATE email_verification_tokens SET used_at=NOW() WHERE id=$1`, [row.id]);
      await pgPool.query(`UPDATE profiles SET email_verified=TRUE WHERE id=$1`, [row.user_id]).catch(() => {});
      res.json({ ok: true, message: "Email verified successfully" });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/auth/resend-verification", authLimiter, requireAuth, async (req, res) => {
    try {
      const user = req.user as any;
      if (!user.email) return res.status(400).json({ error: "No email on account" });
      const token = crypto.randomBytes(32).toString('hex');
      await pgPool.query(
        `INSERT INTO email_verification_tokens (user_id, token) VALUES ($1, $2)
         ON CONFLICT DO NOTHING`,
        [user.id, token]
      ).catch(() => {});
      sendEmailVerification(user.email, token).catch(() => {});
      console.log('[email-verify] Replacement verification email queued');
      res.json({ ok: true, message: "Verification email sent" });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Login (username + password) ────────────────────────────────────────────
  app.post("/api/auth/login", authLimiter, async (req, res, next) => {
    const {
      getClientIp, isIpBannedCached, recordLoginFailure, clearLoginFailures, isPrivilegedUsername,
      checkLockout, recordLockoutFailure, clearLockout,
    } = await import("./security");
    const ip = getClientIp(req);
    const submittedUsername = String(req.body?.username ?? "").toLowerCase();

    // Privileged operators (admin/founder) are exempt from IP bans on the login
    // endpoint so they always retain the wallet-signature fallback path.
    const privileged = submittedUsername ? await isPrivilegedUsername(submittedUsername).catch(() => false) : false;

    // Fast pre-check (uses 30s cache primed by ipBanGate on the same request)
    if (!privileged && isIpBannedCached(ip)) {
      recordCaptchaMonitorEvent('blocked_login', ip, { reason: 'ip_banned' });
      return res.status(403).json({ error: "Your IP address has been banned from this service.", code: "IP_BANNED", ip });
    }

    // Progressive per-account lockout check (1 min → ... → 24h, admin-configurable).
    if (!privileged && submittedUsername) {
      const lock = await checkLockout(submittedUsername).catch(() => ({ locked: false, lockedUntil: null, redirectUrl: null }));
      if (lock.locked) {
        return res.status(429).json({
          error: "Too many failed attempts. This account is temporarily locked.",
          code: "LOGIN_LOCKED",
          lockedUntil: lock.lockedUntil,
          redirectUrl: lock.redirectUrl,
        });
      }
    }

    // Verify captcha AFTER IP ban + lockout checks (banned IPs get rejected before
    // we waste a challenge), but BEFORE hitting the password-verification logic.
    // Privileged users (admin/founder) bypass captcha so they can always get in.
    if (!privileged) {
      const captchaResult = await verifyCaptcha(req.body ?? {}, ip);
      if (!captchaResult.ok) {
        recordCaptchaMonitorEvent('captcha_failed', ip, { challengeId: req.body?.challengeId, route: 'login' });
        return res.status(400).json({ error: captchaResult.error, code: "CAPTCHA_FAILED" });
      }
    }

    passport.authenticate("local", async (err: any, user: any, info: any) => {
      if (err) return res.status(500).json({ error: "Login error" });
      if (!user) {
        const { autoBanned, shortCount, redirectUrl, privileged: privilegedFail } = await recordLoginFailure(
          ip, submittedUsername
        ).catch(() => ({ autoBanned: false, shortCount: 0, redirectUrl: null as string | null, privileged: false }));

        // Privileged operator: never ban, always offer wallet fallback.
        if (privilegedFail) {
          return res.status(401).json({
            error: "Invalid credentials. Use your registered wallet to sign in instead — admin/founder accounts cannot be locked out.",
            code: "USE_WALLET_FALLBACK",
            useWalletFallback: true,
          });
        }

        if (autoBanned) {
          return res.status(403).json({ error: "Too many failed login attempts — your IP has been banned for 24 hours.", code: "IP_AUTO_BANNED", ip });
        }
        if (redirectUrl) {
          return res.status(429).json({
            error: "Too many failed attempts from this IP. Redirecting…",
            code: "HONEYPOT_REDIRECT",
            redirectUrl,
            ip,
          });
        }

        // Escalating account lockout — 1st wrong password locks briefly, each
        // further failure (this session or a later one) escalates the timeout.
        if (submittedUsername) {
          const lockResult = await recordLockoutFailure(submittedUsername).catch(() => null);
          if (lockResult?.locked) {
            return res.status(429).json({
              error: "Incorrect credentials. This account is now temporarily locked.",
              code: "LOGIN_LOCKED",
              lockedUntil: lockResult.lockedUntil,
              redirectUrl: lockResult.redirectUrl,
              strikes: lockResult.strikes,
            });
          }
        }

        const warn = shortCount >= 1
          ? ` (Warning: ${shortCount}/3 failed attempts in 30s — you will be blocked if you continue.)`
          : "";
        return res.status(401).json({ error: (info?.message ?? "Invalid credentials") + warn, shortCount });
      }

      req.login(user, async (loginErr) => {
        if (loginErr) return res.status(500).json({ error: "Session error" });
        (req.session as any).ua = req.headers['user-agent']?.slice(0, 200) ?? 'Unknown';
        (req.session as any).ip = ip;
        (req.session as any).loginAt = new Date().toISOString();
        // Persist last-login IP on the user row
        try {
          await pgPool.query(
            `UPDATE users SET last_login_ip=$1, last_login_at=NOW() WHERE id=$2`,
            [ip, user.id]
          );
        } catch {
    // Best-effort side effects must not block the primary authentication response.
  }
        clearLoginFailures(ip).catch(() => {});
        // Trust this IP for the session and remove any prior auto-ban so the user
        // isn't blocked mid-session (e.g. after prior failed attempts from same IP).
        try {
          const { removeIpBan, addIpToWhitelist } = await import("./security");
          await removeIpBan(ip).catch(() => {});
          // Auto-whitelist this IP on every successful login (admin/founder/regular
          // users alike) — future requests from it bypass block/ban enforcement,
          // but activity is still monitored (last_seen_at keeps updating).
          const roles = Array.isArray(user.roles) ? user.roles.join(",") : (user.role ?? null);
          await addIpToWhitelist(ip, { userId: user.id, username: user.username ?? user.email, role: roles }).catch(() => {});
        } catch {
    // Best-effort side effects must not block the primary authentication response.
  }
        clearLockout(submittedUsername).catch(() => {});
        // Audit log
        try {
          await storage.insertAuditLog({
            userId: user.id, userEmail: user.email ?? null,
            action: "login", category: "auth",
            targetType: "user", targetId: user.id,
            details: { username: user.username, ua: req.headers['user-agent'] } as any,
            ipAddress: ip,
          } as any);
        } catch {
    // Best-effort side effects must not block the primary authentication response.
  }
        res.json({ ok: true });
        try {
          const { broadcastActivity } = await import('./activityFeed');
          broadcastActivity({ type: 'login', title: 'User Login', detail: `${user.username ?? user.email ?? 'unknown'} signed in`, user: user.username ?? user.email, ip });
        } catch {
    // Best-effort side effects must not block the primary authentication response.
  }
      });
    })(req, res, next);
  });

  // ── Web3: get nonce for a wallet address ───────────────────────────────────
  app.get("/api/auth/nonce", authLimiter, async (req, res) => {
    try {
      const { issueNonce } = await import("./nonceGuard");
      const { CHALLENGE_MESSAGE } = await import("./walletChallenge");
      const address = String(req.query.address ?? "").toLowerCase();
      if (!address || !address.startsWith("0x")) return res.status(400).json({ error: "address required" });
      const requestedPurpose = String(req.query.purpose ?? "login");
      if (!["login", "password-reset", "wallet-link"].includes(requestedPurpose)) {
        return res.status(400).json({ error: "Unsupported wallet challenge purpose" });
      }
      const purpose = requestedPurpose as "login" | "password-reset" | "wallet-link";
      const nonce = crypto.randomBytes(24).toString("hex") + Date.now().toString(36);
      await storage.setUserNonce(address, nonce);
      issueNonce(address, nonce);
      res.json({ nonce, message: CHALLENGE_MESSAGE(nonce, purpose) });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Web3: verify signature and log in ─────────────────────────────────────
  app.post("/api/auth/web3", authLimiter, async (req, res) => {
    try {
      const { verifyWalletChallenge } = await import("./walletChallenge");
      const { address, signature } = req.body ?? {};
      const result = await verifyWalletChallenge(address, signature, storage, "login");
      if (result.ok === false) return res.status(result.status).json({ error: result.error, code: result.code });
      const addr = result.address;

      // Get or create user for this wallet
      let user = await storage.getUserByWallet(addr);
      if (!user) {
        user = await storage.createWalletUser(addr);
      }

      // Admin/founder wallet self-recovery: signature-verified privileged
      // operators automatically clear their IP ban + failed-attempt history so
      // they can never lock themselves out of their own network.
      try {
        const { isPrivilegedWallet, removeIpBan, clearLoginFailures, getClientIp } = await import("./security");
        if (await isPrivilegedWallet(addr)) {
          const ip = getClientIp(req);
          await removeIpBan(ip).catch(() => {});
          await clearLoginFailures(ip).catch(() => {});
          console.log(`[auth] Privileged wallet ${addr} signed in — cleared bans/failures for ${ip}`);
        }
      } catch {
    // Best-effort side effects must not block the primary authentication response.
  }
      const privilegedRole = addr === (process.env.FOUNDER_WALLET_ADDRESS ?? process.env.FOUNDER_WALLET ?? "0x6422d12bfaddee5142bfad21b3006a74d09017b1").toLowerCase()
        ? "founder" : undefined;

      // Immediately ensure admin+founder roles for the founder wallet on every login.
      // This fixes the "shows as regular user" bug on fresh deploys where the
      // user_roles row may not have been seeded yet for this wallet account.
      const founderWallet = (
        process.env.FOUNDER_WALLET_ADDRESS ?? process.env.FOUNDER_WALLET ?? "0x6422d12bfaddee5142bfad21b3006a74d09017b1"
      ).toLowerCase();
      if (addr === founderWallet) {
        for (const role of ["user", "admin", "founder"]) {
          await pgPool.query(
            `INSERT INTO user_roles (id, user_id, role)
             VALUES (gen_random_uuid(), $1, $2)
             ON CONFLICT DO NOTHING`,
            [user.id, role]
          ).catch(() => {});
        }
        console.log(`[auth] Founder wallet login — roles ensured for ${user.id}`);
      }

      await new Promise<void>((resolve, reject) =>
        req.login(user, (err) => (err ? reject(err) : resolve()))
      );
      // Capture client IP consistently (X-Forwarded-For via trusted-proxy allowlist).
      const { getClientIp: _getIp, removeIpBan: _removeBan, clearLoginFailures: _clearFails } = await import("./security");
      const clientIp = _getIp(req);
      (req.session as any).ua = req.headers['user-agent']?.slice(0, 200) ?? 'Unknown';
      (req.session as any).ip = clientIp;
      (req.session as any).loginAt = new Date().toISOString();
      // Persist last-login IP + trust this IP for the session (same as password login).
      try {
        await pgPool.query(
          `UPDATE users SET last_login_ip=$1, last_login_at=NOW() WHERE id=$2`,
          [clientIp, user.id]
        );
      } catch {
    // Best-effort side effects must not block the primary authentication response.
  }
      _clearFails(clientIp).catch(() => {});
      _removeBan(clientIp).catch(() => {});
      try {
        const { addIpToWhitelist } = await import("./security");
        await addIpToWhitelist(clientIp, { userId: user.id, username: user.username ?? addr, role: privilegedRole }).catch(() => {});
      } catch {
    // Best-effort side effects must not block the primary authentication response.
  }
      res.json({ ok: true });
      try {
        const { broadcastActivity } = await import('./activityFeed');
        const shortAddr = `${addr.slice(0, 6)}…${addr.slice(-4)}`;
        broadcastActivity({ type: 'login', title: 'Web3 Login', detail: `${shortAddr} connected`, user: shortAddr, ip: clientIp });
      } catch {
    // Best-effort side effects must not block the primary authentication response.
  }
    } catch (err: any) {
      console.error("Web3 auth error:", err.message);
      res.status(500).json({ error: "Web3 authentication failed" });
    }
  });

  // ── Web3: link a wallet after proving ownership ────────────────────────────
  app.post("/api/auth/link-wallet", authLimiter, async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ error: "Unauthorized" });
    const { address, signature } = req.body ?? {};
    const user = req.user as any;
    const { verifyWalletChallenge } = await import("./walletChallenge");
    const result = await verifyWalletChallenge(address, signature, storage, "wallet-link");
    if (result.ok === false) return res.status(result.status).json({ error: result.error, code: result.code });

    const client = await pgPool.connect();
    try {
      await client.query("BEGIN");

      const directOwner = await client.query(
        `SELECT id FROM users WHERE LOWER(wallet_address) = $1 LIMIT 1 FOR UPDATE`,
        [result.address],
      );
      if (directOwner.rows[0] && directOwner.rows[0].id !== user.id) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "This wallet is already associated with another account" });
      }

      const verifiedOwner = await client.query(
        `SELECT user_id FROM wallets
         WHERE LOWER(address) = $1 AND auth_verified_at IS NOT NULL
         LIMIT 1 FOR UPDATE`,
        [result.address],
      );
      if (verifiedOwner.rows[0] && verifiedOwner.rows[0].user_id !== user.id) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "This wallet is already associated with another account" });
      }

      if (!verifiedOwner.rows[0]) {
        const existingWallet = await client.query(
          `SELECT id FROM wallets
           WHERE user_id = $1 AND LOWER(address) = $2
           ORDER BY created_at ASC
           LIMIT 1 FOR UPDATE`,
          [user.id, result.address],
        );
        if (existingWallet.rows[0]) {
          await client.query(
            `UPDATE wallets SET auth_verified_at = NOW() WHERE id = $1`,
            [existingWallet.rows[0].id],
          );
        } else {
          await client.query(
            `INSERT INTO wallets (user_id, address, encrypted_seed, pin_hash, auth_verified_at)
             VALUES ($1, $2, '', '', NOW())`,
            [user.id, result.address],
          );
        }
      }

      await client.query("COMMIT");
      return res.json({ ok: true, address: result.address });
    } catch (err: any) {
      await client.query("ROLLBACK").catch(() => {});
      if (err.code === "23505") {
        return res.status(409).json({ error: "This wallet is already associated with another account" });
      }
      console.error("Wallet link verification error:", err.message);
      return res.status(500).json({ error: "Wallet could not be linked" });
    } finally {
      client.release();
    }
  });

  // ── Change password (authenticated) ───────────────────────────────────────
  app.post("/api/auth/change-password", authLimiter, async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ error: "Unauthorized" });
    const user = req.user as any;
    const { currentPassword, newPassword } = req.body ?? {};
    if (!newPassword) return res.status(400).json({ error: "newPassword required" });
    if (String(newPassword).length < 6) return res.status(400).json({ error: "New password must be at least 6 characters" });
    try {
      const dbUser = await storage.getUser(user.id);
      // Wallet-only users have no existing password — skip the current-password check
      if (dbUser?.passwordHash) {
        if (!currentPassword) return res.status(400).json({ error: "currentPassword required" });
        const ok = await bcrypt.compare(currentPassword, dbUser.passwordHash);
        if (!ok) return res.status(401).json({ error: "Current password is incorrect" });
      }
      const hash = await bcrypt.hash(newPassword, 12);
      await storage.updateUserPassword(user.id, hash);
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Password reset: request token ─────────────────────────────────────────
  // Requires the email address registered to the account — username alone is NOT accepted.
  // Token is NEVER returned in the API response; it is sent only to the registered inbox.
  // If SMTP is not configured, the token is printed to server stdout only (owner access).
  app.post("/api/auth/reset-password/request", authLimiter, async (req, res) => {
    try {
      const { email } = req.body ?? {};
      if (!email) return res.status(400).json({ error: "email required" });
      const emailNorm = String(email).trim().toLowerCase();

      // Look up user by email
      const rows = await pgPool.query(`SELECT * FROM users WHERE LOWER(email) = $1 LIMIT 1`, [emailNorm]);
      const user = rows.rows[0];

      // Always return the same response — never reveal whether the email is registered
      const safeReply = { ok: true, message: "If that email is registered, a reset link has been sent to your inbox." };

      if (!user) return res.json(safeReply);
      if (!user.email) return res.json(safeReply);

      // If SMTP is not configured: generate a token, log it server-side, and tell the
      // user to paste it manually. Admin can retrieve it from the workflow console.
      if (!process.env.SMTP_HOST) {
        const token = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
        const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
        await storage.createPasswordResetToken(user.id, token, expiresAt);
        console.warn(`\n[PASSWORD RESET TOKEN] username=${user.username} expires=${expiresAt.toISOString()}\ntoken=${token}\n`);
        return res.json({ ok: true, noSmtp: true, message: "Email is not configured on this server. Your reset token has been printed to the server console. Paste it in the field below." });
      }

      const token = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
      await storage.createPasswordResetToken(user.id, token, expiresAt);
      await sendPasswordResetEmail(user.email, token).catch((e: any) => {
        console.error("[PASSWORD RESET] Failed to send email:", e.message);
      });

      res.json(safeReply);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Password reset: confirm with token ────────────────────────────────────
  // If the account has 2FA enabled, a valid TOTP code OR backup code is also required.
  app.post("/api/auth/reset-password/confirm", resetConfirmLimiter, async (req, res) => {
    try {
      const { token, newPassword, totpCode } = req.body ?? {};
      if (!token || !newPassword) return res.status(400).json({ error: "token and newPassword required" });
      if (String(newPassword).length < 8) return res.status(400).json({ error: "Password must be at least 8 characters" });

      const row = await storage.getPasswordResetToken(String(token));
      if (!row) return res.status(400).json({ error: "Invalid or expired reset link" });
      if (row.usedAt) return res.status(400).json({ error: "This reset link has already been used" });
      if (new Date(row.expiresAt) < new Date()) return res.status(400).json({ error: "Reset link expired — please request a new one" });

      // Fetch the user to check 2FA status
      const userRow = await pgPool.query(`SELECT totp_secret, totp_enabled, totp_backup_codes FROM users WHERE id = $1`, [row.userId]);
      const u = userRow.rows[0];
      if (u?.totp_enabled && u?.totp_secret) {
        if (!totpCode) return res.status(403).json({ error: "This account has 2FA enabled. Provide your authenticator code to continue.", requires2fa: true });
        // Try TOTP code first
        const valid = totp.verify({ secret: u.totp_secret, token: String(totpCode) });
        if (!valid) {
          // Try backup codes
          let codes: string[] = [];
          try { codes = JSON.parse(u.totp_backup_codes || "[]"); } catch {
    // Best-effort side effects must not block the primary authentication response.
  }
          const codeHash = crypto.createHash("sha256").update(String(totpCode).toUpperCase().trim()).digest("hex");
          const idx = codes.indexOf(codeHash);
          if (idx === -1) return res.status(403).json({ error: "Invalid authenticator code or backup code" });
          codes.splice(idx, 1);
          await pgPool.query(`UPDATE users SET totp_backup_codes = $1 WHERE id = $2`, [JSON.stringify(codes), row.userId]);
        }
      }

      const hash = await bcrypt.hash(newPassword, 12);
      await storage.updateUserPassword(row.userId, hash);
      await storage.markPasswordResetTokenUsed(String(token));
      res.json({ ok: true, message: "Password updated successfully" });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Password reset: via wallet signature ──────────────────────────────────
  // Flow: 1) GET /api/auth/nonce?address=0x...  2) user signs nonce  3) POST here → get reset token
  app.post("/api/auth/reset-password/wallet", authLimiter, async (req, res) => {
    try {
      const { verifyWalletChallenge } = await import("./walletChallenge");
      const { address, signature } = req.body ?? {};
      const result = await verifyWalletChallenge(address, signature, storage, "password-reset");
      if (result.ok === false) return res.status(result.status).json({ error: result.error, code: result.code });
      const addr = result.address;

      // Find account linked to this wallet
      const user = await storage.getUserByWallet(addr);
      if (!user) return res.status(404).json({ error: "No account is linked to this verified wallet. Sign in and link the wallet first, or use another reset method." });
      // Wallet-only accounts (no passwordHash) are allowed through — they use this flow to SET a password for the first time.

      // Generate reset token (same flow as username reset)
      const token = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
      await storage.createPasswordResetToken(user.id, token, expiresAt);

      res.json({ ok: true, token, username: user.username, expiresAt, message: "Wallet verified — use the token to set your new password." });
    } catch (err: any) {
      console.error("Wallet password reset error:", err.message);
      res.status(500).json({ error: "Wallet verification failed" });
    }
  });

  // ── Password reset: send OTP via WhatsApp ─────────────────────────────────
  // Takes { username }. Looks up user's whatsapp_number from profile metadata.
  // Sends a 6-digit OTP. Valid for 10 minutes.
  app.post("/api/auth/reset-password/whatsapp", authLimiter, async (req, res) => {
    try {
      const { username } = req.body ?? {};
      if (!username) return res.status(400).json({ error: "username required" });
      const slug = String(username).trim().toLowerCase();

      const user = await storage.getUserByUsername(slug);
      if (!user) return res.status(404).json({ error: "Username not found." });

      // Get WhatsApp number from profile metadata
      const rows = await pgPool.query(`SELECT metadata FROM profiles WHERE user_id = $1`, [user.id]);
      const meta = rows.rows[0]?.metadata ?? {};
      const phone = meta.whatsapp_number ?? meta.phone ?? "";
      if (!phone) return res.status(400).json({ error: "No WhatsApp number is linked to this account. Add your number in Profile → Settings first, or use the Wallet reset method." });

      // Generate 6-digit OTP
      const otp = String(Math.floor(100000 + Math.random() * 900000));
      waOtpStore.set(slug, { otp, userId: user.id, expiresAt: Date.now() + 10 * 60 * 1000 });

      const text = [
        `🔐 *GYDSchain Password Reset*`,
        ``,
        `Your one-time code is:`,
        `*${otp}*`,
        ``,
        `This code expires in 10 minutes. Do not share it with anyone.`,
        `If you did not request this, ignore this message.`,
      ].join("\n");

      const safeReply = {
        ok: true,
        message: "If the account has a linked WhatsApp number, a reset code has been sent.",
      };
      const result = await sendWhatsAppMessage(phone, text);
      if (!result.ok) {
        console.warn("[WA reset] send failed:", result.error);
        // Still return safe reply — WhatsApp may not be configured yet
      }
      res.json(safeReply);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Password reset: verify WhatsApp OTP → return reset token ──────────────
  app.post("/api/auth/reset-password/whatsapp/verify", authLimiter, async (req, res) => {
    try {
      const { username, otp } = req.body ?? {};
      if (!username || !otp) return res.status(400).json({ error: "username and otp required" });
      const slug = String(username).trim().toLowerCase();
      const entry = waOtpStore.get(slug);

      if (!entry) return res.status(400).json({ error: "No active OTP for this username — request a new code." });
      if (Date.now() > entry.expiresAt) {
        waOtpStore.delete(slug);
        return res.status(400).json({ error: "OTP expired — request a new code." });
      }
      if (String(otp).trim() !== entry.otp) return res.status(401).json({ error: "Incorrect code — try again." });

      // Correct — consume OTP and issue a reset token
      waOtpStore.delete(slug);
      const token = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
      await storage.createPasswordResetToken(entry.userId, token, expiresAt);

      res.json({ ok: true, token, expiresAt, message: "OTP verified — use the token to set your new password." });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── TOTP: setup (generate secret + QR URI) ────────────────────────────────
  app.post("/api/auth/totp/setup", authLimiter, async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ error: "Unauthorized" });
    const user = req.user as any;
    try {
      const secret = totp.generateSecret();
      await storage.setTotpSecret(user.id, secret);
      const label = user.username ?? user.email ?? user.id;
      const otpauth = totp.keyuri(label, "GYDSchain", secret);
      res.json({ ok: true, secret, otpauth });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── TOTP: verify and enable ────────────────────────────────────────────────
  app.post("/api/auth/totp/verify", totpLimiter, async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ error: "Unauthorized" });
    const user = req.user as any;
    const { code } = req.body ?? {};
    if (!code) return res.status(400).json({ error: "code required" });
    try {
      const totpData = await storage.getUserTotp(user.id);
      if (!totpData?.totpSecret) return res.status(400).json({ error: "TOTP not set up yet" });
      const valid = totp.verify({ token: String(code), secret: totpData.totpSecret });
      if (!valid) return res.status(401).json({ error: "Invalid code" });
      await storage.enableTotp(user.id);
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── TOTP: generate backup codes ───────────────────────────────────────────
  app.post("/api/auth/totp/backup-codes/generate", authLimiter, async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ error: "Unauthorized" });
    const user = req.user as any;
    try {
      const totpData = await storage.getUserTotp(user.id);
      if (!totpData?.totpEnabled) return res.status(400).json({ error: "2FA must be enabled first" });

      // Generate 8 backup codes: XXXX-XXXX format
      const codes: string[] = [];
      for (let i = 0; i < 8; i++) {
        const part1 = crypto.randomBytes(2).toString("hex").toUpperCase();
        const part2 = crypto.randomBytes(2).toString("hex").toUpperCase();
        codes.push(`${part1}-${part2}`);
      }

      // Hash codes for storage (SHA-256)
      const hashed = codes.map(c => crypto.createHash("sha256").update(c).digest("hex"));
      await pgPool.query(
        `UPDATE users SET totp_backup_codes=$1, updated_at=NOW() WHERE id=$2`,
        [JSON.stringify(hashed), user.id]
      );

      res.json({ ok: true, codes });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── TOTP: use backup code (consumes it) ───────────────────────────────────
  app.post("/api/auth/totp/backup-codes/use", totpLimiter, async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ error: "Unauthorized" });
    const user = req.user as any;
    const { code } = req.body ?? {};
    if (!code) return res.status(400).json({ error: "code required" });
    try {
      const row = await pgPool.query(
        `SELECT totp_backup_codes FROM users WHERE id=$1`,
        [user.id]
      );
      const storedRaw = row.rows[0]?.totp_backup_codes;
      if (!storedRaw) return res.status(400).json({ error: "No backup codes configured" });
      const stored: string[] = typeof storedRaw === "string" ? JSON.parse(storedRaw) : storedRaw;

      const hashed = crypto.createHash("sha256").update(String(code).toUpperCase().trim()).digest("hex");
      const idx = stored.indexOf(hashed);
      if (idx === -1) return res.status(401).json({ error: "Invalid backup code" });

      // Consume the code (remove from list)
      stored.splice(idx, 1);
      await pgPool.query(
        `UPDATE users SET totp_backup_codes=$1, updated_at=NOW() WHERE id=$2`,
        [JSON.stringify(stored), user.id]
      );

      res.json({ ok: true, codesRemaining: stored.length });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── TOTP: list backup codes count (not the codes themselves) ──────────────
  app.get("/api/auth/totp/backup-codes", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ error: "Unauthorized" });
    const user = req.user as any;
    try {
      const row = await pgPool.query(
        `SELECT totp_backup_codes FROM users WHERE id=$1`,
        [user.id]
      );
      const storedRaw = row.rows[0]?.totp_backup_codes;
      const stored: string[] = storedRaw ? (typeof storedRaw === "string" ? JSON.parse(storedRaw) : storedRaw) : [];
      res.json({ ok: true, count: stored.length, hasBackupCodes: stored.length > 0 });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── TOTP: disable ─────────────────────────────────────────────────────────
  app.delete("/api/auth/totp", totpLimiter, async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ error: "Unauthorized" });
    const user = req.user as any;
    const { code } = req.body ?? {};
    try {
      const totpData = await storage.getUserTotp(user.id);
      if (totpData?.totpEnabled && totpData?.totpSecret) {
        if (!code) return res.status(400).json({ error: "code required to disable 2FA" });
        const valid = totp.verify({ token: String(code), secret: totpData.totpSecret });
        if (!valid) return res.status(401).json({ error: "Invalid code" });
      }
      await storage.disableTotp(user.id);
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Active sessions: list ──────────────────────────────────────────────────
  app.get("/api/auth/sessions", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ error: "Unauthorized" });
    const userId = (req.user as any).id;
    try {
      const result = await pgPool.query(
        `SELECT sid, sess, expire FROM session WHERE sess->'passport'->>'user' = $1 AND expire > NOW() ORDER BY expire DESC`,
        [userId]
      );
      const sessions = result.rows.map((r: any) => ({
        sid: r.sid,
        expires: r.expire,
        current: r.sid === req.sessionID,
        ua: r.sess?.ua ?? null,
        ip: r.sess?.ip ?? null,
        loginAt: r.sess?.loginAt ?? null,
      }));
      res.json(sessions);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Active sessions: revoke one ────────────────────────────────────────────
  app.delete("/api/auth/sessions/:sid", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ error: "Unauthorized" });
    const userId = (req.user as any).id;
    const { sid } = req.params;
    if (sid === req.sessionID) return res.status(400).json({ error: "Cannot revoke your current session — use Sign Out instead" });
    try {
      const check = await pgPool.query(
        `SELECT sid FROM session WHERE sid=$1 AND sess->'passport'->>'user'=$2`,
        [sid, userId]
      );
      if (check.rows.length === 0) return res.status(404).json({ error: "Session not found" });
      await pgPool.query(`DELETE FROM session WHERE sid=$1`, [sid]);
      res.json({ ok: true, message: "Session revoked" });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Logout ─────────────────────────────────────────────────────────────────
  async function performLogoutCleanup(req: any) {
    try {
      const { getClientIp, clearLoginFailures, removeIpBan } = await import("./security");
      const ip = getClientIp(req);
      // Reset per-IP failure counters and any auto-ban so a fresh login from the
      // same or different IP starts clean.
      await clearLoginFailures(ip).catch(() => {});
      await removeIpBan(ip).catch(() => {});
    } catch {
    // Best-effort side effects must not block the primary authentication response.
  }
    try {
      if (req.session) {
        (req.session as any).ip = undefined;
        (req.session as any).loginAt = undefined;
      }
    } catch {
    // Best-effort side effects must not block the primary authentication response.
  }
  }

  app.get("/api/auth/logout", async (req, res) => {
    await performLogoutCleanup(req);
    req.logout(() => {
      if (req.session?.destroy) {
        req.session.destroy(() => res.redirect("/auth"));
      } else {
        res.redirect("/auth");
      }
    });
  });

  app.post("/api/auth/logout", async (req, res) => {
    await performLogoutCleanup(req);
    req.logout(() => {
      if (req.session?.destroy) {
        req.session.destroy(() => res.json({ ok: true }));
      } else {
        res.json({ ok: true });
      }
    });
  });

  // ── Current user ───────────────────────────────────────────────────────────
  app.get("/api/auth/user", (req, res) => {
    if (!req.isAuthenticated()) return res.json(null);
    // Never send password hashes, 2FA secrets or login nonces to the browser.
    res.json(toSafeAuthUser(req.user as Record<string, unknown>));
  });
}
