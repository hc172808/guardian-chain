# GYDSchain Installer — Modes and Node Setup Guide

`install.sh` is the single entry point for a server. It can install system
requirements, the ChainCore dashboard, one blockchain node, or the dashboard
plus a MAIN node.

**Modes 3 and 4 install nodes with `gyds-explorer`'s `node-setup.sh`:**

```
https://github.com/hc172808/gyds-explorer.git   (node-setup.sh)
```

`node-setup.sh` installs **one node per server** (service `gyds-node`, data in
`/var/lib/gyds`, config in `/etc/gyds`, HTTP RPC `8545`, WebSocket RPC `8546`,
P2P `30303`; testnet uses `/etc/gyds-testnet`, service `gyds-node-testnet`,
and HTTP RPC `9545`). Use a separate server for each additional node. The older bundled
`install-fullnode.sh` / `install-all-nodes.sh` scripts remain in the repository
but are no longer called by `install.sh` modes 3 and 4.

---

## 1. Quick mode chooser

| Menu / flag | What it installs | Node setup | Use it for |
|---|---|---|---|
| `1` / `--requirements` | System packages only | — | Prepare a server without deploying anything |
| `2` / `--dashboard` | Requirements + ChainCore dashboard/API/database | — | Dashboard-only server |
| `3` / `--fullnode` `--litenode` `--validator` `--rpc` `--boost` `--genesis` | Requirements + ONE node role | `gyds-explorer/node-setup.sh` | A node server (one role per server) |
| `4` / `--all` | Requirements + dashboard + MAIN node | `gyds-explorer/node-setup.sh` | First/full server: dashboard and network MAIN authority |
| `5` / `--redeploy` | Updates an existing dashboard install | — | Update dashboard code without wiping users/data |

Examples:

```bash
sudo bash install.sh                 # interactive menu (recommended)
sudo bash install.sh --dashboard     # dashboard only
sudo bash install.sh --fullnode      # one full node on this server
sudo bash install.sh --all           # dashboard + MAIN node on this server
```

`install.sh --bootnode` is intentionally rejected: `node-setup.sh` has no
standalone bootnode role. Use `--fullnode` (a full node can be a peering /
bootstrap peer) or `--boost`.

You can always reopen this guide at `INSTALL_MODES_GUIDE.md` (also copied to
`public/docs/INSTALL_MODES_GUIDE.md`).

---

## 2. Mode 3 — one node on this server (`node-setup.sh`)

Menu option `3` asks for the sub-option. Each sub-option maps to a
`NODE_TYPE` accepted by `node-setup.sh`:

| Sub-option | Flag | `NODE_TYPE` | Role |
|---|---|---|---|
| `3a` | `--fullnode` | `full` | Full chain replica; syncs from MAIN; can serve lite nodes |
| `3b` | `--litenode` | `lite` | Light client; syncs from FULL node(s); serves wallets/websites |
| `3c` | `--validator` | `validator` | Clique authority validator; signing account + password |
| `3d` | `--rpc` | `rpc` | Dedicated archive JSON-RPC endpoint |
| `3e` | `--boost` | `boost` | Extra boost/archive RPC node |
| `3f` | `--genesis` or `--main` | `main` | Network MAIN / genesis authority node (one per network) |

### What happens

1. `install.sh` installs system requirements (packages needed by the node).
2. It runs `public/scripts/install-node-setup.sh <mode>`, which:
   - clones `https://github.com/hc172808/gyds-explorer.git` (shallow clone into a temporary folder),
   - writes a temporary `node.env` from your environment settings,
   - installs `genesis.json` into `/etc/gyds/genesis.json` when you provide it (non-MAIN nodes),
   - runs `node-setup.sh` with the correct `NODE_TYPE=...`,
   - cleans up the temporary clone.
3. `install.sh` then runs `register-local-nodes.sh`. If the dashboard database
   exists on this same server, the new `gyds-node` service is registered
   automatically (for example MAIN → dashboard type `genesis`, port `8545`).
   On a separate node server this step is skipped; add the node from the
   dashboard later with **Admin → Nodes → Add Node by URL**.

### Interactive setup (easiest)

Run without `--noninteractive` on a terminal:

```bash
sudo bash install.sh --fullnode
# or: sudo bash install.sh --rpc
# or: sudo bash install.sh --genesis
```

`node-setup.sh` prompts for the values it needs:

- **Friendly node name** — press Enter for the default.
- **FULL / RPC / BOOST / VALIDATOR:** `MAIN node IP` (required) and optionally
  the MAIN node enode URL. Have the MAIN server's IP and `sudo gyds-enode`
  output ready.
- **LITE:** `FULL node IP(s)` (comma-separated) and optionally a FULL node
  enode URL for peering.
- **MAIN (`3f`):** optionally an existing admin wallet address (press Enter to
  create a new one) and its label. Keep the generated key/password files safe.
- **VALIDATOR:** optionally an existing validator address (press Enter to
  create a new account), then a validator account password (required).
- **Non-MAIN roles:** the wrapper asks for the path to the `genesis.json`
  copied from the MAIN server if `/etc/gyds/genesis.json` is not already there.
  Copy it from the MAIN server first:
  `scp user@MAIN_SERVER:/etc/gyds/genesis.json .`

The wrapper prompts for the genesis file path before launching `node-setup.sh`;
all other prompts come directly from `node-setup.sh`.

### Unattended setup (flags + environment variables)

Use `--noninteractive` (or pipe with no TTY) and supply the required values:

```bash
# FULL node on its own server
sudo --preserve-env=GYDS_GENESIS_FILE,GYDS_MAIN_NODE_IP,GYDS_MAIN_NODE_ENODE \
  GYDS_GENESIS_FILE=/tmp/genesis.json \
  GYDS_MAIN_NODE_IP=203.0.113.10 \
  GYDS_MAIN_NODE_ENODE='enode://PUBLIC_KEY@203.0.113.10:30303' \
  GYDS_PUBLIC_RPC=yes \
  bash install.sh --fullnode --noninteractive

# LITE node
sudo --preserve-env=GYDS_GENESIS_FILE,GYDS_FULL_NODE_IPS,GYDS_MAIN_NODE_ENODE \
  GYDS_GENESIS_FILE=/tmp/genesis.json \
  GYDS_FULL_NODE_IPS=203.0.113.11 \
  GYDS_MAIN_NODE_ENODE='enode://FULL_NODE_KEY@203.0.113.11:30303' \
  GYDS_PUBLIC_RPC=yes \
  bash install.sh --litenode --noninteractive

# MAIN / genesis node
sudo GYDS_NODE_SETUP_ADMIN_WALLET=0xYourOptionalAdminWallet \
  bash install.sh --genesis --noninteractive
```

(In `sudo`, use `sudo -E` or `--preserve-env=...` so the environment variables
reach `install.sh`; otherwise put them in the shell command after `sudo`, as
shown for MAIN.)

### Environment variables for `install-node-setup.sh`

| Variable | Used by | Meaning |
|---|---|---|
| `GYDS_MAIN_NODE_IP` (`MAIN_NODE_IP`) | full, rpc, boost, validator | MAIN node IP; required unattended |
| `GYDS_MAIN_NODE_ENODE` (`MAIN_NODE_ENODE`) | full, rpc, boost, validator, lite | MAIN/FULL enode URL for peering |
| `GYDS_FULL_NODE_IPS` (`FULL_NODE_IPS`) | lite | Comma-separated FULL node IPs; required unattended |
| `GYDS_GENESIS_FILE` (`GENESIS_FILE`) | all non-MAIN roles | Path to the exact `genesis.json` from MAIN; copied to `/etc/gyds/genesis.json` |
| `GYDS_PUBLIC_RPC` (`PUBLIC_RPC`) | full, lite, rpc, boost | `yes` exposes HTTP 8545 / WS 8546 (UFW opened); needed for remote dashboard monitoring. Defaults: rpc/boost `yes`, full/lite `no` |
| `GYDS_P2P_ADVERTISE_IP` (`P2P_ADVERTISE_IP`) | all | Public/reachable IPv4 to advertise for P2P |
| `GYDS_P2P_FIREWALL_SCOPE` (`P2P_FIREWALL_SCOPE`) | all | `public`, `vpn`, or `manual` |
| `GYDS_P2P_VPN_INTERFACE`, `GYDS_P2P_VPN_CIDR`, `GYDS_RPC_VPN_BIND_IP` | VPN setups | VPN peering / VPN-only RPC binding |
| `GYDS_NODE_SETUP_NAME` (`NODE_NAME`) | all | Friendly node name |
| `GYDS_NODE_SETUP_ADMIN_WALLET` (`ADMIN_WALLET`) | MAIN | Existing admin wallet address; blank creates a new one |
| `GYDS_NODE_SETUP_ADMIN_LABEL` (`ADMIN_WALLET_LABEL`) | MAIN | Admin wallet label |
| `GYDS_VALIDATOR_ADDRESS` (`VALIDATOR_ADDRESS`) | validator | Existing validator account; blank creates a new one |
| `GYDS_NODE_SETUP_VALIDATOR_PASSWORD` | validator | Password for the validator account. If blank in unattended mode, one is generated and saved by `node-setup.sh` to `/etc/gyds/validator-password.txt` (root-readable) |
| `GYDS_NODE_SETUP_REPO` | all | Override the default `https://github.com/hc172808/gyds-explorer.git` |
| `GYDS_NODE_SETUP_SCRIPT` | all | Use a local `node-setup.sh` path instead of cloning (offline/testing) |
| `GYDS_NODE_SETUP_CONFIG_DIR` | all | Override `/etc/gyds` (or `/etc/gyds-testnet` on testnet); normally leave unset |
| `NETWORK_ENV` | all | `mainnet` (default) or `testnet` |

Run `bash public/scripts/install-node-setup.sh --help`-style usage by reading
the header of `public/scripts/install-node-setup.sh`.

---

## 3. Mode 4 — full stack: dashboard + MAIN node (`--all`)

Menu option `4` / `--all` installs:

1. System requirements (unattended).
2. ChainCore dashboard (dashboard + API + PostgreSQL + Nginx).
3. **MAIN node** using `gyds-explorer/node-setup.sh` (`NODE_TYPE=main`).

Because `node-setup.sh` supports **one node per server**, mode 4 does **not**
also install full/lite/rpc/boost/validator nodes on the same host. Install those
on separate servers with option 3, using the MAIN server's `genesis.json` and
enode URL.

Mode 4 is unattended for the MAIN node: it uses a default friendly name and
creates a new admin wallet automatically if `GYDS_NODE_SETUP_ADMIN_WALLET` is
not set. The dashboard deploy also generates its own founder/admin login
credentials in `/root/gydschain-credentials.env` (mode 600).

Post-install checks on the dashboard:

- If this dashboard is on the same server as the `gyds-node`, the final
  registration step adds the MAIN node as a local `genesis` node at
  `127.0.0.1:8545` (online once the node is running).
- If it is not listed, go to **Admin → Nodes → Add Node by URL** and enter
  `http://127.0.0.1:8545`, choose `genesis`, then Add Node.
- `sudo gyds-status`, `sudo gyds-enode`, `sudo systemctl status gyds-node`.
- MAIN RPC stays on `127.0.0.1:8545` by design (`node-setup.sh` does not expose
  MAIN/validator RPC publicly). For remote dashboards, add a FULL/LITE/RPC/BOOST
  node from another server and add that URL instead.

---

## 4. Recommended multi-server deployment

1. **Server A — dashboard + MAIN node**
   ```bash
   sudo bash install.sh   # choose 4 (full stack)
   ```
   Save `/etc/gyds/genesis.json` and `/etc/gyds/account-password.txt`, keep the
   keystore private. Get the enode:
   ```bash
   sudo gyds-enode
   ```
2. **Server B — FULL node**
   ```bash
   scp user@SERVER_A:/etc/gyds/genesis.json /tmp/genesis.json
   sudo -E GYDS_GENESIS_FILE=/tmp/genesis.json \
     GYDS_MAIN_NODE_IP=SERVER_A_IP \
     GYDS_MAIN_NODE_ENODE='enode://...@SERVER_A_IP:30303' \
     GYDS_PUBLIC_RPC=yes \
     bash install.sh --fullnode
   ```
3. **Server C — LITE node** (peers with FULL nodes)
   ```bash
   scp user@SERVER_A:/etc/gyds/genesis.json /tmp/genesis.json
   sudo -E GYDS_GENESIS_FILE=/tmp/genesis.json \
     GYDS_FULL_NODE_IPS=SERVER_B_IP \
     GYDS_MAIN_NODE_ENODE='enode://...@SERVER_B_IP:30303' \
     GYDS_PUBLIC_RPC=yes \
     bash install.sh --litenode
   ```
4. **Validator / RPC / Boost** — same pattern on their own servers with
   `--validator`, `--rpc`, or `--boost`. Validators need a signing address and
   password; keep validator RPC local (use a separate RPC/Boost node for
   public JSON-RPC).

### Adding nodes to the dashboard

- **Remote node:** set `GYDS_PUBLIC_RPC=yes` when installing (or add
  `PUBLIC_RPC=yes` in `/etc/gyds/node.env` and rerun node setup). Allow TCP
  `8545` (and `8546` for WS) in **both** UFW and your cloud provider firewall.
  Then in **Admin → Nodes → Add Node by URL** enter:
  ```
  http://SERVER_IP:8545       # node-setup.sh uses RPC port 8545 for every role
  ```
  or an HTTPS reverse-proxy URL if you publish one.
- **Node on the dashboard server:** use `http://127.0.0.1:8545`.
- **VPN:** enter only the IPs you want. The dashboard does not auto-assign or
  rewrite VPN IPs; optional VPN IP fields are in Add Node by URL, Node Installer
  registration, and Node Details.
- **MAIN / validator RPC** is loopback-only in `node-setup.sh`. To monitor them
  from another host, use a VPN/SSH tunnel or an HTTPS reverse proxy, or monitor
  an RPC/FULL/LITE/BOOST node instead.
- **Genesis Time card** reads block zero from an approved node's RPC; a running
  local MAIN or remote RPC node with `PUBLIC_RPC=yes` satisfies it.

---

## 5. Interactive vs unattended summary

- Interactive menu: `sudo bash install.sh` → choose `3a`–`3f` or `4`.
- Direct mode: `sudo bash install.sh --fullnode` (etc.).
- Unattended: add `--noninteractive` and provide the environment variables
  listed in section 2. Missing required values fail **before** packages or
  services are changed, with a message pointing to this guide.
- Mode 4 is always unattended for the dashboard and MAIN node; interactively
  you only confirm `Continue? (y/N)` first.

---

## 6. Files, services, and credentials

| Item | Path / command |
|---|---|
| Node service | `gyds-node.service` (testnet: `gyds-node-testnet.service`) |
| Node config | `/etc/gyds/node.env` (`/etc/gyds-testnet/node.env` on testnet) |
| Node data / keystore | `/var/lib/gyds` (`/etc/gyds/keystore`, `/var/lib/gyds/keystore`) |
| Genesis file | `/etc/gyds/genesis.json` |
| Node logs | `/var/log/gyds/node.log`, `sudo journalctl -u gyds-node -n 100` |
| MAIN account password | `/etc/gyds/account-password.txt` (root/gyds, mode 640) |
| MAIN admin wallet password (when generated) | `/etc/gyds/admin-password.txt` (root/gyds, mode 640) |
| Validator password | `/etc/gyds/validator-password.txt` (root/gyds, mode 640) |
| Admin wallet keystore | `/var/lib/gyds/keystore` (encrypted by geth) |
| Node commands | `gyds-status`, `gyds-enode`, `gyds-health`, `gyds-console`, `gyds-restart` |
| Dashboard credentials | `/root/gydschain-credentials.env` (mode 600) |

`node-setup.sh` refuses to overwrite an initialized `/var/lib/gyds` chain
directory; to rebuild a node binary in place, rerun the installer on that role
only after reading its output, or follow the gyds-explorer update instructions.

---

## 7. Troubleshooting

- **“Script not found” / install stops before changes:** make sure
  `public/scripts/install-node-setup.sh` is present in the checkout and run from
  the repository root (or the standard `/var/www/gydschain`).
- **Clone failed:** the server needs outbound HTTPS to GitHub; check
  `git ls-remote https://github.com/hc172808/gyds-explorer.git`. For an offline
  copy set `GYDS_NODE_SETUP_SCRIPT=/path/to/node-setup.sh`.
- **Missing MAIN IP / FULL IPs:** unattended mode requires
  `GYDS_MAIN_NODE_IP` (full/rpc/boost/validator) or `GYDS_FULL_NODE_IPS`
  (lite). Rerun interactively or export the variable.
- **Genesis mismatch/refused:** copy the exact `/etc/gyds/genesis.json` from the
  MAIN server into `/etc/gyds/genesis.json` (or pass `GYDS_GENESIS_FILE`) before
  running a non-MAIN role.
- **Node not visible in dashboard:** check `sudo systemctl status gyds-node`,
  `curl -s -X POST http://127.0.0.1:8545 -H 'content-type: application/json'
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}'` on the
  node server, then check `PUBLIC_RPC=yes`, UFW, and the cloud firewall.
- **Remote node shows Offline:** `node-setup.sh` binds RPC to `127.0.0.1` for
  full/lite unless `PUBLIC_RPC=yes`; allow 8545/8546 in the cloud firewall too.
  For main/validator from another host use a VPN or HTTPS proxy.
- **Update dashboard only:** `sudo bash install.sh --redeploy` preserves users
  and does not reinstall nodes.
