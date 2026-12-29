# DeFi real-implementation checklist

This is the ongoing checklist for replacing demo, simulated, and metadata-only DeFi behavior with verified protocol behavior.

## Completed

- [x] Remove fake success fallbacks from swap, staking, farming, LP actions, portfolio actions, position actions, and launch contributions.
- [x] Make unavailable money-moving actions show an explicit error instead of recording synthetic transactions or changing local state.

### Protocol implementation pass

- [x] **Swap quotes and router path** — `SwapInterface` no longer estimates output from token prices when contracts are missing; quotes come only from the configured router (`getAmountsOut`). Added `POST /api/swap/quote` (real `eth_call` router quote with factory pair verification) and `/api/dex/config` now reports `configured`/`missing` addresses. Deployed router address must still be supplied via `GYDS_SWAP_*` before trading is enabled (no fake liquidity or price fallback).
- [x] **Liquidity** — `POST /api/liquidity-pools` / `/api/pools` only registers a pool after verifying `factory.getPair(tokenA,tokenB)` returns a real pair and reading on-chain token symbols; client-supplied TVL/volume/APR are ignored. Add/remove liquidity uses the on-chain router (existing `swapContract` path).
- [x] **Staking** — Native GYD stake/unstake continues to broadcast a verified chain transfer to the configured pool address and records positions only after chain acceptance; position rewards, APR, fee, totals and share/asset exchange rate are computed from the staking ledger.
- [x] **Farming** — `/api/farms` no longer returns hardcoded fallback farms or multipliers; APR is derived only from recorded pool fees/TVL. Added canonical `farm_positions`, verified LP stake transactions, and the farm UI uses on-chain `GydsSwapFarm` deposit/withdraw/harvest calls with explicit unavailable errors.
- [x] **Vaults** — `/api/vaults` returns only vaults configured in `GYDS_VAULT_CONTRACTS` whose live `totalAssets()`, `capacity()` and `currentApyBps()` calls succeed. Deposits require a verified on-chain transfer (`txHash`) from a linked wallet to the vault; withdrawals require a confirmed vault withdrawal `txHash`; auto-compound updates are persisted. Hardcoded APY/TVL/capacity catalog removed.
- [x] **Perpetuals** — Markets read only fresh `oracle_feeds` prices (no hardcoded prices); OI/funding are computed server-side from open positions. Opening reserves GYDS margin in the DeFi ledger, entry price and liquidation price (5% maintenance margin) are server-calculated, PATCH PnL/funding spoofing is rejected, and closing/liquidation settles margin + oracle PnL − funding into the ledger.
- [x] **Prediction markets** — Demo markets and the `payout` precomputation were removed. Bets escrow GYDS from the ledger; cancellation releases escrow; admin resolution requires a fresh oracle feed value and operator/threshold, then pays winners pro-rata from escrowed pools (2% fee) and records resolution history.
- [x] **Bridge** — Bridge requests now require a confirmed source-chain transaction hash and start in `pending_source_proof`. User completion PATCH is rejected; only an authenticated relayer (`BRIDGE_RELAYER_SECRET`) can confirm with source confirmation count and destination transaction, with nonce replay protection and idempotent completion.
- [x] **Orders** — Added a real price-time matching engine (`/api/orders`, `/api/orderbook/depth`) with ledger balance reservation, partial fills, average fill price, settlement between buyer/seller ledgers, cancellation releasing unused reservation, and fills recorded for recent trades.
- [x] **Launchpad** — Added escrowed contributions (`/api/token-launches/:id/contribute`), target cap and time-window validation, admin finalization with refunds on failure, proportional sale allocations, and claim verification against an on-chain token distribution transaction.
- [x] **Stablecoin** — Existing verified deployment/approval flow retained; added server-side unsigned `mint` and `burn` transaction builders for creator-owned `UserStablecoin` contracts (owner check on mint). Collateral redemption is not fabricated: no collateral vault exists in the deployed token contract, so redemption stays unavailable until such a contract is configured.
- [x] **Portfolio** — `Portfolio` now reads `/api/defi/portfolio`, which aggregates canonical staking, vault, farm, perp, prediction, order, launchpad and bridge records; position inference from arbitrary transactions, mock LP positions and disabled harvest/no-op controls were removed. `PositionDetails` is read-only canonical data.
- [x] **Market-data fallbacks** — Removed hardcoded `0.0000001` GYDS prices and fake change/volume/market-cap values from Swap, OrderBook, CreatePool and Bridge; missing oracle/token prices render unavailable and disable dependent actions.
- [x] **Supabase routing** — All direct Supabase reads/realtime subscriptions were removed from `src/components/defi/*` (`SwapInterface`, `RecentSwaps`, `PoolsList`, `WalletConnectBar`, `Portfolio`, `Launchpad`, `ContributeModal`); they now use Express APIs (`/api/defi/*`, `/api/liquidity-pools`, `/api/token-launches`, `/api/defi/prices`, `/api/defi/limits`, `/api/token-price`).
- [x] **Analytics/filters/alerts/controls** — Portfolio search/view filters and launchpad filters work; launchpad no-op search/Apply buttons removed; farm harvest/stake/unstake are wired to the on-chain farm when deployed and otherwise show explicit unavailable errors; analytics endpoints use live RPC/oracle data with no random or hardcoded series.

## Operator deployment still required

These items are code-complete but intentionally fail closed until the corresponding contracts are deployed and their addresses/config are set (no deployment transaction was fabricated from the sandbox):

- [ ] Deploy/configure `GYDS_SWAP_WGYDS_ADDRESS`, `GYDS_SWAP_FACTORY_ADDRESS`, `GYDS_SWAP_ROUTER_ADDRESS`, `GYDS_SWAP_FARM_ADDRESS`, token addresses and fund real liquidity.
- [ ] Deploy/configure `GYDS_VAULT_CONTRACTS` (JSON list with live `totalAssets`/`capacity`/`currentApyBps`), and `GYDS_DEFI_CUSTODY_ADDRESS` for ledger escrow deposits.
- [ ] Configure `BRIDGE_RELAYER_SECRET` (and relayer webhook/RPC proof verification) for live bridge settlement.
- [ ] Add live `oracle_feeds` rows (fresh `source_updated_at`) for GYDS/USD, GYD/USDT, ETH/USD, BTC/USD so perps/predictions and USD pricing become available.
- [x] **Stablecoin contract deployment** — existing verified deployment flow (`stablecoinDeployment.ts`, approved creator wallet) retained.

## Rule

No DeFi money-moving action should display success, create a confirmed transaction, update protocol totals, or mutate a position unless the operation is verified by the relevant contract or trusted backend settlement.
