# ChainCore — GYDS Blockchain Network Dashboard

A full-stack blockchain ecosystem dashboard for the GYDS Network (Chain ID 198282).

## Stack

| Layer | Tech |
|---|---|
| Frontend | Vite + React 18 + TypeScript (port 5000 in dev) |
| Backend | Express.js + Passport.js sessions (port 5001) |
| Database | Replit PostgreSQL via Drizzle ORM |
| Styling | Tailwind CSS + shadcn/ui (dark theme) |
| State | TanStack React Query + React Context |
| Auth | Username/password + Web3 wallet signature (EIP-6963) |

## Token Standards

GYDSchain is EVM-compatible, so its GRC token standards use interfaces compatible with the corresponding Ethereum ERC standards:

- **GRC-20 / ERC-20** — fungible tokens, including GYDS, GYD, GUSD, stablecoins, and utility tokens.
- **GRC-721 / ERC-721** — non-fungible tokens (NFTs), where each token is unique.
- **GRC-1155 / ERC-1155** — multi-token contracts that can manage fungible and non-fungible token types.
- **Native GYDS** — the chain’s native coin; it is not an ERC-20 token.

Token Factory currently supports on-chain deployment of GRC-20 tokens only. GRC-721 and GRC-1155 are documented standards but are not yet deployable there.

## Quick Start

```bash
npm install
npm run dev          # Vite (5000) + Express (5001) concurrently
npm run build        # production build
npm run db:push      # apply Drizzle schema (needs TTY — see DB notes)
```

Default founder login:
```
Username: netlifegy
Password: GYDSchain2026!
```
Change this after first login.

## Environment Variables

### Required (set by Replit automatically)
| Variable | Description |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string |
| `SESSION_SECRET` | Express session secret (auto-generated if missing) |

### Optional — set via **Admin → Server Config** or in `.env`

#### Wallets
| Variable | Description |
|---|---|
| `ADMIN_WALLET` | Admin wallet address (0x...) |
| `FOUNDER_WALLET` | Founder wallet address (0x...) |
| `REWARD_ADDRESS` | Mining/reward wallet (also exported as `GYDS_MINING_WALLET`) |

#### Repository Access
| Variable | Description |
|---|---|
| `GITHUB_TOKEN` | GitHub Personal Access Token (private repo pulls, node scripts) |

#### hCaptcha (Faucet Protection)
| Variable | Description |
|---|---|
| `VITE_HCAPTCHA_SITE_KEY` | Public site key (sent to browser) |
| `HCAPTCHA_SECRET_KEY` | Server-side verification key |

#### Telegram Alerts
| Variable | Description |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Bot token from @BotFather |
| `TELEGRAM_CHAT_ID` | Chat or group ID for alerts |

#### Email / SMTP
| Variable | Description |
|---|---|
| `SMTP_HOST` | SMTP hostname (e.g. `smtp.gmail.com`) |
| `SMTP_PORT` | SMTP port (default `587`) |
| `SMTP_USER` | SMTP username / email address |
| `SMTP_PASS` | SMTP password or app password |
| `SMTP_FROM` | From address (e.g. `no-reply@netlifegy.com`) |

#### WhatsApp (Meta Business API)
| Variable | Description |
|---|---|
| `WHATSAPP_TOKEN` | Meta Cloud API permanent token |
| `WHATSAPP_PHONE_ID` | Phone number ID from Meta Business |

#### Network
| Variable | Description |
|---|---|
| `GYDS_BOOTSTRAP_NODES` | Comma-separated enode:// bootstrap node URIs |
| `GYDS_NODE_SCRIPTS_URL` | Optional node scripts source for the dashboard Node Installer: a GitHub `owner/repo` (for example `hc172808/gyds-explorer`), a GitHub repo URL, or a raw scripts base URL. Leave blank to use the bundled guardian-chain scripts. Also settable with `install.sh --node-scripts <source>`. |

> All optional vars can be set without restarting the app manually — use **Admin → Server Config** and click **Save & Apply**. The panel writes to both `.env` and `gyds-config.env` and triggers a PM2 restart automatically in production.

### Remote nodes with `gyds-explorer` `node-setup.sh` (optional for localhost)

> `install.sh` modes 3 and 4 use `gyds-explorer` `node-setup.sh` directly on the server; see [`INSTALL_MODES_GUIDE.md`](./INSTALL_MODES_GUIDE.md). The Admin → Node Installer below can still generate commands for remote hosts.

- Set **Node scripts source** (or `GYDS_NODE_SCRIPTS_URL`) to `hc172808/gyds-explorer` and choose **Remote server** in Admin → Node Installer. The generated command runs `node-setup.sh` with `NODE_TYPE=main|full|lite|rpc|boost|validator` from your repository.
- For the dashboard to probe a remote node, keep **Expose RPC publicly for dashboard monitoring** on (adds `PUBLIC_RPC=yes`, opening RPC 8545 / WS 8546 in UFW). Also allow 8545/8546 in the cloud provider firewall. `node-setup.sh` keeps main/genesis and validator RPC on `127.0.0.1` only.
- After the node is running, use **Admin → Nodes → Add Node by URL** with `http://SERVER_IP:8545` (or its HTTPS proxy URL). Remote registration defaults to RPC port 8545 when `node-setup.sh` is selected.
- For a node on the dashboard server choose **This server (localhost)**. Bundled guardian-chain installers are used by default; enable **Use node-setup.sh for this localhost node (optional)** to use `gyds-explorer` instead (RPC 8545, reachable at `127.0.0.1:8545`).
- **Node IPs are stored exactly as entered.** The dashboard never assigns, increments, or rewrites a node IP or VPN IP. If you use WireGuard, optionally enter a **VPN IP** in Add Node by URL, the Node Installer registration form, or Node Details (for example `10.0.0.4`). Leave it blank to keep the node without any VPN IP; WireGuard sync then skips that node instead of inventing a `10.0.0.x` address.

## Shared Config File

`gyds-config.env` is written alongside `.env` whenever you save via Admin → Server Config or run `deploy-dashboard.sh`. All node install scripts source it automatically:

```bash
GYDS_CONF="${GYDS_CONF:-/var/www/gydschain/gyds-config.env}"
[[ -f "$GYDS_CONF" ]] && source "$GYDS_CONF"
```

## Database Notes

- **Source of truth:** `shared/schema.ts` (Drizzle ORM)
- **`npm run db:push` has a TTY issue** in this environment — may say "nothing to migrate" incorrectly
- **Correct migration flow:**
  ```bash
  npm run db:generate           # generates SQL in drizzle/migrations/
  psql "$DATABASE_URL" < drizzle/migrations/latest.sql
  ```
- Full schema snapshot (safe to re-run): `psql "$DATABASE_URL" < migrations/0002_full_schema_sync.sql`
- Drizzle returns **camelCase** column names in TypeScript

## Import Rules

```typescript
// CORRECT — lowercase folder, named export:
import { Layout } from '@/components/layout/Layout';

// WRONG — causes Vite 500:
import Layout from '@/components/Layout';
```

## Key Directories

```
src/pages/          — route pages (Admin, Auth, Explorer, Wallet, DeFi, etc.)
src/components/     — feature-scoped components
src/components/admin/ — admin panel components (40+ tabs)
server/             — Express server (index.ts, auth.ts, routes.ts, storage.ts)
shared/schema.ts    — Drizzle ORM schema (source of truth)
public/scripts/     — node install + deploy bash scripts
public/docker/      — Docker files + Compose configs
```

## Deployment

### Installer modes (`install.sh`)

Run `sudo bash install.sh` for the interactive menu, or use flags:

| Mode | What it installs |
|---|---|
| `1` / `--requirements` | System packages only |
| `2` / `--dashboard` | Requirements + dashboard/API/database |
| `3a`–`3f` / `--fullnode --litenode --validator --rpc --boost --genesis` | ONE node on this server via `gyds-explorer` `node-setup.sh` |
| `4` / `--all` | Requirements + dashboard + MAIN node via `gyds-explorer` `node-setup.sh` |
| `5` / `--redeploy` | Update an existing dashboard installation |

Modes 3 and 4 fetch [`github.com/hc172808/gyds-explorer`](https://github.com/hc172808/gyds-explorer) `node-setup.sh` and map roles as `full`, `lite`, `validator`, `rpc`, `boost`, and `main` (genesis). `node-setup.sh` sets up **one node per server**; install additional full/lite/rpc/boost/validator nodes on separate servers with mode 3.

**Full setup guide (modes, prompts, environment variables, multi-server order, firewall, dashboard connection, troubleshooting): [`INSTALL_MODES_GUIDE.md`](./INSTALL_MODES_GUIDE.md)** (also in `public/docs/INSTALL_MODES_GUIDE.md`).

### Build nodes from the admin/founder dashboard

**Admin → Nodes → Build Nodes from Dashboard** (`NodeBuilder`) lets an admin or founder enter MAIN/FULL enode URLs, optional genesis.json path, RPC exposure setting and build a node directly from the dashboard:

- **gyds-explorer node-setup.sh** engine: builds one role at a time (`main`, `full`, `lite`, `rpc`, `boost`, `validator`) because node-setup.sh supports one node per server. Quick buttons let you build a different role next.
- **Bundled guardian installers** engine: builds individual legacy roles or `all` local nodes (`bootnode + full + lite`).
- The same panel saves node/RPC URL lists to `.env` (`GYDS_MAIN_NODE_ENODE`, `GYDS_NODE_ENODES`, `GYDS_FULL_NODE_ENODES`, `GYDS_NODE_RPC_URLS`, `GYDS_GENESIS_RPC_URL`, `GYDS_FULLNODE_RPC_URLS`, `GYDS_LITENODE_RPC_URLS`, `GYDS_RPC_NODE_URLS`, `GYDS_BOOSTNODE_RPC_URLS`, `GYDS_VALIDATOR_RPC_URLS`) and applies them to the running process.
- **Genesis Time** reads those RPC URLs (plus registered nodes) and reports per-RPC diagnostics if block zero cannot be read. An RPC must return block `#0` for `eth_getBlockByNumber("0x0")` with chain ID `198282`; rebuild old node binaries if they return the tip block instead.
- The builder requires the dashboard process to be root or have passwordless sudo. If neither is available it fails closed and displays the reason/log output instead of pretending the build ran.

### Auto-updates

`deploy-dashboard.sh` enables production server-side updates (`ENABLE_SERVER_UPDATES=true`, `DASHBOARD_UPDATE_STATE_DIR=/var/lib/gydschain-updates`, `DASHBOARD_APP_DIR=/var/www/gydschain`) and creates the private update state directory outside the app checkout. The same keys are in `.env` and can be edited in **Admin → Server Config**.

```bash
# Fresh Ubuntu server (Cloudflare + subdomain):
SUBDOMAIN=app DOMAIN=netlifegy.com bash public/scripts/setup-server.sh

# Redeploy existing install:
bash public/scripts/deploy-dashboard.sh

# Safe git pull + PM2 reload:
gyds-redeploy
```

`deploy-dashboard.sh` interactively asks for all optional config values (wallets, tokens, SMTP, etc.) — press Enter to skip any. Writes both `.env` and `gyds-config.env`.

The dashboard deployment scripts use `https://github.com/hc172808/guardian-chain.git`.
If the standard app directory contains a different repository (for example, a
node-only `fullnode` checkout), setup stops before `npm install`. To leave that
node checkout untouched and install the dashboard separately:

```bash
sudo -E env APP_DIR=/var/www/chaincore-dashboard bash public/scripts/deploy-dashboard.sh
```

If you intentionally want to replace the existing directory instead, set
`REPLACE_APP_CHECKOUT=1`; the script renames it to a timestamped backup rather
than deleting it. Do not do this if a node service still uses that directory.
The PostgreSQL connection test can succeed independently of this repository-root
problem.

The separately maintained miner app lives at
[`hc172808/replit-project-migration`](https://github.com/hc172808/replit-project-migration).
Before cloning or linking it, review [`MINER_REPOSITORY.md`](MINER_REPOSITORY.md):
the upstream currently tracks a `.env` file, so do not copy it into this project
or add it as a submodule until that file is safely removed and any exposed
credentials are rotated.

## Network Config

| Parameter | Value |
|---|---|
| Chain ID | 198282 |
| Block Time | 120 seconds |
| Domain | netlifegy.com |
| RPC | rpc.netlifegy.com |
| Explorer | app.netlifegy.com/explorer |

## User Roles

Three roles stored in `user_roles` table: `user`, `admin`, `founder`

## Adding a New Page

1. Create `src/pages/YourPage.tsx` — wrap with `<Layout>`
2. Add route in `src/App.tsx`
3. Add nav item in `src/components/layout/Sidebar.tsx`
4. Add to `PAGES` array in `src/pages/Preview.tsx`
5. Add backend routes in `server/routes.ts` if needed
