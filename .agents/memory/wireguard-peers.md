---
name: WireGuard peer support
description: Backend peer sync remains after the Admin Peer Manager UI was removed.
---

The Admin Peer Manager screen and its unused frontend component were removed. Peer-sync routes, WireGuard node registration and status, saved peer keys, and server configuration remain.

**Why:** The user chose to remove only the Admin screen, preserving peer APIs, node setup/status, and stored configuration.

**How to apply:** Do not delete peer-sync routes or stored WireGuard data unless the user separately asks for that broader removal.
