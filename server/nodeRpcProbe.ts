export interface NodeRpcProbeResult {
  rpcUrl: string;
  online: boolean;
  blockHeight?: number;
  latencyMs: number;
  error?: string;
}

export function normalizeNodeHost(host: string): string {
  const normalizedHost = host.trim().replace(/^\[|\]$/g, "");
  if (normalizedHost === "0.0.0.0" || normalizedHost === "::" || normalizedHost === "0:0:0:0:0:0:0:0") {
    return "127.0.0.1";
  }
  return normalizedHost;
}

export function isLoopbackNodeHost(host: string): boolean {
  const normalizedHost = normalizeNodeHost(host).toLowerCase();
  return normalizedHost === "127.0.0.1" || normalizedHost === "localhost" || normalizedHost === "::1";
}

export function buildNodeRpcUrl(host: string, port: number): string {
  const normalizedHost = normalizeNodeHost(host);
  const authorityHost = normalizedHost.includes(":") ? `[${normalizedHost}]` : normalizedHost;
  return `http://${authorityHost}:${port}`;
}

export async function probeNodeRpc(rpcUrl: string, timeoutMs = 5_000): Promise<NodeRpcProbeResult> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const result = (online: boolean, extra: Partial<NodeRpcProbeResult> = {}): NodeRpcProbeResult => ({
    rpcUrl,
    online,
    latencyMs: Math.max(0, Date.now() - startedAt),
    ...extra,
  });

  try {
    const response = await fetch(rpcUrl, {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "eth_blockNumber", params: [], id: 1 }),
    });
    if (!response.ok) return result(false, { error: `Node returned HTTP ${response.status}.` });

    let payload: any;
    try {
      payload = await response.json();
    } catch {
      return result(false, { error: "Node returned invalid JSON instead of a JSON-RPC response." });
    }

    if (payload?.error) {
      const message = typeof payload.error.message === "string" ? payload.error.message.slice(0, 200) : "RPC request failed.";
      return result(false, { error: `JSON-RPC error: ${message}` });
    }

    const blockHex = payload?.result;
    if (typeof blockHex !== "string" || !/^0x[0-9a-f]+$/i.test(blockHex)) {
      return result(false, { error: "Node did not return a valid eth_blockNumber result." });
    }

    const blockHeight = Number.parseInt(blockHex.slice(2), 16);
    if (!Number.isSafeInteger(blockHeight) || blockHeight < 0) {
      return result(false, { error: "Node returned an invalid block height." });
    }
    return result(true, { blockHeight });
  } catch (error: any) {
    const message = error?.name === "AbortError"
      ? `Timed out after ${Math.ceil(timeoutMs / 1000)} seconds.`
      : String(error?.message ?? "Could not connect to the node.").slice(0, 200);
    return result(false, { error: message });
  } finally {
    clearTimeout(timer);
  }
}
