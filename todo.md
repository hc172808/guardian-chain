# ChainCore — Developer TODO

> Last updated: 2027-01-02
> Stack: Vite+React+TS frontend · Express+Drizzle backend · PostgreSQL · Chain ID 198282 · Domain: app.netlifegy.com

---

## Progress Tracking Rules
- Keep this file as the central development progress record.
- Mark completed tasks `[x]`, unfinished tasks `[ ]`, and blocked tasks `[!]` with an explanation.
- Update this file after each completed development task.
- When resuming development, read this file and continue from the first unfinished task.

## Independent blockchain transformation — 2027-01-01

This section is the current master-brief workstream. Older completion labels elsewhere are historical and are not proof of real PoS/EVM acceptance. Old proposals for simulated validators or bridging must not be used as evidence for this migration.

| Stage / task | Status | Files affected | Dependencies | Test/evidence results | Remaining work |
| --- | --- | --- | --- | --- | --- |
| 1. Audit existing project | Source audit complete; remote audit blocked | AUDIT_REPORT.md; all node/contract/install paths reviewed | Operator origin-service/configuration and read-only ledger evidence | Full GitHub snapshot at 888b358; 121 Go files; both RPCs HTTP 502/non-JSON; installer 41/41 pass | Inspect actual services, origin routing, balances/reserves and secret exposure privately |
| 2. Design independent architecture | Proposed, not deployed | ARCHITECTURE.md | Stage 1 remote findings; ownership/supply reconciliation | Compatible Cosmos EVM/SDK/CometBFT documentation consulted; owner confirms testnet 198281 / production 198282 | Validate admission policy, release matrix, host resources and economics |
| 3. Select execution and consensus clients | Candidate pinned; verification pending | CLIENT_SELECTION.md; future build tooling | Stages 1–2 | Cosmos EVM v0.8.0 commit and SDK/CometBFT matrix verified; Go/evmd absent, no build or compatibility suite run | Reproducible build, checksums, security review, authorized-validator admission and real compatibility tests; do not combine arbitrary Geth with CometBFT |
| 4. Generate fresh genesis | Blocked | Future genesis.json, GENESIS.md | Stage 3; verified testnet keys/allocations; supply reconciliation | No new genesis or block-zero hash fabricated | Validate allocations, denomination, forks, validators, consensus ID; calculate real client genesis hash |
| 5. Configure independent P2P | Pending | Future network configuration, NETWORK.md | Stages 3–4 | Legacy sender/handshake/sync stubs documented | Real discovery, peers, genesis binding, propagation and public full-node sync |
| 6. Configure genuine PoS validators | Pending | Future client authorization/module configuration, VALIDATORS.md | Stages 3–5; independently held validator keys | Legacy timer consensus and signature bypass documented; two equal validators cannot tolerate one offline | Implement admission, bonded stake, quorum, slashing, rotation and four-validator failure acceptance |
| 7. Node installation/synchronization | Blocked | Future role-specific installers and update/start/stop/backup tooling | Stages 3–6 | Existing option 4 is dashboard + MAIN Clique node, not new PoS testnet; installer 41/41 and full script suite 268/268 pass | Dedicated testnet-only boot/validator/full/archive/RPC services; safe preflight and recovery tests |
| 8. Independent RPC/WebSocket | Pending | Future RPC.md and proxy configuration | Stages 4–7; healthy origins | rpc.netlifegy.com and boost.netlifegy.com both HTTP 502 on eth_chainId | Verify chain/genesis/finality, full method matrix, signed submit, WS and private admin separation |
| 9. Connect wallets | Pending | src/config/network.ts; wallet flows; future WALLET.md | Stage 8 | Existing chain IDs inspected; no new-chain wallet acceptance run | Test add/switch, signed transactions, nonce/replay protection and explorer links |
| 10. Native GYDS integration | Blocked | Future TOKENOMICS.md; canonical allocation manifest; affected server/UI configs | Stages 4/9; reconcile 1B vs current 3B source values | Conflicting genesis/UI/database supply paths recorded; no balances changed | Exact integer native balances/gas, capped issuance/reward policy and owned recipients |
| 11. Deploy GYD stablecoin | Blocked | Reviewed collateral contracts; deployment manifests | Stages 9–10; real reserve evidence and contract tests | Owner-mintable UserStablecoin is not proof of multi-collateral backing | Valuation/redemption/loss handling, emergency controls, reserve proof and testnet deployment |
| 12. Integrate GYDSwap | Pending | Existing AMM contracts, app configs and deployment manifests | Stages 9–11 | Factory/router/pair/farm/WGYDS source preserved; no new deployment claimed | Test real liquidity/swaps; optional external assets isolated and verified |
| 13. Integrate explorer | Pending | Existing explorer; future indexer configuration | Stages 8–12 | Existing screens and API paths inspected, not new-chain verified | Finalized block/receipt/log ingestion, backfill/reorg handling and balance reconciliation |
| 14. Security testing | Pending | Future SECURITY.md and protocol/contract regression suites | Stages 3–13 | Signature/RPC/secret/authorization blockers documented | Admission bypass, replay, double-sign, reserve, API exposure and independent reviews |
| 15. Testnet acceptance | Blocked | Future TESTING.md and real evidence logs | Stage 14; isolated hosts and real client | No fake or real testnet acceptance claimed | All master-brief tests incl. recovery, WS, GYD, swap and external-chain independence |
| 16. Production deployment preparation | Blocked | Existing DEPLOYMENT.md to extend; future MIGRATION.md | Stage 15 critical tests green | Production data/services unchanged | Snapshot/reconciliation, backups, ownership, operator signoff and application rollback |
| 17. Controlled production migration | Blocked; no approval | Production-specific manifests/services and application switch | Stage 16 + explicit owner approval | Not attempted | Controlled cutover; preserve old history; never silently reset finalized state |
| Compiler corrections found during audit | Complete | OperationsOverview.tsx; PositionDetails.tsx; indexer-db-health/index.ts | Existing build errors | Fresh build OK at 2027-01-01T03:49:23Z | No production runtime/deployment claim; fixes preserve access controls |
| Installer test isolation | Complete | scripts/test-install.py; scripts/test-install-node-setup.py | None | 41/41 installer tests and 268 script checks pass; ShellCheck unavailable is the only warning | Fixtures no longer inherit real credentials or require prohibited Git repository creation; no server installation performed |

Resume at stage 1's remote-evidence gate, then stage 2 validation. Do not skip directly to production or label a legacy timer/Clique node genuine PoS. The new testnet requires its own keys, genesis, directories and credentials even though testnet chain ID stays 198281.

## ✅ Completed

### Oracle Data
- [x] **Automatic oracle price updates** — Provision standard feeds; poll CoinGecko every minute for BTC/ETH; reject stale or invalid responses; expose provider/freshness status; block manual price entry/feed creation; return GYD/GYDS as unavailable until a verified token-specific source exists. Proxy `/v1` through the dev preview.

### Core Infrastructure
- [x] Vite + React + TypeScript SPA (port 5000 dev)
- [x] Express.js backend (port 5001, serves API + static prod build)
- [x] Drizzle ORM + Replit PostgreSQL (`DATABASE_URL`)
- [x] Passport.js session auth (username/password + Web3 wallet signature)
- [x] Tailwind CSS + shadcn/ui component library
- [x] TanStack React Query + React context (AuthContext)
- [x] CSP + security headers in `server/index.ts`
- [x] DB pruner cron (prunes stale snapshots, logs, tokens every 24h)
- [x] IP whitelist auto-add on every successful login
- [x] IP block enforcement toggle (default OFF)
- [x] Database connection keepalive (pg pool with keepAlive + idleTimeout + min 2 warm connections)

### Pages & Navigation
- [x] Admin panel (users, nodes, validators, tokens, monitoring, security, config, audit log)
- [x] Explorer (blocks, transactions, validators)
- [x] Wallet management (send, receive, transaction history with block explorer links)
- [x] DeFi page (8 primary tabs + 4 Advanced via "More" drawer: orderbook, perps, predict, launchpad)
- [x] IL Calculator moved inside Pools tab (via "IL Calculator" button)
- [x] Token Launchpad
- [x] Mining (pool, profitability calculator, pool stats, leaderboard)
- [x] Node installation management (WireGuard + node setup)
- [x] Governance, NFT, Analytics, Community, Developer, MultiSig, Identity, RWA pages
- [x] Leaderboard page redirects to Referrals (XP gamification removed)
- [x] Referrals page with tier system (Standard → Silver → Gold → Diamond)
- [x] Sidebar with collapsible Core / Ecosystem / Resources sections

### Auth & Security
- [x] TOTP 2FA (`server/totp.ts` — built-in crypto, zero-dep RFC 6238)
- [x] Email verification tokens (CREATE IF NOT EXISTS, token logged to console in dev)
- [x] FOUNDER_WALLET env var support
- [x] 3 roles: user, admin, founder
- [x] hCaptcha integration on login/register
- [x] Progressive login lockout (escalating durations, admin-configurable)
- [x] Active sessions panel (view + revoke individual/all other sessions)
- [x] 2FA backup codes (8 codes, SHA-256 hashed)

### UI / UX
- [x] Dark / Light theme toggle (sun/moon button in top-right header)
- [x] Light theme CSS variables (`theme-light` class on `<html>`)
- [x] Theme persisted in localStorage
- [x] PWA manifest + service worker (stale-while-revalidate + background sync)
- [x] Web push notifications (VAPID auto-generated)
- [x] Biometric unlock (WebAuthn)
- [x] Ledger hardware wallet support (WebHID)
- [x] PWA install prompt (Android + iOS guide)

### Blockchain / Chain
- [x] Genesis JSON builder (`GET /api/chain/genesis.json`) — builds real Geth genesis from DB token_operations
- [x] PremineManager "Download from DB" button
- [x] Geth-based node setup scripts (`public/docker/`, `public/scripts/`)
- [x] `GET /scripts/:scriptName` — serves bash scripts as `text/plain`
- [x] Chain IDs: mainnet=198282, testnet=198281

### Mining
- [x] Mining pool backend (`server/miningPool.ts`) with sessions, jobs, share submission
- [x] `GET /api/mining/pool-stats` — live stats
- [x] `POST /api/mining/rpc` — JSON-RPC proxy to pool
- [x] `GET /api/mining/leaderboard` — top 25 miners by earned GYDS
- [x] Leaderboard table with gold/silver/bronze medals in Pool Stats tab
- [x] Pool Activity chart (area chart: active miners + difficulty, rolling 5-min window)

### Test Node Manager
- [x] 7 node types per network: rpc, lite, fullnode, boostnode, validator, genesis, bootnode
- [x] 2 networks: mainnet (198282), testnet (198281)
- [x] Start / Stop / Auto-boot toggle per node
- [x] Per-node live logs panel (2s polling)
- [x] Global node log file viewer with search + filter presets
- [x] `POST /api/admin/test-nodes/:network/:type/console` — Geth JS console proxy
- [x] NodeConsole UI component — terminal with command history (↑↓), shortcut buttons, color-coded output
- [x] Sync check panel (block height comparison across networks)

### Alerts & Notifications
- [x] Telegram alerts — faucet, governance vote, buy/cashout status, **node offline**, **large bridge transfer**, **new governance proposal**
- [x] Discord webhook alerts — node offline, large bridge transfer (≥10,000 tokens), new governance proposal (`DISCORD_WEBHOOK_URL` env var)
- [x] In-app notification bell (user_notifications table, live polling)

### Developer / API
- [x] API key CRUD — `GET/POST /api/keys`, `DELETE /api/keys/:id`
- [x] API key table (api_keys): UUID, name, prefix, SHA-256 hash, scopes, request count/limit, expiry, revoked flag
- [x] Developer page — API Keys tab, Usage, Webhooks, Endpoints, Playground, SDKs
- [x] Audit log table + `GET /api/audit-logs` (user scoped) + Admin Audit Log tab viewer

### Payments & Revenue
- [x] Payment methods + buy_requests tables; 5 seeded defaults (PayPal, MMG Guyana, Bank GY, VISA/MC, Crypto)
- [x] cashout_requests with payment_method column
- [x] Admin → Payments tab (PaymentMethodsManager) — methods toggle/edit, buy/cashout approve/reject
- [x] Revenue dashboard — trust_payments, stablecoin creation fees, insurance premiums, bridge fees, buy/cashout; 30-day daily + 12-month monthly breakdown

### URL / Domain
- [x] Dashboard URL: `https://app.netlifegy.com`
- [x] Icon URL: `https://app.netlifegy.com/icon.png`
- [x] Install script `DASHBOARD_URL` default → `https://app.netlifegy.com`
- [x] Mining setup guide URLs → `app.netlifegy.com`
- [x] Subdomains unchanged: rpc., explorer., ws., vpn., testnet-rpc.

---

## 🔲 Pending / In Progress

### High Priority

- [ ] **Make user-created tokens real on-chain contracts (GRC-20 / GRC-721 / GRC-1155)** — `TokenFactory.tsx` currently invents a random address and `tx_hash`; `POST /api/tokens` only stores metadata. It does not deploy a contract.
  - [ ] Add `contracts/GRC20Token.sol`, `contracts/GRC721Token.sol`, `contracts/GRC1155Token.sol`, and `contracts/GydsTokenFactory.sol` (or document and test a direct-deployment alternative). Implement the selected standard, creator/authority rules, initial supply, and a `TokenCreated` event.
  - [ ] Update `src/components/token/TokenFactory.tsx` to have the connected wallet sign and submit the real deployment transaction on mainnet (chain ID 198282); do not fall back to `user:<id>` as a deployer.
  - [ ] Update `server/routes.ts` so token metadata is accepted only after checking the real transaction receipt, deployed address/code, creator, and chain ID. Remove fabricated address/transaction hashes and reconcile the GYDS fee burn with an actual confirmed chain operation.
  - [ ] Add isolated Hardhat tests for each supported contract, authority choices, initial supply, transfer, revert cases, and factory events. Keep these tests isolated from unrelated legacy AMM compile blockers.
  - [ ] **Canonical Go fullnode files to verify/update only where tests expose a gap:**
    - `evm/engine.go` — EVM execution and contract-creation transactions.
    - `core/chain.go` — transaction inclusion, contract state, receipt persistence, and restart recovery.
    - `rpc/server.go` — JSON-RPC deployment/call/read methods; `eth_getLogs` currently returns an empty list and needs real receipt-log filtering for token events.
    - `core/evm_integration_test.go` and RPC tests — deploy compiled token bytecode through a signed raw transaction; verify receipt/status, `eth_getCode`, `eth_call`, transfer, event logs, and persistence after restart.
  - [ ] Do not add a separate Go implementation for each token standard: the canonical node already embeds geth's EVM and exposes raw-transaction submission, receipts, code, calls, and gas estimation. Use Go changes for missing generic EVM/RPC behavior; keep token standards in Solidity.
- [x] **Create a safe Go fullnode installer** — scope is node-only; `public/scripts/install-fullnode-service.sh` verifies the canonical origin, tests/builds before updating, fast-forwards only, preserves existing service/data, and rolls back the prior binary if startup fails.
  - [x] Keep the dashboard application, database, firewall, and Nginx untouched; new-service RPC/dashboard bind to localhost through build-worktree-only hardening, while existing listener settings stay unchanged.
  - [x] Add installer safety checks to `scripts/test-scripts.sh`.
- [x] **Pull the app repository before local node work** — the former separate fullnode-repository workflow is superseded; node source now stays in local project bundles, with future repository criteria in `nodes-requirements.md`.

- [x] **Real SMTP email verification** — Nodemailer delivery is wired through `server/email.ts` and the SMTP settings are available in Admin → Server Config. Without `SMTP_HOST`, development safely logs the message instead.
- [ ] **Production Geth node** — genesis.json is correct; deploy a real Geth binary on a VPS, run `geth init genesis.json`, and peer the test nodes to the live network.
- [x] **WireGuard VPN provisioning (deferred server connection)** — the app generates peer/client configuration and QR data; connect it to the user's existing WireGuard server during server setup when details are available, otherwise skip and leave it for later.
- [ ] **Validator registration on-chain** — current validator dashboard is mock data. Deploy a Solidity `ValidatorRegistry` contract on chain 198282 and wire `validator_register` RPC method.
- [ ] **Block explorer real data** — Explorer reads from `network_snapshots` seeded by a cron (`server/chainSync.ts`). Ensure `rpc.netlifegy.com` is live so the cron populates real data.
- [ ] **External miner project** — see `MINER_REPOSITORY.md`; audit/remove the upstream tracked `.env` and rotate any exposed secrets before adding it as a submodule or copying code.

### Medium Priority

- [x] **Cross-chain bridge backend** — `POST /api/bridge/transfer` now creates a pending request, validates destination/amount/fee, and emits a signed `bridge.initiated` webhook when `BRIDGE_RELAYER_WEBHOOK_URL` is configured. The UI and history consume the real pending-transfer API without minting before relayer confirmation.
- [ ] **DeFi swap real liquidity** — Swap tab calls a mock AMM. Wire to a deployed UniswapV2-style AMM contract on chain 198282, or integrate a DEX aggregator API.
- [ ] **NFT minting** — NFT page has UI but no `POST /api/nft/mint`. Deploy an ERC-721 contract and wire `ethers.js` from the server signer.
- [ ] **Governance proposals on-chain** — Deploy a `GovernorBravo`-style contract; wire `POST /api/governance/propose` and `POST /api/governance/vote`.
- [ ] **RWA (Real-World Assets)** — UI-only. Define tokenization flow; deploy ERC-1400 or ERC-3525 contract.
- [ ] **MultiSig wallet backend** — `POST /api/multisig/create` and `POST /api/multisig/sign` need implementing (consider Gnosis Safe contract).
- [x] **Analytics real data** — Analytics page already fetches /api/network-snapshots (live TPS/validators/stake charts); GET /api/network-snapshots endpoint added; mining calc uses live overview data.
- [x] **API key rate limiting middleware** — `requireApiKey` middleware in routes.ts validates X-API-Key header (SHA-256 hash lookup), enforces per-key monthly request limit, and applies `publicApiLimiter` (60 req/min). Usage incremented async on every hit.
- [x] **Public REST API endpoints** — `GET /api/public/chain`, `/api/public/tokens` (paginated), `/api/public/stats` — all require X-API-Key; returns chain/token/validator/node aggregate data.

### Low Priority / Nice to Have

- [x] **SMTP / push notifications** — Email on governance vote + bridge completion wired; `sendStakingRewardEmail` added to email.ts; all gated on SMTP_HOST. Bell notifications sent on bridge complete.
- [x] **Leaderboard persistence** — `mining_payouts` table created at runtime in GET /api/mining/leaderboard; leaderboard merges token_operations + mining_payouts; POST /api/admin/mining/payout added.
- [x] **Node console history in localStorage** — `NodeConsole` in TestNodeManager.tsx initializes `cmdHistory` from `localStorage` (key `gyds_console_hist_${network}_${type}`) and persists it via `useEffect` on every change. Up to 50 commands retained.
- [x] **Mobile WireGuard config QR** — `GET /api/wireguard/config.qr` generates WireGuard peer config from user's latest approved node and returns a QR PNG via the `qrcode` package.
- [x] **Miner binary distribution** — `public/miner-download/gyds-miner.tar.gz` contains the standalone Node.js miner, installer, worker, dashboard, config example, and setup guide. Download links use the canonical app domain.
- [x] **Admin monitoring alerts** — `GET /api/admin/monitoring` now fires Discord webhook + bell notifications to admin/founder users when: all validators inactive, all RPC down, or DB unavailable. Returns `alerts[]` array in response.
- [ ] **CSP nonce / strict-dynamic** — Current CSP uses `unsafe-inline` (needed by Vite HMR). For production, generate per-request nonces and remove `unsafe-inline`.
- [ ] **i18n / localization** — UI is English-only. `react-i18next` scaffolding would allow community translations.
- [x] **Discord webhook UI** — Added "Discord Alerts" section to Admin → Server Config with a URL field; value written to `.env` + `gyds-config.env` on save; docs inline explaining which events trigger alerts.
- [x] **Orderbook real backend** — `GET /api/orderbook/depth` aggregates open orders into bid/ask price levels with cumulative depth; real spread computed; recent trades returned from orders table.
- [x] **Transaction history pagination** — GET /api/transactions now accepts `limit` (max 200) and `offset` query params; returns `{transactions, total, limit, offset}` for proper cursor-style pagination.

---

## 🏗️ Architecture Notes

| Layer | Tech | Notes |
|-------|------|-------|
| Frontend | Vite 5 + React 18 + TypeScript | Port 5000 dev, served statically in prod |
| Backend | Express.js + Passport.js | Port 5001, sessions in PostgreSQL via `connect-pg-simple` |
| DB | PostgreSQL (Replit managed) | Drizzle ORM, see "DB schema push" below |
| Auth | Passport local + Web3 sig | Roles: `user`, `admin`, `founder` |
| Chain | Geth-compatible EVM | Chain ID 198282, genesis built from DB |
| Styling | Tailwind CSS + shadcn/ui | GlassCard, Badge, Button, Switch, Tabs, etc. |
| State | TanStack Query + AuthContext | Supabase shim routes all calls to Express API |

### Key env vars
```
DATABASE_URL          Replit PostgreSQL (auto-set)
SESSION_SECRET        Express session secret (auto-set)
FOUNDER_PASSWORD      Override default founder password
ADMIN_PASSWORD        Override default admin password
FOUNDER_WALLET        Override default founder wallet (0x6422d12b…)
VITE_RPC_LAN          Optional LAN RPC endpoint for frontend
DISCORD_WEBHOOK_URL   Discord channel webhook for node/bridge/governance alerts
TELEGRAM_BOT_TOKEN    Telegram bot for per-user alerts
```

### Running locally
```bash
npm run dev        # Express (5001) + Vite (5000)
npm run build      # Production build
```

### DB schema push (Replit workaround)
`drizzle-kit push` requires a TTY and hangs in Replit. Use instead:
```bash
npx drizzle-kit generate --name my_migration
cat drizzle/migrations/XXXX_my_migration.sql | psql "$DATABASE_URL"
```

---

## 🐛 Known Issues / Tech Debt

- **testNodes.ts simulates Geth responses** — When a real Geth node runs on the same port, responses come from the real node (correct and intentional).
- **Supabase shim** — `src/integrations/supabase/client.ts` routes all calls to Express. Do NOT install real Supabase credentials; that would break routing.
- **Layout import** — Must use `import { Layout } from '@/components/layout/Layout'` (named export, lowercase folder). `@/components/Layout` causes a Vite 500.
- **`npm run db:push` hangs** — Always use `drizzle-kit generate` + `psql` pipe workaround in Replit.
- **IP 190.108.214.85** — High-traffic attacker detected in monitoring logs (XSS + DDoS bursts). IP blocking is currently disabled (monitor-only). Enable via Admin → Security when ready for production.
- **Light theme partial coverage** — CSS variables cover all standard UI tokens. Custom glow effects (`neon-text`, `neon-glow`) are still dark-optimised and may look off in light mode.

---

## 🐛 Reported Issues (2026-07-25)

- [x] **Balance shows 0 after admin mint on mainnet** — `netClause` in `/api/user/balance` was missing `$` before placeholder index. Fixed.
- [x] **txNetClause same missing-`$` bug** — transactions network filter had same issue. Fixed.
- [x] **Balance card always showed "Mainnet" regardless of running nodes** — Fixed: 'all' queries without network scope and shows "All Networks" badge.
- [x] **Genesis node `web3.version` returned null** — Fixed: explicit `web3_clientVersion` case added.
- [x] **Genesis node block showed 0 initially then synced** — Fixed: now syncs with shared chain timer on start.
- [x] **Genesis node peers = 0** — Fixed: initialised to 4 peers, peer-sync timer added.
- [x] **Mining page accessible to all users** — Fixed: restricted to admin/founder only.
- [x] **Login "Invalid username or password" on server** — Seed had premature `return` skipping account creation. Fixed: seed now always upserts founder + admin accounts on startup.
- [x] **Database connection drops** — pg pool had zero config. Fixed: keepAlive, idleTimeout, connectionTimeout, min:2 warm connections, pool error handler.
- [x] **Coin logos not showing in Swap / Wallet** — No fallback to static files. Fixed: `/gyds-coin.jpg`, `/gyd-coin.png`, `/gusd-coin.png` used as fallback.

---

## ✅ 2026-08-06 — Security-check controls & chain-ID migration

- [x] **Admin UI for security-check tuning** — `src/components/admin/CaptchaSecuritySettings.tsx` (Admin → Health) edits rolling-window thresholds, alert cooldowns, offline-fallback replay expiry (default 2 min) and replay-memory multiplier live, with no redeploy.
- [x] **Runtime settings store** — `server/captchaSettings.ts` seeds from env, persists to `.gyds-captcha-settings.json`, clamps every value, and is read live by `server/captcha.ts` + `server/captchaAlerts.ts`.
- [x] **Endpoints** — `GET/PUT /api/auth/captcha/settings`, `POST /api/auth/captcha/settings/reset`, `POST /api/auth/captcha/attack-mode` (admin/founder only).
- [x] **Server-side feature flag for attack conditions** — failure signals feed an attack detector; when the threshold trips (or an admin forces it), the offline fallback is disabled server-side (`isFallbackAllowed()`), while server-side verification keeps working whenever the API is reachable. `CaptchaWidget` honours the flag via `fallbackAllowed` on `/api/auth/captcha` (cached for offline cases) and shows a lockdown message instead of issuing a local challenge.
- [x] **Chain ID migration 13370 → 198282** (hex `0x343A` → `0x3068a`) across 131 files: Go node configs/genesis, Solidity + Hardhat, docker/portainer stacks, install scripts, edge functions, server RPC config, frontend network config and docs.

---

## ✅ 2026-09-06 — Admin treasury wallet screen

- [x] **Treasury Wallets tab** — `src/components/admin/TreasuryWallets.tsx`, wired into Admin → Tokens & Finance. Shows the founder + 5 reserved genesis wallets with live GYDS balances vs allocation, a send form (source wallet picker, recipient, amount, quick-fill buttons for other treasury wallets, client + server balance check) and a transaction-history table with CSV export.
- [x] Backed by existing `GET /api/admin/treasury/wallets`, `GET /api/admin/treasury/transfers`, `POST /api/admin/treasury/transfer` (admin/founder only; mirrors transfers into the balance trie).

---

## 🔜 2026-09-06 — Open requests (queued)

- [ ] **Run the genesis seed against the live PostgreSQL database** — must be executed on the user's own server (`seedGenesisAllocations()` runs on boot in `server/seed.ts`). Then verify founder wallet shows real GYDS and can send to a reserved wallet via Admin → Treasury Wallets.
- [x] **PostgreSQL connection guide for production settings** — documented `DATABASE_URL` wiring, runtime `.env` paths, PostgreSQL host vs. pgAdmin, SSL, and connection verification in the production template and install guide.
- [ ] **Wallet page: mint / transfer / burn screens** — consolidate into `src/pages/Wallet.tsx` with live on-chain balance polling and a transaction-history table.
- [ ] **Admin wallet page** — balances + send form + history as its own admin tab (partially covered by Treasury Wallets; needs per-user wallet view).
- [ ] **Wire wallet login to a real blockchain node** — signing and balance updates on-chain via `GYDS_RPC_URL`, not database-only. Requires the Go node stack running on the user's server.

### Credentials (default bootstrap accounts, seeded on every startup)
- Founder — username `founder`, password from `FOUNDER_PASSWORD` env (default `password`)
- Admin — username `admin`, password from `ADMIN_PASSWORD` env (default `password`)
- Change these immediately by setting `FOUNDER_PASSWORD` / `ADMIN_PASSWORD` in `.env` and restarting.

---

## 2026-11-04 — Master installer debugging

- [x] Reject unknown/conflicting modes, support `--redeploy`, forward requirements options separately, and propagate unattended mode to child installers.
- [x] Preflight child scripts before any package installation; report failures without printing commands or credentials.
- [x] Fix PostgreSQL client-only helper ordering and hide connection credentials during its read-only check.
- [x] Preserve existing firewall rules and allow the current SSH connection's port instead of resetting UFW.
- [x] Run isolated execution regressions and the existing shell-script suite; `python3 scripts/test-install.py`, `python3 scripts/test-install-all-nodes.py`, and `bash scripts/test-scripts.sh` all pass. Installation on the target server is not performed here.

---

## 2026-12-08 — Database review and remote RPC check

- [x] Replaced the saved `DATABASE_URL` through the secure secret form and aligned the local `DB_NAME` override with the database named by the new connection.
- [x] Connected read-only and scanned public table text/JSON fields for whole-word `demo`, `mock`, `sample`, and `test` markers. Found zero candidates and deleted no records.
- [x] Tested `https://rpc.netlifegy.com` with JSON-RPC `eth_chainId` and `net_version`, plus `/`, `/health`, and `/api/health`. Every request returned Cloudflare 502, so the remote origin node could not be verified.
- [ ] Re-test the RPC after the remote origin service and reverse proxy are reachable; the app HTTP health check was not available locally on port 5001.

## 2026-12-21 — Installer scope clarification

- [x] Clarify that option 4 / `install-all-nodes.sh --all` installs the standard bootnode + fullnode + lite-node bundle, not validator, genesis, or dedicated RPC roles; document the scope in installer prompts and usage comments.
- [x] Add source preflight checks for required node Go modules and entry points in the master, multi-role, standalone role installers, and admin installer download flow; reject incomplete bundles before package installation or credential creation.
- [x] Add regression coverage for missing selected sources and verify no child installer or credential setup runs before preflight passes.

---

## 2026-12-27 — GYDSchain GYDSwap — Master Development Roadmap

**Project:** GYDSwap and Bridged USDT  
**Repository:** https://github.com/hc172808/guardian-chain  
**Production network:** GYDSchain  
**Production Chain ID:** 198282  
**Development approach:** Testnet first  
**Funding:** Personal wallet  
**Initial liquidity:** Configurable, awaiting owner approval

### PHASE 1 — Existing Repository Inspection

Inspection was read-only (GitHub API, 2026-12-27). Nothing was compiled, run, or deployed.

- [x] Inspect the complete existing GitHub repository. — Reviewed root, `contracts/`, `src/config/`, `src/lib/`, `server/`. Findings below.
- [x] Identify the existing GYD contract. — **No GYD Solidity contract exists in the repo.** `src/config/contracts.ts` has `GYD: 0x000…000`. Resolved by decision D2: a new GYD token contract will be written and deployed to testnet first.
- [x] Identify the existing GYDS contract. — GYDS is the **native coin** (not ERC-20). `contracts/WGYDS.sol` wraps it. `contracts/token-source/GydsToken.sol` is a generic fixed-supply GRC-20 template, not GYDS.
- [x] Identify existing RPC and wallet integrations. — `src/config/network.ts`: mainnet 198282 / testnet 198281 / devnet 198283, same-origin `/api/rpc?network=` proxy, backups rpc2/rpc3, EIP-6963 + MetaMask/Trust/Phantom discovery, `wallet_addEthereumChain` with chain-ID pre-check, `switchToNetwork()`. Server side: `server/chainRpc.ts`, `server/rpcIdentity.ts`, `server/walletChallenge.ts`.
- [x] Identify existing explorer integration. — `explorer.netlifegy.com`, `testnet-explorer.netlifegy.com`, `devnet-explorer.netlifegy.com`; in-app Explorer reads `network_snapshots` (cron). Real data blocked on RPC (see 2026-12-08).
- [x] Identify existing frontend and backend frameworks. — Vite 7 + React 18 + react-router 6 + ethers 6; Express 5 + Passport + Drizzle/PostgreSQL; contracts on Hardhat 2.29 + Solidity 0.8.20 + OpenZeppelin 5.
- [x] Identify existing deployment tools. — `contracts/scripts/deploy.ts` (dry-run by default, requires `CONFIRM_GYDS_MAINNET_DEPLOYMENT=true`, writes addresses to root `.env`). It refused any chain other than 198282 (fixed in Phase 2, see below). Server deploy: `public/scripts/deploy-dashboard.sh`, `setup-server.sh`, PM2.
- [x] Document existing contract addresses. — **All addresses are `0x000…000` placeholders** for mainnet and testnet (WGYDS, Factory, Router, Farm, Pairs, USDT, GYD, USDC, WBTC, WETH). No GydsSwap contract has been deployed. `INIT_CODE_HASH` in `src/config/contracts.ts` is unverified.
- [!] Identify dependencies and vulnerabilities. — `npm audit` / static analysis could not be run (no build environment here). Issues seen by inspection:
  - **Root `.env`, `.env1` and `gyds-config.env` are tracked in Git.** If they contain real secrets, rotate them and remove them from Git history.
  - `README.md` publishes the default founder username and password — change it on every server.
  - `hardhat`, `solc`, `@nomicfoundation/hardhat-toolbox` are in the frontend `dependencies` (should be dev/contracts-only).
  - Existing swap contracts are **custom** (`GydsSwapPair/Factory/Router/Farm/GLPToken`), not audited Uniswap V2 code. Factory adds a custom $10,000 market-cap TWAP launch gate. `feeToSetter` is a single EOA (no multisig/timelock).
  - Several `vite.config.ts.timestamp-*.mjs` build leftovers are committed.
- [x] Do not overwrite working infrastructure. — Standing rule. Legacy contracts and deploy script are kept; new work goes in new folders.
- [x] Create an implementation plan before modifying files. — See "Implementation plan" below.

#### Decisions (owner)
- **D1 — AMM codebase: DECIDED 2026-12-27 →** use unmodified Uniswap V2 core + periphery, keeping the existing `WGYDS`. The custom `GydsSwap*` contracts become legacy (kept, not deployed going forward). The $10,000 market-cap gate and Farm are not part of the new exchange unless separately reviewed.
- **D2 — GYD token: DECIDED 2026-12-27 →** write and deploy a new GYD token contract, testnet (198281) first. Mainnet only after explicit owner approval.
- **D3 — Testnet chain ID (open):** confirm 198281 is the live testnet and that `testnet-rpc.netlifegy.com` is reachable. Check with `npm run check:testnet` in `contracts/`.
- **D4 — Admin keys (open):** multisig signer set and threshold, and timelock delay.

#### Blockers
- `rpc.netlifegy.com` returned Cloudflare 502 on 2026-12-08; testnet RPC not yet verified. No on-chain task can be tested until a node is reachable.
- Compile/test/deploy must run on the owner's machine or server; results must be pasted back before tasks are marked done.

#### Implementation plan (Phases 2–6)
1. **Phase 2:** add `gydstestnet` (198281) and `sepolia` networks to `contracts/hardhat.config.ts` (RPC URLs and keys from env only); make `deploy.ts` network-aware (testnet default, mainnet still needs explicit confirmation); write addresses to `deployments/<network>.json`; add a read-only `scripts/check-network.ts` that verifies `eth_chainId`/`net_version`. **Code committed 2026-12-27 (68a8e0f), awaiting owner test run.**
2. **GYD token (D2):** OpenZeppelin ERC-20 with role-restricted minting and a hard supply cap; unit tests; testnet deploy script. GYD is never counted as backed by DEX liquidity (rule 7).
3. **Phase 3:** add unmodified Uniswap V2 core/periphery in `contracts/gydswap-v2/` with its own Hardhat config so legacy code is untouched; wire to `WGYDS`; compute and record the real `INIT_CODE_HASH`; `feeToSetter` set to a multisig behind a timelock (needs D4); unit + integration tests.
4. **Phase 4:** `contracts/bridge/`: `IBridgeAdapter` interface, `MockUSDT` (testnet-only, name clearly marked), `SourceEscrowSim`, `WrappedUSDT` (mint/burn restricted to bridge role), message nonce replay protection, per-window rate limits, deposit/withdrawal events, reconciliation view. Real bridging stays disabled.
5. **Phase 5:** pool-creation script with `AUTO_ADD_LIQUIDITY=false` default and amounts read from config; never moves funds without explicit confirmation.
6. **Phase 6:** extend the existing DeFi page (`src/components/defi/`) to read `deployments/<network>.json` addresses and the existing wallet/network modules.

### PHASE 2 — Network Configuration

Code committed 2026-12-27 (commit 68a8e0f). Items stay `[ ]` until the owner runs the checks below and pastes the output.

- [ ] Configure GYDSchain mainnet Chain ID 198282. — `gydschain` network (198282) kept; mainnet key `DEPLOYER_PRIVATE_KEY` loaded only for this network. Awaiting test.
- [ ] Obtain and configure the separate GYDSchain testnet Chain ID. — `gydstestnet` network added with chain 198281 (pending D3 confirmation).
- [ ] Configure testnet RPC. — `GYDS_TESTNET_RPC_URL` (default `https://testnet-rpc.netlifegy.com`), key `TESTNET_DEPLOYER_PRIVATE_KEY`. Awaiting `npm run check:testnet`.
- [ ] Configure Sepolia RPC. — `sepolia` network (11155111), `SEPOLIA_RPC_URL`. Awaiting `npm run check:sepolia`.
- [ ] Configure network switching. — Frontend `src/config/network.ts` already supports mainnet/testnet switching; deploy scripts now pick the network via `--network` and refuse a mismatched chain ID (`scripts/lib/networks.ts`).
- [ ] Configure wallet connection. — Existing frontend wallet discovery is unchanged; to be verified against the testnet once reachable.
- [ ] Verify chain ID and RPC responses. — `scripts/check-network.ts` (read-only). Awaiting output.
- [ ] Test wallet transactions. — Blocked until the testnet RPC is reachable and a funded testnet-only wallet exists.

**Owner test commands (run in `contracts/`):**
```bash
npm install
npx hardhat compile
npm run test:networks      # guard unit tests, no network needed
npm run check:testnet      # read-only
npm run check:sepolia      # read-only
```

### PHASE 3 — GYDSwap Smart Contracts

- [ ] Integrate audited Uniswap V2 core.
- [ ] Integrate audited Uniswap V2 periphery.
- [ ] Deploy Factory.
- [ ] Deploy Router.
- [ ] Deploy Pair implementation.
- [ ] Configure protocol fee settings.
- [ ] Configure multisig administration.
- [ ] Configure timelock.
- [ ] Verify contract source code.
- [ ] Write unit tests.
- [ ] Write integration tests.

### PHASE 4 — Bridged USDT Infrastructure

- [ ] Research Ethereum USDT source integration.
- [ ] Confirm bridge provider supports GYDSchain.
- [ ] Evaluate Chainlink CCIP and other established providers.
- [ ] Implement provider-independent bridge interface.
- [ ] Deploy MockUSDT for testnet.
- [ ] Deploy simulated source-chain escrow.
- [ ] Deploy test WrappedUSDT.
- [ ] Implement authenticated message verification.
- [ ] Implement replay protection.
- [ ] Implement rate limiting.
- [ ] Implement minting and burning restrictions.
- [ ] Implement deposit tracking.
- [ ] Implement withdrawal tracking.
- [ ] Implement bridge reconciliation.
- [ ] Test failed and delayed transfers.
- [ ] Test duplicate message attacks.
- [ ] Document bridge recovery procedures.

IMPORTANT: Do not activate real USDT bridging until a provider confirms GYDSchain support and the complete bridge integration passes independent security review.

### PHASE 5 — Liquidity Pools

- [ ] Create GYD/WrappedUSDT pool.
- [ ] Test initial pool pricing.
- [ ] Test liquidity deposits.
- [ ] Test liquidity withdrawals.
- [ ] Test LP token accounting.
- [ ] Test swaps in both directions.
- [ ] Test slippage protection.
- [ ] Test price impact.
- [ ] Test fee accounting.
- [ ] Create GYD/GYDS pool after approval.
- [ ] Create GYDS/WrappedUSDT pool after approval.
- [ ] Implement liquidity monitoring.

Initial liquidity must remain configurable.

AUTO_ADD_LIQUIDITY must default to false.

Never transfer personal wallet funds or create an unapproved liquidity deposit automatically.

### PHASE 6 — Frontend

- [ ] Build GYDSwap homepage.
- [ ] Build Swap interface.
- [ ] Build Bridge interface.
- [ ] Build Liquidity Pools page.
- [ ] Build Add Liquidity interface.
- [ ] Build Remove Liquidity interface.
- [ ] Build My LP Positions.
- [ ] Build Trading History.
- [ ] Build Pool Analytics.
- [ ] Build Token Information pages.
- [ ] Integrate existing wallet system.
- [ ] Integrate existing explorer.
- [ ] Display network and token verification status.
- [ ] Display bridge transaction status.

### PHASE 7 — Administration

- [ ] Build liquidity administration dashboard.
- [ ] Display total value locked.
- [ ] Display pool reserves.
- [ ] Display trading volume.
- [ ] Display trading fees.
- [ ] Display LP provider information.
- [ ] Display bridge reserves.
- [ ] Display pending bridge transfers.
- [ ] Display failed transfers.
- [ ] Display reserve reconciliation status.
- [ ] Implement emergency controls.
- [ ] Implement administrative audit logs.

### PHASE 8 — Security and Auditing

- [ ] Test access control.
- [ ] Test reentrancy protection.
- [ ] Test replay protection.
- [ ] Test bridge rate limits.
- [ ] Test unauthorized minting.
- [ ] Test unauthorized withdrawals.
- [ ] Test malicious token behavior.
- [ ] Test flash-loan and price manipulation risks.
- [ ] Test liquidity accounting.
- [ ] Run static analysis.
- [ ] Run fuzz testing.
- [ ] Run invariant testing.
- [ ] Complete independent smart-contract audits.
- [ ] Complete bridge security assessment.
- [ ] Resolve critical and high-severity findings.

### PHASE 9 — Testnet Deployment

- [ ] Deploy simulated bridge.
- [ ] Deploy GYDSwap Factory.
- [ ] Deploy Router.
- [ ] Deploy trading pairs.
- [ ] Configure test tokens.
- [ ] Perform simulated bridge deposits.
- [ ] Perform simulated withdrawals.
- [ ] Add test liquidity.
- [ ] Perform test swaps.
- [ ] Test LP withdrawals.
- [ ] Verify every contract.
- [ ] Save addresses in deployments/testnet.json.
- [ ] Produce a deployment report.

### PHASE 10 — Production Readiness

- [ ] Obtain bridge provider approval.
- [ ] Complete external audits.
- [ ] Confirm source-chain USDT contracts.
- [ ] Confirm bridge backing and redemption.
- [ ] Configure production multisig.
- [ ] Configure timelock.
- [ ] Configure monitoring and alerts.
- [ ] Review initial liquidity allocation.
- [ ] Obtain explicit owner approval.
- [ ] Prepare mainnet deployment.
- [ ] Deploy in controlled stages.
- [ ] Verify all production contracts.
- [ ] Publish addresses and documentation.
- [ ] Open public trading only after all launch requirements pass.

### DEVELOPMENT RULES

1. Maintain this todo.md throughout development.
2. Mark completed tasks only after testing.
3. Record blockers and outstanding decisions.
4. Never fabricate contract addresses or deployment results.
5. Never use production private keys in development.
6. Never use MockUSDT as real USDT.
7. Never count DEX liquidity as GYD redemption collateral twice.
8. Never enable unrestricted bridge minting.
9. Never deploy to mainnet without explicit approval.
10. Commit changes to Git in logical stages.

**FINAL DELIVERABLE:** A tested, documented, secure GYDSwap exchange with simulated USDT bridging, functioning liquidity pools, wallet integration, administration dashboard and a production integration path for a verified cross-chain bridge.
