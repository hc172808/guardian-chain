export interface NodeRpcProbeResult {
  rpcUrl: string;
  online: boolean;
  blockHeight?: number;
  latencyMs: number;
  error?: string;
  usedFallbackUrl?: string;
}

export interface ParsedNodeRpcTarget {
  rpcUrl: string;
  host: string;
  port: number;
  protocol: "http:" | "https:";
}

export interface NodeRpcTargetShape {
  rpcUrl?: string | null;
  rpc_url?: string | null;
  ipAddress?: string | null;
  ip_address?: string | null;
  hostname?: string | null;
  rpcPort?: number | string | null;
  rpc_port?: number | string | null;
}

export function normalizeNodeHost(host: string): string {
  const normalizedHost = host.trim().replace(/^\[|\]$/g, "");
  if (normalizedHost === "0.0.0.0" || normalizedHost === "::" || normalizedHost === "0:0:0:0:0:0:0:0") {
    return "127.0.0.1";
  }
  return normalizedHost;
}

export function isLoopbackNodeHost(host: string): boolean {
  const normalized = normalizeNodeHost(host).toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

export function buildNodeRpcUrl(host: string, port: number): string {
  const normalizedHost = normalizeNodeHost(host);
  const authorityHost = normalizedHost.includes(":") ? `[${normalizedHost}]` : normalizedHost;
  return `http://${authorityHost}:${port}`;
}

/**
 * Normalize a stored/configured RPC endpoint into a single http(s) URL.
 * Accepts a bare host (with optional :port), or an explicit http(s) URL with a
 * path such as https://rpc.example.com/api.
 */
export function normalizeNodeRpcUrl(hostValue: unknown, portValue: unknown, defaultPort: number): string | null {
  if (typeof hostValue !== "string" || !hostValue.trim()) return null;
  const host = hostValue.trim();
  const hasScheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(host);
  const rawUrl = hasScheme
    ? host
    : `http://${host.match(/:/g)?.length && host.match(/:/g)!.length > 1 && !host.startsWith("[") ? `[${host}]` : host}`;

  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    if (!hasScheme) {
      if (!url.port) {
        const parsedPort = Number(portValue);
        const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65_535
          ? parsedPort
          : defaultPort;
        url.port = String(port);
      } else if (url.port === "443") {
        // Host:443 without an explicit scheme is an HTTPS reverse proxy.
        url.protocol = "https:";
      }
    }
    url.search = "";
    url.hash = "";
    return url.pathname === "/"
      ? `${url.origin}/`
      : url.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/**
 * Parse a user-entered node RPC address (full URL or host[:port]) for the
 * Add Node by URL form. Explicit URLs keep their scheme's default port
 * (80/443); bare host values default to the direct RPC port (8545).
 */
export function parseNodeRpcTarget(value: string, defaultPort = 8545): ParsedNodeRpcTarget | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || /\s/.test(trimmed)) return null;

  const hasScheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed);
  let candidate = trimmed;
  let schemeDefaultPort = false;
  if (!hasScheme) {
    const authority = trimmed.split("/")[0];
    const colonCount = (authority.match(/:/g) ?? []).length;
    if (colonCount > 1 && !authority.startsWith("[")) {
      candidate = `http://[${trimmed}]`;
    } else if (/:443$/.test(authority)) {
      candidate = `https://${trimmed}`;
      schemeDefaultPort = true;
    } else {
      candidate = `http://${trimmed}`;
    }
  }

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password || url.search || url.hash) return null;

  const host = normalizeNodeHost(url.hostname);
  if (!host) return null;

  let port: number;
  if (url.port) {
    port = Number.parseInt(url.port, 10);
  } else if (hasScheme || schemeDefaultPort) {
    port = url.protocol === "https:" ? 443 : 80;
  } else {
    port = defaultPort;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;

  const normalized = hasScheme
    ? normalizeNodeRpcUrl(candidate, null, defaultPort)
    : normalizeNodeRpcUrl(trimmed, port, defaultPort);
  if (!normalized) return null;

  return {
    rpcUrl: normalized,
    host,
    port,
    protocol: url.protocol as "http:" | "https:",
  };
}

/**
 * Resolve the JSON-RPC URL for a stored node row. Prefers an explicit rpc_url
 * (which preserves https:// and custom paths), falls back to host + rpc_port,
 * and treats port 443 as HTTPS.
 */
export function resolveNodeRpcUrl(node: NodeRpcTargetShape, defaultPort = 8545): string | null {
  const stored = String(node.rpcUrl ?? node.rpc_url ?? "").trim();
  if (stored) {
    const normalized = normalizeNodeRpcUrl(stored, null, defaultPort);
    if (normalized) return normalized;
  }

  const rawHost = String(node.ipAddress ?? node.ip_address ?? node.hostname ?? "").trim();
  if (!rawHost) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(rawHost)) {
    return normalizeNodeRpcUrl(rawHost, null, defaultPort);
  }

  const parsedPort = Number(node.rpcPort ?? node.rpc_port ?? defaultPort);
  const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65_535 ? parsedPort : defaultPort;
  if (port === 443) {
    return normalizeNodeRpcUrl(`https://${rawHost}`, null, 443) ?? buildNodeRpcUrl(rawHost, port);
  }
  return normalizeNodeRpcUrl(rawHost, port, defaultPort) ?? buildNodeRpcUrl(rawHost, port);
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
