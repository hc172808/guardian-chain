import { Transaction, keccak256 } from "ethers";
import {
  broadcastRawTransactionForNetwork,
  callGydsRpcAtEndpoint,
  callGydsRpcForNetwork,
  GYDS_CHAIN_IDS,
  type GydsNetwork,
} from "./chainRpc";

const TX_HASH_PATTERN = /^0x[a-f0-9]{64}$/i;
const MAX_SIGNED_TRANSACTION_BYTES = 128 * 1024;

export class InvalidPublicChainApiRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidPublicChainApiRequestError";
  }
}

export interface PublicChainRpc {
  call(
    network: GydsNetwork,
    method: string,
    params?: any[],
  ): Promise<{ result: any; endpoint: string; chainId: number }>;
  callAt(endpoint: string, method: string, params?: any[]): Promise<any>;
  broadcast(
    network: GydsNetwork,
    rawTransaction: string,
  ): Promise<{ txHash: string; endpoint: string; chainId: number }>;
}

const configuredRpc: PublicChainRpc = {
  call: callGydsRpcForNetwork,
  callAt: callGydsRpcAtEndpoint,
  broadcast: broadcastRawTransactionForNetwork,
};

function parseRpcQuantity(value: unknown, field: string, optional = false): number | null {
  if (optional && (value === undefined || value === null)) return null;
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) {
    throw new Error(`RPC returned an invalid ${field}.`);
  }
  const quantity = BigInt(value);
  if (quantity > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`RPC returned an out-of-range ${field}.`);
  }
  return Number(quantity);
}

export async function getPublicBlockByHeight(
  height: number,
  network: GydsNetwork,
  rpc: PublicChainRpc = configuredRpc,
) {
  const { result: block, chainId } = await rpc.call(
    network,
    "eth_getBlockByNumber",
    [`0x${height.toString(16)}`, false],
  );
  if (block === null) return null;
  if (!block || typeof block !== "object") throw new Error("RPC returned an invalid block.");

  const actualHeight = parseRpcQuantity(block.number, "block number");
  const timestampSeconds = parseRpcQuantity(block.timestamp, "block timestamp")!;
  if (actualHeight !== height) throw new Error("RPC returned a different block height.");
  if (typeof block.hash !== "string" || !TX_HASH_PATTERN.test(block.hash)) {
    throw new Error("RPC returned an invalid block hash.");
  }
  if (typeof block.parentHash !== "string" || !TX_HASH_PATTERN.test(block.parentHash)) {
    throw new Error("RPC returned an invalid parent block hash.");
  }
  if (!Array.isArray(block.transactions)) throw new Error("RPC returned an invalid block transaction list.");

  const transactions = block.transactions.map((transaction: any) => (
    typeof transaction === "string" ? transaction : transaction?.hash
  ));
  if (transactions.some((hash: unknown) => typeof hash !== "string" || !TX_HASH_PATTERN.test(hash))) {
    throw new Error("RPC returned an invalid transaction hash in the block.");
  }

  const timestampMs = timestampSeconds * 1000;
  if (!Number.isSafeInteger(timestampMs)) throw new Error("RPC returned an out-of-range block timestamp.");

  return {
    height: actualHeight,
    hash: block.hash,
    parent_hash: block.parentHash,
    timestamp: new Date(timestampMs).toISOString(),
    tx_count: transactions.length,
    transactions,
    validator: block.miner ?? block.author ?? null,
    gas_used: parseRpcQuantity(block.gasUsed, "gas used"),
    gas_limit: parseRpcQuantity(block.gasLimit, "gas limit"),
    size_bytes: parseRpcQuantity(block.size, "block size", true),
    chain_id: chainId,
  };
}

export async function getPublicTransactionByHash(
  hash: string,
  network: GydsNetwork,
  rpc: PublicChainRpc = configuredRpc,
) {
  if (!TX_HASH_PATTERN.test(hash)) {
    throw new InvalidPublicChainApiRequestError("hash must be a 32-byte transaction hash.");
  }
  const normalizedHash = hash.toLowerCase();
  const lookup = await rpc.call(network, "eth_getTransactionByHash", [normalizedHash]);
  const transaction = lookup.result;
  if (transaction === null) return null;
  if (!transaction || typeof transaction !== "object" ||
    typeof transaction.hash !== "string" ||
    transaction.hash.toLowerCase() !== normalizedHash) {
    throw new Error("RPC returned an invalid transaction.");
  }

  const receipt = await rpc.callAt(
    lookup.endpoint,
    "eth_getTransactionReceipt",
    [normalizedHash],
  );

  let status: "pending" | "confirmed" | "failed" = "pending";
  let blockHeight: number | null = null;
  if (receipt !== null) {
    if (!receipt || typeof receipt !== "object") throw new Error("RPC returned an invalid transaction receipt.");
    blockHeight = parseRpcQuantity(receipt.blockNumber, "receipt block number", true);
    if (blockHeight !== null) {
      const receiptStatus = parseRpcQuantity(receipt.status, "receipt status", true);
      if (receiptStatus !== null && receiptStatus !== 0 && receiptStatus !== 1) {
        throw new Error("RPC returned an unsupported transaction receipt status.");
      }
      status = receiptStatus === 0 ? "failed" : "confirmed";
    }
  }

  return {
    tx_hash: transaction.hash,
    network,
    chain_id: lookup.chainId,
    status,
    block_height: blockHeight,
    transaction,
    receipt,
  };
}

export async function submitSignedTransaction(
  rawTransaction: unknown,
  network: GydsNetwork,
  rpc: PublicChainRpc = configuredRpc,
) {
  if (typeof rawTransaction !== "string") {
    throw new InvalidPublicChainApiRequestError("signed_tx must be a serialized signed transaction.");
  }
  const signedTransaction = rawTransaction.trim();
  if (signedTransaction.length > 2 + MAX_SIGNED_TRANSACTION_BYTES * 2) {
    throw new InvalidPublicChainApiRequestError("signed_tx exceeds the maximum allowed size.");
  }
  if (!/^0x(?:[a-f0-9]{2})+$/i.test(signedTransaction)) {
    throw new InvalidPublicChainApiRequestError("signed_tx must be 0x-prefixed even-length hex data.");
  }

  let parsed: Transaction;
  try {
    parsed = Transaction.from(signedTransaction);
  } catch {
    throw new InvalidPublicChainApiRequestError("signed_tx is not a valid serialized transaction.");
  }
  if (!parsed.signature || !parsed.from) {
    throw new InvalidPublicChainApiRequestError("signed_tx must include a valid transaction signature.");
  }
  if (parsed.chainId !== BigInt(GYDS_CHAIN_IDS[network])) {
    throw new InvalidPublicChainApiRequestError(
      `signed_tx is for chain ${parsed.chainId}; the selected network requires chain ${GYDS_CHAIN_IDS[network]}.`,
    );
  }

  const expectedHash = keccak256(signedTransaction).toLowerCase();
  const broadcast = await rpc.broadcast(network, signedTransaction);
  if (broadcast.chainId !== GYDS_CHAIN_IDS[network] ||
    typeof broadcast.txHash !== "string" ||
    !TX_HASH_PATTERN.test(broadcast.txHash) ||
    broadcast.txHash.toLowerCase() !== expectedHash) {
    throw new Error("The configured RPC returned a transaction hash that does not match the signed transaction.");
  }

  return {
    tx_hash: broadcast.txHash,
    status: "pending" as const,
    network,
    chain_id: broadcast.chainId,
  };
}
