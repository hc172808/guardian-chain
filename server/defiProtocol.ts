import crypto from "crypto";
import fs from "fs";
import path from "path";
import { ethers } from "ethers";
import { pool as pgPool } from "./db";
import {
  calculateFundingPayment,
  calculateFundingRate,
  calculateLaunchAllocation,
  calculateLiquidationPrice,
  calculatePerpPnl,
  calculatePredictionPayout,
  finitePositive,
  matchOrderBook,
  type BookOrder,
  type PerpSide,
} from "../shared/defiProtocolMath";

const PRICE_MAX_AGE_MS = 10 * 60_000;
const BPS = 10_000;
const PERP_PAIRS: Array<{
  pair: string;
  price: (feeds: Record<string, number>) => number | null;
  maxLeverage: number;
  minSize: number;
}> = [
  { pair: "GYDS/USD", price: (f) => f["GYDS/USD"] ?? null, maxLeverage: 50, minSize: 100 },
  { pair: "GYDS/ETH", price: (f) => f["GYDS/USD"] && f["ETH/USD"] ? f["GYDS/USD"] / f["ETH/USD"] : null, maxLeverage: 20, minSize: 100 },
  { pair: "GYDS/BTC", price: (f) => f["GYDS/USD"] && f["BTC/USD"] ? f["GYDS/USD"] / f["BTC/USD"] : null, maxLeverage: 20, minSize: 100 },
  { pair: "GYD/USDT", price: (f) => f["GYD/USDT"] ?? f["GYD/USD"] ?? null, maxLeverage: 10, minSize: 10 },
];

type Client = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>; release?: () => void };

let schemaReady: Promise<void> | null = null;

function readEnvFile(): Record<string, string> {
  try {
    const file = path.resolve(".env");
    if (!fs.existsSync(file)) return {};
    const out: Record<string, string> = {};
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line || line.startsWith("#") || !line.includes("=")) continue;
      const i = line.indexOf("=");
      out[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^["']|["']$/g, "");
    }
    return out;
  } catch {
    return {};
  }
}

function cfg(key: string): string {
  return (process.env[key] ?? readEnvFile()[key] ?? "").trim();
}

function dexConfig() {
  return {
    chainId: Number(cfg("GYDS_CHAIN_ID") || 198282),
    addresses: {
      WGYDS: cfg("GYDS_SWAP_WGYDS_ADDRESS"),
      Factory: cfg("GYDS_SWAP_FACTORY_ADDRESS"),
      Router: cfg("GYDS_SWAP_ROUTER_ADDRESS"),
      Farm: cfg("GYDS_SWAP_FARM_ADDRESS"),
      USDT: cfg("GYDS_USDT_TOKEN_ADDRESS"),
      GYD: cfg("GYDS_GYD_TOKEN_ADDRESS"),
    },
  };
}

function isAddress(value: unknown): value is string {
  return typeof value === "string" && /^0x[a-fA-F0-9]{40}$/.test(value.trim());
}

function isTxHash(value: unknown): value is string {
  return typeof value === "string" && /^0x[a-fA-F0-9]{64}$/.test(value.trim());
}

function normalizeAddress(value: unknown): string | null {
  return isAddress(value) ? (value as string).toLowerCase() : null;
}

function tokenAddressForAsset(asset: string): string | null | "native" {
  switch (asset.toUpperCase()) {
    case "GYDS": return "native";
    case "GYD": return normalizeAddress(cfg("GYDS_GYD_TOKEN_ADDRESS"));
    case "USDT": return normalizeAddress(cfg("GYDS_USDT_TOKEN_ADDRESS"));
    case "USDC": return normalizeAddress(cfg("GYDS_USDC_TOKEN_ADDRESS"));
    case "WETH":
    case "ETH": return normalizeAddress(cfg("GYDS_WETH_TOKEN_ADDRESS"));
    case "WBTC":
    case "BTC": return normalizeAddress(cfg("GYDS_WBTC_TOKEN_ADDRESS"));
    default: return null;
  }
}

async function tokenDecimals(asset: string): Promise<number> {
  const upper = asset.toUpperCase();
  if (upper === "GYDS" || upper === "GYD") return 18;
  const { rows } = await pgPool.query(
    `SELECT decimals FROM tokens WHERE UPPER(symbol)=$1 AND is_active=true ORDER BY created_at DESC LIMIT 1`,
    [upper],
  ).catch(() => ({ rows: [] as any[] }));
  const decimals = Number(rows[0]?.decimals);
  return Number.isInteger(decimals) && decimals >= 0 && decimals <= 36 ? decimals : 18;
}

async function rpcUrls(): Promise<string[]> {
  const urls = [
    cfg("GYDS_LOCAL_RPC_URL"),
    ...cfg("GYDS_RPC_URLS").split(",").map((s) => s.trim()),
    cfg("GYDS_RPC_URL"),
  ].filter(Boolean);
  const unique = Array.from(new Set(urls));
  return unique.length ? unique : ["http://127.0.0.1:8545"];
}

async function rpcCall(method: string, params: unknown[]): Promise<any> {
  let lastError: unknown = null;
  for (const url of await rpcUrls()) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
      const payload = await response.json() as any;
      if (payload?.error) throw new Error(String(payload.error.message ?? "RPC error"));
      if (payload?.result === undefined) throw new Error("RPC returned no result");
      return payload.result;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("No configured RPC endpoint responded.");
}

async function ethCall(to: string, data: string): Promise<string> {
  const result = await rpcCall("eth_call", [{ to, data }, "latest"]);
  if (typeof result !== "string" || !/^0x[0-9a-fA-F]*$/.test(result)) throw new Error("Invalid eth_call response");
  return result;
}

async function contractView<T>(to: string, iface: ethers.Interface, fn: string, args: unknown[] = []): Promise<T> {
  const data = iface.encodeFunctionData(fn, args);
  const raw = await ethCall(to, data);
  const decoded = iface.decodeFunctionResult(fn, raw);
  return decoded[0] as T;
}

const TOKEN_ABI = new ethers.Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
]);
const FACTORY_ABI = new ethers.Interface([
  "function getPair(address,address) view returns (address)",
]);
const ROUTER_ABI = new ethers.Interface([
  "function getAmountsOut(uint256,address[]) view returns (uint256[])",
]);
const VAULT_ABI = new ethers.Interface([
  "function totalAssets() view returns (uint256)",
  "function capacity() view returns (uint256)",
  "function currentApyBps() view returns (uint256)",
]);

async function ensureSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      const statements = [
        `CREATE TABLE IF NOT EXISTS perp_positions (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id TEXT NOT NULL,
          market VARCHAR(50) NOT NULL,
          side VARCHAR(10) NOT NULL,
          size NUMERIC NOT NULL,
          leverage INTEGER NOT NULL,
          entry_price NUMERIC,
          liquidation_price NUMERIC,
          margin NUMERIC NOT NULL DEFAULT 0,
          pnl NUMERIC,
          funding_paid NUMERIC DEFAULT 0,
          status VARCHAR(20) DEFAULT 'open',
          created_at TIMESTAMPTZ DEFAULT NOW()
        )`,
        `CREATE TABLE IF NOT EXISTS prediction_markets (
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
        )`,
        `CREATE TABLE IF NOT EXISTS prediction_bets (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id TEXT NOT NULL,
          market_id VARCHAR(50) NOT NULL,
          side VARCHAR(5) NOT NULL,
          amount NUMERIC NOT NULL,
          payout NUMERIC NOT NULL DEFAULT 0,
          status VARCHAR(20) DEFAULT 'pending',
          created_at TIMESTAMPTZ DEFAULT NOW()
        )`,
        `CREATE TABLE IF NOT EXISTS orders (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id TEXT NOT NULL,
          pair TEXT NOT NULL DEFAULT 'GYDS/USDT',
          side TEXT NOT NULL,
          order_type TEXT NOT NULL,
          price NUMERIC,
          stop_price NUMERIC,
          amount NUMERIC NOT NULL,
          filled NUMERIC DEFAULT 0 NOT NULL,
          status TEXT DEFAULT 'open' NOT NULL,
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )`,
        `CREATE TABLE IF NOT EXISTS vault_positions (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id TEXT NOT NULL,
          vault_id TEXT NOT NULL,
          vault_name TEXT NOT NULL,
          token TEXT NOT NULL,
          amount NUMERIC NOT NULL,
          apy NUMERIC NOT NULL DEFAULT 0,
          auto_compound BOOLEAN DEFAULT true NOT NULL,
          lock_days INTEGER,
          locked_until TIMESTAMPTZ,
          status TEXT DEFAULT 'active' NOT NULL,
          deposited_at TIMESTAMPTZ DEFAULT NOW(),
          withdrawn_at TIMESTAMPTZ
        )`,
        `CREATE TABLE IF NOT EXISTS liquidity_pools (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          creator_id TEXT NOT NULL,
          token_a_symbol TEXT NOT NULL,
          token_b_symbol TEXT NOT NULL,
          token_a_address TEXT,
          token_b_address TEXT,
          fee_tier NUMERIC DEFAULT '0.3' NOT NULL,
          tvl NUMERIC DEFAULT '0' NOT NULL,
          volume_24h NUMERIC DEFAULT '0' NOT NULL,
          fees_24h NUMERIC DEFAULT '0' NOT NULL,
          apr NUMERIC DEFAULT '0' NOT NULL,
          is_active BOOLEAN DEFAULT true NOT NULL,
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )`,
        `CREATE TABLE IF NOT EXISTS bridge_transfers (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id TEXT NOT NULL,
          from_chain TEXT NOT NULL,
          to_chain TEXT NOT NULL,
          token TEXT NOT NULL DEFAULT 'GYDS',
          amount NUMERIC NOT NULL,
          fee NUMERIC DEFAULT 0,
          status TEXT DEFAULT 'pending',
          tx_hash TEXT,
          created_at TIMESTAMPTZ DEFAULT NOW()
        )`,
        `CREATE TABLE IF NOT EXISTS token_launches (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          creator_id TEXT NOT NULL,
          name TEXT NOT NULL,
          symbol TEXT NOT NULL,
          status TEXT DEFAULT 'pending' NOT NULL,
          target_raise NUMERIC DEFAULT 0 NOT NULL,
          raised_amount NUMERIC DEFAULT 0 NOT NULL,
          participants INTEGER DEFAULT 0 NOT NULL,
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )`,
        `CREATE TABLE IF NOT EXISTS staking_positions (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id TEXT NOT NULL,
          wallet_address TEXT NOT NULL,
          principal NUMERIC NOT NULL DEFAULT 0,
          shares NUMERIC NOT NULL DEFAULT 0,
          accrued_rewards NUMERIC NOT NULL DEFAULT 0,
          last_accrual_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          status TEXT NOT NULL DEFAULT 'active',
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )`,
        `CREATE TABLE IF NOT EXISTS user_stablecoins (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          creator_id TEXT,
          name TEXT,
          symbol TEXT,
          decimals INTEGER DEFAULT 18,
          address TEXT,
          status TEXT DEFAULT 'pending_review',
          is_approved BOOLEAN DEFAULT false,
          created_at TIMESTAMPTZ DEFAULT NOW()
        )`,
        `ALTER TABLE perp_positions ALTER COLUMN user_id TYPE TEXT USING user_id::text`,
        `ALTER TABLE prediction_bets ALTER COLUMN user_id TYPE TEXT USING user_id::text`,
        `ALTER TABLE liquidity_pools ADD COLUMN IF NOT EXISTS pair_address TEXT`,
        `ALTER TABLE liquidity_pools ADD COLUMN IF NOT EXISTS lp_token_address TEXT`,
        `ALTER TABLE vault_positions ADD COLUMN IF NOT EXISTS deposit_tx_hash TEXT`,
        `ALTER TABLE vault_positions ADD COLUMN IF NOT EXISTS withdraw_tx_hash TEXT`,
        `ALTER TABLE vault_positions ADD COLUMN IF NOT EXISTS shares NUMERIC DEFAULT 0`,
        `ALTER TABLE perp_positions ADD COLUMN IF NOT EXISTS notional NUMERIC DEFAULT 0`,
        `ALTER TABLE perp_positions ADD COLUMN IF NOT EXISTS closed_price NUMERIC`,
        `ALTER TABLE perp_positions ADD COLUMN IF NOT EXISTS settled_pnl NUMERIC`,
        `ALTER TABLE perp_positions ADD COLUMN IF NOT EXISTS funding_paid NUMERIC DEFAULT 0`,
        `ALTER TABLE perp_positions ADD COLUMN IF NOT EXISTS last_funding_at TIMESTAMPTZ DEFAULT NOW()`,
        `ALTER TABLE perp_positions ADD COLUMN IF NOT EXISTS margin_asset TEXT DEFAULT 'GYDS'`,
        `ALTER TABLE perp_positions ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ`,
        `ALTER TABLE prediction_markets ADD COLUMN IF NOT EXISTS oracle_feed_id TEXT`,
        `ALTER TABLE prediction_markets ADD COLUMN IF NOT EXISTS oracle_operator TEXT DEFAULT 'gte'`,
        `ALTER TABLE prediction_markets ADD COLUMN IF NOT EXISTS oracle_threshold NUMERIC`,
        `ALTER TABLE prediction_markets ADD COLUMN IF NOT EXISTS oracle_value NUMERIC`,
        `ALTER TABLE prediction_markets ADD COLUMN IF NOT EXISTS resolution_source TEXT`,
        `ALTER TABLE prediction_markets ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ`,
        `ALTER TABLE prediction_bets ADD COLUMN IF NOT EXISTS settled_at TIMESTAMPTZ`,
        `ALTER TABLE prediction_bets ADD COLUMN IF NOT EXISTS tx_hash TEXT`,
        `ALTER TABLE orders ADD COLUMN IF NOT EXISTS reserved_amount NUMERIC DEFAULT 0`,
        `ALTER TABLE orders ADD COLUMN IF NOT EXISTS reserved_asset TEXT`,
        `ALTER TABLE orders ADD COLUMN IF NOT EXISTS avg_fill_price NUMERIC DEFAULT 0`,
        `ALTER TABLE bridge_transfers ADD COLUMN IF NOT EXISTS source_tx_hash TEXT`,
        `ALTER TABLE bridge_transfers ADD COLUMN IF NOT EXISTS source_confirmations INTEGER DEFAULT 0`,
        `ALTER TABLE bridge_transfers ADD COLUMN IF NOT EXISTS required_confirmations INTEGER DEFAULT 12`,
        `ALTER TABLE bridge_transfers ADD COLUMN IF NOT EXISTS relayer_tx_hash TEXT`,
        `ALTER TABLE bridge_transfers ADD COLUMN IF NOT EXISTS destination_tx_hash TEXT`,
        `ALTER TABLE bridge_transfers ADD COLUMN IF NOT EXISTS relayer_nonce TEXT`,
        `ALTER TABLE token_launches ADD COLUMN IF NOT EXISTS sale_supply NUMERIC DEFAULT 0`,
        `ALTER TABLE token_launches ADD COLUMN IF NOT EXISTS token_address TEXT`,
        `ALTER TABLE token_launches ADD COLUMN IF NOT EXISTS finalized_at TIMESTAMPTZ`,
        `CREATE TABLE IF NOT EXISTS defi_ledger_accounts (
          user_id TEXT NOT NULL,
          asset TEXT NOT NULL,
          available NUMERIC NOT NULL DEFAULT 0,
          locked NUMERIC NOT NULL DEFAULT 0,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (user_id, asset)
        )`,
        `CREATE TABLE IF NOT EXISTS defi_ledger_transactions (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id TEXT NOT NULL,
          asset TEXT NOT NULL,
          amount NUMERIC NOT NULL,
          kind TEXT NOT NULL,
          reference TEXT,
          tx_hash TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`,
        `CREATE UNIQUE INDEX IF NOT EXISTS defi_ledger_txhash_kind_idx ON defi_ledger_transactions(tx_hash, kind) WHERE tx_hash IS NOT NULL`,
        `CREATE TABLE IF NOT EXISTS defi_swaps (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id TEXT NOT NULL,
          wallet_address TEXT NOT NULL,
          tx_hash TEXT NOT NULL UNIQUE,
          token_in TEXT NOT NULL,
          token_out TEXT NOT NULL,
          amount_in NUMERIC NOT NULL,
          amount_out NUMERIC NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`,
        `CREATE TABLE IF NOT EXISTS farm_positions (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id TEXT NOT NULL,
          pool_id TEXT NOT NULL,
          wallet_address TEXT NOT NULL,
          staked_amount NUMERIC NOT NULL DEFAULT 0,
          staked_tx_hash TEXT,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE(user_id, pool_id)
        )`,
        `CREATE TABLE IF NOT EXISTS defi_order_fills (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          pair TEXT NOT NULL,
          maker_order_id UUID NOT NULL,
          taker_order_id UUID NOT NULL,
          maker_user_id TEXT NOT NULL,
          taker_user_id TEXT NOT NULL,
          price NUMERIC NOT NULL,
          amount NUMERIC NOT NULL,
          quote_amount NUMERIC NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`,
        `CREATE TABLE IF NOT EXISTS token_launch_contributions (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          launch_id UUID NOT NULL,
          user_id TEXT NOT NULL,
          wallet_address TEXT NOT NULL,
          amount NUMERIC NOT NULL,
          status TEXT NOT NULL DEFAULT 'escrowed',
          token_amount NUMERIC DEFAULT 0,
          distribution_tx_hash TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          refunded_at TIMESTAMPTZ,
          claimed_at TIMESTAMPTZ,
          UNIQUE(launch_id, user_id)
        )`,
        `CREATE TABLE IF NOT EXISTS possible_market_resolution_history (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          market_id VARCHAR(50) NOT NULL,
          resolved_by TEXT,
          outcome BOOLEAN NOT NULL,
          oracle_feed_id TEXT,
          oracle_value NUMERIC,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`,
      ];
      for (const sql of statements) {
        await pgPool.query(sql).catch(() => {});
      }
    })();
  }
  return schemaReady;
}

async function getLinkedWallets(client: Client, userId: string): Promise<string[]> {
  const { rows } = await client.query(
    `SELECT LOWER(address) AS address FROM wallets WHERE user_id=$1
     UNION
     SELECT LOWER(wallet_address) AS address FROM users WHERE id=$1 AND wallet_address IS NOT NULL AND wallet_address <> ''`,
    [userId],
  );
  return rows.map((r: any) => normalizeAddress(r.address)).filter((v): v is string => Boolean(v));
}

async function resolveWallet(client: Client, userId: string, requested: unknown): Promise<string | null> {
  const wallets = await getLinkedWallets(client, userId);
  if (!wallets.length) return null;
  if (requested && typeof requested === "string" && requested.trim()) {
    const normalized = normalizeAddress(requested);
    return normalized && wallets.includes(normalized) ? normalized : null;
  }
  return wallets[0];
}

export interface TransferProof {
  txHash: string;
  asset: string;
  amount: number;
  from?: string;
  to?: string;
  tokenAddress?: string | null;
}

/** Verifies a confirmed chain transaction moved the expected asset. Fails closed without RPC/config. */
export async function verifyAssetTransfer(proof: TransferProof): Promise<{ blockNumber: number; txFrom: string }> {
  if (!isTxHash(proof.txHash)) throw new Error("A valid transaction hash is required.");
  if (!(proof.amount > 0)) throw new Error("A positive transfer amount is required.");
  const tx = await rpcCall("eth_getTransactionByHash", [proof.txHash]);
  if (!tx) throw new Error("Source transaction was not found on chain.");
  const receipt = await rpcCall("eth_getTransactionReceipt", [proof.txHash]);
  if (!receipt || receipt.status !== "0x1") throw new Error("Transaction is not confirmed with success status.");
  const txFrom = String(tx.from ?? "").toLowerCase();
  const txTo = String(tx.to ?? "").toLowerCase();
  if (proof.from && txFrom !== proof.from.toLowerCase()) throw new Error("Transaction sender does not match the linked wallet.");

  const tokenAddress = proof.tokenAddress === undefined ? tokenAddressForAsset(proof.asset) : proof.tokenAddress;
  if (tokenAddress === "native" || tokenAddress === null && proof.asset.toUpperCase() === "GYDS") {
    if (!tx.value || BigInt(tx.value) <= 0n) throw new Error("Transaction carries no native GYDS value.");
    const decimals = await tokenDecimals(proof.asset);
    const minUnits = ethers.parseUnits(String(proof.amount), decimals);
    if (BigInt(tx.value) < minUnits) throw new Error("Transaction value is less than the required amount.");
    if (proof.from && txFrom !== proof.from.toLowerCase()) throw new Error("Transaction sender does not match.");
    if (proof.to && txTo !== proof.to.toLowerCase()) throw new Error("Transaction recipient does not match the destination.");
    return { blockNumber: Number(receipt.blockNumber), txFrom };
  }
  if (!tokenAddress) throw new Error(`No contract address is configured for ${proof.asset}.`);
  const decimals = await tokenDecimals(proof.asset);
  const minUnits = ethers.parseUnits(String(proof.amount), decimals);
  const transferTopic = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const match = (receipt.logs ?? []).find((log: any) => {
    const topics = (log.topics ?? []).map((t: string) => String(t).toLowerCase());
    if (String(log.address).toLowerCase() !== tokenAddress.toLowerCase()) return false;
    if (topics[0] !== transferTopic || topics.length < 3) return false;
    const logFrom = `0x${topics[1].slice(-40)}`.toLowerCase();
    const logTo = `0x${topics[2].slice(-40)}`.toLowerCase();
    if (proof.from && logFrom !== proof.from.toLowerCase()) return false;
    if (proof.to && logTo !== proof.to.toLowerCase()) return false;
    const value = BigInt(log.data === "0x" ? "0x0" : log.data);
    return value >= minUnits;
  });
  if (!match) throw new Error(`No matching ${proof.asset} transfer was found in the transaction logs.`);
  return { blockNumber: Number(receipt.blockNumber), txFrom };
}

async function verifyContractCall(txHash: string, expected: { from?: string; to?: string }): Promise<{ txFrom: string; txTo: string; blockNumber: number }> {
  if (!isTxHash(txHash)) throw new Error("A valid transaction hash is required.");
  const tx = await rpcCall("eth_getTransactionByHash", [txHash]);
  if (!tx) throw new Error("Transaction was not found on chain.");
  const receipt = await rpcCall("eth_getTransactionReceipt", [txHash]);
  if (!receipt || receipt.status !== "0x1") throw new Error("Transaction is not confirmed with success status.");
  const txFrom = String(tx.from ?? "").toLowerCase();
  const txTo = String(tx.to ?? "").toLowerCase();
  if (expected.from && txFrom !== expected.from.toLowerCase()) throw new Error("Transaction sender does not match the linked wallet.");
  if (expected.to && txTo !== expected.to.toLowerCase()) throw new Error("Transaction did not call the expected contract.");
  return { txFrom, txTo, blockNumber: Number(receipt.blockNumber) };
}

async function recordChainTx(client: Client, userId: string, txHash: string, kind: string): Promise<boolean> {
  const inserted = await client.query(
    `INSERT INTO defi_ledger_transactions (user_id, asset, amount, kind, reference, tx_hash)
     VALUES ($1, 'CHAIN', 0, $2, $3, $4)
     ON CONFLICT DO NOTHING RETURNING id`,
    [userId, kind, kind, txHash],
  );
  return inserted.rows.length > 0;
}

async function ensureAccount(client: Client, userId: string, asset: string): Promise<any> {
  await client.query(
    `INSERT INTO defi_ledger_accounts (user_id, asset, available, locked)
     VALUES ($1, $2, 0, 0) ON CONFLICT (user_id, asset) DO NOTHING`,
    [userId, asset],
  );
  const { rows } = await client.query(`SELECT * FROM defi_ledger_accounts WHERE user_id=$1 AND asset=$2 FOR UPDATE`, [userId, asset]);
  return rows[0];
}

async function ledgerBalance(userId: string, asset: string): Promise<{ available: number; locked: number }> {
  const { rows } = await pgPool.query(`SELECT available, locked FROM defi_ledger_accounts WHERE user_id=$1 AND asset=$2`, [userId, asset]);
  return { available: Number(rows[0]?.available ?? 0), locked: Number(rows[0]?.locked ?? 0) };
}

async function lockFromAvailable(client: Client, userId: string, asset: string, amount: number, kind: string, reference: string) {
  const account = await ensureAccount(client, userId, asset);
  const available = Number(account?.available ?? 0);
  if (!(amount > 0) || available + 1e-9 < amount) throw new Error(`Insufficient available ${asset} balance (${available.toFixed(8)} available).`);
  await client.query(
    `UPDATE defi_ledger_accounts SET available=available-$3, locked=locked+$3, updated_at=NOW() WHERE user_id=$1 AND asset=$2`,
    [userId, asset, amount.toFixed(18)],
  );
  await client.query(
    `INSERT INTO defi_ledger_transactions (user_id, asset, amount, kind, reference) VALUES ($1,$2,$3,$4,$5)`,
    [userId, asset, (-amount).toFixed(18), kind, reference],
  );
}

async function creditAvailable(client: Client, userId: string, asset: string, amount: number, kind: string, reference: string) {
  await ensureAccount(client, userId, asset);
  if (amount === 0) return;
  await client.query(
    `UPDATE defi_ledger_accounts SET available=available+$3, updated_at=NOW() WHERE user_id=$1 AND asset=$2`,
    [userId, asset, amount.toFixed(18)],
  );
  await client.query(
    `INSERT INTO defi_ledger_transactions (user_id, asset, amount, kind, reference) VALUES ($1,$2,$3,$4,$5)`,
    [userId, asset, amount.toFixed(18), kind, reference],
  );
}

async function releaseLocked(client: Client, userId: string, asset: string, lockedDelta: number, creditAmount: number, kind: string, reference: string) {
  await client.query(
    `UPDATE defi_ledger_accounts SET locked=GREATEST(0, locked-$3), available=available+$4, updated_at=NOW() WHERE user_id=$1 AND asset=$2`,
    [userId, asset, lockedDelta.toFixed(18), Math.max(0, creditAmount).toFixed(18)],
  );
  await client.query(
    `INSERT INTO defi_ledger_transactions (user_id, asset, amount, kind, reference) VALUES ($1,$2,$3,$4,$5)`,
    [userId, asset, (creditAmount - lockedDelta).toFixed(18), kind, reference],
  );
}

export async function getLiveOraclePrices(): Promise<Record<string, number>> {
  const { rows } = await pgPool.query(
    `SELECT feed_id, value, source_updated_at, last_updated, active FROM oracle_feeds WHERE active=true`,
  ).catch(() => ({ rows: [] as any[] }));
  const out: Record<string, number> = {};
  const now = Date.now();
  for (const row of rows as any[]) {
    const feedId = String(row.feed_id ?? "").trim().toUpperCase();
    const price = Number(row.value);
    if (!feedId || !Number.isFinite(price) || price <= 0) continue;
    const sourceTime = row.source_updated_at ? new Date(row.source_updated_at).getTime() : NaN;
    const updatedTime = row.last_updated ? new Date(row.last_updated).getTime() : NaN;
    const timestamp = Number.isFinite(sourceTime) ? sourceTime : updatedTime;
    if (!Number.isFinite(timestamp) || now - timestamp > PRICE_MAX_AGE_MS || timestamp - now > 60_000) continue;
    out[feedId] = price;
  }
  return out;
}

async function livePriceForPair(pair: string): Promise<number | null> {
  const prices = await getLiveOraclePrices();
  const def = PERP_PAIRS.find((p) => p.pair === pair);
  if (!def) return null;
  const value = def.price(prices);
  return value && Number.isFinite(value) && value > 0 ? value : null;
}

function parsePositive(value: unknown): number | null {
  return finitePositive(value);
}

async function getConfiguredVaults(): Promise<any[]> {
  const raw = cfg("GYDS_VAULT_CONTRACTS");
  if (!raw) return [];
  let parsed: any;
  try { parsed = JSON.parse(raw); } catch { return []; }
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.vaults) ? parsed.vaults : [];
  const live: any[] = [];
  for (const item of list) {
    const address = normalizeAddress(item?.address);
    if (!address || !item?.id) continue;
    try {
      const [totalAssets, capacity, apyBps] = await Promise.all([
        contractView<bigint>(address, VAULT_ABI, "totalAssets"),
        contractView<bigint>(address, VAULT_ABI, "capacity"),
        contractView<bigint>(address, VAULT_ABI, "currentApyBps"),
      ]);
      const decimals = Number.isInteger(Number(item.decimals)) ? Number(item.decimals) : 18;
      const tvl = Number(ethers.formatUnits(totalAssets, decimals));
      const cap = Number(ethers.formatUnits(capacity, decimals));
      const apy = Number(apyBps) / 100;
      if (![tvl, cap, apy].every((n) => Number.isFinite(n) && n >= 0)) continue;
      live.push({
        id: String(item.id),
        name: String(item.name ?? item.id),
        strategy: String(item.strategy ?? "On-chain vault"),
        token: String(item.token ?? "GYDS"),
        tokenAddress: item.tokenAddress ?? null,
        address,
        risk: ["low", "medium", "high"].includes(item.risk) ? item.risk : "medium",
        autoCompound: Boolean(item.autoCompound),
        lockDays: item.lockDays ?? null,
        apy,
        tvl,
        capacity: cap,
        filled: tvl,
        icon: String(item.icon ?? "◇"),
        depositors: 0,
      });
    } catch {
      // A vault is only listed when every advertised metric comes from a live contract call.
      continue;
    }
  }
  return live;
}

export function registerDeFiProtocolRoutes(app: any, requireAuth: any, requireAdmin: any) {
  app.use("/api/dex/config", async (_req: any, res: any) => {
    const config = dexConfig();
    const missing = Object.entries(config.addresses).filter(([, value]) => !isAddress(value) || value === ethers.ZeroAddress).map(([key]) => key);
    res.setHeader("Cache-Control", "no-store");
    res.json({ ...config, configured: missing.length === 0, missing });
  });

  app.get("/api/defi/prices", async (_req: any, res: any) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ prices: await getLiveOraclePrices(), checkedAt: new Date().toISOString() });
  });

  app.get("/api/defi/limits", async (_req: any, res: any) => {
    try {
      const { rows } = await pgPool.query(
        `SELECT config_key, config_value FROM admin_config WHERE config_key LIKE 'token_limits_%' OR config_key='token_factory_pricing'`,
      );
      const limits: Record<string, any> = {};
      for (const row of rows as any[]) limits[row.config_key] = row.config_value;
      res.json(limits);
    } catch (error: any) {
      res.status(503).json({ error: error.message });
    }
  });

  app.post("/api/swap/quote", async (req: any, res: any) => {
    try {
      const { tokenIn, tokenOut, amountIn } = req.body ?? {};
      if (!isAddress(tokenIn) || !isAddress(tokenOut) || tokenIn.toLowerCase() === tokenOut.toLowerCase()) {
        return res.status(400).json({ error: "tokenIn and tokenOut must be distinct token addresses." });
      }
      const amount = parsePositive(amountIn);
      if (!amount) return res.status(400).json({ error: "amountIn must be positive." });
      const { addresses } = dexConfig();
      if (!isAddress(addresses.Router) || !isAddress(addresses.Factory) || !isAddress(addresses.WGYDS)) {
        return res.status(503).json({ error: "Swap router/factory/WGYDS are not deployed and configured." });
      }
      const w = addresses.WGYDS.toLowerCase();
      const inAddr = tokenIn.toLowerCase();
      const outAddr = tokenOut.toLowerCase();
      const path = inAddr === w || outAddr === w ? [inAddr, outAddr] : [inAddr, w, outAddr];
      const pair = await contractView<string>(addresses.Factory, FACTORY_ABI, "getPair", [path[0], path[1]]);
      if (!isAddress(pair) || pair === ethers.ZeroAddress) {
        return res.status(404).json({ error: "No on-chain liquidity pair exists for this route." });
      }
      const decimals = await tokenDecimals(inAddr === w ? "WGYDS" : String(req.body?.tokenInSymbol ?? ""));
      const amountInRaw = ethers.parseUnits(String(amount), Number.isInteger(Number(req.body?.decimals)) ? Number(req.body.decimals) : decimals);
      const amounts = await contractView<bigint[]>(addresses.Router, ROUTER_ABI, "getAmountsOut", [amountInRaw, path]) as any;
      const amountOutRaw = BigInt((amounts as any)[(amounts as any).length - 1] ?? 0);
      if (amountOutRaw <= 0n) return res.status(404).json({ error: "No executable pool quote is available." });
      res.json({ path, amountInRaw: amountInRaw.toString(), amountOutRaw: amountOutRaw.toString(), router: addresses.Router });
    } catch (error: any) {
      res.status(503).json({ error: error?.message ?? "On-chain swap quote is unavailable." });
    }
  });

  app.get("/api/defi/ledger", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    const user = req.user as any;
    const { rows } = await pgPool.query(`SELECT asset, available, locked FROM defi_ledger_accounts WHERE user_id=$1 ORDER BY asset`, [user.id]);
    res.json(rows.map((r: any) => ({ asset: r.asset, available: Number(r.available), locked: Number(r.locked) })));
  });

  app.post("/api/defi/ledger/deposit", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    const client = await pgPool.connect();
    try {
      const custody = normalizeAddress(cfg("GYDS_DEFI_CUSTODY_ADDRESS"));
      if (!custody) return res.status(503).json({ error: "DeFi custody address is not configured (GYDS_DEFI_CUSTODY_ADDRESS)." });
      const user = req.user as any;
      const asset = String(req.body?.asset ?? "").trim().toUpperCase();
      const amount = parsePositive(req.body?.amount);
      const txHash = String(req.body?.txHash ?? req.body?.tx_hash ?? "").trim();
      if (!asset || !amount || !txHash) return res.status(400).json({ error: "asset, amount and txHash are required." });
      const wallet = await resolveWallet(client, user.id, req.body?.walletAddress);
      if (!wallet) return res.status(400).json({ error: "Link a wallet to your account before depositing." });
      const proof = await verifyAssetTransfer({ txHash, asset, amount, from: wallet, to: custody });
      if (!(await recordChainTx(client, user.id, txHash, "ledger_deposit"))) {
        return res.status(409).json({ error: "This transaction was already used for a deposit." });
      }
      await client.query("BEGIN");
      await creditAvailable(client, user.id, asset, amount, "ledger_deposit", txHash);
      await client.query("COMMIT");
      res.json({ ok: true, asset, amount, blockNumber: proof.blockNumber, balance: await ledgerBalance(user.id, asset) });
    } catch (error: any) {
      await client.query("ROLLBACK").catch(() => {});
      res.status(400).json({ error: error?.message ?? "Deposit verification failed." });
    } finally { client.release(); }
  });

  app.get("/api/defi/portfolio", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    const user = req.user as any;
    const positions: any[] = [];
    try {
      const [staking, vaults, farms, perps, bets, orders, contributions, bridge] = await Promise.all([
        pgPool.query(`SELECT * FROM staking_positions WHERE user_id=$1`, [user.id]).catch(() => ({ rows: [] })),
        pgPool.query(`SELECT * FROM vault_positions WHERE user_id=$1`, [user.id]).catch(() => ({ rows: [] })),
        pgPool.query(`SELECT * FROM farm_positions WHERE user_id=$1 AND staked_amount > 0`, [user.id]).catch(() => ({ rows: [] })),
        pgPool.query(`SELECT * FROM perp_positions WHERE user_id=$1`, [user.id]).catch(() => ({ rows: [] })),
        pgPool.query(`SELECT pb.*, pm.question, pm.status AS market_status FROM prediction_bets pb LEFT JOIN prediction_markets pm ON pm.id=pb.market_id WHERE pb.user_id=$1`, [user.id]).catch(() => ({ rows: [] })),
        pgPool.query(`SELECT * FROM orders WHERE user_id=$1`, [user.id]).catch(() => ({ rows: [] })),
        pgPool.query(`SELECT c.*, l.symbol, l.name FROM token_launch_contributions c JOIN token_launches l ON l.id=c.launch_id WHERE c.user_id=$1`, [user.id]).catch(() => ({ rows: [] })),
        pgPool.query(`SELECT * FROM bridge_transfers WHERE user_id=$1`, [user.id]).catch(() => ({ rows: [] })),
      ]);
      for (const row of staking.rows) positions.push({ source: "staking", id: row.id, kind: "staking", symbol: "GYD", amount: Number(row.principal), status: row.status, createdAt: row.created_at });
      for (const row of vaults.rows) positions.push({ source: "vault", id: row.id, kind: "vault", symbol: row.token, amount: Number(row.amount), status: row.status, createdAt: row.deposited_at, vaultId: row.vault_id });
      for (const row of farms.rows) positions.push({ source: "farm", id: row.id, kind: "farm", symbol: "LP", amount: Number(row.staked_amount), status: "active", createdAt: row.updated_at, poolId: row.pool_id });
      for (const row of perps.rows) positions.push({ source: "perp", id: row.id, kind: "perp", symbol: row.market, amount: Number(row.size), status: row.status, createdAt: row.created_at, side: row.side, entry_price: Number(row.entry_price), leverage: Number(row.leverage), pnl: row.pnl == null ? null : Number(row.pnl) });
      for (const row of bets.rows) positions.push({ source: "prediction", id: row.id, kind: "prediction", symbol: row.side === "yes" ? "YES" : "NO", amount: Number(row.amount), status: row.status, createdAt: row.created_at, marketId: row.market_id, question: row.question });
      for (const row of orders.rows) positions.push({ source: "order", id: row.id, kind: "order", symbol: row.pair, amount: Number(row.amount) - Number(row.filled), status: row.status, createdAt: row.created_at, side: row.side, price: row.price == null ? null : Number(row.price) });
      for (const row of contributions.rows) positions.push({ source: "launch", id: row.id, kind: "launch", symbol: row.symbol, amount: Number(row.amount), status: row.status, createdAt: row.created_at, launchId: row.launch_id, tokenAmount: Number(row.token_amount ?? 0) });
      for (const row of bridge.rows) positions.push({ source: "bridge", id: row.id, kind: "bridge", symbol: row.token ?? row.from_token ?? "GYDS", amount: Number(row.amount), status: row.status, createdAt: row.created_at });
      res.json(positions);
    } catch (error: any) {
      res.status(503).json({ error: "Portfolio positions are temporarily unavailable." });
    }
  });

  app.get("/api/defi/recent-swaps", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    const user = req.user as any;
    const { rows } = await pgPool.query(`SELECT * FROM defi_swaps WHERE user_id=$1 ORDER BY created_at DESC LIMIT 5`, [user.id]).catch(() => ({ rows: [] }));
    res.json(rows);
  });

  app.post("/api/defi/swaps", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    const client = await pgPool.connect();
    try {
      const user = req.user as any;
      const { txHash, tokenIn, tokenOut, amountIn, amountOut, walletAddress } = req.body ?? {};
      if (!isTxHash(txHash) || !tokenIn || !tokenOut || !parsePositive(amountIn) || !parsePositive(amountOut)) {
        return res.status(400).json({ error: "txHash, tokenIn, tokenOut and positive amounts are required." });
      }
      const wallet = await resolveWallet(client, user.id, walletAddress);
      if (!wallet) return res.status(400).json({ error: "Link a wallet to your account before recording swaps." });
      const verified = await verifyContractCall(txHash, { from: wallet });
      const { rows } = await pgPool.query(
        `INSERT INTO defi_swaps (user_id, wallet_address, tx_hash, token_in, token_out, amount_in, amount_out)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (tx_hash) DO NOTHING RETURNING *`,
        [user.id, wallet, txHash, String(tokenIn), String(tokenOut), Number(amountIn), Number(amountOut)],
      );
      if (!rows[0]) return res.status(409).json({ error: "This swap transaction is already recorded." });
      res.json({ ...rows[0], blockNumber: verified.blockNumber });
    } catch (error: any) {
      res.status(400).json({ error: error?.message ?? "Swap verification failed." });
    } finally { client.release(); }
  });

  // ── Liquidity pools (canonical on-chain-verified records) ─────────────────
  app.get("/api/liquidity-pools", async (_req: any, res: any) => {
    await ensureSchema();
    const rows = await storagePools();
    res.json(rows);
  });
  app.get("/api/pools", async (_req: any, res: any) => {
    await ensureSchema();
    res.json(await storagePools());
  });

  async function storagePools() {
    const { rows } = await pgPool.query(
      `SELECT id, creator_id AS "creatorId", token_a_symbol AS token_a_symbol, token_b_symbol,
              token_a_address, token_b_address, fee_tier, tvl, volume_24h, fees_24h, apr, is_active,
              pair_address, lp_token_address, created_at
       FROM liquidity_pools WHERE is_active=true ORDER BY tvl DESC`,
    ).catch(() => ({ rows: [] }));
    return rows.map((row: any) => ({ ...row, fee_tier: Number(row.fee_tier), tvl: Number(row.tvl), volume_24h: Number(row.volume_24h), fees_24h: Number(row.fees_24h), apr: Number(row.apr), on_chain_pair_address: row.pair_address }));
  }

  app.post("/api/liquidity-pools", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    try {
      const user = req.user as any;
      const tokenA = normalizeAddress(req.body?.tokenAAddress ?? req.body?.token_a_address);
      const tokenB = normalizeAddress(req.body?.tokenBAddress ?? req.body?.token_b_address);
      if (!tokenA || !tokenB || tokenA === tokenB) return res.status(400).json({ error: "Two distinct token contract addresses are required." });
      const { addresses } = dexConfig();
      if (!isAddress(addresses.Factory)) return res.status(503).json({ error: "Liquidity factory is not deployed and configured." });
      const pair = await contractView<string>(addresses.Factory, FACTORY_ABI, "getPair", [tokenA, tokenB]);
      if (!isAddress(pair) || pair === ethers.ZeroAddress) {
        return res.status(400).json({ error: "Create this liquidity pair on-chain first; only verified on-chain pairs can be registered." });
      }
      const [symA, symB] = await Promise.all([
        contractView<string>(tokenA, TOKEN_ABI, "symbol").catch(() => String(req.body?.tokenASymbol ?? "").slice(0, 16)),
        contractView<string>(tokenB, TOKEN_ABI, "symbol").catch(() => String(req.body?.tokenBSymbol ?? "").slice(0, 16)),
      ]);
      if (!symA || !symB) return res.status(400).json({ error: "Token symbols could not be verified." });
      const existing = await pgPool.query(`SELECT * FROM liquidity_pools WHERE LOWER(pair_address)=LOWER($1) LIMIT 1`, [pair]);
      if (existing.rows[0]) return res.json(existing.rows[0]);
      const { rows } = await pgPool.query(
        `INSERT INTO liquidity_pools (creator_id, token_a_symbol, token_b_symbol, token_a_address, token_b_address, fee_tier, tvl, volume_24h, fees_24h, apr, is_active, pair_address)
         VALUES ($1,$2,$3,$4,$5,'0.3',0,0,0,0,true,$6) RETURNING *`,
        [user.id, symA, symB, tokenA, tokenB, pair.toLowerCase()],
      );
      res.json(rows[0]);
    } catch (error: any) {
      res.status(503).json({ error: error?.message ?? "Could not verify the on-chain liquidity pair." });
    }
  });

  // ── Farming / LP staking ─────────────────────────────────────────────────
  app.get("/api/farms", async (_req: any, res: any) => {
    await ensureSchema();
    const { rows } = await pgPool.query(
      `SELECT id, token_a_symbol, token_b_symbol, fee_tier, tvl, volume_24h, fees_24h, apr, pair_address
       FROM liquidity_pools WHERE is_active=true AND pair_address IS NOT NULL ORDER BY tvl DESC`,
    ).catch(() => ({ rows: [] }));
    const farms = (rows as any[]).map((pool) => {
      const tvl = Number(pool.tvl);
      const fees = Number(pool.fees_24h);
      const apr = tvl > 0 ? Number(((fees * 365 / tvl) * 100).toFixed(4)) : 0;
      return {
        id: pool.id,
        name: `${pool.token_a_symbol}-${pool.token_b_symbol}`,
        pair: `${pool.token_a_symbol} / ${pool.token_b_symbol}`,
        apr,
        tvl,
        multiplier: null,
        feeTier: Number(pool.fee_tier),
        tag: null,
        earned: 0,
        stakedLP: 0,
        pairAddress: pool.pair_address,
      };
    });
    res.json(farms);
  });

  app.get("/api/farms/positions", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    const user = req.user as any;
    const { rows } = await pgPool.query(`SELECT * FROM farm_positions WHERE user_id=$1`, [user.id]);
    res.json(rows);
  });

  app.post("/api/farms/:poolId/stake", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    const client = await pgPool.connect();
    try {
      const user = req.user as any;
      const amount = parsePositive(req.body?.amount);
      const txHash = String(req.body?.txHash ?? "").trim();
      const farmAddress = normalizeAddress(cfg("GYDS_SWAP_FARM_ADDRESS"));
      const pool = await pgPool.query(`SELECT * FROM liquidity_pools WHERE id::text=$1`, [req.params.poolId]);
      if (!farmAddress) return res.status(503).json({ error: "Farm contract is not deployed and configured." });
      if (!pool.rows[0]?.pair_address) return res.status(404).json({ error: "Farming pool not found." });
      if (!amount) return res.status(400).json({ error: "amount must be positive." });
      const wallet = await resolveWallet(client, user.id, req.body?.walletAddress);
      if (!wallet) return res.status(400).json({ error: "Link a wallet to stake LP tokens." });
      const lpToken = normalizeAddress(req.body?.lpTokenAddress) ?? normalizeAddress(pool.rows[0].lp_token_address);
      if (!lpToken) return res.status(400).json({ error: "The pool LP token address is not known on chain yet." });
      await verifyAssetTransfer({ txHash, asset: "LP", amount, from: wallet, to: farmAddress, tokenAddress: lpToken });
      if (!(await recordChainTx(client, user.id, txHash, "farm_stake"))) return res.status(409).json({ error: "Transaction already recorded." });
      await client.query(
        `INSERT INTO farm_positions (user_id, pool_id, wallet_address, staked_amount, staked_tx_hash)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (user_id, pool_id) DO UPDATE SET staked_amount = farm_positions.staked_amount + EXCLUDED.staked_amount, staked_tx_hash=EXCLUDED.staked_tx_hash, updated_at=NOW()`,
        [user.id, req.params.poolId, wallet, amount, txHash],
      );
      res.json({ ok: true, poolId: req.params.poolId, stakedAmount: amount });
    } catch (error: any) {
      res.status(400).json({ error: error?.message ?? "Stake verification failed." });
    } finally { client.release(); }
  });

  // ── Vaults (live on-chain metrics and verified deposits/withdrawals) ─────
  app.get("/api/vaults", async (_req: any, res: any) => {
    await ensureSchema();
    res.json(await getConfiguredVaults());
  });

  app.get("/api/vault-positions", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    const user = req.user as any;
    const { rows } = await pgPool.query(`SELECT * FROM vault_positions WHERE user_id=$1 ORDER BY deposited_at DESC`, [user.id]);
    res.json(rows);
  });

  app.post("/api/vault-positions", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    const client = await pgPool.connect();
    try {
      const user = req.user as any;
      const vaults = await getConfiguredVaults();
      const vault = vaults.find((v) => v.id === String(req.body?.vaultId ?? ""));
      if (!vault) return res.status(404).json({ error: "Vault is not configured or its live contract metric is unavailable." });
      const amount = parsePositive(req.body?.amount);
      const txHash = String(req.body?.txHash ?? "").trim();
      if (!amount || !txHash) return res.status(400).json({ error: "amount and deposit txHash are required." });
      const wallet = await resolveWallet(client, user.id, req.body?.walletAddress);
      if (!wallet) return res.status(400).json({ error: "Link a wallet to deposit." });
      const token = tokenAddressForAsset(vault.token) === "native" ? "GYDS" : vault.token;
      await verifyAssetTransfer({
        txHash,
        asset: token,
        amount,
        from: wallet,
        to: vault.address,
        tokenAddress: vault.tokenAddress ?? undefined,
      });
      if (!(await recordChainTx(client, user.id, txHash, "vault_deposit"))) return res.status(409).json({ error: "Transaction already recorded." });
      if (vault.capacity > 0 && vault.tvl + amount > vault.capacity + 1e-9) return res.status(400).json({ error: "Vault capacity exceeded." });
      const lockedUntil = vault.lockDays ? new Date(Date.now() + vault.lockDays * 86_400_000).toISOString() : null;
      const { rows } = await pgPool.query(
        `INSERT INTO vault_positions (user_id, vault_id, vault_name, token, amount, apy, auto_compound, lock_days, locked_until, deposit_tx_hash, shares)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$5) RETURNING *`,
        [user.id, vault.id, vault.name, vault.token, amount, vault.apy, vault.autoCompound, vault.lockDays ?? null, lockedUntil, txHash],
      );
      res.json(rows[0]);
    } catch (error: any) {
      res.status(400).json({ error: error?.message ?? "Vault deposit verification failed." });
    } finally { client.release(); }
  });

  app.patch("/api/vault-positions/:id", requireAuth, async (req: any, res: any) => {
    const user = req.user as any;
    if (req.body?.autoCompound === undefined) return res.status(400).json({ error: "Only autoCompound can be updated." });
    const { rows } = await pgPool.query(
      `UPDATE vault_positions SET auto_compound=$1 WHERE id=$2 AND user_id=$3 AND status='active' RETURNING *`,
      [Boolean(req.body.autoCompound), req.params.id, user.id],
    );
    if (!rows[0]) return res.status(404).json({ error: "Position not found." });
    res.json(rows[0]);
  });

  app.delete("/api/vault-positions/:id", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    const user = req.user as any;
    try {
      const { rows } = await pgPool.query(`SELECT * FROM vault_positions WHERE id=$1 AND user_id=$2 AND status='active'`, [req.params.id, user.id]);
      if (!rows[0]) return res.status(404).json({ error: "Position not found." });
      const position = rows[0];
      const txHash = String(req.query?.txHash ?? req.body?.txHash ?? "").trim();
      if (!txHash) return res.status(400).json({ error: "Withdrawals require the confirmed on-chain withdrawal transaction hash (txHash)." });
      const vault = (await getConfiguredVaults()).find((v) => v.id === position.vault_id);
      if (!vault) return res.status(503).json({ error: "Vault is not configured for live withdrawals." });
      if (position.locked_until && new Date(position.locked_until).getTime() > Date.now()) return res.status(400).json({ error: "Vault position is still locked." });
      await verifyContractCall(txHash, { from: (await resolveWallet(pgPool as any, user.id, null)) ?? undefined, to: vault.address });
      const updated = await pgPool.query(
        `UPDATE vault_positions SET status='withdrawn', withdrawn_at=NOW(), withdraw_tx_hash=$1 WHERE id=$2 RETURNING *`,
        [txHash, position.id],
      );
      res.json(updated.rows[0]);
    } catch (error: any) {
      res.status(400).json({ error: error?.message ?? "Vault withdrawal verification failed." });
    }
  });

  // ── Perpetuals: live oracle pricing, margin ledger, funding, liquidation ──
  app.get("/api/perps/markets", async (_req: any, res: any) => {
    await ensureSchema();
    const prices = await getLiveOraclePrices();
    const oi = await pgPool.query(
      `SELECT market, side, COALESCE(SUM(notional),0) AS oi FROM perp_positions WHERE status='open' GROUP BY market, side`,
    ).catch(() => ({ rows: [] as any[] }));
    const oiMap = new Map<string, { long: number; short: number }>();
    for (const row of oi.rows as any[]) {
      const entry = oiMap.get(row.market) ?? { long: 0, short: 0 };
      if (row.side === "long") entry.long += Number(row.oi); else entry.short += Number(row.oi);
      oiMap.set(row.market, entry);
    }
    res.json(PERP_PAIRS.map((def) => {
      const price = def.price(prices);
      const available = price !== null;
      const marketOi = oiMap.get(def.pair) ?? { long: 0, short: 0 };
      return {
        pair: def.pair,
        price,
        change: null,
        funding: calculateFundingRate(marketOi.long, marketOi.short),
        oi: marketOi.long + marketOi.short,
        maxLeverage: def.maxLeverage,
        minSize: def.minSize,
        available,
      };
    }));
  });

  app.get("/api/perps/positions", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    const user = req.user as any;
    const prices = await getLiveOraclePrices();
    const { rows } = await pgPool.query(`SELECT * FROM perp_positions WHERE user_id=$1 AND status='open' ORDER BY created_at DESC`, [user.id]);
    const out: any[] = [];
    for (const row of rows as any[]) {
      const mark = PERP_PAIRS.find((p) => p.pair === row.market)?.price(prices) ?? null;
      if (mark === null) {
        out.push({ ...row, pnl: row.pnl == null ? null : Number(row.pnl), mark_price: null, available: false });
        continue;
      }
      const liq = Number(row.liquidation_price);
      if ((row.side === "long" && mark <= liq) || (row.side === "short" && mark >= liq)) {
        await closePerpPosition(user.id, row, mark, true);
        continue;
      }
      const pnl = calculatePerpPnl(row.side as PerpSide, Number(row.entry_price), mark, Number(row.notional));
      out.push({
        ...row,
        size: Number(row.size),
        leverage: Number(row.leverage),
        entry_price: Number(row.entry_price),
        liquidation_price: Number(row.liquidation_price),
        margin: Number(row.margin),
        notional: Number(row.notional),
        pnl,
        mark_price: mark,
        funding_paid: Number(row.funding_paid ?? 0),
      });
    }
    res.json(out);
  });

  app.post("/api/perps/positions", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    const client = await pgPool.connect();
    try {
      const user = req.user as any;
      const market = String(req.body?.market ?? "").trim().toUpperCase();
      const side = String(req.body?.side ?? "").trim().toLowerCase();
      const leverage = Number(req.body?.leverage);
      const size = parsePositive(req.body?.size);
      const def = PERP_PAIRS.find((p) => p.pair === market);
      if (!def) return res.status(400).json({ error: "Unsupported perpetual market." });
      if (side !== "long" && side !== "short") return res.status(400).json({ error: "side must be long or short." });
      if (!Number.isInteger(leverage) || leverage < 1 || leverage > def.maxLeverage) return res.status(400).json({ error: `leverage must be an integer from 1 to ${def.maxLeverage}.` });
      if (!size || size < def.minSize) return res.status(400).json({ error: `size must be at least ${def.minSize}.` });
      const price = await livePriceForPair(market);
      if (price === null) return res.status(503).json({ error: "A fresh oracle price is unavailable for this market." });
      if (req.body?.entryPrice !== undefined) {
        // client may send a display hint, but the server always uses the live oracle price
      }
      const notional = size * leverage;
      const liq = calculateLiquidationPrice(side as PerpSide, price, leverage);
      await client.query("BEGIN");
      const wallet = await resolveWallet(client, user.id, req.body?.walletAddress);
      if (!wallet) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Link a wallet before opening a position." }); }
      await lockFromAvailable(client, user.id, "GYDS", size, "perp_margin_lock", `perp:${Date.now()}`);
      const { rows } = await client.query(
        `INSERT INTO perp_positions (user_id, market, side, size, leverage, entry_price, liquidation_price, margin, notional, margin_asset, last_funding_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'GYDS',NOW()) RETURNING *`,
        [user.id, market, side, size, leverage, price, liq, size, notional],
      );
      await client.query("COMMIT");
      res.json({ ...rows[0], mark_price: price });
    } catch (error: any) {
      await client.query("ROLLBACK").catch(() => {});
      res.status(400).json({ error: error?.message ?? "Perp position could not be opened." });
    } finally { client.release(); }
  });

  app.patch("/api/perps/positions/:id", requireAuth, async (_req: any, res: any) => {
    res.status(405).json({ error: "PnL and funding are calculated by the server from live oracle prices; close the position instead." });
  });

  app.delete("/api/perps/positions/:id", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    try {
      const user = req.user as any;
      const { rows } = await pgPool.query(`SELECT * FROM perp_positions WHERE id=$1 AND user_id=$2 AND status='open'`, [req.params.id, user.id]);
      if (!rows[0]) return res.status(404).json({ error: "Position not found." });
      const mark = await livePriceForPair(rows[0].market);
      if (mark === null) return res.status(503).json({ error: "A fresh oracle price is unavailable; settlement is paused." });
      const settled = await closePerpPosition(user.id, rows[0], mark, false);
      res.json(settled);
    } catch (error: any) {
      res.status(400).json({ error: error?.message ?? "Position close failed." });
    }
  });

  async function closePerpPosition(userId: string, position: any, markPrice: number, liquidated: boolean) {
    const client = await pgPool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(`SELECT * FROM perp_positions WHERE id=$1 AND status='open' FOR UPDATE`, [position.id]);
      const pos = rows[0];
      if (!pos) throw new Error("Position is already closed.");
      const notional = Number(pos.notional);
      const margin = Number(pos.margin);
      const prices = await getLiveOraclePrices();
      const def = PERP_PAIRS.find((p) => p.pair === pos.market);
      const marketOi = await client.query(
        `SELECT side, COALESCE(SUM(notional),0) AS oi FROM perp_positions WHERE market=$1 AND status='open' AND id<>$2 GROUP BY side`,
        [pos.market, pos.id],
      );
      let longOi = 0, shortOi = 0;
      for (const r of marketOi.rows as any[]) { if (r.side === "long") longOi += Number(r.oi); else shortOi += Number(r.oi); }
      const fundingRate = calculateFundingRate(longOi, shortOi);
      const elapsedHours = Math.max(0, (Date.now() - new Date(pos.last_funding_at ?? pos.created_at).getTime()) / 3_600_000);
      const fundingPayment = calculateFundingPayment(pos.side as PerpSide, notional, fundingRate, elapsedHours / 8);
      const grossPnl = calculatePerpPnl(pos.side as PerpSide, Number(pos.entry_price), markPrice, notional);
      const netPnl = liquidated ? -margin : grossPnl - fundingPayment;
      const settlement = Math.max(0, margin + netPnl);
      await releaseLocked(client, userId, pos.margin_asset ?? "GYDS", margin, settlement, liquidated ? "perp_liquidation" : "perp_settlement", `perp:${pos.id}`);
      const { rows: updated } = await client.query(
        `UPDATE perp_positions SET status=$1, pnl=$2, settled_pnl=$2, funding_paid=$3, closed_price=$4, closed_at=NOW()
         WHERE id=$5 RETURNING *`,
        [liquidated ? "liquidated" : "closed", netPnl, Number(pos.funding_paid ?? 0) + fundingPayment, markPrice, pos.id],
      );
      await client.query("COMMIT");
      return { ...updated[0], settlement, mark_price: markPrice, liquidation: liquidated, def: Boolean(def) };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally { client.release(); }
  }

  // ── Prediction markets: escrowed bets + oracle resolution + payouts ──────
  app.get("/api/predict/markets", async (_req: any, res: any) => {
    await ensureSchema();
    const { rows } = await pgPool.query(`SELECT * FROM prediction_markets ORDER BY volume DESC`).catch(() => ({ rows: [] }));
    res.json(rows);
  });

  app.post("/api/predict/markets", requireAdmin, async (req: any, res: any) => {
    await ensureSchema();
    try {
      const id = String(req.body?.id ?? crypto.randomUUID()).slice(0, 50);
      const question = String(req.body?.question ?? "").trim();
      const oracleFeedId = String(req.body?.oracleFeedId ?? req.body?.oracle_feed_id ?? "").trim().toUpperCase();
      const endsAt = req.body?.endsAt ?? req.body?.ends_at ?? null;
      if (!question || !oracleFeedId) return res.status(400).json({ error: "question and oracleFeedId are required." });
      if (!endsAt || new Date(endsAt).getTime() <= Date.now()) return res.status(400).json({ error: "endsAt must be in the future." });
      const operator = ["gte", "gt", "lte", "lt"].includes(String(req.body?.oracleOperator ?? "")) ? String(req.body.oracleOperator) : "gte";
      const threshold = parsePositive(req.body?.oracleThreshold);
      if (!threshold) return res.status(400).json({ error: "oracleThreshold must be positive." });
      const { rows } = await pgPool.query(
        `INSERT INTO prediction_markets (id, question, category, ends_at, oracle_feed_id, oracle_operator, oracle_threshold, resolution_source)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [id, question, String(req.body?.category ?? "General").slice(0, 50), endsAt, oracleFeedId, operator, threshold, `oracle:${oracleFeedId}`],
      );
      res.json(rows[0]);
    } catch (error: any) {
      res.status(400).json({ error: error?.message ?? "Could not create market." });
    }
  });

  app.patch("/api/predict/markets/:id/resolve", requireAdmin, async (req: any, res: any) => {
    await ensureSchema();
    const client = await pgPool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(`SELECT * FROM prediction_markets WHERE id=$1 FOR UPDATE`, [req.params.id]);
      const market = rows[0];
      if (!market) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Market not found." }); }
      if (market.resolved) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Market is already resolved." }); }
      if (!market.oracle_feed_id) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Market has no oracle feed configured for resolution." }); }
      const prices = await getLiveOraclePrices();
      const oracleValue = prices[String(market.oracle_feed_id).toUpperCase()];
      if (oracleValue === undefined) { await client.query("ROLLBACK"); return res.status(503).json({ error: "Oracle feed has no fresh live value; resolution is unavailable." }); }
      const threshold = Number(market.oracle_threshold);
      let outcome: boolean;
      switch (market.oracle_operator) {
        case "gt": outcome = oracleValue > threshold; break;
        case "lte": outcome = oracleValue <= threshold; break;
        case "lt": outcome = oracleValue < threshold; break;
        default: outcome = oracleValue >= threshold;
      }
      const { rows: bets } = await client.query(`SELECT * FROM prediction_bets WHERE market_id=$1 AND status='pending' FOR UPDATE`, [market.id]);
      let winningPool = 0;
      const totalPool = bets.reduce((sum: number, b: any) => sum + Number(b.amount), 0);
      for (const bet of bets as any[]) if ((bet.side === "yes") === outcome) winningPool += Number(bet.amount);
      for (const bet of bets as any[]) {
        const won = (bet.side === "yes") === outcome;
        let payout = 0;
        if (won) payout = winningPool > 0 ? calculatePredictionPayout(Number(bet.amount), winningPool, totalPool, 200) : Number(bet.amount);
        await client.query(`UPDATE defi_ledger_accounts SET locked=GREATEST(0, locked-$3), available=available+$4, updated_at=NOW() WHERE user_id=$1 AND asset=$2`, [bet.user_id, "GYDS", Number(bet.amount).toFixed(18), payout.toFixed(18)]);
        await client.query(
          `UPDATE prediction_bets SET status=$1, payout=$2, settled_at=NOW() WHERE id=$3`,
          [won ? "won" : "lost", payout.toFixed(18), bet.id],
        );
      }
      await client.query(
        `UPDATE prediction_markets SET resolved=true, outcome=$1, oracle_value=$2, resolved_at=NOW(), resolution_source=$3 WHERE id=$4`,
        [outcome, oracleValue, `oracle:${market.oracle_feed_id}`, market.id],
      );
      await client.query(
        `INSERT INTO possible_market_resolution_history (market_id, resolved_by, outcome, oracle_feed_id, oracle_value) VALUES ($1,$2,$3,$4,$5)`,
        [market.id, (req.user as any)?.id ?? null, outcome, market.oracle_feed_id, oracleValue],
      );
      await client.query("COMMIT");
      res.json({ ...market, resolved: true, outcome, oracle_value: oracleValue, resolved_at: new Date().toISOString(), resolution_source: `oracle:${market.oracle_feed_id}` });
    } catch (error: any) {
      await client.query("ROLLBACK").catch(() => {});
      res.status(400).json({ error: error?.message ?? "Market resolution failed." });
    } finally { client.release(); }
  });

  app.get("/api/predict/bets", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    const user = req.user as any;
    const { rows } = await pgPool.query(
      `SELECT pb.*, pm.question, pm.category, pm.resolved, pm.outcome FROM prediction_bets pb JOIN prediction_markets pm ON pm.id=pb.market_id WHERE pb.user_id=$1 ORDER BY pb.created_at DESC`,
      [user.id],
    ).catch(() => ({ rows: [] }));
    res.json(rows);
  });

  app.post("/api/predict/bets", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    const client = await pgPool.connect();
    try {
      const user = req.user as any;
      const marketId = String(req.body?.marketId ?? "");
      const side = String(req.body?.side ?? "").toLowerCase();
      const amount = parsePositive(req.body?.amount);
      if (!marketId || !["yes", "no"].includes(side) || !amount) return res.status(400).json({ error: "marketId, side (yes/no) and a positive amount are required." });
      await client.query("BEGIN");
      const { rows: mkts } = await client.query(`SELECT * FROM prediction_markets WHERE id=$1 FOR UPDATE`, [marketId]);
      const market = mkts[0];
      if (!market) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Market not found." }); }
      if (market.resolved) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Market already resolved." }); }
      if (market.ends_at && new Date(market.ends_at).getTime() <= Date.now()) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Market has ended." }); }
      await lockFromAvailable(client, user.id, "GYDS", amount, "prediction_escrow", `predict:${marketId}:${Date.now()}`);
      const { rows } = await client.query(
        `INSERT INTO prediction_bets (user_id, market_id, side, amount, payout, status) VALUES ($1,$2,$3,$4,0,'pending') RETURNING *`,
        [user.id, marketId, side, amount],
      );
      await client.query(
        `UPDATE prediction_markets SET yes_pool = yes_pool + $1, no_pool = no_pool + $2, volume = volume + $3 WHERE id=$4`,
        [side === "yes" ? amount : 0, side === "no" ? amount : 0, amount, marketId],
      );
      await client.query("COMMIT");
      res.json(rows[0]);
    } catch (error: any) {
      await client.query("ROLLBACK").catch(() => {});
      res.status(400).json({ error: error?.message ?? "Bet could not be escrowed." });
    } finally { client.release(); }
  });

  app.delete("/api/predict/bets/:id", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    const client = await pgPool.connect();
    try {
      const user = req.user as any;
      await client.query("BEGIN");
      const { rows } = await client.query(`SELECT pb.*, pm.ends_at, pm.resolved FROM prediction_bets pb JOIN prediction_markets pm ON pm.id=pb.market_id WHERE pb.id=$1 AND pb.user_id=$2 FOR UPDATE`, [req.params.id, user.id]);
      const bet = rows[0];
      if (!bet) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Bet not found." }); }
      if (bet.status !== "pending") { await client.query("ROLLBACK"); return res.status(400).json({ error: "Only pending bets can be cancelled." }); }
      if (bet.resolved || (bet.ends_at && new Date(bet.ends_at).getTime() <= Date.now())) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Market has ended; the bet cannot be cancelled." }); }
      await releaseLocked(client, user.id, "GYDS", Number(bet.amount), Number(bet.amount), "prediction_cancel", `predict-cancel:${bet.id}`);
      await client.query(
        `UPDATE prediction_markets SET yes_pool = GREATEST(0, yes_pool - $1), no_pool = GREATEST(0, no_pool - $2), volume = GREATEST(0, volume - $3) WHERE id=$4`,
        [bet.side === "yes" ? Number(bet.amount) : 0, bet.side === "no" ? Number(bet.amount) : 0, Number(bet.amount), bet.market_id],
      );
      await client.query(`UPDATE prediction_bets SET status='cancelled', payout=0, settled_at=NOW() WHERE id=$1`, bet.id);
      await client.query("COMMIT");
      res.json({ ok: true });
    } catch (error: any) {
      await client.query("ROLLBACK").catch(() => {});
      res.status(400).json({ error: error?.message ?? "Bet cancellation failed." });
    } finally { client.release(); }
  });

  // ── Order book: reserve balances, match price-time, partial fills, cancel ─
  app.get("/api/orders", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    const user = req.user as any;
    const { rows } = await pgPool.query(`SELECT * FROM orders WHERE user_id=$1 ORDER BY created_at DESC`, [user.id]).catch(() => ({ rows: [] }));
    res.json(rows.map(orderResponse));
  });

  app.post("/api/orders", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    const client = await pgPool.connect();
    try {
      const user = req.user as any;
      const pair = String(req.body?.pair ?? "GYDS/USDT").trim().toUpperCase();
      const [base, quote] = pair.split("/");
      if (!base || !quote) return res.status(400).json({ error: "pair must look like GYDS/USDT." });
      const side = String(req.body?.side ?? "").toLowerCase();
      const orderType = String(req.body?.orderType ?? req.body?.order_type ?? "limit").toLowerCase();
      const amount = parsePositive(req.body?.amount ?? req.body?.amount ?? req.body?.amount);
      const rawPrice = req.body?.price;
      const price = rawPrice === undefined || rawPrice === null || rawPrice === "" ? NaN : Number(rawPrice);
      if (!["buy", "sell"].includes(side)) return res.status(400).json({ error: "side must be buy or sell." });
      if (!["limit", "market"].includes(orderType)) return res.status(400).json({ error: "Only limit and market orders are supported." });
      if (!amount) return res.status(400).json({ error: "amount must be positive." });
      if (orderType === "limit" && (!Number.isFinite(price) || price <= 0)) return res.status(400).json({ error: "limit orders require a positive price." });
      const assetFor = (symbol: string) => symbol.toUpperCase();
      const baseAsset = assetFor(base);
      const quoteAsset = assetFor(quote);
      await client.query("BEGIN");
      const { rows: pairRows } = await client.query(
        `SELECT * FROM liquidity_pools WHERE UPPER(token_a_symbol || '/' || token_b_symbol) = $1 OR UPPER(token_b_symbol || '/' || token_a_symbol) = $1 LIMIT 1`,
        [pair],
      ).catch(() => ({ rows: [] as any[] }));
      if (!pairRows[0]?.pair_address) { await client.query("ROLLBACK"); return res.status(400).json({ error: "No verified on-chain liquidity pool exists for this pair." }); }
      const { rows: resting } = await client.query(
        `SELECT * FROM orders WHERE pair=$1 AND status IN ('open','partial') AND user_id<>$2 ORDER BY created_at ASC FOR UPDATE`,
        [pair, user.id],
      );
      let reservePrice = price;
      if (orderType === "market") {
        const opposite = resting.filter((o: any) => o.side !== side && o.status !== "cancelled").map((o: any) => Number(o.price)).filter((p: number) => p > 0);
        if (!opposite.length) { await client.query("ROLLBACK"); return res.status(400).json({ error: "No resting orders are available to match a market order." }); }
        reservePrice = side === "buy" ? Math.min(...opposite) : Math.max(...opposite);
      }
      const reservedAmount = side === "buy" ? amount * reservePrice : amount;
      const reservedAsset = side === "buy" ? quoteAsset : baseAsset;
      // Ensure ledger asset for quote/base exists; unsupported quote assets fail closed.
      if (reservedAsset !== "GYDS" && !tokenAddressForAsset(reservedAsset)) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: `${reservedAsset} is not configured as a supported settlement asset.` });
      }
      await lockFromAvailable(client, user.id, reservedAsset, reservedAmount, "order_reserve", `order:${Date.now()}`);
      const { rows: inserted } = await client.query(
        `INSERT INTO orders (user_id, pair, side, order_type, price, amount, filled, status, reserved_amount, reserved_asset)
         VALUES ($1,$2,$3,$4,$5,$6,0,'open',$7,$8) RETURNING *`,
        [user.id, pair, side, orderType, Number.isFinite(price) && price > 0 ? price : null, amount, reservedAmount, reservedAsset],
      );
      let order = inserted[0];
      const book: BookOrder[] = resting.map((o: any) => ({ id: o.id, userId: o.user_id, side: o.side, price: Number(o.price), amount: Number(o.amount), filled: Number(o.filled) }));
      // Match incoming against the book using its reservation price as the limit.
      const matchLimit = orderType === "market" ? reservePrice : price;
      const { fills, remaining } = matchOrderBook(
        { id: order.id, userId: user.id, side: side as any, price: matchLimit, amount },
        book,
      );
      const fillState = new Map<string, { amount: number; filled: number; price: number; userId: string; side: string }>(
        (resting as any[]).map((o) => [o.id, { amount: Number(o.amount), filled: Number(o.filled), price: Number(o.price), userId: o.user_id, side: o.side }]),
      );
      let filledSoFar = 0;
      let quoteSpentByTaker = 0;
      for (const fill of fills) {
        const maker = fillState.get(fill.makerOrderId);
        if (!maker) continue;
        if (side === "buy") {
          // taker buys base, pays quote; maker sells base
          await client.query(`UPDATE defi_ledger_accounts SET locked=GREATEST(0, locked-$3), available=available+$4, updated_at=NOW() WHERE user_id=$1 AND asset=$2`, [user.id, quoteAsset, fill.quoteAmount.toFixed(18), 0]);
          await client.query(`UPDATE defi_ledger_accounts SET available=available+$3, updated_at=NOW() WHERE user_id=$1 AND asset=$2`, [user.id, baseAsset, fill.amount.toFixed(18)]);
          await client.query(`UPDATE defi_ledger_accounts SET locked=GREATEST(0, locked-$3), available=available+$4, updated_at=NOW() WHERE user_id=$1 AND asset=$2`, [maker.userId, baseAsset, fill.amount.toFixed(18), 0]);
          await client.query(`UPDATE defi_ledger_accounts SET available=available+$3, updated_at=NOW() WHERE user_id=$1 AND asset=$2`, [maker.userId, quoteAsset, fill.quoteAmount.toFixed(18)]);
          quoteSpentByTaker += fill.quoteAmount;
        } else {
          // taker sells base, receives quote; maker buys base with reserved quote
          await client.query(`UPDATE defi_ledger_accounts SET locked=GREATEST(0, locked-$3), available=available+$4, updated_at=NOW() WHERE user_id=$1 AND asset=$2`, [user.id, baseAsset, fill.amount.toFixed(18), 0]);
          await client.query(`UPDATE defi_ledger_accounts SET available=available+$3, updated_at=NOW() WHERE user_id=$1 AND asset=$2`, [user.id, quoteAsset, fill.quoteAmount.toFixed(18)]);
          await client.query(`UPDATE defi_ledger_accounts SET locked=GREATEST(0, locked-$3), available=available+$4, updated_at=NOW() WHERE user_id=$1 AND asset=$2`, [maker.userId, quoteAsset, fill.quoteAmount.toFixed(18), 0]);
          await client.query(`UPDATE defi_ledger_accounts SET available=available+$3, updated_at=NOW() WHERE user_id=$1 AND asset=$2`, [maker.userId, baseAsset, fill.amount.toFixed(18)]);
        }
        await client.query(
          `INSERT INTO defi_order_fills (pair, maker_order_id, taker_order_id, maker_user_id, taker_user_id, price, amount, quote_amount)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [pair, fill.makerOrderId, order.id, fill.makerUserId, fill.takerUserId, fill.price, fill.amount, fill.quoteAmount],
        );
        const makerFilled = maker.filled + fill.amount;
        const makerStatus = makerFilled >= maker.amount - 1e-9 ? "filled" : "partial";
        await client.query(`UPDATE orders SET filled=$1, status=$2, avg_fill_price=CASE WHEN filled+$1 > 0 THEN ((COALESCE(avg_fill_price,0)*filled)+$3*$1)/(filled+$1) ELSE $3 END, reserved_amount=GREATEST(0, reserved_amount - $4) WHERE id=$5`,
          [fill.amount, makerStatus, fill.price, side === "buy" ? fill.amount : fill.quoteAmount, fill.makerOrderId],
        );
        if (side === "buy") {
          await client.query(`UPDATE orders SET reserved_amount=GREATEST(0, reserved_amount - $1) WHERE id=$2`, [fill.amount * reservePrice, order.id]);
        } else {
          await client.query(`UPDATE orders SET reserved_amount=GREATEST(0, reserved_amount - $1) WHERE id=$2`, [fill.amount, order.id]);
        }
        filledSoFar += fill.amount;
      }
      // Release any reservation not consumed by fills or the order's final state.
      if (side === "buy" && orderType !== "market") {
        const excess = Math.max(0, reservePrice * filledSoFar - quoteSpentByTaker);
        if (excess > 1e-12) {
          await client.query(`UPDATE defi_ledger_accounts SET locked=GREATEST(0, locked-$3), available=available+$3, updated_at=NOW() WHERE user_id=$1 AND asset=$2`, [user.id, quoteAsset, excess.toFixed(18)]);
          await client.query(`UPDATE orders SET reserved_amount=GREATEST(0, reserved_amount - $1) WHERE id=$2`, [excess, order.id]);
        }
      }
      const status = filledSoFar >= amount - 1e-9 ? "filled" : filledSoFar > 0 ? "partial" : "open";
      const avgFill = filledSoFar > 0 ? fills.reduce((sum, f) => sum + f.price * f.amount, 0) / filledSoFar : 0;
      const { rows: finalRows } = await client.query(
        `UPDATE orders SET filled=$1, status=$2, avg_fill_price=$3 WHERE id=$4 RETURNING *`,
        [filledSoFar, status, avgFill, order.id],
      );
      await client.query("COMMIT");
      res.json({ ...orderResponse(finalRows[0]), fills });
    } catch (error: any) {
      await client.query("ROLLBACK").catch(() => {});
      res.status(400).json({ error: error?.message ?? "Order could not be placed." });
    } finally { client.release(); }
  });

  app.delete("/api/orders/:id", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    const client = await pgPool.connect();
    try {
      const user = req.user as any;
      await client.query("BEGIN");
      const { rows } = await client.query(`SELECT * FROM orders WHERE id=$1 AND user_id=$2 FOR UPDATE`, [req.params.id, user.id]);
      const order = rows[0];
      if (!order) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Order not found." }); }
      if (!["open", "partial"].includes(order.status)) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Only open or partially filled orders can be cancelled." }); }
      const remainingReserved = Number(order.reserved_amount ?? 0);
      if (remainingReserved > 0 && order.reserved_asset) {
        await client.query(`UPDATE defi_ledger_accounts SET locked=GREATEST(0, locked-$3), available=available+$3, updated_at=NOW() WHERE user_id=$1 AND asset=$2`, [user.id, order.reserved_asset, remainingReserved.toFixed(18)]);
      }
      const updated = await client.query(`UPDATE orders SET status='cancelled', reserved_amount=0 WHERE id=$1 RETURNING *`, [order.id]);
      await client.query("COMMIT");
      res.json(orderResponse(updated.rows[0]));
    } catch (error: any) {
      await client.query("ROLLBACK").catch(() => {});
      res.status(400).json({ error: error?.message ?? "Order cancellation failed." });
    } finally { client.release(); }
  });

  app.get("/api/orderbook/depth", async (req: any, res: any) => {
    await ensureSchema();
    const pair = String(req.query?.pair ?? "GYDS/USDT").toUpperCase();
    const { rows } = await pgPool.query(
      `SELECT side, price, amount, filled FROM orders WHERE pair=$1 AND status IN ('open','partial') AND price IS NOT NULL ORDER BY created_at ASC`,
      [pair],
    ).catch(() => ({ rows: [] }));
    const aggregate = (side: "buy" | "sell") => {
      const levels = new Map<number, number>();
      for (const order of rows as any[]) {
        if (order.side !== side) continue;
        const remaining = Number(order.amount) - Number(order.filled);
        if (!(remaining > 0)) continue;
        const price = Number(order.price);
        levels.set(price, (levels.get(price) ?? 0) + remaining);
      }
      const sorted = Array.from(levels.entries()).sort((a, b) => side === "buy" ? b[0] - a[0] : a[0] - b[0]);
      let cumulative = 0;
      return sorted.map(([price, volume]) => { cumulative += volume; return { price, volume, cumulative }; });
    };
    const trades = await pgPool.query(`SELECT price, amount, created_at FROM defi_order_fills WHERE pair=$1 ORDER BY created_at DESC LIMIT 20`, [pair]).catch(() => ({ rows: [] }));
    res.json({ pair, bids: aggregate("buy"), asks: aggregate("sell"), trades: trades.rows });
  });

  function orderResponse(row: any) {
    const amount = Number(row.amount);
    const filled = Number(row.filled);
    return {
      ...row,
      price: row.price == null ? null : Number(row.price),
      stop_price: row.stop_price == null ? null : Number(row.stop_price),
      amount,
      filled,
      filled_amount: filled,
      avg_fill_price: Number(row.avg_fill_price ?? 0),
      orderType: row.order_type,
      order_type: row.order_type,
      createdAt: row.created_at,
      created_at: row.created_at,
      reserved_amount: Number(row.reserved_amount ?? 0),
    };
  }

  // ── Bridge: source proofs, trusted relayer confirmation, destination tracking
  app.post("/api/bridge/transfer", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    try {
      const user = req.user as any;
      const fromChain = String(req.body?.fromChain ?? "").trim().toLowerCase();
      const toChain = String(req.body?.toChain ?? "").trim().toLowerCase();
      const fromToken = String(req.body?.fromToken ?? "").trim().slice(0, 24);
      const toToken = String(req.body?.toToken ?? "GYDS").trim().slice(0, 24);
      const amount = parsePositive(req.body?.amount);
      const sourceAddress = String(req.body?.sourceAddress ?? "").trim();
      const destinationAddress = String(req.body?.destinationAddress ?? "").trim();
      const sourceTxHash = String(req.body?.sourceTxHash ?? req.body?.txHash ?? "").trim();
      if (!fromChain || !toChain || toChain !== "gyds" || !fromToken || !amount) return res.status(400).json({ error: "fromChain, toChain=gyds, fromToken and a positive amount are required." });
      if (fromChain === "gyds") return res.status(400).json({ error: "Source chain must be external." });
      if (!sourceTxHash || !isTxHash(sourceTxHash)) return res.status(400).json({ error: "A confirmed source-chain deposit transaction hash (sourceTxHash) is required before a bridge request can be created." });
      if (!destinationAddress || destinationAddress.length > 255) return res.status(400).json({ error: "destinationAddress is required." });
      const fee = fromToken.toUpperCase() === "GYDS" ? amount * 0.005 : Number(req.body?.fee ?? 0);
      if (!Number.isFinite(fee) || fee < 0 || fee >= amount) return res.status(400).json({ error: "Invalid bridge fee." });
      const transfer = await pgPool.query(
        `INSERT INTO bridge_transfers (user_id, from_chain, to_chain, token, amount, fee, status, tx_hash, source_tx_hash, source_confirmations, required_confirmations)
         VALUES ($1,$2,$3,$4,$5,$6,'pending_source_proof',$7,$7,0,$8) RETURNING *`,
        [user.id, fromChain.slice(0, 80), "gyds", fromToken, amount, fee, sourceTxHash, Number(req.body?.requiredConfirmations ?? 12)],
      );
      res.status(202).json({ ...transfer.rows[0], relayerConfigured: Boolean(cfg("BRIDGE_RELAYER_WEBHOOK_URL") || cfg("BRIDGE_RELAYER_SECRET")), sourceAddress, destinationAddress });
    } catch (error: any) {
      res.status(400).json({ error: error?.message ?? "Bridge transfer could not be created." });
    }
  });

  app.patch("/api/bridge/transfer/:id", requireAuth, (_req: any, res: any) => {
    res.status(403).json({ error: "Bridge completion must be confirmed by the trusted relayer endpoint." });
  });

  app.post("/api/bridge/relayer/confirm", async (req: any, res: any) => {
    await ensureSchema();
    const expectedSecret = cfg("BRIDGE_RELAYER_SECRET");
    if (!expectedSecret) return res.status(503).json({ error: "Bridge relayer confirmation is not configured." });
    const provided = String(req.headers["x-bridge-relayer-secret"] ?? "");
    const a = Buffer.from(provided); const b = Buffer.from(expectedSecret);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: "Unauthorized relayer." });
    try {
      const { transferId, sourceConfirmations, requiredConfirmations, sourceTxHash, destinationTxHash, relayerNonce } = req.body ?? {};
      if (!transferId || !isTxHash(destinationTxHash) || !relayerNonce) return res.status(400).json({ error: "transferId, destinationTxHash and relayerNonce are required." });
      const confirmations = Number(sourceConfirmations ?? 0);
      const required = Number(requiredConfirmations ?? 0);
      if (!Number.isInteger(confirmations) || !Number.isInteger(required) || required < 1 || confirmations < required) return res.status(400).json({ error: "Insufficient source-chain confirmations." });
      const { rows } = await pgPool.query(`SELECT * FROM bridge_transfers WHERE id=$1`, [transferId]);
      const transfer = rows[0];
      if (!transfer) return res.status(404).json({ error: "Bridge transfer not found." });
      if (!transfer.source_tx_hash || String(sourceTxHash ?? transfer.source_tx_hash).toLowerCase() !== String(transfer.source_tx_hash).toLowerCase()) return res.status(400).json({ error: "sourceTxHash does not match the registered deposit." });
      if (transfer.status === "completed" && transfer.destination_tx_hash === destinationTxHash.toLowerCase()) return res.json(transfer);
      if (transfer.status === "completed") return res.status(409).json({ error: "Transfer is already completed with a different destination transaction." });
      const duplicate = await pgPool.query(`SELECT id FROM bridge_transfers WHERE relayer_nonce=$1 AND id<>$2 LIMIT 1`, [relayerNonce, transferId]);
      if (duplicate.rows[0]) return res.status(409).json({ error: "Relayer nonce was already used." });
      const updated = await pgPool.query(
        `UPDATE bridge_transfers SET status='completed', source_confirmations=$1, required_confirmations=$2, destination_tx_hash=$3, relayer_tx_hash=$3, relayer_nonce=$4, completed_at=NOW(), bridge_tx_hash=$3, tx_hash=COALESCE(tx_hash, source_tx_hash) WHERE id=$5 RETURNING *`,
        [confirmations, required, destinationTxHash.toLowerCase(), String(relayerNonce), transferId],
      );
      res.json(updated.rows[0]);
    } catch (error: any) {
      res.status(400).json({ error: error?.message ?? "Bridge confirmation failed." });
    }
  });

  // ── Launchpad: escrowed contributions, allocation, distribution claims ────
  app.get("/api/token-launches/:id/contributions", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    const user = req.user as any;
    const { rows } = await pgPool.query(`SELECT * FROM token_launch_contributions WHERE launch_id=$1 AND user_id=$2 ORDER BY created_at DESC`, [req.params.id, user.id]);
    res.json(rows);
  });

  app.post("/api/token-launches/:id/contribute", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    const client = await pgPool.connect();
    try {
      const user = req.user as any;
      const amount = parsePositive(req.body?.amount);
      if (!amount) return res.status(400).json({ error: "amount must be positive." });
      const wallet = await resolveWallet(client, user.id, req.body?.walletAddress);
      if (!wallet) return res.status(400).json({ error: "Link a wallet before contributing." });
      await client.query("BEGIN");
      const { rows } = await client.query(`SELECT * FROM token_launches WHERE id=$1 FOR UPDATE`, [req.params.id]);
      const launch = rows[0];
      if (!launch) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Launch not found." }); }
      if (!["pending", "active"].includes(launch.status)) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Launch is not open for contributions." }); }
      if (launch.ends_at && new Date(launch.ends_at).getTime() <= Date.now()) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Launch contribution window has ended." }); }
      const target = Number(launch.target_raise ?? 0);
      if (target > 0 && Number(launch.raised_amount) + amount > target + 1e-9) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Contribution exceeds the remaining launch target." }); }
      await lockFromAvailable(client, user.id, "GYDS", amount, "launch_escrow", `launch:${launch.id}:${Date.now()}`);
      const existing = await client.query(`SELECT id FROM token_launch_contributions WHERE launch_id=$1 AND user_id=$2`, [launch.id, user.id]);
      if (existing.rows[0]) {
        await client.query(`UPDATE token_launch_contributions SET amount=amount+$1, status='escrowed' WHERE id=$2`, [amount, existing.rows[0].id]);
      } else {
        await client.query(`INSERT INTO token_launch_contributions (launch_id, user_id, wallet_address, amount) VALUES ($1,$2,$3,$4)`, [launch.id, user.id, wallet, amount]);
      }
      await client.query(`UPDATE token_launches SET raised_amount=raised_amount+$1, participants = participants + $2 WHERE id=$3`, [amount, existing.rows[0] ? 0 : 1, launch.id]);
      await client.query("COMMIT");
      res.json({ ok: true, launchId: launch.id, amount });
    } catch (error: any) {
      await client.query("ROLLBACK").catch(() => {});
      res.status(400).json({ error: error?.message ?? "Contribution could not be escrowed." });
    } finally { client.release(); }
  });

  app.post("/api/token-launches/:id/finalize", requireAdmin, async (req: any, res: any) => {
    await ensureSchema();
    const client = await pgPool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(`SELECT * FROM token_launches WHERE id=$1 FOR UPDATE`, [req.params.id]);
      const launch = rows[0];
      if (!launch) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Launch not found." }); }
      if (launch.finalized_at) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Launch is already finalized." }); }
      const raised = Number(launch.raised_amount);
      const target = Number(launch.target_raise);
      const contributions = await client.query(`SELECT * FROM token_launch_contributions WHERE launch_id=$1 AND status='escrowed' FOR UPDATE`, [launch.id]);
      if (target > 0 && raised < target) {
        for (const c of contributions.rows as any[]) {
          await releaseLocked(client, c.user_id, "GYDS", Number(c.amount), Number(c.amount), "launch_refund", `launch-refund:${c.id}`);
          await client.query(`UPDATE token_launch_contributions SET status='refunded', refunded_at=NOW() WHERE id=$1`, [c.id]);
        }
        await client.query(`UPDATE token_launches SET status='failed', finalized_at=NOW() WHERE id=$1`, [launch.id]);
        await client.query("COMMIT");
        return res.json({ ok: true, status: "failed", refunded: contributions.rows.length });
      }
      const saleSupply = Number(launch.sale_supply ?? 0);
      if (!(raised > 0) || !(saleSupply > 0)) { await client.query("ROLLBACK"); return res.status(400).json({ error: "sale_supply must be configured and the launch must have contributions." }); }
      for (const c of contributions.rows as any[]) {
        const allocation = calculateLaunchAllocation(Number(c.amount), raised, saleSupply);
        await client.query(`UPDATE token_launch_contributions SET status='allocated', token_amount=$1 WHERE id=$2`, [allocation.toFixed(18), c.id]);
        await client.query(`UPDATE defi_ledger_accounts SET locked=GREATEST(0, locked-$3), updated_at=NOW() WHERE user_id=$1 AND asset=$2`, [c.user_id, "GYDS", Number(c.amount).toFixed(18)]);
      }
      await client.query(`UPDATE token_launches SET status='funded', finalized_at=NOW() WHERE id=$1`, [launch.id]);
      await client.query("COMMIT");
      res.json({ ok: true, status: "funded", allocations: contributions.rows.length });
    } catch (error: any) {
      await client.query("ROLLBACK").catch(() => {});
      res.status(400).json({ error: error?.message ?? "Launch finalization failed." });
    } finally { client.release(); }
  });

  app.post("/api/token-launches/:id/claim", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    try {
      const user = req.user as any;
      const { rows } = await pgPool.query(
        `SELECT c.*, l.token_address, l.symbol FROM token_launch_contributions c JOIN token_launches l ON l.id=c.launch_id WHERE c.launch_id=$1 AND c.user_id=$2`,
        [req.params.id, user.id],
      );
      const contribution = rows[0];
      if (!contribution) return res.status(404).json({ error: "Contribution not found." });
      if (contribution.status !== "allocated") return res.status(400).json({ error: "Tokens are not claimable for this contribution yet." });
      const tokenAddress = normalizeAddress(contribution.token_address);
      const txHash = String(req.body?.distributionTxHash ?? req.body?.txHash ?? "").trim();
      if (!tokenAddress) return res.status(400).json({ error: "Launch token contract address is not configured." });
      if (!txHash) return res.status(400).json({ error: "The token distribution transaction hash is required." });
      await verifyAssetTransfer({ txHash, asset: contribution.symbol ?? "TOKEN", amount: Number(contribution.token_amount), to: contribution.wallet_address, tokenAddress });
      await pgPool.query(`UPDATE token_launch_contributions SET status='claimed', distribution_tx_hash=$1, claimed_at=NOW() WHERE id=$2`, [txHash, contribution.id]);
      res.json({ ok: true, claimed: true, txHash });
    } catch (error: any) {
      res.status(400).json({ error: error?.message ?? "Token distribution was not verified." });
    }
  });

  // Stablecoin mint/burn transaction builders (creator-owned contract calls)
  app.post("/api/stablecoins/:id/mint", requireAuth, async (req: any, res: any) => {
    await ensureSchema();
    const user = req.user as any;
    try {
      const { rows } = await pgPool.query(`SELECT * FROM user_stablecoins WHERE id=$1`, [req.params.id]);
      const coin = rows[0];
      if (!coin || coin.status !== "active" || !coin.is_approved || !isAddress(coin.address)) return res.status(404).json({ error: "Stablecoin is not deployed and approved." });
      const owner = (coin.creator_id ?? coin.creatorId) === user.id || user._isAdmin || user._isFounder;
      if (!owner) return res.status(403).json({ error: "Only the stablecoin owner can mint." });
      const amount = parsePositive(req.body?.amount);
      const recipient = normalizeAddress(req.body?.to ?? req.body?.recipient) ?? (await resolveWallet(pgPool as any, user.id, null));
      if (!amount || !recipient) return res.status(400).json({ error: "Positive amount and a recipient address are required." });
      const decimals = Number(coin.decimals ?? 18);
      const iface = new ethers.Interface(["function mint(address to, uint256 amount)"]);
      res.json({ to: coin.address, chainId: Number(cfg("GYDS_CHAIN_ID") || 198282), data: iface.encodeFunctionData("mint", [recipient, ethers.parseUnits(String(amount), decimals)]), value: "0" });
    } catch (error: any) {
      res.status(400).json({ error: error?.message ?? "Mint transaction could not be built." });
    }
  });
  app.post("/api/stablecoins/:id/burn", requireAuth, async (req: any, res: any) => {
    const user = req.user as any;
    try {
      const { rows } = await pgPool.query(`SELECT * FROM user_stablecoins WHERE id=$1`, [req.params.id]);
      const coin = rows[0];
      if (!coin || coin.status !== "active" || !isAddress(coin.address)) return res.status(404).json({ error: "Stablecoin is not deployed." });
      const amount = parsePositive(req.body?.amount);
      if (!amount) return res.status(400).json({ error: "amount must be positive." });
      const decimals = Number(coin.decimals ?? 18);
      const iface = new ethers.Interface(["function burn(uint256 amount)"]);
      res.json({ to: coin.address, chainId: Number(cfg("GYDS_CHAIN_ID") || 198282), data: iface.encodeFunctionData("burn", [ethers.parseUnits(String(amount), decimals)]), value: "0", caller: user.id });
    } catch (error: any) {
      res.status(400).json({ error: error?.message ?? "Burn transaction could not be built." });
    }
  });
}
