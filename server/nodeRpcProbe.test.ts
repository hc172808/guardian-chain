import { afterEach, describe, expect, it, vi } from "vitest";
import { buildNodeRpcUrl, isLoopbackNodeHost, normalizeNodeHost, probeNodeRpc } from "./nodeRpcProbe";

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
});
