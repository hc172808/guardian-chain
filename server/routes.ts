import type { Express, Request, Response, RequestHandler } from "express";
import type { ParamsFlatDictionary } from "express-serve-static-core";
import rateLimit from "express-rate-limit";
import crypto from "crypto";
import { getAddress, verifyMessage } from "ethers";
import { storage } from "./storage";
import { readDashboardUpdate, startDashboardUpdate } from "./dashboardUpdate";
import { testNodeManager, getGenesisEnode, getChainBlockHeight, NETWORK_CFGS, ALL_NETWORKS, saveTestNodeState, loadPersistedTestNodeState, getNodeLogFilePath, clearNodeLogFile, creditAddress, debitAddress, getNetworkBalance, seedBalanceTrie } from "./testNodes";
import { withCache, getCacheStats, clearCache, invalidate } from "./queryCache";
import { encryptSeed, decryptSeed } from "./walletCrypto";
import { getVapidPublicKey, sendPushToUser, broadcastPush } from "./webpush";
import { pool as pgPool } from "./db";
import {
  getConfiguredReservedWallets,
  getReservedWalletConfiguration,
  isReservedAddress,
  TOTAL_GENESIS_SUPPLY,
} from "./reservedWallets";
import { diagnoseGenesisRpc, normalizeNodeRpcUrl, readGenesisSnapshotFromRpc } from "./genesisStatus";
import { buildRpcIdentityResponse } from "./rpcIdentity";
import {
  getTokenOperationBalanceDelta,
  getTokenOperationTypes,
} from "./tokenOperationAccounting";
import { blockIp, unblockIp, clearAllBlockedIps, getBlockedIpList, getFirewallStatus, refreshSecuritySettings, setApplicationFirewallEnabled, setIpBlockEnforcement, listIpBans, addIpBan, removeIpBan, getClientIp, getHoneypotRedirectUrl, invalidateHoneypotCache, getLockoutSettings, invalidateLockoutSettingsCache, listActiveLockouts, clearLockout, DEFAULT_LOCKOUT_DURATIONS_SEC } from "./security";
import { sendTelegramAlert, sendTelegramMessage, testTelegramConnection } from "./telegram";
import { discordNodeDown, discordLargeBridgeTransfer, discordNewGovernanceProposal } from "./discord";
import { sendBuyRequestStatusEmail, sendCashoutStatusEmail, sendGovernanceNotificationEmail, sendBridgeCompletionEmail } from "./email";
import { isBridgeRelayerConfigured, notifyBridgeRelayer } from "./bridgeRelayer";
import { sendWhatsAppAlert, sendWhatsAppMessage, testWhatsAppConnection, getWhatsAppConfig, saveWhatsAppConfig } from "./whatsapp";
import multer from "multer";
import path from "path";
import fs from "fs";
import os from "os";
import bcrypt from "bcryptjs";
import { broadcastActivity, issueWsToken } from "./activityFeed";
import {
  broadcastTransfer,
  pollForConfirmation,
  checkRpcHealth,
  getChainBalance,
  testEndpoints,
  getConfiguredGydsRpcEndpoints,
  getConfiguredNodeRpcUrls,
  callGydsRpcAtEndpoint,
  callGydsRpcForNetwork,
  normalizeGydsNetwork,
  ConfiguredRpcUnavailableError,
  RpcMethodError,
} from "./chainRpc";
import {
  getPublicBlockByHeight,
  getPublicTransactionByHash,
  InvalidPublicChainApiRequestError,
  submitSignedTransaction,
} from "./publicChainApi";
import { buildRpcEndpointList, checkRpcEndpoint } from "./infrastructureHealth";
import { buildNodeRpcUrl, isLoopbackNodeHost, normalizeNodeHost, parseNodeRpcTarget, probeNodeRpc, resolveNodeRpcUrl } from "./nodeRpcProbe";
import { hasAdminRole, hasFounderRole, normalizeRoleNames } from "./roles";
import { registerDeFiProtocolRoutes } from "./defiProtocol";
import { registerNodeBuilderRoutes } from "./nodeBuilder";
import { DEFAULT_FAIL2BAN_JAILS } from "./fail2banPresets";
import {
  getTokenDeploymentReadiness,
  verifyGrc20Deployment,
} from "./tokenDeploymentVerification";
import {
  normalizeOracleDecimals,
  normalizeOracleFeedId,
} from "./oracleFeedValidation";
import {
  fetchMarketPriceHistory,
  getOracleFeedHealth,
  refreshOracleFeeds,
} from "./oraclePriceFeeds";
import { makeTokenRegistrationProofMessage } from "../shared/tokenDeploymentProof";
import { generateTreasuryWallet, hasTreasuryKey, getTreasuryAddress, getTreasuryBalance, sendTreasuryTransfer } from "./treasury";
import {
  deployOrResumeStablecoin,
  ensureStablecoinDeploymentSchema,
  getStablecoinDeploymentReadiness,
  reconcileStablecoinDeployment,
  StablecoinDeploymentError,
} from "./stablecoinDeployment";
import {
  getWireGuardConfig,
  getWireGuardPublicConfig,
  getMissingRemoteSettings,
  readLocalWireGuardConfig,
  WIREGUARD_CONFIG_PATH,
  getRemoteWireGuardPeers,
  syncRemoteWireGuardPeers,
  testRemoteWireGuard,
} from "./wireguard";
const STAKING_YEAR_SECONDS = 365.25 * 24 * 60 * 60;

function getStakingPoolAddress(): string {
  // The local GYDS node accepts the named pool account. Production must set
  // STAKING_POOL_ADDRESS to the deployed staking contract or custody address.
  return String(process.env.STAKING_POOL_ADDRESS ?? "staking-pool").trim();
}

async function broadcastStakingTransfer(
  fromAddress: string,
  toAddress: string,
  amount: number,
): Promise<{ txHash: string; blockNumber?: number | null }> {
  const result = await broadcastTransfer({
    fromAddress,
    toAddress,
    amountEther: amount,
    token: "GYD",
    chainId: Number(process.env.GYDS_CHAIN_ID ?? 198282),
  });
  if (!result.onChain) {
    throw new Error(result.error ?? "The GYD transfer was rejected by the chain.");
  }
  return { txHash: result.txHash, blockNumber: result.blockNumber };
}

function parsePositiveAmount(value: unknown): number {
  const amount = typeof value === "number" ? value : Number(String(value ?? "").trim());
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000_000_000) return 0;
  return amount;
}

function isWalletAddress(value: unknown): value is string {
  return typeof value === "string" && /^0x[a-fA-F0-9]{40}$/.test(value.trim());
}

function ipv4ToNumber(value: string): number | null {
  const parts = value.split(".");
  if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return null;
  return parts.reduce((result, part) => result * 256 + Number(part), 0);
}

function isIpv4InCidr(address: string, cidr: string): boolean {
  const [network, prefixText] = cidr.split("/");
  const addressNumber = ipv4ToNumber(address);
  const networkNumber = ipv4ToNumber(network);
  const prefix = prefixText === undefined ? 32 : Number(prefixText);
  if (addressNumber === null || networkNumber === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  const blockSize = 2 ** (32 - prefix);
  return Math.floor(addressNumber / blockSize) === Math.floor(networkNumber / blockSize);
}

function getWireGuardTunnelIp(allowedIPs: string | null, subnet: string): string | null {
  if (!allowedIPs) return null;
  const [subnetAddress, prefixText] = subnet.split("/");
  const subnetPrefix = Number(prefixText);
  const subnetNumber = ipv4ToNumber(subnetAddress);
  if (subnetNumber === null || !Number.isInteger(subnetPrefix) || subnetPrefix < 0 || subnetPrefix > 30) return null;
  const blockSize = 2 ** (32 - subnetPrefix);
  for (const entry of allowedIPs.split(",")) {
    const [address, prefix] = entry.trim().split("/");
    if (
      prefix !== "32"
      || !/^10\.0\.0\.(?:[2-9]|[1-9]\d|1\d\d|2[0-4]\d|25[0-3])$/.test(address)
    ) continue;
    const addressNumber = ipv4ToNumber(address);
    if (
      address === "10.0.0.1"
      || addressNumber === null
      || !isIpv4InCidr(address, subnet)
      || addressNumber % blockSize === 0
      || addressNumber % blockSize === blockSize - 1
    ) continue;
    return address;
  }
  return null;
}

async function readJsonBody<T = unknown>(response: globalThis.Response): Promise<T> {
  return response.json() as Promise<T>;
}

async function getUserWalletAddresses(client: any, userId: string): Promise<string[]> {
  const { rows } = await client.query(
    `SELECT LOWER(address) AS address FROM wallets WHERE user_id=$1
     UNION
     SELECT LOWER(wallet_address) AS address FROM users
     WHERE id=$1 AND wallet_address IS NOT NULL AND wallet_address <> ''`,
    [userId],
  );
  return rows
    .map((row: any) => String(row.address ?? "").toLowerCase())
    .filter((address: string) => isWalletAddress(address));
}

async function getStablecoinReviewerIds(client: any): Promise<string[]> {
  const { rows } = await client.query(
    `SELECT DISTINCT user_id FROM user_roles WHERE role IN ('admin','founder')`,
  );
  const reviewerIds = rows.map((row: any) => String(row.user_id)).filter(Boolean);
  if (!reviewerIds.length) {
    throw new Error("No admin or founder reviewers are configured; stablecoin submission cannot continue.");
  }
  return reviewerIds;
}

async function notifyStablecoinReviewers(
  client: any,
  stablecoin: { id: string; name: string; symbol: string },
  reviewerIds: string[],
) {
  const title = "Stablecoin review required";
  const body = `${stablecoin.symbol} — ${stablecoin.name} is waiting for approval.`;
  const link = "/admin?tab=stablecoin";
  for (const userId of reviewerIds) {
    await client.query(
      `INSERT INTO user_notifications (user_id, type, title, body, link)
       VALUES ($1, 'stablecoin_review', $2, $3, $4)`,
      [userId, title, body, link],
    );
  }
}

function withoutRawDeploymentTransaction<T extends Record<string, any>>(stablecoin: T) {
  const {
    deployment_raw_tx: _rawTransaction,
    legacy_address: _legacyAddress,
    ...safeStablecoin
  } = stablecoin;
  return safeStablecoin;
}

async function resolveStakingAddress(client: any, userId: string, requested: unknown): Promise<string> {
  const addresses = await getUserWalletAddresses(client, userId);
  if (!addresses.length) throw new Error("A valid wallet address must be linked to your account before staking.");
  if (requested !== undefined && requested !== null && requested !== "") {
    if (!isWalletAddress(requested)) throw new Error("A valid wallet address is required.");
    const normalized = requested.trim().toLowerCase();
    if (!addresses.includes(normalized)) throw new Error("That wallet is not linked to your account.");
    return normalized;
  }
  return addresses[0];
}

async function getConfiguredStakingApr(client: any): Promise<number> {
  const { rows } = await client.query(
    `SELECT config_value FROM admin_config WHERE config_key='staking_apr' LIMIT 1`,
  ).catch(() => ({ rows: [] as any[] }));
  const raw = rows[0]?.config_value;
  const apr = typeof raw === "object" && raw !== null ? Number(raw.apr) : Number(raw);
  return Number.isFinite(apr) && apr >= 0 && apr <= 100 ? apr : 12;
}

async function getConfiguredStakingUnstakeFeeBps(client: any): Promise<number> {
  const { rows } = await client.query(
    `SELECT config_value FROM admin_config WHERE config_key='staking_unstake_fee_bps' LIMIT 1`,
  ).catch(() => ({ rows: [] as any[] }));
  const raw = rows[0]?.config_value;
  const feeBps = typeof raw === "object" && raw !== null
    ? Number(raw.bps ?? raw.value)
    : Number(raw);
  return Number.isFinite(feeBps) && feeBps >= 0 && feeBps <= 1_000 ? feeBps : 50;
}

function positionRewards(position: any, apr: number, now = Date.now()): number {
  const principal = Number(position?.principal ?? 0);
  const storedRewards = Number(position?.accrued_rewards ?? 0);
  const lastAccrual = new Date(position?.last_accrual_at ?? now).getTime();
  const elapsedSeconds = Math.max(0, now - lastAccrual) / 1000;
  return storedRewards + principal * (apr / 100) * (elapsedSeconds / STAKING_YEAR_SECONDS);
}

async function getStakingStats(client: any) {
  const apr = await getConfiguredStakingApr(client);
  const { rows: positions } = await client.query(
    `SELECT user_id, principal, shares, accrued_rewards, last_accrual_at
     FROM staking_positions WHERE status='active'`,
  );
  const now = Date.now();
  let totalAssets = 0;
  let totalShares = 0;
  for (const position of positions) {
    totalAssets += Number(position.principal ?? 0) + positionRewards(position, apr, now);
    totalShares += Number(position.shares ?? 0);
  }
  const { rows: priceRows } = await client.query(
    `SELECT price FROM token_price ORDER BY updated_at DESC NULLS LAST LIMIT 1`,
  ).catch(() => ({ rows: [] as any[] }));
  const price = Number(priceRows[0]?.price ?? 0);
  const { rows: stakes24hRows } = await client.query(
    `SELECT COUNT(*)::int AS count FROM transactions
     WHERE status='confirmed' AND LOWER(to_address)=$1
       AND created_at > NOW() - INTERVAL '24 hours'`,
    [getStakingPoolAddress().toLowerCase()],
  );
  return {
    totalStaked: Number(totalAssets.toFixed(12)),
    totalStakedUsd: Number((totalAssets * (Number.isFinite(price) ? price : 0)).toFixed(12)),
    stakers: new Set(positions.map((position: any) => position.user_id)).size,
    stakes24h: Number(stakes24hRows[0]?.count ?? 0),
    apr,
    exchangeRate: totalShares > 0 ? Number((totalAssets / totalShares).toFixed(12)) : 1,
    buybacks24h: 0,
    updatedAt: new Date().toISOString(),
  };
}

async function getUserGydBalance(client: any, addresses: string[]): Promise<number> {
  return getUserTokenBalance(client, addresses, "GYD");
}

async function getUserTokenBalance(
  client: any,
  addresses: string[],
  tokenSymbol: "GYDS" | "GYD" | "GUSD",
): Promise<number> {
  if (!addresses.length) return 0;
  const { rows: txRows } = await client.query(
    `SELECT COALESCE(SUM(
       CASE
         WHEN LOWER(to_address)=ANY($1::text[]) THEN amount
         WHEN LOWER(from_address)=ANY($1::text[]) THEN -(amount + fee)
         ELSE 0
       END
     ), 0) AS balance
     FROM transactions
     WHERE status='confirmed'
        AND UPPER(COALESCE(token_symbol, 'GYD'))=$2
       AND (LOWER(to_address)=ANY($1::text[]) OR LOWER(from_address)=ANY($1::text[]))`,
    [addresses, tokenSymbol],
  );
  const operationTypes = getTokenOperationTypes(tokenSymbol);
  const { rows: operationRows } = await client.query(
    `SELECT operation_type, SUM(amount::numeric) AS amount
       FROM token_operations
      WHERE status='confirmed'
        AND LOWER(REPLACE(REPLACE(wallet_address, 'gyd:', ''), 'bridge:', ''))=ANY($1::text[])
        AND (operation_type=ANY($2::text[]) OR operation_type=ANY($3::text[]))
      GROUP BY operation_type`,
    [addresses, operationTypes.credit, operationTypes.debit],
  );
  const operationBalance = operationRows.reduce(
    (sum: number, operation: any) =>
      sum + getTokenOperationBalanceDelta(operation.operation_type, tokenSymbol, Number(operation.amount ?? 0)),
    0,
  );
  return Math.max(0, Number(txRows[0]?.balance ?? 0) + operationBalance);
}

function getStablecoinFeeAddress(): string {
  const configured = String(process.env.STABLECOIN_FEE_ADDRESS ?? "").trim();
  if (configured && !isWalletAddress(configured)) {
    throw new Error("STABLECOIN_FEE_ADDRESS must be a valid wallet address.");
  }
  const developmentFund = getReservedWalletConfiguration().wallets
    .find((wallet) => wallet.key === "developmentFund")?.address;
  const address = configured || developmentFund;
  if (!address || !isWalletAddress(address)) {
    throw new Error("Configure STABLECOIN_FEE_ADDRESS or GYDS_TREASURY_DEVELOPMENT_FUND_ADDRESS on the server.");
  }
  return address.toLowerCase();
}

// 20 req / 15 min — matches auth.ts authLimiter
const authLimiter = rateLimit({ windowMs: 15 * 60_000, max: 20, standardHeaders: true, legacyHeaders: false, message: { error: "Too many login attempts. Please wait 15 minutes before trying again." } });
// 5 req / hr — faucet claim
const faucetLimiter = rateLimit({ windowMs: 60 * 60_000, max: 5, standardHeaders: true, legacyHeaders: false, message: { error: "Too many faucet requests." } });
// 100 req / min for developer API keys (was 200 — tightened)
const apiLimiter = rateLimit({ windowMs: 60_000, max: 100, standardHeaders: true, legacyHeaders: false, message: { error: "Rate limit exceeded. Please slow down." } });
// RPC relay: 60 req / min per IP (protect the /rpc proxy endpoint)
const rpcLimiter = rateLimit({ windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false, skip: (req) => { const ip = req.ip ?? ''; return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'; }, message: { error: "RPC rate limit exceeded." } });

type RpcEndpointIdentity = { chainId: bigint | null; reachable: boolean; checkedAt: number };
const rpcEndpointIdentityCache = new Map<string, RpcEndpointIdentity>();
async function getRpcEndpointIdentity(url: string): Promise<RpcEndpointIdentity> {
  const now = Date.now();
  const cached = rpcEndpointIdentityCache.get(url);
  const cacheTtl = cached?.reachable ? 30_000 : 5_000;
  if (cached && now - cached.checkedAt < cacheTtl) return cached;

  let identity: RpcEndpointIdentity = { chainId: null, reachable: false, checkedAt: now };
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "eth_chainId", params: [], id: 1 }),
      signal: AbortSignal.timeout(4_000),
    });
    if (response.ok) {
      identity = { chainId: null, reachable: true, checkedAt: now };
      const data: any = await response.json();
      if (typeof data?.result === "string") {
        try {
          identity.chainId = BigInt(data.result);
        } catch {
          // Keep the endpoint marked reachable but unverified.
        }
      }
    }
  } catch {
    // Unreachable endpoints are cached briefly to avoid retrying every request.
  }
  rpcEndpointIdentityCache.set(url, identity);
  return identity;
}

// File upload: 10 req / 10 min
const uploadLimiter = rateLimit({ windowMs: 10 * 60_000, max: 10, standardHeaders: true, legacyHeaders: false, message: { error: "Too many uploads. Please wait." } });

function requireAuth(req: Request, res: Response, next: any) {
  if (!req.isAuthenticated()) return res.status(401).json({ error: "Unauthorized" });
  next();
}

function requireAdmin(req: Request, res: Response, next: any) {
  if (!req.isAuthenticated()) return res.status(401).json({ error: "Unauthorized" });
  const user = req.user as any;
  if (!user?.id) return res.status(401).json({ error: "Unauthorized" });

  // Do not rely on a role snapshot cached in the Passport session at login.
  void pgPool.query<{ role: string }>(
    `SELECT role FROM user_roles WHERE user_id = $1`,
    [user.id],
  ).then(({ rows }) => {
    const roles = normalizeRoleNames(rows);
    user.roles = roles;
    user._isFounder = hasFounderRole(roles);
    user._isAdmin = hasAdminRole(roles);
    user._rolesLoaded = true;
    if (!user._isAdmin) return res.status(403).json({ error: "Admin access required" });
    next();
  }).catch((error: any) => {
    console.error("[auth] Could not verify admin role:", error?.message ?? error);
    res.status(503).json({ error: "Could not verify admin access. Please retry." });
  });
}

async function enrichUserWithRoles(req: Request, _res: Response, next: any) {
  if (req.isAuthenticated() && req.user) {
    const user = req.user as any;
    if (!("_rolesLoaded" in user)) {
      const roleNames = normalizeRoleNames(await storage.getUserRoles(user.id));
      user.roles = roleNames;
      user._isFounder = hasFounderRole(roleNames);
      user._isAdmin = hasAdminRole(roleNames);
      user._rolesLoaded = true;
    }
  }
  next();
}

function getInfrastructureRpcUrls(network: "mainnet" | "testnet"): string[] {
  const configuredUrls = network === "mainnet"
    ? getConfiguredGydsRpcEndpoints()
    : [
        process.env.GYDS_TESTNET_RPC_URL,
        ...(process.env.GYDS_TESTNET_RPC_BACKUP_URLS ?? "").split(","),
      ];
  return buildRpcEndpointList(configuredUrls, Object.values(NETWORK_CFGS[network].ports));
}

function checkInfrastructureRpc(network: "mainnet" | "testnet") {
  return Promise.all(getInfrastructureRpcUrls(network).map((url) => checkRpcEndpoint(url)));
}

function isLocalServerNodeHost(host: string): boolean {
  const normalized = normalizeNodeHost(host).toLowerCase();
  if (!normalized || isLoopbackNodeHost(normalized)) return true;
  if (normalized === os.hostname().toLowerCase()) return true;
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.address.toLowerCase() === normalized) return true;
    }
  }
  return false;
}

/**
 * A node installer binds JSON-RPC to 127.0.0.1 by default. When the operator
 * adds a server's own IP/hostname, fall back to the loopback listener so the
 * local node can still be verified from the same host.
 */
function nodeRpcLoopbackFallback(targetUrl: string, host?: string | null, port?: number | null): string | null {
  if (!host || !Number.isInteger(port) || !port || port < 1 || port > 65_535) return null;
  if (isLoopbackNodeHost(host) || !isLocalServerNodeHost(host)) return null;
  const fallback = buildNodeRpcUrl("127.0.0.1", port);
  return fallback === targetUrl ? null : fallback;
}

async function probeNodeRpcWithLocalFallback(rpcUrl: string, host?: string | null, port?: number | null) {
  const direct = await probeNodeRpc(rpcUrl);
  if (direct.online) return direct;
  const fallback = nodeRpcLoopbackFallback(rpcUrl, host, port);
  if (!fallback) return direct;
  const viaLoopback = await probeNodeRpc(fallback);
  return viaLoopback.online
    ? { ...viaLoopback, rpcUrl, usedFallbackUrl: fallback }
    : direct;
}

function normalizeVpnIp(value: unknown): string | null | undefined {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const parts = raw.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) {
    return undefined;
  }
  return parts.map((part) => String(Number(part))).join(".");
}

function isWireGuardTunnelIp(value: string | null): value is string {
  return Boolean(value && /^10\.0\.0\.(?:[2-9]|[1-9]\d|1\d\d|2[0-4]\d|25[0-3])$/.test(value));
}

function normalizeNodeTypeAlias(nodeType: string): string {
  const value = String(nodeType || "").trim().toLowerCase();
  switch (value) {
    case "rpc": return "rpcnode";
    case "lite": return "litenode";
    case "validator": return "validatornode";
    default: return value;
  }
}

type RouteRegistrar = {
  use: Express["use"];
  get: (path: string, ...handlers: RequestHandler<ParamsFlatDictionary>[]) => unknown;
  post: (path: string, ...handlers: RequestHandler<ParamsFlatDictionary>[]) => unknown;
  put: (path: string, ...handlers: RequestHandler<ParamsFlatDictionary>[]) => unknown;
  patch: (path: string, ...handlers: RequestHandler<ParamsFlatDictionary>[]) => unknown;
  delete: (path: string, ...handlers: RequestHandler<ParamsFlatDictionary>[]) => unknown;
  all: (path: string, ...handlers: RequestHandler<ParamsFlatDictionary>[]) => unknown;
};

export function registerRoutes(expressApp: Express) {
  // Network snapshots written before this server version were collected from
  // local test nodes. Only expose snapshots captured after the RPC-only
  // collector below started, so legacy simulator rows are never labelled live.
  const verifiedNetworkSnapshotsSince = new Date();
  // Express 5's broad PathParams overload can infer params as string | string[]
  // even for literal string routes. Keep this registrar string-route-only so
  // route handlers receive the correct string parameter types.
  const app = expressApp as unknown as RouteRegistrar;
  app.use(enrichUserWithRoles);
  // Real DeFi protocol endpoints are registered before the legacy handlers so
  // they are the canonical implementation for swaps, liquidity, farming,
  // vaults, perpetuals, predictions, orders, bridge settlement and launchpad.
  registerDeFiProtocolRoutes(app, requireAuth, requireAdmin);
  registerNodeBuilderRoutes(app, requireAdmin);

  // ── Auth ──────────────────────────────────────────────────────────────────
  app.get("/api/me", async (req, res) => {
    if (!req.isAuthenticated()) return res.json(null);
    const user = req.user as any;
    // Always fetch live roles from DB — req.user never has them populated
    const roleRows = await pgPool.query<{ role: string }>(
      `SELECT role FROM user_roles WHERE user_id = $1`, [user.id]
    ).catch(() => ({ rows: [] as any[] }));
    const roles = normalizeRoleNames(roleRows.rows);
    const isAdmin = hasAdminRole(roles);
    const isFounder = hasFounderRole(roles);
    res.json({
      id: user.id,
      email: user.email,
      username: user.username,
      firstName: user.firstName,
      lastName: user.lastName,
      profileImageUrl: user.profileImageUrl,
      walletAddress: user.walletAddress,
      totpEnabled: user.totpEnabled ?? false,
      isBanned: user.isBanned ?? false,
      hasPassword: !!(user.passwordHash ?? user.password_hash),
      roles,
      isAdmin,
      isFounder,
      createdAt: user.createdAt ?? user.created_at ?? null,
    });
  });

  // ── Profile ────────────────────────────────────────────────────────────────
  app.get("/api/profile", requireAuth, async (req, res) => {
    const user = req.user as any;
    const profile = await storage.getUserProfile(user.id);
    // Attach preferred_currency from DB
    try {
      const { rows } = await pgPool.query(`SELECT preferred_currency FROM profiles WHERE user_id=$1`, [user.id]);
      if (rows[0]) (profile as any).preferred_currency = rows[0].preferred_currency ?? 'USD';
    } catch {}
    res.json(profile);
  });

  app.patch("/api/profile", requireAuth, async (req, res) => {
    const user = req.user as any;
    const profile = await storage.updateUserProfile(user.id, req.body);
    res.json(profile);
  });

  // ── Currency preference ────────────────────────────────────────────────────
  app.patch("/api/profile/currency", requireAuth, async (req, res) => {
    const user = req.user as any;
    const VALID = ['USD','EUR','GBP','CAD','AUD','GYD','JMD'];
    const { preferred_currency } = req.body;
    if (!VALID.includes(preferred_currency)) return res.status(400).json({ error: "Invalid currency" });
    try {
      await pgPool.query(`UPDATE profiles SET preferred_currency=$1, updated_at=NOW() WHERE user_id=$2`, [preferred_currency, user.id]);
      res.json({ ok: true, preferred_currency });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Exchange Rates ─────────────────────────────────────────────────────────
  app.get("/api/exchange-rates", async (_req, res) => {
    try {
      const { getExchangeRates } = await import("./exchangeRates");
      const data = await getExchangeRates();
      res.json(data);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // ── Profile privacy ────────────────────────────────────────────────────────
  app.get("/api/profile/privacy", requireAuth, async (req, res) => {
    const user = req.user as any;
    try {
      const { rows } = await pgPool.query(`SELECT is_public FROM profiles WHERE user_id=$1`, [user.id]);
      res.json({ is_public: rows[0]?.is_public ?? false });
    } catch (e: any) {
      console.error("[profile/privacy] Failed to load setting:", e.message);
      res.status(500).json({ error: "Could not load profile privacy setting" });
    }
  });

  app.patch("/api/profile/privacy", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { is_public } = req.body;
    if (typeof is_public !== 'boolean') return res.status(400).json({ error: 'is_public must be boolean' });
    try {
      let { rows } = await pgPool.query(
        `UPDATE profiles SET is_public=$1, updated_at=NOW() WHERE user_id=$2 RETURNING is_public`,
        [is_public, user.id],
      );
      if (!rows[0]) {
        // Existing deployments may have a profiles table without the expected
        // user_id unique constraint. Update first so changing privacy does not
        // depend on that constraint being available.
        ({ rows } = await pgPool.query(
          `INSERT INTO profiles (user_id, is_public)
           VALUES ($1, $2)
           ON CONFLICT DO NOTHING
           RETURNING is_public`,
          [user.id, is_public],
        ));
        if (!rows[0]) {
          ({ rows } = await pgPool.query(
            `UPDATE profiles SET is_public=$1, updated_at=NOW() WHERE user_id=$2 RETURNING is_public`,
            [is_public, user.id],
          ));
        }
      }
      if (!rows[0]) throw new Error("Could not find or create the profile privacy record");
      res.json({ ok: true, is_public: rows[0].is_public });
    } catch (e: any) {
      console.error("[profile/privacy] Failed to save setting:", e.message);
      res.status(500).json({ error: "Could not save profile privacy setting" });
    }
  });

  // ── Public profile view ────────────────────────────────────────────────────
  app.get("/api/profile/:userId/public", async (req, res) => {
    try {
      const { rows } = await pgPool.query(
        `SELECT p.display_name, p.username, p.bio, p.avatar_url, p.is_public, u.wallet_address
         FROM profiles p JOIN users u ON u.id=p.user_id
         WHERE p.user_id=$1 LIMIT 1`,
        [req.params.userId]
      );
      if (!rows[0]) return res.status(404).json({ error: 'User not found' });
      if (!rows[0].is_public) return res.status(403).json({ error: 'This profile is private' });
      res.json(rows[0]);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Telegram alert test ────────────────────────────────────────────────────
  app.post("/api/profile/telegram-test", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { chat_id, bot_token } = req.body;
    const profile = await storage.getUserProfile(user.id);
    const chatId = chat_id ?? (profile as any)?.telegram_chat_id ?? "";
    if (!chatId) return res.status(400).json({ ok: false, error: "No Telegram chat ID provided. Set it in your profile or pass chat_id." });
    const result = await testTelegramConnection(chatId, bot_token);
    res.json(result);
  });

  // ── WhatsApp — admin config ────────────────────────────────────────────────
  app.get("/api/admin/whatsapp-config", requireAdmin, async (_req, res) => {
    const cfg = await getWhatsAppConfig();
    // Never expose the full access token to the client — just mask it
    res.json({
      enabled:       cfg.enabled,
      phoneNumberId: cfg.phoneNumberId,
      accessTokenSet: cfg.accessToken.length > 0,
      accessTokenMasked: cfg.accessToken.length > 8
        ? cfg.accessToken.slice(0, 6) + "•".repeat(12) + cfg.accessToken.slice(-4)
        : cfg.accessToken ? "•".repeat(cfg.accessToken.length) : "",
      businessId:    cfg.businessId,
    });
  });

  app.post("/api/admin/whatsapp-config", requireAdmin, async (req, res) => {
    const { enabled, phoneNumberId, accessToken, businessId } = req.body;
    await saveWhatsAppConfig({
      ...(enabled       !== undefined && { enabled: Boolean(enabled) }),
      ...(phoneNumberId !== undefined && { phoneNumberId: String(phoneNumberId).trim() }),
      ...(accessToken   !== undefined && accessToken !== "" && { accessToken: String(accessToken).trim() }),
      ...(businessId    !== undefined && { businessId: String(businessId).trim() }),
    });
    res.json({ ok: true });
  });

  app.post("/api/admin/whatsapp-test", requireAdmin, async (req, res) => {
    const { to, message, phoneNumberId, accessToken } = req.body;
    if (!to) return res.status(400).json({ ok: false, error: "Recipient phone number (to) is required" });
    // If a custom message is provided, send it directly instead of the test template
    if (message && message.trim()) {
      const result = await sendWhatsAppMessage(to, message.trim(), {
        enabled: true,
        phoneNumberId: phoneNumberId || (await getWhatsAppConfig()).phoneNumberId,
        accessToken: accessToken || (await getWhatsAppConfig()).accessToken,
        businessId: '',
      });
      return res.json(result);
    }
    const result = await testWhatsAppConnection(to, { phoneNumberId, accessToken });
    res.json(result);
  });

  // ── WhatsApp — bulk broadcast (admin) ──────────────────────────────────────
  app.post("/api/admin/whatsapp-broadcast", requireAdmin, async (req, res) => {
    const { numbers, message } = req.body;
    if (!Array.isArray(numbers) || numbers.length === 0) return res.status(400).json({ ok: false, error: "numbers array required" });
    if (!message || !message.trim()) return res.status(400).json({ ok: false, error: "message required" });
    const cfg = await getWhatsAppConfig();
    if (!cfg.enabled) return res.status(400).json({ ok: false, error: "WhatsApp not enabled in admin config" });
    let ok = 0, fail = 0;
    const errors: string[] = [];
    for (const num of numbers) {
      const result = await sendWhatsAppMessage(num, message.trim(), cfg);
      if (result.ok) ok++; else { fail++; errors.push(`${num}: ${result.error}`); }
    }
    res.json({ ok: true, sent: ok, failed: fail, errors: errors.slice(0, 10) });
  });

  // ── WhatsApp — user test ───────────────────────────────────────────────────
  app.post("/api/profile/whatsapp-test", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { phone } = req.body;
    const profile = await storage.getUserProfile(user.id);
    const to = phone ?? (profile as any)?.metadata?.whatsapp_number ?? "";
    if (!to) return res.status(400).json({ ok: false, error: "No WhatsApp number set. Add it in your profile first." });
    const result = await testWhatsAppConnection(to);
    res.json(result);
  });

  // ── Telegram send direct message (admin/founder) ───────────────────────────
  app.post("/api/admin/telegram-send", async (req, res) => {
    const user = req.user as any;
    if (!user || !["admin", "founder"].includes(user.role)) return res.status(403).json({ error: "Forbidden" });
    const { chat_id, message } = req.body;
    if (!chat_id || !message) return res.status(400).json({ error: "chat_id and message required" });
    const result = await sendTelegramMessage(chat_id, message);
    res.json(result);
  });

  // PUT is an alias for PATCH (Profile.tsx uses PUT)
  app.put("/api/profile", requireAuth, async (req, res) => {
    const user = req.user as any;
    // Username uniqueness check
    if (req.body.username) {
      const existing = await storage.getUserProfileByUsername(req.body.username.trim().toLowerCase());
      if (existing && (existing as any).userId !== user.id) return res.status(409).json({ error: "Username taken" });
    }
    const profile = await storage.updateUserProfile(user.id, req.body);
    res.json(profile);
  });

  // ── Wallets ────────────────────────────────────────────────────────────────
  app.get("/api/wallets/addresses", requireAuth, async (req, res) => {
    const user = req.user as any;
    const wallets = await storage.getUserWallets(user.id);
    res.json(wallets.map((wallet: any) => wallet.address).filter((address: unknown) => typeof address === "string"));
  });

  app.get("/api/wallets", requireAuth, async (req, res) => {
    const user = req.user as any;
    const data = await storage.getUserWallets(user.id);
    // Decrypt seeds on the way out (transparent to client)
    const decrypted = data.map((w: any) => ({
      ...w,
      encrypted_seed: w.encryptedSeed ? decryptSeed(w.encryptedSeed) : '',
      encryptedSeed: w.encryptedSeed ? decryptSeed(w.encryptedSeed) : '',
    }));
    res.json(decrypted);
  });

  app.post("/api/wallets", requireAuth, async (req, res) => {
    const user = req.user as any;
    try {
      const { address, encrypted_seed = "", pin_hash = "" } = req.body;
      if (!address) return res.status(400).json({ error: "address required" });
      const seedToStore = encryptSeed(encrypted_seed);
      const row = await storage.insertWallet({ userId: user.id, address, encryptedSeed: seedToStore, pinHash: pin_hash });
      res.json(row);
    } catch (err: any) {
      console.error("[wallets] create error:", err.message);
      res.status(500).json({ error: err.message ?? "Failed to create wallet" });
    }
  });

  app.delete("/api/wallets/:id", requireAuth, async (req, res) => {
    const user = req.user as any;
    await storage.deleteWallet(req.params.id, user.id);
    res.json({ ok: true });
  });

  app.patch("/api/wallets/:id", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { encrypted_seed, pin_hash } = req.body;
    const row = await storage.updateWallet(req.params.id, user.id, {
      ...(encrypted_seed !== undefined ? { encryptedSeed: encryptSeed(encrypted_seed) } : {}),
      ...(pin_hash !== undefined ? { pinHash: pin_hash } : {}),
    });
    if (!row) return res.status(404).json({ error: 'Wallet not found' });
    res.json(row);
  });

  // ── Transactions ───────────────────────────────────────────────────────────
  app.get("/api/transactions", requireAuth, async (req, res) => {
    const user = req.user as any;
    const limit  = Math.min(parseInt(req.query.limit  as string ?? '50')  || 50,  200);
    const offset = parseInt(req.query.offset as string ?? '0') || 0;
    try {
      if (user._isAdmin) {
        const { rows } = await pgPool.query(
          `SELECT id, from_address AS "fromAddress", to_address AS "toAddress",
                  amount, fee, tx_hash AS "txHash", status,
                  block_height AS "blockHeight", wallet_id AS "walletId",
                  user_id AS "userId", network, created_at AS "createdAt", confirmed_at AS "confirmedAt"
           FROM transactions ORDER BY created_at DESC LIMIT $1 OFFSET $2`,
          [limit, offset]
        );
        const total = await pgPool.query(`SELECT COUNT(*) FROM transactions`);
        return res.json({ transactions: rows, total: parseInt(total.rows[0]?.count ?? '0'), limit, offset });
      }
      const { rows } = await pgPool.query(
        `SELECT DISTINCT t.id,
                t.from_address AS "fromAddress", t.to_address AS "toAddress",
                t.amount, t.fee, t.tx_hash AS "txHash", t.status,
                t.block_height AS "blockHeight", t.wallet_id AS "walletId",
                t.user_id AS "userId", t.network AS "network",
                COALESCE(t.token_symbol, 'GYD') AS "tokenSymbol",
                t.created_at AS "createdAt", t.confirmed_at AS "confirmedAt"
         FROM transactions t
         WHERE t.user_id = $1
            OR LOWER(t.to_address) IN (SELECT LOWER(address) FROM wallets WHERE user_id = $1)
         ORDER BY t.created_at DESC LIMIT $2 OFFSET $3`,
        [user.id, limit, offset]
      );
      const countRes = await pgPool.query(
        `SELECT COUNT(DISTINCT t.id) FROM transactions t
         WHERE t.user_id = $1 OR LOWER(t.to_address) IN (SELECT LOWER(address) FROM wallets WHERE user_id = $1)`,
        [user.id]
      );
      res.json({ transactions: rows, total: parseInt(countRes.rows[0]?.count ?? '0'), limit, offset });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/transactions", requireAuth, async (req, res) => {
    try {
      const user = req.user as any;
      const row = await storage.insertTransaction({ ...req.body, userId: user.id });
      res.json(row);

      storage.awardXpOnce(user.id, 'first_transaction', 50, 'First transaction on GYDSchain! +50 XP').catch(() => {});
      broadcastActivity({ type: 'transaction', title: 'New Transaction', detail: `${req.body.type ?? 'transfer'} · ${req.body.amount ?? ''} ${req.body.tokenSymbol ?? req.body.token_symbol ?? ''}`.trim(), user: user.username ?? (user.walletAddress ?? '').slice(0, 10), ip: req.ip ?? undefined });

      // ── Broadcast to GYDSchain network (fire-and-forget after response) ──────
      const fromAddress = req.body.from_address ?? req.body.fromAddress ?? '';
      const toAddress   = req.body.to_address   ?? req.body.toAddress   ?? '';
      const amountEther = parseFloat(req.body.amount ?? '0');
      const signedRaw   = req.body.signed_raw_tx ?? req.body.signedRawTx ?? undefined;

      if (fromAddress && toAddress && amountEther > 0) {
        broadcastTransfer({
          fromAddress,
          toAddress,
          amountEther,
          signedRawTx: signedRaw,
          chainId: parseInt(process.env.GYDS_CHAIN_ID ?? '198282'),
        }).then(async (broadcast) => {
          const txId = row.id;
          console.log(`[chain] tx ${txId} → onChain=${broadcast.onChain} hash=${broadcast.txHash} endpoint=${broadcast.endpoint ?? 'n/a'}${broadcast.error ? ' err=' + broadcast.error : ''}`);

          if (broadcast.onChain) {
            await pgPool.query(
              `UPDATE transactions SET tx_hash=$1, status='pending' WHERE id=$2`,
              [broadcast.txHash, txId]
            );
            // Poll for confirmation in background
            pollForConfirmation(broadcast.txHash).then(async ({ confirmed, blockNumber }) => {
              if (confirmed) {
                await pgPool.query(
                  `UPDATE transactions SET status='confirmed', confirmed_at=NOW() WHERE id=$1`,
                  [txId]
                );
                console.log(`[chain] tx ${txId} confirmed at block ${blockNumber}`);
                broadcastActivity({ type: 'transaction', title: 'Transaction Confirmed', detail: `${req.body.type ?? 'transfer'} · ${req.body.amount ?? ''} GYDS confirmed on-chain`, user: user.username ?? '', ip: req.ip ?? undefined });
              }
            }).catch((e) => console.warn('[chain] poll error:', e.message));
          }
        }).catch((e) => console.warn('[chain] broadcast error:', e.message));
      }
    } catch (err: any) {
      console.error('[transactions] insert error:', err.message);
      res.status(500).json({ error: err.message ?? 'Failed to submit transaction' });
    }
  });

  // ── RPC health check endpoint ──────────────────────────────────────────────
  app.get("/api/chain/health", requireAuth, async (_req, res) => {
    const health = await checkRpcHealth();
    res.json(health);
  });

  // ── RPC URL env config (admin) ─────────────────────────────────────────────
  app.get("/api/admin/rpc-url", requireAdmin, (_req, res) => {
    res.json({ rpcUrl: process.env.GYDS_RPC_URL ?? '' });
  });
  app.post("/api/admin/rpc-url", requireAdmin, async (req, res) => {
    const { rpcUrl } = req.body ?? {};
    if (!rpcUrl || typeof rpcUrl !== 'string') {
      res.status(400).json({ ok: false, error: 'rpcUrl required' }); return;
    }
    const trimmed = rpcUrl.trim();
    process.env.GYDS_RPC_URL = trimmed;
    try {
      const envPath = path.resolve('.env');
      let content = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
      if (/^GYDS_RPC_URL=.*/m.test(content)) {
        content = content.replace(/^GYDS_RPC_URL=.*/m, `GYDS_RPC_URL=${trimmed}`);
      } else {
        content += `\nGYDS_RPC_URL=${trimmed}\n`;
      }
      fs.writeFileSync(envPath, content, 'utf8');
    } catch {}
    res.json({ ok: true, rpcUrl: trimmed });
  });

  // ── Server IP helper (admin) ───────────────────────────────────────────────
  app.get("/api/admin/server-ip", requireAdmin, (_req, res) => {
    const ifaces = os.networkInterfaces();
    const ips: string[] = [];
    for (const iface of Object.values(ifaces)) {
      if (!iface) continue;
      for (const alias of iface) {
        if (alias.family === 'IPv4' && !alias.internal) ips.push(alias.address);
      }
    }
    res.json({ ips, primary: ips[0] ?? '127.0.0.1' });
  });

  // ── Add node by URL (admin/founder — auto-resolves localhost) ──────────────
  app.post("/api/admin/nodes/add-url", requireAdmin, async (req, res) => {
    const user = req.user as any;
    const { url, nodeType = 'rpcnode', wireguardPublicKey: submittedWireguardKey } = req.body ?? {};
    if (!url || typeof url !== 'string') {
      return res.status(400).json({ ok: false, error: 'url is required' });
    }
    const supportedNodeTypes = new Set([
      'rpcnode', 'rpc', 'fullnode', 'litenode', 'lite', 'boostnode',
      'validatornode', 'validator', 'genesis', 'bootnode',
    ]);
    if (typeof nodeType !== 'string' || !supportedNodeTypes.has(nodeType.trim().toLowerCase())) {
      return res.status(400).json({ ok: false, error: 'Choose a supported node type.' });
    }

    const parsedTarget = parseNodeRpcTarget(url);
    if (!parsedTarget) {
      return res.status(400).json({
        ok: false,
        error: 'Enter a valid JSON-RPC URL, for example http://203.0.113.10:8545, https://rpc.example.com, or 203.0.113.10:8545.',
      });
    }
    const { host, port, rpcUrl: normalizedRpcUrl } = parsedTarget;
    const vpnIp = normalizeVpnIp(req.body?.vpnIp ?? req.body?.vpn_ip ?? null);
    if (vpnIp === undefined) {
      return res.status(400).json({
        ok: false,
        error: 'VPN IP must be a valid IPv4 address (for example 10.0.0.4), or leave it blank.',
      });
    }

    const isLoopback = isLoopbackNodeHost(host);

    // For loopback nodes use the LOCAL: sentinel so the UI shows them as local.
    // Remote nodes keep the node operator's own public key.
    const registeredWireguardKey = isLoopback
      ? `LOCAL:${port}`
      : (typeof submittedWireguardKey === 'string' && submittedWireguardKey.trim()
        ? submittedWireguardKey.trim()
        : null);

    try {
      const probe = await probeNodeRpcWithLocalFallback(normalizedRpcUrl, host, port);
      const row = await storage.insertNode({
        nodeType: normalizeNodeTypeAlias(nodeType),
        hostname: host,
        ipAddress: host,
        rpcPort: port,
        rpcUrl: normalizedRpcUrl,
        vpnIp,
        wireguardPublicKey: registeredWireguardKey,
        userId: user.id,
        isApproved: true,
        approvedBy: user.id,
        approvedAt: new Date(),
        isOnline: probe.online,
        isSynced: false,
        ...(probe.online ? { lastHeartbeat: new Date() } : {}),
        ...(probe.blockHeight === undefined ? {} : { lastBlockHeight: probe.blockHeight }),
      });
      return res.json({ ok: true, node: row, probe: { ...probe, rpcUrl: normalizedRpcUrl } });
    } catch (error: any) {
      console.error('[nodes/add-url] registration failed:', error?.message ?? error);
      return res.status(500).json({
        ok: false,
        error: 'The node could not be saved. Check the database connection and node_installations schema, then try again.',
      });
    }
  });

  // ── Node Installations ─────────────────────────────────────────────────────
  // In-memory ping history ring buffer (max 40 entries per node)
  const PING_HISTORY_MAX = 40;
  const pingHistory = new Map<string, Array<{ ts: number; online: boolean; latencyMs: number | null; blockHeight: number | null; peerCount: number | null }>>();
  const pushPingHistory = (nodeId: string, entry: { online: boolean; latencyMs: number | null; blockHeight: number | null; peerCount: number | null }) => {
    const buf = pingHistory.get(nodeId) ?? [];
    buf.push({ ...entry, ts: Date.now() });
    if (buf.length > PING_HISTORY_MAX) buf.splice(0, buf.length - PING_HISTORY_MAX);
    pingHistory.set(nodeId, buf);
  };

  app.get("/api/nodes", requireAuth, async (req, res) => {
    const user = req.user as any;
    const data = user._isAdmin
      ? await storage.getAllNodes()
      : await storage.getUserNodes(user.id);
    res.json(data);
  });

  // ── RPC Status (public — used by Explorer header without login) ───────────
  app.get("/api/nodes/rpc-status", (_req, res) => {
    const all = (testNodeManager.status as any)() as any;
    const prioritized = ["rpc", "fullnode", "boostnode", "lite", "validator"];
    const externalUrls: Record<string, string> = {
      mainnet: process.env.GYDS_RPC_URL || "http://localhost:8545",
      testnet: process.env.GYDS_TESTNET_RPC_URL || "http://localhost:8600",
      devnet: process.env.GYDS_DEVNET_RPC_URL || "http://localhost:8700",
    };
    const NETS   = ALL_NETWORKS;
    const NTYPES = ["rpc", "lite", "fullnode", "boostnode", "validator", "genesis", "bootnode"] as const;
    const result: any = { externalUrls };
    for (const network of NETS) {
      const netStatus = all[network] ?? {};
      const running = NTYPES
        .filter(t => netStatus[t]?.running)
        .map(t => ({ type: t, port: netStatus[t].port, blockHeight: netStatus[t].blockHeight, peers: netStatus[t].peers }))
        .sort((a, b) => prioritized.indexOf(a.type) - prioritized.indexOf(b.type));
      result[network] = {
        hasLocal: running.length > 0, running,
        proxyUrl: running.length > 0 ? `/api/rpc?network=${network}` : null,
        bestType: running[0]?.type ?? null,
        externalUrl: externalUrls[network],
      };
    }
    res.json(result);
  });

  app.get("/api/nodes/:id", requireAuth, async (req, res) => {
    try {
      const { rows } = await pgPool.query(
        `SELECT ni.*, u.email FROM node_installations ni LEFT JOIN users u ON u.id=ni.user_id WHERE ni.id=$1`,
        [req.params.id]
      );
      if (!rows.length) return res.status(404).json({ error: 'Not found' });
      const r = rows[0];
      res.json({
        id: r.id, userId: r.user_id, nodeType: r.node_type,
        ipAddress: r.ip_address, hostname: r.hostname, rpcPort: r.rpc_port,
        rpcUrl: r.rpc_url ?? null,
        vpnIp: r.vpn_ip ?? null,
        wireguardPublicKey: r.wireguard_public_key,
        isOnline: r.is_online, isApproved: r.is_approved, isSynced: r.is_synced,
        lastBlockHeight: r.last_block_height, peerCount: r.peer_count,
        lastHeartbeat: r.last_heartbeat, createdAt: r.created_at,
        storageSizeGb: r.storage_size_gb ?? 0,
        diskUsedGb: Number(r.disk_used_gb ?? 0),
        profiles: { email: r.email },
      });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/nodes/:id/enode", requireAdmin, async (req, res) => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const { rows } = await pgPool.query(
        `SELECT ip_address, hostname, rpc_port, wireguard_public_key
         FROM node_installations WHERE id=$1`,
        [req.params.id],
      );
      if (!rows.length) return res.status(404).json({ error: "Node not found" });

      const node = rows[0];
      const localPort = typeof node.wireguard_public_key === "string" && node.wireguard_public_key.startsWith("LOCAL:")
        ? Number(node.wireguard_public_key.slice("LOCAL:".length))
        : null;
      const host = localPort ? "127.0.0.1" : String(node.ip_address || node.hostname || "").trim();
      const port = localPort || Number(node.rpc_port || 8545);
      if (!host) return res.status(400).json({ error: "Node has no IP address or hostname configured" });
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return res.status(400).json({ error: "Node has an invalid RPC port configured" });
      }

      const authorityHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
      const rpcUrl = new URL(`http://${authorityHost}:${port}`);
      const controller = new AbortController();
      timeout = setTimeout(() => controller.abort(), 5000);
      const methods = ["admin_nodeInfo", "net_enode"] as const;

      for (const method of methods) {
        const rpcRes = await fetch(rpcUrl, {
          method: "POST",
          signal: controller.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", method, params: [], id: 1 }),
        });
        if (!rpcRes.ok) continue;

        const payload: any = await rpcRes.json().catch(() => null);
        const candidate = method === "net_enode" ? payload?.result : payload?.result?.enode;
        if (typeof candidate !== "string" || candidate.length > 2048 || /\s/.test(candidate)) continue;

        try {
          const parsed = new URL(candidate);
          const enodePort = Number(parsed.port);
          if (parsed.protocol !== "enode:" || !parsed.username || !parsed.hostname ||
              !Number.isInteger(enodePort) || enodePort < 1 || enodePort > 65535) {
            continue;
          }
        } catch {
          continue;
        }

        return res.json({ enode: candidate, source: method });
      }

      return res.status(502).json({
        error: "The node RPC did not return an enode. Ensure net_enode or admin_nodeInfo is enabled.",
      });
    } catch (e: any) {
      const message = e?.name === "AbortError"
        ? "Timed out while requesting enode information from the node"
        : e?.message || "Failed to request enode information from the node";
      return res.status(502).json({ error: message });
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  });

  app.get("/api/nodes/:id/ping-history", requireAdmin, async (req, res) => {
    res.json(pingHistory.get(req.params.id) ?? []);
  });

  const insertRegisteredNode = async (user: any, body: any) => {
    const isPrivileged = Boolean(user._isAdmin || user._isFounder);
    const b = body ?? {};
    const rpcPort = Number(b.rpcPort ?? b.rpc_port ?? 8545);
    if (!Number.isInteger(rpcPort) || rpcPort < 1 || rpcPort > 65535) {
      return { error: "RPC port must be between 1 and 65535." } as const;
    }

    const rawTarget = [b.rpcUrl, b.rpc_url, b.ipAddress, b.ip_address, b.hostname]
      .find((value) => typeof value === "string" && value.trim()) as string | undefined;
    const parsedTarget = rawTarget ? parseNodeRpcTarget(rawTarget, rpcPort) : null;
    if (rawTarget && !parsedTarget) {
      return { error: "Enter a valid node address or JSON-RPC URL (for example 203.0.113.10, https://rpc.example.com, or http://127.0.0.1:8545)." } as const;
    }

    const host = parsedTarget?.host ?? null;
    const port = parsedTarget?.port ?? rpcPort;
    const rpcUrl = parsedTarget?.rpcUrl ?? null;
    const vpnIp = normalizeVpnIp(b.vpnIp ?? b.vpn_ip ?? null);
    if (vpnIp === undefined) {
      return { error: "VPN IP must be a valid IPv4 address (for example 10.0.0.4), or leave it blank." } as const;
    }
    const hostname = host;
    const ipAddress = host;
    const isLoopback = Boolean(host && isLoopbackNodeHost(host));
    const probe = isPrivileged && rpcUrl
      ? await probeNodeRpcWithLocalFallback(rpcUrl, host, port)
      : null;
    const network = typeof b.network === "string" && ["mainnet", "testnet", "devnet"].includes(b.network)
      ? b.network
      : "mainnet";
    const row = await storage.insertNode({
      nodeType: normalizeNodeTypeAlias(b.nodeType ?? b.node_type ?? 'litenode'),
      hostname,
      ipAddress,
      rpcPort: port,
      rpcUrl,
      vpnIp,
      network,
      wireguardPublicKey: isLoopback
        ? `LOCAL:${port}`
        : (b.wireguardPublicKey ?? b.wireguard_public_key ?? null),
      userId: user.id,
      // Only an admin/founder can approve a node; client-supplied approval is ignored.
      isApproved: isPrivileged,
      approvedBy: isPrivileged ? user.id : null,
      approvedAt: isPrivileged ? new Date() : null,
      isOnline: probe?.online ?? false,
      isSynced: false,
      ...(probe?.online ? { lastHeartbeat: new Date() } : {}),
      ...(probe?.blockHeight === undefined ? {} : { lastBlockHeight: probe.blockHeight }),
    });
    return { row, probe };
  };

  app.post("/api/nodes", requireAuth, async (req, res) => {
    const user = req.user as any;
    const result = await insertRegisteredNode(user, req.body);
    if ("error" in result) return res.status(400).json({ error: result.error });
    res.json(result.probe ? { ...result.row, probe: result.probe } : result.row);
    storage.awardXpOnce(user.id, 'first_node', 200, 'First node installed on GYDSchain! +200 XP').catch(() => {});
  });

  // ── /api/node-installations aliases (legacy compat) ────────────────────────
  app.get("/api/node-installations", requireAuth, async (req, res) => {
    const user = req.user as any;
    const data = user._isAdmin ? await storage.getAllNodes() : await storage.getUserNodes(user.id);
    res.json(data);
  });
  app.post("/api/node-installations", requireAuth, async (req, res) => {
    const user = req.user as any;
    const result = await insertRegisteredNode(user, req.body);
    if ("error" in result) return res.status(400).json({ error: result.error });
    res.json(result.probe ? { ...result.row, probe: result.probe } : result.row);
    storage.awardXpOnce(user.id, 'first_node', 200, 'First node installed on GYDSchain! +200 XP').catch(() => {});
  });
  app.delete("/api/node-installations/:id", requireAuth, async (req, res) => {
    await storage.deleteNode(req.params.id); res.json({ ok: true });
  });

  app.patch("/api/nodes/:id", requireAdmin, async (req, res) => {
    const updates: Record<string, any> = { ...(req.body ?? {}) };
    if ("vpnIp" in updates || "vpn_ip" in updates) {
      const vpnIp = normalizeVpnIp(updates.vpnIp ?? updates.vpn_ip);
      if (vpnIp === undefined) {
        return res.status(400).json({ error: "VPN IP must be a valid IPv4 address (for example 10.0.0.4), or leave it blank." });
      }
      updates.vpnIp = vpnIp;
      delete updates.vpn_ip;
    }
    const row = await storage.updateNode(req.params.id, updates);
    res.json(row);
    if (updates.isApproved === true) {
      broadcastActivity({ type: 'node_approved', title: 'Node Approved', detail: `Node ${req.params.id.slice(0, 8)}… approved`, user: (req.user as any)?.username });
    }
  });

  // Dedicated approval action. Keeping this separate from the general node
  // update avoids proxy/client handling differences for the admin action and
  // ensures errors are always returned as JSON.
  app.post("/api/nodes/:id/approval", requireAdmin, async (req, res) => {
    try {
      const approved = req.body?.approved === true;
      const row = await storage.updateNode(req.params.id, {
        isApproved: approved,
        approvedBy: approved ? (req.user as any)?.id : null,
        approvedAt: approved ? new Date() : null,
      });
      if (!row) return res.status(404).json({ error: "Node not found" });
      let updatedRow = row;
      if (approved) {
        const rpcUrl = resolveNodeRpcUrl(row as any);
        if (rpcUrl) {
          const host = (row as any).ipAddress || (row as any).hostname || null;
          const port = Number((row as any).rpcPort || 8545);
          const probe = await probeNodeRpcWithLocalFallback(
            rpcUrl,
            host,
            Number.isInteger(port) && port > 0 && port <= 65535 ? port : null,
          );
          updatedRow = (await storage.updateNode(req.params.id, probe.online
            ? {
                isOnline: true,
                lastHeartbeat: new Date(),
                ...(probe.blockHeight === undefined ? {} : { lastBlockHeight: probe.blockHeight }),
              }
            : { isOnline: false })) ?? row;
        }
        broadcastActivity({
          type: 'node_approved',
          title: 'Node Approved',
          detail: `Node ${req.params.id.slice(0, 8)}… approved`,
          user: (req.user as any)?.username,
        });
      }
      return res.json({ ok: true, node: updatedRow });
    } catch (e: any) {
      console.error("[nodes] approval update failed:", e);
      return res.status(500).json({ error: e?.message || "Failed to update node approval" });
    }
  });

  app.delete("/api/nodes/:id", requireAuth, async (req, res) => {
    await storage.deleteNode(req.params.id);
    res.json({ ok: true });
  });

  // ── Documentation ──────────────────────────────────────────────────────────
  app.get("/api/docs", async (_req, res) => {
    const data = await storage.getAllDocs();
    res.json(data);
  });

  app.get("/api/docs/:slug", async (req, res) => {
    const doc = await storage.getDoc(req.params.slug);
    if (!doc) return res.status(404).json({ error: "Not found" });
    res.json(doc);
  });

  app.put("/api/docs/:slug", requireAdmin, async (req, res) => {
    const row = await storage.upsertDoc(req.params.slug, req.body);
    res.json(row);
  });

  // ── Admin Config ───────────────────────────────────────────────────────────
  app.get("/api/config", async (req, res) => {
    const data = await storage.getAllConfigs();
    // Filter sensitive keys for non-admins
    const user = req.user as any;
    const isAdmin = user?._isAdmin || user?._isFounder;
    const filtered = isAdmin ? data : data.filter((c: any) => !String(c.configKey).startsWith("secret_"));
    res.json(filtered);
  });

  app.get("/api/config/:key", async (req, res) => {
    if (req.params.key === "wireguard_server") {
      const user = req.user as any;
      if (!req.isAuthenticated()) return res.status(401).json({ error: "Unauthorized" });
      if (!user?._isAdmin && !user?._isFounder) return res.status(403).json({ error: "Forbidden" });
      const config = await getWireGuardConfig();
      return res.json({
        config: getWireGuardPublicConfig(config),
        remoteReady: getMissingRemoteSettings(config).length === 0,
      });
    }
    const row = await storage.getConfig(req.params.key);
    if (!row) return res.json(null);
    res.json(row);
  });

  app.post("/api/config", requireAdmin, async (req, res) => {
    const user = req.user as any;
    const { key, value } = req.body;
    const row = await storage.upsertConfig(key, value, user.id);
    if (key === "ai_firewall_settings") {
      if (typeof value?.enabled === "boolean") setApplicationFirewallEnabled(value.enabled);
      await refreshSecuritySettings();
    }
    res.json(row);
  });

  // ── Token Operations ───────────────────────────────────────────────────────
  // Drizzle returns camelCase JS keys (operationType, walletAddress, ...) while
  // the frontend (BurnMintManager) expects the snake_case shape it POSTs with.
  // Map + coerce numeric strings to numbers here so the History tab doesn't
  // crash on `op.operation_type.toUpperCase()` against an undefined field.
  const toSnakeOperation = (r: any) => {
    const onChain = Boolean(r.onChain ?? r.on_chain);
    return {
      id: r.id,
      operation_type: r.operationType ?? r.operation_type,
      amount: Number(r.amount),
      usdt_amount: Number(r.usdtAmount ?? r.usdt_amount ?? 0),
      wallet_address: r.walletAddress ?? r.wallet_address,
      tx_hash: onChain ? (r.txHash ?? r.tx_hash) : null,
      created_by: r.createdBy ?? r.created_by,
      created_at: r.createdAt ?? r.created_at,
      status: r.status,
      network: r.network,
      on_chain: onChain,
      on_chain_error: r.onChainError ?? r.on_chain_error ?? null,
    };
  };

  app.get("/api/token-operations", async (_req, res) => {
    const data = await storage.getTokenOperations();
    res.json((data as any[]).map(toSnakeOperation));
  });

  app.post("/api/token-operations", requireAdmin, async (req, res) => {
    const user = req.user as any;
    const body = req.body ?? {};
    const { operation_type, usdt_amount, wallet_address, tx_hash, amount, ...rest } = body;
    const opType = operation_type ?? rest.operationType;

    let finalTxHash = tx_hash ?? rest.txHash;
    let onChain = false;
    let onChainError: string | undefined;
    const reqNetwork = (["mainnet","testnet","devnet"].includes(body.network)
      ? body.network : "mainnet") as "mainnet" | "testnet" | "devnet";
    const targetAddress = String(wallet_address ?? rest.walletAddress ?? "").trim().toLowerCase();

    // The treasury RPC is currently configured for Mainnet only. Never route
    // a Testnet/Devnet mint through it: that could move real Mainnet funds while
    // the admin expects a credit on another network.
    if (opType === "mint" && targetAddress && amount) {
      if (reqNetwork !== "mainnet") {
        onChainError = `Treasury transfers are currently available on Mainnet only; no real ${reqNetwork} transfer was sent.`;
      } else if (!hasTreasuryKey()) {
        onChainError = "Treasury transfer is not configured; no real blockchain transfer was sent.";
      } else {
        try {
          const result = await sendTreasuryTransfer(targetAddress, Number(amount));
          finalTxHash = result.txHash;
          onChain = true;
        } catch (err: any) {
          onChainError = err.message;
          // Preserve the ledger record, but let the caller distinguish this
          // from a real chain transfer.
        }
      }
    } else if (opType === "mint_gusd" && wallet_address && amount) {
      onChainError = "GUSD was recorded as an internal credit; the treasury transfer path only sends native GYDS.";
    }

    const row = await storage.insertTokenOperation({
      ...rest,
      amount,
      operationType: opType,
      usdtAmount: usdt_amount ?? rest.usdtAmount ?? 0,
      walletAddress: targetAddress,
      txHash: onChain ? finalTxHash : null,
      createdBy: user.id,
      network: reqNetwork,
      onChain,
      onChainError: onChainError ?? null,
    });

    // Only explicit test networks update the simulator. Mainnet ledger entries
    // must never be reflected as public-chain balances.
    if (reqNetwork !== "mainnet" && targetAddress && amount) {
      const amtNum = parseFloat(String(amount));
      if (amtNum > 0) {
        const tokenKey: "GYDS" | "GYD" | "GUSD" =
          opType?.includes("gusd") ? "GUSD" : opType?.includes("gyd") && !opType?.includes("gyds") ? "GYD" : "GYDS";
        const amountWei = BigInt(Math.round(amtNum * 1e18));
        creditAddress(reqNetwork, targetAddress, tokenKey, amountWei);
      }
    }

    res.json(toSnakeOperation(row));
  });

  // ── Treasury (real on-chain mint funding source) ───────────────────────────
  app.get("/api/admin/treasury/status", requireAdmin, async (_req, res) => {
    try {
      const configured = hasTreasuryKey();
      const address = getTreasuryAddress();
      let balance: string | null = null;
      let balanceError: string | undefined;
      if (address) {
        try {
          const result = await getTreasuryBalance();
          balance = result?.balance ?? null;
        } catch (err: any) {
          balanceError = err.message;
        }
      }
      res.json({ configured, address, balance, balanceError });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // Generates a fresh keypair server-side and returns it ONCE. Nothing is
  // persisted — the admin must copy the private key immediately and either
  // paste it into the Treasury Private Key field below, or set it as
  // TREASURY_PRIVATE_KEY in .env themselves, then fund the address on-chain.
  app.post("/api/admin/treasury/generate", requireAdmin, async (_req, res) => {
    try {
      const wallet = generateTreasuryWallet();
      res.json({ ...wallet, warning: "This private key is shown only once and is not stored anywhere. Copy it now — if you lose it before saving, you must generate a new wallet." });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Token Price ────────────────────────────────────────────────────────────
  // Drizzle's `numeric` columns are returned as strings by node-postgres; coerce
  // them to numbers here so every consumer (e.g. price.toFixed(...)) works.
  const coerceTokenPrice = (row: any) =>
    row && {
      ...row,
      price: Number(row.price),
      total_supply: Number(row.total_supply ?? row.totalSupply),
      circulating_supply: Number(row.circulating_supply ?? row.circulatingSupply),
      burned_total: Number(row.burned_total ?? row.burnedTotal),
    };

  app.get("/api/token-price", async (_req, res) => {
    const row = await storage.getTokenPrice();
    res.json(coerceTokenPrice(row));
  });

  app.patch("/api/token-price", requireAdmin, async (req, res) => {
    // BurnMintManager (frontend) PATCHes snake_case keys, but the Drizzle
    // schema/storage layer expects camelCase — map them so burns/mints
    // actually update circulating supply & burned totals instead of no-oping.
    const { circulating_supply, burned_total, total_supply, ...rest } = req.body;
    const row = await storage.updateTokenPrice({
      ...rest,
      ...(circulating_supply !== undefined ? { circulatingSupply: circulating_supply } : {}),
      ...(burned_total !== undefined ? { burnedTotal: burned_total } : {}),
      ...(total_supply !== undefined ? { totalSupply: total_supply } : {}),
    });
    res.json(coerceTokenPrice(row));
  });

  // ── Tokens ─────────────────────────────────────────────────────────────────
  app.get("/api/tokens", withCache(20_000), async (req, res) => {
    const network = req.query.network as string | undefined;
    let data = await storage.getActiveTokens();
    if (network && ['mainnet', 'testnet', 'devnet'].includes(network)) {
      data = (data as any[]).filter((t: any) => (t.networkType ?? t.network_type ?? 'testnet') === network);
    }
    res.json(data);
  });

  app.get("/api/tokens/deployment-readiness", async (_req, res) => {
    const readiness = await getTokenDeploymentReadiness();
    res.json(readiness);
  });

  // Search tokens by name/symbol/address (must come before /:id)
  app.get("/api/tokens/search", async (req, res) => {
    const q = String(req.query.q ?? "").trim();
    if (!q) return res.json([]);
    const all = await storage.getActiveTokens();
    const ql = q.toLowerCase();
    const matches = (all as any[]).filter((t: any) =>
      t.name?.toLowerCase().includes(ql) ||
      t.symbol?.toLowerCase().includes(ql) ||
      t.address?.toLowerCase() === ql
    );
    const limit = Number(req.query.limit ?? 10);
    const result = matches.slice(0, limit);
    res.json(limit === 1 ? (result[0] ?? null) : result);
  });

  app.get("/api/tokens/by-address/:address", async (req, res) => {
    const row = await storage.getTokenByAddress(req.params.address);
    if (!row) return res.status(404).json({ error: "Not found" });
    res.json(row);
  });

  app.get("/api/tokens/:id", async (req, res) => {
    const row = await storage.getToken(req.params.id);
    if (!row) return res.status(404).json({ error: "Not found" });
    res.json(row);
  });

  app.post("/api/tokens", requireAuth, async (req, res) => {
    const user = req.user as any;
    const readiness = await getTokenDeploymentReadiness();
    if (!readiness.ready) {
      return res.status(503).json({
        error: readiness.reason ?? "A verified GYDS mainnet RPC is required before token deployments can be saved.",
      });
    }

    const logoUrl = req.body?.logoUrl ?? null;
    if (logoUrl !== null && (typeof logoUrl !== "string" || logoUrl.length > 2_800_000)) {
      return res.status(400).json({ error: "Token logo must be a string smaller than 2 MB." });
    }

    let deployment;
    try {
      deployment = await verifyGrc20Deployment(req.body ?? {});
    } catch (error: any) {
      return res.status(422).json({ error: error?.message ?? "The token deployment could not be independently verified." });
    }

    const creatorProof = typeof req.body?.creatorProof === "string" ? req.body.creatorProof : "";
    let recoveredCreator: string;
    try {
      const proofMessage = makeTokenRegistrationProofMessage(user.id, deployment);
      recoveredCreator = getAddress(verifyMessage(proofMessage, creatorProof));
    } catch {
      return res.status(403).json({ error: "A wallet signature is required to link this deployment to your account." });
    }
    if (recoveredCreator !== deployment.creatorWallet) {
      return res.status(403).json({ error: "The token creator wallet did not sign the account-linking message." });
    }

    const duplicate = await pgPool.query(
      `SELECT id FROM tokens WHERE LOWER(address) = LOWER($1) LIMIT 1`,
      [deployment.contractAddress],
    );
    if (duplicate.rows.length) {
      return res.status(409).json({ error: "This contract address is already registered." });
    }

    let row;
    try {
      row = await storage.insertToken({
        creatorId: user.id,
        name: deployment.name,
        symbol: deployment.symbol,
        decimals: deployment.decimals,
        totalSupply: deployment.initialSupply,
        burnedSupply: "0",
        gydsLiquidity: "0",
        logoUrl,
        lpLockType: "none",
        lpUnlockTime: null,
        freezeEnabled: false,
        updateEnabled: false,
        mintEnabled: false,
        mintHolder: null,
        address: deployment.contractAddress,
        tokenStandard: "GRC-20",
        isActive: true,
        networkType: "mainnet",
        creatorWallet: deployment.creatorWallet,
        initialSupplyBaseUnits: deployment.initialSupplyBaseUnits,
        deploymentTxHash: deployment.deploymentTxHash,
        deploymentChainId: deployment.chainId,
        deploymentStatus: "confirmed",
        deploymentBlockNumber: deployment.deploymentBlockNumber,
        deploymentConfirmedAt: new Date(),
        verifiedInitialBalance: deployment.verifiedInitialBalanceBaseUnits,
        tokenOwnerAddress: null,
        mainnetPromotedAt: new Date(),
        marketCapUsd: "0",
        extraAuthorities: {},
      });
    } catch (error: any) {
      if (error?.code === "23505") {
        return res.status(409).json({ error: "This contract address is already registered." });
      }
      throw error;
    }

    invalidate("/api/tokens");
    res.status(201).json(row);
    storage.awardXpOnce(user.id, 'first_token', 300, 'First token launched on GYDSchain! +300 XP').catch(() => {});
  });

  app.patch("/api/tokens/:id", requireAuth, async (req, res) => {
    const user = req.user as any;
    const token = await storage.getToken(req.params.id);
    if (!token) return res.status(404).json({ error: "Token not found." });
    const isAdmin = Boolean(user?._isAdmin || user?._isFounder);
    if (token.creatorId !== user.id && !isAdmin) {
      return res.status(403).json({ error: "You do not own this token." });
    }

    const updates: Record<string, unknown> = {};
    const logoUrl = req.body?.logoUrl ?? req.body?.logo_url;
    if (logoUrl !== undefined) {
      if (logoUrl !== null && (typeof logoUrl !== "string" || logoUrl.length > 2_800_000)) {
        return res.status(400).json({ error: "Token logo must be a string smaller than 2 MB." });
      }
      updates.logoUrl = logoUrl;
    }
    if (isAdmin && (req.body?.isActive !== undefined || req.body?.is_active !== undefined)) {
      updates.isActive = Boolean(req.body.isActive ?? req.body.is_active);
    }
    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: "No supported token metadata changes were provided." });
    }

    const row = await storage.updateToken(req.params.id, updates as any);
    res.json(row);
  });

  // Renounce a token authority (mint/freeze/update) — permanent, creator only
  app.post("/api/tokens/:id/renounce", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { authorityType } = req.body;
    const allowed = ["mint", "freeze", "update"];
    if (!allowed.includes(authorityType)) return res.status(400).json({ error: "Invalid authorityType" });
    const token = await storage.getToken(req.params.id);
    if (!token) return res.status(404).json({ error: "Token not found" });
    if ((token as any).creatorId !== user.id && !user._isAdmin) return res.status(403).json({ error: "Not token creator" });
    if ((token as any).deploymentStatus === "confirmed") {
      return res.status(409).json({
        error: "This token is deployed on-chain. Authority renunciation is not supported here, and no on-chain transaction was sent.",
      });
    }
    const updates: Record<string, any> = {};
    updates[`${authorityType}Locked`] = true;
    updates[`${authorityType}Holder`] = null;
    const row = await storage.updateToken(req.params.id, updates);
    await storage.insertAuditLog({ userId: user.id, userEmail: user.email, action: `renounce_${authorityType}`, category: "token", targetType: "token", targetId: req.params.id, details: updates, ipAddress: req.ip ?? null });
    res.json(row);
  });

  // ── Token Launches ─────────────────────────────────────────────────────────
  app.get("/api/launches", async (_req, res) => {
    const data = await storage.getActiveLaunches();
    res.json(data);
  });
  app.get("/api/token-launches", async (_req, res) => {
    const data = await storage.getActiveLaunches();
    res.json(data);
  });

  app.post("/api/launches", requireAuth, async (req, res) => {
    const user = req.user as any;
    const row = await storage.insertLaunch({ ...req.body, creatorId: user.id });
    res.json(row);
  });
  app.post("/api/token-launches", requireAuth, async (req, res) => {
    const user = req.user as any;
    const row = await storage.insertLaunch({ ...req.body, creatorId: user.id });
    res.json(row);
  });

  // ── User Stablecoins ───────────────────────────────────────────────────────
  app.get("/api/stablecoins", async (_req, res) => {
    try {
      await ensureStablecoinDeploymentSchema();
      const { rows } = await pgPool.query(
        `SELECT * FROM user_stablecoins
         WHERE status='active' AND is_approved=true
           AND deployment_tx_hash IS NOT NULL AND address IS NOT NULL
         ORDER BY created_at DESC`,
      );
      res.json(rows.map(withoutRawDeploymentTransaction));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/stablecoins/my", requireAuth, async (req, res) => {
    const user = req.user as any;
    try {
      await ensureStablecoinDeploymentSchema();
      const { rows } = await pgPool.query(`SELECT * FROM user_stablecoins WHERE creator_id=$1 ORDER BY created_at DESC`, [user.id]);
      res.json(rows.map(withoutRawDeploymentTransaction));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/stablecoins/:id", async (req, res) => {
    try {
      await ensureStablecoinDeploymentSchema();
      const { rows } = await pgPool.query(
        `SELECT * FROM user_stablecoins
         WHERE id=$1 AND status='active' AND is_approved=true
           AND deployment_tx_hash IS NOT NULL AND address IS NOT NULL`,
        [req.params.id],
      );
      if (!rows[0]) return res.status(404).json({ error: 'Not found' });
      res.json(withoutRawDeploymentTransaction(rows[0]));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/stablecoins", requireAuth, async (req, res) => {
    const user = req.user as any;
    const isAdminOrFounder = user._isAdmin || user._isFounder;
    const client = await pgPool.connect();
    let transactionOpen = false;
    try {
      await ensureStablecoinDeploymentSchema();
      const {
        name, symbol, description, logoUrl, pegType, pegValue, basketWeights,
        collateralType, collateralRatio, liquidationThreshold, reserveAssets,
        stabilityFee, mintingFee, burnFee, websiteUrl, twitterUrl,
      } = req.body;

       if (!name || !symbol || !pegType || !collateralType)
        return res.status(400).json({ error: 'Missing required fields' });
       if (typeof logoUrl !== 'string' || !logoUrl.trim())
         return res.status(400).json({ error: 'A logo URL is required to create a stablecoin' });
       const normalizedLogoUrl = logoUrl.trim();
       const isDataImage = /^data:image\/(?:png|jpeg|jpg|webp|svg\+xml);base64,[a-z0-9+/=\s]+$/i.test(normalizedLogoUrl);
       let isPublicImageUrl = false;
       try {
         const parsed = new URL(normalizedLogoUrl);
         isPublicImageUrl = parsed.protocol === 'http:' || parsed.protocol === 'https:';
       } catch {}
       if (!isDataImage && !isPublicImageUrl)
         return res.status(400).json({ error: 'Logo must be a public http(s) image URL or an uploaded image file' });
       if (normalizedLogoUrl.length > 1_500_000)
         return res.status(413).json({ error: 'Logo file is too large' });

      // Reserved symbols
      const RESERVED = ['GYDS','GYD','ETH','BTC','USDC','USDT','DAI','BNB','SOL','MATIC'];
      if (RESERVED.includes(symbol.toUpperCase()))
        return res.status(400).json({ error: `Symbol "${symbol}" is reserved` });

      // Unique symbol check
      const { rows: existing } = await pgPool.query(
        `SELECT id FROM user_stablecoins WHERE UPPER(symbol)=UPPER($1) UNION SELECT id FROM tokens WHERE UPPER(symbol)=UPPER($1)`,
        [symbol]
      );
      if (existing.length) return res.status(409).json({ error: `Symbol "${symbol}" already exists` });

      // Max per user
      const { rows: [maxCfg] } = await pgPool.query(`SELECT config_value FROM admin_config WHERE config_key='stablecoin_max_per_user'`).catch(() => ({ rows: [] as any[] }));
      const maxPerUser = Number(maxCfg?.config_value) || 3;
      if (!isAdminOrFounder) {
        const { rows: myCount } = await pgPool.query(`SELECT COUNT(*) FROM user_stablecoins WHERE creator_id=$1`, [user.id]);
        if (Number(myCount[0].count) >= maxPerUser)
          return res.status(429).json({ error: `Maximum ${maxPerUser} stablecoins per user` });
      }

      // Collateral rule enforcement
      const MODELS: Record<string, { minRatio: number; minLiq: number }> = {
        over_collateralized: { minRatio: 150, minLiq: 110 },
        algorithmic:         { minRatio: 100, minLiq: 100 },
        hybrid:              { minRatio: 120, minLiq: 110 },
        fiat_backed:         { minRatio: 100, minLiq: 100 },
      };
      const model = MODELS[collateralType];
      if (!model) return res.status(400).json({ error: 'Invalid collateral type' });
      if (Number(collateralRatio) < model.minRatio)
        return res.status(400).json({ error: `Collateral ratio must be ≥ ${model.minRatio}% for ${collateralType}` });
      if (Number(liquidationThreshold) < model.minLiq)
        return res.status(400).json({ error: `Liquidation threshold must be ≥ ${model.minLiq}%` });
      if (Number(liquidationThreshold) >= Number(collateralRatio))
        return res.status(400).json({ error: 'Liquidation threshold must be less than collateral ratio' });

      // Fee validation
      if (Number(stabilityFee) < 0 || Number(stabilityFee) > 25)
        return res.status(400).json({ error: 'Stability fee must be 0%–25%' });
      if (Number(mintingFee) < 0 || Number(mintingFee) > 5)
        return res.status(400).json({ error: 'Minting fee must be 0%–5%' });
      if (Number(burnFee) < 0 || Number(burnFee) > 2)
        return res.status(400).json({ error: 'Burn fee must be 0%–2%' });

      // Creation fee (skip for admin/founder)
      const { rows: [feeCfg] } = await pgPool.query(`SELECT config_value FROM admin_config WHERE config_key='stablecoin_creation_fee'`).catch(() => ({ rows: [] as any[] }));
      const creationFee = Number(feeCfg?.config_value) || 10000;

      await client.query('BEGIN');
      transactionOpen = true;
      const reviewerIds = await getStablecoinReviewerIds(client);
      await client.query(`SELECT id FROM users WHERE id=$1 FOR UPDATE`, [user.id]);

      let creationTransaction: any = null;
       let feePayerAddress: string | null = null;
      if (!isAdminOrFounder && creationFee > 0) {
        const addresses = await getUserWalletAddresses(client, user.id);
        if (!addresses.length) {
          await client.query('ROLLBACK');
          transactionOpen = false;
          return res.status(400).json({ error: 'Link a wallet before creating a stablecoin.' });
        }
         let available = 0;
         for (const address of addresses) {
           const walletBalance = await getUserTokenBalance(client, [address], "GYDS");
           available += walletBalance;
           if (walletBalance + 1e-12 >= creationFee) {
             feePayerAddress = address;
             break;
           }
         }
         if (!feePayerAddress) {
          await client.query('ROLLBACK');
          transactionOpen = false;
          return res.status(400).json({ error: `Insufficient GYDS balance. Creation requires ${creationFee.toFixed(4)} GYDS; available: ${available.toFixed(4)} GYDS.` });
        }
      }

      const { rows: [newSc] } = await client.query(`
        INSERT INTO user_stablecoins
          (creator_id, name, symbol, description, logo_url, peg_type, peg_value, basket_weights,
           collateral_type, collateral_ratio, liquidation_threshold, reserve_assets,
           stability_fee, minting_fee, burn_fee, website_url, twitter_url, creation_fee_paid,
           status, is_approved)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
        RETURNING *`,
        [
          user.id, name.trim(), symbol.toUpperCase(), description || null, normalizedLogoUrl,
          pegType, String(pegValue || '1.00'), JSON.stringify(basketWeights || []),
          collateralType, String(collateralRatio), String(liquidationThreshold),
          JSON.stringify(Array.isArray(reserveAssets) ? reserveAssets : ['GYD','GYDS']),
          String(stabilityFee), String(mintingFee), String(burnFee),
          websiteUrl || null, twitterUrl || null,
          isAdminOrFounder ? '0' : String(creationFee),
           'pending_review',
           false,
        ]
      );
      await notifyStablecoinReviewers(client, newSc, reviewerIds);
       if (feePayerAddress) {
         const feeAddress = getStablecoinFeeAddress();
         const feeTransfer = await broadcastTransfer({
           fromAddress: feePayerAddress,
           toAddress: feeAddress,
           amountEther: creationFee,
           token: "GYDS",
           chainId: Number(process.env.GYDS_CHAIN_ID ?? 198282),
         });
         if (!feeTransfer.onChain) {
           throw new Error(feeTransfer.error ?? "The stablecoin creation fee transfer was rejected by the chain.");
         }
         const { rows: [feeTx] } = await client.query(
           `INSERT INTO transactions
              (from_address, to_address, amount, fee, tx_hash, status, user_id,
               token_symbol, block_height, confirmed_at, network)
            VALUES ($1,$2,$3,0,$4,'confirmed',$5,'GYDS',$6,NOW(),$7)
            RETURNING id, tx_hash AS "txHash", created_at AS "createdAt"`,
           [
             feePayerAddress, feeAddress, creationFee, feeTransfer.txHash,
             user.id, feeTransfer.blockNumber ?? null, process.env.GYDS_NETWORK ?? 'mainnet',
           ],
         );
         creationTransaction = feeTx;
       }
      await client.query('COMMIT');
      transactionOpen = false;
      res.status(201).json({
        ...withoutRawDeploymentTransaction(newSc),
        creationTransaction,
        creationFee: isAdminOrFounder ? 0 : creationFee,
      });
    } catch (e: any) {
      if (transactionOpen) await client.query('ROLLBACK').catch(() => {});
      res.status(500).json({ error: e.message });
    }
    finally { client.release(); }
  });

  app.patch("/api/stablecoins/:id", requireAuth, async (req, res) => {
    const user = req.user as any;
    const isAdminOrFounder = user._isAdmin || user._isFounder;
    try {
      await ensureStablecoinDeploymentSchema();
      const { rows: [sc] } = await pgPool.query(`SELECT * FROM user_stablecoins WHERE id=$1`, [req.params.id]);
      if (!sc) return res.status(404).json({ error: 'Not found' });
      if (sc.creator_id !== user.id && !isAdminOrFounder)
        return res.status(403).json({ error: 'Forbidden' });
      if (req.body.name !== undefined && sc.status !== 'pending_review') {
        return res.status(409).json({ error: 'The on-chain token name is immutable after deployment begins.' });
      }
      const allowed = ['name','description','logo_url','website_url','twitter_url','stability_fee','minting_fee','burn_fee'];
      const sets: string[] = [];
      const vals: any[] = [];
      allowed.forEach(col => {
        const key = col.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
        if (req.body[key] !== undefined) { vals.push(req.body[key]); sets.push(`${col}=$${vals.length}`); }
      });
      if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
      vals.push(req.params.id);
      const { rows: [updated] } = await pgPool.query(`UPDATE user_stablecoins SET updated_at=NOW(),${sets.join(',')} WHERE id=$${vals.length} RETURNING *`, vals);
      res.json(withoutRawDeploymentTransaction(updated));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/admin/stablecoins/pending", requireAdmin, async (_req, res) => {
    try {
      await ensureStablecoinDeploymentSchema();
      const { rows: initialRows } = await pgPool.query(
        `SELECT s.id, s.name, s.symbol, s.description, s.logo_url, s.peg_type, s.peg_value,
                s.collateral_type, s.collateral_ratio, s.liquidation_threshold,
                s.status, s.address, s.owner_address, s.deployment_chain_id,
                s.deployment_tx_hash, s.deployment_error, s.created_at,
                u.username AS creator_username, u.email AS creator_email
         FROM user_stablecoins s
         LEFT JOIN users u ON u.id=s.creator_id
         WHERE s.status IN ('pending_review','deployment_pending')
         ORDER BY s.created_at ASC`,
      );

      await Promise.all(initialRows
        .filter((coin: any) => coin.status === "deployment_pending" && coin.deployment_tx_hash)
        .map((coin: any) => reconcileStablecoinDeployment(coin.id, coin.deployment_tx_hash)));

      const { rows } = await pgPool.query(
        `SELECT s.id, s.name, s.symbol, s.description, s.logo_url, s.peg_type, s.peg_value,
                s.collateral_type, s.collateral_ratio, s.liquidation_threshold,
                s.status, s.address, s.owner_address, s.deployment_chain_id,
                s.deployment_tx_hash, s.deployment_error, s.created_at,
                u.username AS creator_username, u.email AS creator_email, s.creator_id
         FROM user_stablecoins s
         LEFT JOIN users u ON u.id=s.creator_id
         WHERE s.status IN ('pending_review','deployment_pending')
         ORDER BY s.created_at ASC`,
      );

      const withCreatorWallet = await Promise.all(rows.map(async (coin: any) => {
        const addresses = coin.owner_address
          ? []
          : await getUserWalletAddresses(pgPool, coin.creator_id).catch(() => []);
        return {
          ...coin,
          creator_wallet: coin.owner_address || addresses[0] || null,
        };
      }));
      res.json(withCreatorWallet);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/admin/stablecoins/deployment-readiness", requireAdmin, async (_req, res) => {
    try {
      res.json(await getStablecoinDeploymentReadiness());
    } catch {
      res.status(500).json({
        ready: false,
        canReconcile: false,
        chainId: null,
        blockers: ["Could not check stablecoin deployment configuration."],
      });
    }
  });

  app.post("/api/admin/stablecoins/:id/approve", requireAdmin, async (req, res) => {
    const user = req.user as any;
    try {
      await ensureStablecoinDeploymentSchema();
      const { rows: [coin] } = await pgPool.query(
        `SELECT id, creator_id, owner_address, status
         FROM user_stablecoins WHERE id=$1`,
        [req.params.id],
      );
      if (!coin) return res.status(404).json({ error: 'Stablecoin not found.' });
      const linkedAddresses = coin.owner_address
        ? []
        : await getUserWalletAddresses(pgPool, coin.creator_id);
      const result = await deployOrResumeStablecoin(
        coin.id,
        user.id,
        coin.owner_address || linkedAddresses[0] || null,
      );
      if (result.stablecoin.status === "active" && result.stablecoin.address) {
        return res.json(withoutRawDeploymentTransaction(result.stablecoin));
      }
      if (result.stablecoin.status === "pending_review" && result.stablecoin.deployment_error) {
        return res.status(409).json({ error: result.stablecoin.deployment_error });
      }
      return res.status(202).json(withoutRawDeploymentTransaction(result.stablecoin));
    } catch (e: any) {
      const statusCode = e instanceof StablecoinDeploymentError ? e.statusCode : 500;
      res.status(statusCode).json({
        error: e instanceof StablecoinDeploymentError
          ? e.message
          : "Stablecoin deployment failed. Check the deployment configuration.",
      });
    }
  });

  app.post("/api/admin/stablecoins/:id/pause", requireAdmin, async (req, res) => {
    const { reason } = req.body;
    try {
      await ensureStablecoinDeploymentSchema();
      const { rows: [current] } = await pgPool.query(
        `SELECT status, deployment_tx_hash FROM user_stablecoins WHERE id=$1`,
        [req.params.id],
      );
      if (!current) return res.status(404).json({ error: 'Not found' });
      if (current.status !== 'active' || !current.deployment_tx_hash) {
        return res.status(409).json({ error: 'Only a confirmed on-chain stablecoin can be paused.' });
      }
      const { rows: [sc] } = await pgPool.query(
        `UPDATE user_stablecoins SET status='paused', paused_reason=$1, updated_at=NOW() WHERE id=$2 RETURNING *`,
        [reason || null, req.params.id]
      );
      if (!sc) return res.status(404).json({ error: 'Not found' });
      res.json(withoutRawDeploymentTransaction(sc));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.delete("/api/stablecoins/:id", requireAuth, async (req, res) => {
    const user = req.user as any;
    const isAdminOrFounder = user._isAdmin || user._isFounder;
    try {
      await ensureStablecoinDeploymentSchema();
      const { rows: [sc] } = await pgPool.query(
        `SELECT id, creator_id, status, deployment_tx_hash
         FROM user_stablecoins WHERE id=$1`,
        [req.params.id],
      );
      if (!sc) return res.status(404).json({ error: 'Not found' });
      if (sc.creator_id !== user.id && !isAdminOrFounder) return res.status(403).json({ error: 'Forbidden' });
      if (sc.deployment_tx_hash) {
        return res.status(409).json({ error: 'A submitted on-chain contract cannot be removed from the registry.' });
      }
      if (sc.status === 'active' && !isAdminOrFounder) return res.status(400).json({ error: 'Cannot delete an active stablecoin' });
      await pgPool.query(`DELETE FROM user_stablecoins WHERE id=$1`, [req.params.id]);
      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Liquidity Pools ────────────────────────────────────────────────────────
  const serializePools = (data: Awaited<ReturnType<typeof storage.getActivePools>>) =>
    data.map(p => ({
      id: p.id,
      creator_id: p.creatorId,
      token_a_symbol: p.tokenASymbol,
      token_b_symbol: p.tokenBSymbol,
      token_a_address: p.tokenAAddress,
      token_b_address: p.tokenBAddress,
      fee_tier: Number(p.feeTier),
      tvl: Number(p.tvl),
      volume_24h: Number(p.volume24h),
      fees_24h: Number(p.fees24h),
      apr: Number(p.apr),
      is_active: p.isActive,
      created_at: p.createdAt,
      updated_at: p.updatedAt,
    }));

  app.get("/api/pools", withCache(12_000), async (_req, res) => {
    const data = await storage.getActivePools();
    res.json(serializePools(data));
  });
  app.get("/api/liquidity-pools", async (_req, res) => {
    const data = await storage.getActivePools();
    res.json(serializePools(data));
  });

  app.post("/api/pools", requireAuth, async (req, res) => {
    const user = req.user as any;
    const b = req.body;
    try {
      const row = await storage.insertPool({
        creatorId: user.id,
        tokenASymbol: b.tokenASymbol ?? b.token_a_symbol,
        tokenBSymbol: b.tokenBSymbol ?? b.token_b_symbol,
        tokenAAddress: b.tokenAAddress ?? b.token_a_address ?? null,
        tokenBAddress: b.tokenBAddress ?? b.token_b_address ?? null,
        feeTier: String(b.feeTier ?? b.fee_tier ?? '0.3'),
        tvl: String(b.tvl ?? '0'),
        volume24h: String(b.volume24h ?? b.volume_24h ?? '0'),
        fees24h: String(b.fees24h ?? b.fees_24h ?? '0'),
        apr: String(b.apr ?? '0'),
        isActive: b.isActive ?? b.is_active ?? true,
      });
      res.json(row);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });
  app.post("/api/liquidity-pools", requireAuth, async (req, res) => {
    const user = req.user as any;
    const b = req.body;
    try {
      const row = await storage.insertPool({
        creatorId: user.id,
        tokenASymbol: b.tokenASymbol ?? b.token_a_symbol,
        tokenBSymbol: b.tokenBSymbol ?? b.token_b_symbol,
        tokenAAddress: b.tokenAAddress ?? b.token_a_address ?? null,
        tokenBAddress: b.tokenBAddress ?? b.token_b_address ?? null,
        feeTier: String(b.feeTier ?? b.fee_tier ?? '0.3'),
        tvl: String(b.tvl ?? '0'),
        volume24h: String(b.volume24h ?? b.volume_24h ?? '0'),
        fees24h: String(b.fees24h ?? b.fees_24h ?? '0'),
        apr: String(b.apr ?? '0'),
        isActive: b.isActive ?? b.is_active ?? true,
      });
      res.json(row);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // ── Token Watchlist ────────────────────────────────────────────────────────
  app.get("/api/watchlist", requireAuth, async (req, res) => {
    const user = req.user as any;
    const data = await storage.getUserWatchlist(user.id);
    res.json(data);
  });

  app.post("/api/watchlist", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { token_id } = req.body;
    const row = await storage.addToWatchlist(user.id, token_id);
    res.json(row);
  });

  app.delete("/api/watchlist/:tokenId", requireAuth, async (req, res) => {
    const user = req.user as any;
    await storage.removeFromWatchlist(user.id, req.params.tokenId);
    res.json({ ok: true });
  });

  // ── Token Price Alerts ─────────────────────────────────────────────────────
  app.get("/api/alerts", requireAuth, async (req, res) => {
    const user = req.user as any;
    const data = await storage.getUserAlerts(user.id);
    res.json(data);
  });

  app.post("/api/alerts", requireAuth, async (req, res) => {
    const user = req.user as any;
    const row = await storage.insertAlert({ ...req.body, userId: user.id });
    res.json(row);
  });

  app.delete("/api/alerts/:id", requireAuth, async (req, res) => {
    const user = req.user as any;
    await storage.deleteAlert(req.params.id, user.id);
    res.json({ ok: true });
  });

  // ── Network Validators ─────────────────────────────────────────────────────
  const serializeValidator = (row: any) => ({
    id: row.id,
    address: row.address,
    name: row.name ?? null,
    stake: row.stake,
    commission: row.commission,
    is_active: row.is_active ?? row.isActive ?? true,
    is_jailed: row.is_jailed ?? row.isJailed ?? false,
    uptime: row.uptime,
    blocks_proposed: row.blocks_proposed ?? row.blocksProposed ?? 0,
    last_vote_height: row.last_vote_height ?? row.lastVoteHeight ?? 0,
    created_at: row.created_at ?? row.createdAt ?? null,
    updated_at: row.updated_at ?? row.updatedAt ?? null,
    created_by: row.created_by ?? row.createdBy ?? null,
  });

  const normalizeValidatorInput = (body: any) => {
    const fields: Array<[string, string]> = [
      ["address", "address"], ["name", "name"], ["stake", "stake"],
      ["commission", "commission"], ["is_active", "isActive"],
      ["is_jailed", "isJailed"], ["uptime", "uptime"],
      ["blocks_proposed", "blocksProposed"], ["last_vote_height", "lastVoteHeight"],
    ];
    return Object.fromEntries(fields
      .map(([apiName, dbName]) => [dbName, body?.[apiName] ?? body?.[dbName]])
      .filter(([, value]) => value !== undefined));
  };

  app.get("/api/validators", withCache(8_000), async (req, res) => {
    let data = await storage.getValidators();
    if (String(req.query.active ?? "").toLowerCase() === "true") {
      data = data.filter((row: any) => row.isActive === true);
    }
    const requestedLimit = Number.parseInt(String(req.query.limit ?? ""), 10);
    if (Number.isFinite(requestedLimit) && requestedLimit > 0) {
      data = data.slice(0, Math.min(requestedLimit, 500));
    }
    res.json(data.map(serializeValidator));
  });

  app.get("/api/validators/live", async (req, res) => {
    const network = String(req.query.network ?? "testnet").toLowerCase();
    if (network !== "mainnet" && network !== "testnet") {
      return res.status(400).json({ online: false, network, validators: [], error: "network must be mainnet or testnet" });
    }
    const validatorNode = (testNodeManager.status() as any)[network]?.validator;
    if (!validatorNode?.running || !validatorNode.port) {
      return res.json({ online: false, network, validators: [] });
    }

    try {
      const response = await fetch(`http://127.0.0.1:${validatorNode.port}/validators`, {
        signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) throw new Error(`Validator node returned HTTP ${response.status}`);
      const rows = await readJsonBody<any>(response);
      if (!Array.isArray(rows)) throw new Error("Validator node returned an invalid validator list");
      const validators = rows.flatMap((row: any) => {
        const address = String(row?.address ?? "").trim();
        if (!address) return [];
        const rawCommission = Number(row.commission ?? row.commissionRate ?? 0);
        const rawUptime = Number(row.uptime ?? 0);
        const activeValue = row.active ?? row.isActive ?? row.is_active;
        return [{
          id: `live:${network}:${address.toLowerCase()}`,
          address,
          name: row.name ?? null,
          stake: Number(row.staked ?? row.stake ?? 0),
          commission: rawCommission <= 1 ? rawCommission * 100 : rawCommission,
          is_active: activeValue !== false && activeValue !== 0 && activeValue !== "false",
          is_jailed: Boolean(row.jailed ?? row.isJailed ?? row.is_jailed ?? false),
          uptime: rawUptime <= 1 ? rawUptime * 100 : rawUptime,
          blocks_proposed: Number(row.blocksProposed ?? row.blocks_proposed ?? 0),
          network,
          registered: false,
        }];
      });
      res.json({ online: true, network, validators });
    } catch (e: any) {
      res.status(502).json({ online: false, network, validators: [], error: e.message });
    }
  });

  app.post("/api/validators", requireAdmin, async (req, res) => {
    const user = req.user as any;
    const row = await storage.insertValidator({ ...normalizeValidatorInput(req.body), createdBy: user.id });
    invalidate("/api/validators");
    res.json(serializeValidator(row));
  });

  app.patch("/api/validators/:id", requireAdmin, async (req, res) => {
    const row = await storage.updateValidator(req.params.id, normalizeValidatorInput(req.body));
    invalidate("/api/validators");
    res.json(serializeValidator(row));
  });

  app.delete("/api/validators/:id", requireAdmin, async (req, res) => {
    await storage.deleteValidator(req.params.id);
    invalidate("/api/validators");
    res.json({ ok: true });
  });

  // ── Delegations ────────────────────────────────────────────────────────────
  app.get("/api/delegations", requireAuth, async (req, res) => {
    const user = req.user as any;
    const data = await storage.getUserDelegations(user.id);
    res.json(data);
  });
  app.get("/api/validator-delegations", requireAuth, async (req, res) => {
    const user = req.user as any;
    const data = await storage.getUserDelegations(user.id);
    res.json(data);
  });

  app.post("/api/delegations", requireAuth, async (req, res) => {
    const user = req.user as any;
    const row = await storage.insertDelegation({ ...req.body, userId: user.id });
    res.json(row);
  });
  app.post("/api/validator-delegations", requireAuth, async (req, res) => {
    const user = req.user as any;
    const row = await storage.insertDelegation({ ...req.body, userId: user.id });
    res.json(row);
  });

  // ── Firewall / Security ────────────────────────────────────────────────────
  // Serializers: Drizzle returns camelCase → frontend expects snake_case
  const serFwRule = (r: any) => ({
    id: r.id, rule_type: r.ruleType ?? r.rule_type, action: r.action,
    protocol: r.protocol, port: r.port, ip_address: r.ipAddress ?? r.ip_address,
    direction: r.direction, description: r.description,
    is_active: r.isActive ?? r.is_active ?? false,
    created_at: r.createdAt ?? r.created_at,
  });
  const serJail = (r: any) => ({
    id: r.id, jail_name: r.jailName ?? r.jail_name,
    is_enabled: r.isEnabled ?? r.is_enabled ?? false,
    max_retries: r.maxRetries ?? r.max_retries ?? 5,
    ban_time: r.banTime ?? r.ban_time ?? 3600,
    find_time: r.findTime ?? r.find_time ?? 600,
    log_path: r.logPath ?? r.log_path, filter_name: r.filterName ?? r.filter_name,
    action: r.action, description: r.description,
    banned_ips: r.bannedIps ?? r.banned_ips ?? [],
    created_at: r.createdAt ?? r.created_at,
  });
  const serIp = (r: any) => ({
    id: r.id, ip_address: r.ipAddress ?? r.ip_address,
    list_type: r.listType ?? r.list_type, reason: r.reason,
    expires_at: r.expiresAt ?? r.expires_at, created_at: r.createdAt ?? r.created_at,
  });
  const serRateLimit = (r: any) => ({
    id: r.id, name: r.name, endpoint: r.endpoint,
    requests_per_window: r.requestsPerWindow ?? r.requests_per_window ?? 100,
    window_seconds: r.windowSeconds ?? r.window_seconds ?? 60,
    burst_limit: r.burstLimit ?? r.burst_limit ?? 20,
    action: r.action, is_enabled: r.isEnabled ?? r.is_enabled ?? false,
    description: r.description, created_at: r.createdAt ?? r.created_at,
  });
  const serDdos = (r: any) => ({
    id: r.id, name: r.name, protection_type: r.protectionType ?? r.protection_type,
    threshold: r.threshold, action: r.action,
    is_enabled: r.isEnabled ?? r.is_enabled ?? false,
    description: r.description, created_at: r.createdAt ?? r.created_at,
  });
  // Input mappers: frontend snake_case → Drizzle camelCase
  const mapFwRule = (b: any) => ({
    ...(b.rule_type   !== undefined && { ruleType:    b.rule_type }),
    ...(b.action      !== undefined && { action:      b.action }),
    ...(b.protocol    !== undefined && { protocol:    b.protocol }),
    ...(b.port        !== undefined && { port:        b.port }),
    ...(b.ip_address  !== undefined && { ipAddress:   b.ip_address }),
    ...(b.direction   !== undefined && { direction:   b.direction }),
    ...(b.description !== undefined && { description: b.description }),
    ...(b.is_active   !== undefined && { isActive:    b.is_active }),
  });
  const mapJail = (b: any) => ({
    ...(b.jail_name   !== undefined && { jailName:    b.jail_name }),
    ...(b.is_enabled  !== undefined && { isEnabled:   b.is_enabled }),
    ...(b.max_retries !== undefined && { maxRetries:  b.max_retries }),
    ...(b.ban_time    !== undefined && { banTime:     b.ban_time }),
    ...(b.find_time   !== undefined && { findTime:    b.find_time }),
    ...(b.log_path    !== undefined && { logPath:     b.log_path }),
    ...(b.filter_name !== undefined && { filterName:  b.filter_name }),
    ...(b.action      !== undefined && { action:      b.action }),
    ...(b.description !== undefined && { description: b.description }),
  });
  let fail2banSeedPromise: Promise<any[]> | null = null;
  const ensureDefaultFail2BanJails = (userId: string): Promise<any[]> => {
    if (fail2banSeedPromise) return fail2banSeedPromise;

    fail2banSeedPromise = (async () => {
      const currentJails = await storage.getFail2banJails();
      const existingNames = new Set(
        currentJails.map((jail: any) => String(jail.jailName ?? jail.jail_name).toLowerCase()),
      );
      for (const preset of DEFAULT_FAIL2BAN_JAILS) {
        if (existingNames.has(preset.jail_name.toLowerCase())) continue;
        await storage.insertFail2banJail({
          jailName: preset.jail_name,
          isEnabled: false,
          maxRetries: preset.max_retries,
          banTime: preset.ban_time,
          findTime: preset.find_time,
          logPath: preset.log_path,
          filterName: preset.filter_name,
          action: preset.action,
          description: preset.description,
          createdBy: userId,
        } as any);
        existingNames.add(preset.jail_name.toLowerCase());
      }
      return storage.getFail2banJails();
    })();

    const seedPromise = fail2banSeedPromise;
    return seedPromise.finally(() => {
      if (fail2banSeedPromise === seedPromise) fail2banSeedPromise = null;
    });
  };
  const mapIp = (b: any) => ({
    ...(b.ip_address !== undefined && { ipAddress: b.ip_address }),
    ...(b.list_type  !== undefined && { listType:  b.list_type }),
    ...(b.reason     !== undefined && { reason:    b.reason }),
  });
  const mapRateLimit = (b: any) => ({
    ...(b.name                !== undefined && { name:              b.name }),
    ...(b.endpoint            !== undefined && { endpoint:          b.endpoint }),
    ...(b.requests_per_window !== undefined && { requestsPerWindow: b.requests_per_window }),
    ...(b.window_seconds      !== undefined && { windowSeconds:     b.window_seconds }),
    ...(b.burst_limit         !== undefined && { burstLimit:        b.burst_limit }),
    ...(b.action              !== undefined && { action:            b.action }),
    ...(b.is_enabled          !== undefined && { isEnabled:         b.is_enabled }),
    ...(b.description         !== undefined && { description:       b.description }),
  });
  const mapDdos = (b: any) => ({
    ...(b.name            !== undefined && { name:           b.name }),
    ...(b.protection_type !== undefined && { protectionType: b.protection_type }),
    ...(b.threshold       !== undefined && { threshold:      b.threshold }),
    ...(b.action          !== undefined && { action:         b.action }),
    ...(b.is_enabled      !== undefined && { isEnabled:      b.is_enabled }),
    ...(b.description     !== undefined && { description:    b.description }),
  });

  app.get("/api/firewall/rules", requireAdmin, async (_req, res) => {
    const rows = await storage.getFirewallRules(); res.json(rows.map(serFwRule));
  });
  app.post("/api/firewall/rules", requireAdmin, async (req, res) => {
    const body = { ...(req.body ?? {}), is_active: req.body?.is_active ?? false };
    const row = await storage.insertFirewallRule(mapFwRule(body) as any); res.json(serFwRule(row));
  });
  app.patch("/api/firewall/rules/:id", requireAdmin, async (req, res) => {
    const row = await storage.updateFirewallRule(req.params.id, mapFwRule(req.body)); res.json(serFwRule(row));
  });
  app.delete("/api/firewall/rules/:id", requireAdmin, async (req, res) => {
    await storage.deleteFirewallRule(req.params.id); res.json({ ok: true });
  });

  app.post("/api/firewall/jails/seed-defaults", requireAdmin, async (req, res) => {
    const user = req.user as any;
    const rows = await ensureDefaultFail2BanJails(user.id);
    res.json(rows.map(serJail));
  });
  app.get("/api/firewall/jails", requireAdmin, async (_req, res) => {
    const rows = await storage.getFail2banJails(); res.json(rows.map(serJail));
  });
  app.post("/api/firewall/jails", requireAdmin, async (req, res) => {
    const user = req.user as any;
    const body = { ...(req.body ?? {}), is_enabled: req.body?.is_enabled ?? false };
    const row = await storage.insertFail2banJail({
      ...mapJail(body),
      createdBy: user.id,
    } as any);
    res.json(serJail(row));
  });
  app.patch("/api/firewall/jails/:id", requireAdmin, async (req, res) => {
    const row = await storage.updateFail2banJail(req.params.id, mapJail(req.body)); res.json(serJail(row));
  });
  app.delete("/api/firewall/jails/:id", requireAdmin, async (req, res) => {
    await storage.deleteFail2banJail(req.params.id); res.json({ ok: true });
  });

  app.get("/api/firewall/ip-list", requireAdmin, async (_req, res) => {
    const rows = await storage.getIpAccessList(); res.json(rows.map(serIp));
  });
  app.post("/api/firewall/ip-list", requireAdmin, async (req, res) => {
    const row = await storage.insertIpAccess(mapIp(req.body) as any); res.json(serIp(row));
  });
  app.delete("/api/firewall/ip-list/:id", requireAdmin, async (req, res) => {
    await storage.deleteIpAccess(req.params.id); res.json({ ok: true });
  });

  app.get("/api/firewall/rate-limits", requireAdmin, async (_req, res) => {
    const rows = await storage.getRateLimitRules(); res.json(rows.map(serRateLimit));
  });
  app.post("/api/firewall/rate-limits", requireAdmin, async (req, res) => {
    const body = { ...(req.body ?? {}), is_enabled: req.body?.is_enabled ?? false };
    const row = await storage.insertRateLimitRule(mapRateLimit(body) as any); res.json(serRateLimit(row));
  });
  app.patch("/api/firewall/rate-limits/:id", requireAdmin, async (req, res) => {
    const row = await storage.updateRateLimitRule(req.params.id, mapRateLimit(req.body)); res.json(serRateLimit(row));
  });
  app.delete("/api/firewall/rate-limits/:id", requireAdmin, async (req, res) => {
    await storage.deleteRateLimitRule(req.params.id); res.json({ ok: true });
  });

  app.get("/api/firewall/ddos", requireAdmin, async (_req, res) => {
    const rows = await storage.getDdosProtection(); res.json(rows.map(serDdos));
  });
  app.post("/api/firewall/ddos", requireAdmin, async (req, res) => {
    const body = { ...(req.body ?? {}), is_enabled: req.body?.is_enabled ?? false };
    const row = await storage.insertDdosProtection(mapDdos(body) as any); res.json(serDdos(row));
  });
  app.patch("/api/firewall/ddos/:id", requireAdmin, async (req, res) => {
    const row = await storage.updateDdosProtection(req.params.id, mapDdos(req.body)); res.json(serDdos(row));
  });
  app.delete("/api/firewall/ddos/:id", requireAdmin, async (req, res) => {
    await storage.deleteDdosProtection(req.params.id); res.json({ ok: true });
  });

  // ── AI Firewall / Security enforcement routes ──────────────────────────────
  app.patch("/api/security/toggles", requireAdmin, async (req, res) => {
    const body = req.body ?? {};
    const allowedKeys = new Set(["firewallEnabled", "ipBlockEnabled"]);
    if (Object.keys(body).some(key => !allowedKeys.has(key))) {
      return res.status(400).json({ error: "Only firewallEnabled and ipBlockEnabled can be changed here." });
    }
    const hasFirewallSetting = Object.prototype.hasOwnProperty.call(body, "firewallEnabled");
    const hasIpBlockSetting = Object.prototype.hasOwnProperty.call(body, "ipBlockEnabled");
    if (!hasFirewallSetting && !hasIpBlockSetting) {
      return res.status(400).json({ error: "At least one firewall setting is required." });
    }
    if (
      (hasFirewallSetting && typeof body.firewallEnabled !== "boolean") ||
      (hasIpBlockSetting && typeof body.ipBlockEnabled !== "boolean")
    ) {
      return res.status(400).json({ error: "Firewall settings must be boolean values." });
    }

    const actor = req.user as any;
    try {
      if (hasFirewallSetting) {
        const existingRow = await storage.getConfig("ai_firewall_settings");
        const storedValue = existingRow?.configValue;
        const currentSettings = typeof storedValue === "string"
          ? JSON.parse(storedValue)
          : storedValue && typeof storedValue === "object"
            ? storedValue
            : {};
        await storage.upsertConfig(
          "ai_firewall_settings",
          { ...currentSettings, enabled: body.firewallEnabled },
          actor.id,
        );
        setApplicationFirewallEnabled(body.firewallEnabled);
      }
      if (hasIpBlockSetting) {
        await setIpBlockEnforcement(body.ipBlockEnabled);
      }
      await refreshSecuritySettings();
      await storage.insertAuditLog({
        userId: actor.id,
        userEmail: actor.email ?? null,
        action: "Updated firewall enforcement",
        category: "firewall",
        targetType: "security_settings",
        details: {
          ...(hasFirewallSetting && { firewallEnabled: body.firewallEnabled }),
          ...(hasIpBlockSetting && { ipBlockEnabled: body.ipBlockEnabled }),
        } as any,
        ipAddress: getClientIp(req),
      } as any).catch(() => {});
      res.json({ ok: true, status: getFirewallStatus() });
    } catch (error: any) {
      console.error("[Security] Could not update firewall settings:", error?.message ?? error);
      res.status(500).json({ error: "Could not save firewall settings." });
    }
  });

  // Status
  app.get("/api/security/status", requireAdmin, (_req, res) => {
    res.json(getFirewallStatus());
  });

  // Blocked IPs list
  app.get("/api/security/blocked-ips", requireAdmin, (_req, res) => {
    res.json({ ips: getBlockedIpList() });
  });

  // Block a single IP
  app.post("/api/security/blocked-ips", requireAdmin, (req, res) => {
    const { ip } = req.body ?? {};
    if (!ip) return res.status(400).json({ error: "ip required" });
    try {
      blockIp(String(ip).trim());
      res.json({ ok: true, blocked: getBlockedIpList() });
    } catch (error: any) {
      console.error("[Security] Could not persist blocked IP:", error?.message ?? error);
      res.status(500).json({ error: "Could not save the blocked IP list." });
    }
  });

  // Unblock a specific IP
  app.delete("/api/security/blocked-ips/:ip", requireAdmin, (req, res) => {
    try {
      unblockIp(decodeURIComponent(req.params.ip));
      res.json({ ok: true });
    } catch (error: any) {
      console.error("[Security] Could not persist IP unblock:", error?.message ?? error);
      res.status(500).json({ error: "Could not save the blocked IP list." });
    }
  });

  // Clear ALL blocked IPs
  app.delete("/api/security/blocked-ips", requireAdmin, (_req, res) => {
    try {
      clearAllBlockedIps();
      res.json({ ok: true, message: "All blocked IPs cleared" });
    } catch (error: any) {
      console.error("[Security] Could not persist blocked IP list:", error?.message ?? error);
      res.status(500).json({ error: "Could not save the blocked IP list." });
    }
  });

  // ── Persistent public-IP bans (DB-backed) ─────────────────────────────────
  // Applies to every API request via the ipBanGate middleware.
  app.get("/api/admin/ip-bans", requireAdmin, async (_req, res) => {
    try { res.json({ bans: await listIpBans() }); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/admin/ip-bans", requireAdmin, async (req, res) => {
    try {
      const { ip, reason, expiresAt, userId } = req.body ?? {};
      let targetIp = String(ip ?? "").trim();
      // Convenience: ban a user's last-login IP by passing { userId }
      if (!targetIp && userId) {
        const r = await pgPool.query(`SELECT last_login_ip FROM users WHERE id=$1`, [userId]).catch(() => ({ rows: [] as any[] }));
        targetIp = r.rows[0]?.last_login_ip ?? "";
      }
      if (!targetIp) return res.status(400).json({ error: "ip (or userId with recorded last-login IP) required" });
      const actor = req.user as any;
      await addIpBan({
        ip: targetIp,
        reason: reason ?? "manual",
        bannedBy: actor?.id ?? "admin",
        expiresAt: expiresAt ? new Date(expiresAt) : null,
        auto: false,
      });
      await storage.insertAuditLog({
        userId: actor.id, userEmail: actor.email ?? null,
        action: "ban_ip", category: "admin",
        targetType: "ip", targetId: targetIp,
        details: { reason, expiresAt } as any,
        ipAddress: getClientIp(req),
      } as any).catch(() => {});
      res.json({ ok: true, bans: await listIpBans() });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.delete("/api/admin/ip-bans/:ip", requireAdmin, async (req, res) => {
    try {
      const ip = decodeURIComponent(req.params.ip);
      await removeIpBan(ip);
      const actor = req.user as any;
      await storage.insertAuditLog({
        userId: actor.id, userEmail: actor.email ?? null,
        action: "unban_ip", category: "admin",
        targetType: "ip", targetId: ip,
        details: {} as any,
        ipAddress: getClientIp(req),
      } as any).catch(() => {});
      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Honeypot redirect URL (used when an IP fails login 3× in 30s) ─────────
  app.get("/api/admin/honeypot-redirect", requireAdmin, async (_req, res) => {
    try { res.json({ url: await getHoneypotRedirectUrl() }); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  app.post("/api/admin/honeypot-redirect", requireAdmin, async (req, res) => {
    try {
      const url = String(req.body?.url ?? "").trim();
      if (url && !/^https?:\/\//i.test(url)) return res.status(400).json({ error: "url must start with http:// or https://" });
      await storage.setAdminConfig("honeypot_redirect_url", url);
      invalidateHoneypotCache();
      res.json({ ok: true, url: url || null });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // Force reload firewall settings from DB
  app.post("/api/security/reload", requireAdmin, async (_req, res) => {
    await refreshSecuritySettings();
    res.json({ ok: true, status: getFirewallStatus() });
  });

  // ── Progressive login-lockout settings (1 min → 24h escalation + redirect URL) ─
  app.get("/api/admin/lockout-settings", requireAdmin, async (_req, res) => {
    try { res.json(await getLockoutSettings()); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/admin/lockout-settings", requireAdmin, async (req, res) => {
    try {
      const body = req.body ?? {};
      const enabled = body.enabled !== false;
      let durationsSec: number[] = Array.isArray(body.durationsSec) && body.durationsSec.length > 0
        ? body.durationsSec.map((n: any) => Math.max(1, Math.floor(Number(n) || 0))).filter((n: number) => n > 0)
        : DEFAULT_LOCKOUT_DURATIONS_SEC;
      if (durationsSec.length === 0) durationsSec = DEFAULT_LOCKOUT_DURATIONS_SEC;
      const redirectUrl = typeof body.redirectUrl === "string" && body.redirectUrl.trim() ? body.redirectUrl.trim() : null;
      if (redirectUrl && !/^https?:\/\//i.test(redirectUrl) && !redirectUrl.startsWith("/")) {
        return res.status(400).json({ error: "redirectUrl must start with http://, https://, or /" });
      }
      const value = { enabled, durationsSec, redirectUrl };
      const actor = req.user as any;
      await storage.upsertConfig("lockout_settings", value, actor.id);
      invalidateLockoutSettingsCache();
      await storage.insertAuditLog({
        userId: actor.id, userEmail: actor.email ?? null,
        action: "update_lockout_settings", category: "admin",
        targetType: "admin_config", targetId: "lockout_settings",
        details: value as any,
        ipAddress: getClientIp(req),
      } as any).catch(() => {});
      res.json({ ok: true, ...value });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/admin/lockouts", requireAdmin, async (_req, res) => {
    try { res.json(await listActiveLockouts()); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.delete("/api/admin/lockouts/:identifier", requireAdmin, async (req, res) => {
    try {
      const identifier = decodeURIComponent(req.params.identifier);
      await clearLockout(identifier);
      const actor = req.user as any;
      await storage.insertAuditLog({
        userId: actor.id, userEmail: actor.email ?? null,
        action: "unlock_login_lockout", category: "admin",
        targetType: "login_lockout", targetId: identifier,
        details: {} as any,
        ipAddress: getClientIp(req),
      } as any).catch(() => {});
      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Audit Logs ─────────────────────────────────────────────────────────────
  app.get("/api/audit-logs", requireAuth, async (req, res) => {
    const user = req.user as any;
    const data = user._isAdmin
      ? await storage.getAuditLogs()
      : await storage.getAuditLogs(user.id);
    res.json(data);
  });

  app.post("/api/audit-logs", requireAuth, async (req, res) => {
    const user = req.user as any;
    const row = await storage.insertAuditLog({ ...req.body, userId: user.id });
    res.json(row);
  });

  // ── Orders ─────────────────────────────────────────────────────────────────
  app.get("/api/orders", requireAuth, async (req, res) => {
    const user = req.user as any;
    res.json(await storage.getUserOrders(user.id));
  });

  app.post("/api/orders", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { pair = "GYDS/USDT", side, orderType, price, stopPrice, amount } = req.body;
    if (!side || !orderType || !amount) return res.status(400).json({ error: "side, orderType and amount required" });
    if (!/^[A-Z0-9]+\/[A-Z0-9]+$/.test(String(pair))) {
      return res.status(400).json({ error: "pair must use SYMBOL/SYMBOL format" });
    }
    const row = await storage.insertOrder({
      userId: user.id,
      pair: String(pair).toUpperCase(),
      side,
      orderType,
      price: price ?? null,
      stopPrice: stopPrice ?? null,
      amount: String(amount),
    });
    res.json(row);
  });

  app.delete("/api/orders/:id", requireAuth, async (req, res) => {
    const user = req.user as any;
    const row = await storage.cancelOrder(req.params.id, user.id);
    if (!row) return res.status(404).json({ error: "Order not found" });
    res.json({ ok: true });
  });

  // GET /api/orderbook/depth — real bid/ask price-level aggregation from orders table
  app.get("/api/orderbook/depth", async (req, res) => {
    try {
      const pair = String(req.query.pair ?? "GYDS/USDT").trim().toUpperCase();
      if (!/^[A-Z0-9]+\/[A-Z0-9]+$/.test(pair)) {
        return res.status(400).json({ error: "pair must use SYMBOL/SYMBOL format" });
      }
      const [bidsRes, asksRes, recentTrades] = await Promise.all([
        pgPool.query(
          `SELECT ROUND(price::numeric, 6) AS price, SUM(amount::numeric) AS volume, COUNT(*) AS count
           FROM orders WHERE pair=$1 AND side='buy' AND status='open' AND price IS NOT NULL
           GROUP BY ROUND(price::numeric, 6)
           ORDER BY price DESC LIMIT 20`,
          [pair]
        ).catch(() => ({ rows: [] as any[] })),
        pgPool.query(
          `SELECT ROUND(price::numeric, 6) AS price, SUM(amount::numeric) AS volume, COUNT(*) AS count
           FROM orders WHERE pair=$1 AND side='sell' AND status='open' AND price IS NOT NULL
           GROUP BY ROUND(price::numeric, 6)
           ORDER BY price ASC LIMIT 20`,
          [pair]
        ).catch(() => ({ rows: [] as any[] })),
        pgPool.query(
          `SELECT price, amount, side, created_at AS executed_at
           FROM orders WHERE pair=$1 AND status IN ('filled','cancelled') AND price IS NOT NULL
           ORDER BY updated_at DESC LIMIT 30`,
          [pair]
        ).catch(() => ({ rows: [] as any[] })),
      ]);
      // Cumulative totals for depth chart
      let cumBid = 0;
      const bids = bidsRes.rows.map((r: any) => {
        cumBid += Number(r.volume);
        return { price: Number(r.price), volume: Number(r.volume), cumulative: cumBid, count: Number(r.count) };
      });
      let cumAsk = 0;
      const asks = asksRes.rows.map((r: any) => {
        cumAsk += Number(r.volume);
        return { price: Number(r.price), volume: Number(r.volume), cumulative: cumAsk, count: Number(r.count) };
      });
      const spread = asks[0] && bids[0] ? Number(asks[0].price) - Number(bids[0].price) : null;
      res.json({ pair, bids, asks, spread, trades: recentTrades.rows, timestamp: new Date().toISOString() });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Vault Positions ────────────────────────────────────────────────────────
  app.get("/api/vault-positions", requireAuth, async (req, res) => {
    const user = req.user as any;
    res.json(await storage.getUserVaultPositions(user.id));
  });

  app.post("/api/vault-positions", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { vaultId, vaultName, token, amount, apy, autoCompound, lockDays, lockedUntil } = req.body;
    if (!vaultId || !amount) return res.status(400).json({ error: "vaultId and amount required" });
    const row = await storage.insertVaultPosition({
      userId: user.id, vaultId, vaultName, token, amount: String(amount),
      apy: String(apy), autoCompound: !!autoCompound,
      lockDays: lockDays ?? null,
      lockedUntil: lockedUntil ? new Date(lockedUntil) : null,
    });
    res.json(row);
  });

  app.patch("/api/vault-positions/:id", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { autoCompound } = req.body;
    if (typeof autoCompound !== 'boolean') return res.status(400).json({ error: "autoCompound boolean required" });
    const row = await storage.toggleVaultAutoCompound(req.params.id, user.id, autoCompound);
    if (!row) return res.status(404).json({ error: "Position not found" });
    res.json(row);
  });

  app.delete("/api/vault-positions/:id", requireAuth, async (req, res) => {
    const user = req.user as any;
    const row = await storage.withdrawVaultPosition(req.params.id, user.id);
    if (!row) return res.status(404).json({ error: "Position not found" });
    res.json({ ok: true });
  });

  // ── Faucet ─────────────────────────────────────────────────────────────────
  // Get recent claims for cooldown UI — return snake_case for frontend compatibility
  app.get("/api/faucet/claims", requireAuth, async (req, res) => {
    const user = req.user as any;
    const COOLDOWN_MS = 24 * 60 * 60 * 1000;
    const since = new Date(Date.now() - COOLDOWN_MS);
    const claims = await storage.getRecentFaucetClaimsForUser(user.id, since);
    // Map camelCase Drizzle fields to snake_case for the frontend
    res.json(claims.map(c => ({ token_type: c.tokenType, created_at: c.createdAt })));
  });

  app.post("/api/faucet/claim", requireAuth, faucetLimiter, async (req, res) => {
    const user = req.user as any;
    const AMOUNTS: Record<string, number> = { gyd: 100, gyds: 0.5, gusd: 100 };
    const COOLDOWN_MS = 24 * 60 * 60 * 1000;
    const { token_type, wallet_address, hcaptcha_token, network: reqNetwork } = req.body;
    const tokenType = String(token_type ?? "").toLowerCase();
    const walletAddress = String(wallet_address ?? "").trim();
    // Default to testnet — faucet is for testing only
    const network = ["mainnet", "testnet", "devnet"].includes(String(reqNetwork ?? ""))
      ? String(reqNetwork) as "mainnet" | "testnet" | "devnet"
      : "testnet";

    // Verify hCaptcha if secret is configured
    if (process.env.HCAPTCHA_SECRET_KEY) {
      if (!hcaptcha_token) return res.status(400).json({ ok: false, error: "CAPTCHA required" });
      try {
        const verifyRes = await fetch("https://hcaptcha.com/siteverify", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: `response=${encodeURIComponent(hcaptcha_token)}&secret=${encodeURIComponent(process.env.HCAPTCHA_SECRET_KEY)}`,
        });
        const verifyData = await verifyRes.json() as { success?: boolean };
        if (!verifyData.success) return res.status(400).json({ ok: false, error: "CAPTCHA verification failed" });
      } catch {
        return res.status(500).json({ ok: false, error: "CAPTCHA service unavailable" });
      }
    }

    if (!AMOUNTS[tokenType]) return res.status(400).json({ ok: false, error: "Invalid token_type (gyd|gyds|gusd)" });
    if (!walletAddress) return res.status(400).json({ ok: false, error: "wallet_address required" });

    const since = new Date(Date.now() - COOLDOWN_MS);
    const recent = await storage.getRecentFaucetClaim(user.id, tokenType, since);
    if (recent) {
      const next = new Date(new Date(recent.createdAt!).getTime() + COOLDOWN_MS).toISOString();
      return res.status(429).json({ ok: false, error: "Cooldown active", next_claim_at: next });
    }

    const amount = AMOUNTS[tokenType];
    const txHash = `0xfaucet-${tokenType}-${Date.now().toString(16)}-${crypto.randomUUID().slice(0, 8)}`;
    await storage.insertFaucetClaim({ userId: user.id, walletAddress, tokenType, amount: String(amount), txHash, ipAddress: req.ip ?? null, network });
    await storage.insertTokenOperation({ operationType: tokenType === "gyd" ? "mint_gyd" : tokenType === "gusd" ? "mint_gusd" : "mint_gyds", amount: String(amount), walletAddress, txHash, status: "confirmed", createdBy: user.id, network });
    // Also insert a transaction record so the balance shows for the correct network
    await storage.insertTransaction({
      from_address: '0x000000000000000000000000000000000000fac3',
      to_address: walletAddress,
      amount: String(amount),
      fee: '0',
      tx_hash: txHash + '-tx',
      status: 'confirmed',
      wallet_id: null,
      user_id: user.id,
      token_symbol: tokenType.toUpperCase(),
      confirmed_at: new Date().toISOString(),
      network,
    });
    await storage.insertAuditLog({ userId: user.id, userEmail: user.email, action: "faucet_claim", category: "token", targetType: "token", targetId: tokenType, details: { amount, wallet_address: walletAddress, tx_hash: txHash, network }, ipAddress: req.ip ?? null });

    // Credit on-chain balance trie for the requested network ONLY
    const tokenKey = tokenType === "gyd" ? "GYD" : tokenType === "gusd" ? "GUSD" : "GYDS";
    const amountWei = BigInt(Math.round(amount * 1e18));
    creditAddress(network, walletAddress, tokenKey as "GYDS" | "GYD" | "GUSD", amountWei);

    res.json({ ok: true, tx_hash: txHash, amount, token_type: tokenType, network });
    broadcastActivity({ type: 'faucet', title: 'Faucet Claim', detail: `${amount} ${tokenType.toUpperCase()} → ${walletAddress.slice(0, 10)}…`, user: user.username ?? user.walletAddress?.slice(0, 10), ip: req.ip ?? undefined });

    // Server-side notification: faucet drip
    const notifMsg = `${amount} ${tokenType.toUpperCase()} sent to ${walletAddress.slice(0, 10)}…`;
    (storage as any).createNotification(user.id.toString(), 'tx', '💧 Faucet Drip Sent', notifMsg, '/wallet').catch(() => {});

    // Telegram + WhatsApp alerts
    storage.getUserProfile(user.id).then((profile: any) => {
      const chatId = profile?.telegram_chat_id;
      if (chatId) sendTelegramAlert(chatId, "faucet", { amount, token: tokenType, wallet: walletAddress, txHash }).catch(() => {});
      const waNum = profile?.metadata?.whatsapp_number;
      if (waNum) sendWhatsAppAlert(waNum, "faucet", { amount, token: tokenType, wallet: walletAddress, txHash }).catch(() => {});
    }).catch(() => {});
  });

  // ── Network Stats (with last-good cache for RPC outages) ─────────────────
  const _networkStatsCache: Record<string, { ts: number; data: unknown }> = {};

  app.get("/api/network-stats", async (req, res) => {
    // Accept ?network=mainnet|testnet|devnet  (default: mainnet)
    const netParam = (["mainnet","testnet","devnet"].includes(req.query.network as string)
      ? req.query.network : "mainnet") as "mainnet" | "testnet" | "devnet";

    const NET_CHAIN_IDS: Record<string, number> = { mainnet: 198282, testnet: 198281, devnet: 198283 };
    const chainId = NET_CHAIN_IDS[netParam] ?? 198282;

    // ── 1. DB-sourced baseline ───────────────────────────────────────────────
    const [dbStats, tokenPriceRow] = await Promise.all([
      storage.getNetworkStats(),
      storage.getTokenPrice().catch(() => null),
    ]);

    // ── 2. In-memory chain state (always available after first node start) ───
    let onchainBlockHeight: number | null = null;
    let onchainPeerCount:   number | null = null;
    let onchainTps:         number | null = null;
    let usedRpcEndpoint: string | null = null;

    try {
      const h = getChainBlockHeight(netParam);
      if (h > 0) onchainBlockHeight = h;
    } catch {}

    // ── 3. Live JSON-RPC — prefer managed test nodes, fall back to GYDS_RPC_URL ─
    const allRunningNodes = testNodeManager.getRunningNodes();
    const netNodes = allRunningNodes.filter(n => n.network === netParam);
    const rpcNode  = netNodes.find(n => ["rpc", "fullnode", "lite", "validator"].includes(n.type));
    const registeredNodesResult = await pgPool.query(
      `SELECT COUNT(*)::int AS count
       FROM node_installations
       WHERE COALESCE(network, 'mainnet') = $1
         AND is_approved = true
         AND is_online = true`,
      [netParam],
    ).catch(() => ({ rows: [{ count: 0 }] }));
    const registeredRunningNodes = Number(registeredNodesResult.rows[0]?.count ?? 0);
    const runningNodes = Math.max(netNodes.length, registeredRunningNodes);

    // Helper: probe one RPC URL for block/peer/TPS
    async function probeRpc(rpcUrl: string): Promise<void> {
      const [blockRes, peerRes] = await Promise.all([
        fetch(rpcUrl, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
          signal: AbortSignal.timeout(3000),
        }).then(r => r.json() as Promise<any>).catch(() => null),
        fetch(rpcUrl, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "net_peerCount", params: [] }),
          signal: AbortSignal.timeout(3000),
        }).then(r => r.json() as Promise<any>).catch(() => null),
      ]);
      if (blockRes?.result) {
        const h = parseInt(blockRes.result, 16);
        if (h > 0) {
          onchainBlockHeight = h;
          usedRpcEndpoint = rpcUrl;
        }
      }
      if (peerRes?.result)  { onchainPeerCount = parseInt(peerRes.result, 16); }
      if (onchainBlockHeight && onchainBlockHeight > 5) {
        const counts = await Promise.all(
          Array.from({ length: 5 }, (_, i) => {
            const bn = "0x" + (onchainBlockHeight! - i).toString(16);
            return fetch(rpcUrl, {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ jsonrpc: "2.0", id: 10 + i, method: "eth_getBlockByNumber", params: [bn, false] }),
              signal: AbortSignal.timeout(3000),
            }).then(r => r.json() as Promise<any>).then(d => (d?.result?.transactions?.length ?? 0)).catch(() => 0);
          })
        );
        const avgTxPerBlock = counts.reduce((a, b) => a + b, 0) / counts.length;
        // Assume 5s block time — divide tx/block by 5 to get tx/s
        onchainTps = Math.max(0, Math.round(avgTxPerBlock / 5));
      }
    }

    // 3a. Try the managed test node first
    if (rpcNode) {
      try { await probeRpc(`http://localhost:${rpcNode.port}`); } catch {}
    }

    // 3b. Only mainnet may use the configured public/mainnet fallback.
    // Never let a mainnet RPC answer a testnet request.
    if (!onchainBlockHeight && netParam === "mainnet") {
      const primaryRpc = process.env.GYDS_RPC_URL || "http://localhost:8545";
      // Only try if it differs from the test-node URL we already tried
      const alreadyTried = rpcNode ? `http://localhost:${rpcNode.port}` : null;
      if (primaryRpc !== alreadyTried) {
        try { await probeRpc(primaryRpc); } catch {}
      }
    }

    // 3c. Widen to all localhost fallback ports if mainnet and still no data
    if (!onchainBlockHeight && netParam === "mainnet") {
      for (const port of [8545, 8547, 8565, 8555, 8575, 8585]) {
        const url = `http://localhost:${port}`;
        const alreadyTried = rpcNode ? `http://localhost:${rpcNode.port}` : null;
        if (url === alreadyTried) continue;
        try { await probeRpc(url); if (onchainBlockHeight) break; } catch {}
      }
    }

    let liveValidatorCount: number | null = null;
    const validatorNode = (testNodeManager.status() as any)[netParam]?.validator;
    if (validatorNode?.running && validatorNode.port) {
      try {
        const response = await fetch(`http://127.0.0.1:${validatorNode.port}/validators`, {
          signal: AbortSignal.timeout(3000),
        });
        const rows = response.ok ? await readJsonBody<any>(response) : null;
        if (Array.isArray(rows)) {
          liveValidatorCount = rows.filter((row: any) => row.active !== false).length;
        }
      } catch {}
    }

    // ── 4. Merge and respond ─────────────────────────────────────────────────
    // tokenPrice: use DB value; 0 if not yet set — no hardcoded fallback
    const tokenPrice   = tokenPriceRow ? Number(tokenPriceRow.price) : 0;
    const blockHeight  = onchainBlockHeight ?? (_networkStatsCache[netParam]?.data as any)?.stats?.blockHeight ?? 0;
    const peerCount    = onchainPeerCount ?? netNodes.length;
    // tps: real chain value or 0 — never fake
    const tps          = onchainTps ?? 0;
    // posFinality: real if we have chain data, null otherwise
    const posFinality  = onchainBlockHeight !== null ? 99.99 : null;

    const payload = {
      ok: true,
      timestamp: new Date().toISOString(),
      network:  netParam,
      chainId,
      rpcAvailable: onchainBlockHeight !== null,
      rpcEndpoint: usedRpcEndpoint,
      stats: {
        ...dbStats,
        activeMiners: runningNodes,
        activeValidators: liveValidatorCount ?? dbStats.activeValidators,
        liveNodes: runningNodes,
        network:       netParam,
        chainId,
        blockHeight,
        tokenPrice,
        priceChange24h: 0,
        tps,
        avgBlockTime:   onchainBlockHeight !== null ? 5 : null,
        peerCount,
        validatorCount: liveValidatorCount ?? dbStats.activeValidators,
        // Local test nodes may also be mirrored into node_installations; use max
        // to include installed services without counting those mirrors twice.
        runningNodes,
        posFinality,
        onchain:        onchainBlockHeight !== null,
      },
    };

    // Cache this response for fallback on next request if RPC is unavailable
    _networkStatsCache[netParam] = { ts: Date.now(), data: payload };

    res.json(payload);
  });

  // ── Node Visibility (public GET, admin PUT) ────────────────────────────────
  app.get("/api/node-visibility", async (_req, res) => {
    const row = await storage.getConfig("node_visibility");
    const defaults = { litenode: true, rpcnode: false, boostnode: false, fullnode: false, genesis: false, bootnode: false };
    if (!row) return res.json(defaults);
    try {
      res.json({ ...defaults, ...(typeof row.configValue === "string" ? JSON.parse(row.configValue) : row.configValue) });
    } catch {
      res.json(defaults);
    }
  });

  app.put("/api/node-visibility", requireAdmin, async (req, res) => {
    const user = req.user as any;
    const allowed = ["litenode", "rpcnode", "boostnode", "fullnode", "genesis", "bootnode"];
    const updates: Record<string, boolean> = {};
    for (const k of allowed) {
      if (typeof req.body[k] === "boolean") updates[k] = req.body[k];
    }
    const row = await storage.upsertConfig("node_visibility", JSON.stringify(updates), user.id);
    await storage.insertAuditLog({ userId: user.id, userEmail: user.email, action: "update_node_visibility", category: "admin", targetType: "config", targetId: "node_visibility", details: updates, ipAddress: req.ip ?? null });
    res.json(row);
  });

  // ── Admin: Operations overview (logins, IP bans, balances, pending transfers)
  // Read-only aggregation used by the admin Operations dashboard. Every section
  // is independently guarded so one missing table never blanks the whole page.
  app.get("/api/admin/overview", requireAdmin, async (req, res) => {
    const days = Math.min(Math.max(parseInt(String(req.query.days ?? "30"), 10) || 30, 1), 180);
    const safe = async <T>(fn: () => Promise<T>, fallback: T): Promise<T> => {
      try { return await fn(); } catch { return fallback; }
    };

    const [loginSeries, recentLogins, pendingTransfers, topBalances, bans, totals] = await Promise.all([
      // Daily login / failed-login counts
      safe(async () => {
        const { rows } = await pgPool.query(
          `SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day,
                  count(*) FILTER (WHERE action IN ('login','login_success','wallet_login'))::int AS logins,
                  count(*) FILTER (WHERE action IN ('login_failed','login_failure'))::int AS failed,
                  count(*) FILTER (WHERE action IN ('ban_ip','auto_ban_ip'))::int AS bans
             FROM audit_logs
            WHERE created_at > now() - ($1 || ' days')::interval
            GROUP BY 1 ORDER BY 1`,
          [days],
        );
        return rows;
      }, [] as any[]),
      // Most recent login events with the IP they came from
      safe(async () => {
        const { rows } = await pgPool.query(
          `SELECT id, user_id, user_email, action, ip_address, created_at
             FROM audit_logs
            WHERE action IN ('login','login_success','wallet_login','login_failed','login_failure')
            ORDER BY created_at DESC LIMIT 100`,
        );
        return rows;
      }, [] as any[]),
      // Transfers awaiting on-chain confirmation
      safe(async () => {
        const { rows } = await pgPool.query(
          `SELECT id, from_address, to_address, amount, fee, token_symbol, status,
                  tx_hash, network, created_at
             FROM transactions
            WHERE status = 'pending'
            ORDER BY created_at DESC LIMIT 200`,
        );
        return rows;
      }, [] as any[]),
      // Net balance per address derived from confirmed transfers
      safe(async () => {
        const { rows } = await pgPool.query(
          `WITH flows AS (
              SELECT lower(to_address)  AS address, token_symbol,  amount::numeric        AS delta
                FROM transactions WHERE status = 'confirmed'
              UNION ALL
              SELECT lower(from_address) AS address, token_symbol, -(amount::numeric + COALESCE(fee,'0')::numeric)
                FROM transactions WHERE status = 'confirmed'
           )
           SELECT address, upper(token_symbol) AS token, sum(delta)::float8 AS balance
             FROM flows WHERE address <> '' GROUP BY 1,2
            ORDER BY balance DESC LIMIT 100`,
        );
        return rows;
      }, [] as any[]),
      safe(() => listIpBans(), [] as any[]),
      safe(async () => {
        const { rows } = await pgPool.query(
          `SELECT (SELECT count(*) FROM users)::int                              AS users,
                  (SELECT count(*) FROM users WHERE is_banned)::int              AS banned_users,
                  (SELECT count(*) FROM wallets)::int                            AS wallets,
                  (SELECT count(*) FROM transactions WHERE status='pending')::int  AS pending_tx,
                  (SELECT count(*) FROM transactions WHERE status='confirmed')::int AS confirmed_tx`,
        );
        return rows[0] ?? {};
      }, {} as any),
    ]);

    res.json({
      ok: true,
      days,
      generatedAt: new Date().toISOString(),
      totals: { ...totals, ip_bans: Array.isArray(bans) ? bans.length : 0 },
      loginSeries,
      recentLogins,
      pendingTransfers,
      topBalances,
      ipBans: bans,
    });
  });


  // ── Admin: All Users ───────────────────────────────────────────────────────
  app.get("/api/admin/users", requireAdmin, async (_req, res) => {
    const users = await storage.getAllUsersWithRoles();
    res.json(users);
  });

  app.get("/api/admin/users-whatsapp", requireAdmin, async (_req, res) => {
    const rows = await storage.getUsersWithWhatsApp();
    res.json({ users: rows });
  });

  app.patch("/api/admin/users/:id/role", requireAdmin, async (req, res) => {
    const actor = req.user as any;
    const { role } = req.body;
    if (!["user", "admin", "founder"].includes(role)) return res.status(400).json({ error: "Invalid role" });
    if (!actor._isFounder && role === "founder") return res.status(403).json({ error: "Only founders can grant founder role" });
    await storage.setUserRole(req.params.id, role);
    await storage.insertAuditLog({ userId: actor.id, userEmail: actor.email, action: "set_user_role", category: "admin", targetType: "user", targetId: req.params.id, details: { role }, ipAddress: req.ip ?? null });
    res.json({ ok: true });
  });

  app.patch("/api/admin/users/:id/ban", requireAdmin, async (req, res) => {
    const actor = req.user as any;
    const { banned } = req.body;
    await storage.setBanStatus(req.params.id, !!banned);
    await storage.insertAuditLog({ userId: actor.id, userEmail: actor.email, action: banned ? "ban_user" : "unban_user", category: "admin", targetType: "user", targetId: req.params.id, details: { banned }, ipAddress: req.ip ?? null });
    res.json({ ok: true });
  });

  app.patch("/api/admin/users/:id", requireAdmin, async (req, res) => {
    const actor = req.user as any;
    const { username, email, firstName, lastName } = req.body ?? {};
    const userId = req.params.id;
    const normalizedUsername = username == null ? null : String(username).trim().toLowerCase();
    const normalizedEmail = email == null || String(email).trim() === "" ? null : String(email).trim().toLowerCase();

    if (normalizedUsername !== null && normalizedUsername.length < 3) {
      return res.status(400).json({ error: "Username must be at least 3 characters" });
    }
    try {
      const result = await pgPool.query(
        `UPDATE users
            SET username = COALESCE($1, username),
                email = $2,
                first_name = $3,
                last_name = $4,
                updated_at = NOW()
          WHERE id = $5
      RETURNING id, username, email, first_name, last_name`,
        [
          normalizedUsername,
          normalizedEmail,
          firstName == null ? null : String(firstName).trim() || null,
          lastName == null ? null : String(lastName).trim() || null,
          userId,
        ],
      );
      if (!result.rows.length) return res.status(404).json({ error: "User not found" });
      await storage.insertAuditLog({
        userId: actor.id, userEmail: actor.email, action: "edit_user",
        category: "admin", targetType: "user", targetId: userId,
        details: { fields: ["username", "email", "firstName", "lastName"] },
        ipAddress: req.ip ?? null,
      });
      return res.json({ ok: true, user: result.rows[0] });
    } catch (e: any) {
      if (e?.code === "23505") return res.status(409).json({ error: "Username or email is already in use" });
      return res.status(500).json({ error: e?.message || "Failed to edit user" });
    }
  });

  app.post("/api/admin/users/:id/password", requireAdmin, async (req, res) => {
    const actor = req.user as any;
    const targetId = req.params.id;
    const newPassword = String(req.body?.newPassword ?? "");
    if (newPassword.length < 6) return res.status(400).json({ error: "Password must be at least 6 characters" });

    try {
      const targetRoles = await storage.getUserRoles(targetId);
      const targetIsFounder = targetRoles.some((r: any) => r.role === "founder");
      if (targetIsFounder && !actor._isFounder) {
        return res.status(403).json({ error: "Only a founder can change a founder password" });
      }
      const target = await storage.getUser(targetId);
      if (!target) return res.status(404).json({ error: "User not found" });
      await storage.updateUserPassword(targetId, await bcrypt.hash(newPassword, 12));

      // Force the target to sign in again after an administrator reset.
      await pgPool.query(
        `DELETE FROM "session" WHERE sess->'passport'->>'user' = $1`,
        [targetId],
      ).catch(() => {});
      await storage.insertAuditLog({
        userId: actor.id, userEmail: actor.email, action: "admin_reset_password",
        category: "admin", targetType: "user", targetId,
        details: { sessionsRevoked: true }, ipAddress: req.ip ?? null,
      });
      return res.json({ ok: true, sessionsRevoked: true });
    } catch (e: any) {
      return res.status(500).json({ error: e?.message || "Failed to change password" });
    }
  });

  app.post("/api/admin/users/:id/restart-session", requireAdmin, async (req, res) => {
    const actor = req.user as any;
    const targetId = req.params.id;
    const target = await storage.getUser(targetId);
    if (!target) return res.status(404).json({ error: "User not found" });
    await pgPool.query(
      `DELETE FROM "session" WHERE sess->'passport'->>'user' = $1`,
      [targetId],
    ).catch(() => {});
    await storage.insertAuditLog({
      userId: actor.id, userEmail: actor.email, action: "restart_user_session",
      category: "admin", targetType: "user", targetId,
      details: { sessionsRevoked: true }, ipAddress: req.ip ?? null,
    });
    res.json({ ok: true, sessionsRevoked: true });
  });

  // Fixed server-side update worker; no client-provided commands or repository paths.
  app.get("/api/admin/git-pull/status", requireAdmin, (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try { res.json(readDashboardUpdate()); }
    catch { res.status(503).json({ error: "Server updates are not configured or status is unavailable." }); }
  });
  app.post("/api/admin/git-pull", requireAdmin, async (req, res) => {
    const user = req.user as any;
    // Same-origin protection for this cookie-authenticated, high-impact operation.
    const origin = req.get("origin");
    if (origin && origin !== `${req.protocol}://${req.get("host")}`) {
      return res.status(403).json({ error: "Update requests must come from this application." });
    }
    try {
      await storage.insertAuditLog({ userId: user.id, userEmail: user.email, action: "dashboard_update_requested", category: "admin", targetType: "system", targetId: "dashboard", details: { pipeline: "pull_build_restart_verify_rollback" }, ipAddress: req.ip ?? null });
      const result = startDashboardUpdate();
      res.status(result.alreadyRunning ? 409 : 202).json(result);
    } catch {
      res.status(503).json({ error: "Automatic updates are unavailable. Configure server updates on your deployed server." });
    }
  });

  app.post("/api/admin/restart", requireAdmin, async (req, res) => {
    const actor = req.user as any;
    const { exec } = await import("child_process");
    const command = "pm2 restart gydschain-api --update-env";
    exec(command, { timeout: 15_000 }, async (error, stdout, stderr) => {
      const ok = !error;
      await storage.insertAuditLog({
        userId: actor.id, userEmail: actor.email, action: "restart_application",
        category: "admin", targetType: "system", targetId: "dashboard",
        details: { ok, stderr: String(stderr).slice(0, 500) },
        ipAddress: req.ip ?? null,
      }).catch(() => {});
      if (!ok) return res.status(503).json({
        error: "Application restart is unavailable in this environment. Use the configured workflow restart.",
        detail: String(stderr || error?.message || "").slice(0, 300),
      });
      res.json({ ok: true, stdout: String(stdout).slice(0, 1000) });
    });
  });

  // ── Governance ─────────────────────────────────────────────────────────────
  app.get("/api/governance/proposals", async (_req, res) => {
    res.json(await storage.getGovernanceProposals());
  });

  app.post("/api/governance/proposals", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { title, description, proposalType, endDate } = req.body;
    if (!title || !description) return res.status(400).json({ error: "title and description required" });
    const row = await storage.insertGovernanceProposal({
      title, description,
      proposalType: proposalType ?? "parameter",
      createdBy: user.id,
      endDate: endDate ? new Date(endDate) : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    // Discord + admin Telegram alert for new proposal
    discordNewGovernanceProposal(title, user.email ?? user.username ?? 'unknown', row.id).catch(() => {});
    pgPool.query(`SELECT telegram_chat_id FROM users WHERE (roles @> '{admin}' OR roles @> '{founder}') AND telegram_chat_id IS NOT NULL`)
      .then(({ rows }) => rows.forEach((r: any) => sendTelegramAlert(r.telegram_chat_id, 'governance', {
        title: `📋 New Proposal`,
        body: `<b>${title}</b>\nProposed by ${user.email ?? user.username ?? 'user'}.`,
      }).catch(() => {})))
      .catch(() => {});
    // Notify all users about new governance proposal
    storage.getAllUsersBasic?.().then((users: any[]) => {
      (users || []).forEach((u: any) => {
        const uid = u.id?.toString() ?? u.user_id;
        if (uid && uid !== user.id.toString()) {
          (storage as any).createNotification(uid, 'governance', `📜 New Proposal: ${title.slice(0, 50)}`, `A new ${proposalType ?? 'parameter'} proposal has been submitted. Your vote matters!`, '/governance').catch(() => {});
        }
      });
    }).catch(() => {});
    res.json(row);
  });

  app.get("/api/governance/my-votes", requireAuth, async (req, res) => {
    const user = req.user as any;
    const votes = await storage.getUserGovernanceVotes(user.id);
    res.json(votes.map(v => ({ proposalId: v.proposalId, choice: v.choice })));
  });

  app.post("/api/governance/proposals/:id/vote", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { id } = req.params;
    const { choice } = req.body;
    if (!['for', 'against', 'abstain'].includes(choice)) return res.status(400).json({ error: "choice must be for|against|abstain" });
    const existing = await storage.getProposalVote(id, user.id);
    if (existing) return res.status(409).json({ error: "Already voted on this proposal" });
    await storage.insertGovernanceVote({ proposalId: id, userId: user.id, choice });
    await storage.incrementProposalVotes(id, choice as 'for' | 'against' | 'abstain');
    res.json({ ok: true });
    storage.awardXp(user.id, 'governance_vote', 25, `Voted ${choice} on proposal #${id} +25 XP`).catch(() => {});
    broadcastActivity({ type: 'governance_vote', title: 'Governance Vote', detail: `Voted ${choice} on proposal #${id}`, user: user.username ?? user.walletAddress?.slice(0, 10) });
    (storage as any).createNotification(user.id.toString(), 'governance', '✅ Vote Recorded', `Your ${choice} vote on proposal #${id} was recorded. +25 XP`, '/governance').catch(() => {});
    // Email + Telegram + WhatsApp alerts on governance vote
    storage.getUserProfile(user.id).then((profile: any) => {
      const chatId = profile?.telegram_chat_id;
      if (chatId) sendTelegramAlert(chatId, 'governance', {
        title: `Proposal #${id}`,
        body: `You voted <b>${choice}</b> on proposal #${id}. +25 XP awarded.`,
      }).catch(() => {});
      const waNum = profile?.metadata?.whatsapp_number;
      if (waNum) sendWhatsAppAlert(waNum, 'governance', {
        title: `Proposal #${id}`,
        body: `You voted ${choice} on proposal #${id}. +25 XP awarded.`,
      }).catch(() => {});
      const email = (user as any).email;
      if (email) sendGovernanceNotificationEmail(email, `You voted ${choice} on proposal #${id}`, id).catch(() => {});
    }).catch(() => {});
  });

  // ── Community ──────────────────────────────────────────────────────────────
  app.get("/api/community/posts", async (_req, res) => {
    res.json(await storage.getCommunityPosts());
  });

  app.post("/api/community/posts", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { title, body, postType } = req.body;
    if (!title) return res.status(400).json({ error: "title required" });
    const row = await storage.insertCommunityPost({ userId: user.id, title, body: body ?? '', postType: postType ?? 'discussion' });
    res.json(row);
  });

  app.get("/api/community/posts/:id/comments", async (req, res) => {
    res.json(await storage.getCommunityComments(req.params.id));
  });

  app.post("/api/community/posts/:id/comments", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { body } = req.body;
    if (!body) return res.status(400).json({ error: "body required" });
    const row = await storage.insertCommunityComment({ postId: req.params.id, userId: user.id, body });
    res.json({ ...row, authorEmail: user.email });
  });

  app.post("/api/community/votes", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { targetId, targetType, direction } = req.body;
    if (!targetId || !targetType || !['up', 'down'].includes(direction)) {
      return res.status(400).json({ error: "targetId, targetType and direction (up|down) required" });
    }
    const existing = await storage.getCommunityVote(user.id, targetId, targetType);
    if (existing) return res.status(409).json({ error: "Already voted" });
    const row = await storage.insertCommunityVote({ userId: user.id, targetId, targetType, direction });
    res.json({ ok: true });
  });

  // ── Analytics ──────────────────────────────────────────────────────────────
  app.get("/api/analytics/overview", async (_req, res) => {
    const [tokenPriceRow, validatorCount, nodeCount, txCount, tokenCount, oracleFeeds] = await Promise.all([
      storage.getTokenPrice(),
      storage.countActiveValidators(),
      storage.countOnlineNodes(),
      storage.countTransactions(),
      storage.countTokens(),
      storage.getOracleFeeds().catch(() => []),
    ]);
    const gydsFeed = (oracleFeeds as any[]).find(
      (feed) => String(feed.feed_id ?? "").toUpperCase() === "GYDS/USD",
    );
    const priceHealth = getOracleFeedHealth(gydsFeed ?? { feed_id: "GYDS/USD" });
    const livePrice = priceHealth.status === "live" && gydsFeed ? String(gydsFeed.value) : null;
    res.json({
      price:              livePrice,
      priceStatus:        priceHealth.status,
      priceSource:        priceHealth.source,
      priceUpdatedAt:     priceHealth.sourceUpdatedAt,
      priceUnavailableReason: priceHealth.error,
      totalSupply:        tokenPriceRow?.totalSupply        ?? null,
      circulatingSupply:  tokenPriceRow?.circulatingSupply  ?? null,
      burnedTotal:        tokenPriceRow?.burnedTotal        ?? null,
      tokenomicsUpdatedAt: tokenPriceRow?.updatedAt         ?? null,
      metricsSource:      "application-database",
      activeValidators:   validatorCount,
      onlineNodes:        nodeCount,
      totalTransactions:  txCount,
      launchedTokens:     tokenCount,
    });
  });

  // ── Test Nodes — multi-network (admin/founder only) ────────────────────────
  const VALID_NODE_TYPES  = ["rpc", "lite", "fullnode", "boostnode", "validator", "genesis", "bootnode"] as const;
  const VALID_NETWORKS    = ["mainnet", "testnet", "devnet"] as const;
  type ValidNodeType      = typeof VALID_NODE_TYPES[number];
  type ValidNetwork       = typeof VALID_NETWORKS[number];

  const TEST_NODE_TYPE_MAP: Record<string, string> = {
    rpc: "rpcnode", lite: "litenode", fullnode: "fullnode", boostnode: "boostnode",
    validator: "validator", genesis: "genesis", bootnode: "bootnode",
  };

  // Track DB row IDs keyed by "network:type"
  const testNodeDbIds = new Map<string, string>();

  // Background heartbeat — runs every 30 s regardless of who's looking at the admin panel.
  // Ensures getLiveNodes() always counts auto-restarted test nodes.
  const TEST_NODE_TYPE_MAP_HB: Record<string, string> = {
    rpc: "rpcnode", lite: "litenode", fullnode: "fullnode",
    boostnode: "boostnode", validator: "validatornode", genesis: "genesis", bootnode: "bootnode",
  };
  async function refreshTestNodeHeartbeats() {
    const running = testNodeManager.getRunningNodes();
    for (const { network, type } of running) {
      const key = `${network}:${type}`;
      let id = testNodeDbIds.get(key);
      if (!id) {
        // Not cached yet — look it up by wireguard_public_key pattern (same as upsertTestNodeInstallation)
        try {
          const nodeType = TEST_NODE_TYPE_MAP_HB[type] ?? type;
          const rows = await pgPool.query(
            `SELECT id FROM node_installations WHERE node_type=$1 AND wireguard_public_key LIKE $2 LIMIT 1`,
            [nodeType, `LOCAL:%:${network}`]
          );
          if (rows.rows.length > 0) {
            id = rows.rows[0].id as string;
            testNodeDbIds.set(key, id);
          }
        } catch {}
      }
      if (id) {
        storage.updateNode(id, { network, lastHeartbeat: new Date(), isOnline: true }).catch(() => {});
      }
    }
  }
  // Run once shortly after startup so auto-restarted nodes are immediately counted
  setTimeout(refreshTestNodeHeartbeats, 5_000);
  setInterval(refreshTestNodeHeartbeats, 30_000);

  async function upsertTestNodeInstallation(
    userId: string, network: string, type: string,
    statObj: { peers?: number; blockHeight?: number; port?: number }
  ) {
    const nodeType = TEST_NODE_TYPE_MAP[type] ?? type;
    const localKey = `LOCAL:${statObj.port ?? 0}:${network}`;
    const base = {
      network,
      isOnline: true, isApproved: true, lastHeartbeat: new Date(),
      peerCount: statObj.peers ?? 0, lastBlockHeight: statObj.blockHeight ?? 0,
      syncProgress: 100, isSynced: true, wireguardPublicKey: localKey,
    };
    const key = `${network}:${type}`;
    const existing = testNodeDbIds.get(key);
    if (existing) {
      await storage.updateNode(existing, base);
    } else {
      const rows = await pgPool.query(
        `SELECT id FROM node_installations WHERE user_id=$1 AND node_type=$2 AND wireguard_public_key LIKE $3 LIMIT 1`,
        [userId, nodeType, `LOCAL:%:${network}`]
      );
      if (rows.rows.length > 0) {
        const id = rows.rows[0].id;
        testNodeDbIds.set(key, id);
        await storage.updateNode(id, base);
      } else {
        const node = await storage.insertNode({
          userId, nodeType, approvedBy: userId, approvedAt: new Date(), ...base,
        });
        testNodeDbIds.set(key, node.id);
      }
    }
  }

  // GET status — returns both networks × 7 types
  app.get("/api/admin/test-nodes/status", requireAdmin, async (req, res) => {
    const statuses = testNodeManager.status() as any;
    const userId = (req.user as any)?.id;
    if (userId) {
      for (const [key, id] of testNodeDbIds.entries()) {
        const [network, type] = key.split(":");
        const s = statuses[network]?.[type];
        if (s?.running) {
          storage.updateNode(id, {
            lastHeartbeat: new Date(), isOnline: true,
            peerCount: s.peers ?? 0, lastBlockHeight: s.blockHeight ?? 0,
          }).catch(() => {});
        }
      }
    }
    res.json(statuses);
  });

  // GET genesis enode — /api/admin/genesis-enode/:network
  app.get("/api/admin/genesis-enode/:network", requireAdmin, (req, res) => {
    const network = req.params.network as "mainnet" | "testnet" | "devnet";
    if (!["mainnet", "testnet", "devnet"].includes(network)) {
      res.status(400).json({ ok: false, error: "Invalid network. Use mainnet, testnet, or devnet." });
      return;
    }
    const statuses = testNodeManager.status() as any;
    const running = statuses[network]?.genesis?.running === true;
    const enode = getGenesisEnode(network);
    res.json({ ok: true, enode, running, network, port: NETWORK_CFGS[network].ports.genesis });
  });

  // POST start — /api/admin/test-nodes/:network/:type/start
  app.post("/api/admin/test-nodes/:network/:type/start", requireAdmin, async (req, res) => {
    const network = req.params.network as ValidNetwork;
    const type    = req.params.type    as ValidNodeType;
    if (!VALID_NETWORKS.includes(network))   { res.status(400).json({ ok: false, message: "Invalid network" }); return; }
    if (!VALID_NODE_TYPES.includes(type))    { res.status(400).json({ ok: false, message: "Invalid node type" }); return; }
    const result = await testNodeManager.start(network, type);
    if (result.ok) {
      // Persist "should run" so this node survives server restarts
      saveTestNodeState(network, type, true).catch(() => {});
      const userId = (req.user as any)?.id;
      if (userId) {
        const s = (testNodeManager.status() as any)[network]?.[type] ?? {};
        upsertTestNodeInstallation(userId, network, type, { peers: s.peers, blockHeight: s.blockHeight, port: s.port })
          .catch((e) => console.error(`[test-node] upsert ${network}/${type} failed:`, e.message));
      }
    }
    res.json(result);
  });

  // POST stop — /api/admin/test-nodes/:network/:type/stop
  app.post("/api/admin/test-nodes/:network/:type/stop", requireAdmin, async (req, res) => {
    const network = req.params.network as ValidNetwork;
    const type    = req.params.type    as ValidNodeType;
    if (!VALID_NETWORKS.includes(network))   { res.status(400).json({ ok: false, message: "Invalid network" }); return; }
    if (!VALID_NODE_TYPES.includes(type))    { res.status(400).json({ ok: false, message: "Invalid node type" }); return; }
    const result = testNodeManager.stop(network, type);
    if (result.ok) {
      // Persist "should NOT run" so it stays stopped across restarts
      saveTestNodeState(network, type, false).catch(() => {});
      const id = testNodeDbIds.get(`${network}:${type}`);
      if (id) storage.updateNode(id, { isOnline: false, lastHeartbeat: new Date() }).catch(() => {});
      // Alert Discord + all admin Telegram chats
      discordNodeDown(type, network).catch(() => {});
      pgPool.query(`SELECT telegram_chat_id FROM users WHERE (roles @> '{admin}' OR roles @> '{founder}') AND telegram_chat_id IS NOT NULL`)
        .then(({ rows }) => rows.forEach((r: any) => sendTelegramAlert(r.telegram_chat_id, 'custom', {
          title: `🔴 Node Offline`,
          body: `<b>${type}</b> on <b>${network}</b> was stopped.`,
        }).catch(() => {})))
        .catch(() => {});
    }
    res.json(result);
  });

  // POST console — /api/admin/test-nodes/:network/:type/console
  // Accepts Geth JS notation or raw JSON-RPC method names and proxies to the node
  app.post("/api/admin/test-nodes/:network/:type/console", requireAdmin, async (req, res) => {
    const network = req.params.network as ValidNetwork;
    const type    = req.params.type    as ValidNodeType;
    if (!VALID_NETWORKS.includes(network))  return res.status(400).json({ ok: false, error: "Invalid network" });
    if (!VALID_NODE_TYPES.includes(type))   return res.status(400).json({ ok: false, error: "Invalid node type" });

    const rawCmd = (req.body?.command ?? "").trim();
    if (!rawCmd) return res.status(400).json({ ok: false, error: "Empty command" });

    // Special commands
    if (rawCmd === "help") {
      return res.json({ ok: true, result: [
        "── Geth console shortcuts ─────────────────────────────",
        "  eth.blockNumber           → current block height",
        "  eth.chainId               → chain ID hex",
        "  eth.gasPrice              → current gas price",
        "  eth.getBalance('0x...')   → balance in wei",
        "  eth.getBlockByNumber('latest', true)",
        "  eth.syncing               → sync status",
        "  net.peerCount             → connected peers",
        "  net.version               → network/chain ID",
        "  net.listening             → true/false",
        "  txpool.status             → pending/queued counts",
        "  txpool.content            → full mempool",
        "  admin.peers               → connected peer list",
        "  admin.nodeInfo            → node info",
        "  web3.version              → client version",
        "  mining.getWork            → current mining job",
        "  mining.submitHashrate('0x...', '0x...')",
        "── Direct RPC (also accepted) ─────────────────────────",
        "  eth_blockNumber, net_peerCount, eth_chainId …",
        "────────────────────────────────────────────────────────",
        "Type 'help' to show this message again.",
      ].join("\n"), formatted: "help" });
    }

    // ── Parse Geth JS notation → { method, params } ──────────────────────────
    type ParsedRpc = { method: string; params: unknown[] };

    function parseGethCommand(cmd: string): ParsedRpc {
      // Already underscore-style (direct JSON-RPC): eth_blockNumber
      if (/^[a-z]+_[a-zA-Z]+$/.test(cmd)) return { method: cmd, params: [] };

      // Try to parse dotted JS notation: eth.getBalance("0x...", "latest")
      const dotMatch = cmd.match(/^([a-z]+)\.([a-zA-Z]+)\s*(?:\((.*)\))?$/s);
      if (!dotMatch) return { method: cmd, params: [] };

      const [, ns, fn, argsStr = ""] = dotMatch;

      // Map known namespace+function aliases
      const aliases: Record<string, string> = {
        "web3.version":              "web3_clientVersion",
        "web3.clientVersion":        "web3_clientVersion",
        "mining.getWork":            "eth_getWork",
        "mining.submitHashrate":     "eth_submitHashrate",
        "mining.submitWork":         "eth_submitWork",
        "admin.nodeInfo":            "web3_clientVersion",
      };
      const aliasKey = `${ns}.${fn}`;
      const method = aliases[aliasKey] ?? `${ns}_${fn}`;

      // Parse simple args: strings, hex, numbers, booleans
      const params: unknown[] = [];
      if (argsStr.trim()) {
        // Split by commas not inside quotes
        const parts = argsStr.split(/,(?=(?:[^"']*["'][^"']*["'])*[^"']*$)/).map(s => s.trim());
        for (const p of parts) {
          if (p === "true")  { params.push(true); continue; }
          if (p === "false") { params.push(false); continue; }
          if (p === "null" || p === "undefined") { params.push(null); continue; }
          if (/^["'](.*)["']$/.test(p)) { params.push(p.replace(/^["']|["']$/g, "")); continue; }
          if (/^0x[0-9a-fA-F]+$/.test(p)) { params.push(p); continue; }
          if (/^-?\d+(\.\d+)?$/.test(p)) { params.push(Number(p)); continue; }
          params.push(p.replace(/^["']|["']$/g, ""));
        }
      }

      // Special default second params
      if (method === "eth_getBalance" && params.length === 1) params.push("latest");
      if (method === "eth_getTransactionCount" && params.length === 1) params.push("latest");
      if (method === "eth_getBlockByNumber" && params.length === 1) params.push(false);
      if (method === "eth_getBlockByHash" && params.length === 1) params.push(false);

      return { method, params };
    }

    const { method, params } = parseGethCommand(rawCmd);

    // ── Forward to the live node port ────────────────────────────────────────
    const statuses = testNodeManager.status() as any;
    const nodeStatus = statuses[network]?.[type];

    if (!nodeStatus?.running) {
      return res.json({ ok: false, error: `${network}/${type} node is not running. Start it first.` });
    }

    const port = nodeStatus.port;
    try {
      const upstream = await fetch(`http://localhost:${port}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(8000),
      });
      const data = await upstream.json() as any;

      if (data.error) {
        return res.json({ ok: false, error: `RPC error ${data.error.code}: ${data.error.message}` });
      }

      // Format the result nicely
      const raw = data.result;
      let formatted: string;
      if (raw === null || raw === undefined) {
        formatted = "null";
      } else if (typeof raw === "string" && raw.startsWith("0x") && raw.length === 18) {
        // Likely a wei value — show in GYDS too
        try {
          const wei = BigInt(raw);
          const gyds = Number(wei) / 1e18;
          formatted = `${raw} (${gyds.toFixed(6)} GYDS)`;
        } catch { formatted = raw; }
      } else if (typeof raw === "object") {
        formatted = JSON.stringify(raw, null, 2);
      } else if (typeof raw === "string" && raw.startsWith("0x") && /^0x[0-9a-f]+$/i.test(raw)) {
        // Hex number — show decimal too
        try {
          const dec = parseInt(raw, 16);
          formatted = `${raw} (${dec.toLocaleString()})`;
        } catch { formatted = raw; }
      } else {
        formatted = String(raw);
      }

      return res.json({ ok: true, result: formatted, raw, method, params });
    } catch (err: any) {
      return res.json({ ok: false, error: `Request failed: ${err.message}` });
    }
  });

  // GET logs — /api/admin/test-nodes/:network/:type/logs
  app.get("/api/admin/test-nodes/:network/:type/logs", requireAdmin, (req, res) => {
    const network = req.params.network as ValidNetwork;
    const type    = req.params.type    as ValidNodeType;
    if (!VALID_NETWORKS.includes(network))   { res.status(400).json({ ok: false, message: "Invalid network" }); return; }
    if (!VALID_NODE_TYPES.includes(type))    { res.status(400).json({ ok: false, message: "Invalid node type" }); return; }
    res.json(testNodeManager.getLogs(network, type));
  });

  // ── Node log file routes ───────────────────────────────────────────────────
  // GET /api/admin/test-nodes/logfile — returns last N lines from the combined log file
  app.get("/api/admin/test-nodes/logfile", requireAdmin, (_req, res) => {
    const fsMod = fs;
    const filePath = getNodeLogFilePath();
    try {
      if (!fsMod.existsSync(filePath)) {
        res.json({ ok: true, lines: [], size: 0, path: filePath });
        return;
      }
      const raw = fsMod.readFileSync(filePath, "utf8");
      const lines = raw.split("\n").filter(Boolean);
      const tail = lines.slice(-2000);
      const stat = fsMod.statSync(filePath);
      res.json({ ok: true, lines: tail, total: lines.length, size: stat.size, path: filePath });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  // GET /api/admin/test-nodes/logfile/download — streams the raw log file as a download
  app.get("/api/admin/test-nodes/logfile/download", requireAdmin, (_req, res) => {
    const fsMod = fs;
    const filePath = getNodeLogFilePath();
    try {
      if (!fsMod.existsSync(filePath)) {
        res.status(404).json({ ok: false, error: "Log file not found — start a node first." });
        return;
      }
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Content-Disposition", "attachment; filename=\"test-nodes.log\"");
      fsMod.createReadStream(filePath).pipe(res);
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  // DELETE /api/admin/test-nodes/logfile — clears the log file
  app.delete("/api/admin/test-nodes/logfile", requireAdmin, (_req, res) => {
    try {
      clearNodeLogFile();
      res.json({ ok: true, message: "Log file cleared" });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  // ── Bootup toggle — GET all states, PATCH one ─────────────────────────────
  app.get("/api/admin/test-nodes/bootup", requireAdmin, async (_req, res) => {
    try {
      const { pool: pgPool } = await import("./db");
      const rows = await pgPool.query(`SELECT id, should_run FROM test_node_state`).catch(() => ({ rows: [] }));
      const result: Record<string, boolean> = {};
      for (const row of rows.rows) result[row.id] = Boolean(row.should_run);
      res.json(result);
    } catch { res.json({}); }
  });

  // POST start-all — starts all 7 node types for a given network (or both networks)
  app.post("/api/admin/test-nodes/:network/start-all", requireAdmin, async (req, res) => {
    const network = req.params.network as ValidNetwork | "all";
    const networks: ValidNetwork[] = network === "all" ? ["mainnet", "testnet", "devnet"] : [network as ValidNetwork];
    if (!["mainnet", "testnet", "devnet", "all"].includes(network)) {
      return res.status(400).json({ ok: false, message: "Invalid network" });
    }
    const results: any[] = [];
    const userId = (req.user as any)?.id;
    for (const net of networks) {
      for (const type of VALID_NODE_TYPES) {
        const result = await testNodeManager.start(net, type);
        saveTestNodeState(net, type, result.ok).catch(() => {});
        if (result.ok && userId) {
          const s = (testNodeManager.status() as any)[net]?.[type] ?? {};
          upsertTestNodeInstallation(userId, net, type, { peers: s.peers, blockHeight: s.blockHeight, port: s.port })
            .catch((e: any) => console.error(`[test-node] upsert ${net}/${type} failed:`, e.message));
        }
        results.push({ network: net, type, ...result });
      }
    }
    res.json({ ok: true, results });
  });

  // POST stop-all — stops all 7 node types for a given network (or both networks)
  app.post("/api/admin/test-nodes/:network/stop-all", requireAdmin, async (req, res) => {
    const network = req.params.network as ValidNetwork | "all";
    const networks: ValidNetwork[] = network === "all" ? ["mainnet", "testnet", "devnet"] : [network as ValidNetwork];
    if (!["mainnet", "testnet", "devnet", "all"].includes(network)) {
      return res.status(400).json({ ok: false, message: "Invalid network" });
    }
    const results: any[] = [];
    for (const net of networks) {
      for (const type of VALID_NODE_TYPES) {
        const result = testNodeManager.stop(net, type);
        saveTestNodeState(net, type, false).catch(() => {});
        const id = testNodeDbIds.get(`${net}:${type}`);
        if (id) storage.updateNode(id, { isOnline: false, lastHeartbeat: new Date() }).catch(() => {});
        results.push({ network: net, type, ...result });
      }
    }
    res.json({ ok: true, results });
  });

  // GET sync-check — compares each running node's block height to the real GYDSchain
  app.get("/api/admin/test-nodes/sync-check", requireAdmin, async (_req, res) => {
    let chainBlockHex: string | null = null;
    let chainBlock = 0;
    try {
      const rpcEndpoints = [
        process.env.GYDS_RPC_URL,
        'https://rpc.netlifegy.com',
        'https://rpc2.netlifegy.com',
        'https://rpc3.netlifegy.com',
      ].filter(Boolean);
      for (const url of rpcEndpoints) {
        try {
          const r = await fetch(url!, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
            signal: AbortSignal.timeout(4000),
          });
          const j: any = await r.json();
          if (j?.result) { chainBlockHex = j.result; chainBlock = parseInt(j.result, 16); break; }
        } catch {}
      }
    } catch {}

    const statuses = testNodeManager.status() as any;
    const syncResults: any[] = [];
    for (const net of ["mainnet", "testnet", "devnet"] as ValidNetwork[]) {
      for (const type of VALID_NODE_TYPES) {
        const s = statuses[net]?.[type];
        if (!s?.running) continue;
        const lag = chainBlock > 0 ? Math.max(0, chainBlock - s.blockHeight) : null;
        const synced = lag !== null ? lag <= 5 : null;
        syncResults.push({
          network: net, type,
          localBlock: s.blockHeight,
          chainBlock: chainBlock || null,
          lag,
          synced,
          peers: s.peers,
          port: s.port,
        });
      }
    }
    res.json({ chainBlock: chainBlock || null, chainBlockHex, nodes: syncResults });
  });

  // POST admin — manually credit a wallet in the balance trie (testing / airdrops)
  app.post("/api/admin/chain/credit", requireAdmin, async (req, res) => {
    const { address, token = "GYDS", amount, network = "all" } = req.body ?? {};
    if (!address || !amount || isNaN(Number(amount)) || Number(amount) <= 0) {
      return res.status(400).json({ ok: false, error: "address and positive amount required" });
    }
    const tokenKey = String(token).toUpperCase() as "GYDS" | "GYD" | "GUSD";
    if (!["GYDS","GYD","GUSD"].includes(tokenKey)) {
      return res.status(400).json({ ok: false, error: "token must be GYDS, GYD or GUSD" });
    }
    const amountWei = BigInt(Math.round(Number(amount) * 1e18));
    const nets = network === "all"
      ? (["mainnet","testnet","devnet"] as const)
      : [network as "mainnet"|"testnet"|"devnet"];
    for (const net of nets) creditAddress(net, String(address), tokenKey, amountWei);
    const balances: Record<string, number> = {};
    for (const net of nets) balances[net] = Number(getNetworkBalance(net, String(address), tokenKey)) / 1e18;
    res.json({ ok: true, address, token: tokenKey, amount: Number(amount), credited_to: nets, new_balances: balances });
  });

  // POST admin — re-seed the balance trie from DB without restarting the server
  app.post("/api/admin/chain/reseed", requireAdmin, async (req, res) => {
    try {
      await seedBalanceTrie();
      res.json({ ok: true, message: "Balance trie re-seeded from faucet_claims + transactions" });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  // ── Treasury wallets (founder + reserved) ──────────────────────────────────
  // Balances are derived from PostgreSQL: confirmed token_operations (genesis
  // premine, mints, burns) plus confirmed GYDS transactions in/out.
  async function reservedWalletBalances(wallets = getConfiguredReservedWallets()) {
    const addresses = wallets.map((w) => w.address.toLowerCase());

    const ops = await pgPool.query(
      `SELECT LOWER(wallet_address) AS addr, operation_type, SUM(amount::numeric) AS total
         FROM token_operations
        WHERE status = 'confirmed'
          AND COALESCE(network, 'mainnet') = 'mainnet'
          AND LOWER(wallet_address) = ANY($1::text[])
        GROUP BY 1, 2`,
      [addresses]
    );

    const txs = await pgPool.query(
      `SELECT LOWER(from_address) AS from_addr, LOWER(to_address) AS to_addr,
              amount::numeric AS amount, COALESCE(fee,0)::numeric AS fee
         FROM transactions
        WHERE status = 'confirmed'
          AND UPPER(COALESCE(token_symbol,'GYD')) = 'GYDS'
          AND COALESCE(network, 'mainnet') = 'mainnet'
          AND (LOWER(from_address) = ANY($1::text[]) OR LOWER(to_address) = ANY($1::text[]))`,
      [addresses]
    );

    const balances: Record<string, number> = {};
    for (const a of addresses) balances[a] = 0;

    for (const row of ops.rows as any[]) {
      const amt = Number(row.total ?? 0);
      const t = String(row.operation_type);
      const delta = getTokenOperationBalanceDelta(t, "GYDS", amt);
      if (delta) balances[row.addr] = (balances[row.addr] ?? 0) + delta;
    }

    for (const tx of txs.rows as any[]) {
      const amount = Number(tx.amount ?? 0);
      const fee = Number(tx.fee ?? 0);
      if (tx.from_addr in balances) balances[tx.from_addr] -= amount + fee;
      if (tx.to_addr in balances) balances[tx.to_addr] += amount;
    }

    return wallets.map((w) => ({
      ...w,
      address: w.address.toLowerCase(),
      balance: Math.max(0, balances[w.address.toLowerCase()] ?? 0),
    }));
  }

  app.get("/api/admin/treasury/wallets", requireAdmin, async (_req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const configuration = getReservedWalletConfiguration();
      const wallets = configuration.configured
        ? await reservedWalletBalances(configuration.wallets)
        : configuration.wallets.map((wallet) => ({ ...wallet, balance: 0 }));
      res.json({
        ok: true,
        configured: configuration.configured,
        issues: configuration.issues,
        totalSupply: TOTAL_GENESIS_SUPPLY,
        wallets,
      });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  app.get("/api/admin/treasury/transfers", requireAdmin, async (_req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const configuration = getReservedWalletConfiguration();
      if (!configuration.configured) return res.json({ ok: true, configured: false, transfers: [] });
      const addresses = configuration.wallets.map((w) => w.address.toLowerCase());
      const { rows } = await pgPool.query(
        `SELECT id, from_address AS "fromAddress", to_address AS "toAddress",
                amount::numeric AS amount, COALESCE(fee,0)::numeric AS fee,
                tx_hash AS "txHash", status, token_symbol AS "tokenSymbol",
                created_at AS "createdAt", confirmed_at AS "confirmedAt"
           FROM transactions
          WHERE LOWER(from_address) = ANY($1::text[]) OR LOWER(to_address) = ANY($1::text[])
          ORDER BY created_at DESC
          LIMIT 100`,
        [addresses]
      );
      res.json({ ok: true, transfers: rows });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  // POST admin — move GYDS between the founder and reserved wallets.
  app.post("/api/admin/treasury/transfer", requireAdmin, async (req, res) => {
    try {
      const from = String(req.body?.from ?? "").toLowerCase().trim();
      const to = String(req.body?.to ?? "").toLowerCase().trim();
      const amount = Number(req.body?.amount ?? 0);

      const configuration = getReservedWalletConfiguration();
      if (!configuration.configured) {
        return res.status(503).json({
          ok: false,
          error: "Treasury wallet addresses are not fully configured on this server.",
          issues: configuration.issues,
        });
      }
      if (!isReservedAddress(from)) return res.status(400).json({ ok: false, error: "Sender must be a treasury wallet" });
      if (!/^0x[a-f0-9]{40}$/.test(to)) return res.status(400).json({ ok: false, error: "Invalid recipient address" });
      if (from === to) return res.status(400).json({ ok: false, error: "Sender and recipient must differ" });
      if (!(amount > 0)) return res.status(400).json({ ok: false, error: "Amount must be greater than 0" });

      const wallets = await reservedWalletBalances();
      const sender = wallets.find((w) => w.address === from)!;
      if (sender.balance < amount) {
        return res.status(400).json({ ok: false, error: `Insufficient balance — ${sender.name} holds ${sender.balance} GYDS` });
      }

      const txHash = "0x" + crypto.randomBytes(32).toString("hex");
      const userId = (req.user as any)?.id ?? null;

      const { rows } = await pgPool.query(
        `INSERT INTO transactions
           (id, from_address, to_address, amount, fee, tx_hash, status, user_id, token_symbol, network, created_at, confirmed_at)
         VALUES (gen_random_uuid(), $1, $2, $3, 0, $4, 'confirmed', $5, 'GYDS', 'mainnet', NOW(), NOW())
         RETURNING id, tx_hash AS "txHash"`,
        [from, to, String(amount), txHash, userId]
      );

      // Mirror the move into the in-memory balance trie so node RPC reads agree.
      try {
        const wei = BigInt(Math.round(amount * 1e18));
        for (const net of ["mainnet", "testnet", "devnet"] as const) {
          debitAddress(net, from, "GYDS", wei);
          creditAddress(net, to, "GYDS", wei);
        }
      } catch { /* trie mirroring is best-effort */ }

      res.json({ ok: true, txHash: rows[0].txHash, from, to, amount });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });



  // GET on-chain balance for an address from the in-memory balance trie
  app.get("/api/chain/balance/:address", requireAuth, async (req, res) => {
    const address = String(req.params.address ?? "").trim();
    const network = (["mainnet", "testnet", "devnet"].includes(req.query.network as string)
      ? req.query.network : "mainnet") as "mainnet" | "testnet" | "devnet";
    if (!address) return res.status(400).json({ ok: false, error: "address required" });
    if (!/^0x[a-fA-F0-9]{40}$/.test(address)) {
      return res.status(400).json({ ok: false, error: "invalid address" });
    }

    // Read from the selected network's managed RPC node. Do not substitute
    // database balances when a node is unavailable.
    const rpcPort = NETWORK_CFGS[network].ports.rpc;
    const rpcUrl = `http://localhost:${rpcPort}`;
    const rpcCall = async (method: string, params: unknown[]) => {
      const response = await fetch(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(3000),
      });
      const json = await response.json() as any;
      if (json?.error) throw new Error(json.error.message ?? "RPC error");
      return json?.result;
    };

    try {
      const [gydsWei, gydWei, gusdWei] = await Promise.all([
        rpcCall("eth_getBalance", [address, "latest"]),
        rpcCall("gyds_getTokenBalance", [address, "GYD"]),
        rpcCall("gyds_getTokenBalance", [address, "GUSD"]),
      ]);
      const toAmount = (hex: string | null | undefined) => Number(BigInt(hex ?? "0x0")) / 1e18;
      return res.json({
        ok: true,
        address,
        network,
        gyds: toAmount(gydsWei),
        gyd:  toAmount(gydWei),
        gusd: toAmount(gusdWei),
        source: "onchain-rpc",
        rpcEndpoint: rpcUrl,
      });
    } catch (err: any) {
      return res.status(503).json({
        ok: false,
        address,
        network,
        source: "onchain-rpc",
        rpcEndpoint: rpcUrl,
        error: `Selected ${network} node is unavailable: ${err.message}`,
      });
    }
  });

  // POST sequential node wizard — starts genesis→bootnode→rpc→fullnode→validator→lite→boostnode one at a time
  app.post("/api/admin/test-nodes/:network/start-sequential", requireAdmin, async (req, res) => {
    const network = req.params.network as "mainnet" | "testnet" | "devnet";
    if (!["mainnet", "testnet", "devnet"].includes(network)) {
      return res.status(400).json({ ok: false, error: "Invalid network" });
    }
    const steps: Array<{ step: number; type: string; ok: boolean; message: string }> = [];
    const result = await testNodeManager.startSequential(network, (step, _total, type, ok, message) => {
      steps.push({ step, type, ok, message });
    });
    res.json({ ok: result.ok, network, started: result.started, failed: result.failed, steps });
  });

  app.patch("/api/admin/test-nodes/:network/:type/bootup", requireAdmin, async (req, res) => {
    const network = req.params.network as ValidNetwork;
    const type    = req.params.type    as ValidNodeType;
    if (!VALID_NETWORKS.includes(network)) return res.status(400).json({ error: "Invalid network" });
    if (!VALID_NODE_TYPES.includes(type))  return res.status(400).json({ error: "Invalid node type" });
    const { shouldRun } = req.body;
    if (typeof shouldRun !== "boolean") return res.status(400).json({ error: "shouldRun (boolean) required" });
    await saveTestNodeState(network, type, shouldRun);
    res.json({ ok: true, network, type, shouldRun });
  });

  // ── Mining pool status — merges DB nodes + in-memory running test nodes ──────
  app.get("/api/mining/pool-status", requireAuth, async (req, res) => {
    // 1. DB-persisted online nodes
    const dbNodes: any[] = await storage.getAllNodes().catch(() => []);
    const onlineDb = dbNodes.filter((n: any) => n.isOnline || n.is_online);

    // 2. In-memory running test nodes (always up-to-date, no DB lag)
    const runningTestNodes = testNodeManager.getRunningNodes();
    const statuses = testNodeManager.status() as any;

    // Build synthetic node objects from in-memory state
    const testNodeObjects = runningTestNodes.map(({ network, type, port }) => {
      const s = statuses[network]?.[type] ?? {};
      const key = `${network}:${type}`;
      const dbId = testNodeDbIds.get(key);
      // Skip if already covered by the DB record
      const alreadyInDb = dbId && onlineDb.some((n: any) => n.id === dbId);
      if (alreadyInDb) return null;
      return {
        id: `test:${key}`,
        nodeType: type,
        network,
        isOnline: true,
        isApproved: true,
        isSynced: true,
        hashRate: type === 'boostnode' ? 2_500_000 : type === 'fullnode' ? 1_200_000 : 800_000,
        peerCount: s.peers ?? 0,
        lastBlockHeight: s.blockHeight ?? 0,
        syncProgress: 100,
        totalRewards: 0,
        validShares: Math.floor((s.blockHeight ?? 0) / 10),
        errorCount: 0,
        lastHeartbeat: new Date().toISOString(),
        wireguardPublicKey: `LOCAL:${port}:${network}`,
        port,
      };
    }).filter(Boolean);

    const allOnline = [...onlineDb, ...testNodeObjects];
    const connected = allOnline.length > 0;

    // Aggregate pool stats
    const totalHashRate = allOnline.reduce((s: number, n: any) => s + (n.hashRate || 0), 0);
    const totalRewards  = allOnline.reduce((s: number, n: any) => s + (n.totalRewards || 0), 0);
    const totalShares   = allOnline.reduce((s: number, n: any) => s + Number(n.validShares || 0), 0);
    const maxBlock      = allOnline.reduce((m: number, n: any) => Math.max(m, n.lastBlockHeight || 0), 0);

    res.json({
      connected,
      nodes: allOnline,
      stats: {
        totalHashRate,
        activeMiners: allOnline.length,
        blocksFound: Math.floor(totalShares / 100),
        lastBlockHeight: maxBlock,
        poolFee: 1.0,
        minPayout: 0.0001,
        pendingRewards: totalRewards * 0.1,
        totalPaid: totalRewards * 0.9,
        difficulty: 1_000_000,
        luck: 100,
      },
    });
  });

  // ── Mining Pool RPC — self-contained pool server (no node required) ────────
  // Public endpoint (no requireAuth): standalone miners connect from remote
  // servers with no browser session. Protected by rpcLimiter only.
  app.post("/api/mining/rpc", rpcLimiter, async (req, res) => {
    const { handleMiningRpc } = await import("./miningPool");
    const body = req.body ?? {};
    const method = String(body.method ?? "");
    const params = body.params ?? {};
    const id = body.id ?? null;

    const out = handleMiningRpc(method, params);

    if (out.error) return res.json({ jsonrpc: "2.0", id, error: out.error });
    if (out.asyncFn) {
      try {
        const completed = await out.asyncFn();
        return res.json({ jsonrpc: "2.0", id, ...completed });
      } catch (error: any) {
        console.error("[mining] Could not persist accepted share:", error?.message ?? error);
        return res.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: "Could not record the mining reward. Please retry the share." },
        });
      }
    }
    return res.json({ jsonrpc: "2.0", id, result: out.result });
  });

  // ── Mining pool stats (for Admin dashboard + /mining page) ─────────────────
  app.get("/api/mining/pool-stats", async (_req, res) => {
    const { getPoolStats } = await import("./miningPool");
    res.json(getPoolStats());
  });

  // ── Mining leaderboard — top earners from mining rewards ───────────────────
  app.get("/api/mining/leaderboard", async (_req, res) => {
    const { pool: pgPool } = await import("./db");
    try {
      // Ensure mining_payouts table exists for persistent payout history
      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS mining_payouts (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          wallet_address TEXT NOT NULL,
          amount NUMERIC NOT NULL DEFAULT 0,
          block_height INTEGER,
          pool_name TEXT DEFAULT 'default',
          share_count INTEGER DEFAULT 1,
          paid_at TIMESTAMPTZ DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS mining_payouts_wallet_idx ON mining_payouts(wallet_address);
        CREATE INDEX IF NOT EXISTS mining_payouts_paid_idx ON mining_payouts(paid_at DESC);
      `).catch(() => {});

      // Combine token_operations (historical) with mining_payouts (explicit payout records)
      const rows = await pgPool.query(`
        SELECT
          wallet_address,
          SUM(amount)   AS total_earned,
          COUNT(*)      AS share_count,
          MAX(created_at) AS last_seen
        FROM token_operations
        WHERE operation_type = 'mining_reward'
          AND status = 'confirmed'
        GROUP BY wallet_address
        UNION ALL
        SELECT
          wallet_address,
          SUM(amount)   AS total_earned,
          SUM(share_count) AS share_count,
          MAX(paid_at)  AS last_seen
        FROM mining_payouts
        GROUP BY wallet_address
      `).then(async (queryResult) => {
        // Merge by wallet_address
        const merged: Record<string, { total: number; shares: number; last: string }> = {};
        for (const r of queryResult.rows) {
          const k = r.wallet_address;
          if (!merged[k]) merged[k] = { total: 0, shares: 0, last: r.last_seen };
          merged[k].total += Number(r.total_earned);
          merged[k].shares += Number(r.share_count);
          if (r.last_seen > merged[k].last) merged[k].last = r.last_seen;
        }
        return Object.entries(merged)
          .sort((a, b) => b[1].total - a[1].total)
          .slice(0, 25)
          .map(([address, d], i) => ({
            rank: i + 1,
            address,
            totalEarned: d.total,
            shareCount: d.shares,
            lastSeen: d.last,
          }));
      });
      res.json(rows);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/mining/payout — record a payout to the persistent mining_payouts table
  app.post("/api/mining/payout", requireAdmin, async (req, res) => {
    try {
      const { walletAddress, amount, blockHeight, poolName, shareCount } = req.body;
      if (!walletAddress || !amount) return res.status(400).json({ error: 'walletAddress and amount required' });
      await pgPool.query(
        `INSERT INTO mining_payouts (wallet_address, amount, block_height, pool_name, share_count)
         VALUES ($1,$2,$3,$4,$5)`,
        [walletAddress, Number(amount), blockHeight ?? null, poolName ?? 'default', shareCount ?? 1]
      );
      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Genesis status — supply is read from block zero on an approved live node ─
  app.get("/api/chain/genesis-status", requireAuth, async (req, res) => {
    const requestedNetwork = typeof req.query.network === "string" ? req.query.network : "mainnet";
    if (!ALL_NETWORKS.includes(requestedNetwork as any)) {
      return res.status(400).json({ error: "Invalid network" });
    }
    const network = requestedNetwork as (typeof ALL_NETWORKS)[number];
    const chainId = NETWORK_CFGS[network].chainId;
    const walletConfiguration = getReservedWalletConfiguration();
    const addresses = network === "mainnet" && walletConfiguration.configured
      ? walletConfiguration.wallets.filter((wallet) => wallet.allocation > 0).map((wallet) => wallet.address)
      : [];

    try {
      const { rows } = await pgPool.query<{
        id: string;
        node_type: string;
        ip_address: string | null;
        hostname: string | null;
        rpc_port: number | null;
        rpc_url: string | null;
        is_online: boolean | null;
      }>(
        `SELECT id, node_type, ip_address, hostname, rpc_port, rpc_url, is_online
         FROM node_installations
         WHERE is_approved=true
           AND COALESCE(network, 'mainnet')=$1
           AND LOWER(node_type) IN ('rpc', 'rpcnode', 'fullnode', 'boostnode', 'validator', 'validatornode', 'genesis')
           AND (ip_address IS NOT NULL OR hostname IS NOT NULL OR rpc_url IS NOT NULL)
         ORDER BY CASE WHEN is_online THEN 0 ELSE 1 END,
           CASE LOWER(node_type)
             WHEN 'rpc' THEN 0
             WHEN 'rpcnode' THEN 0
             WHEN 'fullnode' THEN 1
             WHEN 'boostnode' THEN 2
             WHEN 'validator' THEN 3
             WHEN 'validatornode' THEN 3
             WHEN 'genesis' THEN 4
             ELSE 4
           END
         LIMIT 12`,
        [network],
      );

      const defaultRpcPort = NETWORK_CFGS[network].ports.rpc;
      const candidates: Array<{
        url: string;
        nodeType: string;
        host?: string | null;
        port?: number | null;
        nodeId?: string;
        wasOnline?: boolean;
      }> = [];
      for (const node of rows) {
        const host = node.ip_address || node.hostname;
        const port = Number(node.rpc_port || defaultRpcPort);
        const url = node.rpc_url
          ? normalizeNodeRpcUrl(node.rpc_url, null, defaultRpcPort)
          : normalizeNodeRpcUrl(host, port, defaultRpcPort);
        if (url && !candidates.some((candidate) => candidate.url === url)) {
          candidates.push({
            url,
            nodeType: normalizeNodeTypeAlias(node.node_type),
            host,
            port: Number.isInteger(port) && port > 0 && port <= 65_535 ? port : defaultRpcPort,
            nodeId: node.id,
            wasOnline: Boolean(node.is_online),
          });
        }
      }

      const configuredRpcs = getConfiguredNodeRpcUrls(network);
      for (const configuredRpc of configuredRpcs) {
        const configuredUrl = normalizeNodeRpcUrl(configuredRpc, null, NETWORK_CFGS[network].ports.rpc);
        if (configuredUrl && !candidates.some((candidate) => candidate.url === configuredUrl)) {
          candidates.push({ url: configuredUrl, nodeType: "configured-rpc" });
        }
      }

      const attempts: Array<{ url: string; nodeType: string; error: string }> = [];
      for (const candidate of candidates) {
        let diagnosis = await diagnoseGenesisRpc(candidate.url, chainId, addresses);
        if (!diagnosis.snapshot && candidate.host && candidate.port) {
          const fallbackUrl = nodeRpcLoopbackFallback(candidate.url, candidate.host, candidate.port);
          if (fallbackUrl) {
            const viaLoopback = await diagnoseGenesisRpc(fallbackUrl, chainId, addresses);
            if (viaLoopback.snapshot) diagnosis = viaLoopback;
            else if (viaLoopback.error) diagnosis = { snapshot: null, error: `${diagnosis.error ?? "unreachable"}; loopback ${fallbackUrl}: ${viaLoopback.error}` };
          }
        }
        if (!diagnosis.snapshot) {
          attempts.push({ url: candidate.url, nodeType: candidate.nodeType, error: diagnosis.error ?? "No valid block zero response." });
          continue;
        }
        if (candidate.nodeId && !candidate.wasOnline) {
          storage.updateNode(candidate.nodeId, { isOnline: true, lastHeartbeat: new Date() }).catch(() => {});
        }
        res.setHeader("Cache-Control", "no-store");
        return res.json({
          configured: true,
          network,
          symbol: NETWORK_CFGS[network].symbol,
          nodeType: candidate.nodeType,
          ...diagnosis.snapshot,
          attempts,
        });
      }

      res.setHeader("Cache-Control", "no-store");
      return res.json({
        configured: false,
        network,
        reason: candidates.length ? "genesis-not-confirmed" : "no-online-node",
        configuredRpcCount: configuredRpcs.length,
        attempts,
      });
    } catch (error) {
      console.error("[genesis-status] Failed to read approved node info:", error);
      return res.status(503).json({ configured: false, error: "Node information is unavailable" });
    }
  });

  // ── Genesis JSON builder — fixed approved allocations for new chains ────────
  // Existing database balances are intentionally excluded from a fresh genesis.
  app.get("/api/chain/genesis.json", (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const requestedNetwork = String(req.query.network ?? "mainnet");
    if (!ALL_NETWORKS.includes(requestedNetwork as any)) {
      return res.status(400).json({ error: "Invalid network" });
    }
    if (requestedNetwork !== "mainnet") {
      return res.status(409).json({
        error: "Genesis treasury recipients are configured for mainnet only. Testnet and devnet genesis exports cannot use these addresses.",
      });
    }
    const genesisNetwork = "mainnet";
    const chainId = NETWORK_CFGS[genesisNetwork].chainId;
    const walletConfiguration = getReservedWalletConfiguration();
    if (!walletConfiguration.configured) {
      return res.status(503).json({
        error: "Genesis recipients are not fully configured on this server.",
        issues: walletConfiguration.issues,
      });
    }
    const wallets = walletConfiguration.wallets;
    const founder = wallets.find((wallet) => wallet.key === "founder");
    if (!founder) return res.status(503).json({ error: "Configure a founder genesis recipient before exporting genesis.json." });

    try {
      const alloc: Record<string, { balance: string }> = {};
      if (TOTAL_GENESIS_SUPPLY !== 3_000_000_000) {
        throw new Error(`Configured genesis allocation totals ${TOTAL_GENESIS_SUPPLY}, expected 3000000000 GYDS`);
      }
      for (const wallet of wallets) {
        if (!Number.isSafeInteger(wallet.allocation) || wallet.allocation < 0) {
          throw new Error(`Invalid genesis allocation for ${wallet.key}`);
        }
        if (wallet.allocation === 0) continue;
        const address = wallet.address.toLowerCase();
        if (!/^0x[0-9a-f]{40}$/.test(address) || alloc[address]) {
          throw new Error(`Invalid or duplicate genesis recipient for ${wallet.key}`);
        }
        const wei = BigInt(wallet.allocation) * 10n ** 18n;
        alloc[address] = { balance: `0x${wei.toString(16)}` };
      }

      const genesis = {
        config: {
          chainId,
          homesteadBlock: 0,
          eip150Block: 0,
          eip155Block: 0,
          eip158Block: 0,
          byzantiumBlock: 0,
          constantinopleBlock: 0,
          petersburgBlock: 0,
          istanbulBlock: 0,
          berlinBlock: 0,
          londonBlock: 0,
          clique: { period: 120, epoch: 30000 },
        },
        difficulty: '1',
        gasLimit: '0x47b760',
        // Clique: 32-byte vanity + 20-byte sealer address + 65-byte seal
        extradata: '0x' + '0'.repeat(64) + founder.address.slice(2) + '0'.repeat(130),
        alloc,
      };

      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', 'attachment; filename="genesis.json"');
      res.json(genesis);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Install scripts — served as plain text for curl | bash usage ───────────
  app.get("/scripts/:scriptName", (req, res) => {
    const allowed = [
      'install-gyds-node.sh', 'install-fullnode.sh', 'install-litenode.sh',
      'install-rpcnode.sh', 'install-genesis.sh', 'setup-server.sh',
      'install-all-nodes.sh', 'setup-wireguard-mesh.sh',
    ];
    const name = req.params.scriptName;
    if (!allowed.includes(name)) return res.status(404).send('Script not found\n');
    const scriptPath = path.join(process.cwd(), 'public', 'scripts', name);
    if (!fs.existsSync(scriptPath)) return res.status(404).send(`${name} not found\n`);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.sendFile(scriptPath);
  });

  // ── Server-side balance endpoint ──────────────────────────────────────────
  // ?network=mainnet|testnet  (omit for a global sum across all networks)
  app.get("/api/user/balance", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { pool: pgPool } = await import("./db");
    try {
      // Collect all addresses: wallets table + users.wallet_address (covers founder wallet)
      const walletsRes = await pgPool.query(`SELECT address FROM wallets WHERE user_id=$1`, [user.id]).catch(() => ({ rows: [] }));
      const userRow    = await pgPool.query(`SELECT wallet_address FROM users WHERE id=$1`, [user.id]).catch(() => ({ rows: [] }));
      const rawAddresses: string[] = [
        ...walletsRes.rows.map((r: any) => r.address),
        ...(userRow.rows[0]?.wallet_address ? [userRow.rows[0].wallet_address] : []),
      ];
      // Deduplicate and lowercase
      const addresses: string[] = [...new Set(rawAddresses.map((a: string) => a.toLowerCase()))].filter(Boolean);

      // Allow callers to scope balance to a single network
      const netFilter = typeof req.query.network === "string" && ["mainnet","testnet","devnet"].includes(req.query.network)
        ? req.query.network : null;

      let gyds = 0, gyd = 0, gusd = 0;

      if (addresses.length > 0) {
        // $1,$2,... placeholders for addresses; network param appended at the end if needed
        const addrList  = addresses.map((_: any, i: number) => `$${i + 1}`).join(",");
        const netClause = netFilter ? ` AND (network=$${addresses.length + 1} OR operation_type LIKE 'premine_%')` : "";
        const netArgs   = netFilter ? [...addresses, netFilter] : addresses;

        const ops = await pgPool.query(
          `SELECT operation_type, amount FROM token_operations WHERE status='confirmed' AND LOWER(wallet_address) = ANY(ARRAY[${addrList}])${netClause}`,
          netArgs
        ).catch(() => ({ rows: [] }));

        for (const op of ops.rows) {
          const amt = Number(op.amount ?? 0);
          const t = op.operation_type ?? "";
          gyds += getTokenOperationBalanceDelta(t, "GYDS", amt);
          gyd += getTokenOperationBalanceDelta(t, "GYD", amt);
          gusd += getTokenOperationBalanceDelta(t, "GUSD", amt);
        }

        // Transactions: network-filtered; premines (faucet address 0x…fac3) always pass through
        const txNetClause = netFilter ? ` AND (network=$${addresses.length + 1} OR LOWER(from_address)='0x000000000000000000000000000000000000fac3')` : "";
        const txRes = await pgPool.query(
          `SELECT from_address, to_address, token_symbol, amount, fee FROM transactions WHERE status='confirmed' AND (LOWER(from_address) = ANY(ARRAY[${addrList}]) OR LOWER(to_address) = ANY(ARRAY[${addrList}]))${txNetClause}`,
          netArgs
        ).catch(() => ({ rows: [] }));

        for (const tx of txRes.rows) {
          const amt = Number(tx.amount ?? 0);
          const fee = Number(tx.fee ?? 0);
          const sym = (tx.token_symbol ?? "GYDS").toUpperCase();
          const fromMe = addresses.includes((tx.from_address ?? "").toLowerCase());
          const toMe   = addresses.includes((tx.to_address   ?? "").toLowerCase());
          if (sym === "GYDS") { if (fromMe) gyds -= amt + fee; if (toMe) gyds += amt; }
          else if (sym === "GYD") { if (fromMe) gyd -= amt + fee; if (toMe) gyd += amt; }
          else if (sym === "GUSD") { if (fromMe) gusd -= amt + fee; if (toMe) gusd += amt; }
        }
      }

      res.json({ gyds: Math.max(0, gyds), gyd: Math.max(0, gyd), gusd: Math.max(0, gusd), addresses, network: netFilter ?? "all" });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── RPC Proxy: forward JSON-RPC to best running node for a network ─────────
  // ── Built-in JSON-RPC endpoint (/rpc) ────────────────────────────────────
  // Wallets (MetaMask, Trust Wallet, Coinbase) validate an RPC URL by calling
  // eth_chainId on it before adding the network. This endpoint always responds
  // correctly so wallet_addEthereumChain succeeds even without a running node.
  // It also tries to proxy to a local test node when one is running.
  app.all("/rpc", async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') return res.sendStatus(204);

    const body = (req.method === 'GET' ? {} : req.body) ?? {};
    const { method, params = [], id = 1 } = body;
    const requestedNetwork = String(req.query.network ?? body._network ?? "mainnet");
    const rpcNetwork = ALL_NETWORKS.includes(requestedNetwork as any)
      ? requestedNetwork as (typeof ALL_NETWORKS)[number]
      : "mainnet";

    const ok = (result: any) => res.json({ jsonrpc: '2.0', result, id });
    const err = (code: number, msg: string) =>
      res.json({ jsonrpc: '2.0', error: { code, message: msg }, id });

    // Try to proxy to a running local test node first
    const allNodes = testNodeManager.status() as any;
    const selectedNodes = allNodes[rpcNetwork] ?? {};
    const tryTypes = ['rpc', 'fullnode', 'boostnode', 'lite', 'validator'] as const;
    let livePort: number | null = null;
    for (const t of tryTypes) {
      if (selectedNodes[t]?.running) { livePort = selectedNodes[t].port; break; }
    }
    if (livePort && method) {
      try {
        const upstream = await fetch(`http://localhost:${livePort}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', method, params, id }),
          signal: AbortSignal.timeout(4000),
        });
        return res.json(await upstream.json());
      } catch { /* fall through to built-in */ }
    }

    // Built-in responses — always work, no node needed
    const CHAIN_ID_HEX = NETWORK_CFGS[rpcNetwork].chainIdHex;
    const NETWORK_ID   = String(NETWORK_CFGS[rpcNetwork].chainId);

    // Get latest block height from DB for a realistic eth_blockNumber
    const blkRow = await pgPool.query(
      `SELECT MAX(block_number::bigint) AS h FROM transactions WHERE block_number ~ '^[0-9]+$'`
    ).catch(() => ({ rows: [{ h: null }] }));
    const blockHex = '0x' + (Number(blkRow.rows[0]?.h ?? 0)).toString(16);

    if (!method) return ok(null);

    switch (method) {
      case 'eth_chainId':               return ok(CHAIN_ID_HEX);
      case 'net_version':              return ok(NETWORK_ID);
      case 'eth_blockNumber':          return ok(blockHex || '0x0');
      case 'web3_clientVersion':       return ok('GYDSchain/v1.0.0/linux-amd64/go1.21.0');
      case 'net_listening':            return ok(true);
      case 'net_peerCount':            return ok('0x0');
      case 'eth_protocolVersion':      return ok('0x41');
      case 'eth_syncing':              return ok(false);
      case 'eth_gasPrice':             return ok('0x3B9ACA00');       // 1 gwei
      case 'eth_maxPriorityFeePerGas': return ok('0x59682F00');       // 1.5 gwei
      case 'eth_estimateGas':          return ok('0x5208');           // 21000
      case 'eth_getCode':              return ok('0x');
      case 'eth_call':                 return ok('0x');
      case 'eth_getTransactionCount':  return ok('0x0');
      case 'eth_getBalance': {
        const addr = (params[0] || '').toLowerCase();
        const bal = await getUserTokenBalance(pgPool, [addr], "GYDS").catch(() => 0);
        const wei = '0x' + BigInt(Math.floor(bal * 1e18)).toString(16);
        return ok(wei);
      }
      case 'eth_getBlockByNumber':
      case 'eth_getBlockByHash':
        return ok(null);
      default:
        return err(-32601, `Method ${method} not supported`);
    }
  });

  // ── Server-side balance fetch (used by useRpcBalance hook in browser) ───────
  // Browser can't reach localhost:PORT directly, so we proxy here server-side.
  app.get("/api/rpc/balance", async (req, res) => {
    const network  = ((req.query.network as string) || "mainnet") as ValidNetwork;
    const addrsRaw = (req.query.addresses as string) ?? "";
    const addresses = addrsRaw.split(",").map(a => a.trim().toLowerCase()).filter(a => /^0x[0-9a-f]{40}$/.test(a));

    if (!addresses.length) return res.json({ perAddress: {}, total: "0", network, source: "empty" });

    // Try a local running test-node first (server-side fetch is allowed)
    const allNodes = testNodeManager.status() as any;
    const netStatus = allNodes[VALID_NETWORKS.includes(network) ? network : "mainnet"] ?? {};
    const tryTypes = ["rpc", "fullnode", "boostnode", "lite", "validator"] as const;
    let livePort: number | null = null;
    for (const t of tryTypes) { if (netStatus[t]?.running) { livePort = netStatus[t].port; break; } }

    // If no managed test node, try the configured RPC for the selected network
    // then registered DB nodes. Never use mainnet as a fallback for another network.
    if (!livePort) {
      const primaryRpc = network === "testnet"
        ? (process.env.GYDS_TESTNET_RPC_URL || "http://localhost:8600")
        : network === "devnet"
          ? (process.env.GYDS_DEVNET_RPC_URL || "http://localhost:8700")
          : (process.env.GYDS_RPC_URL || "http://localhost:8545");
      const candidateUrls: string[] = [primaryRpc];
      // Add DB-registered online nodes
      const regNodes = await pgPool.query(
        `SELECT ip_address, hostname, rpc_port FROM node_installations WHERE is_approved=true AND is_online=true AND (ip_address IS NOT NULL OR hostname IS NOT NULL) LIMIT 3`
      ).catch(() => ({ rows: [] as any[] }));
      for (const row of regNodes.rows) {
        const h = row.ip_address || row.hostname;
        const p = row.rpc_port || 8545;
        candidateUrls.push(`http://${h}:${p}`);
      }
      for (const rpcBase of candidateUrls) {
        const perAddress: Record<string, string> = {};
        let totalEther = 0;
        let anySuccess = false;
        for (const addr of addresses) {
          try {
            const r = await fetch(rpcBase, {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ jsonrpc: "2.0", method: "eth_getBalance", params: [addr, "latest"], id: 1 }),
              signal: AbortSignal.timeout(4000),
            });
            const j = await readJsonBody<any>(r);
            const wei = j?.result ? BigInt(j.result) : BigInt(0);
            const ether = Number(wei) / 1e18;
            perAddress[addr] = ether.toFixed(6);
            totalEther += ether;
            anySuccess = true;
          } catch { perAddress[addr] = "0"; }
        }
        if (anySuccess) return res.json({ perAddress, total: totalEther.toFixed(6), network, source: rpcBase });
      }
    }

    // Local test node available — fetch from it
    if (livePort) {
      const perAddress: Record<string, string> = {};
      let totalEther = 0;
      for (const addr of addresses) {
        try {
          const r = await fetch(`http://localhost:${livePort}`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", method: "eth_getBalance", params: [addr, "latest"], id: 1 }),
            signal: AbortSignal.timeout(4000),
          });
          const j = await readJsonBody<any>(r);
          const wei = j?.result ? BigInt(j.result) : BigInt(0);
          const ether = Number(wei) / 1e18;
          perAddress[addr] = ether.toString();
          totalEther += ether;
        } catch { perAddress[addr] = "0"; }
      }
      return res.json({ perAddress, total: totalEther.toString(), network, source: "local-node" });
    }

    // No node running — compute from token_operations + transactions (DB balance)
    const addrParams = addresses.map((_: any, i: number) => `$${i + 1}`).join(",");
    let totalEther = 0;
    const perAddress: Record<string, string> = {};
    for (const addr of addresses) perAddress[addr] = "0";

    const ops = await pgPool.query(
      `SELECT operation_type, amount, wallet_address FROM token_operations WHERE status='confirmed' AND LOWER(wallet_address) = ANY(ARRAY[${addrParams}])`,
      addresses
    ).catch(() => ({ rows: [] }));
    const txs = await pgPool.query(
      `SELECT from_address, to_address, amount, fee, token_symbol FROM transactions WHERE status='confirmed' AND (LOWER(from_address) = ANY(ARRAY[${addrParams}]) OR LOWER(to_address) = ANY(ARRAY[${addrParams}]))`,
      addresses
    ).catch(() => ({ rows: [] }));

    const addrBal: Record<string, number> = {};
    for (const addr of addresses) addrBal[addr] = 0;

    for (const op of ops.rows) {
      const addr = (op.wallet_address ?? "").toLowerCase();
      const amt = Number(op.amount ?? 0);
      const t = op.operation_type ?? "";
      if (!addrBal[addr] && addrBal[addr] !== 0) continue;
      addrBal[addr] += getTokenOperationBalanceDelta(t, "GYDS", amt);
    }
    for (const tx of txs.rows) {
      const sym = (tx.token_symbol ?? "GYDS").toUpperCase();
      if (sym !== "GYDS" && sym !== "GYD") continue;
      const from = (tx.from_address ?? "").toLowerCase();
      const to   = (tx.to_address   ?? "").toLowerCase();
      const amt  = Number(tx.amount ?? 0);
      const fee  = Number(tx.fee ?? 0);
      if (addrBal[from] !== undefined) addrBal[from] -= amt + fee;
      if (addrBal[to]   !== undefined) addrBal[to]   += amt;
    }

    for (const [addr, bal] of Object.entries(addrBal)) {
      const v = Math.max(0, bal);
      perAddress[addr] = v.toString();
      totalEther += v;
    }

    res.json({ perAddress, total: totalEther.toString(), network, source: "db" });
  });

  app.post("/api/rpc", rpcLimiter, async (req, res) => {
    const requestedNetwork = String(req.query.network ?? req.body?._network ?? "mainnet").toLowerCase();
    const network: ValidNetwork = VALID_NETWORKS.includes(requestedNetwork as ValidNetwork)
      ? requestedNetwork as ValidNetwork
      : "mainnet";
    const expectedNetwork = NETWORK_CFGS[network];
    const body = { ...(req.body ?? {}) };
    delete body._network; // strip internal field before forwarding
    const identityResponse = buildRpcIdentityResponse(body.method, expectedNetwork, body.id);

    // Chain identity comes from the selected network's static config, so wallet
    // setup does not wait for slow/offline nodes. Live data and transaction
    // methods below still require a reachable RPC verified against this chain.
    if (identityResponse) return res.json(identityResponse);

    const all = testNodeManager.status() as any;
    const netStatus = all[VALID_NETWORKS.includes(network) ? network : "mainnet"] ?? {};
    const prioritized = ["rpc", "fullnode", "boostnode", "lite", "validator"] as const;

    // Build ordered list of URLs to try: managed test nodes first, then the
    // selected network's configured RPC, then that network's local fallback.
    const urls: string[] = [];
    for (const t of prioritized) {
      if (netStatus[t]?.running) urls.push(`http://localhost:${netStatus[t].port}`);
    }
    const configuredLocal = network === "mainnet"
      ? (process.env.GYDS_LOCAL_RPC_URL || "http://127.0.0.1:8545")
      : network === "testnet"
        ? (process.env.GYDS_TESTNET_LOCAL_RPC_URL || "http://127.0.0.1:8600")
        : (process.env.GYDS_DEVNET_LOCAL_RPC_URL || "http://127.0.0.1:8700");
    if (!urls.includes(configuredLocal)) urls.push(configuredLocal);
    const primary = network === "testnet"
      ? (process.env.GYDS_TESTNET_RPC_URL || "http://localhost:8600")
      : network === "devnet"
        ? (process.env.GYDS_DEVNET_RPC_URL || "http://localhost:8700")
        : (process.env.GYDS_RPC_URL || "http://localhost:8545");
    if (!urls.includes(primary)) urls.push(primary);
    const fallbackPorts = network === "mainnet"
      ? [8545, 8547, 8565, 8555, 8575, 8585]
      : network === "testnet"
        ? [8600, 8602, 8601, 8603, 8604]
        : [8700, 8702, 8701, 8703, 8704];
    for (const p of fallbackPorts) {
      const u = `http://localhost:${p}`;
      if (!urls.includes(u)) urls.push(u);
    }

    const mismatchedChainIds = new Set<string>();
    let unverifiedReachableEndpoint = false;
    for (const url of urls) {
      try {
        const identity = await getRpcEndpointIdentity(url);
        if (!identity.reachable) continue;
        if (identity.chainId === null) {
          unverifiedReachableEndpoint = true;
          continue;
        }
        if (identity.chainId !== BigInt(expectedNetwork.chainId)) {
          mismatchedChainIds.add(identity.chainId.toString());
          continue;
        }

        const upstream = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10000),
        });
        if (!upstream.ok) continue;
        const data = await upstream.json();
        res.json(data);
        return;
      } catch {}
    }

    const requestId = req.body?.id ?? null;
    if (mismatchedChainIds.size > 0 || unverifiedReachableEndpoint) {
      const reported = mismatchedChainIds.size > 0
        ? ` Reported chain ID(s): ${[...mismatchedChainIds].join(", ")}.`
        : "";
      return res.status(502).json({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: `No ${network} RPC endpoint could be verified against chain ID ${expectedNetwork.chainId}.${reported}`,
        },
        id: requestId,
      });
    }

    res.status(502).json({
      jsonrpc: "2.0",
      error: { code: -32603, message: `No live ${network} RPC endpoint is available.` },
      id: requestId,
    });
  });

  // ── Live Explorer: use only network-verified configured RPC endpoints ────
  app.get("/api/explorer/live-blocks", async (req, res) => {
    const requestedCount = parseInt(String(req.query.count ?? "20"), 10);
    const count = Number.isFinite(requestedCount) ? Math.max(1, Math.min(requestedCount, 50)) : 20;
    const requestedNetwork = String(req.query.network ?? "mainnet").toLowerCase();
    if (requestedNetwork !== "mainnet" && requestedNetwork !== "testnet") {
      return res.status(400).json({ ok: false, error: "network must be mainnet or testnet" });
    }
    try {
      const network = requestedNetwork as "mainnet" | "testnet";
      const latestResponse = await callGydsRpcForNetwork(network, "eth_blockNumber", []);
      const latestHex = latestResponse.result;
      if (typeof latestHex !== "string" || !/^0x[0-9a-f]+$/i.test(latestHex)) {
        throw new Error("Configured RPC returned an invalid block height.");
      }
      const latest = Number(BigInt(latestHex));
      if (!Number.isSafeInteger(latest) || latest < 0) {
        throw new Error("Configured RPC returned an out-of-range block height.");
      }
      const heights = Array.from({ length: Math.min(count, latest + 1) }, (_, i) => latest - i);
      const blockResults = await Promise.all(heights.map((height) =>
        callGydsRpcAtEndpoint(
          latestResponse.endpoint,
          "eth_getBlockByNumber",
          [`0x${height.toString(16)}`, true],
        ).catch(() => null),
      ));

      const blocks = blockResults
        .filter(Boolean)
        .flatMap((block: any) => {
          if (typeof block.number !== "string" || !/^0x[0-9a-f]+$/i.test(block.number) ||
            typeof block.hash !== "string" || typeof block.parentHash !== "string") return [];
          const timestampSeconds = typeof block.timestamp === "string" && /^0x[0-9a-f]+$/i.test(block.timestamp)
            ? Number(BigInt(block.timestamp))
            : Number.NaN;
          if (!Number.isSafeInteger(timestampSeconds) || !Array.isArray(block.transactions)) return [];
          const timestamp = timestampSeconds * 1000;
          const transactions = block.transactions.flatMap((transaction: any) => {
            const hash = typeof transaction === "string" ? transaction : transaction?.hash;
            if (typeof hash !== "string" || !/^0x[a-f0-9]{64}$/i.test(hash)) return [];
            const valueHex = typeof transaction === "object" ? transaction.value : null;
            const nonceHex = typeof transaction === "object" ? transaction.nonce : null;
            const amount = typeof valueHex === "string" && /^0x[0-9a-f]+$/i.test(valueHex)
              ? Number(BigInt(valueHex)) / 1e18
              : null;
            const nonce = typeof nonceHex === "string" && /^0x[0-9a-f]+$/i.test(nonceHex)
              ? Number(BigInt(nonceHex))
              : null;
            return [{
              id: hash,
              from: typeof transaction === "object" ? transaction.from ?? "" : "",
              to: typeof transaction === "object" ? transaction.to ?? "" : "",
              amount: Number.isFinite(amount) ? amount : null,
              fee: null,
              nonce,
              timestamp,
              status: "confirmed",
            }];
          });
          const quantity = (value: unknown) =>
            typeof value === "string" && /^0x[0-9a-f]+$/i.test(value) ? Number(BigInt(value)) : null;
          return [{
            height: Number(BigInt(block.number)),
            hash: block.hash,
            previousHash: block.parentHash,
            timestamp,
            txCount: transactions.length,
            transactions,
            validator: block.miner ?? block.author ?? "",
            validatorStake: null,
            miningRewards: [],
            signature: block.extraData ?? "0x",
            finalized: true,
            size: quantity(block.size),
            gasUsed: quantity(block.gasUsed),
            gasLimit: quantity(block.gasLimit),
          }];
        });
      const uniqueBlocks = [...new Map(blocks.map((block: any) => [block.height, block])).values()]
        .sort((a: any, b: any) => b.height - a.height);

      res.json({
        ok: true,
        online: true,
        network: requestedNetwork,
        chainId: latestResponse.chainId,
        source: "configured-rpc",
        asOf: new Date().toISOString(),
        blockHeight: latest,
        blocks: uniqueBlocks,
      });
    } catch (error: any) {
      const status = error instanceof ConfiguredRpcUnavailableError ? 503 : 502;
      res.status(status).json({
        ok: false,
        error: error?.message ?? "Configured chain RPC is unavailable.",
        blocks: [],
        blockHeight: null,
        online: false,
        network: requestedNetwork,
        source: null,
        asOf: null,
      });
    }
  });

  // ── Node Ping: admin manually tests a node's RPC via its VPN IP ──────────
  app.post("/api/nodes/:id/ping", requireAdmin, async (req, res) => {
    const { id } = req.params;
    try {
      const rows = await pgPool.query(
        `SELECT id, ip_address, hostname, rpc_port, node_type, rpc_url FROM node_installations WHERE id=$1`, [id]
      );
      if (!rows.rows.length) return res.status(404).json({ error: 'Node not found' });
      const node = rows.rows[0];
      const host = node.ip_address || node.hostname;
      if (!host && !node.rpc_url) {
        return res.status(400).json({ error: 'Node has no IP address, hostname, or RPC URL configured' });
      }
      const port = Number(node.rpc_port || 8545);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return res.status(400).json({ error: 'Node has an invalid RPC port configured' });
      }
      const rpcUrl = resolveNodeRpcUrl(node);
      if (!rpcUrl) {
        return res.status(400).json({ error: 'Node has an invalid RPC URL configured' });
      }
      const probe = await probeNodeRpcWithLocalFallback(rpcUrl, host, host ? port : null);
      const updates: Record<string, any> = probe.online
        ? { isOnline: true, lastHeartbeat: new Date(), ...(probe.blockHeight === undefined ? {} : { lastBlockHeight: probe.blockHeight }) }
        : { isOnline: false };
      await storage.updateNode(id, updates);
      res.json({
        ok: probe.online,
        online: probe.online,
        blockHeight: probe.blockHeight,
        latencyMs: probe.latencyMs,
        error: probe.error,
        rpcUrl: probe.rpcUrl || rpcUrl,
        reachableVia: probe.usedFallbackUrl,
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // ── Node Heartbeat: deployed nodes call this to stay online ───────────────
  // Auth: admin/founder session OR derived token (SHA-256 of nodeId + secret)
  app.post("/api/nodes/:id/heartbeat", async (req, res) => {
    const { id } = req.params;
    const { blockHeight, peers, hashRate, syncProgress, token, diskUsedGb } = req.body ?? {};

    let authorized = req.isAuthenticated() && ((req.user as any)._isAdmin || (req.user as any)._isFounder);
    if (!authorized && token) {
      const expected = crypto.createHash('sha256')
        .update(id + (process.env.SESSION_SECRET ?? 'chaincore-secret'))
        .digest('hex').slice(0, 32);
      authorized = (token === expected);
    }
    if (!authorized) return res.status(401).json({ error: 'Unauthorized. Provide admin session or valid node token.' });

    try {
      const updates: Record<string, any> = { isOnline: true, lastHeartbeat: new Date() };
      if (blockHeight !== undefined) updates.lastBlockHeight = Number(blockHeight);
      if (peers !== undefined) updates.peerCount = Number(peers);
      if (hashRate !== undefined) updates.hashRate = Number(hashRate);
      if (syncProgress !== undefined) {
        updates.syncProgress = Number(syncProgress);
        updates.isSynced = Number(syncProgress) >= 100;
      }
      if (diskUsedGb !== undefined) updates.diskUsedGb = Number(diskUsedGb);
      const node = await storage.updateNode(id, updates);
      if (!node) return res.status(404).json({ error: 'Node not found' });
      res.json({ ok: true, timestamp: new Date().toISOString() });
      broadcastActivity({ type: 'node_heartbeat', title: 'Node Heartbeat', detail: `${(node as any).nodeType ?? 'node'} · block ${blockHeight ?? '?'} · ${peers ?? '?'} peers`, meta: { id } });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // ── Node Token: get the heartbeat auth token for a specific node ───────────
  app.get("/api/nodes/:id/token", requireAuth, async (req, res) => {
    const user = req.user as any;
    try {
      const rows = await pgPool.query(`SELECT user_id FROM node_installations WHERE id=$1`, [req.params.id]);
      if (!rows.rows.length) return res.status(404).json({ error: 'Node not found' });
      const nodeOwnerId = rows.rows[0].user_id;
      if (!user._isAdmin && !user._isFounder && nodeOwnerId !== user.id) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      const token = crypto.createHash('sha256')
        .update(req.params.id + (process.env.SESSION_SECRET ?? 'chaincore-secret'))
        .digest('hex').slice(0, 32);
      res.json({ token, nodeId: req.params.id, heartbeatUrl: `/api/nodes/${req.params.id}/heartbeat` });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // ── Leaderboard ─────────────────────────────────────────────────────────────
  app.get("/api/leaderboard/xp", async (_req, res) => {
    res.json(await storage.getXpLeaderboard(20));
  });

  app.get("/api/leaderboard/transactions", async (_req, res) => {
    res.json(await storage.getTxLeaderboard(20));
  });

  app.get("/api/leaderboard/tokens", async (_req, res) => {
    res.json(await storage.getTokenLeaderboard(20));
  });

  app.get("/api/leaderboard/my-xp", requireAuth, async (req, res) => {
    const user = req.user as any;
    res.json(await storage.getMyXpRank(user.id));
  });

  app.post("/api/xp/award", requireAdmin, async (req, res) => {
    const { userId, eventType, xpAwarded, description } = req.body;
    if (!userId || !eventType || typeof xpAwarded !== "number") {
      res.status(400).json({ ok: false, message: "Missing required fields" });
      return;
    }
    await storage.awardXp(userId, eventType, xpAwarded, description ?? null);
    res.json({ ok: true });
  });

  // ── Achievements ───────────────────────────────────────────────────────────
  app.get("/api/achievements", requireAuth, async (req, res) => {
    const user = req.user as any;
    const data = await storage.getUserAchievements(user.id);
    res.json(data);
  });

  app.post("/api/achievements/:id/unlock", requireAdmin, async (req, res) => {
    const { userId } = req.body;
    if (!userId) { res.status(400).json({ ok: false, message: "userId required" }); return; }
    const ok = await storage.unlockAchievement(userId, req.params.id);
    res.json({ ok, message: ok ? "Achievement unlocked" : "Already earned" });
  });

  // ── Referral ───────────────────────────────────────────────────────────────
  app.get("/api/referral", requireAuth, async (req, res) => {
    const user = req.user as any;
    try {
      const data = await storage.getReferralStats(user.id);
      res.json(data);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/referral/use", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { code } = req.body;
    if (!code) return res.status(400).json({ ok: false, message: "Code required" });
    const result = await storage.useReferralCode(code, user.id);
    res.json(result);
  });

  app.get("/api/referral/leaderboard", async (_req, res) => {
    try {
      const result = await pgPool.query(`
        SELECT r.user_id, u.username, r.referred_count, r.total_earned
        FROM referrals r
        LEFT JOIN users u ON u.id::text = r.user_id
        ORDER BY r.referred_count DESC, r.total_earned DESC
        LIMIT 50
      `);
      res.json(result.rows);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Governance Treasury + Voting Power ────────────────────────────────────
  app.get("/api/governance/treasury", async (_req, res) => {
    try { res.json(await storage.getGovernanceTreasury()); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/governance/treasury/spending", async (_req, res) => {
    try { res.json(await storage.getTreasurySpending()); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.patch("/api/governance/treasury/:coin", requireAdmin, async (req, res) => {
    const { balance, usd_value } = req.body;
    await storage.updateTreasuryBalance(req.params.coin, balance, usd_value);
    res.json({ ok: true });
  });

  app.get("/api/governance/voting-power", requireAuth, async (req, res) => {
    const user = req.user as any;
    try { res.json(await storage.getUserVotingPower(user.id)); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Developer API Keys ────────────────────────────────────────────────────
  app.get("/api/developer/keys", requireAuth, async (req, res) => {
    const user = req.user as any;
    try { res.json(await storage.getUserApiKeys(user.id)); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/developer/keys", requireAuth, apiLimiter, async (req, res) => {
    const user = req.user as any;
    const { name, scopes } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: "Name required" });
    const existing = await storage.getUserApiKeys(user.id);
    if (existing.length >= 10) return res.status(400).json({ error: "Max 10 API keys per account" });
    const key = await storage.createApiKey(user.id, name.trim(), scopes ?? ['read:chain']);
    res.json(key);
  });

  app.get("/api/developer/usage", requireAuth, async (req, res) => {
    try { res.json(await storage.getApiUsageStats((req.user as any).id.toString())); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.delete("/api/developer/keys/:id", requireAuth, async (req, res) => {
    const user = req.user as any;
    await storage.revokeApiKey(user.id, req.params.id);
    res.json({ ok: true });
  });

  // ── Admin: users list + all achievements ──────────────────────────────────
  app.get("/api/admin/users-basic", requireAdmin, async (_req, res) => {
    try { res.json(await storage.getAllUsersBasic()); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/admin/achievements-all", requireAdmin, async (_req, res) => {
    try { res.json(await storage.getAllAchievements()); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── NFT ────────────────────────────────────────────────────────────────────
  const unavailableExplorerData = (dataset: string, reason: string) => ({
    dataset,
    status: "unavailable" as const,
    source: null,
    asOf: null,
    data: [],
    reason,
  });
  app.get("/api/explorer/nfts", (_req, res) => {
    res.json(unavailableExplorerData("nfts", "No verified on-chain NFT indexer is configured."));
  });
  app.get("/api/explorer/pools", (_req, res) => {
    res.json(unavailableExplorerData("pools", "No verified on-chain liquidity-pool indexer is configured."));
  });
  app.get("/api/explorer/contracts", (_req, res) => {
    res.json(unavailableExplorerData("contracts", "No verified contract discovery indexer is configured."));
  });
  app.get("/api/explorer/holders", (_req, res) => {
    res.json(unavailableExplorerData("holders", "No verified token-holder indexer is configured."));
  });

  app.get("/api/nft/collections", async (_req, res) => {
    try { res.json(await storage.getNftCollections()); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/nft/tokens", async (req, res) => {
    try {
      const { search = '', collectionId = '' } = req.query as Record<string, string>;
      res.json(await storage.getNftTokens(search, collectionId));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
  app.get("/api/nfts", async (req, res) => {
    try {
      const { search = '', collectionId = '', limit } = req.query as Record<string, string>;
      const tokens = await storage.getNftTokens(search, collectionId);
      res.json(limit ? tokens.slice(0, Number(limit)) : tokens);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/nft/mint", requireAuth, async (req, res) => {
    try {
      const uid = (req.user as any).id;
      const { name, collectionId, rarity, imageEmoji, description, royaltyPercent, attributes } = req.body;
      if (!name) return res.status(400).json({ error: "name required" });
      const token = await storage.mintNftToken(uid, { name, collectionId, rarity, imageEmoji, description, royaltyPercent, attributes });
      res.json(token);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/nft/my-tokens", requireAuth, async (req, res) => {
    try { res.json(await storage.getMyNftTokens((req.user as any).id)); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/nft/buy/:tokenId", requireAuth, async (req, res) => {
    try {
      const result = await storage.buyNftToken((req.user as any).id, req.params.tokenId);
      res.json(result);
    } catch (e: any) { res.status(400).json({ error: e.message }); }
  });

  app.post("/api/nft/list/:tokenId", requireAuth, async (req, res) => {
    try {
      const { price } = req.body;
      if (!price || Number(price) <= 0) return res.status(400).json({ error: "valid price required" });
      const result = await storage.listNftToken((req.user as any).id, req.params.tokenId, Number(price));
      res.json(result);
    } catch (e: any) { res.status(400).json({ error: e.message }); }
  });

  app.post("/api/nft/delist/:tokenId", requireAuth, async (req, res) => {
    try {
      const result = await storage.delistNftToken((req.user as any).id, req.params.tokenId);
      res.json(result);
    } catch (e: any) { res.status(400).json({ error: e.message }); }
  });

  app.post("/api/nft/batch-mint", requireAuth, async (req, res) => {
    try {
      const { items } = req.body;
      if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: "items array required" });
      if (items.length > 10) return res.status(400).json({ error: "max 10 NFTs per batch" });
      const results = await storage.batchMintNftTokens((req.user as any).id, items);
      res.json(results);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Governance Delegation ──────────────────────────────────────────────────
  app.get("/api/governance/delegations", requireAuth, async (req, res) => {
    try { res.json(await storage.getMyDelegations((req.user as any).id)); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/governance/delegate", requireAuth, async (req, res) => {
    try {
      const { delegateAddress, delegateUsername, powerDelegated } = req.body;
      if (!delegateAddress) return res.status(400).json({ error: "delegateAddress required" });
      const d = await storage.delegateVotingPower((req.user as any).id, delegateAddress, delegateUsername, Number(powerDelegated) || 100);
      res.json(d);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.delete("/api/governance/delegation/:id", requireAuth, async (req, res) => {
    try {
      await storage.revokeDelegation((req.user as any).id, req.params.id);
      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Social Verifications ───────────────────────────────────────────────────
  app.get("/api/identity/social", requireAuth, async (req, res) => {
    try { res.json(await storage.getUserSocialVerifications((req.user as any).id)); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/identity/social/challenge", requireAuth, async (req, res) => {
    try {
      const { platform, handle } = req.body;
      if (!platform || !handle) return res.status(400).json({ error: "platform and handle required" });
      const code = await storage.generateSocialChallenge((req.user as any).id, platform, handle);
      res.json({ code, platform, handle });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/identity/social/verify", requireAuth, async (req, res) => {
    try {
      const { platform } = req.body;
      if (!platform) return res.status(400).json({ error: "platform required" });
      const result = await storage.verifySocialChallenge((req.user as any).id, platform);
      res.json(result);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Bridge Transfers ───────────────────────────────────────────────────────
  app.get("/api/bridge/history", requireAuth, async (req, res) => {
    try { res.json(await storage.getUserBridgeTransfers((req.user as any).id)); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/bridge/transfer", requireAuth, async (req, res) => {
    try {
      const {
        fromChain, toChain, fromToken, toToken, amount, fee, txHash,
        sourceAddress, destinationAddress,
      } = req.body;
      if (!fromChain || !toChain || !amount) return res.status(400).json({ error: "fromChain, toChain, amount required" });
      const amountNumber = Number(amount);
      const feeNumber = Number(fee) || 0;
      if (!Number.isFinite(amountNumber) || amountNumber <= 0) {
        return res.status(400).json({ error: "amount must be a positive number" });
      }
      if (!Number.isFinite(feeNumber) || feeNumber < 0 || feeNumber >= amountNumber) {
        return res.status(400).json({ error: "fee must be non-negative and less than amount" });
      }
      if (String(toChain).toLowerCase() !== "gyds") {
        return res.status(400).json({ error: "Only transfers into the GYDS network are supported" });
      }
      const destination = String(destinationAddress ?? "").trim();
      if (!destination || destination.length > 255) {
        return res.status(400).json({ error: "destinationAddress is required" });
      }
      const transfer = await storage.createBridgeTransfer((req.user as any).id, {
        fromChain: String(fromChain).trim().slice(0, 80),
        toChain: String(toChain).trim().slice(0, 80),
        fromToken: String(fromToken ?? 'GYDS').trim().slice(0, 24),
        toToken: String(toToken ?? 'GYDS').trim().slice(0, 24),
        amount: amountNumber,
        fee: feeNumber,
        txHash: typeof txHash === "string" ? txHash.trim().slice(0, 255) : undefined,
      });
      res.status(202).json({ ...transfer, relayerConfigured: isBridgeRelayerConfigured() });

      // The transfer remains pending until the relayer proves the source-chain
      // deposit. Delivery is intentionally fire-and-forget after the response.
      notifyBridgeRelayer({
        event: "bridge.initiated",
        transferId: String(transfer.id),
        userId: String((req.user as any).id),
        fromChain: String(fromChain),
        toChain: String(toChain),
        fromToken: String(fromToken ?? "GYDS"),
        toToken: String(toToken ?? "GYDS"),
        amount: String(amountNumber),
        fee: String(feeNumber),
        sourceAddress: typeof sourceAddress === "string" ? sourceAddress.trim().slice(0, 255) : undefined,
        destinationAddress: destination,
        createdAt: new Date().toISOString(),
      }).catch(() => {});

      // Alert admins on large bridge transfers (>= 10,000 tokens)
      const LARGE_THRESHOLD = 10_000;
      if (amountNumber >= LARGE_THRESHOLD) {
        discordLargeBridgeTransfer(String(amount), fromChain, toChain, fromToken ?? 'GYDS').catch(() => {});
        pgPool.query(`SELECT telegram_chat_id FROM users WHERE (roles @> '{admin}' OR roles @> '{founder}') AND telegram_chat_id IS NOT NULL`)
        .then(({ rows }) => rows.forEach((r: any) => sendTelegramAlert(r.telegram_chat_id, 'custom', {
            title: `🌉 Large Bridge Transfer`,
            body: `<b>${amount} ${fromToken ?? 'GYDS'}</b>\n${fromChain} → ${toChain}`,
          }).catch(() => {})))
          .catch(() => {});
      }
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.patch("/api/bridge/transfer/:id", requireAuth, async (req, res) => {
    try {
      const { status, destTxHash } = req.body;
      const allowedStatuses = new Set(["pending", "processing", "confirmed", "completed", "failed"]);
      if (!allowedStatuses.has(String(status))) {
        return res.status(400).json({ error: "Invalid bridge transfer status" });
      }
      const result = await storage.updateBridgeTransferStatus(
        req.params.id,
        (req.user as any).id,
        String(status),
        typeof destTxHash === "string" ? destTxHash.trim().slice(0, 255) : undefined,
      );
      if (!result) return res.status(404).json({ error: "Bridge transfer not found" });
      res.json(result);
      // Send email on bridge completion
      if (status === 'completed' || status === 'confirmed') {
        const user = req.user as any;
        const email = user?.email;
        if (email && result) {
          sendBridgeCompletionEmail(email, {
            fromChain: (result as any).from_chain ?? 'Unknown',
            toChain: (result as any).to_chain ?? 'Unknown',
            fromToken: (result as any).from_token ?? 'GYDS',
            amount: String((result as any).amount ?? ''),
            destTxHash,
          }).catch(() => {});
        }
        (storage as any).createNotification(
          String(user?.id), 'bridge', '🌉 Bridge Complete',
          `Transfer completed${destTxHash ? ` · ${String(destTxHash).slice(0, 10)}…` : ''}`, '/defi'
        ).catch(() => {});
      }
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Insurance Protocol ─────────────────────────────────────────────────────
  app.get("/api/insurance/pools", async (_req, res) => {
    try { res.json(await storage.getInsurancePools()); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/insurance/buy", requireAuth, async (req, res) => {
    try {
      const { poolId, coverageAmount, durationDays } = req.body;
      if (!poolId || !coverageAmount) return res.status(400).json({ error: "poolId and coverageAmount required" });
      const policy = await storage.buyInsurancePolicy(
        (req.user as any).id, poolId, Number(coverageAmount), Number(durationDays) || 30
      );
      res.json(policy);
    } catch (e: any) { res.status(400).json({ error: e.message }); }
  });

  app.get("/api/insurance/my-policies", requireAuth, async (req, res) => {
    try { res.json(await storage.getUserInsurancePolicies((req.user as any).id)); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/insurance/claim/:policyId", requireAuth, async (req, res) => {
    try {
      const { reason } = req.body;
      if (!reason) return res.status(400).json({ error: "reason required" });
      const result = await storage.submitInsuranceClaim((req.user as any).id, req.params.policyId, reason);
      res.json(result);
    } catch (e: any) { res.status(400).json({ error: e.message }); }
  });

  // ── Underwriter Staking ────────────────────────────────────────────────────
  app.get("/api/insurance/stakes", requireAuth, async (req, res) => {
    try {
      const stakes = await pgPool.query(
        `SELECT us.*, ip.name as pool_name, ip.premium_rate
         FROM underwriter_stakes us
         JOIN insurance_pools ip ON ip.id = us.pool_id
         WHERE us.user_id = $1 ORDER BY us.created_at DESC`,
        [(req.user as any).id]
      ).catch(() => ({ rows: [] }));
      res.json(stakes.rows);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/insurance/stake", requireAuth, async (req, res) => {
    try {
      const { poolId, amount } = req.body;
      if (!poolId || !amount || Number(amount) <= 0) return res.status(400).json({ error: "poolId and amount required" });
      const userId = (req.user as any).id;
      await pgPool.query(
        `CREATE TABLE IF NOT EXISTS underwriter_stakes (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id TEXT NOT NULL, pool_id UUID NOT NULL,
          amount NUMERIC(20,6) NOT NULL, status TEXT NOT NULL DEFAULT 'active',
          earned NUMERIC(20,6) NOT NULL DEFAULT 0,
          staked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`
      );
      const [row] = (await pgPool.query(
        `INSERT INTO underwriter_stakes (user_id, pool_id, amount) VALUES ($1,$2,$3) RETURNING *`,
        [userId, poolId, Number(amount)]
      )).rows;
      await pgPool.query(
        `UPDATE insurance_pools SET total_staked = total_staked + $1 WHERE id = $2`,
        [Number(amount), poolId]
      ).catch(() => {});
      (storage as any).createNotification(userId.toString(), 'stake', '🛡️ Underwriting active', `You staked ${Number(amount).toLocaleString()} GYDS as an underwriter. You will earn premium proportional to your share.`, '/insurance').catch(() => {});
      res.json(row);
    } catch (e: any) { res.status(400).json({ error: e.message }); }
  });

  app.delete("/api/insurance/stake/:id", requireAuth, async (req, res) => {
    try {
      const userId = (req.user as any).id;
      const row = (await pgPool.query(
        `UPDATE underwriter_stakes SET status='withdrawn' WHERE id=$1 AND user_id=$2 AND status='active' RETURNING *`,
        [req.params.id, userId]
      )).rows[0];
      if (!row) return res.status(404).json({ error: "Stake not found" });
      await pgPool.query(`UPDATE insurance_pools SET total_staked = GREATEST(total_staked - $1, 0) WHERE id = $2`, [row.amount, row.pool_id]).catch(() => {});
      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Analytics: price history ───────────────────────────────────────────────
  app.get("/api/analytics/price-history/:coin", async (req, res) => {
    try {
      const requestedDays = Number(req.query.days);
      const days = requestedDays === 7 || requestedDays === 90 ? requestedDays : 30;
      res.setHeader("Cache-Control", "public, max-age=60");
      res.json(await fetchMarketPriceHistory(req.params.coin, days));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Webhooks ────────────────────────────────────────────────────────────────
  app.get("/api/webhooks", requireAuth, async (req, res) => {
    try { res.json(await storage.getUserWebhooks((req.user as any).id)); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/webhooks", requireAuth, async (req, res) => {
    try {
      const { url, events } = req.body;
      if (!url) return res.status(400).json({ error: "url required" });
      const wh = await storage.createWebhook((req.user as any).id, url, events ?? ['tx.confirmed', 'block.new']);
      res.json(wh);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.delete("/api/webhooks/:id", requireAuth, async (req, res) => {
    try {
      await storage.deleteWebhook((req.user as any).id, req.params.id);
      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.patch("/api/webhooks/:id", requireAuth, async (req, res) => {
    try {
      await storage.toggleWebhook((req.user as any).id, req.params.id, !!req.body.active);
      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Multi-Sig ─────────────────────────────────────────────────────────────
  app.get("/api/multisig/wallets", requireAuth, async (req, res) => {
    try { res.json(await storage.getUserMultisigWallets((req.user as any).id)); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/multisig/wallets", requireAuth, async (req, res) => {
    try {
      const { name, threshold, signers } = req.body;
      if (!name || !threshold || !signers?.length) return res.status(400).json({ error: "name, threshold, signers required" });
      const w = await storage.createMultisigWallet((req.user as any).id, name, parseInt(threshold), signers);
      res.json(w);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/multisig/wallets/:id/transactions", requireAuth, async (req, res) => {
    try { res.json(await storage.getMultisigTransactions(req.params.id)); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/multisig/transactions", requireAuth, async (req, res) => {
    try {
      const { walletId, toAddress, amount, symbol = 'GYDS', description = '' } = req.body;
      if (!walletId || !toAddress || !amount) return res.status(400).json({ error: "walletId, toAddress, amount required" });
      const tx = await storage.proposeMultisigTx((req.user as any).id, walletId, toAddress, parseFloat(amount), symbol, description);
      res.json(tx);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/multisig/transactions/:id/sign", requireAuth, async (req, res) => {
    try {
      const { action } = req.body;
      if (!['approve', 'reject'].includes(action)) return res.status(400).json({ error: "action must be approve or reject" });
      const tx = await storage.signMultisigTx((req.user as any).id, req.params.id, action as 'approve' | 'reject');
      res.json(tx);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Real-World Assets ─────────────────────────────────────────────────────
  app.get("/api/rwa/assets", async (_req, res) => {
    try { res.json(await storage.getRwaAssets()); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/rwa/invest", requireAuth, async (req, res) => {
    try {
      const { assetId, amount } = req.body;
      if (!assetId || !amount) return res.status(400).json({ error: "assetId and amount required" });
      const result = await storage.investRwa((req.user as any).id, assetId, parseFloat(amount));
      res.json(result);
    } catch (e: any) { res.status(400).json({ error: e.message }); }
  });

  app.get("/api/rwa/holdings", requireAuth, async (req, res) => {
    try { res.json(await storage.getUserRwaHoldings((req.user as any).id)); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Network Snapshots ──────────────────────────────────────────────────────
  app.get("/api/analytics/network-history", async (req, res) => {
    try {
      const hours = Math.max(1, Math.min(parseInt(String(req.query.hours ?? "24"), 10) || 24, 168));
      const network = String(req.query.network ?? "mainnet").toLowerCase();
      if (network !== "mainnet" && network !== "testnet") {
        return res.status(400).json({ error: "network must be mainnet or testnet" });
      }
      const rows = await storage.getNetworkHistory(hours, network, verifiedNetworkSnapshotsSince);
      res.json(rows.map((row: any) => ({ ...row, source: "configured-rpc" })));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Identity ───────────────────────────────────────────────────────────────
  app.get("/api/identity/did", requireAuth, async (req, res) => {
    try {
      const u = req.user as any;
      res.json(await storage.getOrCreateDID(u.id, u.email));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/identity/kyc", requireAuth, async (req, res) => {
    try { res.json(await storage.getUserKYC((req.user as any).id)); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/identity/reputation", requireAuth, async (req, res) => {
    try { res.json(await storage.getUserReputation((req.user as any).id)); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Public REST API v1 ─────────────────────────────────────────────────────
  app.get("/v1/network/stats", async (_req, res) => {
    try {
      const stats = await storage.getNetworkStats();
      res.json({ tps: 1250, chain_id: 198282, block_time: 120, block_time_ms: 120000, ...stats });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/v1/tokens", async (_req, res) => {
    try {
      const tokens = await storage.getActiveTokens();
      res.json(tokens);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/v1/validators", async (_req, res) => {
    try {
      const validators = await storage.getValidators?.() ?? [];
      res.json(validators);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/v1/oracle/prices", async (_req, res) => {
    try {
      const feeds = await storage.getOracleFeeds();
      const prices: Record<string, number | string> = {};
      const feedStatus: Record<string, ReturnType<typeof getOracleFeedHealth> & { value: number | null }> = {};
      const liveTimestamps: number[] = [];
      for (const feed of feeds as any[]) {
        const feedId = String(feed.feed_id ?? "").trim().toUpperCase();
        const health = getOracleFeedHealth(feed);
        const pair = feedId.split("/");
        const symbol = pair.length === 2 && pair[1] === "USD" ? pair[0] : feedId;
        const value = Number(feed.value);
        const liveValue = health.status === "live" && Number.isFinite(value) && value > 0
          ? value
          : null;
        feedStatus[symbol] = { ...health, value: liveValue };
        if (liveValue !== null) {
          prices[symbol] = liveValue;
          if (health.sourceUpdatedAt) liveTimestamps.push(new Date(health.sourceUpdatedAt).getTime());
        }
      }
      const latestTimestamp = liveTimestamps.filter(Number.isFinite).sort((a, b) => b - a)[0] ?? null;
      return res.json({
        ...prices,
        GYDS: prices.GYDS ?? null,
        GYD: prices.GYD ?? null,
        BTC: prices.BTC ?? null,
        ETH: prices.ETH ?? null,
        updated_at: latestTimestamp ? new Date(latestTimestamp).toISOString() : null,
        source: "automated-oracle-feeds",
        feeds: feedStatus,
      });
    } catch (e: any) {
      return res.status(500).json({ error: e.message });
    }
  });

  // ── Trade History ──────────────────────────────────────────────────────────
  app.get("/api/trades", async (req, res) => {
    res.setHeader("X-Data-Status", "unavailable");
    res.setHeader("X-Data-Source", "none");
    res.json([]);
  });

  app.get("/api/trades/status", (_req, res) => {
    res.json({
      status: "unavailable",
      source: null,
      asOf: null,
      trades: [],
      reason: "No chain-confirmed DEX trade indexer is configured.",
    });
  });

  app.get("/v1/address/:address/balance", async (req, res) => {
    try {
      const { address } = req.params;
      if (!isWalletAddress(address)) return res.status(400).json({ error: "invalid wallet address" });
      const balance = await getChainBalance(address);
      if (balance === null) return res.status(503).json({ error: "chain RPC unavailable" });
      res.json({ address, balance, coin: "GYDS" });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── In-App Notifications ───────────────────────────────────────────────────
  app.get("/api/notifications", requireAuth, async (req, res) => {
    try { res.json(await (storage as any).getUserNotifications((req.user as any).id.toString())); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/notifications", requireAdmin, async (req, res) => {
    try {
      const { userId, type = 'announcement', title, body, link } = req.body;
      if (!userId || !title || !body) return res.status(400).json({ error: "userId, title, body required" });
      res.json(await (storage as any).createNotification(userId, type, title, body, link));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/notifications/broadcast", requireAdmin, async (req, res) => {
    try {
      const { type = 'announcement', title, body, link } = req.body;
      if (!title || !body) return res.status(400).json({ error: "title and body required" });
      const users = await storage.getAllUsersBasic();
      await Promise.all(users.map((u: any) =>
        (storage as any).createNotification(u.id?.toString() ?? u.user_id, type, title, body, link).catch(() => {})
      ));
      res.json({ ok: true, sent: users.length });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.patch("/api/notifications/:id/read", requireAuth, async (req, res) => {
    try {
      await (storage as any).markNotificationRead((req.user as any).id.toString(), req.params.id);
      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.patch("/api/notifications/read-all", requireAuth, async (req, res) => {
    try {
      await (storage as any).markAllNotificationsRead((req.user as any).id.toString());
      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.delete("/api/notifications/:id", requireAuth, async (req, res) => {
    try {
      await (storage as any).dismissNotification((req.user as any).id.toString(), req.params.id);
      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Webhook Deliveries + Retry ─────────────────────────────────────────────
  app.get("/api/webhooks/:id/deliveries", requireAuth, async (req, res) => {
    try {
      res.json(await (storage as any).getWebhookDeliveries((req.user as any).id.toString(), req.params.id));
    } catch (e: any) { res.status(404).json({ error: e.message }); }
  });

  // Redeliver a specific delivery (fire the webhook again with the original event)
  app.post("/api/webhooks/:id/deliveries/:deliveryId/retry", requireAuth, async (req, res) => {
    const user = req.user as any;
    try {
      // Get webhook (ownership check)
      const whRows = await pgPool.query(
        `SELECT * FROM webhook_endpoints WHERE id=$1 AND user_id=$2`, [req.params.id, user.id]
      );
      if (!whRows.rows.length) return res.status(404).json({ error: "webhook not found" });
      const wh = whRows.rows[0];

      // Get original delivery
      const delRows = await pgPool.query(
        `SELECT * FROM webhook_deliveries WHERE id=$1 AND webhook_id=$2`, [req.params.deliveryId, req.params.id]
      );
      if (!delRows.rows.length) return res.status(404).json({ error: "delivery not found" });
      const delivery = delRows.rows[0];

      const payload = JSON.stringify({ event: delivery.event, retried: true, originalDelivery: delivery.id });
      const start = Date.now();
      let responseStatus = 0;
      let success = false;
      try {
        const resp = await fetch(wh.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-ChainCore-Secret": wh.secret ?? "" },
          body: payload,
          signal: AbortSignal.timeout(10000),
        });
        responseStatus = resp.status;
        success = resp.ok;
      } catch {}
      const duration = Date.now() - start;

      await pgPool.query(
        `INSERT INTO webhook_deliveries (webhook_id, event, response_status, success, duration_ms) VALUES ($1,$2,$3,$4,$5)`,
        [wh.id, delivery.event, responseStatus, success, duration]
      );
      res.json({ ok: true, success, responseStatus, durationMs: duration });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // Test-fire a webhook with a synthetic ping event
  app.post("/api/webhooks/:id/test", requireAuth, async (req, res) => {
    const user = req.user as any;
    try {
      const whRows = await pgPool.query(
        `SELECT * FROM webhook_endpoints WHERE id=$1 AND user_id=$2`, [req.params.id, user.id]
      );
      if (!whRows.rows.length) return res.status(404).json({ error: "webhook not found" });
      const wh = whRows.rows[0];
      const payload = JSON.stringify({ event: "ping", timestamp: new Date().toISOString(), chain: "GYDSchain" });
      const start = Date.now();
      let responseStatus = 0; let success = false;
      try {
        const resp = await fetch(wh.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-ChainCore-Secret": wh.secret ?? "" },
          body: payload,
          signal: AbortSignal.timeout(10000),
        });
        responseStatus = resp.status; success = resp.ok;
      } catch {}
      const duration = Date.now() - start;
      await pgPool.query(
        `INSERT INTO webhook_deliveries (webhook_id, event, response_status, success, duration_ms) VALUES ($1,$2,$3,$4,$5)`,
        [wh.id, "ping", responseStatus, success, duration]
      );
      res.json({ ok: true, success, responseStatus, durationMs: duration });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Oracle Admin ────────────────────────────────────────────────────────────
  app.get("/api/oracle/feeds", async (_req, res) => {
    try {
      const feeds = await storage.getOracleFeeds();
      res.json(feeds.map((feed: any) => ({ ...feed, health: getOracleFeedHealth(feed) })));
    }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/admin/oracle/refresh", requireAdmin, async (_req, res) => {
    try {
      res.json({ ...(await refreshOracleFeeds()), checkedAt: new Date().toISOString() });
    } catch (e: any) {
      res.status(500).json({ error: e.message ?? "Could not refresh oracle prices." });
    }
  });

  app.post("/api/admin/oracle/feeds", requireAdmin, (_req, res) => {
    res.status(409).json({
      error: "Oracle feed definitions are provisioned by the system; manual feed creation is disabled.",
    });
  });

  const updateOracleFeedFromBody = async (feedIdInput: unknown, body: any, res: any) => {
    const feedId = normalizeOracleFeedId(feedIdInput);
    if (!feedId) return res.status(400).json({ error: "A valid feed ID is required." });
    const patch: Record<string, unknown> = {};
    if (body?.value !== undefined) {
      return res.status(400).json({ error: "Oracle prices are provider-managed and cannot be entered manually." });
    }
    if (body?.description !== undefined) {
      if (body.description !== null && typeof body.description !== "string") {
        return res.status(400).json({ error: "Description must be text or null." });
      }
      const description = typeof body.description === "string" ? body.description.trim() : "";
      if (description.length > 240) return res.status(400).json({ error: "Description must be 240 characters or fewer." });
      patch.description = description || null;
    }
    if (body?.provider !== undefined) {
      if (typeof body.provider !== "string" || !body.provider.trim() || body.provider.trim().length > 80) {
        return res.status(400).json({ error: "Provider label must be 1–80 characters." });
      }
      patch.provider = body.provider.trim();
    }
    if (body?.decimals !== undefined) {
      const decimals = normalizeOracleDecimals(body.decimals);
      if (decimals === null) {
        return res.status(400).json({ error: "Feed decimals must be a whole number from 0 to 18." });
      }
      patch.decimals = decimals;
    }
    if (body?.active !== undefined) {
      if (typeof body.active !== "boolean") return res.status(400).json({ error: "Feed active state must be a boolean." });
      patch.active = body.active;
    }
    if (!Object.keys(patch).length) return res.status(400).json({ error: "Provide at least one feed setting to update." });
    try {
      const feed = await (storage as any).updateOracleFeed(feedId, patch);
      if (!feed) return res.status(404).json({ error: "Oracle feed not found." });
      return res.json(feed);
    } catch (error: any) {
      return res.status(500).json({ error: error?.message ?? "Could not update oracle feed." });
    }
  };

  app.patch("/api/admin/oracle/feeds", requireAdmin, async (req, res) => {
    await updateOracleFeedFromBody(req.body?.feedId, req.body, res);
  });

  app.get("/api/admin/oracle/submissions", requireAdmin, async (req, res) => {
    const feedId = normalizeOracleFeedId(req.query.feedId);
    if (!feedId) return res.status(400).json({ error: "A valid feedId query parameter is required." });
    try { res.json(await (storage as any).getOracleSubmissions(feedId)); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.put("/api/admin/oracle/feeds/:feedId", requireAdmin, async (req, res) => {
    await updateOracleFeedFromBody(req.params.feedId, req.body, res);
  });

  app.get("/api/oracle/feeds/:feedId/submissions", async (req, res) => {
    try { res.json(await (storage as any).getOracleSubmissions(req.params.feedId)); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Bridge Fee Config ───────────────────────────────────────────────────────
  app.get("/api/admin/bridge-fee-config", requireAdmin, async (_req, res) => {
    try {
      const feePercent = await (storage as any).getAdminConfig('bridge_fee_percent') ?? '0.3';
      const minFeeUsd  = await (storage as any).getAdminConfig('bridge_min_fee_usd')  ?? '1.0';
      const maxFeeUsd  = await (storage as any).getAdminConfig('bridge_max_fee_usd')  ?? '100.0';
      res.json({ feePercent: parseFloat(feePercent), minFeeUsd: parseFloat(minFeeUsd), maxFeeUsd: parseFloat(maxFeeUsd) });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.put("/api/admin/bridge-fee-config", requireAdmin, async (req, res) => {
    try {
      const { feePercent, minFeeUsd, maxFeeUsd } = req.body;
      if (feePercent !== undefined) await (storage as any).setAdminConfig('bridge_fee_percent', String(feePercent));
      if (minFeeUsd   !== undefined) await (storage as any).setAdminConfig('bridge_min_fee_usd',  String(minFeeUsd));
      if (maxFeeUsd   !== undefined) await (storage as any).setAdminConfig('bridge_max_fee_usd',  String(maxFeeUsd));
      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Admin: Monthly Leaderboard Reset ───────────────────────────────────────
  app.post("/api/admin/leaderboard/reset", requireAdmin, async (_req, res) => {
    try { res.json(await (storage as any).resetLeaderboard()); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Admin: Token Launch Visibility ─────────────────────────────────────────
  app.get("/api/admin/launches", requireAdmin, async (_req, res) => {
    try { res.json(await (storage as any).getPendingLaunches()); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.patch("/api/admin/launches/:id", requireAdmin, async (req, res) => {
    try {
      const { visible } = req.body;
      res.json(await (storage as any).updateLaunchVisibility(req.params.id, !!visible));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── KYC Tier Upgrade ───────────────────────────────────────────────────────
  app.post("/api/identity/kyc/upgrade", requireAuth, async (req, res) => {
    try {
      const { tier } = req.body;
      if (![1,2,3].includes(tier)) return res.status(400).json({ error: "tier must be 1, 2, or 3" });
      res.json(await (storage as any).upgradeKycTier((req.user as any).id, tier));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── RWA Yield Dashboard ────────────────────────────────────────────────────
  app.get("/api/rwa/yield", requireAuth, async (req, res) => {
    try { res.json(await (storage as any).getRwaYieldStats((req.user as any).id.toString())); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── REST API v1: configured-chain data ────────────────────────────────────
  const sendPublicChainApiError = (res: Response, error: any) => {
    if (error instanceof InvalidPublicChainApiRequestError) {
      return res.status(400).json({ error: error.message });
    }
    if (error instanceof ConfiguredRpcUnavailableError) {
      return res.status(503).json({ error: error.message });
    }
    if (error instanceof RpcMethodError) {
      return res.status(502).json({
        error: "The configured chain RPC rejected the request.",
        detail: error.message,
      });
    }
    console.error("[v1 chain API] configured RPC returned invalid data:", error?.message ?? error);
    return res.status(502).json({ error: "The configured chain RPC returned invalid data." });
  };

  app.get("/v1/blocks/:height", rpcLimiter, async (req, res) => {
    const network = normalizeGydsNetwork(req.query.network);
    if (!network) return res.status(400).json({ error: "network must be mainnet, testnet, or devnet" });
    if (!/^(0|[1-9]\d*)$/.test(req.params.height)) {
      return res.status(400).json({ error: "invalid block height" });
    }
    const height = Number(req.params.height);
    if (!Number.isSafeInteger(height)) return res.status(400).json({ error: "invalid block height" });
    try {
      const block = await getPublicBlockByHeight(height, network);
      if (!block) return res.status(404).json({ error: "block not found on the selected network" });
      return res.json(block);
    } catch (error: any) {
      return sendPublicChainApiError(res, error);
    }
  });

  app.get("/v1/tx/:hash", rpcLimiter, async (req, res) => {
    const network = normalizeGydsNetwork(req.query.network);
    if (!network) return res.status(400).json({ error: "network must be mainnet, testnet, or devnet" });
    try {
      const transaction = await getPublicTransactionByHash(req.params.hash, network);
      if (!transaction) return res.status(404).json({ error: "transaction not found on the selected network" });
      return res.json(transaction);
    } catch (error: any) {
      return sendPublicChainApiError(res, error);
    }
  });

  app.post("/v1/transactions/submit", rpcLimiter, async (req, res) => {
    const body = req.body ?? {};
    const network = normalizeGydsNetwork(body.network ?? req.query.network);
    if (!network) return res.status(400).json({ error: "network must be mainnet, testnet, or devnet" });
    const signedTransaction = body.signed_tx ?? body.raw;
    try {
      const result = await submitSignedTransaction(signedTransaction, network);
      return res.json(result);
    } catch (error: any) {
      return sendPublicChainApiError(res, error);
    }
  });

  app.get("/v1/pools", async (_req, res) => {
    try {
      const pools = await storage.getActivePools();
      res.json(pools);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Health Check ───────────────────────────────────────────────────────────
  // Lightweight database probe for local monitoring and the VPS watchdog.
  app.get("/api/health/db", async (_req, res) => {
    const started = Date.now();
    try {
      const result = await pgPool.query<{ connected: number }>("SELECT 1 AS connected");
      if (Number(result.rows[0]?.connected) !== 1) {
        return res.status(503).json({
          status: "unhealthy",
          database: false,
          latencyMs: Date.now() - started,
          timestamp: new Date().toISOString(),
        });
      }
      res.json({
        status: "healthy",
        database: true,
        latencyMs: Date.now() - started,
        timestamp: new Date().toISOString(),
      });
    } catch {
      res.status(503).json({
        status: "unhealthy",
        database: false,
        latencyMs: Date.now() - started,
        timestamp: new Date().toISOString(),
      });
    }
  });

  // ── Admin Monitoring (Validator + Explorer + System) ──────────────────────
  app.get("/api/admin/monitoring", requireAdmin, async (_req, res) => {
    try {
      const [validatorRows, nodeRows, rpcHealth] = await Promise.all([
        storage.getValidators?.().catch(() => [] as any[]),
        pgPool?.query(`SELECT COUNT(*) as total, SUM(CASE WHEN is_synced THEN 1 ELSE 0 END) as synced FROM node_installations`).catch(() => ({ rows: [{ total: 0, synced: 0 }] })),
        checkInfrastructureRpc("mainnet"),
      ]);
      const validators = Array.isArray(validatorRows) ? validatorRows : [];
      const nodeSummary = nodeRows?.rows?.[0] ?? { total: 0, synced: 0 };
      let dbOk = false;
      try { await pgPool?.query('SELECT 1'); dbOk = true; } catch { dbOk = false; }

      // ── Threshold alerts ────────────────────────────────────────────────────
      const activeCount = validators.filter((v: any) => v.status === 'active' || v.is_active).length;
      const allRpcDown = (rpcHealth as any[]).every((r: any) => !r.reachable);
      const alerts: string[] = [];
      if (activeCount === 0 && validators.length > 0) alerts.push(`⚠️ All validators are inactive (${validators.length} registered)`);
      if (allRpcDown) alerts.push('🔴 All RPC endpoints are unreachable');
      if (!dbOk) alerts.push('🔴 Database connection failed');
      if (alerts.length > 0) {
        const discordMod = await import('./discord').catch(() => null);
        if (discordMod?.discordAlert) {
          for (const msg of alerts) discordMod.discordAlert('Monitoring Alert', msg).catch(() => {});
        }
        pgPool?.query(
          `INSERT INTO user_notifications (user_id, title, body, type)
           SELECT id, 'Monitoring Alert', $1, 'alert'
           FROM users WHERE 'admin' = ANY(roles) OR 'founder' = ANY(roles) LIMIT 5`,
          [alerts.join(' | ')]
        ).catch(() => {});
      }

      res.json({
        timestamp: new Date().toISOString(),
        validators: { total: validators.length, active: activeCount },
        nodes: { total: Number(nodeSummary.total ?? 0), synced: Number(nodeSummary.synced ?? 0) },
        rpc: rpcHealth,
        db: dbOk,
        uptime: process.uptime(),
        memory: process.memoryUsage(),
        alerts,
      });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/deployment-health", async (_req, res) => {
    try {
      await pgPool.query("SELECT 1");
      res.json({ ok: true });
    } catch { res.status(503).json({ ok: false }); }
  });

  app.get("/api/health", async (_req, res) => {
    const rpcChecks = await checkInfrastructureRpc("mainnet");
    const allRpcOk = rpcChecks.some((r: any) => r.reachable);
    res.json({ status: allRpcOk ? "healthy" : "degraded", timestamp: new Date().toISOString(), chain_id: 198282, components: { rpc: rpcChecks } });
  });

  // ── Full infrastructure health check (replaces Supabase Edge Function) ──────
  app.get("/api/health/full", async (_req, res) => {
    const checkEndpoint = async (url: string, timeout = 5000) => {
      const start = Date.now();
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), timeout);
        const r = await fetch(url, { signal: ctrl.signal });
        clearTimeout(t);
        return { reachable: r.ok || r.status < 500, latency: Date.now() - start };
      } catch (e: any) { return { reachable: false, latency: Date.now() - start, error: e.message }; }
    };

    const dbStart = Date.now();
    let dbCheck = { reachable: false, latency: 0, error: "No pool" };
    try {
      await pgPool.query("SELECT 1");
      dbCheck = { reachable: true, latency: Date.now() - dbStart, error: '' };
    } catch (e: any) { dbCheck = { reachable: false, latency: Date.now() - dbStart, error: e.message }; }

    const [rpcChecks, wsCheck, explorerCheck, vpnCheck, testnetCheck] = await Promise.all([
      checkInfrastructureRpc("mainnet"),
      checkEndpoint("https://ws.netlifegy.com"),
      checkEndpoint("https://explorer.netlifegy.com"),
      checkEndpoint("https://vpn.netlifegy.com", 3000),
      checkInfrastructureRpc("testnet"),
    ]);

    const allRpcOk = rpcChecks.some((r: any) => r.reachable);
    const testnetResult = testnetCheck.find((result) => result.reachable) ?? testnetCheck[0] ?? {
      url: "testnet RPC",
      reachable: false,
      latency: 0,
      error: "No testnet RPC endpoints are configured.",
    };
    const overallHealthy = dbCheck.reachable && allRpcOk;

    res.status(overallHealthy ? 200 : 503).json({
      status: overallHealthy ? "healthy" : "degraded",
      timestamp: new Date().toISOString(),
      chain_id: 198282,
      components: {
        database: dbCheck,
        rpc: rpcChecks,
        websocket: { url: "wss://ws.netlifegy.com", ...wsCheck },
        explorer: { url: "https://explorer.netlifegy.com", ...explorerCheck },
        vpn: { url: "vpn.netlifegy.com", ...vpnCheck },
        testnet: testnetResult,
      },
    });
  });

  // ── Push Notifications ─────────────────────────────────────────────────────
  app.get("/api/push/vapid-key", async (_req, res) => {
    const key = await getVapidPublicKey();
    res.json({ publicKey: key });
  });

  app.post("/api/push/subscribe", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { subscription } = req.body;
    if (!subscription?.endpoint) return res.status(400).json({ error: "subscription required" });
    try {
      await pgPool.query(
        `INSERT INTO push_subscriptions (user_id, subscription)
         VALUES ($1, $2)
         ON CONFLICT (user_id, (subscription->>'endpoint')) DO UPDATE SET subscription = $2`,
        [user.id, JSON.stringify(subscription)]
      );
      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.delete("/api/push/subscribe", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { endpoint } = req.body;
    if (endpoint) {
      await pgPool.query(
        `DELETE FROM push_subscriptions WHERE user_id=$1 AND subscription->>'endpoint'=$2`,
        [user.id, endpoint]
      ).catch(() => {});
    } else {
      await pgPool.query(`DELETE FROM push_subscriptions WHERE user_id=$1`, [user.id]).catch(() => {});
    }
    res.json({ ok: true });
  });

  app.post("/api/push/test", requireAuth, async (req, res) => {
    const user = req.user as any;
    await sendPushToUser(user.id, {
      title: "🔔 ChainCore Test Push",
      body: "Push notifications are working!",
      url: "/",
    });
    res.json({ ok: true });
  });

  // ── Price Alerts CRUD ──────────────────────────────────────────────────────
  app.get("/api/price-alerts", requireAuth, async (req, res) => {
    const user = req.user as any;
    try {
      const alerts = await storage.getUserAlerts(user.id);
      res.json(alerts);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/price-alerts", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { tokenId, targetPrice, direction } = req.body;
    if (!tokenId || targetPrice == null || !direction) return res.status(400).json({ error: "tokenId, targetPrice, direction required" });
    if (!["above", "below"].includes(direction)) return res.status(400).json({ error: "direction must be above or below" });
    const tp = parseFloat(targetPrice);
    if (isNaN(tp) || tp <= 0) return res.status(400).json({ error: "targetPrice must be a positive number" });
    try {
      const alert = await storage.insertAlert({ userId: user.id, tokenId, targetPrice: tp.toString(), direction });
      res.json(alert);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.delete("/api/price-alerts/:id", requireAuth, async (req, res) => {
    const user = req.user as any;
    try {
      await storage.deleteAlert(req.params.id, user.id);
      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.patch("/api/price-alerts/:id/reset", requireAuth, async (req, res) => {
    const user = req.user as any;
    try {
      await pgPool.query(
        `UPDATE token_price_alerts SET is_triggered = false, triggered_at = NULL WHERE id = $1 AND user_id = $2`,
        [req.params.id, user.id]
      );
      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Price Alert NOTIFY trigger (internal) ──────────────────────────────────
  app.post("/api/price-alerts/notify", requireAdmin, async (req, res) => {
    const { userId, email, symbol, price, target, direction } = req.body;
    if (!symbol || !price || !target || !direction) return res.status(400).json({ error: "symbol, price, target, direction required" });
    try {
      await pgPool.query(
        `SELECT pg_notify('price_alert_trigger', $1)`,
        [JSON.stringify({ userId, email, symbol, price, target, direction })]
      );
      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Wallet Encryption Key status ───────────────────────────────────────────
  app.get("/api/wallet-encryption/status", requireAdmin, (_req, res) => {
    const keySet = !!process.env.WALLET_ENCRYPTION_KEY && process.env.WALLET_ENCRYPTION_KEY.length === 64;
    res.json({ enabled: keySet, algorithm: "AES-256-GCM" });
  });

  // ── Cash Out requests ──────────────────────────────────────────────────────
  app.post("/api/wallet/cashout", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { asset, amount, destination, note, payment_method } = req.body;
    if (!asset || !amount || !destination) return res.status(400).json({ error: "asset, amount, destination required" });
    try {
      const reference = `CO-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
      await pgPool.query(
        `CREATE TABLE IF NOT EXISTS cashout_requests (
          id SERIAL PRIMARY KEY, user_id TEXT NOT NULL, asset TEXT NOT NULL,
          amount NUMERIC NOT NULL, destination TEXT NOT NULL, note TEXT,
          reference TEXT UNIQUE NOT NULL, status TEXT DEFAULT 'pending',
          created_at TIMESTAMPTZ DEFAULT NOW(), processed_at TIMESTAMPTZ
        )`
      );
      // Ensure payment_method column exists
      await pgPool.query(`ALTER TABLE cashout_requests ADD COLUMN IF NOT EXISTS payment_method TEXT DEFAULT ''`).catch(() => {});
      await pgPool.query(
        `INSERT INTO cashout_requests (user_id, asset, amount, destination, note, reference, payment_method) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [user.id, asset, amount, destination, note || '', reference, payment_method || '']
      );
      res.json({ ok: true, reference, status: 'pending', message: 'Cash out request submitted. Processing: 1–3 business days.' });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/wallet/cashouts", requireAuth, async (req, res) => {
    const user = req.user as any;
    try {
      const { rows } = await pgPool.query(
        `SELECT * FROM cashout_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50`,
        [user.id]
      );
      res.json(rows);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/admin/cashouts", requireAdmin, async (_req, res) => {
    try {
      const { rows } = await pgPool.query(
        `SELECT cr.*, u.username FROM cashout_requests cr LEFT JOIN users u ON u.id::text=cr.user_id ORDER BY cr.created_at DESC LIMIT 200`
      );
      res.json(rows);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.patch("/api/admin/cashouts/:id", requireAdmin, async (req, res) => {
    const { status, notes } = req.body;
    try {
      const { rows } = await pgPool.query(
        `UPDATE cashout_requests SET status=$1, processed_at=NOW() WHERE id=$2 RETURNING *`,
        [status, String(req.params.id)]
      );
      const cashout = rows[0];
      if (cashout && (status === 'approved' || status === 'rejected' || status === 'completed')) {
        // Fetch user info for notifications
        const userRes = await pgPool.query(
          `SELECT id, email, telegram_chat_id FROM users WHERE id::text=$1`,
          [cashout.user_id]
        ).catch(() => ({ rows: [] }));
        const u = userRes.rows[0];
        if (u) {
          const isApproved = status === 'approved' || status === 'completed';
          const emoji = isApproved ? '✅' : '❌';
          const notifTitle = isApproved ? `${emoji} Cash Out Approved` : `${emoji} Cash Out Rejected`;
          const notifBody = isApproved
            ? `Your cash out of ${Number(cashout.amount).toLocaleString()} ${cashout.asset} via ${cashout.payment_method || 'bank'} has been approved.`
            : `Your cash out of ${Number(cashout.amount).toLocaleString()} ${cashout.asset} was rejected.${notes ? ` Reason: ${notes}` : ''}`;
          // In-app notification
          (storage as any).createNotification(u.id.toString(), 'cashout', notifTitle, notifBody, '/wallet').catch(() => {});
          // Email
          if (u.email) {
            sendCashoutStatusEmail(u.email, {
              status,
              reference: cashout.reference,
              amount: Number(cashout.amount).toLocaleString(),
              asset: cashout.asset,
              paymentMethod: cashout.payment_method || 'bank',
              destination: cashout.destination,
              adminNote: notes,
            }).catch(() => {});
          }
          // Telegram
          if (u.telegram_chat_id) {
            sendTelegramMessage(u.telegram_chat_id, `${notifTitle}\n${notifBody}\nRef: ${cashout.reference}`).catch(() => {});
          }
        }
      }
      res.json(cashout || {});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Cron Job Management ────────────────────────────────────────────────────
  interface CronJobState {
    id: string; name: string; description: string;
    schedule: string; intervalMs: number; enabled: boolean;
    lastRun: Date | null; nextRun: Date | null;
    lastStatus: 'success' | 'error' | 'running' | 'never';
    lastDuration: number | null; lastOutput: string | null;
    runCount: number; errorCount: number;
    timer: ReturnType<typeof setInterval> | null;
    fn: () => Promise<string>;
  }

  const cronJobs = new Map<string, CronJobState>();

  const scheduleToMs = (expr: string): number => {
    const presets: Record<string, number> = {
      '* * * * *': 60_000, '*/5 * * * *': 300_000, '*/15 * * * *': 900_000,
      '*/30 * * * *': 1_800_000, '0 * * * *': 3_600_000, '0 */6 * * *': 21_600_000,
      '0 */12 * * *': 43_200_000, '0 0 * * *': 86_400_000, '0 3 * * *': 86_400_000,
      '0 0 * * 0': 604_800_000,
    };
    return presets[expr] ?? 3_600_000;
  };

  const startCronTimer = (job: CronJobState) => {
    if (job.timer) { clearInterval(job.timer); job.timer = null; }
    if (!job.enabled) return;
    job.nextRun = new Date(Date.now() + job.intervalMs);
    job.timer = setInterval(async () => {
      if (!job.enabled) return;
      job.lastStatus = 'running';
      const start = Date.now();
      try {
        const out = await job.fn();
        job.lastStatus = 'success'; job.lastOutput = out;
        job.runCount++;
      } catch (e: any) {
        job.lastStatus = 'error'; job.errorCount++; job.lastOutput = String(e?.message || e);
      }
      job.lastRun = new Date(); job.lastDuration = Date.now() - start;
      job.nextRun = new Date(Date.now() + job.intervalMs);
    }, job.intervalMs);
  };

  const defineJob = (def: Omit<CronJobState, 'timer' | 'lastRun' | 'nextRun' | 'lastStatus' | 'lastDuration' | 'lastOutput' | 'runCount' | 'errorCount'>) => {
    const job: CronJobState = { ...def, timer: null, lastRun: null, nextRun: null, lastStatus: 'never', lastDuration: null, lastOutput: null, runCount: 0, errorCount: 0 };
    cronJobs.set(job.id, job);
    startCronTimer(job);
    return job;
  };

  defineJob({ id: 'db-pruner', name: 'DB Pruner', description: 'Prunes old network snapshots, expired tokens, stale API logs, and webhook deliveries', schedule: '0 3 * * *', intervalMs: 86_400_000, enabled: true,
    fn: async () => {
      const results: string[] = [];
      const prune = async (label: string, sql: string) => { try { const r = await pgPool.query(sql); results.push(`${label}: ${r.rowCount ?? 0} rows`); } catch (e: any) { results.push(`${label}: ERROR ${e.message}`); } };
      await prune('network_snapshots', `DELETE FROM network_snapshots WHERE created_at < NOW() - INTERVAL '30 days'`);
      await prune('api_usage_logs', `DELETE FROM api_usage_logs WHERE created_at < NOW() - INTERVAL '7 days'`);
      await prune('webhook_deliveries', `DELETE FROM webhook_deliveries WHERE delivered_at < NOW() - INTERVAL '14 days'`);
      await prune('xp_events', `DELETE FROM xp_events WHERE created_at < NOW() - INTERVAL '90 days'`);
      await prune('email_tokens', `DELETE FROM email_verification_tokens WHERE expires_at < NOW()`);
      return results.join('\n');
    }
  });

  defineJob({ id: 'db-keepalive', name: 'Database Keep-Alive', description: 'Runs a lightweight PostgreSQL health query every minute and reports connection failures', schedule: '* * * * *', intervalMs: 60_000, enabled: true,
    fn: async () => {
      const started = Date.now();
      const result = await pgPool.query<{ connected: number }>('SELECT 1 AS connected');
      if (Number(result.rows[0]?.connected) !== 1) {
        throw new Error('Database health query returned an unexpected result');
      }
      return `Database connection healthy (${Date.now() - started}ms)`;
    }
  });

  defineJob({ id: 'session-cleanup', name: 'Session Cleanup', description: 'Removes expired user sessions from the database', schedule: '0 */6 * * *', intervalMs: 21_600_000, enabled: true,
    fn: async () => {
      const r = await pgPool.query(`DELETE FROM session WHERE expire < NOW()`).catch(() => ({ rowCount: 0 }));
      return `Removed ${r.rowCount ?? 0} expired sessions`;
    }
  });

  defineJob({ id: 'network-snapshot', name: 'Network Snapshot', description: 'Captures live chain metrics from each configured network RPC node', schedule: '*/15 * * * *', intervalMs: 900_000, enabled: true,
    fn: async () => {
      const allNodes = testNodeManager.status() as any;
      const prioritized = ['rpc', 'fullnode', 'boostnode', 'lite', 'validator'] as const;
      const snapshots: string[] = [];

      for (const network of ["mainnet", "testnet"] as const) {
        const networkStatus = allNodes[network] ?? {};
        let rpcUrl: string | null = null;
        for (const type of prioritized) {
          if (networkStatus[type]?.running) {
            rpcUrl = `http://127.0.0.1:${networkStatus[type].port}`;
            break;
          }
        }
        if (!rpcUrl && network === "mainnet") {
          rpcUrl = process.env.GYDS_RPC_URL || "http://localhost:8545";
        }
        if (!rpcUrl) {
          snapshots.push(`${network}: no RPC node running`);
          continue;
        }

        const rpc = async (method: string, params: any[]) => {
          const response = await fetch(rpcUrl!, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
            signal: AbortSignal.timeout(4000),
          });
          const result = await readJsonBody<any>(response);
          if (!response.ok || result?.error) throw new Error(result?.error?.message ?? `RPC returned HTTP ${response.status}`);
          return result?.result;
        };

        try {
          const latestHex = await rpc("eth_blockNumber", []);
          const blockHeight = Number.parseInt(String(latestHex ?? ""), 16);
          if (!Number.isSafeInteger(blockHeight) || blockHeight <= 0) {
            snapshots.push(`${network}: RPC returned no block height`);
            continue;
          }

          const counts = await Promise.all(
            Array.from({ length: Math.min(5, blockHeight) }, (_, i) => {
              const height = blockHeight - i;
              return rpc("eth_getBlockByNumber", [`0x${height.toString(16)}`, false])
                .then((block: any) => Array.isArray(block?.transactions) ? block.transactions.length : 0)
                .catch(() => 0);
            }),
          );
          const tps = Math.max(0, counts.reduce((sum, count) => sum + count, 0) / counts.length / 5);

          let activeValidators = 0;
          let totalStake = 0;
          const validatorNode = networkStatus.validator;
          if (validatorNode?.running && validatorNode.port) {
            try {
              const response = await fetch(`http://127.0.0.1:${validatorNode.port}/validators`, {
                signal: AbortSignal.timeout(3000),
              });
              const validatorRows = response.ok ? await readJsonBody<any>(response) : [];
              if (Array.isArray(validatorRows)) {
                const activeRows = validatorRows.filter((row: any) => row.active !== false);
                activeValidators = activeRows.length;
                totalStake = activeRows.reduce((sum: number, row: any) => sum + Number(row.staked ?? row.stake ?? 0), 0);
              }
            } catch {}
          }

          await pgPool.query(
            `INSERT INTO network_snapshots
              (network, block_height, tps, active_validators, total_stake, timestamp, captured_at)
             VALUES ($1, $2, $3, $4, $5, NOW(), NOW())`,
            [network, blockHeight, tps, activeValidators, totalStake],
          );
          snapshots.push(`${network}: block=${blockHeight}, tps=${tps.toFixed(2)}, validators=${activeValidators}`);
        } catch (error: any) {
          snapshots.push(`${network}: RPC error — ${error.message}`);
        }
      }

      return snapshots.join("; ");
    }
  });

  defineJob({ id: 'webhook-retry', name: 'Webhook Retry', description: 'Retries failed webhook deliveries (up to 3 attempts per event)', schedule: '*/5 * * * *', intervalMs: 300_000, enabled: true,
    fn: async () => {
      const { rows } = await pgPool.query(
        `SELECT wd.*, w.url, w.secret FROM webhook_deliveries wd JOIN webhooks w ON w.id=wd.webhook_id WHERE wd.status='failed' AND wd.attempts < 3 LIMIT 20`
      ).catch(() => ({ rows: [] }));
      let retried = 0;
      for (const row of rows) {
        try {
          const payload = typeof row.payload === 'string' ? row.payload : JSON.stringify(row.payload);
          const r = await fetch(row.url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': row.secret || '' }, body: payload, signal: AbortSignal.timeout(8000) });
          const status = r.ok ? 'delivered' : 'failed';
          await pgPool.query(`UPDATE webhook_deliveries SET status=$1, attempts=attempts+1, delivered_at=NOW() WHERE id=$2`, [status, row.id]);
          retried++;
        } catch { await pgPool.query(`UPDATE webhook_deliveries SET attempts=attempts+1 WHERE id=$1`, [row.id]); }
      }
      return `Retried ${retried} of ${rows.length} failed deliveries`;
    }
  });

  defineJob({ id: 'price-feed', name: 'Price Feed Update', description: 'Refreshes cached token prices from DB/chain and checks user price alert thresholds', schedule: '*/5 * * * *', intervalMs: 300_000, enabled: true,
    fn: async () => {
      // 1. Fetch live prices from token_prices table (populated by exchange-rates cron)
      const priceRows = await pgPool.query(
        `SELECT symbol, price FROM token_prices`
      ).catch(() => ({ rows: [] as any[] }));
      const pm: Record<string, number> = {};
      for (const r of priceRows.rows) pm[(r.symbol as string).toUpperCase()] = Number(r.price);

      // 2. Ping the live RPC to confirm chain is up.
      const rpcUrl = process.env.GYDS_RPC_URL || "http://localhost:8545";
      let rpcOnline = false;
      try {
        const r = await fetch(rpcUrl, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
          signal: AbortSignal.timeout(3000),
        });
        const j = await readJsonBody<any>(r);
        if (j?.result) {
          rpcOnline = true;
        }
      } catch {}

      // 3. Check price alerts against real DB prices — skip alerts if no price data
      const { rows } = await pgPool.query(
        `SELECT * FROM price_alerts WHERE enabled=true AND triggered=false`
      ).catch(() => ({ rows: [] as any[] }));
      let triggered = 0;
      for (const alert of rows) {
        const asset = (alert.asset as string).toUpperCase();
        const price = pm[asset] ?? pm['GYDS'] ?? pm['GYD'] ?? null;
        if (price === null) continue; // no live price — skip rather than fabricate
        const threshold = parseFloat(alert.threshold);
        const hit = (alert.condition === 'above' && price >= threshold)
                 || (alert.condition === 'below' && price <= threshold);
        if (hit) {
          await pgPool.query(`UPDATE price_alerts SET triggered=true, triggered_at=NOW() WHERE id=$1`, [alert.id]).catch(() => {});
          triggered++;
        }
      }
      return `Checked ${rows.length} alerts, triggered ${triggered}. RPC: ${rpcOnline ? 'online' : 'offline'}. Prices: ${Object.keys(pm).join(', ') || 'none in DB'}`;
    }
  });

  const oracleRefreshJob = defineJob({
    id: 'oracle-feed-refresh',
    name: 'Live Oracle Feed Refresh',
    description: 'Refreshes supported crypto oracle prices from verified live providers',
    schedule: '* * * * *',
    intervalMs: 60_000,
    enabled: true,
    fn: async () => {
      const result = await refreshOracleFeeds();
      const updated = result.updated.length ? result.updated.join(", ") : "none";
      const failures = Object.entries(result.failed).map(([feed, message]) => `${feed}: ${message}`).join("; ");
      return `Updated: ${updated}. ${result.skipped ? "Refresh skipped because a recent update is already running." : failures ? `Unavailable: ${failures}` : "All configured sources are current."}`;
    },
  });
  void oracleRefreshJob.fn().catch((error) => {
    console.warn("[oracle] Initial live price refresh failed:", error?.message ?? error);
  });

  defineJob({ id: 'health-check', name: 'Health Check Ping', description: 'Pings configured RPC endpoints and logs availability', schedule: '*/15 * * * *', intervalMs: 900_000, enabled: true,
    fn: async () => {
      const endpoints = [
        process.env.GYDS_RPC_URL || 'http://localhost:8545',
        'http://localhost:5001/api/health/rpc',
      ];
      const results: string[] = [];
      for (const url of endpoints) {
        try {
          const start = Date.now();
          const isJsonRpc = !url.includes('/api/');
          const body = isJsonRpc
            ? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] })
            : undefined;
          const r = await fetch(url, {
            method: isJsonRpc ? 'POST' : 'GET',
            headers: isJsonRpc ? { 'Content-Type': 'application/json' } : {},
            body,
            signal: AbortSignal.timeout(5000),
          });
          const ms = Date.now() - start;
          if (isJsonRpc) {
            const j = await r.json().catch(() => ({})) as any;
            const block = j?.result ? parseInt(j.result, 16) : null;
            results.push(`${url}: block=${block ?? 'err'} (${ms}ms)`);
          } else {
            results.push(`${url}: ${r.status} (${ms}ms)`);
          }
        } catch (e: any) { results.push(`${url}: FAIL ${e.message}`); }
      }
      return results.join(' | ');
    }
  });

  defineJob({ id: 'email-token-cleanup', name: 'Email Token Cleanup', description: 'Removes expired email verification tokens', schedule: '0 * * * *', intervalMs: 3_600_000, enabled: true,
    fn: async () => {
      const r = await pgPool.query(`DELETE FROM email_verification_tokens WHERE expires_at < NOW()`).catch(() => ({ rowCount: 0 }));
      return `Removed ${r.rowCount ?? 0} expired tokens`;
    }
  });

  defineJob({ id: 'node-autopinger', name: 'Node Auto-Pinger', description: 'Pings all approved remote nodes every 2 minutes, sends push alert + in-app notification when a node goes offline or recovers', schedule: '*/2 * * * *', intervalMs: 120_000, enabled: true,
    fn: async () => {
      const { rows: nodes } = await pgPool.query(
        `SELECT id, node_type, ip_address, hostname, rpc_port, rpc_url, is_online FROM node_installations WHERE is_approved=true AND (ip_address IS NOT NULL OR hostname IS NOT NULL OR rpc_url IS NOT NULL)`
      ).catch(() => ({ rows: [] as any[] }));
      if (!nodes.length) return 'No approved remote nodes to ping';

      const results: string[] = [];
      const alertLines: string[] = [];

      await Promise.all(nodes.map(async (node: any) => {
        const host = node.ip_address || node.hostname;
        const port = Number(node.rpc_port || 8545);
        const rpcUrl = resolveNodeRpcUrl(node);
        const wasOnline = Boolean(node.is_online);
        if (!rpcUrl) {
          results.push(`${node.node_type} @ ${host ?? 'unknown'}: ✗ no valid RPC URL`);
          return;
        }
        const probe = await probeNodeRpcWithLocalFallback(
          rpcUrl,
          host,
          host && Number.isInteger(port) && port > 0 && port <= 65535 ? port : null,
        );
        const nowOnline = probe.online;
        const blockHeight = probe.blockHeight;
        if (probe.online) {
          const upd: Record<string, any> = { isOnline: true, lastHeartbeat: new Date() };
          if (blockHeight !== undefined) upd.lastBlockHeight = blockHeight;
          await storage.updateNode(String(node.id), upd).catch(() => {});
        } else {
          await storage.updateNode(String(node.id), { isOnline: false }).catch(() => {});
        }

        const label = `${node.node_type} @ ${host ?? probe.rpcUrl}`;
        results.push(`${label}: ${nowOnline ? `✓ block #${blockHeight ?? '?'}` : `✗ unreachable${probe.error ? ` (${probe.error})` : ''}`}`);

        // Alert on status change
        if (wasOnline && !nowOnline) {
          alertLines.push(label);
          const msg = `🔴 Node offline: ${label}`;
          // in-app notifications for all admins/founders
          const { rows: admins } = await pgPool.query(
            `SELECT id FROM users WHERE role IN ('admin','founder')`
          ).catch(() => ({ rows: [] as any[] }));
          await Promise.all(admins.map((u: any) =>
            pgPool.query(
              `INSERT INTO user_notifications (user_id, type, title, message, created_at) VALUES ($1,'node_alert','Node Offline',$2,NOW())`,
              [u.id, `${label} has gone offline.`]
            ).catch(() => {})
          ));
          await broadcastPush({ title: '🔴 Node Offline', body: `${label} is not responding`, url: '/admin' });
        } else if (!wasOnline && nowOnline) {
          const msg = `🟢 Node recovered: ${label}`;
          const { rows: admins } = await pgPool.query(
            `SELECT id FROM users WHERE role IN ('admin','founder')`
          ).catch(() => ({ rows: [] as any[] }));
          await Promise.all(admins.map((u: any) =>
            pgPool.query(
              `INSERT INTO user_notifications (user_id, type, title, message, created_at) VALUES ($1,'node_alert','Node Recovered',$2,NOW())`,
              [u.id, `${label} is back online at block #${blockHeight ?? '?'}.`]
            ).catch(() => {})
          ));
          await broadcastPush({ title: '🟢 Node Recovered', body: `${label} is back online`, url: '/admin' });
        }
      }));

      return results.join('\n') + (alertLines.length ? `\n⚠ Alerts sent for: ${alertLines.join(', ')}` : '');
    }
  });

  const serializeCron = (j: CronJobState) => ({
    id: j.id, name: j.name, description: j.description, schedule: j.schedule,
    enabled: j.enabled, lastRun: j.lastRun, nextRun: j.nextRun,
    lastStatus: j.lastStatus, lastDuration: j.lastDuration, lastOutput: j.lastOutput,
    runCount: j.runCount, errorCount: j.errorCount,
  });

  app.get("/api/admin/cron-jobs", requireAdmin, (_req, res) => {
    res.json(Array.from(cronJobs.values()).map(serializeCron));
  });

  app.patch("/api/admin/cron-jobs/:id", requireAdmin, (req, res) => {
    const job = cronJobs.get(String(req.params.id));
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (typeof req.body.enabled === 'boolean') job.enabled = req.body.enabled;
    if (typeof req.body.schedule === 'string') {
      job.schedule = req.body.schedule;
      job.intervalMs = scheduleToMs(req.body.schedule);
    }
    startCronTimer(job);
    res.json(serializeCron(job));
  });

  app.post("/api/admin/cron-jobs/:id/run", requireAdmin, async (req, res) => {
    const job = cronJobs.get(String(req.params.id));
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (job.lastStatus === 'running') return res.status(409).json({ error: 'Job already running' });
    res.json({ ok: true, message: 'Job triggered' });
    job.lastStatus = 'running';
    const start = Date.now();
    try {
      const out = await job.fn();
      job.lastStatus = 'success'; job.lastOutput = out; job.runCount++;
    } catch (e: any) {
      job.lastStatus = 'error'; job.errorCount++; job.lastOutput = String(e?.message || e);
    }
    job.lastRun = new Date(); job.lastDuration = Date.now() - start;
  });

  // ── User Feature Grants ────────────────────────────────────────────────────
  // List all known features (static — same as frontend)
  app.get("/api/admin/feature-definitions", requireAdmin, async (_req, res) => {
    const definitions = [
      { key: 'defi.swap',        label: 'DeFi: Swap',             group: 'DeFi' },
      { key: 'defi.crosschain',  label: 'DeFi: Cross-Chain Bridge', group: 'DeFi' },
      { key: 'defi.stake',       label: 'DeFi: Staking',          group: 'DeFi' },
      { key: 'defi.pools',       label: 'DeFi: Liquidity Pools',  group: 'DeFi' },
      { key: 'defi.farm',        label: 'DeFi: LP Farming',       group: 'DeFi' },
      { key: 'defi.launchpad',   label: 'DeFi: Launchpad',        group: 'DeFi' },
      { key: 'defi.portfolio',   label: 'DeFi: Portfolio',        group: 'DeFi' },
      { key: 'defi.vaults',      label: 'DeFi: Yield Vaults',     group: 'DeFi' },
      { key: 'defi.orderbook',   label: 'DeFi: Orderbook',        group: 'DeFi' },
      { key: 'defi.perps',       label: 'DeFi: Perpetuals',       group: 'DeFi' },
      { key: 'defi.predict',     label: 'DeFi: Prediction',       group: 'DeFi' },
      { key: 'defi.stable',      label: 'DeFi: Stablecoin',         group: 'DeFi' },
      { key: 'defi.ilcalc',      label: 'DeFi: IL Calculator',    group: 'DeFi' },
      { key: 'wallet.faucet',    label: 'Wallet: Faucet',         group: 'Wallet' },
      { key: 'wallet.create',    label: 'Wallet: Create',         group: 'Wallet' },
      { key: 'wallet.ledger',    label: 'Wallet: Ledger',         group: 'Wallet' },
      { key: 'mining.dashboard', label: 'Mining Dashboard',       group: 'Mining' },
      { key: 'tokens.create',    label: 'Tokens: Create',       group: 'Tokens' },
      { key: 'tokens.list',      label: 'Tokens: Public List',   group: 'Tokens' },
      { key: 'explorer.search',  label: 'Explorer: Search',       group: 'Explorer' },
      { key: 'governance.vote',  label: 'Governance: Vote',       group: 'Governance' },
      { key: 'governance.propose', label: 'Governance: Propose', group: 'Governance' },
      { key: 'governance.treasury', label: 'Governance: Treasury', group: 'Governance' },
      { key: 'nft.mint',         label: 'NFT: Mint',              group: 'NFT' },
      { key: 'nft.market',       label: 'NFT: Marketplace',       group: 'NFT' },
      { key: 'identity.did',     label: 'Identity: DID',          group: 'Identity' },
      { key: 'rwa.invest',       label: 'RWA: Invest',           group: 'RWA' },
      { key: 'community.post',   label: 'Community: Post',        group: 'Community' },
      { key: 'developer.api',    label: 'Developer: API',         group: 'Developer' },
      { key: 'developer.sdk',    label: 'Developer: SDK',         group: 'Developer' },
      { key: 'insurance.buy',    label: 'Insurance: Buy',         group: 'Insurance' },
      { key: 'multisig.create',  label: 'Multi-Sig: Create',      group: 'Multi-Sig' },
      { key: 'analytics.view',   label: 'Analytics: View',        group: 'Analytics' },
      { key: 'leaderboard.view', label: 'Leaderboard: View',      group: 'Leaderboard' },
      { key: 'referrals.view',   label: 'Referrals: View',        group: 'Referrals' },
      { key: 'docs.cli',         label: 'Docs: CLI Reference',    group: 'Docs' },
      { key: 'network.validators', label: 'Network: Validators',  group: 'Network' },
      { key: 'network.nodes',    label: 'Network: Nodes',         group: 'Network' },
      { key: 'mobile.biometric', label: 'Mobile: Biometric',    group: 'Mobile' },
      { key: 'mobile.push',      label: 'Mobile: Push',          group: 'Mobile' },
      { key: 'mobile.qrpay',     label: 'Mobile: QR Pay',        group: 'Mobile' },
    ];
    res.json(definitions);
  });

  // Get a user's feature grants
  app.get("/api/admin/user-features/:userId", requireAdmin, async (req, res) => {
    const rows = await storage.getUserFeaturesWithAll(req.params.userId);
    res.json(rows);
  });

  // Set a feature for a user
  app.post("/api/admin/user-features/:userId", requireAdmin, async (req, res) => {
    const admin = req.user as any;
    const { featureKey, enabled } = req.body;
    await storage.setUserFeature(req.params.userId, featureKey, enabled, admin.id);
    res.json({ ok: true });
  });

  // Grant all features to a user
  app.post("/api/admin/user-features/:userId/grant-all", requireAdmin, async (req, res) => {
    const admin = req.user as any;
    const keys = [
      'defi.swap','defi.crosschain','defi.stake','defi.pools','defi.farm','defi.launchpad',
      'defi.portfolio','defi.vaults','defi.orderbook','defi.perps','defi.predict','defi.stable','defi.ilcalc',
      'wallet.faucet','wallet.create','wallet.ledger',
      'mining.dashboard','tokens.create','tokens.list','explorer.search',
      'governance.vote','governance.propose','governance.treasury',
      'nft.mint','nft.market','identity.did','rwa.invest','community.post',
      'developer.api','developer.sdk','insurance.buy','multisig.create',
      'analytics.view','leaderboard.view','referrals.view','docs.cli',
      'network.validators','network.nodes','mobile.biometric','mobile.push','mobile.qrpay',
    ];
    await storage.grantAllUserFeatures(req.params.userId, admin.id, keys);
    res.json({ ok: true });
  });

  // Revoke all features from a user
  app.post("/api/admin/user-features/:userId/revoke-all", requireAdmin, async (req, res) => {
    await storage.revokeAllUserFeatures(req.params.userId);
    res.json({ ok: true });
  });

  // Get my own features (for non-admin users)
  app.get("/api/me/features", requireAuth, async (req, res) => {
    const user = req.user as any;
    const rows = await storage.getUserFeatures(user.id);
    res.json(rows.map((r: any) => r.feature_key));
  });

  // ── Payment Methods ────────────────────────────────────────────────────────
  async function ensurePaymentTables() {
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS payment_methods (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        description TEXT,
        instructions TEXT,
        icon TEXT,
        is_enabled BOOLEAN DEFAULT true,
        config_json TEXT DEFAULT '{}',
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS buy_requests (
        id SERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        payment_method_id INTEGER,
        payment_method_name TEXT NOT NULL,
        token_symbol TEXT NOT NULL DEFAULT 'GYD',
        token_amount NUMERIC NOT NULL,
        fiat_amount NUMERIC,
        fiat_currency TEXT DEFAULT 'USD',
        status TEXT DEFAULT 'pending',
        reference TEXT UNIQUE NOT NULL,
        notes TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        processed_at TIMESTAMPTZ
      )
    `);
    // Create cashout_requests if it doesn't exist yet
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS cashout_requests (
        id SERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        asset TEXT NOT NULL DEFAULT 'GYDS',
        amount NUMERIC NOT NULL,
        destination TEXT NOT NULL,
        note TEXT,
        reference TEXT UNIQUE NOT NULL,
        payment_method TEXT DEFAULT '',
        status TEXT DEFAULT 'pending',
        notes TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        processed_at TIMESTAMPTZ
      )
    `);
    // Ensure payment_method column exists (migration guard)
    await pgPool.query(`
      ALTER TABLE cashout_requests ADD COLUMN IF NOT EXISTS payment_method TEXT DEFAULT ''
    `).catch(() => {});
    // Seed default payment methods if empty
    const { rows: existing } = await pgPool.query(`SELECT id FROM payment_methods LIMIT 1`);
    if (existing.length === 0) {
      const defaults = [
        { name: 'PayPal', type: 'paypal', description: 'Pay with PayPal balance or linked card', instructions: 'Send payment to the PayPal address provided by admin. Include your reference number in the note.', icon: 'paypal' },
        { name: 'MMG Guyana', type: 'mmg', description: 'Mobile Money Guyana (MMG) mobile wallet', instructions: 'Transfer via MMG to the number provided. Use your reference as the transfer note.', icon: 'phone' },
        { name: 'Bank Transfer (Guyana)', type: 'bank_gy', description: 'Local bank transfer in Guyana (GYD)', instructions: 'Transfer to the bank account details provided. Processing takes 1-2 business days.', icon: 'building' },
        { name: 'VISA / Mastercard', type: 'card', description: 'Pay with debit or credit card', instructions: 'Card payment link will be provided after submission. Funds credited within minutes.', icon: 'credit-card' },
        { name: 'Crypto (USDT/USDC)', type: 'crypto', description: 'Pay with USDT or USDC on any network', instructions: 'Send USDT or USDC to the wallet address provided. Include your reference as memo/tag.', icon: 'coins' },
      ];
      for (const m of defaults) {
        await pgPool.query(
          `INSERT INTO payment_methods (name, type, description, instructions, icon) VALUES ($1,$2,$3,$4,$5)`,
          [m.name, m.type, m.description, m.instructions, m.icon]
        );
      }
    }
  }
  ensurePaymentTables().catch(console.error);

  // Ensure node storage columns exist
  pgPool.query(`
    ALTER TABLE node_installations
      ADD COLUMN IF NOT EXISTS storage_size_gb INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS disk_used_gb    NUMERIC(10,2) DEFAULT 0
  `).catch(() => {});

  // Ensure wallet_releases table exists (platform: android/ios/windows/mac)
  pgPool.query(`
    CREATE TABLE IF NOT EXISTS wallet_releases (
      id SERIAL PRIMARY KEY,
      platform TEXT NOT NULL,
      version TEXT NOT NULL,
      filename TEXT NOT NULL,
      original_name TEXT NOT NULL,
      file_size BIGINT NOT NULL DEFAULT 0,
      notes TEXT,
      download_count INTEGER NOT NULL DEFAULT 0,
      uploaded_by TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `).then(() =>
    // Drop any legacy CHECK constraint that used 'macos' instead of 'mac'
    pgPool.query(`
      ALTER TABLE wallet_releases
        DROP CONSTRAINT IF EXISTS wallet_releases_platform_check
    `)
  ).catch(console.error);

  app.get("/api/payment-methods", async (_req, res) => {
    try {
      const { rows } = await pgPool.query(`SELECT * FROM payment_methods WHERE is_enabled=true ORDER BY id`);
      res.json(rows);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/admin/payment-methods", requireAdmin, async (_req, res) => {
    try {
      const { rows } = await pgPool.query(`SELECT * FROM payment_methods ORDER BY id`);
      res.json(rows);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/admin/payment-methods", requireAdmin, async (req, res) => {
    const { name, type, description, instructions, icon } = req.body;
    if (!name || !type) return res.status(400).json({ error: 'name and type required' });
    try {
      const { rows } = await pgPool.query(
        `INSERT INTO payment_methods (name, type, description, instructions, icon) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [name, type || 'custom', description || '', instructions || '', icon || 'credit-card']
      );
      res.json(rows[0]);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.patch("/api/admin/payment-methods/:id", requireAdmin, async (req, res) => {
    const { name, description, instructions, icon, is_enabled, config_json } = req.body;
    try {
      const fields: string[] = [];
      const vals: any[] = [];
      let idx = 1;
      if (name !== undefined) { fields.push(`name=$${idx++}`); vals.push(name); }
      if (description !== undefined) { fields.push(`description=$${idx++}`); vals.push(description); }
      if (instructions !== undefined) { fields.push(`instructions=$${idx++}`); vals.push(instructions); }
      if (icon !== undefined) { fields.push(`icon=$${idx++}`); vals.push(icon); }
      if (is_enabled !== undefined) { fields.push(`is_enabled=$${idx++}`); vals.push(is_enabled); }
      if (config_json !== undefined) { fields.push(`config_json=$${idx++}`); vals.push(JSON.stringify(config_json)); }
      if (fields.length === 0) return res.status(400).json({ error: 'nothing to update' });
      vals.push(req.params.id);
      const { rows } = await pgPool.query(
        `UPDATE payment_methods SET ${fields.join(', ')} WHERE id=$${idx} RETURNING *`,
        vals
      );
      res.json(rows[0] || {});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.delete("/api/admin/payment-methods/:id", requireAdmin, async (req, res) => {
    try {
      await pgPool.query(`DELETE FROM payment_methods WHERE id=$1`, [req.params.id]);
      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // Buy token requests
  app.post("/api/buy-tokens", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { payment_method_id, payment_method_name, token_symbol, token_amount, fiat_amount, fiat_currency, notes } = req.body;
    if (!payment_method_name || !token_symbol || !token_amount) {
      return res.status(400).json({ error: 'payment_method_name, token_symbol, token_amount required' });
    }
    try {
      const reference = `BUY-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
      const { rows } = await pgPool.query(
        `INSERT INTO buy_requests (user_id, payment_method_id, payment_method_name, token_symbol, token_amount, fiat_amount, fiat_currency, reference, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [user.id, payment_method_id || null, payment_method_name, token_symbol, token_amount, fiat_amount || null, fiat_currency || 'USD', reference, notes || '']
      );
      res.json({ ok: true, reference, request: rows[0] });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/buy-tokens", requireAuth, async (req, res) => {
    const user = req.user as any;
    try {
      const { rows } = await pgPool.query(
        `SELECT * FROM buy_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50`,
        [user.id]
      );
      res.json(rows);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/admin/buy-requests", requireAdmin, async (_req, res) => {
    try {
      const { rows } = await pgPool.query(
        `SELECT br.*, u.username FROM buy_requests br LEFT JOIN users u ON u.id::text=br.user_id ORDER BY br.created_at DESC LIMIT 200`
      );
      res.json(rows);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.patch("/api/admin/buy-requests/:id", requireAdmin, async (req, res) => {
    const { status, notes } = req.body;
    try {
      const { rows } = await pgPool.query(
        `UPDATE buy_requests SET status=$1, notes=COALESCE($2, notes), processed_at=NOW() WHERE id=$3 RETURNING *`,
        [status, notes || null, req.params.id]
      );
      const buyReq = rows[0];
      if (buyReq && (status === 'approved' || status === 'rejected' || status === 'completed')) {
        const userRes = await pgPool.query(
          `SELECT id, email, telegram_chat_id FROM users WHERE id::text=$1`,
          [buyReq.user_id]
        ).catch(() => ({ rows: [] }));
        const u = userRes.rows[0];
        if (u) {
          const isApproved = status === 'approved' || status === 'completed';
          const emoji = isApproved ? '✅' : '❌';
          const notifTitle = isApproved ? `${emoji} Buy Request Approved` : `${emoji} Buy Request Rejected`;
          const notifBody = isApproved
            ? `Your request to buy ${Number(buyReq.token_amount).toLocaleString()} ${buyReq.token_symbol} via ${buyReq.payment_method_name} has been approved. Tokens will be credited shortly.`
            : `Your request to buy ${Number(buyReq.token_amount).toLocaleString()} ${buyReq.token_symbol} was rejected.${notes ? ` Reason: ${notes}` : ''}`;
          // In-app notification
          (storage as any).createNotification(u.id.toString(), 'buy', notifTitle, notifBody, '/wallet').catch(() => {});
          // Email
          if (u.email) {
            sendBuyRequestStatusEmail(u.email, {
              status,
              reference: buyReq.reference,
              tokenAmount: Number(buyReq.token_amount).toLocaleString(),
              tokenSymbol: buyReq.token_symbol,
              paymentMethod: buyReq.payment_method_name,
              adminNote: notes,
            }).catch(() => {});
          }
          // Telegram
          if (u.telegram_chat_id) {
            sendTelegramMessage(u.telegram_chat_id, `${notifTitle}\n${notifBody}\nRef: ${buyReq.reference}`).catch(() => {});
          }
        }
      }
      res.json(buyReq || {});
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Living Trust ───────────────────────────────────────────────────────────
  const ensureTrustTables = async () => {
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS trusts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        description TEXT,
        status TEXT NOT NULL DEFAULT 'draft',
        fee_paid BOOLEAN DEFAULT FALSE,
        setup_fee_tx TEXT,
        trustee_address TEXT,
        successor_trustee TEXT,
        vault_balance NUMERIC(20,8) DEFAULT 0,
        expires_at TIMESTAMP,
        activated_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `).catch(() => {});
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS trust_beneficiaries (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        trust_id UUID NOT NULL,
        name TEXT NOT NULL,
        wallet_address TEXT NOT NULL,
        percentage NUMERIC(5,2) NOT NULL,
        relationship TEXT,
        condition_note TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `).catch(() => {});
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS trust_conditions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        trust_id UUID NOT NULL,
        type TEXT NOT NULL,
        description TEXT NOT NULL,
        trigger_date TIMESTAMP,
        triggered BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `).catch(() => {});
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS trust_payments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        trust_id UUID NOT NULL,
        user_id TEXT NOT NULL,
        amount NUMERIC(20,8) NOT NULL,
        payment_type TEXT NOT NULL,
        tx_hash TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `).catch(() => {});
  };
  ensureTrustTables();

  // List trusts for current user
  app.get("/api/trusts", requireAuth, async (req, res) => {
    const user = req.user as any;
    try {
      const { rows } = await pgPool.query(`
        SELECT t.*,
          (SELECT COUNT(*) FROM trust_beneficiaries b WHERE b.trust_id = t.id)::int AS total_beneficiaries
        FROM trusts t
        WHERE t.user_id = $1
        ORDER BY t.created_at DESC
      `, [user.id]);
      res.json({ trusts: rows.map(r => ({
        id: r.id,
        name: r.name,
        type: r.type,
        description: r.description,
        status: r.status,
        feePaid: r.fee_paid,
        setupFeeTx: r.setup_fee_tx,
        trusteeAddress: r.trustee_address,
        successorTrustee: r.successor_trustee,
        vaultBalance: r.vault_balance ?? '0',
        totalBeneficiaries: r.total_beneficiaries ?? 0,
        createdAt: r.created_at,
        activatedAt: r.activated_at,
        expiresAt: r.expires_at,
      })) });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // Create a new trust
  app.post("/api/trusts", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { name, type, description, trusteeAddress, successorTrustee, beneficiaries, conditions, expiresAt } = req.body;
    if (!name || !type) return res.status(400).json({ error: "name and type are required" });
    const VALID_TYPES = ['revocable', 'irrevocable', 'testamentary', 'special_needs', 'spendthrift'];
    if (!VALID_TYPES.includes(type)) return res.status(400).json({ error: "Invalid trust type" });
    try {
      const { rows } = await pgPool.query(`
        INSERT INTO trusts (user_id, name, type, description, status, trustee_address, successor_trustee, expires_at)
        VALUES ($1, $2, $3, $4, 'pending_payment', $5, $6, $7)
        RETURNING *
      `, [user.id, name.trim(), type, description?.trim() ?? null, trusteeAddress?.trim() ?? null, successorTrustee?.trim() ?? null, expiresAt || null]);
      const trust = rows[0];

      // Insert beneficiaries
      if (Array.isArray(beneficiaries) && beneficiaries.length > 0) {
        for (const b of beneficiaries) {
          await pgPool.query(`
            INSERT INTO trust_beneficiaries (trust_id, name, wallet_address, percentage, relationship, condition_note)
            VALUES ($1,$2,$3,$4,$5,$6)
          `, [trust.id, b.name, b.walletAddress, b.percentage, b.relationship ?? null, b.conditionNote ?? null]).catch(() => {});
        }
      }

      // Insert conditions
      if (Array.isArray(conditions) && conditions.length > 0) {
        for (const c of conditions) {
          await pgPool.query(`
            INSERT INTO trust_conditions (trust_id, type, description, trigger_date)
            VALUES ($1,$2,$3,$4)
          `, [trust.id, c.type, c.description, c.triggerDate || null]).catch(() => {});
        }
      }

      res.json({ ok: true, trustId: trust.id });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // Pay setup fee — activates the trust
  app.post("/api/trusts/:id/pay-fee", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { txHash } = req.body;
    try {
      const { rows } = await pgPool.query(`SELECT * FROM trusts WHERE id=$1 AND user_id=$2`, [req.params.id, user.id]);
      if (!rows[0]) return res.status(404).json({ error: "Trust not found" });
      if (rows[0].fee_paid) return res.status(400).json({ error: "Fee already paid" });

      const FEE = 60; // 50 setup + 10 annual
      await pgPool.query(`
        UPDATE trusts SET fee_paid=TRUE, status='active', setup_fee_tx=$1, activated_at=NOW(), updated_at=NOW()
        WHERE id=$2
      `, [txHash ?? null, req.params.id]);
      await pgPool.query(`
        INSERT INTO trust_payments (trust_id, user_id, amount, payment_type, tx_hash)
        VALUES ($1,$2,$3,'setup_fee',$4)
      `, [req.params.id, user.id, FEE, txHash ?? null]).catch(() => {});

      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // Deposit to trust vault
  app.post("/api/trusts/:id/deposit", requireAuth, async (req, res) => {
    const user = req.user as any;
    const { amount } = req.body;
    if (!amount || isNaN(parseFloat(amount))) return res.status(400).json({ error: "Invalid amount" });
    try {
      const { rows } = await pgPool.query(`SELECT * FROM trusts WHERE id=$1 AND user_id=$2`, [req.params.id, user.id]);
      if (!rows[0]) return res.status(404).json({ error: "Trust not found" });
      if (rows[0].status !== 'active') return res.status(400).json({ error: "Trust is not active" });

      await pgPool.query(`
        UPDATE trusts SET vault_balance = vault_balance + $1, updated_at=NOW() WHERE id=$2
      `, [parseFloat(amount), req.params.id]);
      await pgPool.query(`
        INSERT INTO trust_payments (trust_id, user_id, amount, payment_type)
        VALUES ($1,$2,$3,'vault_deposit')
      `, [req.params.id, user.id, parseFloat(amount)]).catch(() => {});

      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // Get trust details + beneficiaries + conditions
  app.get("/api/trusts/:id", requireAuth, async (req, res) => {
    const user = req.user as any;
    try {
      const { rows: [trust] } = await pgPool.query(`SELECT * FROM trusts WHERE id=$1 AND user_id=$2`, [req.params.id, user.id]);
      if (!trust) return res.status(404).json({ error: "Trust not found" });
      const { rows: beneficiaries } = await pgPool.query(`SELECT * FROM trust_beneficiaries WHERE trust_id=$1 ORDER BY created_at`, [req.params.id]);
      const { rows: conditions } = await pgPool.query(`SELECT * FROM trust_conditions WHERE trust_id=$1 ORDER BY created_at`, [req.params.id]);
      const { rows: payments } = await pgPool.query(`SELECT * FROM trust_payments WHERE trust_id=$1 ORDER BY created_at DESC LIMIT 20`, [req.params.id]);
      res.json({ trust, beneficiaries, conditions, payments });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // Close/delete a draft trust
  app.delete("/api/trusts/:id", requireAuth, async (req, res) => {
    const user = req.user as any;
    try {
      const { rows } = await pgPool.query(`SELECT status FROM trusts WHERE id=$1 AND user_id=$2`, [req.params.id, user.id]);
      if (!rows[0]) return res.status(404).json({ error: "Trust not found" });
      if (rows[0].status === 'active') return res.status(400).json({ error: "Cannot delete an active trust — close it first" });
      await pgPool.query(`DELETE FROM trust_beneficiaries WHERE trust_id=$1`, [req.params.id]).catch(() => {});
      await pgPool.query(`DELETE FROM trust_conditions WHERE trust_id=$1`, [req.params.id]).catch(() => {});
      await pgPool.query(`DELETE FROM trusts WHERE id=$1 AND user_id=$2`, [req.params.id, user.id]);
      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Wallet App Releases ────────────────────────────────────────────────────
  const walletUploadDir = path.join(process.cwd(), "uploads", "wallet");
  if (!fs.existsSync(walletUploadDir)) fs.mkdirSync(walletUploadDir, { recursive: true });

  const walletStorage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, walletUploadDir),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname);
      cb(null, `wallet-${Date.now()}${ext}`);
    },
  });
  const walletUpload = multer({
    storage: walletStorage,
    limits: { fileSize: 500 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      const allowed = ['.apk', '.aab', '.ipa', '.exe', '.dmg', '.zip', '.appx'];
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, allowed.includes(ext));
    },
  });

  app.get("/api/wallet-releases", async (_req, res) => {
    try {
      const { rows } = await pgPool.query(
        `SELECT id, platform, version, original_name, file_size, notes, download_count, created_at
         FROM wallet_releases ORDER BY created_at DESC`
      );
      res.json(rows);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/admin/wallet-releases/upload", requireAdmin, uploadLimiter, walletUpload.single("file"), async (req, res) => {
    const user = req.user as any;
    try {
      if (!req.file) return res.status(400).json({ error: "No file uploaded" });
      const { platform, version, notes } = req.body;
      if (!platform || !version) return res.status(400).json({ error: "platform and version required" });
      const { rows } = await pgPool.query(
        `INSERT INTO wallet_releases (platform, version, filename, original_name, file_size, notes, uploaded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [platform, version, req.file.filename, req.file.originalname, req.file.size, notes || '', user.id]
      );
      res.json(rows[0]);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/wallet-releases/download/:id", async (req, res) => {
    try {
      const { rows } = await pgPool.query(`SELECT * FROM wallet_releases WHERE id=$1`, [req.params.id]);
      if (!rows[0]) return res.status(404).json({ error: "Release not found" });
      const filePath = path.join(walletUploadDir, rows[0].filename);
      if (!fs.existsSync(filePath)) return res.status(404).json({ error: "File not found on disk" });
      await pgPool.query(`UPDATE wallet_releases SET download_count=download_count+1 WHERE id=$1`, [req.params.id]);
      res.download(filePath, rows[0].original_name);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.delete("/api/admin/wallet-releases/:id", requireAdmin, async (req, res) => {
    try {
      const { rows } = await pgPool.query(`SELECT filename FROM wallet_releases WHERE id=$1`, [req.params.id]);
      if (!rows[0]) return res.status(404).json({ error: "Release not found" });
      const filePath = path.join(walletUploadDir, rows[0].filename);
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      await pgPool.query(`DELETE FROM wallet_releases WHERE id=$1`, [req.params.id]);
      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ─── Setup Wizard ────────────────────────────────────────────────────────────

  function readEnvFile(): Record<string, string> {
    const envPath = path.resolve(process.env.APP_ENV_FILE?.trim() || '.env');
    if (!fs.existsSync(envPath)) return {};
    const lines = fs.readFileSync(envPath, 'utf8').split('\n');
    const result: Record<string, string> = {};
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      const val = trimmed.slice(eqIdx + 1).trim();
      result[key] = val;
    }
    return result;
  }

  function writeEnvFile(values: Record<string, string>): void {
    const envPath = path.resolve(process.env.APP_ENV_FILE?.trim() || '.env');
    const existing = readEnvFile();
    const merged = { ...existing, ...values };
    const lines = Object.entries(merged).map(([k, v]) => `${k}=${v}`);
    fs.writeFileSync(envPath, lines.join('\n') + '\n', 'utf8');
    fs.chmodSync(envPath, 0o600);
  }

  const SETUP_READABLE_KEYS = [
    'APP_URL', 'DOMAIN', 'SUBDOMAIN', 'PORT', 'NODE_ENV', 'APP_ENV',
    'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_FROM',
    'TELEGRAM_CHAT_ID',
    'SETUP_COMPLETE',
  ];
  const SETUP_SECRET_KEYS = [
    'DATABASE_URL', 'SESSION_SECRET', 'SMTP_PASS', 'TELEGRAM_BOT_TOKEN',
    'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY',
  ];

  app.get('/api/setup/status', requireAdmin, (_req, res) => {
    try {
      const env = readEnvFile();
      const isStaging = process.env.APP_ENV?.trim().toLowerCase() === 'staging';
      const databaseKey = isStaging ? 'STAGING_DATABASE_URL' : 'DATABASE_URL';
      const values: Record<string, string> = {};
      for (const k of SETUP_READABLE_KEYS) {
        values[k] = process.env[k] ?? env[k] ?? '';
      }
      for (const k of SETUP_SECRET_KEYS) {
        const actualKey = k === 'DATABASE_URL' ? databaseKey : k;
        const v = process.env[actualKey] ?? env[actualKey] ?? '';
        values[k] = v ? '••••••••' : '';
      }
      res.json({
        setupComplete: (process.env.SETUP_COMPLETE ?? env['SETUP_COMPLETE']) === 'true',
        values,
        keysSet: {
          DATABASE_URL: !!(process.env[databaseKey] ?? env[databaseKey]),
          SESSION_SECRET: !!(process.env.SESSION_SECRET ?? env['SESSION_SECRET']),
          SMTP_PASS: !!(process.env.SMTP_PASS ?? env['SMTP_PASS']),
          TELEGRAM_BOT_TOKEN: !!(process.env.TELEGRAM_BOT_TOKEN ?? env['TELEGRAM_BOT_TOKEN']),
        }
      });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post('/api/setup/test-db', requireAdmin, async (req, res) => {
    const { url } = req.body as { url?: string };
    if (!url) return res.status(400).json({ ok: false, error: 'No DATABASE_URL provided' });
    const { Pool: TestPool } = await import('pg');
    const testPool = new TestPool({ connectionString: url, connectionTimeoutMillis: 5000 });
    try {
      const { rows } = await testPool.query('SELECT version()');
      const version = rows[0]?.version?.split(' ').slice(0, 2).join(' ') ?? 'PostgreSQL';
      res.json({ ok: true, version });
    } catch (e: any) {
      res.json({ ok: false, error: e.message });
    } finally {
      await testPool.end().catch(() => {});
    }
  });

  app.post('/api/setup/save', requireAdmin, async (req, res) => {
    try {
      const allowed = new Set([
        'APP_URL', 'DOMAIN', 'SUBDOMAIN', 'PORT', 'NODE_ENV',
        'DATABASE_URL', 'SESSION_SECRET',
        'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM',
        'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID',
        'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY',
        'SETUP_COMPLETE',
      ]);
      const toSave: Record<string, string> = {};
      const isStaging = process.env.APP_ENV?.trim().toLowerCase() === 'staging';
      for (const [k, v] of Object.entries(req.body as Record<string, string>)) {
        if (!allowed.has(k)) continue;
        // Skip masked placeholder values — don't overwrite existing secrets.
        // The setup wizard keeps its generic field name while staging persists
        // the value only under the staging-specific key.
        if (typeof v === 'string' && v.trim() && !v.startsWith('••')) {
          const targetKey = k === 'DATABASE_URL' && isStaging ? 'STAGING_DATABASE_URL' : k;
          toSave[targetKey] = v.trim();
        }
      }
      toSave['SETUP_COMPLETE'] = 'true';
      writeEnvFile(toSave);
      // Apply to current process so changes take effect without restart where possible
      for (const [k, v] of Object.entries(toSave)) {
        process.env[k] = v;
      }
      res.json({ ok: true, saved: Object.keys(toSave) });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post('/api/setup/generate-secret', requireAdmin, (_req, res) => {
    res.json({ value: crypto.randomBytes(32).toString('hex') });
  });

  // ── Query Cache — stats & manual clear ────────────────────────────────────
  app.get('/api/admin/cache-stats', requireAdmin, (_req, res) => {
    res.json(getCacheStats());
  });

  // ── Activity Feed: issue one-time WebSocket auth token ────────────────────
  app.get('/api/admin/ws-token', requireAdmin, (req, res) => {
    const user = req.user as any;
    const token = issueWsToken(user.id, true);
    res.json({ token });
  });

  app.post('/api/admin/cache-clear', requireAdmin, (_req, res) => {
    const result = clearCache();
    res.json({ ok: true, cleared: result });
  });

  // ── Revenue Dashboard ─────────────────────────────────────────────────────
  app.get('/api/admin/revenue', requireAdmin, async (_req, res) => {
    try {
      // ── All-time totals ────────────────────────────────────────────────────
      const [trust, stable, insurance, bridge, buys, cashouts] = await Promise.all([
        pgPool.query(`SELECT COALESCE(SUM(amount),0) AS total FROM trust_payments`),
        pgPool.query(`SELECT COALESCE(SUM(creation_fee_paid),0) AS total FROM user_stablecoins WHERE creation_fee_paid > 0`),
        pgPool.query(`SELECT COALESCE(SUM(premium_paid),0) AS total FROM insurance_policies`),
        pgPool.query(`SELECT COALESCE(SUM(fee),0) AS total FROM bridge_transfers WHERE fee > 0`),
        pgPool.query(`SELECT COALESCE(SUM(fiat_amount),0) AS total, COUNT(*) AS cnt FROM buy_requests WHERE status='completed'`),
        pgPool.query(`SELECT COALESCE(SUM(amount),0) AS total, COUNT(*) AS cnt FROM cashout_requests WHERE status='completed'`),
      ]);

      const trustTotal     = Number(trust.rows[0].total);
      const stableTotal    = Number(stable.rows[0].total);
      const insuranceTotal = Number(insurance.rows[0].total);
      const bridgeTotal    = Number(bridge.rows[0].total);
      const buyTotal       = Number(buys.rows[0].total);
      const buyCount       = Number(buys.rows[0].cnt);
      const cashoutTotal   = Number(cashouts.rows[0].total);
      const cashoutCount   = Number(cashouts.rows[0].cnt);
      const grandTotal     = trustTotal + stableTotal + insuranceTotal + bridgeTotal + buyTotal + cashoutTotal;

      // ── 30-day daily breakdown ─────────────────────────────────────────────
      const dailyQ = await pgPool.query(`
        WITH days AS (
          SELECT generate_series(
            NOW()::date - INTERVAL '29 days',
            NOW()::date,
            '1 day'
          )::date AS day
        ),
        trust_daily AS (
          SELECT DATE_TRUNC('day', created_at)::date AS day, SUM(amount) AS amt
          FROM trust_payments WHERE created_at > NOW() - INTERVAL '30 days'
          GROUP BY 1
        ),
        stable_daily AS (
          SELECT DATE_TRUNC('day', created_at)::date AS day, SUM(creation_fee_paid) AS amt
          FROM user_stablecoins WHERE creation_fee_paid > 0 AND created_at > NOW() - INTERVAL '30 days'
          GROUP BY 1
        ),
        ins_daily AS (
          SELECT DATE_TRUNC('day', created_at)::date AS day, SUM(premium_paid) AS amt
          FROM insurance_policies WHERE created_at > NOW() - INTERVAL '30 days'
          GROUP BY 1
        ),
        bridge_daily AS (
          SELECT DATE_TRUNC('day', created_at)::date AS day, SUM(fee) AS amt
          FROM bridge_transfers WHERE fee > 0 AND created_at > NOW() - INTERVAL '30 days'
          GROUP BY 1
        )
        SELECT
          d.day,
          COALESCE(t.amt, 0) AS trust,
          COALESCE(s.amt, 0) AS stablecoin,
          COALESCE(i.amt, 0) AS insurance,
          COALESCE(b.amt, 0) AS bridge
        FROM days d
        LEFT JOIN trust_daily  t ON t.day = d.day
        LEFT JOIN stable_daily s ON s.day = d.day
        LEFT JOIN ins_daily    i ON i.day = d.day
        LEFT JOIN bridge_daily b ON b.day = d.day
        ORDER BY d.day
      `);

      // ── 12-month monthly totals ────────────────────────────────────────────
      const monthlyQ = await pgPool.query(`
        WITH months AS (
          SELECT generate_series(
            DATE_TRUNC('month', NOW()) - INTERVAL '11 months',
            DATE_TRUNC('month', NOW()),
            '1 month'
          ) AS month
        ),
        all_rev AS (
          SELECT created_at, amount FROM trust_payments
          UNION ALL
          SELECT created_at, creation_fee_paid FROM user_stablecoins WHERE creation_fee_paid > 0
          UNION ALL
          SELECT created_at, premium_paid FROM insurance_policies
          UNION ALL
          SELECT created_at, fee FROM bridge_transfers WHERE fee > 0
          UNION ALL
          SELECT created_at, fiat_amount FROM buy_requests WHERE status='completed' AND fiat_amount IS NOT NULL
          UNION ALL
          SELECT created_at, amount FROM cashout_requests WHERE status='completed'
        ),
        monthly_rev AS (
          SELECT DATE_TRUNC('month', created_at) AS month, SUM(amount) AS total
          FROM all_rev
          GROUP BY 1
        )
        SELECT m.month, COALESCE(r.total, 0) AS total
        FROM months m
        LEFT JOIN monthly_rev r ON r.month = m.month
        ORDER BY m.month
      `);

      // ── Recent 25 revenue events ───────────────────────────────────────────
      const recentQ = await pgPool.query(`
        SELECT id::text, 'trust' AS type, amount, payment_type AS label, created_at
        FROM trust_payments
        UNION ALL
        SELECT id::text, 'stablecoin', creation_fee_paid, name || ' (' || symbol || ')' AS label, created_at
        FROM user_stablecoins WHERE creation_fee_paid > 0
        UNION ALL
        SELECT id::text, 'insurance', premium_paid, 'Policy premium' AS label, created_at
        FROM insurance_policies WHERE premium_paid > 0
        UNION ALL
        SELECT id::text, 'bridge', fee, from_chain || ' → ' || to_chain AS label, created_at
        FROM bridge_transfers WHERE fee > 0
        UNION ALL
        SELECT id::text, 'buy', COALESCE(fiat_amount, token_amount), token_symbol || ' buy (' || payment_method_name || ')' AS label, created_at
        FROM buy_requests WHERE status='completed'
        UNION ALL
        SELECT id::text, 'cashout', amount, asset || ' cashout' AS label, created_at
        FROM cashout_requests WHERE status='completed'
        ORDER BY created_at DESC
        LIMIT 25
      `);

      res.json({
        totals: { trustTotal, stableTotal, insuranceTotal, bridgeTotal, buyTotal, buyCount, cashoutTotal, cashoutCount, grandTotal },
        daily: dailyQ.rows,
        monthly: monthlyQ.rows,
        recent: recentQ.rows.map(r => ({
          id: r.id,
          type: r.type,
          amount: Number(r.amount),
          label: r.label,
          createdAt: r.created_at,
        })),
      });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Server Config (admin-editable .env vars + gyds-config.env) ────────────
  const SERVER_CONFIG_READABLE: string[] = [
    'ADMIN_WALLET', 'FOUNDER_WALLET', 'REWARD_ADDRESS',
    'GYDS_TREASURY_FOUNDER_ADDRESS', 'GYDS_TREASURY_MINING_POOL_ADDRESS',
    'GYDS_TREASURY_LIQUIDITY_POOL_ADDRESS', 'GYDS_TREASURY_STAKING_REWARDS_ADDRESS',
    'GYDS_TREASURY_DEVELOPMENT_FUND_ADDRESS', 'GYDS_TREASURY_TEAM_ADDRESS',
    'VITE_HCAPTCHA_SITE_KEY',
    'TELEGRAM_CHAT_ID',
    'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_FROM',
    'WHATSAPP_PHONE_ID',
    'GYDS_BOOTSTRAP_NODES',
    'GYDS_NODE_SCRIPTS_URL',
    'GYDS_RPC_URL', 'GYDS_RPC_BACKUP_URLS', 'GYDS_LOCAL_RPC_URL',
    'GYDS_MAIN_NODE_ENODE', 'GYDS_MAIN_NODE_IP', 'GYDS_NODE_ENODES',
    'GYDS_FULL_NODE_ENODES', 'GYDS_FULL_NODE_IPS', 'GYDS_GENESIS_FILE',
    'GYDS_GENESIS_RPC_URL', 'GYDS_MAIN_NODE_RPC_URL', 'GYDS_NODE_RPC_URLS',
    'GYDS_FULLNODE_RPC_URLS', 'GYDS_LITENODE_RPC_URLS', 'GYDS_RPC_NODE_URLS',
    'GYDS_BOOSTNODE_RPC_URLS', 'GYDS_VALIDATOR_RPC_URLS',
    'GYDS_DEFI_CUSTODY_ADDRESS', 'GYDS_VAULT_CONTRACTS',
    'ENABLE_SERVER_UPDATES', 'DASHBOARD_UPDATE_STATE_DIR', 'DASHBOARD_APP_DIR',
    'GYDS_SWAP_WGYDS_ADDRESS', 'GYDS_SWAP_FACTORY_ADDRESS',
    'GYDS_SWAP_ROUTER_ADDRESS', 'GYDS_SWAP_FARM_ADDRESS',
    'GYDS_USDT_TOKEN_ADDRESS', 'GYDS_GYD_TOKEN_ADDRESS',
    'DISCORD_WEBHOOK_URL',
    'BRIDGE_RELAYER_WEBHOOK_URL',
  ];
  const SERVER_CONFIG_SECRET: string[] = [
    'GITHUB_TOKEN', 'HCAPTCHA_SECRET_KEY',
    'TELEGRAM_BOT_TOKEN',
    'SMTP_PASS',
    'WHATSAPP_TOKEN',
    'TREASURY_PRIVATE_KEY',
    'BRIDGE_RELAYER_WEBHOOK_SECRET',
    'BRIDGE_RELAYER_SECRET',
  ];
  const SERVER_CONFIG_ALL = [...SERVER_CONFIG_READABLE, ...SERVER_CONFIG_SECRET];

  app.get('/api/admin/server-config', requireAdmin, (_req, res) => {
    try {
      const env = readEnvFile();
      const values: Record<string, string> = {};
      for (const k of SERVER_CONFIG_READABLE) {
        values[k] = process.env[k] || env[k] || '';
      }
      for (const k of SERVER_CONFIG_SECRET) {
        const v = process.env[k] || env[k] || '';
        values[k] = v ? '••••••••' : '';
      }
      const keysSet: Record<string, boolean> = {};
      for (const k of SERVER_CONFIG_ALL) {
        keysSet[k] = !!(process.env[k] || env[k]);
      }
      res.json({ values, keysSet });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // Public DEX addresses are read at runtime so deploys do not require a
  // frontend rebuild. An address alone does not enable trading: pools must
  // also exist and hold real liquidity.
  app.get('/api/dex/config', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const env = readEnvFile();
    const value = (key: string) => process.env[key] || env[key] || '';
    res.json({
      chainId: Number(value('GYDS_CHAIN_ID') || 198282),
      addresses: {
        WGYDS: value('GYDS_SWAP_WGYDS_ADDRESS'),
        Factory: value('GYDS_SWAP_FACTORY_ADDRESS'),
        Router: value('GYDS_SWAP_ROUTER_ADDRESS'),
        Farm: value('GYDS_SWAP_FARM_ADDRESS'),
        USDT: value('GYDS_USDT_TOKEN_ADDRESS'),
        GYD: value('GYDS_GYD_TOKEN_ADDRESS'),
      },
    });
  });

  app.post('/api/admin/server-config', requireAdmin, async (req, res) => {
    try {
      const allowed = new Set(SERVER_CONFIG_ALL);
      const toSave: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.body as Record<string, string>)) {
        if (!allowed.has(k)) continue;
        if (typeof v === 'string' && v.trim() && !v.startsWith('••')) {
          toSave[k] = v.trim();
        }
      }
      const contractAddressKeys = [
        'GYDS_SWAP_WGYDS_ADDRESS', 'GYDS_SWAP_FACTORY_ADDRESS',
        'GYDS_SWAP_ROUTER_ADDRESS', 'GYDS_SWAP_FARM_ADDRESS',
        'GYDS_USDT_TOKEN_ADDRESS', 'GYDS_GYD_TOKEN_ADDRESS',
      ];
      const treasuryAddressKeys = [
        'GYDS_TREASURY_FOUNDER_ADDRESS',
        'GYDS_TREASURY_MINING_POOL_ADDRESS',
        'GYDS_TREASURY_LIQUIDITY_POOL_ADDRESS',
        'GYDS_TREASURY_STAKING_REWARDS_ADDRESS',
        'GYDS_TREASURY_DEVELOPMENT_FUND_ADDRESS',
        'GYDS_TREASURY_TEAM_ADDRESS',
      ];
      for (const key of contractAddressKeys) {
        const value = toSave[key];
        if (value && !/^0x[a-fA-F0-9]{40}$/.test(value)) {
          return res.status(400).json({ error: `${key} must be a valid EVM contract address.` });
        }
      }
      const treasuryRecipients = new Map<string, string>();
      for (const key of treasuryAddressKeys) {
        const value = toSave[key];
        if (!value) continue;
        if (!/^0x[a-fA-F0-9]{40}$/.test(value)) {
          return res.status(400).json({ error: `${key} must be a valid EVM wallet address.` });
        }
        const normalized = value.toLowerCase();
        const previous = treasuryRecipients.get(normalized);
        if (previous) {
          return res.status(400).json({ error: `${key} must be different from ${previous}.` });
        }
        treasuryRecipients.set(normalized, key);
      }
      const nodeScriptsSource = toSave['GYDS_NODE_SCRIPTS_URL'];
      if (nodeScriptsSource && !/^[A-Za-z0-9._:/@-]{1,300}$/.test(nodeScriptsSource)) {
        return res.status(400).json({
          error: 'Node scripts source must be a github owner/repo (e.g. hc172808/gyds-explorer), a repo URL, or a raw scripts URL.',
        });
      }

      // Write to .env
      writeEnvFile(toSave);

      // Apply to current process immediately
      for (const [k, v] of Object.entries(toSave)) {
        process.env[k] = v;
      }

      // Write to gyds-config.env (sourced by node install scripts)
      const configPath = path.resolve('gyds-config.env');
      const existing = fs.existsSync(configPath)
        ? fs.readFileSync(configPath, 'utf8').split('\n').filter(l => l && !l.startsWith('#')).reduce((acc, l) => {
            const eq = l.indexOf('=');
            if (eq > 0) acc[l.slice(0, eq).trim()] = l.slice(eq + 1).trim();
            return acc;
          }, {} as Record<string, string>)
        : {};
      const gydsConf: Record<string, string> = { ...existing };
      if (toSave['ADMIN_WALLET'])         gydsConf['GYDS_ADMIN_WALLET'] = toSave['ADMIN_WALLET'];
      if (toSave['FOUNDER_WALLET'])       gydsConf['GYDS_FOUNDER_WALLET'] = toSave['FOUNDER_WALLET'];
      if (toSave['REWARD_ADDRESS'])       { gydsConf['GYDS_REWARD_ADDRESS'] = toSave['REWARD_ADDRESS']; gydsConf['GYDS_MINING_WALLET'] = toSave['REWARD_ADDRESS']; }
      if (toSave['GITHUB_TOKEN'])         gydsConf['GITHUB_TOKEN'] = toSave['GITHUB_TOKEN'];
      if (toSave['TELEGRAM_BOT_TOKEN'])   gydsConf['TELEGRAM_BOT_TOKEN'] = toSave['TELEGRAM_BOT_TOKEN'];
      if (toSave['TELEGRAM_CHAT_ID'])     gydsConf['TELEGRAM_CHAT_ID'] = toSave['TELEGRAM_CHAT_ID'];
      if (toSave['SMTP_HOST'])            gydsConf['SMTP_HOST'] = toSave['SMTP_HOST'];
      if (toSave['SMTP_PORT'])            gydsConf['SMTP_PORT'] = toSave['SMTP_PORT'];
      if (toSave['SMTP_USER'])            gydsConf['SMTP_USER'] = toSave['SMTP_USER'];
      if (toSave['SMTP_PASS'])            gydsConf['SMTP_PASS'] = toSave['SMTP_PASS'];
      if (toSave['SMTP_FROM'])            gydsConf['SMTP_FROM'] = toSave['SMTP_FROM'];
      if (toSave['WHATSAPP_TOKEN'])       gydsConf['WHATSAPP_TOKEN'] = toSave['WHATSAPP_TOKEN'];
      if (toSave['WHATSAPP_PHONE_ID'])    gydsConf['WHATSAPP_PHONE_ID'] = toSave['WHATSAPP_PHONE_ID'];
      if (toSave['GYDS_BOOTSTRAP_NODES']) gydsConf['GYDS_BOOTSTRAP_NODES'] = toSave['GYDS_BOOTSTRAP_NODES'];
      if (toSave['GYDS_NODE_SCRIPTS_URL']) gydsConf['GYDS_NODE_SCRIPTS_URL'] = toSave['GYDS_NODE_SCRIPTS_URL'];
      if (toSave['GYDS_RPC_URL'])         gydsConf['GYDS_RPC_URL'] = toSave['GYDS_RPC_URL'];
      if (toSave['GYDS_RPC_BACKUP_URLS']) gydsConf['GYDS_RPC_BACKUP_URLS'] = toSave['GYDS_RPC_BACKUP_URLS'];
      if (toSave['GYDS_LOCAL_RPC_URL'])   gydsConf['GYDS_LOCAL_RPC_URL'] = toSave['GYDS_LOCAL_RPC_URL'];
      for (const nodeKey of [
        'GYDS_MAIN_NODE_ENODE', 'GYDS_MAIN_NODE_IP', 'GYDS_NODE_ENODES',
        'GYDS_FULL_NODE_ENODES', 'GYDS_FULL_NODE_IPS', 'GYDS_GENESIS_FILE',
        'GYDS_GENESIS_RPC_URL', 'GYDS_MAIN_NODE_RPC_URL', 'GYDS_NODE_RPC_URLS',
        'GYDS_FULLNODE_RPC_URLS', 'GYDS_LITENODE_RPC_URLS', 'GYDS_RPC_NODE_URLS',
        'GYDS_BOOSTNODE_RPC_URLS', 'GYDS_VALIDATOR_RPC_URLS',
      ] as const) {
        if (toSave[nodeKey]) gydsConf[nodeKey] = toSave[nodeKey];
      }
      if (toSave['DISCORD_WEBHOOK_URL'])  gydsConf['DISCORD_WEBHOOK_URL'] = toSave['DISCORD_WEBHOOK_URL'];
      if (toSave['BRIDGE_RELAYER_WEBHOOK_URL']) gydsConf['BRIDGE_RELAYER_WEBHOOK_URL'] = toSave['BRIDGE_RELAYER_WEBHOOK_URL'];
      if (toSave['BRIDGE_RELAYER_WEBHOOK_SECRET']) gydsConf['BRIDGE_RELAYER_WEBHOOK_SECRET'] = toSave['BRIDGE_RELAYER_WEBHOOK_SECRET'];
      const gydsLines = [
        '# GYDSchain shared config — managed via Admin → Server Config',
        ...Object.entries(gydsConf).map(([k, v]) => `${k}=${v}`),
      ];
      fs.writeFileSync(configPath, gydsLines.join('\n') + '\n', 'utf8');
      fs.chmodSync(configPath, 0o600);

      // Restart only this environment's process; staging must never restart production.
      let restarted = false;
      try {
        const { exec } = await import('child_process');
        const pm2AppName = process.env.APP_ENV?.trim().toLowerCase() === 'staging'
          ? 'gydschain-staging'
          : 'gydschain-api';
        await new Promise<void>((resolve, reject) => {
          exec(`pm2 restart ${pm2AppName} --update-env`, { timeout: 15000 }, (err) => {
            if (err) reject(err); else resolve();
          });
        });
        restarted = true;
      } catch {
        // PM2 not available (dev mode / Replit) — changes already applied to process.env
      }

      res.json({ ok: true, saved: Object.keys(toSave), restarted });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Network / RPC config — public, runtime-configurable ───────────────────
  // Lets an admin repoint the app at a real RPC (including their own local
  // nodes) via Server Config without a code deploy. Frontend fetches this on
  // boot and overrides its built-in defaults.
  const DEFAULT_RPC = {
    main: 'https://rpc.netlifegy.com',
    backups: ['https://rpc2.netlifegy.com', 'https://rpc3.netlifegy.com'],
  };
  function effectiveRpcConfig() {
    const main = (process.env.GYDS_RPC_URL || DEFAULT_RPC.main).trim();
    const backups = (process.env.GYDS_RPC_BACKUP_URLS
      ? process.env.GYDS_RPC_BACKUP_URLS.split(',').map(s => s.trim()).filter(Boolean)
      : DEFAULT_RPC.backups);
    const local = process.env.GYDS_LOCAL_RPC_URL
      ? [process.env.GYDS_LOCAL_RPC_URL.trim()]
      : [];
    return { main, backups, local };
  }

  app.get('/api/network-config', (_req, res) => {
    res.json(effectiveRpcConfig());
  });

  app.get('/api/network-config/health', async (_req, res) => {
    try {
      const { main, backups, local } = effectiveRpcConfig();
      const urls = [main, ...backups, ...local];
      const results = await testEndpoints(urls);
      res.json({ results, checkedAt: new Date().toISOString() });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // DeFi Extended Routes
  // ═══════════════════════════════════════════════════════════════════════════

  // ── Native GYD staking ─────────────────────────────────────────────────────
  // The chain's custom GYD transfer RPC is the source of truth for the asset
  // movement. The database position and transaction record are committed only
  // after the chain accepts the transfer.
  app.get('/api/staking/position', requireAuth, async (req, res) => {
    let client: any;
    try {
      client = await pgPool.connect();
    } catch (e: any) {
      console.error('[staking] Failed to connect for position lookup:', e?.message ?? e);
      return res.status(503).json({ error: 'Staking position is temporarily unavailable.' });
    }
    try {
      const user = req.user as any;
      const address = await resolveStakingAddress(client, user.id, req.query.address);
      const { rows } = await client.query(
        `SELECT * FROM staking_positions
         WHERE user_id=$1 AND LOWER(wallet_address)=LOWER($2) AND status='active'
         LIMIT 1`,
        [user.id, address],
      );
      const position = rows[0] ?? null;
      const apr = await getConfiguredStakingApr(client);
      const unstakeFeeBps = await getConfiguredStakingUnstakeFeeBps(client);
      const pendingRewards = position ? positionRewards(position, apr) : 0;
      const stats = await getStakingStats(client);
      res.json({
        walletAddress: address,
         balance: Number((await getUserGydBalance(client, [address])).toFixed(12)),
        unstakeFeeBps,
        position: position ? {
          id: position.id,
          principal: Number(Number(position.principal).toFixed(12)),
          shares: Number(Number(position.shares).toFixed(12)),
          pendingRewards: Number(pendingRewards.toFixed(12)),
          value: Number((Number(position.principal) + pendingRewards).toFixed(12)),
          createdAt: position.created_at,
          updatedAt: position.updated_at,
        } : null,
        ...stats,
      });
    } catch (e: any) {
      res.status(400).json({ error: e.message ?? 'Unable to load staking position' });
    } finally {
      client.release();
    }
  });

  app.post('/api/staking/stake', requireAuth, async (req, res) => {
    let client: any;
    try {
      client = await pgPool.connect();
    } catch (e: any) {
      console.error('[staking] Failed to connect for stake:', e?.message ?? e);
      return res.status(503).json({ error: 'Staking is temporarily unavailable.' });
    }
    try {
      const user = req.user as any;
      const amount = parsePositiveAmount(req.body?.amount);
      if (!amount) return res.status(400).json({ error: 'A positive staking amount is required.' });

      await client.query('BEGIN');
      // Serialize this user's balance-changing operations so two simultaneous
      // stake requests cannot spend the same confirmed GYD balance.
      await client.query(`SELECT id FROM users WHERE id=$1 FOR UPDATE`, [user.id]);
      const address = await resolveStakingAddress(client, user.id, req.body?.walletAddress);
       const available = await getUserGydBalance(client, [address]);
      if (amount > available + 1e-12) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Insufficient GYD balance. Available: ${available.toFixed(12)} GYD.` });
      }

      const stats = await getStakingStats(client);
      const { rows } = await client.query(
        `SELECT * FROM staking_positions
         WHERE user_id=$1 AND LOWER(wallet_address)=LOWER($2) AND status='active'
         LIMIT 1 FOR UPDATE`,
        [user.id, address],
      );
      const existing = rows[0];
      const apr = stats.apr;
      const accrued = existing ? positionRewards(existing, apr) : 0;
      const exchangeRate = Math.max(stats.exchangeRate, 1e-12);
      const shares = amount / exchangeRate;

      let positionId: string;
      if (existing) {
        positionId = existing.id;
        await client.query(
          `UPDATE staking_positions
           SET principal=principal+$1, shares=shares+$2, accrued_rewards=$3,
               last_accrual_at=NOW(), updated_at=NOW()
           WHERE id=$4`,
          [amount, shares, accrued, existing.id],
        );
      } else {
        const inserted = await client.query(
          `INSERT INTO staking_positions
             (user_id, wallet_address, principal, shares, accrued_rewards, last_accrual_at)
           VALUES ($1,$2,$3,$4,0,NOW()) RETURNING id`,
          [user.id, address, amount, shares],
        );
        positionId = inserted.rows[0].id;
      }

      const poolAddress = getStakingPoolAddress();
      const chainTransfer = await broadcastStakingTransfer(address, poolAddress, amount);
      const tx = await client.query(
        `INSERT INTO transactions
           (from_address, to_address, amount, fee, tx_hash, status, user_id,
             token_symbol, block_height, confirmed_at, network)
          VALUES ($1,$2,$3,0,$4,'confirmed',$5,'GYD',$6,NOW(),$7)
         RETURNING id, tx_hash AS "txHash", created_at AS "createdAt"`,
        [address, poolAddress, amount, chainTransfer.txHash, user.id, chainTransfer.blockNumber ?? null, process.env.GYDS_NETWORK ?? 'mainnet'],
      );
      await client.query('COMMIT');
      res.status(201).json({
        ok: true,
        action: 'stake',
        transaction: tx.rows[0],
        positionId,
        walletAddress: address,
        amount: Number(amount.toFixed(12)),
        shares: Number(shares.toFixed(12)),
        exchangeRate,
        apr,
        onChain: true,
        balance: Number(Math.max(0, available - amount).toFixed(12)),
      });
    } catch (e: any) {
      await client.query('ROLLBACK').catch(() => {});
      res.status(400).json({ error: e.message ?? 'Staking failed. No funds were moved.' });
    } finally {
      client.release();
    }
  });

  app.post('/api/staking/unstake', requireAuth, async (req, res) => {
    let client: any;
    try {
      client = await pgPool.connect();
    } catch (e: any) {
      console.error('[staking] Failed to connect for unstake:', e?.message ?? e);
      return res.status(503).json({ error: 'Staking is temporarily unavailable.' });
    }
    try {
      const user = req.user as any;
      const sharesToWithdraw = parsePositiveAmount(req.body?.amount);
      if (!sharesToWithdraw) return res.status(400).json({ error: 'A positive xGYD amount is required.' });

      await client.query('BEGIN');
      await client.query(`SELECT id FROM users WHERE id=$1 FOR UPDATE`, [user.id]);
      const address = await resolveStakingAddress(client, user.id, req.body?.walletAddress);
      const { rows } = await client.query(
        `SELECT * FROM staking_positions
         WHERE user_id=$1 AND LOWER(wallet_address)=LOWER($2) AND status='active'
         LIMIT 1 FOR UPDATE`,
        [user.id, address],
      );
      const position = rows[0];
      if (!position) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'No active staking position for this wallet.' });
      }

      const apr = await getConfiguredStakingApr(client);
      const principal = Number(position.principal);
      const accrued = positionRewards(position, apr);
      const shares = Number(position.shares);
      if (sharesToWithdraw > shares + 1e-12) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Insufficient xGYD balance. Available: ${shares.toFixed(12)} xGYD.` });
      }

      const ratio = sharesToWithdraw / shares;
      const grossAmountReturned = (principal + accrued) * ratio;
      const unstakeFeeBps = await getConfiguredStakingUnstakeFeeBps(client);
      const unstakeFee = grossAmountReturned * unstakeFeeBps / 10_000;
      const amountReturned = grossAmountReturned - unstakeFee;
      const remainingShares = shares - sharesToWithdraw;
      const remainingPrincipal = principal * (1 - ratio);
      const remainingRewards = accrued * (1 - ratio);
      if (amountReturned <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'The unstake amount is too small to cover the unstake fee.' });
      }
      const poolAddress = getStakingPoolAddress();
      const chainTransfer = await broadcastStakingTransfer(poolAddress, address, amountReturned);

      if (remainingShares <= 1e-12) {
        await client.query(
          `UPDATE staking_positions SET principal=0, shares=0, accrued_rewards=0,
             status='closed', last_accrual_at=NOW(), updated_at=NOW() WHERE id=$1`,
          [position.id],
        );
      } else {
        await client.query(
          `UPDATE staking_positions
           SET principal=$1, shares=$2, accrued_rewards=$3,
               last_accrual_at=NOW(), updated_at=NOW()
           WHERE id=$4`,
          [remainingPrincipal, remainingShares, remainingRewards, position.id],
        );
      }

      const tx = await client.query(
        `INSERT INTO transactions
           (from_address, to_address, amount, fee, tx_hash, status, user_id,
             token_symbol, block_height, confirmed_at, network)
          VALUES ($1,$2,$3,0,$4,'confirmed',$5,'GYD',$6,NOW(),$7)
         RETURNING id, tx_hash AS "txHash", created_at AS "createdAt"`,
        [poolAddress, address, amountReturned, chainTransfer.txHash, user.id, chainTransfer.blockNumber ?? null, process.env.GYDS_NETWORK ?? 'mainnet'],
      );
       const balance = await getUserGydBalance(client, [address]);
      await client.query('COMMIT');
      res.status(201).json({
        ok: true,
        action: 'unstake',
        transaction: tx.rows[0],
        positionId: position.id,
        walletAddress: address,
        shares: Number(sharesToWithdraw.toFixed(12)),
        amountReturned: Number(amountReturned.toFixed(12)),
        grossAmountReturned: Number(grossAmountReturned.toFixed(12)),
        unstakeFee: Number(unstakeFee.toFixed(12)),
        unstakeFeeBps,
        rewardsRealized: Number((accrued * ratio).toFixed(12)),
        apr,
        onChain: true,
        balance: Number(balance.toFixed(12)),
      });
    } catch (e: any) {
      await client.query('ROLLBACK').catch(() => {});
      res.status(400).json({ error: e.message ?? 'Unstaking failed. No funds were moved.' });
    } finally {
      client.release();
    }
  });

  // ── Staking Stats ──────────────────────────────────────────────────────────
  app.get('/api/staking/stats', async (_req, res) => {
    let client: any;
    try {
      client = await pgPool.connect();
    } catch (e: any) {
      console.error('[staking] Failed to connect for stats:', e?.message ?? e);
      return res.status(503).json({ error: 'Staking stats are temporarily unavailable.' });
    }
    try {
      res.json(await getStakingStats(client));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
    finally { client.release(); }
  });

  // ── Farming Pools ─────────────────────────────────────────────────────────
  app.get('/api/farms', async (_req, res) => {
    try {
      // Derive farming APR from pool data + bonus multipliers
      const { rows: poolRows } = await pgPool.query(`
        SELECT id, token_a_symbol, token_b_symbol, tvl, volume_24h, apr, fee_tier
        FROM liquidity_pools WHERE is_active = true ORDER BY tvl DESC
      `);
      const MULTIPLIERS: Record<string, { mult: string; tag?: string }> = {
        'GYDS-USDT': { mult: '40x', tag: 'hot' },
        'GYDS-ETH':  { mult: '20x', tag: 'boosted' },
        'GYDS-BNB':  { mult: '10x' },
        'USDT-USDC': { mult: '2x',  tag: 'new' },
        'GYDS-MATIC':{ mult: '5x' },
        'GYDS-SOL':  { mult: '8x',  tag: 'boosted' },
        'GYD-USDT':  { mult: '15x', tag: 'hot' },
      };
      const farms = poolRows.map((p: any) => {
        const key = `${p.token_a_symbol}-${p.token_b_symbol}`;
        const cfg = MULTIPLIERS[key] ?? { mult: '1x' };
        const multN = parseInt(cfg.mult);
        return {
          id: p.id,
          name: `${p.token_a_symbol}-${p.token_b_symbol}`,
          pair: `${p.token_a_symbol} / ${p.token_b_symbol}`,
          apr: parseFloat(((p.apr || 20) * (multN / 2)).toFixed(1)),
          tvl: parseFloat(p.tvl) || 0,
          multiplier: cfg.mult,
          feeTier: p.fee_tier,
          tag: cfg.tag ?? null,
          earned: 0,
          stakedLP: 0,
        };
      });
      // Add default farms if no pools exist yet
      if (farms.length === 0) {
        farms.push(
          { id: 'f1', name: 'GYDS-USDT',  pair: 'GYDS / USDT',  apr: 142.5, tvl: 2_400_000, multiplier: '40x', feeTier: 0.3, tag: 'hot',     earned: 0, stakedLP: 0 },
          { id: 'f2', name: 'GYDS-ETH',   pair: 'GYDS / ETH',   apr: 98.3,  tvl: 1_100_000, multiplier: '20x', feeTier: 0.3, tag: 'boosted', earned: 0, stakedLP: 0 },
          { id: 'f3', name: 'GYDS-BNB',   pair: 'GYDS / BNB',   apr: 74.1,  tvl: 650_000,   multiplier: '10x', feeTier: 0.3, tag: null,      earned: 0, stakedLP: 0 },
          { id: 'f4', name: 'USDT-USDC',  pair: 'USDT / USDC',  apr: 18.7,  tvl: 5_200_000, multiplier: '2x',  feeTier: 0.05, tag: 'new',    earned: 0, stakedLP: 0 },
          { id: 'f5', name: 'GYDS-MATIC', pair: 'GYDS / MATIC', apr: 56.9,  tvl: 380_000,   multiplier: '5x',  feeTier: 0.3, tag: null,      earned: 0, stakedLP: 0 },
        );
      }
      res.json(farms);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Vault Catalog ──────────────────────────────────────────────────────────
  app.get('/api/vaults', async (_req, res) => {
    try {
      // Get real staked amounts per vault from vault_positions
      const { rows } = await pgPool.query(`
        SELECT vault_id,
          SUM(CAST(amount AS NUMERIC)) AS total_deposited,
          COUNT(*) AS depositors
        FROM vault_positions WHERE status = 'active' GROUP BY vault_id
      `).catch(() => ({ rows: [] as any[] }));
      const tvlMap = Object.fromEntries(rows.map((r: any) => [r.vault_id, {
        tvl: parseFloat(r.total_deposited) || 0,
        depositors: parseInt(r.depositors) || 0,
      }]));
      const vaults = [
        { id: 'gyds-stake',     name: 'GYDS Auto-Stake',          icon: '◇',  token: 'GYDS',        strategy: 'Stake GYDS, auto-compound rewards every 24h. No lock-up.',                                                     apy: 18.5, baseTvl: 8_500_000,  risk: 'low',    autoCompound: true,  lockDays: null, capacity: 20_000_000 },
        { id: 'lp-compound',    name: 'GYDS/GYD LP Vault',        icon: '🔄', token: 'GYDS-GYD LP', strategy: 'Deposit GYDS/GYD LP tokens. Vault auto-compounds swap fees + farming rewards.',                               apy: 42.3, baseTvl: 3_200_000,  risk: 'medium', autoCompound: true,  lockDays: 7,    capacity: 10_000_000 },
        { id: 'gyd-stable',     name: 'GYD Stablecoin Yield',     icon: 'S',  token: 'GYD',         strategy: 'Deposit GYD stablecoin, earn yield from protocol revenue sharing.',                                           apy: 8.2,  baseTvl: 1_800_000,  risk: 'low',    autoCompound: true,  lockDays: null, capacity: 5_000_000 },
        { id: 'gyds-boost',     name: 'GYDS Boosted Vault',       icon: '⚡', token: 'GYDS',        strategy: '30-day lock for boosted rewards. 3× multiplier on staking APY.',                                              apy: 55.5, baseTvl: 2_100_000,  risk: 'medium', autoCompound: false, lockDays: 30,   capacity: 5_000_000 },
        { id: 'validator-boost',name: 'Validator Rewards Vault',  icon: '🛡️', token: 'GYDS',        strategy: 'Delegate to top validators via the vault. Vault optimizes delegation automatically.',                        apy: 25.8, baseTvl: 12_000_000, risk: 'low',    autoCompound: true,  lockDays: null, capacity: 50_000_000 },
        { id: 'gyds-perp-lp',  name: 'Perp Liquidity Vault',     icon: '📈', token: 'GYDS',        strategy: 'Provide liquidity to perpetual markets. Earn funding fees when traders pay funding.',                         apy: 34.2, baseTvl: 900_000,    risk: 'high',   autoCompound: true,  lockDays: 14,   capacity: 8_000_000 },
        { id: 'gyd-predict-lp',name: 'Prediction Market LP',      icon: '🎯', token: 'GYD',         strategy: 'Be the house on prediction markets. Earn 3% fees from all settled bets.',                                     apy: 22.1, baseTvl: 450_000,    risk: 'high',   autoCompound: false, lockDays: null, capacity: 3_000_000 },
      ];
      res.json(vaults.map(v => ({
        ...v,
        tvl: (tvlMap[v.id]?.tvl || 0) + v.baseTvl,
        depositors: tvlMap[v.id]?.depositors || 0,
        filled: (tvlMap[v.id]?.tvl || 0) + v.baseTvl,
      })));
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Perpetuals ─────────────────────────────────────────────────────────────
  (async () => {
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS perp_positions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id INTEGER NOT NULL,
        market VARCHAR(50) NOT NULL,
        side VARCHAR(10) NOT NULL,
        size NUMERIC NOT NULL,
        leverage INTEGER NOT NULL,
        entry_price NUMERIC NOT NULL,
        liquidation_price NUMERIC NOT NULL,
        margin NUMERIC NOT NULL,
        pnl NUMERIC DEFAULT 0,
        funding_paid NUMERIC DEFAULT 0,
        status VARCHAR(20) DEFAULT 'open',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        closed_at TIMESTAMPTZ
      );
      CREATE TABLE IF NOT EXISTS perp_orders (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id INTEGER NOT NULL,
        market VARCHAR(50) NOT NULL,
        side VARCHAR(10) NOT NULL,
        order_type VARCHAR(20) NOT NULL,
        size NUMERIC NOT NULL,
        leverage INTEGER NOT NULL,
        price NUMERIC,
        status VARCHAR(20) DEFAULT 'open',
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `).catch(() => {});
  })();

  app.get('/api/perps/markets', async (_req, res) => {
    // Pull live prices from token_prices table (populated by exchange-rates cron)
    const priceRows = await pgPool.query(
      `SELECT symbol, price FROM token_prices`
    ).catch(() => ({ rows: [] as any[] }));
    const pm: Record<string, number> = {};
    for (const r of priceRows.rows) pm[r.symbol.toUpperCase()] = Number(r.price);

    const gyds = pm['GYDS'] ?? null;
    const gyd  = pm['GYD']  ?? null;
    const eth  = pm['ETH']  ?? null;
    const btc  = pm['BTC']  ?? null;

    // Aggregate live open-interest from perp_positions table
    const oiRows = await pgPool.query(
      `SELECT market, SUM(size) AS oi FROM perp_positions WHERE status='open' GROUP BY market`
    ).catch(() => ({ rows: [] as any[] }));
    const oiMap: Record<string, number> = {};
    for (const r of oiRows.rows) oiMap[r.market] = Number(r.oi);

    // funding rates: derive from chain activity (placeholder 0 until oracle is live)
    res.json([
      {
        pair: 'GYDS/USD',
        price: gyds,
        change: null,
        funding: 0,
        oi: oiMap['GYDS/USD'] ?? 0,
        maxLeverage: 50, minSize: 100,
        available: gyds !== null,
      },
      {
        pair: 'GYDS/ETH',
        price: (gyds !== null && eth !== null) ? gyds / eth : null,
        change: null,
        funding: 0,
        oi: oiMap['GYDS/ETH'] ?? 0,
        maxLeverage: 20, minSize: 100,
        available: gyds !== null && eth !== null,
      },
      {
        pair: 'GYDS/BTC',
        price: (gyds !== null && btc !== null) ? gyds / btc : null,
        change: null,
        funding: 0,
        oi: oiMap['GYDS/BTC'] ?? 0,
        maxLeverage: 20, minSize: 100,
        available: gyds !== null && btc !== null,
      },
      {
        pair: 'GYD/USDT',
        price: gyd,
        change: null,
        funding: 0,
        oi: oiMap['GYD/USDT'] ?? 0,
        maxLeverage: 10, minSize: 10,
        available: gyd !== null,
      },
    ]);
  });

  app.get('/api/perps/positions', requireAuth, async (req, res) => {
    const user = req.user as any;
    const { rows } = await pgPool.query(
      `SELECT * FROM perp_positions WHERE user_id=$1 AND status='open' ORDER BY created_at DESC`, [user.id]
    ).catch(() => ({ rows: [] as any[] }));
    res.json(rows);
  });

  app.post('/api/perps/positions', requireAuth, async (req, res) => {
    const user = req.user as any;
    const { market, side, size, leverage, entryPrice } = req.body;
    if (!market || !side || !size || !leverage) return res.status(400).json({ error: 'market, side, size, leverage required' });
    const margin = parseFloat(size) / leverage;
    const liqPrice = side === 'long'
      ? parseFloat(entryPrice) * (1 - 1 / leverage * 0.9)
      : parseFloat(entryPrice) * (1 + 1 / leverage * 0.9);
    const { rows } = await pgPool.query(
      `INSERT INTO perp_positions (user_id,market,side,size,leverage,entry_price,liquidation_price,margin)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [user.id, market, side, size, leverage, entryPrice, liqPrice, margin]
    );
    res.json(rows[0]);
  });

  app.patch('/api/perps/positions/:id', requireAuth, async (req, res) => {
    const user = req.user as any;
    const { pnl, fundingPaid } = req.body;
    const { rows } = await pgPool.query(
      `UPDATE perp_positions SET pnl=$1, funding_paid=$2 WHERE id=$3 AND user_id=$4 RETURNING *`,
      [pnl ?? 0, fundingPaid ?? 0, req.params.id, user.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Position not found' });
    res.json(rows[0]);
  });

  app.delete('/api/perps/positions/:id', requireAuth, async (req, res) => {
    const user = req.user as any;
    const { rows } = await pgPool.query(
      `UPDATE perp_positions SET status='closed', closed_at=NOW() WHERE id=$1 AND user_id=$2 RETURNING *`,
      [req.params.id, user.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Position not found' });
    res.json({ ok: true, position: rows[0] });
  });

  // ── Prediction Markets ────────────────────────────────────────────────────
  (async () => {
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS prediction_markets (
        id VARCHAR(50) PRIMARY KEY,
        question TEXT NOT NULL,
        category VARCHAR(50),
        yes_pool NUMERIC DEFAULT 0,
        no_pool NUMERIC DEFAULT 0,
        volume NUMERIC DEFAULT 0,
        ends_at TIMESTAMPTZ,
        resolved BOOLEAN DEFAULT false,
        outcome BOOLEAN,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS prediction_bets (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id INTEGER NOT NULL,
        market_id VARCHAR(50) NOT NULL,
        side VARCHAR(5) NOT NULL,
        amount NUMERIC NOT NULL,
        payout NUMERIC NOT NULL,
        status VARCHAR(20) DEFAULT 'pending',
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `).catch(() => {});
  })();

  app.get('/api/predict/markets', async (_req, res) => {
    const { rows } = await pgPool.query(
      `SELECT * FROM prediction_markets ORDER BY volume DESC`
    ).catch(() => ({ rows: [] as any[] }));
    res.json(rows);
  });

  app.post('/api/predict/markets', requireAdmin, async (req, res) => {
    const { id, question, category, endsAt } = req.body;
    if (!id || !question) return res.status(400).json({ error: 'id and question required' });
    const { rows } = await pgPool.query(
      `INSERT INTO prediction_markets (id,question,category,ends_at) VALUES ($1,$2,$3,$4) RETURNING *`,
      [id, question, category ?? 'General', endsAt ?? null]
    );
    res.json(rows[0]);
  });

  app.patch('/api/predict/markets/:id/resolve', requireAdmin, async (req, res) => {
    const { outcome } = req.body;
    if (typeof outcome !== 'boolean') return res.status(400).json({ error: 'outcome boolean required' });
    const { rows } = await pgPool.query(
      `UPDATE prediction_markets SET resolved=true, outcome=$1 WHERE id=$2 RETURNING *`,
      [outcome, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Market not found' });
    // Settle winning bets
    await pgPool.query(
      `UPDATE prediction_bets SET status='won' WHERE market_id=$1 AND side=$2 AND status='pending'`,
      [req.params.id, outcome ? 'yes' : 'no']
    ).catch(() => {});
    await pgPool.query(
      `UPDATE prediction_bets SET status='lost' WHERE market_id=$1 AND side=$2 AND status='pending'`,
      [req.params.id, outcome ? 'no' : 'yes']
    ).catch(() => {});
    res.json(rows[0]);
  });

  app.get('/api/predict/bets', requireAuth, async (req, res) => {
    const user = req.user as any;
    const { rows } = await pgPool.query(
      `SELECT pb.*, pm.question, pm.category, pm.resolved, pm.outcome
       FROM prediction_bets pb
       JOIN prediction_markets pm ON pm.id = pb.market_id
       WHERE pb.user_id=$1 ORDER BY pb.created_at DESC`,
      [user.id]
    ).catch(() => ({ rows: [] as any[] }));
    res.json(rows);
  });

  app.post('/api/predict/bets', requireAuth, async (req, res) => {
    const user = req.user as any;
    const { marketId, side, amount } = req.body;
    if (!marketId || !side || !amount) return res.status(400).json({ error: 'marketId, side, amount required' });
    const amt = parseFloat(amount);
    if (amt <= 0) return res.status(400).json({ error: 'amount must be positive' });
    const { rows: mkts } = await pgPool.query(`SELECT * FROM prediction_markets WHERE id=$1`, [marketId]);
    if (!mkts[0]) return res.status(404).json({ error: 'Market not found' });
    if (mkts[0].resolved) return res.status(400).json({ error: 'Market already resolved' });
    const mkt = mkts[0];
    const yesPool = parseFloat(mkt.yes_pool) + (side === 'yes' ? amt : 0);
    const noPool  = parseFloat(mkt.no_pool)  + (side === 'no'  ? amt : 0);
    const pct     = side === 'yes' ? yesPool / (yesPool + noPool) : noPool / (yesPool + noPool);
    const payout  = parseFloat(((amt / pct) * 0.97).toFixed(4));
    // Update market pools
    await pgPool.query(
      `UPDATE prediction_markets SET yes_pool=$1, no_pool=$2, volume=volume+$3 WHERE id=$4`,
      [yesPool, noPool, amt, marketId]
    );
    const { rows } = await pgPool.query(
      `INSERT INTO prediction_bets (user_id,market_id,side,amount,payout) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [user.id, marketId, side, amt, payout]
    );
    res.json({ ...rows[0], payout });
  });

  app.delete('/api/predict/bets/:id', requireAuth, async (req, res) => {
    const user = req.user as any;
    const { rows } = await pgPool.query(
      `SELECT * FROM prediction_bets WHERE id=$1 AND user_id=$2`, [req.params.id, user.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Bet not found' });
    if (rows[0].status !== 'pending') return res.status(400).json({ error: 'Cannot cancel settled bet' });
    await pgPool.query(`DELETE FROM prediction_bets WHERE id=$1`, [req.params.id]);
    res.json({ ok: true });
  });

  // ── API Keys ────────────────────────────────────────────────────────────────
  // Ensure api_keys table exists
  pgPool.query(`
    CREATE TABLE IF NOT EXISTS api_keys (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      key_hash TEXT NOT NULL,
      scopes TEXT[] DEFAULT '{}',
      request_count INTEGER NOT NULL DEFAULT 0,
      request_limit INTEGER NOT NULL DEFAULT 10000,
      last_used_at TIMESTAMPTZ,
      expires_at TIMESTAMPTZ,
      revoked BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `).catch(() => {});

  // GET /api/keys — list caller's keys
  app.get('/api/keys', requireAuth, async (req, res) => {
    const user = req.user as any;
    const { rows } = await pgPool.query(
      `SELECT id, name, key_prefix, scopes, request_count, request_limit, last_used_at, expires_at, revoked, created_at
       FROM api_keys WHERE user_id=$1 ORDER BY created_at DESC`,
      [String(user.id)]
    ).catch(() => ({ rows: [] as any[] }));
    res.json(rows);
  });

  // POST /api/keys — create a new key
  app.post('/api/keys', requireAuth, async (req, res) => {
    const user = req.user as any;
    const { name, scopes } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'name is required' });
    // Check limit
    const { rows: existing } = await pgPool.query(
      `SELECT count(*) FROM api_keys WHERE user_id=$1 AND revoked=false`, [String(user.id)]
    ).catch(() => ({ rows: [{ count: '0' }] }));
    if (parseInt(existing[0]?.count ?? '0') >= 10) {
      return res.status(400).json({ error: 'Maximum 10 active API keys per account' });
    }
    // Generate key: gyds_<32 random hex bytes>
    const rawKey = `gyds_${crypto.randomBytes(32).toString('hex')}`;
    const prefix = rawKey.slice(0, 14); // gyds_XXXXXXXX
    const hash = crypto.createHash('sha256').update(rawKey).digest('hex');
    const validScopes = (Array.isArray(scopes) ? scopes : []).filter((s: string) =>
      ['read:chain','read:tokens','read:stats','write:tx','read:wallet'].includes(s)
    );
    const { rows } = await pgPool.query(
      `INSERT INTO api_keys (user_id, name, key_prefix, key_hash, scopes)
       VALUES ($1, $2, $3, $4, $5) RETURNING id, name, key_prefix, scopes, request_count, request_limit, created_at`,
      [String(user.id), name.trim(), prefix, hash, validScopes]
    );
    res.json({ ...rows[0], key: rawKey });
    // Audit log
    storage.insertAuditLog?.({ userId: String(user.id), userEmail: user.email ?? '', action: 'api_key_created', category: 'developer', targetType: 'api_key', targetId: rows[0]?.id, details: { name: name.trim() }, ipAddress: req.ip ?? null }).catch(() => {});
  });

  // DELETE /api/keys/:id — revoke a key
  app.delete('/api/keys/:id', requireAuth, async (req, res) => {
    const user = req.user as any;
    const { rows } = await pgPool.query(
      `UPDATE api_keys SET revoked=true WHERE id=$1 AND user_id=$2 RETURNING id`,
      [req.params.id, String(user.id)]
    ).catch(() => ({ rows: [] as any[] }));
    if (!rows[0]) return res.status(404).json({ error: 'Key not found or not yours' });
    res.json({ ok: true });
    storage.insertAuditLog?.({ userId: String(user.id), userEmail: user.email ?? '', action: 'api_key_revoked', category: 'developer', targetType: 'api_key', targetId: req.params.id, details: {}, ipAddress: req.ip ?? null }).catch(() => {});
  });

  // Admin: GET all keys
  app.get('/api/admin/keys', requireAdmin, async (_req, res) => {
    const { rows } = await pgPool.query(
      `SELECT ak.*, u.email FROM api_keys ak LEFT JOIN users u ON u.id::text=ak.user_id ORDER BY ak.created_at DESC LIMIT 200`
    ).catch(() => ({ rows: [] as any[] }));
    res.json(rows);
  });

  // ── WireGuard peer config QR code ─────────────────────────────────────────
  app.get("/api/wireguard/config.qr", requireAuth, async (req, res) => {
    try {
      const user = req.user as any;
      // Pull the most recent approved node for this user to build a peer config
      const nodeRes = await pgPool.query(
        `SELECT wireguard_public_key, node_type FROM node_installations
         WHERE user_id=$1 AND is_approved=true ORDER BY created_at DESC LIMIT 1`,
        [String(user.id)]
      ).catch(() => ({ rows: [] as any[] }));
      const node = nodeRes.rows[0];
      const wgConfig = await getWireGuardConfig();
      const serverPubKey = wgConfig.publicKey || 'e9egJMy5zffDCgl3xcLa54Dy9Ib0K1UKzTc794K4Ago=';
      const serverEndpoint = wgConfig.endpoint.includes(':')
        ? wgConfig.endpoint
        : `${wgConfig.endpoint || 'vpn.netlifegy.com'}:${wgConfig.port}`;
      const allowedIPs = '10.0.0.0/24';
      const dns = '10.0.0.1';
      // Generate a placeholder private key hint if no real key is stored
      const clientPrivKey = '<paste-your-client-private-key>';
      const peerPubKey = node?.wireguard_public_key ?? '<your-node-public-key>';
      const config = [
        '[Interface]',
        `PrivateKey = ${clientPrivKey}`,
        `Address = 10.0.0.100/24`,
        `DNS = ${dns}`,
        '',
        '[Peer]',
        `PublicKey = ${serverPubKey}`,
        `Endpoint = ${serverEndpoint}`,
        `AllowedIPs = ${allowedIPs}`,
        'PersistentKeepalive = 25',
        `# Node type: ${node?.node_type ?? 'unknown'}`,
        `# Node public key: ${peerPubKey}`,
      ].join('\n');
      const QRCode = await import('qrcode');
      const png = await QRCode.default.toBuffer(config, { type: 'png', width: 320, margin: 2 });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Content-Disposition', 'inline; filename="wg-config.png"');
      res.send(png);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Admin: remote WireGuard server configuration and sync ─────────────────
  // Only non-secret connection metadata is stored in the database. The SSH
  // private key must be supplied as the WG_SSH_PRIVATE_KEY Replit Secret.
  app.get("/api/admin/wireguard/config", requireAdmin, async (_req, res) => {
    try {
      const config = await getWireGuardConfig();
      res.json({
        config: getWireGuardPublicConfig(config),
        remoteReady: getMissingRemoteSettings(config).length === 0,
        serverPrivateKeyConfigured: config.serverPrivateKeyConfigured,
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/admin/wireguard/config", requireAdmin, async (req, res) => {
    try {
      const body = req.body ?? {};
      const port = Number(body.port);
      const sshPort = Number(body.sshPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return res.status(400).json({ error: "WireGuard port must be between 1 and 65535." });
      }
      if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) {
        return res.status(400).json({ error: "SSH port must be between 1 and 65535." });
      }
      const endpoint = String(body.endpoint ?? "").trim();
      const publicKey = String(body.publicKey ?? "").trim();
      const sshHost = String(body.sshHost ?? "").trim();
      const sshUser = String(body.sshUser ?? "").trim();
      const sshHostFingerprint = String(body.sshHostFingerprint ?? "").trim();
      if (!endpoint || !publicKey || !sshHost || !sshUser || !sshHostFingerprint) {
        return res.status(400).json({
          error: "Endpoint, server public key, SSH host, SSH user, and SSH host fingerprint are required.",
        });
      }
      const value = {
        endpoint,
        public_key: publicKey,
        port,
        allowed_ips: String(body.allowedIPs ?? "10.0.0.0/24").trim() || "10.0.0.0/24",
        subnet: String(body.subnet ?? "10.0.0.0/24").trim() || "10.0.0.0/24",
        interface_name: String(body.interfaceName ?? "wg0").trim() || "wg0",
        ssh_host: sshHost,
        ssh_port: sshPort,
        ssh_user: sshUser,
        ssh_host_fingerprint: sshHostFingerprint,
      };
      const user = req.user as any;
      await storage.upsertConfig("wireguard_server", value, user.id);
      res.json({
        ok: true,
        config: getWireGuardPublicConfig(await getWireGuardConfig()),
        remoteReady: getMissingRemoteSettings(await getWireGuardConfig()).length === 0,
      });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/admin/wireguard/test", requireAdmin, async (_req, res) => {
    try {
      const result = await testRemoteWireGuard();
      res.json({ ok: true, connected: true, output: result.output });
    } catch (e: any) {
      res.status(502).json({ ok: false, connected: false, error: e.message });
    }
  });

  app.post("/api/admin/wireguard/sync", requireAdmin, async (_req, res) => {
    try {
      const { rows } = await pgPool.query(
        `SELECT id, hostname, node_type, ip_address, vpn_ip, wireguard_public_key
         FROM node_installations
         WHERE is_approved=true
           AND wireguard_public_key IS NOT NULL
           AND wireguard_public_key NOT LIKE 'LOCAL:%'
         ORDER BY created_at ASC, id ASC`,
      );
      // Only sync nodes where the operator explicitly set a VPN IP (or used an
      // address inside the WireGuard subnet as the node's RPC host). Never
      // invent or auto-allocate a VPN IP for other nodes.
      const usedIps = new Set<string>();
      const peers: Array<{ publicKey: string; tunnelIp: string; name: string }> = [];
      const skipped: Array<{ name: string; reason: string }> = [];
      for (const row of rows as any[]) {
        const name = String(row.hostname || row.node_type || row.id);
        const explicitVpnIp = normalizeVpnIp(row.vpn_ip) ?? null;
        const rpcHostIp = normalizeVpnIp(row.ip_address) ?? null;
        const tunnelIp = explicitVpnIp || (isWireGuardTunnelIp(rpcHostIp) ? rpcHostIp : null);
        if (!tunnelIp) {
          skipped.push({ name, reason: "no VPN IP set on the node" });
          continue;
        }
        if (!isWireGuardTunnelIp(tunnelIp)) {
          skipped.push({ name, reason: "VPN IP must be an address from 10.0.0.2 to 10.0.0.253" });
          continue;
        }
        if (usedIps.has(tunnelIp)) {
          skipped.push({ name, reason: `VPN IP ${tunnelIp} is already used by another node` });
          continue;
        }
        usedIps.add(tunnelIp);
        peers.push({ publicKey: row.wireguard_public_key, tunnelIp, name });
      }
      if (!peers.length) {
        return res.json({
          ok: true,
          applied: 0,
          peers: [],
          skipped,
          message: "No nodes have a VPN IP set. Add a VPN IP to a node only if you want it included in WireGuard sync.",
        });
      }
      const result = await syncRemoteWireGuardPeers(peers);
      res.json({
        ok: true,
        ...result,
        peers: peers.map(({ name, tunnelIp }) => ({ name, tunnelIp })),
        skipped,
      });
    } catch (e: any) {
      res.status(502).json({ ok: false, error: e.message });
    }
  });

  // A live VPN handshake is only a discovery signal. Registering a detected
  // peer creates a pending node; it never approves or syncs the peer.
  app.post("/api/admin/wireguard/discovered-peers", requireAdmin, async (req, res) => {
    try {
      const publicKey = String(req.body?.publicKey ?? "").trim();
      const nodeType = String(req.body?.nodeType ?? "rpcnode").trim().toLowerCase();
      const rpcPort = Number(req.body?.rpcPort ?? 8545);
      const allowedNodeTypes = new Set([
        "rpcnode", "litenode", "fullnode", "boostnode", "validatornode", "bootnode", "genesisnode",
      ]);
      if (!/^[A-Za-z0-9+/=]{30,100}$/.test(publicKey)) {
        return res.status(400).json({ error: "A valid WireGuard public key is required." });
      }
      if (!allowedNodeTypes.has(nodeType)) {
        return res.status(400).json({ error: "Unsupported node type." });
      }
      if (!Number.isInteger(rpcPort) || rpcPort < 1 || rpcPort > 65535) {
        return res.status(400).json({ error: "RPC port must be between 1 and 65535." });
      }

      const livePeer = (await getRemoteWireGuardPeers()).find(peer => peer.publicKey === publicKey);
      if (!livePeer?.connected) {
        return res.status(409).json({ error: "This peer has no recent VPN handshake. Refresh after it connects." });
      }
      const config = await getWireGuardConfig();
      const tunnelIp = getWireGuardTunnelIp(livePeer.allowedIPs, config.subnet);
      if (!tunnelIp) {
        return res.status(400).json({ error: "The connected peer has no single-host address inside the configured VPN subnet." });
      }
      const existing = await pgPool.query(
        `SELECT id, is_approved FROM node_installations WHERE wireguard_public_key=$1 LIMIT 1`,
        [publicKey],
      );
      if (existing.rows[0]) {
        return res.status(409).json({
          error: existing.rows[0].is_approved ? "This peer is already registered and approved." : "This peer is already registered and awaiting approval.",
          nodeId: existing.rows[0].id,
        });
      }
      const tunnelIpOwner = await pgPool.query(
        `SELECT id FROM node_installations
         WHERE ip_address=$1
           AND wireguard_public_key IS NOT NULL
           AND wireguard_public_key NOT LIKE 'LOCAL:%'
         LIMIT 1`,
        [tunnelIp],
      );
      if (tunnelIpOwner.rows[0]) {
        return res.status(409).json({ error: `Tunnel IP ${tunnelIp} is already assigned to another registered node.` });
      }

      const userId = String((req.user as any)?.id ?? "");
      if (!userId) return res.status(401).json({ error: "Admin user is unavailable." });
      const node = await storage.insertNode({
        nodeType,
        hostname: `${nodeType}-${tunnelIp.split(".").at(-1)}`,
        ipAddress: tunnelIp,
        rpcPort,
        wireguardPublicKey: publicKey,
        userId,
        isApproved: false,
        approvedBy: null,
        approvedAt: null,
        isOnline: false,
        isSynced: false,
      });
      return res.status(201).json({ ok: true, node });
    } catch (e: any) {
      return res.status(502).json({ error: e.message || "Unable to register detected WireGuard peer." });
    }
  });

  // ── Admin: read the live WireGuard server peer list ────────────────────────
  // Keep this server-side so the private key and other interface settings never
  // leave the host. The parser returns safe interface metadata and public peer
  // fields only; private and preshared keys are never returned.
  app.get("/api/admin/wireguard/peers", requireAdmin, async (_req, res) => {
    const configPath = WIREGUARD_CONFIG_PATH;
    let activePath = configPath;
    try {
      const config = await getWireGuardConfig();
      const configuredForRemote = Boolean(
        config.sshUser || process.env.WG_SSH_HOST || process.env.WG_SSH_PRIVATE_KEY,
      );
      if (configuredForRemote) {
        activePath = `ssh://${config.sshHost}/${config.interfaceName}`;
        const peers = await getRemoteWireGuardPeers();
        return res.json({
          path: activePath,
          count: peers.length,
          peers,
          source: "remote",
        });
      }

      const localFile = await readLocalWireGuardConfig();

      return res.json({
        path: localFile.path,
        count: localFile.peers.length,
        peers: localFile.peers,
        source: "file",
        interface: {
          name: localFile.interfaceName,
          addresses: localFile.interfaceAddresses,
          listenPort: localFile.listenPort,
          privateKeyConfigured: localFile.serverPrivateKeyConfigured,
        },
      });
    } catch (error: any) {
      const localConfigMissing = error?.code === "ENOENT";
      const isRemote = activePath.startsWith("ssh://");
      const code = localConfigMissing ? 404 : isRemote ? 502 : 500;
      const reason = localConfigMissing
        ? "WireGuard config file was not found"
        : isRemote
          ? "Remote WireGuard peers could not be read"
          : "Local WireGuard config file could not be read";
      res.status(code).json({ error: reason, path: activePath, detail: error?.message });
    }
  });

  // ── Network Snapshots history (for charts) ─────────────────────────────────
  app.get('/api/network-snapshots', async (req, res) => {
    try {
      const hours = Math.max(1, Math.min(parseInt(String(req.query.hours ?? '168'), 10) || 168, 720));
      const requestedNetwork = String(req.query.network ?? 'mainnet').toLowerCase();
      if (requestedNetwork !== 'mainnet' && requestedNetwork !== 'testnet') {
        return res.status(400).json({ error: 'network must be mainnet or testnet' });
      }
      const rows = await (storage as any).getNetworkHistory(hours, requestedNetwork).catch(() => [] as any[]);
      res.json(rows);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ── Public REST API (X-API-Key authenticated, 60 req/min per key) ──────────
  const publicApiLimiter = rateLimit({
    windowMs: 60_000,
    max: 60,
    // Key by API key prefix when present; fall back to IP (skip IPv6 validation warning via skip fn)
    keyGenerator: (req) => {
      const key = req.headers['x-api-key'] as string | undefined;
      if (key) return `apikey:${key.slice(0, 18)}`;
      return (req.headers['x-forwarded-for'] as string ?? req.socket?.remoteAddress ?? 'unknown').split(',')[0].trim();
    },
    skip: () => false,
    validate: { xForwardedForHeader: false, ip: false },
    message: { error: 'Rate limit exceeded — max 60 requests per minute per API key.' },
    standardHeaders: true,
    legacyHeaders: false,
  });

  async function requireApiKey(req: Request, res: Response, next: any) {
    const rawKey = (req.headers['x-api-key'] as string | undefined)?.trim();
    if (!rawKey) return res.status(401).json({ error: 'Missing X-API-Key header. Obtain a key from the Developer portal.' });
    try {
      const { createHash } = await import('crypto');
      const hash = createHash('sha256').update(rawKey).digest('hex');
      const { rows } = await pgPool.query(
        `SELECT id, user_id, scopes, request_count, request_limit, revoked, expires_at
         FROM api_keys WHERE key_hash=$1 LIMIT 1`,
        [hash]
      );
      if (!rows[0] || rows[0].revoked) return res.status(401).json({ error: 'Invalid or revoked API key.' });
      if (rows[0].expires_at && new Date(rows[0].expires_at) < new Date()) return res.status(401).json({ error: 'API key has expired.' });
      if (rows[0].request_count >= rows[0].request_limit) return res.status(429).json({ error: 'Monthly request limit reached for this API key.' });
      (req as any).apiKey = rows[0];
      // Async usage log (non-blocking)
      pgPool.query(`UPDATE api_keys SET request_count=request_count+1, last_used_at=NOW() WHERE id=$1`, [rows[0].id]).catch(() => {});
      next();
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  }

  // GET /api/public/chain — basic chain info
  app.get('/api/public/chain', publicApiLimiter, requireApiKey, async (_req, res) => {
    try {
      const snap = await pgPool.query(
        `SELECT block_height, tps, active_validators, total_stake, captured_at
         FROM network_snapshots
         WHERE network = 'mainnet' AND block_height IS NOT NULL
         ORDER BY captured_at DESC LIMIT 1`
      ).catch(() => ({ rows: [] as any[] }));
      const s = snap.rows[0];
      res.json({
        chain_id: 198282,
        name: 'GYDSchain',
        symbol: 'GYDS',
        block_height: s ? Number(s.block_height) : null,
        tps: s ? Number(s.tps) : null,
        active_validators: s ? Number(s.active_validators) : null,
        total_stake: s ? s.total_stake : null,
        snapshot_at: s?.captured_at ?? null,
      });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // GET /api/public/tokens — token list (first 100)
  app.get('/api/public/tokens', publicApiLimiter, requireApiKey, async (req, res) => {
    try {
      const limit = Math.min(parseInt(req.query.limit as string ?? '50') || 50, 100);
      const offset = parseInt(req.query.offset as string ?? '0') || 0;
      const { rows } = await pgPool.query(
        `SELECT id, name, symbol, description, decimals, total_supply, contract_address, logo_url, is_verified, created_at
         FROM tokens WHERE is_active=true ORDER BY created_at DESC LIMIT $1 OFFSET $2`,
        [limit, offset]
      ).catch(() => ({ rows: [] as any[] }));
      const count = await pgPool.query(`SELECT COUNT(*) FROM tokens WHERE is_active=true`).catch(() => ({ rows: [{ count: '0' }] }));
      res.json({ tokens: rows, total: parseInt(count.rows[0]?.count ?? '0'), limit, offset });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // GET /api/public/stats — aggregate network stats
  app.get('/api/public/stats', publicApiLimiter, requireApiKey, async (_req, res) => {
    try {
      const [validators, tokens, txs, nodes] = await Promise.all([
        pgPool.query(`SELECT COUNT(*) as total, COUNT(*) FILTER (WHERE status='active' OR is_active) as active FROM network_validators`).catch(() => ({ rows: [{ total: 0, active: 0 }] })),
        pgPool.query(`SELECT COUNT(*) as total FROM tokens WHERE is_active=true`).catch(() => ({ rows: [{ total: 0 }] })),
        pgPool.query(`SELECT COUNT(*) as total FROM transactions`).catch(() => ({ rows: [{ total: 0 }] })),
        pgPool.query(`SELECT COUNT(*) as total, COUNT(*) FILTER (WHERE is_online) as online FROM node_installations`).catch(() => ({ rows: [{ total: 0, online: 0 }] })),
      ]);
      const snap = await pgPool.query(
        `SELECT block_height, tps, total_stake FROM network_snapshots
         WHERE network = 'mainnet' AND block_height IS NOT NULL
         ORDER BY captured_at DESC LIMIT 1`
      ).catch(() => ({ rows: [] as any[] }));
      const s = snap.rows[0];
      res.json({
        chain_id: 198282,
        validators: { total: Number(validators.rows[0]?.total ?? 0), active: Number(validators.rows[0]?.active ?? 0) },
        tokens: Number(tokens.rows[0]?.total ?? 0),
        transactions: Number(txs.rows[0]?.total ?? 0),
        nodes: { total: Number(nodes.rows[0]?.total ?? 0), online: Number(nodes.rows[0]?.online ?? 0) },
        block_height: s ? Number(s.block_height) : null,
        tps: s ? Number(s.tps) : null,
        total_stake: s ? s.total_stake : null,
        timestamp: new Date().toISOString(),
      });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });
}
