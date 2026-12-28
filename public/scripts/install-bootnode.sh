#!/usr/bin/env bash
#
# GYDSchain Bootnode Installer
# ------------------------------------------------------------------
# Installs and configures a peer-discovery bootnode for GYDSchain.
#
# A bootnode is a minimal node:
#   - P2P discovery only
#   - NO mining, NO consensus, NO RPC, NO state storage
#   - Helps new fullnodes/litenodes find the network
#
# Recommended: deploy 2-3 bootnodes on different cloud providers.
#
# Target OS: Ubuntu 22.04 LTS (or compatible Debian)
# Run as:    sudo bash install-bootnode.sh
# ------------------------------------------------------------------

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/node-network.sh"

# ── Load shared config (written by deploy-dashboard.sh — all values skippable) ─
GYDS_CONF="${GYDS_CONF:-/var/www/gydschain/gyds-config.env}"
# shellcheck disable=SC1090
[[ -f "$GYDS_CONF" ]] && { source "$GYDS_CONF"; echo "[config] Loaded shared config from $GYDS_CONF"; }

# ---------------------- Configuration ----------------------
GYDS_USER="gydschain"
GYDS_HOME="/var/lib/gydschain"
BOOTNODE_DIR="${GYDS_HOME}/bootnode"
LOG_DIR="/var/log/gydschain"
BIN_PATH="/usr/local/bin/gyds-bootnode"
SERVICE_FILE="/etc/systemd/system/gyds-bootnode.service"
CONFIG_FILE="/etc/gydschain/bootnode.toml"

CHAIN_ID="${CHAIN_ID:-198282}"
P2P_PORT="${P2P_PORT:-30303}"
MAX_PEERS="${MAX_PEERS:-100}"
PUBLIC_ADDR="${PUBLIC_ADDR:-}"           # e.g. bootnode1.netlifegy.com:30303
BOOTSTRAP_PEERS="${BOOTSTRAP_PEERS:-}"   # comma-separated host:port list
GENESIS_HASH="${GYDS_GENESIS_HASH:-}"

PROJECT_ROOT="${PROJECT_ROOT:-}"
if [[ -z "$PROJECT_ROOT" ]]; then
  if [[ -f "$SCRIPT_DIR/../../public/blockchain-go/go.mod" ]]; then
    PROJECT_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
  else
    PROJECT_ROOT="/var/www/gydschain"
  fi
fi
SRC_DIR="${SRC_DIR:-${PROJECT_ROOT}/public/blockchain-go}"

GO_VERSION="${GO_VERSION:-1.25.0}"

# ---------------------- Helpers ----------------------
log()  { echo -e "\033[1;32m[+]\033[0m $*"; }
warn() { echo -e "\033[1;33m[!]\033[0m $*"; }
err()  { echo -e "\033[1;31m[✗]\033[0m $*" >&2; }

require_root() {
  if [[ $EUID -ne 0 ]]; then
    err "This script must be run as root (use sudo)."
    exit 1
  fi
}

require_mainnet_genesis_hash() {
  if [[ -n "${GENESIS_HASH}" ]] &&
    { [[ ! "${GENESIS_HASH}" =~ ^0x[[:xdigit:]]{64}$ ]] ||
      [[ "${GENESIS_HASH,,}" =~ ^0x0{64}$ ]]; }; then
    err "GYDS_GENESIS_HASH must be a non-zero 0x-prefixed 32-byte hash."
    return 1
  fi

  if [[ "${CHAIN_ID}" == "198282" && -z "${GENESIS_HASH}" ]]; then
    err "A verified mainnet genesis hash is required for chain ID 198282."
    err "Set GYDS_GENESIS_HASH to the exact hash from a trusted production node or approved deployment record."
    err "The installer will not derive a mainnet hash from the bundled source."
    return 1
  fi
}

require_mainnet_genesis_hash || exit 1
require_root
bash "$SCRIPT_DIR/node-source-preflight.sh" "$PROJECT_ROOT" bootnode "$SRC_DIR"

# ---------------------- 1. System packages ----------------------
log "Updating apt and installing prerequisites..."
export DEBIAN_FRONTEND=noninteractive
apt_update_safe
apt-get install -y curl wget git build-essential ufw fail2ban openssl ca-certificates

# Never advertise localhost or a private interface to remote peers.
node_network_resolve_p2p_host || exit 1
PUBLIC_ADDR="${PUBLIC_ADDR:-${GYDS_P2P_ADVERTISE_HOST}:${P2P_PORT}}"

# ---------------------- 2. Install Go ----------------------
if ! command -v go >/dev/null 2>&1 || [[ "$(go version | awk '{print $3}')" != "go${GO_VERSION}" ]]; then
  log "Installing Go ${GO_VERSION}..."
  cd /tmp
  wget -q "https://go.dev/dl/go${GO_VERSION}.linux-amd64.tar.gz"
  rm -rf /usr/local/go
  tar -C /usr/local -xzf "go${GO_VERSION}.linux-amd64.tar.gz"
  rm -f "go${GO_VERSION}.linux-amd64.tar.gz"
  ln -sf /usr/local/go/bin/go    /usr/local/bin/go
  ln -sf /usr/local/go/bin/gofmt /usr/local/bin/gofmt
fi
log "Go: $(go version)"

# ---------------------- 3. System user & directories ----------------------
if ! id -u "${GYDS_USER}" >/dev/null 2>&1; then
  log "Creating system user ${GYDS_USER}..."
  useradd --system --home-dir "${GYDS_HOME}" --shell /usr/sbin/nologin "${GYDS_USER}"
fi

log "Creating directories..."
mkdir -p "${BOOTNODE_DIR}" "${LOG_DIR}" "$(dirname "${CONFIG_FILE}")"
chown -R "${GYDS_USER}:${GYDS_USER}" "${GYDS_HOME}"
# /var/log/gydschain is shared with the dashboard API (PM2) and other nodes;
# only take ownership of the bootnode's own log files, never the directory.
touch "${LOG_DIR}/bootnode.log" "${LOG_DIR}/bootnode-error.log"
chown "${GYDS_USER}:${GYDS_USER}" "${LOG_DIR}/bootnode.log" "${LOG_DIR}/bootnode-error.log"
chmod 750 "${BOOTNODE_DIR}"

# ---------------------- 4. Build the binary ----------------------
if [[ ! -d "${SRC_DIR}" ]]; then
  err "Source not found at ${SRC_DIR}"
  err "Set PROJECT_ROOT to a checked-out project or SRC_DIR to its local public/blockchain-go directory."
  exit 1
fi

if [[ ! -d "${SRC_DIR}/cmd/bootnode" ]]; then
  err "Local ChainCore source is missing cmd/bootnode."
  exit 1
fi
grep -Fqx "module chaincore" "${SRC_DIR}/go.mod" || {
  err "Unexpected module in ${SRC_DIR}/go.mod; refusing to build another node source."
  exit 1
}

log "Building gyds-bootnode from ${SRC_DIR}..."
BUILD_TMP="$(mktemp -d)"
mkdir -p "${BUILD_TMP}/public" "${BUILD_TMP}/node-fixes"
cp -r "${SRC_DIR}" "${BUILD_TMP}/public/blockchain-go"
# public/blockchain-go/go.mod replaces github.com/gydschain/node-common with
# ../../node-fixes/common, so copy the shared module into the same relative
# location inside the temporary build tree.
COMMON_SRC="$(cd "$(dirname "${SRC_DIR}")/.." && pwd)/node-fixes/common"
if [[ -d "${COMMON_SRC}" ]]; then
  cp -r "${COMMON_SRC}" "${BUILD_TMP}/node-fixes/common"
fi
# The build runs as the unprivileged node user, so give it its own copy.
chown -R "${GYDS_USER}:${GYDS_USER}" "${BUILD_TMP}"
pushd "${BUILD_TMP}/public/blockchain-go" >/dev/null
sudo -u "${GYDS_USER}" -H env HOME="${GYDS_HOME}" PATH="$PATH" \
  sh -c 'cd "$1" && go mod download && go build -ldflags "-s -w" -o "$2" ./cmd/bootnode' sh "${BUILD_TMP}/public/blockchain-go" "${BUILD_TMP}/gyds-bootnode"
popd >/dev/null

install -m 0755 -o root -g root "${BUILD_TMP}/gyds-bootnode" "${BIN_PATH}"
rm -rf "${BUILD_TMP}"
log "Installed binary: ${BIN_PATH}"
"${BIN_PATH}" --help 2>&1 | head -8 || true

# ---------------------- 5. Generate node key ----------------------
KEY_FILE="${BOOTNODE_DIR}/node.key"
if [[ ! -f "${KEY_FILE}" ]]; then
  log "Generating node key..."
  openssl rand -hex 32 > "${KEY_FILE}"
  chown "${GYDS_USER}:${GYDS_USER}" "${KEY_FILE}"
  chmod 600 "${KEY_FILE}"
fi
log "Node key: ${KEY_FILE}"

# ---------------------- 6. Config file ----------------------
log "Writing config: ${CONFIG_FILE}"
cat > "${CONFIG_FILE}" <<EOF
# GYDSchain Bootnode Configuration
chain_id    = ${CHAIN_ID}
p2p_port    = ${P2P_PORT}
max_peers   = ${MAX_PEERS}
data_dir    = "${BOOTNODE_DIR}"
node_key    = "${KEY_FILE}"
genesis_hash = "${GENESIS_HASH}"
public_addr = "${PUBLIC_ADDR}"
bootstrap   = "${BOOTSTRAP_PEERS}"
EOF
chmod 644 "${CONFIG_FILE}"

# ---------------------- 7. systemd service ----------------------
log "Installing systemd unit..."
BOOTSTRAP_FLAG=""
if [[ -n "${BOOTSTRAP_PEERS}" ]]; then
  BOOTSTRAP_FLAG="--bootstrap=${BOOTSTRAP_PEERS}"
fi
PUBLIC_FLAG=""
if [[ -n "${PUBLIC_ADDR}" ]]; then
  PUBLIC_FLAG="--public-addr=${PUBLIC_ADDR}"
fi

cat > "${SERVICE_FILE}" <<EOF
[Unit]
Description=GYDSchain Bootnode (Peer Discovery)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${GYDS_USER}
Group=${GYDS_USER}
ExecStart=${BIN_PATH} \\
  --config=${CONFIG_FILE} \\
  --datadir=${BOOTNODE_DIR} \\
  --p2pport=${P2P_PORT} \\
  --maxpeers=${MAX_PEERS} \\
  --node-key=${KEY_FILE} \\
  --chain-id=${CHAIN_ID} \\
  --genesis-hash=${GENESIS_HASH} \\
  ${PUBLIC_FLAG} ${BOOTSTRAP_FLAG}
Restart=always
RestartSec=10
StandardOutput=append:${LOG_DIR}/bootnode.log
StandardError=append:${LOG_DIR}/bootnode-error.log

# Hardening
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ReadWritePaths=${BOOTNODE_DIR} ${LOG_DIR}
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable gyds-bootnode.service

# ---------------------- 8. Firewall (ufw) ----------------------
log "Configuring ufw firewall..."
node_network_allow_p2p_tcp "$P2P_PORT"
# NOTE: bootnode does NOT expose RPC. Do not open 8546/8545.

# ---------------------- 9. fail2ban jail ----------------------
log "Configuring fail2ban..."
cat > /etc/fail2ban/filter.d/gyds-bootnode.conf <<'EOF'
[Definition]
failregex = .*\[ban\] peer <HOST>.*
ignoreregex =
EOF

cat > /etc/fail2ban/jail.d/gyds-bootnode.conf <<EOF
[gyds-bootnode]
enabled  = true
port     = ${P2P_PORT}
filter   = gyds-bootnode
logpath  = ${LOG_DIR}/bootnode.log
maxretry = 5
findtime = 600
bantime  = 3600
EOF
systemctl restart fail2ban || warn "fail2ban restart failed (non-fatal)"

# ---------------------- 10. Start service ----------------------
log "Starting gyds-bootnode..."
systemctl restart gyds-bootnode.service
sleep 2
systemctl --no-pager --full status gyds-bootnode.service || true
node_network_report_tcp_listener "$P2P_PORT"

# ---------------------- 11. Summary ----------------------
NODE_ID_SHORT="$(head -c 16 "${KEY_FILE}" 2>/dev/null || echo unknown)"
LOCAL_IP="$(hostname -I | awk '{print $1}')"
ADVERT="${PUBLIC_ADDR}"

cat <<EOF

╔═══════════════════════════════════════════════════════════════╗
║   GYDSchain Bootnode Installed Successfully!                  ║
╚═══════════════════════════════════════════════════════════════╝

  Binary:       ${BIN_PATH}
  Service:      gyds-bootnode.service
  Config:       ${CONFIG_FILE}
  Data dir:     ${BOOTNODE_DIR}
  Logs:         ${LOG_DIR}/bootnode.log
  Node ID:      ${NODE_ID_SHORT}
  Chain ID:     ${CHAIN_ID}
  P2P port:     ${P2P_PORT} (TCP)
  P2P address:  ${ADVERT}

  Share this bootstrap address with other operators:

      ${NODE_ID_SHORT}@${ADVERT}

  Useful commands:
      systemctl status gyds-bootnode
      journalctl -u gyds-bootnode -f
      tail -f ${LOG_DIR}/bootnode.log

EOF

node_network_report_p2p "$P2P_PORT"
