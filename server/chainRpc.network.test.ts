import { afterEach, describe, expect, it, vi } from "vitest";
import {
  callGydsRpcForNetwork,
  ConfiguredRpcUnavailableError,
  normalizeGydsNetwork,
} from "./chainRpc";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function clearRpcEnvironment() {
  vi.stubEnv("GYDS_LOCAL_RPC_URL", "");
  vi.stubEnv("GYDS_RPC_URL", "");
  vi.stubEnv("GYDS_RPC_BACKUP_URLS", "");
  vi.stubEnv("GYDS_TESTNET_RPC_URL", "");
  vi.stubEnv("GYDS_TESTNET_RPC_BACKUP_URLS", "");
  vi.stubEnv("GYDS_DEVNET_RPC_URL", "");
}

function stubRpcFetch(
  responseFor: (url: string, method: string) => unknown,
) {
  const requests: Array<{ url: string; method: string }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => {
    const request = JSON.parse(init.body);
    requests.push({ url: String(url), method: request.method });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        jsonrpc: "2.0",
        id: request.id,
        result: responseFor(String(url), request.method),
      }),
    };
  }));
  return requests;
}

describe("network-scoped configured RPC", () => {
  it("fails explicitly when the selected network has no configured RPC", async () => {
    clearRpcEnvironment();
    const requests = stubRpcFetch(() => "0x1");

    await expect(callGydsRpcForNetwork("mainnet", "eth_blockNumber"))
      .rejects.toBeInstanceOf(ConfiguredRpcUnavailableError);
    expect(requests).toHaveLength(0);
  });

  it("uses only the selected network's endpoint and checks its chain ID", async () => {
    clearRpcEnvironment();
    vi.stubEnv("GYDS_RPC_URL", "https://mainnet.example");
    vi.stubEnv("GYDS_TESTNET_RPC_URL", "https://testnet.example");
    const requests = stubRpcFetch((_url, method) => {
      if (method === "eth_chainId") return "0x30689";
      if (method === "web3_clientVersion") return "Geth/v1.14.0";
      if (method === "eth_blockNumber") return "0x2a";
      return null;
    });

    await expect(callGydsRpcForNetwork("testnet", "eth_blockNumber")).resolves.toMatchObject({
      result: "0x2a",
      endpoint: "https://testnet.example",
      chainId: 198281,
    });
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((request) => request.url === "https://testnet.example")).toBe(true);
  });

  it("rejects RPCs that report a different chain ID", async () => {
    clearRpcEnvironment();
    vi.stubEnv("GYDS_RPC_URL", "https://wrong-chain.example");
    const requests = stubRpcFetch((_url, method) => (
      method === "eth_chainId" ? "0x1" : "Geth/v1.14.0"
    ));

    await expect(callGydsRpcForNetwork("mainnet", "eth_blockNumber"))
      .rejects.toBeInstanceOf(ConfiguredRpcUnavailableError);
    expect(requests.some((request) => request.method === "eth_blockNumber")).toBe(false);
  });

  it("rejects the localhost test-node simulator before returning chain data", async () => {
    clearRpcEnvironment();
    vi.stubEnv("GYDS_LOCAL_RPC_URL", "http://127.0.0.1:8547");
    const requests = stubRpcFetch((_url, method) => {
      if (method === "eth_chainId") return "0x3068a";
      if (method === "web3_clientVersion") return "GYDSchain/mainnet/rpc/v1.0.0";
      if (method === "eth_syncing") return false;
      if (method === "net_peerCount") return "0x1";
      if (method === "eth_blockNumber") return "0x2a";
      return "0x2a";
    });

    await expect(callGydsRpcForNetwork("mainnet", "eth_getBlockByNumber", ["0x2a", false]))
      .rejects.toBeInstanceOf(ConfiguredRpcUnavailableError);
    expect(requests.some((request) => request.method === "eth_getBlockByNumber")).toBe(false);
  });

  it("rejects invalid network names instead of selecting a fallback", () => {
    expect(normalizeGydsNetwork("toString")).toBeNull();
    expect(normalizeGydsNetwork("mainnet")).toBe("mainnet");
  });
});
