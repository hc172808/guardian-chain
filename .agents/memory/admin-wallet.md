---
name: Admin wallet role configuration
description: How privileged admin wallets are configured and granted roles
---
`server/privilegedWallets.ts` is the single source of truth:
- Founder wallets: `FOUNDER_WALLET_ADDRESS`, `FOUNDER_WALLET`, `GYDS_FOUNDER_WALLET`, default `0x6422d12bfaddee5142bfad21b3006a74d09017b1` → `user`, `admin`, `founder`.
- Admin wallets: `ADMIN_WALLET_ADDRESS`, `ADMIN_WALLET`, `GYDS_ADMIN_WALLET`, default `0xBEEB0034a7A0019fe12aa36025082d072eBd4A34` → `user`, `admin`.
`auth.ts` grants roles on wallet login, `seed.ts` grants them on startup for linked wallet accounts, and `security.ts` treats both as privileged for self-recovery. Update `.env`, `gyds-config.env`, `.env.template`, and `.replit` together when rotating the admin wallet.
