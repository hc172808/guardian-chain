import { afterEach, describe, expect, it, vi } from "vitest";
import { buildNodeRpcUrl, isLoopbackNodeHost, normalizeNodeHost, normalizeNodeRpcUrl, parseNodeRpcTarget, probeNodeRpc, resolveNodeRpcUrl } from "./nodeRpcProbe";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("node RPC probe", () => {
  it("formats IPv4, hostname, and IPv6 endpoints", () => {
    expect(buildNodeRpcUrl("192.168.1.20", 8545)).toBe("http://192.168.1.20:8545");
    expect(buildNodeRpcUrl("node.local", 8545)).toBe("http://node.local:8545");
    expect(buildNodeRpcUrl("::1", 8545)).toBe("http://[::1]:8545");
    expect(buildNodeRpcUrl("0.0.0.0", 8545)).toBe("http://127.0.0.1:8545");
    expect(normalizeNodeHost("[::1]")).toBe("::1");
    expect(isLoopbackNodeHost("localhost")).toBe(true);
    expect(isLoopbackNodeHost("192.168.1.20")).toBe(false);
  });

  it("marks a node online only after a valid JSON-RPC block response", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ jsonrpc: "2.0", id: 1, result: "0x2a" }),
    })));

    await expect(probeNodeRpc("http://127.0.0.1:8545")).resolves.toMatchObject({
      online: true,
      blockHeight: 42,
    });
  });

  it("does not treat HTTP errors or JSON-RPC errors as an online node", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({}),
    })));
    await expect(probeNodeRpc("http://node.local:8545")).resolves.toMatchObject({
      online: false,
      error: "Node returned HTTP 503.",
    });

    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ error: { message: "method unavailable" } }),
    })));
    await expect(probeNodeRpc("http://node.local:8545")).resolves.toMatchObject({
      online: false,
      error: "JSON-RPC error: method unavailable",
    });
  });

  it("reports malformed responses and timeouts as offline", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ result: "latest" }),
    })));
    await expect(probeNodeRpc("http://node.local:8545")).resolves.toMatchObject({
      online: false,
      error: "Node did not return a valid eth_blockNumber result.",
    });

    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => new Promise((_, reject) => {
      init.signal?.addEventListener("abort", () => {
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      }, { once: true });
    })));
    await expect(probeNodeRpc("http://node.local:8545", 5)).resolves.toMatchObject({
      online: false,
      error: "Timed out after 1 seconds.",
    });
  });

  it("parses HTTPS, HTTP and bare host node URLs with the right default ports", () => {
    expect(parseNodeRpcTarget("https://rpc.example.com")).toEqual({
      rpcUrl: "https://rpc.example.com/",
      host: "rpc.example.com",
      port: 443,
      protocol: "https:",
    });
    expect(parseNodeRpcTarget("https://rpc.example.com/api")?.rpcUrl).toBe("https://rpc.example.com/api");
    expect(parseNodeRpcTarget("http://203.0.113.10:8545")).toMatchObject({ port: 8545, rpcUrl: "http://203.0.113.10:8545/" });
    expect(parseNodeRpcTarget("203.0.113.10")).toMatchObject({ port: 8545, rpcUrl: "http://203.0.113.10:8545/" });
    expect(parseNodeRpcTarget("rpc.example.com:443")).toMatchObject({ port: 443, protocol: "https:" });
    expect(parseNodeRpcTarget("http://203.0.113.10")).toMatchObject({ port: 80, rpcUrl: "http://203.0.113.10/" });
    expect(parseNodeRpcTarget("https://user:pass@rpc.example.com")).toBeNull();
    expect(parseNodeRpcTarget("ftp://rpc.example.com")).toBeNull();
  });

  it("resolves stored node rows to HTTPS when an rpc_url or port 443 is configured", () => {
    expect(resolveNodeRpcUrl({ rpc_url: "https://rpc.example.com", ip_address: "203.0.113.10", rpc_port: 8545 }))
      .toBe("https://rpc.example.com/");
    expect(resolveNodeRpcUrl({ ip_address: "203.0.113.10", rpc_port: 443 })).toBe("https://203.0.113.10/");
    expect(resolveNodeRpcUrl({ hostname: "127.0.0.1", rpc_port: 8545 })).toBe("http://127.0.0.1:8545/");
    expect(normalizeNodeRpcUrl("node.example", 8545, 8600)).toBe("http://node.example:8545/");
    expect(normalizeNodeRpcUrl("https://rpc.example/api", null, 8545)).toBe("https://rpc.example/api");
  });
});
