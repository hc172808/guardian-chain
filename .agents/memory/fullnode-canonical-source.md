---
name: Local node source policy
description: Production node installers must build from source bundled in this project.
---

Production node installers must use node scripts and node source stored in this project. They must not clone or pull node implementation code from `https://github.com/hc172808/fullnode.git`.

**Why:** The user explicitly requires local node scripts and does not want production node installation to depend on the external fullnode repository.

**How to apply:** Build node binaries only from the checked-in source selected for each role; fail with a clear local-source error if it is absent. External repositories may not be used as node-source fallbacks.

## Genesis and supply safety

Installer supply flags are not a verified runtime override. Never assume a balance change alters the peer genesis hash—verify this explicitly. The prior header used a constant zero state root, so different allocations could advertise the same genesis hash.

The user approved coordinated resets of both mainnet (198282) and persistent testnet (198281) to 3B GYDS, using the app's six-wallet allocation proportions. This supersedes the prior 2B testnet target. The public recipients were supplied and format-checked; keep actual addresses in genesis configuration, not memory, and never substitute placeholders.

**Why:** A genesis hash that omits allocations cannot protect peers from divergent initial balances. The user explicitly approved a coordinated reset of both public networks and selected the app's allocation proportions.

**How to apply:** Before any reset, verify that changing initial allocations changes the genesis hash and that allocation ordering is deterministic. Back up each network, build the same checked-in revision for every peer, verify matching chain IDs/hashes and exact 3B totals, and reset only the two approved networks; never include devnet.