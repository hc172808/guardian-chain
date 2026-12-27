import { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";
import fs from "node:fs";
import path from "node:path";

// Hardhat is often run from the contracts directory, while project settings
// live in the repository-root .env file. Load only missing values and never
// print them (especially private keys).
const rootEnvPath = path.resolve(__dirname, "../.env");
if (fs.existsSync(rootEnvPath)) {
  for (const line of fs.readFileSync(rootEnvPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf("=");
    if (separator < 1) continue;
    const key = trimmed.slice(0, separator).trim();
    const value = trimmed.slice(separator + 1).trim().replace(/^(['"])(.*)\1$/, "$2");
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

function accountsFrom(key: string): string[] {
  const value = process.env[key]?.trim();
  return value ? [value] : [];
}

// Testnets use their own key so the production deployer key is never loaded
// for development work (roadmap rule 5). RPC URLs come from env only.
const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.20",
    settings: {
      optimizer: { enabled: true, runs: 200 },
      viaIR: true,
      evmVersion: "paris",
    },
  },
  networks: {
    hardhat: {
      chainId: 198282,
    },
    localhost: {
      url: "http://127.0.0.1:8545",
      chainId: 198282,
    },
    gydstestnet: {
      url: process.env.GYDS_TESTNET_RPC_URL || "https://testnet-rpc.netlifegy.com",
      chainId: 198281,
      accounts: accountsFrom("TESTNET_DEPLOYER_PRIVATE_KEY"),
    },
    sepolia: {
      url: process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com",
      chainId: 11155111,
      accounts: accountsFrom("TESTNET_DEPLOYER_PRIVATE_KEY"),
    },
    gydschain: {
      url: process.env.GYDS_LOCAL_RPC_URL || process.env.GYDS_RPC_URL || "http://127.0.0.1:8545",
      chainId: 198282,
      accounts: accountsFrom("DEPLOYER_PRIVATE_KEY"),
    },
  },
  gasReporter: {
    enabled: process.env.REPORT_GAS === "true",
    currency: "USD",
    token: "GYDS",
  },
  paths: {
    sources: "./",
    tests: "./test",
    cache: "./cache",
    artifacts: "./artifacts",
  },
};

export default config;
