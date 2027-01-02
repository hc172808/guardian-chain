# GYDSchain independent blockchain audit

Audit date: 2027-01-01 UTC. Status: source audit completed; production infrastructure inspection blocked pending operator evidence. No production initialization, data deletion, database write, contract deployment, or service replacement was performed.

## Scope and provenance

- Inspected the current project and the complete public `hc172808/guardian-chain` source archive at commit `888b358abed5e78e4b27b51f11ed92fe4c91c85e` (GitHub main at audit time). The recursive GitHub tree contained 1,112 entries and was not truncated. The safely extracted archive contained 1,113 entries, 48,011,647 unpacked bytes; repository metadata and links were excluded.
- Local inventory, excluding dependencies, repository metadata and generated server output: 920 files, including 121 Go, 10 Solidity, 64 shell, 198 TypeScript, 223 TSX and 32 SQL files. The critical consensus, RPC, installer and package files compared with GitHub were identical before this request's compiler corrections.
- Inspected the current remote `hc172808/gyds-explorer/main/node-setup.sh` as external installer source, without executing it. This external branch is not a reproducibly pinned dependency.
- Read-only public RPC probes: `eth_chainId` at `https://rpc.netlifegy.com` and `https://boost.netlifegy.com` both returned HTTP 502 and non-JSON bodies. Neither endpoint's chain identity, genesis or live consensus can be verified from these results. A 502 does not identify the failing origin configuration.
- No SSH access or remote PM2, systemd, Nginx, Cloudflare, validator-key or database-row inspection was available. Source files are not evidence of installed services, live balances, reserves, or finality.

## 1. Existing architecture

The browser application is React 18 + Vite 7 + React Router 6 + Tailwind 3, not Next.js. It includes explorer, wallet, admin, mining, token and DeFi screens. `package.json` also runs an existing self-hosted Express API through `server/index.ts`, with Passport/session authentication and Drizzle/pg PostgreSQL access. Lovable Cloud functions coexist with this API; these are separate authentication/data paths and must not be assumed interchangeable.

There are several incompatible node paths:

| Path | Actual implementation | Migration disposition |
| --- | --- | --- |
| `public/blockchain-go` | Custom Go transaction/state types and partial consensus/RPC/network handlers | Preserve as historical source, not the independent production execution engine |
| `node-fixes/{fullnode,rpcnode,genesis,boostnode,validatornode}` | Separate custom Go role modules, timer-driven block creation and partial RPC | Replace chain execution/consensus; retain useful deployment conventions after adaptation |
| `fullnode-repull` | Another custom Go client, including random synthetic transactions | Quarantine from acceptance and production paths |
| `public/docker/Dockerfile.geth`, `docker-compose.geth.yml` | Geth 1.13.14 / Clique Proof of Authority | Actual EVM technology, but not the required stake-based consensus |
| `install.sh` options 3/4 | Delegates to external `gyds-explorer/node-setup.sh`; option 4 installs dashboard + one MAIN node | Do not describe this as a multi-validator PoS deployment |
| Remote `gyds-explorer/node-setup.sh` | Pins Geth `1.13.15-c5ba367e`, creates Clique genesis and keystore accounts | Existing network compatibility path only; replacement requires a new client-specific installer |

The database is application/indexing state, not a blockchain consensus engine. A PostgreSQL row labeled confirmed does not establish an EVM transfer or genesis allocation.

## 2. Components to preserve

- Existing UI, navigation, account handling, monitoring and operator workflows, subject to regression testing.
- EVM wallet tooling (`ethers`), Solidity/OpenZeppelin and Hardhat tooling. Ethereum-compatible libraries are not Ethereum-network dependencies.
- GYDSwap contracts: factory, router, pair, farm, GLP and WGYDS. `WGYDS.sol` wraps native coin for AMM use; it is not a replacement native currency.
- Existing guarded contract deployment helpers in `contracts/scripts/lib/networks.ts`: expected chain checks, separate testnet deployer key and explicit mainnet broadcast confirmation.
- Private, reusable installer credentials; APT helpers; firewall preservation; service ownership conventions; update/rollback mechanisms. Their existence is not proof of successful deployment.
- Existing authentication privacy helper `server/authUser.ts` and wallet challenge verification. Account login signatures are not the chain's transaction signature format.
- Existing data until a separately reviewed migration establishes ownership, source height, supply and reconciliation.

## 3. Protocol and security blockers

### Critical: consensus is not demonstrated PoS

`public/blockchain-go/internal/consensus/pos.go` has an empty `proposeBlock`, a key loader returning nil, zero-address derivation, and `verifyVoteSignature` returning true. Votes are keyed by height/validator rather than verified block-specific quorum certificates. This cannot establish authenticated consensus finality.

`node-fixes/fullnode/consensus/pos.go` assigns synthetic stake of 1,000 and calls `MintBlock` on a local timer using round-robin addresses. There is no demonstrated distributed stake-verified vote/commit protocol in that path. `fullnode-repull/consensus/pos.go` generates a random number of synthetic transactions with successful status during block production. Neither is acceptable testnet evidence.

Clique configuration in the Geth Docker path, the dashboard genesis exporter (`server/routes.ts:4577–4645`), and the remote node-setup script is Proof of Authority, not genuine Proof of Stake. Renaming validator roles or adding a staking UI does not change that.

### Critical: EVM RPC names hide incomplete execution

`public/blockchain-go/internal/rpc/eth_handlers.go` explicitly reports no smart-contract support, returns empty code/call/logs, null receipts, a fixed peer count, and an unimplemented raw-transaction parser. `internal/blockchain/blockchain.go:543–566` has unimplemented public-key recovery and SHA-256 placeholder address derivation rather than working EVM transaction verification.

`node-fixes/fullnode/rpc/server.go:136–180` returns fixed balances, random nonces, a short random raw-transaction hash, empty code/calls and null receipts. A successful HTTP/JSON response here cannot prove a successful transfer or Solidity execution. `core/transaction.go` also fabricates transaction signature components. Equivalent role paths require replacement, not piecemeal fake-data patches.

### High: P2P connectivity does not prove synchronization

`public/blockchain-go/internal/network/p2p.go` fabricates peer identity in its handshake and `sendToPeer` returns nil without sending. `node-fixes/common/p2p/identity.go` has useful signed Ed25519 identity exchange, but its listener discards subsequent traffic with `io.Copy(io.Discard, conn)`; its hello does not bind the genesis hash. Peer counts alone do not prove block propagation, finality or state sync.

### High: genesis, balances and supply disagree

- `public/blockchain-go/internal/genesis/genesis.go` describes 1 billion GYDS using six low-number placeholder recipient addresses and hashes serialized configuration with SHA-256. That checksum is not an EVM client's block-zero hash.
- `node-fixes/fullnode/core/genesis.go` instead allocates 100,000 + 50,000 + 50,000 GYDS with fixed state/transaction roots.
- `server/reservedWallets.ts`, `src/config/wallets.ts`, `shared/schema.ts`, `server/startup-migrate.ts` and the dashboard genesis exporter use 3 billion GYDS. This conflicts with the earlier 1-billion requirement; no supply or live balances were rewritten during the audit.
- `server/seed.ts:250–303` creates confirmed premine database records with `genesis:<key>` identifiers. These are not transaction hashes or proof of on-chain state.
- `core/chain.go` restores stored height but initializes its tip to genesis; `AddBlock` checks height without demonstrating parent/state/validator authentication. This is a recovery and chain-integrity blocker.

Resolve supply and recipient ownership in a new canonical testnet manifest before generating genesis. Separate premine allocations from reward issuance; never allocate the full cap and then mint rewards beyond it accidentally.

### High: stablecoin backing is not established

`contracts/UserStablecoin.sol` is an owner-mintable ERC-20 with holder burns and owner burns from any account. It does not implement the required multi-collateral vault, reserve valuation, redemption or liquidation controls. Existing application/token modules may contain useful business flows but no independently verified GYD reserve evidence was supplied. Do not label a token backed, genuine USDT, or migrated GYD merely because a symbol/address exists.

### High: public and private boundaries need redesign

`public/docker/geth-entrypoint.sh` exposes broad HTTP APIs including debug on all interfaces with wildcard hosts/CORS and enables insecure unlock. Remote node-setup contains admin/clique APIs in role flags. Exact installed exposure is unverified. New public RPC must allow signed submission but never node-managed signing, account unlock, validator administration or debug/admin namespaces. Enforce request limits at Nginx/edge infrastructure rather than adding application backend rate-limit machinery.

`public/docker/nginx-rpc.conf` has an always-OK static health response and a WS upstream at 8546. Neither proves chain identity, finality or a healthy backend. Replace static liveness-as-health with real readiness checks in the new deployment.

### High: tracked credential-shaped values

Git tracks `.env`, `.env1` and `gyds-config.env`. `.env1` contains nonempty session-secret, treasury-private-key and founder/admin-password assignments; authenticity was not checked and values were not printed. Review privately, rotate any real exposed credentials, and remove live secret material through an explicit credential cleanup. Merely changing a template does not remove historical exposure. No secrets were exported in this report.

### Operational: installer test fixtures corrected

The original audit run had 37 of 41 installer tests passing. The four failures came from test fixtures inheriting real exported credential settings, not from credential-generation behavior. Update 2027-01-02: the fixtures now remove inherited credentials, and the node-wrapper test uses a stub clone instead of prohibited temporary Git repository creation. `python3 scripts/test-install.py` now passes 41/41 and `bash scripts/test-scripts.sh` reports 268 passed, 0 failed; ShellCheck is unavailable and remains the only warning. No installer production behavior was weakened and no server installation was performed.

The existing build log initially reported three compiler issues (driver import, Operations refresh argument, position opening-date type). Minimal corrections in those files produced a fresh `build OK` entry at 2027-01-01T03:49:23Z. No production runtime success follows from compilation alone.

## 4. External dependency classification

A targeted scan of application, server, contracts, scripts, Docker and Cloud functions found 155 references matching external-chain/provider terms. A match is not necessarily a mandatory dependency.

| Category | Evidence | Treatment |
| --- | --- | --- |
| Optional external test deployment | Sepolia RPC/chain 11155111 in Hardhat config and network helpers | Remove from the independent-chain deployment path in a later controlled stage; keep library interoperability |
| Optional cross-chain features | `src/config/bridgeChains.ts`, bridge application flows | Isolate/disable until bridge verification; core chain must run with these unavailable |
| External pricing inputs | Oracle/provider integrations | Required only for approved valuations, not chain execution/finality/sync; stale prices must stop risk-sensitive issuance |
| Software distribution | Go/npm/OpenZeppelin/Geth downloads, external node-setup GitHub branch | Build-time dependencies, not external blockchain consensus; pin releases and checksums |
| Domain drift | `explorer.gyds.network` in legacy Go RPC versus `explorer.netlifegy.com` in UI | Consolidate to verified operator endpoints, never invent live addresses |
| Optional cloud application services | Lovable Cloud functions and self-hosted API coexist | Separate from chain operation; decide application hosting explicitly without conflating account systems |

No inspected path demonstrates that Ethereum mainnet is required for block finality. Equally, no inspected bundled custom path demonstrates a functioning independent EVM+PoS network. Both statements matter.

## 5. Migration risks and recommendation

Recommend a sovereign Cosmos EVM / Cosmos SDK application with its compatible CometBFT consensus, not a standalone Geth binary arbitrarily attached to CometBFT. The architecture and approval/implementation gates are in `ARCHITECTURE.md`.

Mandatory risks to resolve: stake-authorized validator admission; quorum liveness with only two validators; conflicting native supply; verified treasury keys/addresses; fresh genesis vs historical balances; chain-ID replay isolation; incompatible custom signatures; GYD reserves/redemption; deployment addresses; reorg/receipt correctness; schema/auth separation; public RPC exposure; backups and double-sign prevention.

Owner confirmed testnet chain ID 198281 and production 198282. Keep the old network operational and all state untouched. Do not run the existing option 4 as the new PoS testnet deployment.

## 6. Evidence still required from the operator

Provide sanitized outputs, never environment files, passwords, mnemonic phrases or validator keys:

- Node client version, service names/status and actual launch flags (redact key/password arguments), PM2 process list and Nginx effective upstream/public API configuration.
- Block zero, chain ID, finalized head, peer/sync metrics from each origin node; WS handshake/subscription result.
- Cloudflare DNS/proxy/TLS and origin reachability settings for the two failing domains.
- Read-only database schema/ledger snapshot scoped to reconciliation; proof of treasury address ownership and independently verifiable reserve statements.
- Server resources, private backup storage and isolated testnet hosts. No production deployment is authorized by this audit.

## Sources for proposed client compatibility

- [Cosmos EVM architecture](https://docs.cosmos.network/evm/latest/documentation/cosmos-sdk/protocol): EVM module + Cosmos SDK + CometBFT/ABCI, using geth as a library.
- [Cosmos EVM overview](https://docs.cosmos.network/evm/latest/documentation/overview): sovereign chain, validator and fee control.
- [Supported EVM functionality](https://docs.cosmos.network/evm/latest/documentation/evm-compatibility): tooling/bytecode compatibility; exact selected release still needs tests.
- [SDK slashing](https://docs.cosmos.network/sdk/latest/modules/slashing/README): bonded validator selection, downtime and double-sign handling.

These documentation sources support architecture suitability, not a claim that GYDSchain has deployed it.