# Mock, fake, and simulated behavior to make real

Updated: 2026-11-28

This inventory covers production routes, user-visible screens, test/demo code, installers, and the bundled Go node source in the checked-out project. It is a fix roadmap, not a deletion list: identify the provenance of existing database rows before changing or removing them.

## Priority guide

- **P0 — do not rely on it with real funds or security decisions:** the UI or database can claim a transfer, balance, reward, identity, network state, coverage, or investment that has not been proven on-chain.
- **P1 — visibly inaccurate or incomplete:** users can see invented market, explorer, product, or network data.
- **P2 — isolated or unfinished source:** keep it test-only or complete it before an installer or production service uses it.

For each item, “verify” describes a practical check to run after the real implementation exists. Ordinary input hints and clearly labeled test fixtures are not treated as production defects.

## P0 — fix before using these paths with real funds

### 1. Wallet transfers can be recorded as confirmed without chain proof

- **Source:** `src/pages/Wallet.tsx` (`handleSendTransaction`), `src/pages/Transactions.tsx`, `server/routes.ts` (`POST /api/transactions`), `server/storage.ts` (`insertTransaction`), `src/lib/balances.ts`.
- **Current behavior and exposure:** The Wallet page creates a random transaction hash and submits `status: 'confirmed'`. The server stores the client-supplied status and hash immediately, then attempts a background broadcast without requiring a signed raw transaction. A failed broadcast does not undo or downgrade the already-confirmed database row. Balance calculation counts confirmed database rows without checking a chain receipt or the row's network.
- **Risk:** Users can see an unbroadcast transfer as confirmed and have the internal wallet balance change without a matching blockchain transaction.
- **What makes it real:** Require a wallet-signed transaction, validate sender and chain ID on the server, set the record to pending, and credit/debit only after a matching transaction receipt reaches the required confirmation level. Keep network-specific balances separate.
- **Verify:** With the selected RPC offline, attempt a send. It must fail or remain pending; it must not produce a confirmed history row or change the wallet balance. When online, the displayed hash must resolve to the same transaction on the selected chain.

### 2. Treasury allocations, balances, and transfers are not proof of on-chain funds

- **Source:** `server/reservedWallets.ts`, `server/seed.ts` (`seedGenesisAllocations`), `server/routes.ts` (`reservedWalletBalances`, `/api/admin/treasury/transfer`), `server/storage.ts` (`initGovernanceTreasury`), `src/components/admin/TreasuryWallets.tsx`.
- **Current behavior and exposure:** The six reserved recipient addresses are correctly read from server environment variables; the Treasury Wallets screen shows “Address not configured” until all six are set. However, the shown balances are derived from confirmed database rows, not RPC balances. On a fresh database, `seedGenesisAllocations` writes 3 billion GYDS as confirmed `token_operations` rows without creating or verifying a chain genesis allocation. The admin transfer route generates a random hash, inserts a confirmed database transaction, and mirrors balances into all three in-memory test networks without broadcasting a signed transaction. Separately, the Governance Treasury seeds three `0xDAO…` addresses and sample balances; that screen is not the six configurable recipients.
- **Risk:** A configured address or “confirmed” database transfer can look like funded treasury holdings even when the selected chain has no such funds or transaction.
- **What makes it real:** Keep the six server-side address settings, but read balances from a verified configured RPC. Only report a transfer after a signed transaction is broadcast and its receipt is verified. Seed a genesis ledger mirror only after the deployed chain’s genesis allocation and supply have been independently checked. Replace the separate Governance Treasury sample rows with configured addresses and verified balances, or show them as unavailable.
- **Verify:** Compare every displayed treasury balance with the configured chain RPC. With RPC unavailable, treasury transfers must fail without writing a confirmed transaction. Every listed transfer hash must resolve on the selected chain.

### 3. Simulated nodes can appear as live mainnet data

- **Source:** `server/testNodes.ts`, `server/routes.ts` (`/api/chain/balance/:address`, `/api/rpc/balance`, `/api/network-stats`), `src/components/dashboard/UserBalanceCard.tsx`, `src/lib/networkGuard.ts`, `src/lib/miner.ts`.
- **Current behavior and exposure:** Admin Test Nodes generate blocks, balances, peers, validator records, and activity while binding to loopback. The dashboard balance endpoint queries the selected managed node and labels its response `onchain-rpc`; `UserBalanceCard` accepts that label without checking whether the responding client is a simulator. The RPC balance proxy also prefers managed test nodes. Network stats count managed simulators as running nodes and report fixed `99.99` finality / five-second block time once a block height exists. The frontend then manufactures node objects from that count, and the mining UI can present a generated block as mined.
- **Risk:** A simulator may be mistaken for the real mainnet, producing false balances, health, finality, or mining status. The generic chain RPC has a simulated-client guard for protected operations, but these balance and status paths do not apply that guard consistently.
- **What makes it real:** Tag simulator responses as test-only and never present them as mainnet or `onchain-rpc`. Production balances and health must come from the configured, chain-identity-checked RPC. Derive finality and timing from actual consensus data; disable mining when consensus is not connected.
- **Verify:** Start a managed mainnet test node while the configured mainnet RPC is offline. The UI must identify it as a simulator and must not show its balance, block height, peers, or mining output as live mainnet data.

### 4. The built-in mining pool credits database-only rewards

- **Source:** `server/miningPool.ts`, `server/routes.ts` (`POST /api/mining/rpc`, `/api/mining/leaderboard`).
- **Current behavior and exposure:** The public mining endpoint explicitly runs without an external node. It creates synthetic jobs and a local block height, assigns a fixed reward per accepted share, and writes a random hash plus a `confirmed` `mining_reward` database operation. The leaderboard presents these as earned GYDS.
- **Risk:** Real proof-of-work shares can earn an internal database credit, but they do not mine a real block or pay a real chain reward.
- **What makes it real:** Connect accepted work to the actual chain’s mining/consensus reward and only credit after a verified block or payout transaction. Otherwise label and isolate this endpoint as a test pool and never add its credits to real wallet balances.
- **Verify:** Submit a valid share while no production node is available. No mainnet balance or confirmed chain reward should be created. For live rewards, verify the payout transaction or block on the configured chain.

### 5. Mint and faucet ledger rows can be counted as real wallet balances

- **Source:** `server/routes.ts` (`POST /api/token-operations`, `/api/faucet/claim`), `src/lib/balances.ts`, `src/pages/Wallet.tsx`.
- **Current behavior and exposure:** Mainnet mint operations without a configured treasury key are saved as internal ledger records with `on_chain: false` and an error message. The faucet defaults to testnet, but accepts `network: "mainnet"` and writes a synthetic `0xfaucet-…` hash with confirmed database rows without broadcasting a transaction. Testnet/devnet operations also update simulator balances. The `/api/rpc/balance` database fallback aggregates confirmed operations and transactions without filtering by network, and the shared balance helper counts confirmed mint/premine operations without checking `onChain`.
- **Risk:** An internal credit or test-network amount can be treated as a confirmed wallet balance, especially when the same address is used across networks.
- **What makes it real:** Only include chain-confirmed credits in a chain balance. Keep off-chain ledger adjustments visibly separate, scope every query by network, and do not let the faucet create mainnet credits unless it broadcasts and verifies a real mint.
- **Verify:** Create an off-chain admin mint and a testnet faucet credit for an address. Neither may change its mainnet RPC balance or appear as a confirmed mainnet transfer. A mainnet faucet request must fail unless a real chain mint can be verified.

### 6. Prediction markets and perpetual positions are database simulations

- **Source:** `server/routes.ts` (`/api/predict/*`, `/api/perps/*`), `src/components/defi/PredictionMarkets.tsx`.
- **Current behavior and exposure:** Startup inserts example prediction markets with sample pool and volume totals. Bet placement updates database rows but does not debit a wallet or escrow funds; an administrator can resolve outcomes by submitting a boolean, with no oracle or payout transfer. Perpetual positions are also inserted and closed in PostgreSQL without margin movement, liquidation execution, or chain settlement. The prediction UI starts with mock logged-in state and does not check `res.ok` before showing a “Bet placed” success toast.
- **Risk:** GYDS amounts, potential payouts, open positions, and settlements can be mistaken for real financial activity.
- **What makes it real:** Either present these features clearly as no-money demos or implement wallet authorization, on-chain collateral/escrow, trusted price/oracle inputs, liquidation rules, and verifiable settlement/payouts.
- **Verify:** A failed/unauthenticated bet request must not display success. For any live market, confirm a matching collateral transfer and settlement transaction on the correct chain.

### 7. Insurance policies and underwriting are not backed by premiums or reserves

- **Source:** `server/storage.ts` (`initInsuranceTables`, `buyInsurancePolicy`, `submitInsuranceClaim`), `server/routes.ts` (`/api/insurance/*`), `src/pages/Insurance.tsx`.
- **Current behavior and exposure:** A fresh database receives five pools with sample coverage and stake totals. Buying a policy and staking as an underwriter only write database rows; no GYDS premium or capital is transferred. Submitting a claim changes the policy status to `claimed` but does not verify eligibility or pay a claim. The UI also describes oracle-triggered and trustless payouts.
- **Risk:** The app can report active coverage, paid premiums, backed capital, or claims without an insurer, escrow, or payout funds.
- **What makes it real:** Use real, auditable reserves and verified premium transfers; implement a documented claim-review/oracle path and actual payout settlement. Otherwise label the entire feature as a simulation and remove real-coverage/payout claims.
- **Verify:** A policy must not become active until its premium is confirmed. A claim must not be shown as paid until the payout transfer is confirmed. Pool totals must reconcile with chain balances.

### 8. WireGuard status and some generated installer keys are simulated

- **Source:** `src/hooks/useInstaller.ts`, `src/components/wireguard/WireGuardStatus.tsx`, `src/components/wireguard/WireGuardManager.tsx`, `server/routes.ts` (`/api/nodes/:id/heartbeat`).
- **Current behavior and exposure:** The installer hook creates independent random strings for a private/public WireGuard key pair; they are not derived as a valid pair. The status component advances a random progress bar to “connected” and sends a heartbeat without confirming an interface or peer handshake. The manager can also fill missing peer details with placeholder values or a random tunnel IP.
- **Risk:** Users can download unusable VPN settings or see an unconnected node marked synced/online; that status can feed network dashboards and node counts.
- **What makes it real:** Generate keys with WireGuard tools and derive the public key from the private key. Only mark a peer connected or online after the server confirms its actual handshake, allowed routes, and heartbeat. Do not export configs with placeholder endpoints or keys.
- **Verify:** A missing or invalid peer must remain disconnected and must not refresh its node heartbeat. A downloaded key pair must pass `wg pubkey` derivation and establish a real handshake before the UI reports connected.

### 9. Social account verification does not prove account control

- **Source:** `server/storage.ts` (`verifySocialChallenge`), `server/routes.ts` (`POST /api/identity/social/verify`).
- **Current behavior and exposure:** The endpoint marks a stored challenge as verified without checking a post, OAuth grant, or platform API.
- **Risk:** A user can receive a verified social identity badge without proving control of the handle.
- **What makes it real:** Verify a platform-signed OAuth callback or a challenge posted to the account, then persist the evidence and timestamp. Otherwise keep the status pending/unavailable.
- **Verify:** Submit a challenge without completing the platform proof; it must remain unverified.

## P1 — replace invented product and market information

### 10. Analytics shows generated candles when verified GYDS history is unavailable

- **Source:** `server/oraclePriceFeeds.ts`, `server/routes.ts` (`/api/analytics/price-history/:coin`), `src/pages/Analytics.tsx`.
- **Current behavior and exposure:** The API correctly returns an unavailable envelope with no candles for GYDS/USD because no verified public market or deployed on-chain pool is configured. The page treats that envelope as a candle array and falls back to `genOHLCV`, which creates random GYDS candles. Other Analytics charts also use random transaction/staking bars, heatmap values, holder percentages/addresses, and LP inflow/outflow.
- **Risk:** The page can show invented prices and activity beside real source-backed metrics.
- **What makes it real:** Parse the API envelope and render its status/reason. Populate each other chart from verified transactions, staking records, holder data, or pool events; label it unavailable until then.
- **Verify:** With no GYDS price feed, the chart must show unavailable and no candles. With a verified feed, displayed candles must match its timestamps and values.

### 11. Explorer tabs still contain hardcoded NFT, pool, holder, and contract data

- **Source:** `src/pages/Explorer.tsx` (`DEMO_NFTS`, `DEMO_POOLS`, `RICH_LIST`, `DEMO_CONTRACTS`).
- **Current behavior and exposure:** NFT cards fall back to sample records; pool, rich-list, and contract tabs render hardcoded addresses, balances, TVL, APR, and transaction counts. The backend has separate `/api/explorer/*` endpoints that correctly return unavailable when no verified indexer exists, but these tabs do not use those responses.
- **Risk:** Visitors can mistake fabricated holdings, contracts, and liquidity for live chain data.
- **What makes it real:** Use indexed chain data and provenance, or render the backend’s explicit unavailable response.
- **Verify:** With no indexer configured, the Explorer must show an unavailable state and no sample addresses or totals.

### 12. Developer API playground does not call the API

- **Source:** `src/pages/Developer.tsx` (`tryApi`), `server/routes.ts` (`GET /v1/network/stats`).
- **Current behavior and exposure:** The “Run” control waits 600 ms and displays hardcoded sample responses without making a request. The public network-stats endpoint itself defaults to `1250` TPS, chain ID `198282`, and 120-second block time before overlaying database values.
- **Risk:** Developers may build against made-up results or treat a default TPS value as live network performance.
- **What makes it real:** Make the playground send the selected HTTP request and show its actual status/body. Source network metrics from a verified node and return unavailable when they cannot be measured.
- **Verify:** Disconnect the API/RPC and run each sample. The playground must show the real error; network stats must not return a fabricated TPS value.

### 13. Token detail, watchlist, sparklines, and RWA charts use synthetic prices or history

- **Source:** `src/pages/TokenDetail.tsx`, `src/pages/Watchlist.tsx`, `src/components/defi/PriceSparkline.tsx`, `src/pages/RWA.tsx`.
- **Current behavior and exposure:** Token detail generates a random price chart and has empty holder/transaction arrays. Watchlist derives a “price” from liquidity divided by supply and a 24-hour change from token name/liquidity, while labeling prices live. PriceSparkline substitutes random values if CoinGecko fails. RWA yield bars use random heights; RWA investment and accrued-yield records are database calculations without a payment or asset settlement.
- **Risk:** Users can see fabricated token performance or yield; an RWA database holding does not prove ownership of an underlying asset.
- **What makes it real:** Use timestamped verified quotes and indexed data, show unavailable when no source exists, and require verified asset custody/payment before calling an investment an owned holding.
- **Verify:** Force quote/history provider failures; the screens must show unavailable rather than changing numbers. Reconcile any displayed investment to a payment and asset record.

### 14. NFT minting and trading are database-only

- **Source:** `server/storage.ts` (`mintNftToken`, `buyNftToken`, `listNftToken`), `server/routes.ts` (`/api/nft/*`), `src/pages/NFT.tsx`.
- **Current behavior and exposure:** Minting assigns a random database token ID and a placeholder `0xUSER…` owner. Buying changes the owner and collection volume in PostgreSQL but does not charge a wallet. The UI says NFTs were minted “on GYDSchain.”
- **Risk:** Users can mistake an application record or marketplace listing for a deployed NFT or settled sale.
- **What makes it real:** Deploy or integrate an NFT contract, use the authenticated wallet address, and verify mint/transfer/payment receipts before showing ownership or a completed sale.
- **Verify:** A displayed NFT must have a contract address, token ID, and verifiable chain transaction; a failed transfer must leave ownership and sale volume unchanged.

### 15. Farming, vaults, RWA, and staking display simulated rates or positions

- **Source:** `server/routes.ts` (`/api/farms`, `/api/vaults`, `/api/vault-positions`, staking routes, `/api/rwa/invest`), `src/components/defi/LPFarmingDashboard.tsx`, `src/components/defi/YieldVaults.tsx`, `server/storage.ts` (`investRwa`, `getRwaYieldStats`).
- **Current behavior and exposure:** Farms return hardcoded sample pools when no pools exist; vaults return fixed APYs and base TVL. Vault deposit/withdraw and RWA investment endpoints only write database positions; they do not debit a wallet or call a contract. Staking accrues rewards with a default 12% APR and a `staking-pool` placeholder address unless configured; its database reward formula is not itself a funded reward source. LPFarmingDashboard does avoid moving LP when no deployed farm contract is found, but its fallback farm catalogue remains visible.
- **Risk:** An APY, TVL, deposit, or accrued yield can be mistaken for a funded, locked, or redeemable position.
- **What makes it real:** Read rates/TVL from deployed contracts and verified events. Require wallet-signed deposits and withdrawals; do not create positions from client-supplied amounts/APYs without settlement. Configure and verify a real staking pool and reward funding contract before showing accrued rewards.
- **Verify:** With no configured contract, deposits must not succeed or be described as deposited. Every active position and reward must reconcile with a chain event and redeemable contract balance.

## P2 — keep isolated or complete before production use

### 16. Old Go node code has incomplete production behavior

- **Source:** `public/blockchain-go/internal/wallet/wallet.go`, `public/blockchain-go/internal/rpc/database.go`, `public/blockchain-go/internal/mining/distributor.go`, `public/blockchain-go/internal/storage/leveldb.go`, `public/blockchain-go/internal/banking/sponsor.go`; `public/scripts/install-bootnode.sh`, `scripts/setup-validator-node.sh`, `public/scripts/install-all-nodes.sh`.
- **Current behavior and exposure:** The bundled source includes demo transaction serialization, placeholder/incomplete EVM key recovery and address derivation, a cloud database path that reports connected without connecting, simulated LevelDB size reduction, placeholder sponsor-signature recovery, and a constant mining share-time result. Bootnode and validator installers still build from this source.
- **Risk:** Installing these node roles can produce a service that looks operational without complete cryptography, persistence, or consensus behavior.
- **What makes it real:** Complete and independently test cryptography, chain persistence, consensus, and database connectivity. Until then, prevent installers and deployment docs from presenting these builds as production-ready.
- **Verify:** Run the full Go tests and independent transaction/signature/consensus checks; verify a fresh install syncs from and agrees with a trusted node.

### 17. Unused random blockchain generators remain in the client library

- **Source:** `src/lib/blockchain.ts` (`generateMockBlocks`, `generateMockValidators`, `generateMockMiners`, `generateMockPools`).
- **Current behavior and exposure:** These exports generate random chain/mining records. No active production caller was found in the source search.
- **Risk:** A future page could accidentally wire these generators into a live view.
- **What makes it real:** Keep them in test/demo-only modules or remove them after checking external consumers.
- **Verify:** Search production imports before removal and add a test that live pages use API responses, not these generators.

## Confirmed safeguards and real-data paths

- The six **Admin → Treasury Wallets** recipient addresses are configurable through server-side `GYDS_TREASURY_*_ADDRESS` settings. When missing, the UI shows them as unconfigured. This does **not** make the database-derived balances or current transfer route on-chain; see P0 item 2.
- `server/chainRpc.ts` rejects known simulated local client versions for protected chain operations. Keep this guard and extend the same identity check to balance and network-status paths.
- `server/publicChainApi.ts` backs `/v1/blocks/:height`, `/v1/tx/:hash`, and signed transaction submission with configured-chain RPC calls and validation. Missing RPC data returns unavailable/error instead of an invented block or transaction.
- The live Explorer block endpoint uses configured RPC and returns unavailable when no healthy matching endpoint exists. Explorer NFT/pool/contract/holder indexer endpoints also return explicit unavailable envelopes; the remaining issue is that the visible tabs still use hardcoded arrays.
- Oracle price history preserves provider timestamps and returns GYD/GYDS as unavailable when there is no verified market or on-chain feed. The Analytics chart’s random fallback still needs the P1 fix above.
- `server/tokenDeploymentVerification.ts` requires an explicitly configured, reachable GYDS mainnet RPC and rejects simulated receipts for deployment verification.
- `server/storage.ts` `initPriceHistory()` and `initTradesTable()` currently create tables/indexes only; they do not insert random candles or trades. The earlier claim that these startup functions seed fake market rows was stale and has been removed.
- `package.json` starts the production server with `tsx server/index.ts`. The checked-in `dist-server/` JavaScript is older generated output; do not launch it directly as the production server.

## Intentional test/demo data

- `contracts/test/MockERC20.sol` and automated-test fixtures are intentional mocks. Keep them out of production deployments.
- `server/testNodes.ts` is an in-process simulator and binds to `127.0.0.1`; its generated RPC results are for development/testing only. Do not expose those results as mainnet data or use them to confirm real transfers.
- The current mainnet RPC test node uses a separate simulator port from the installed RPC service. Preserve that separation to avoid `EADDRINUSE` on self-hosted servers.
- Test fixtures may use fake prices, accounts, or chain responses when their scope is explicit and they cannot affect production data.

## Completed source protections

- Admin/founder node additions through the URL, node manager, installer, and legacy registration routes now receive an immediate JSON-RPC `eth_blockNumber` probe. A reachable node is saved online immediately; an unreachable node is still saved, but the admin sees the connection/RPC error and a reminder that reachability is measured from the app server.
- Manual and scheduled probes now require a valid JSON-RPC block response. A generic HTTP response or RPC error no longer counts as online. A successful ping no longer claims the node is fully synced based only on its block height.
- Loopback and bind-all addresses resolve to `127.0.0.1` and use the local-node marker. Non-admin submissions cannot self-approve. This does not scan a LAN or automatically add/approve WireGuard peers.
