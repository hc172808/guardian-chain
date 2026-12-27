// Single source of truth for which networks deployment scripts may target.
// Every script that sends transactions must call assertChainMatches() and
// assertBroadcastAllowed() before signing anything.

export type NetworkKind = "local" | "testnet" | "mainnet";

export type NetworkInfo = {
  label: string;
  chainId: bigint;
  kind: NetworkKind;
  /** File name (without .json) under /deployments, or null to never write one. */
  deploymentFile: string | null;
};

export const MAINNET_CONFIRM_VAR = "CONFIRM_GYDS_MAINNET_DEPLOYMENT";

export const NETWORKS: Readonly<Record<string, NetworkInfo>> = {
  hardhat: { label: "Hardhat in-memory", chainId: 198282n, kind: "local", deploymentFile: null },
  localhost: { label: "Local node", chainId: 198282n, kind: "local", deploymentFile: "localhost" },
  gydstestnet: { label: "GYDSchain testnet", chainId: 198281n, kind: "testnet", deploymentFile: "testnet" },
  sepolia: { label: "Ethereum Sepolia", chainId: 11155111n, kind: "testnet", deploymentFile: "sepolia" },
  gydschain: { label: "GYDSchain mainnet", chainId: 198282n, kind: "mainnet", deploymentFile: "mainnet" },
};

export function getNetworkInfo(name: string): NetworkInfo {
  const info = NETWORKS[name];
  if (!info) {
    throw new Error(
      `Unknown network "${name}". Allowed: ${Object.keys(NETWORKS).join(", ")}.`,
    );
  }
  return info;
}

export function assertChainMatches(name: string, actualChainId: bigint): NetworkInfo {
  const info = getNetworkInfo(name);
  if (actualChainId !== info.chainId) {
    throw new Error(
      `RPC for "${name}" reports chain ${actualChainId}; expected ${info.chainId} (${info.label}). Refusing to continue.`,
    );
  }
  return info;
}

/** Mainnet broadcasts need an explicit, per-run confirmation flag. */
export function assertBroadcastAllowed(
  name: string,
  env: Record<string, string | undefined> = process.env,
): NetworkInfo {
  const info = getNetworkInfo(name);
  if (info.kind === "mainnet" && env[MAINNET_CONFIRM_VAR] !== "true") {
    throw new Error(
      `Mainnet transactions are blocked. Set ${MAINNET_CONFIRM_VAR}=true only after explicit owner approval.`,
    );
  }
  return info;
}
