# GYDSchain execution and consensus client selection

Status: **candidate pinned for isolated testnet evaluation**. No client has been built, installed, deployed, or approved for production.

## Pinned candidate

The release, dependency matrix and license are confirmed by the upstream release and source records. [1](https://github.com/cosmos/evm/releases) [2](https://docs.cosmos.network/evm/latest/documentation/migrations/migration-v0.7-to-v0.8) [3](https://github.com/cosmos/evm/blob/HEAD/go.mod) [8](https://github.com/cosmos/evm/)

| Component | Pinned selection |
| --- | --- |
| Source | `https://github.com/cosmos/evm` |
| Cosmos EVM release | `v0.8.0` |
| Verified tag commit | `1c66b7619e68d300c69127c7db9697f4ace9eee9` |
| Reference application | `evmd`, built from the same tagged source tree |
| Go toolchain | `1.26.12` minimum |
| Cosmos SDK | `v0.55.2` |
| CometBFT | `v0.40.1` |
| IBC module | `v11.3.0`; optional application connectivity, not a core-chain dependency |
| go-ethereum requirement | `v1.17.8`, replaced by `github.com/cosmos/go-ethereum v1.17.2-cosmos-0` in the tagged module |
| License | Apache-2.0 |
| Release binary assets | None published for `v0.8.0`; a reproducible source build and locally recorded checksums are required |

The tagged `evmd/go.mod` replaces `github.com/cosmos/evm` with the parent source directory. Build `evmd` from the complete `v0.8.0` tree; do not substitute another Cosmos EVM module version or combine standalone Geth with CometBFT.

## Why this candidate fits the migration

- Cosmos EVM supplies EVM execution through geth as a library while Cosmos SDK and CometBFT provide the sovereign application and stake-based consensus layers.
- The `v0.8.0` line requires an 18-decimal EVM gas token, matching native GYDS. This does not establish GYDS supply, allocations or reserve backing.
- CometBFT voting power and commit quorum can support genuine PoS finality, but GYDSchain's authorized-validator admission policy remains custom protocol work.
- Ethereum-compatible wallets and Solidity tooling can be retained without making Ethereum or another external blockchain necessary for execution, finality or synchronization.

## Required verification before this stage is complete

1. Provision Go `1.26.12` on an isolated build host and verify the toolchain distribution.
2. Fetch the full `v0.8.0` source at the verified commit, review the license and security notices, and build `evmd` without changing the tagged dependency replacements.
3. Record the source and binary SHA-256 checksums, exact build flags, `evmd version --long` output and upstream test results.
4. Run compatibility tests for signed native transfers, contract deployment/calls/storage/logs, receipts, gas estimation, JSON-RPC and WebSocket subscriptions.
5. Implement and test authorized-validator admission at every validator creation and power-update path. Open registration alone does not meet the requirement.
6. Prove testnet EVM chain ID `198281` and a separate consensus chain identifier while keeping production `198282`, keys, genesis and data untouched.
7. Test at least four independently keyed validators for one-validator failure/recovery, plus unauthorized-finalizer rejection and double-sign prevention.
8. Complete security review before generating genesis or calling the client production-ready.

## Current evidence and blockers

- The tag commit, dependency versions, Apache-2.0 license and absence of release binary assets were checked directly on 2027-01-02.
- This development environment has no `go` or `evmd` executable. No compilation, upstream test suite or real network acceptance has run.
- Remote origin services, testnet hosts, owned testnet allocation addresses and validator keys remain unavailable. Do not invent them.
- Production services and records are unchanged. Candidate selection is not migration approval.
