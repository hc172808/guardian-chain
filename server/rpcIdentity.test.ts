import { describe, expect, it } from "vitest";
import { buildRpcIdentityResponse } from "./rpcIdentity";

const mainnet = { chainId: 198282, chainIdHex: "0x3068a" };

describe("RPC network identity", () => {
  it("returns the configured EVM chain ID without upstream data", () => {
    expect(buildRpcIdentityResponse("eth_chainId", mainnet, 9)).toEqual({
      jsonrpc: "2.0",
      id: 9,
      result: "0x3068a",
    });
  });

  it("returns the configured decimal network version", () => {
    expect(buildRpcIdentityResponse("net_version", mainnet, 10)).toEqual({
      jsonrpc: "2.0",
      id: 10,
      result: "198282",
    });
  });

  it("does not synthesize responses for live chain data methods", () => {
    expect(buildRpcIdentityResponse("eth_blockNumber", mainnet, 11)).toBeNull();
  });

  it("uses the default JSON-RPC id when the request omits it", () => {
    expect(buildRpcIdentityResponse("eth_chainId", mainnet, undefined)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: "0x3068a",
    });
  });
});
