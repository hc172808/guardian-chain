import { ethers, network } from "hardhat";
import fs from "node:fs";
import path from "node:path";
import { assertBroadcastAllowed, assertChainMatches, MAINNET_CONFIRM_VAR } from "./lib/networks";
import { saveDeployment } from "./lib/deployments";

// Deploys the legacy GydsSwap contracts. Phase 3 replaces these with
// Uniswap V2 (decision D1, see todo.md); this script stays for comparison.
//
//   npx hardhat run scripts/deploy.ts --network gydstestnet   (dry run)
//   DEPLOY_BROADCAST=true npx hardhat run ... --network gydstestnet
//   Mainnet additionally needs CONFIRM_GYDS_MAINNET_DEPLOYMENT=true.

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

function readOptionalTokenAddress(key: string): string | null {
  const value = process.env[key]?.trim();
  if (!value) return null;
  if (!ethers.isAddress(value) || value.toLowerCase() === ZERO_ADDRESS) {
    throw new Error(`${key} must be a real, non-zero ERC-20 contract address.`);
  }
  return ethers.getAddress(value);
}

// The dashboard server still reads mainnet addresses from the root .env.
// Only mainnet writes there so testnet results never reach production config.
function saveAddressesToRootEnv(values: Record<string, string>) {
  const envPath = path.resolve(__dirname, "../../.env");
  let content = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
  for (const [key, value] of Object.entries(values)) {
    const line = `${key}=${value}`;
    const pattern = new RegExp(`^${key}=.*$`, "m");
    content = pattern.test(content) ? content.replace(pattern, line) : `${content.replace(/\s*$/, "")}\n${line}\n`;
  }
  fs.writeFileSync(envPath, content, "utf8");
}

async function validateTokenContract(address: string | null, expectedSymbol: "USDT" | "GYD") {
  if (!address) return;
  const code = await ethers.provider.getCode(address);
  if (!code || code === "0x") {
    throw new Error(`${expectedSymbol} address has no contract code on the connected chain.`);
  }
  const token = new ethers.Contract(address, [
    "function symbol() view returns (string)",
    "function decimals() view returns (uint8)",
  ], ethers.provider);
  const [symbol, decimals] = await Promise.all([token.symbol(), token.decimals()]);
  if (String(symbol).toUpperCase() !== expectedSymbol) {
    throw new Error(`${expectedSymbol} address reports token symbol "${symbol}". Refusing to create a misleading pair.`);
  }
  if (Number(decimals) > 36) {
    throw new Error(`${expectedSymbol} token reports unsupported decimals (${decimals}).`);
  }
}

function broadcastRequested(kind: string): boolean {
  if (kind === "local") return true;
  if (kind === "mainnet") return process.env[MAINNET_CONFIRM_VAR] === "true";
  return process.env.DEPLOY_BROADCAST === "true";
}

async function main() {
  const chainId = (await ethers.provider.getNetwork()).chainId;
  const info = assertChainMatches(network.name, chainId);

  const usdtAddress = readOptionalTokenAddress("GYDS_USDT_TOKEN_ADDRESS");
  if (!usdtAddress) {
    throw new Error(
      "GYDS_USDT_TOKEN_ADDRESS is required. The legacy factory's market-cap gate needs a USDT price reference.",
    );
  }
  const gydAddress = readOptionalTokenAddress("GYDS_GYD_TOKEN_ADDRESS");
  await validateTokenContract(usdtAddress, "USDT");
  await validateTokenContract(gydAddress, "GYD");

  if (!broadcastRequested(info.kind)) {
    const flag = info.kind === "mainnet" ? `${MAINNET_CONFIRM_VAR}=true (owner approval required)` : "DEPLOY_BROADCAST=true";
    console.log("DRY RUN PASSED — no transactions were submitted.");
    console.log(`Network: ${network.name} (${info.label}), chain ${chainId}`);
    console.log("Validated token contracts:", { USDT: usdtAddress, GYD: gydAddress ?? "not configured" });
    console.log(`To deploy, set ${flag} and run this script again.`);
    return;
  }
  assertBroadcastAllowed(network.name);

  const [deployer] = await ethers.getSigners();
  if (!deployer) {
    const keyVar = info.kind === "mainnet" ? "DEPLOYER_PRIVATE_KEY" : "TESTNET_DEPLOYER_PRIVATE_KEY";
    throw new Error(`No signer configured. Set ${keyVar} locally; never commit it or paste it into chat.`);
  }

  console.log(`Deploying legacy GydsSwap to ${info.label} (${chainId})`);
  console.log("Deployer:", deployer.address);
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log("Balance:", ethers.formatEther(balance));
  if (balance === 0n) throw new Error("Deployer has no gas funds. No deployment transactions were submitted.");

  // Record each address as soon as it is confirmed, so a failure part-way
  // through still leaves an accurate record of what exists on-chain.
  const deployed: Record<string, string> = {};
  const record = (name: string, address: string) => {
    deployed[name] = address;
    console.log(`${name}:`, address);
    saveDeployment(network.name, info, deployer.address, { [name]: address });
  };

  const wgyds = await (await ethers.getContractFactory("WGYDS")).deploy();
  await wgyds.waitForDeployment();
  const wgydsAddress = await wgyds.getAddress();
  record("WGYDS", wgydsAddress);

  const factory = await (await ethers.getContractFactory("GydsSwapFactory")).deploy(deployer.address, wgydsAddress, usdtAddress);
  await factory.waitForDeployment();
  const factoryAddress = await factory.getAddress();
  record("GydsSwapFactory", factoryAddress);

  if (gydAddress) {
    await (await factory.setTrustedToken(gydAddress, true)).wait();
  }

  const router = await (await ethers.getContractFactory("GydsSwapRouter")).deploy(factoryAddress, wgydsAddress);
  await router.waitForDeployment();
  record("GydsSwapRouter", await router.getAddress());

  const farm = await (await ethers.getContractFactory("GydsSwapFarm")).deploy(wgydsAddress, 0n);
  await farm.waitForDeployment();
  record("GydsSwapFarm", await farm.getAddress());
  console.log("Farm rewards start disabled (zero emission) until funded and configured.");

  await (await factory.createPair(wgydsAddress, usdtAddress, "WGYDS", "USDT")).wait();
  const oraclePairAddress = await factory.getPair(wgydsAddress, usdtAddress);
  if (!oraclePairAddress || oraclePairAddress === ZERO_ADDRESS) {
    throw new Error("The WGYDS/USDT pair was not registered after creation.");
  }
  record("Pair_WGYDS_USDT", oraclePairAddress);
  const pair = new ethers.Contract(oraclePairAddress, ["function lpToken() view returns (address)"], deployer);
  await (await farm.addPool(await pair.lpToken(), 100n)).wait();
  console.log("Added the WGYDS/USDT LP token to the farm with zero reward emission.");

  if (gydAddress) {
    await (await factory.createPair(gydAddress, usdtAddress, "GYD", "USDT")).wait();
    record("Pair_GYD_USDT", await factory.getPair(gydAddress, usdtAddress));
  } else {
    console.log("No GYD/USDT pair created: GYDS_GYD_TOKEN_ADDRESS is not set.");
  }

  const file = saveDeployment(network.name, info, deployer.address, {
    USDT: usdtAddress,
    ...(gydAddress ? { GYD: gydAddress } : {}),
  });
  if (file) console.log(`\nAddresses saved to ${path.relative(process.cwd(), file)}`);

  if (info.kind === "mainnet") {
    saveAddressesToRootEnv({
      GYDS_SWAP_WGYDS_ADDRESS: deployed.WGYDS,
      GYDS_SWAP_FACTORY_ADDRESS: deployed.GydsSwapFactory,
      GYDS_SWAP_ROUTER_ADDRESS: deployed.GydsSwapRouter,
      GYDS_SWAP_FARM_ADDRESS: deployed.GydsSwapFarm,
      GYDS_USDT_TOKEN_ADDRESS: usdtAddress,
      ...(gydAddress ? { GYDS_GYD_TOKEN_ADDRESS: gydAddress } : {}),
    });
    console.log("Mainnet addresses also written to the project .env for the dashboard server.");
  }
  console.log("No liquidity was added. Add liquidity only as a separate, approved step.");
}

main().catch((err: unknown) => {
  console.error("GydsSwap deployment failed:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
