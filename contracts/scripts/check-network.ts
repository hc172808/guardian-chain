import { ethers, network } from "hardhat";
import { getNetworkInfo } from "./lib/networks";

// Read-only connectivity check. Sends no transactions and needs no private key.
// Usage: npx hardhat run scripts/check-network.ts --network gydstestnet
async function main() {
  const info = getNetworkInfo(network.name);
  const provider = ethers.provider;
  const [chainIdHex, netVersion, blockNumber] = await Promise.all([
    provider.send("eth_chainId", []) as Promise<string>,
    provider.send("net_version", []) as Promise<string>,
    provider.getBlockNumber(),
  ]);
  const chainId = BigInt(chainIdHex);
  const block = await provider.getBlock(blockNumber);

  console.log(`Network:        ${network.name} (${info.label})`);
  console.log(`Expected chain: ${info.chainId}`);
  console.log(`eth_chainId:    ${chainId} (${chainIdHex})`);
  console.log(`net_version:    ${netVersion}`);
  console.log(`Latest block:   ${blockNumber}${block ? ` at ${new Date(block.timestamp * 1000).toISOString()}` : ""}`);

  const problems: string[] = [];
  if (chainId !== info.chainId) problems.push(`eth_chainId is ${chainId}, expected ${info.chainId}`);
  if (BigInt(netVersion) !== info.chainId) problems.push(`net_version is ${netVersion}, expected ${info.chainId}`);
  if (problems.length > 0) {
    console.error(`CHECK FAILED: ${problems.join("; ")}`);
    process.exitCode = 1;
    return;
  }
  console.log("CHECK PASSED");
}

main().catch((err: unknown) => {
  console.error("Network check failed:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
