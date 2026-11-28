---
name: Mainnet genesis recipients
description: Network boundary for treasury recipients and dashboard pre-mints
---

The six genesis treasury recipient wallets are for mainnet only. Testnet and devnet genesis funding must not reuse them. Dashboard pre-mints remain scoped to the selected network and are ledger entries, not on-chain funding.

**Why:** The user chose mainnet-only recipients to avoid confusion between test/main coin balances and dashboard pre-mints.

**How to apply:** Keep non-mainnet funding separate, and ensure testnet/devnet ledger activity cannot affect mainnet treasury balances or supply.
