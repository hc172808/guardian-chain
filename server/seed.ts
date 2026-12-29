import { pool } from "./db";
import bcrypt from "bcryptjs";
import { getReservedWalletConfiguration, TOTAL_GENESIS_SUPPLY } from "./reservedWallets";
import { getBootstrapPasswordError } from "./bootstrapPasswords";
import { DEFAULT_FAIL2BAN_JAILS } from "./fail2banPresets";


// ─── Privileged wallets ────────────────────────────────────────────────────────
// The founder wallet is granted admin + founder roles on every startup. The
// configured admin wallet (ADMIN_WALLET / GYDS_ADMIN_WALLET) is granted admin.
// Ownership is cryptographically verified at login (nonce + signature).
import { getFounderWalletAddress, getAdminWalletAddresses, getRolesForWallet } from "./privilegedWallets";

const FOUNDER_WALLET = getFounderWalletAddress();

// ─── helpers ─────────────────────────────────────────────────────────────────

async function grantRoles(userId: string, roles: string[]) {
  for (const role of roles) {
    await pool.query(
      `INSERT INTO user_roles (id, user_id, role)
       VALUES (gen_random_uuid(), $1, $2)
       ON CONFLICT DO NOTHING`,
      [userId, role]
    );
  }
}

// ─── seedFounder ─────────────────────────────────────────────────────────────

export async function seedFounder() {
  try {
    const founderPassword = process.env.FOUNDER_PASSWORD;
    const adminPassword = process.env.ADMIN_PASSWORD;

    // ── Step 1: Grant roles to whoever owns the founder wallet ───────────────
    const walletRow = await pool.query(
      `SELECT id FROM users WHERE LOWER(wallet_address) = $1 LIMIT 1`,
      [FOUNDER_WALLET]
    );
    if (walletRow.rows.length > 0) {
      await grantRoles(walletRow.rows[0].id, ["user", "admin", "founder"]);
      console.log("[seed] Ensured admin/founder on wallet account:", walletRow.rows[0].id);
    } else {
      console.log("[seed] No wallet account for founder — connect wallet to claim admin.");
    }

    for (const adminWallet of getAdminWalletAddresses()) {
      const adminWalletRow = await pool.query(
        `SELECT id FROM users WHERE LOWER(wallet_address) = $1 LIMIT 1`,
        [adminWallet],
      );
      if (adminWalletRow.rows.length > 0) {
        await grantRoles(adminWalletRow.rows[0].id, getRolesForWallet(adminWallet));
        console.log("[seed] Ensured admin on configured admin wallet account:", adminWalletRow.rows[0].id);
      } else {
        console.log("[seed] No wallet account for configured admin wallet — connect wallet to claim admin.");
      }
    }

    const accountResult = await pool.query(
      `SELECT id, username FROM users WHERE username = ANY($1::text[])`,
      [["founder", "admin"]]
    );
    const accountIds = new Map<string, string>(
      (accountResult.rows as Array<{ id: string; username: string }>).map((row) => [row.username, row.id])
    );

    const bootstrapAccounts = [
      {
        username: "founder",
        id: "founder_bootstrap_001",
        email: "founder@gydschain.local",
        firstName: "Founder",
        lastName: "GYDSchain",
        displayName: "Founder",
        password: founderPassword,
        roles: ["user", "admin", "founder"],
      },
      {
        username: "admin",
        id: "admin_bootstrap_001",
        email: "admin@gydschain.local",
        firstName: "Admin",
        lastName: "User",
        displayName: "Admin",
        password: adminPassword,
        roles: ["user", "admin"],
      },
    ];

    const missingAccounts = bootstrapAccounts.filter((account) => !accountIds.has(account.username));
    const passwordError = missingAccounts.length
      ? getBootstrapPasswordError(founderPassword, adminPassword)
      : null;

    if (passwordError) {
      console.warn(
        `[seed] Missing password bootstrap accounts were not created: ${passwordError} ` +
        "Existing usernames and password hashes were left unchanged."
      );
    }

    for (const account of bootstrapAccounts) {
      let accountId = accountIds.get(account.username);

      if (!accountId) {
        if (passwordError || !account.password) continue;

        const passwordHash = await bcrypt.hash(account.password, 12);
        const inserted = await pool.query(
          `INSERT INTO users (id, email, username, password_hash, first_name, last_name, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, NOW())
            ON CONFLICT (username) DO NOTHING
            RETURNING id`,
          [account.id, account.email, account.username, passwordHash, account.firstName, account.lastName]
        );
        accountId = inserted.rows[0]?.id;

        // A concurrent startup may have created the account first. Re-read it
        // rather than updating its password or identity fields.
        if (!accountId) {
          const existing = await pool.query(
            `SELECT id FROM users WHERE username=$1 LIMIT 1`,
            [account.username]
          );
          accountId = existing.rows[0]?.id;
        }
        if (!accountId) throw new Error(`Bootstrap ${account.username} account could not be created or found`);
        accountIds.set(account.username, accountId);
      }

      await pool.query(
        `INSERT INTO profiles (id, user_id, email, username, display_name, role)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5)
         ON CONFLICT (user_id) DO UPDATE SET display_name=$4, role=$5`,
        [accountId, account.email, account.username, account.displayName, account.username]
      );
      await grantRoles(accountId, account.roles);
    }

    if (missingAccounts.length && passwordError) {
      console.warn(
        "[seed] Configure two distinct, strong FOUNDER_PASSWORD and ADMIN_PASSWORD values " +
        "before opening password bootstrap accounts to public access."
      );
    } else {
      console.log("[seed] Bootstrap accounts ready; existing usernames and passwords were preserved.");
    }
  } catch (err: any) {
    console.error("[seed] Founder seed error:", err.message);
  }
}

// ─── seedFirewallDefaults ─────────────────────────────────────────────────────

export async function seedFirewallDefaults() {
  try {
    const defaultRules = [
      { rule_type: "ufw", action: "allow", protocol: "tcp", port: "22", direction: "in", description: "SSH access" },
      { rule_type: "ufw", action: "allow", protocol: "tcp", port: "80", direction: "in", description: "HTTP web traffic" },
      { rule_type: "ufw", action: "allow", protocol: "tcp", port: "443", direction: "in", description: "HTTPS web traffic" },
      { rule_type: "ufw", action: "allow", protocol: "tcp", port: "30303", direction: "in", description: "Blockchain P2P (TCP)" },
      { rule_type: "ufw", action: "allow", protocol: "udp", port: "30303", direction: "in", description: "Blockchain P2P (UDP)" },
      { rule_type: "ufw", action: "allow", protocol: "tcp", port: "8545", direction: "in", description: "JSON-RPC (restrict to trusted sources before enabling)" },
      { rule_type: "ufw", action: "allow", protocol: "tcp", port: "8546", direction: "in", description: "WebSocket RPC (restrict to trusted sources before enabling)" },
      { rule_type: "ufw", action: "allow", protocol: "udp", port: "51820", direction: "in", description: "WireGuard VPN" },
      { rule_type: "ufw", action: "deny", protocol: "tcp", port: "5432", direction: "in", description: "Block public PostgreSQL access" },
    ];

    const { rows: existingFirewallRules } = await pool.query(
      `SELECT rule_type, action, protocol, port, ip_address, direction FROM firewall_rules`,
    );
    const firewallKeys = new Set(existingFirewallRules.map((rule: any) => [
      rule.rule_type, rule.action, rule.protocol, rule.port ?? "", rule.ip_address ?? "", rule.direction,
    ].join("|")));
    for (const rule of defaultRules) {
      const key = [rule.rule_type, rule.action, rule.protocol, rule.port, "", rule.direction].join("|");
      if (firewallKeys.has(key)) continue;
      await pool.query(
        `INSERT INTO firewall_rules (id, rule_type, action, protocol, port, direction, description, is_active, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, false, NOW(), NOW())
         ON CONFLICT DO NOTHING`,
        [rule.rule_type, rule.action, rule.protocol, rule.port, rule.direction, rule.description],
      );
      firewallKeys.add(key);
    }

    const { rows: existingJails } = await pool.query(`SELECT jail_name FROM fail2ban_jails`);
    const jailNames = new Set(existingJails.map((jail: any) => String(jail.jail_name).toLowerCase()));
    for (const jail of DEFAULT_FAIL2BAN_JAILS) {
      const key = jail.jail_name.toLowerCase();
      if (jailNames.has(key)) continue;
      await pool.query(
        `INSERT INTO fail2ban_jails
           (id, jail_name, is_enabled, max_retries, ban_time, find_time, log_path, filter_name, action, description, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, false, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW())
         ON CONFLICT DO NOTHING`,
        [jail.jail_name, jail.max_retries, jail.ban_time, jail.find_time, jail.log_path, jail.filter_name, jail.action, jail.description],
      );
      jailNames.add(key);
    }

    const defaultRateLimits = [
      { name: "RPC API", endpoint: "/rpc", requests_per_window: 60, window_seconds: 60, burst_limit: 15, action: "throttle", description: "Starter limit for JSON-RPC requests." },
      { name: "General API", endpoint: "/api/*", requests_per_window: 120, window_seconds: 60, burst_limit: 30, action: "throttle", description: "Starter limit for public API requests." },
      { name: "Authentication", endpoint: "/api/auth/*", requests_per_window: 10, window_seconds: 60, burst_limit: 5, action: "throttle", description: "Starter limit for authentication endpoints." },
    ];
    const { rows: existingRateLimits } = await pool.query(`SELECT name, endpoint FROM rate_limit_rules`);
    const rateLimitKeys = new Set(existingRateLimits.map((rule: any) => `${rule.name}|${rule.endpoint}`.toLowerCase()));
    for (const rule of defaultRateLimits) {
      const key = `${rule.name}|${rule.endpoint}`.toLowerCase();
      if (rateLimitKeys.has(key)) continue;
      await pool.query(
        `INSERT INTO rate_limit_rules
           (id, name, endpoint, requests_per_window, window_seconds, burst_limit, action, is_enabled, description, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, false, $7, NOW(), NOW())
         ON CONFLICT DO NOTHING`,
        [rule.name, rule.endpoint, rule.requests_per_window, rule.window_seconds, rule.burst_limit, rule.action, rule.description],
      );
      rateLimitKeys.add(key);
    }

    const defaultDdosProtections = [
      { name: "SYN flood starter", protection_type: "syn_flood", threshold: 1000, action: "drop", description: "Starter SYN flood threshold; saved configuration only." },
      { name: "UDP flood starter", protection_type: "udp_flood", threshold: 1500, action: "drop", description: "Starter UDP flood threshold; saved configuration only." },
      { name: "HTTP flood starter", protection_type: "http_flood", threshold: 500, action: "throttle", description: "Starter HTTP request flood threshold; saved configuration only." },
      { name: "Connection limit starter", protection_type: "connection_limit", threshold: 200, action: "throttle", description: "Starter concurrent connection threshold; saved configuration only." },
    ];
    const { rows: existingDdos } = await pool.query(`SELECT name, protection_type FROM ddos_protection`);
    const ddosKeys = new Set(existingDdos.map((rule: any) => `${rule.name}|${rule.protection_type}`.toLowerCase()));
    for (const rule of defaultDdosProtections) {
      const key = `${rule.name}|${rule.protection_type}`.toLowerCase();
      if (ddosKeys.has(key)) continue;
      await pool.query(
        `INSERT INTO ddos_protection
           (id, name, protection_type, threshold, action, is_enabled, description, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, false, $5, NOW(), NOW())
         ON CONFLICT DO NOTHING`,
        [rule.name, rule.protection_type, rule.threshold, rule.action, rule.description],
      );
      ddosKeys.add(key);
    }
    console.log("[seed] Disabled firewall presets ensured");
  } catch (err: any) {
    console.warn("[seed] Firewall defaults error:", err.message);
  }
}

// ─── seedGenesisAllocations ──────────────────────────────────────────────────
// Writes the 3,000,000,000 GYDS genesis distribution into a fresh database as
// confirmed `premine_gyds` token_operations rows — one per reserved wallet.
//
// Existing databases are deliberately left untouched so a restart cannot
// rewrite the supply or balances of a running network.
export async function seedGenesisAllocations() {
  const walletConfiguration = getReservedWalletConfiguration();
  if (!walletConfiguration.configured) {
    console.warn(
      `[seed] Genesis allocation seed skipped; configure all reserved recipient addresses: ${walletConfiguration.issues.map((issue) => issue.envVar).join(", ")}`,
    );
    return;
  }

  let client: any;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('gyds_genesis_allocations'))");

    const existingSupply = await client.query(`SELECT id FROM token_price LIMIT 1`);
    const existingOperations = await client.query(`SELECT 1 FROM token_operations LIMIT 1`);
    if (existingSupply.rows.length > 0 || existingOperations.rows.length > 0) {
      await client.query("ROLLBACK");
      console.log("[seed] Existing supply or token activity found; leaving it unchanged");
      return;
    }

    let inserted = 0;
    for (const w of walletConfiguration.wallets) {
      const txHash = `genesis:${w.key}`;
      await client.query(
        `INSERT INTO token_operations
           (id, operation_type, amount, usdt_amount, wallet_address, tx_hash, status, network, created_at)
         VALUES (gen_random_uuid(), 'premine_gyds', $1, 0, $2, $3, 'confirmed', 'mainnet', NOW())`,
        [String(w.allocation), w.address.toLowerCase(), txHash]
      );
      inserted++;
    }

    await client.query(
      `INSERT INTO token_price (id, price, total_supply, circulating_supply, burned_total, updated_at)
       VALUES (gen_random_uuid(), 0.0000001, $1, $1, 0, NOW())`,
      [String(TOTAL_GENESIS_SUPPLY)]
    );
    await client.query("COMMIT");

    if (inserted > 0) {
      console.log(`[seed] Genesis allocations written for ${inserted} reserved wallet(s) — ${TOTAL_GENESIS_SUPPLY.toLocaleString()} GYDS total`);
    }
  } catch (err: any) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.warn("[seed] Genesis allocation seed error:", err.message);
  } finally {
    client?.release();
  }
}
