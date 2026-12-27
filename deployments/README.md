# Deployments

One JSON file per network, written only by the deploy scripts in `contracts/scripts/` after a transaction is confirmed:

| File | Network | Chain ID |
|------|---------|----------|
| `testnet.json` | GYDSchain testnet | 198281 |
| `sepolia.json` | Ethereum Sepolia | 11155111 |
| `mainnet.json` | GYDSchain mainnet | 198282 |
| `localhost.json` | Local node | 198282 |

Never edit addresses by hand or add addresses that were not deployed by a script. A missing file means nothing has been deployed to that network.

## Settings (root `.env`, never committed with real values)

| Variable | Used for |
|----------|----------|
| `GYDS_TESTNET_RPC_URL` | GYDSchain testnet node (default `https://testnet-rpc.netlifegy.com`) |
| `SEPOLIA_RPC_URL` | Sepolia node (default public endpoint) |
| `TESTNET_DEPLOYER_PRIVATE_KEY` | Throwaway testnet wallet only. Never reuse the mainnet key. |
| `DEPLOYER_PRIVATE_KEY` | Mainnet deployer. Loaded only for `--network gydschain`. |
| `DEPLOY_BROADCAST=true` | Required to send testnet transactions (otherwise dry run) |
| `CONFIRM_GYDS_MAINNET_DEPLOYMENT=true` | Required to send mainnet transactions, after owner approval |
