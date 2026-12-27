import fs from "node:fs";
import path from "node:path";
import type { NetworkInfo } from "./networks";

// Deployed addresses live in /deployments/<network>.json at the repo root,
// one file per network, so testnet results can never overwrite mainnet ones.
export type DeploymentRecord = {
  network: string;
  chainId: string;
  deployer: string;
  updatedAt: string;
  contracts: Record<string, string>;
};

const DEPLOYMENTS_DIR = path.resolve(__dirname, "../../../deployments");

export function deploymentPath(info: NetworkInfo): string | null {
  return info.deploymentFile ? path.join(DEPLOYMENTS_DIR, `${info.deploymentFile}.json`) : null;
}

export function readDeployment(info: NetworkInfo): DeploymentRecord | null {
  const file = deploymentPath(info);
  if (!file || !fs.existsSync(file)) return null;
  const record = JSON.parse(fs.readFileSync(file, "utf8")) as DeploymentRecord;
  if (record.chainId !== info.chainId.toString()) {
    throw new Error(`${file} is for chain ${record.chainId}, not ${info.chainId}. Refusing to mix networks.`);
  }
  return record;
}

/** Merges newly deployed addresses into the network's file. Call only after a confirmed transaction. */
export function saveDeployment(
  networkName: string,
  info: NetworkInfo,
  deployer: string,
  contracts: Record<string, string>,
): string | null {
  const file = deploymentPath(info);
  if (!file) return null;
  const existing = readDeployment(info);
  const record: DeploymentRecord = {
    network: networkName,
    chainId: info.chainId.toString(),
    deployer,
    updatedAt: new Date().toISOString(),
    contracts: { ...(existing?.contracts ?? {}), ...contracts },
  };
  fs.mkdirSync(DEPLOYMENTS_DIR, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return file;
}
