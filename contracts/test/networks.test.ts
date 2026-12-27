import { expect } from "chai";
import {
  MAINNET_CONFIRM_VAR,
  assertBroadcastAllowed,
  assertChainMatches,
  getNetworkInfo,
} from "../scripts/lib/networks";

describe("deployment network guards", () => {
  it("maps each network to its chain ID", () => {
    expect(getNetworkInfo("gydschain").chainId).to.equal(198282n);
    expect(getNetworkInfo("gydstestnet").chainId).to.equal(198281n);
    expect(getNetworkInfo("sepolia").chainId).to.equal(11155111n);
  });

  it("keeps testnet and mainnet addresses in separate files", () => {
    expect(getNetworkInfo("gydstestnet").deploymentFile).to.equal("testnet");
    expect(getNetworkInfo("gydschain").deploymentFile).to.equal("mainnet");
    expect(getNetworkInfo("hardhat").deploymentFile).to.equal(null);
  });

  it("rejects unknown networks", () => {
    expect(() => getNetworkInfo("ethereum")).to.throw(/Unknown network/);
  });

  it("rejects an RPC that reports the wrong chain", () => {
    expect(() => assertChainMatches("gydstestnet", 198282n)).to.throw(/Refusing/);
    expect(() => assertChainMatches("gydschain", 198281n)).to.throw(/Refusing/);
    expect(assertChainMatches("gydstestnet", 198281n).kind).to.equal("testnet");
  });

  it("blocks mainnet broadcasts without explicit confirmation", () => {
    expect(() => assertBroadcastAllowed("gydschain", {})).to.throw(/blocked/);
    expect(() => assertBroadcastAllowed("gydschain", { [MAINNET_CONFIRM_VAR]: "yes" })).to.throw(/blocked/);
    expect(assertBroadcastAllowed("gydschain", { [MAINNET_CONFIRM_VAR]: "true" }).kind).to.equal("mainnet");
  });

  it("allows testnet broadcasts without the mainnet flag", () => {
    expect(assertBroadcastAllowed("gydstestnet", {}).kind).to.equal("testnet");
    expect(assertBroadcastAllowed("sepolia", {}).kind).to.equal("testnet");
  });
});
