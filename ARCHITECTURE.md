# GYDSchain independent architecture

Status: proposed design, not a deployed network. Read `AUDIT_REPORT.md` for confirmed current-state findings. This design preserves existing applications while replacing incompatible chain execution and consensus.

## Identity and safety invariants

| Property | Production | Isolated testnet |
| --- | --- | --- |
| EVM chain ID | 198282 / 0x3068a | 198281 / 0x30689 (owner confirmed) |
| Native gas | GYDS, 18 decimals | Test GYDS, 18 decimals, no production value |
| History/genesis | New, after explicit migration approval | Fresh, never copied from production |
| Keys/state/configuration | Dedicated production custody | Independent throwaway test identities and funds |

The human network name, EVM replay-protection chain ID and CometBFT P2P/consensus chain identifier are distinct configuration fields. Specify a unique consensus chain string at genesis generation; do not silently use an integer EVM ID as the P2P identity. Publish a configuration checksum and the client's actual block-zero hash separately.

Regular users can hold and transfer native GYDS and pay GYDS gas. Optional sponsorship can remain as an application feature; it cannot require ETH or a custom unsigned transaction RPC. Native GYDS is not an ERC-20. WGYDS remains useful solely as a 1:1 wrapper for AMM interoperability.

## Compatible execution and consensus

Testnet evaluation candidate: Cosmos EVM `v0.8.0` and its `evmd` reference application, with the matching Cosmos SDK `v0.55.2` and CometBFT `v0.40.1` dependency set. See `CLIENT_SELECTION.md` for the verified commit, full matrix and unfinished gates. Cosmos EVM embeds EVM execution using geth as a library and supplies the ABCI application integration. Do not connect an arbitrary standalone Geth daemon to CometBFT or present Clique as PoS.

Before promoting this candidate beyond evaluation: complete a reproducible Go build, record binary checksums, test the supported fork/EIP configuration and JSON-RPC/WS behavior, and review critical upstream security fixes. The candidate is pinned but not built, installed or accepted.

Module responsibilities:

- EVM: signed typed/legacy transactions, nonce/balance/gas checks, bytecode/storage execution, receipts and event logs.
- SDK bank/account layer: native denomination with 18-decimal EVM mapping; exact integer accounting.
- Staking: bonded stake, delegation, unbonding and validator-power updates.
- Distribution/slashing: defined reward source, downtime penalty and evidence-based double-sign penalties; recovery and tombstone handling.
- Authorization: an on-chain governed validator-admission policy. Unmodified open validator registration alone does not meet the requirement for authorized finalizers. Enforce admission at every create-validator/update-power path and test attempted bypasses. This remains custom protocol work requiring review.
- Governance/upgrade: bounded parameter changes and controlled client upgrades, no dashboard bypass of chain authorization.

[Compatibility basis](https://docs.cosmos.network/evm/latest/documentation/cosmos-sdk/protocol) and [staking/slashing semantics](https://docs.cosmos.network/sdk/latest/modules/slashing/README) support this candidate; they do not guarantee the new admission module or token economics.

## Separated services

```text
Wallets / GYDSwap / Explorer UI
             |
       HTTPS + WebSocket gateway
       (limits, method allowlist)
             |
       Public RPC node ---------- Archive node
             |                         |
       Public full nodes -- Independent P2P network
             |                         |
       Sentry nodes ------------ Authorized validators
                                         |
                                EVM + SDK + CometBFT

Indexer -- finalized blocks/receipts/logs --> dedicated PostgreSQL
Wallet/account API -- indexer + verified RPC --> application UI
Private operator access --> metrics/admin (never public RPC signing)
```

Use separate service identities, ports, storage, logs, backup policies and credentials for validator, boot/discovery, full, archive, public RPC, indexer, explorer and wallet API roles. A genesis environment is a one-time initialization ceremony, not a permanently privileged block producer. Bootnodes/sentries are discovery/network services, not validators by default.

Preserve current React/Vite applications and existing self-hosted API where useful; do not rebuild them as a different framework. Keep Lovable Cloud application functions separate from the consensus network and its node database. Chain safety must not depend on the dashboard, indexer, bridge or external blockchain availability.

## Validator finality and recovery

CometBFT commits require strictly more than two-thirds of voting power. Authenticated proposals, prevotes/precommits and commit verification provide finality; a timer, peer count or height increment does not.

Two equal-power authorized validators require both online to commit; losing one halts production. The brief's two-validator minimum is suitable for a basic functionality demonstration but cannot demonstrate continued finalization under one equal-power validator failure. For the failure-tolerance acceptance test, use at least four independently keyed equal-power authorized validators so three can continue when one fails. Do not claim safety or liveness beyond the protocol's voting-power assumptions.

Restore validators only after stopping the old signer and preserving its last-sign state. Never operate two active replicas of one consensus key. Recovery procedures must distinguish missing blocks/state from compromised keys and double-sign risk.

## Genesis and economics gate

Generate genesis only after client selection, module layout and canonical allocations are validated. Required inputs: testnet-only owned recipient addresses, native denomination, EVM and consensus IDs, validator public keys/power, staking/slashing parameters, gas/fork settings, timestamp and supply policy. Never populate genesis with placeholder treasury/validator addresses.

The source audit found 1-billion and 3-billion configurations. Preserve the owner's earlier 1-billion target as the proposal, but reconcile current production allocations and reward funding before changing any records. Reward distribution must either draw from reserved allocation within the cap or implement explicitly approved bounded issuance. Avoid floating-point amounts.

Every node receives the same canonical genesis. Validate schema, allocation sum, distinct recipients, key ownership evidence, testnet scope and configuration checksum before initialization. Compare actual block-zero hash on all nodes after initialization. New client state cannot import custom Go blocks or database balances as if they were valid EVM history.

## Public participation and RPC

Anyone may run a public full node and synchronize without possessing a validator key or private VPN credential. Validator ingress can be protected behind sentries and private operator access. Publish verified peers and discovery configuration; do not fabricate IPs or enodes.

Public HTTP/WS supports standard read methods, logs/subscriptions, gas estimation and signed `eth_sendRawTransaction`. Do not expose unlocked account signing, `personal`, validator management, debug/admin or consensus-key endpoints. Apply limits at reverse proxy/network infrastructure, with bounded bodies/connections/subscriptions and correct trusted-proxy settings.

Readiness must query chain ID, actual genesis, progressing finalized head, connected peers and sync state. Secondary RPC fallback must match both chain ID and genesis. A static health response or client-version string is insufficient. Keep endpoints disabled in production wallet configuration until verified; both supplied domains returned 502 in this audit.

## GYD and applications

Preserve useful stablecoin application logic but implement a reviewed collateral vault/issuance/redemption system rather than relying on unrestricted owner minting. Define eligible collateral, verifiable reserves, valuation freshness, minimum coverage, redemption fees/queues, loss handling, limits and emergency roles. GYDSwap liquidity is not independently available redemption collateral and cannot be counted twice.

Re-deploy verified contracts only on the fresh testnet initially. Record chain ID, genesis hash, deployer, code hash, transaction hash, receipt and block in versioned manifests. Update GYDSwap, wallet and explorer addresses from these manifests, never old Ethereum or old-chain deployment addresses.

The indexer is a derived ledger. Use durable block/event identifiers, exact quantities, idempotent ingestion, reorg/finality handling and resumable backfill. Wallet/account APIs must distinguish pending, included, finalized, failed and unavailable states; failed RPC cannot become a synthetic success.

External bridges and USDT are optional, isolated applications. Their unavailability must not stop native transfers, EVM execution, consensus or synchronization. No local symbol alone establishes genuine USDT or full GYD backing.

## Migration gates

1. Complete source audit and collect sanitized remote infrastructure evidence.
2. Confirm architecture/client version and implement validator admission rules with tests.
3. Build isolated testnet genesis and services; no production writes or reused keys.
4. Run real P2P, quorum, signed transfer, EVM contract, WS, indexer and recovery tests; publish actual logs.
5. Reconcile a reviewed old-chain/account snapshot against owned allocations, supply and GYD reserves. Keep off-chain bookkeeping distinct from provable on-chain balances.
6. Prepare new production configuration, snapshots, backups, ownership/multisig migration, application switch and rollback procedures.
7. Obtain explicit production migration approval only after critical tests pass. Keep old chain data immutable and available; never overwrite it.

Rollback of applications/endpoints is not rollback of finalized new-chain transactions. Do not automatically reset new-chain state or re-credit old balances during a client/service rollback.

## Acceptance evidence required

Record client versions/checksums, canonical genesis/checksum/actual hash, validator public identities/power, per-node head/state comparisons and timestamps. The following are pending, not simulated passes:

- Independent discovery, block/transaction propagation and full/archive sync.
- At least two authorized validators committing; unauthorized finalizer rejection; four-validator one-failure progress/recovery.
- Correct chain IDs and replay rejection across testnet/production.
- Native signed GYDS transfer with correct balance/nonce/gas and finalized receipt.
- Solidity deployment/calls/storage/logs, ERC-20/721/1155, GYD issuance/redemption and GYDSwap liquidity/swap tests.
- Standard RPC methods and WS subscription delivery from both verified endpoints.
- Indexer/explorer reconciliation; restart, backup restoration and double-sign prevention.
- Core execution/finality/sync while external-chain connections and bridges are unavailable.
- Security review, secret handling, operator access boundaries and independently verifiable GYD reserve evidence.