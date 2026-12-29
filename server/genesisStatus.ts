const RPC_TIMEOUT_MS = 2_500;

export { normalizeNodeRpcUrl } from "./nodeRpcProbe";

export interface GenesisRpcSnapshot {
  chainId: number;
  genesisHash: string;
  genesisTimestamp: number | null;
  initialSupplyWei: string | null;
}

export interface GenesisRpcDiagnosis {
  snapshot: GenesisRpcSnapshot | null;
  error?: string;
}

function parseRpcQuantity(value: unknown): number | null {
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) return null;
  try {
    const parsed = BigInt(value);
    return parsed <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(parsed) : null;
  } catch {
    return null;
  }
}

export async function diagnoseGenesisRpc(
  rpcUrl: string,
  expectedChainId: number,
  allocationAddresses: string[],
  fetcher: typeof fetch = fetch,
): Promise<GenesisRpcDiagnosis> {
  if (allocationAddresses.some((address) => !/^0x[0-9a-f]{40}$/i.test(address))) {
    return { snapshot: null, error: "A configured genesis allocation address is invalid." };
  }

  const rpc = async (method: string, params: unknown[] = []) => {
    const response = await fetcher(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`RPC request failed with status ${response.status}`);
    const payload = await response.json() as { result?: unknown; error?: { message?: string } };
    if (payload.error || !("result" in payload)) throw new Error(payload.error?.message ?? "Invalid JSON-RPC response");
    return payload.result;
  };

  try {
    const [chainIdValue, blockValue] = await Promise.all([
      rpc("eth_chainId"),
      rpc("eth_getBlockByNumber", ["0x0", false]),
    ]);
    const chainId = parseRpcQuantity(chainIdValue);
    if (chainId !== expectedChainId) {
      return { snapshot: null, error: `Chain ID mismatch: RPC returned ${chainId ?? "unknown"}, expected ${expectedChainId}.` };
    }
    if (!blockValue || typeof blockValue !== "object") {
      return { snapshot: null, error: "RPC did not return a block for eth_getBlockByNumber(\"0x0\")." };
    }

    const block = blockValue as { number?: unknown; hash?: unknown; timestamp?: unknown };
    const blockNumber = parseRpcQuantity(block.number);
    if (blockNumber !== 0) {
      return {
        snapshot: null,
        error: blockNumber === null
          ? "RPC returned a block without a valid number."
          : `eth_getBlockByNumber("0x0") returned block #${blockNumber} instead of genesis block #0. Update/rebuild the node software so it returns the requested block.`,
      };
    }
    if (typeof block.hash !== "string" || !/^0x[0-9a-f]{64}$/i.test(block.hash)) {
      return { snapshot: null, error: "Genesis block does not include a valid 32-byte hash." };
    }

    let initialSupplyWei: string | null = null;
    if (allocationAddresses.length > 0) {
      try {
        const balanceValues = await Promise.all(
          allocationAddresses.map((address) => rpc("eth_getBalance", [address, "0x0"])),
        );
        let totalWei = 0n;
        let validBalances = true;
        for (const balance of balanceValues) {
          if (typeof balance !== "string" || !/^0x[0-9a-f]+$/i.test(balance)) {
            validBalances = false;
            break;
          }
          totalWei += BigInt(balance);
        }
        if (validBalances) initialSupplyWei = totalWei.toString();
      } catch {
        // A balance endpoint failure must not hide the verified genesis hash/time.
      }
    }

    const timestamp = parseRpcQuantity(block.timestamp);
    return {
      snapshot: {
        chainId,
        genesisHash: block.hash,
        genesisTimestamp: timestamp,
        initialSupplyWei,
      },
    };
  } catch (error: any) {
    return {
      snapshot: null,
      error: String(error?.message ?? "RPC request failed.").slice(0, 220),
    };
  }
}

export async function readGenesisSnapshotFromRpc(
  rpcUrl: string,
  expectedChainId: number,
  allocationAddresses: string[],
  fetcher: typeof fetch = fetch,
): Promise<GenesisRpcSnapshot | null> {
  return (await diagnoseGenesisRpc(rpcUrl, expectedChainId, allocationAddresses, fetcher)).snapshot;
}
