#!/usr/bin/env bash
#═══════════════════════════════════════════════════════════════════════════════
#  GYDSchain Universal Node Installer
#  Usage:  sudo bash install-node.sh [validator|fullnode|rpc|lite|litenode]
#  Dispatches to local node bundles; the fullnode mode uses node-fixes/fullnode.
#  Chain ID: 198282  |  Domain: netlifegy.com
#═══════════════════════════════════════════════════════════════════════════════
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -r "${SCRIPT_DIR}/apt-helpers.sh" ]]; then
  # shellcheck source=/dev/null
  source "${SCRIPT_DIR}/apt-helpers.sh"
fi
declare -F apt_update_safe >/dev/null 2>&1 || apt_update_safe() { DEBIAN_FRONTEND=noninteractive apt-get update -qq; }
PROJECT_ROOT="${PROJECT_ROOT:-}"
if [[ -z "$PROJECT_ROOT" ]]; then
  if [[ -f "$SCRIPT_DIR/../../node-fixes/fullnode/go.mod" ]]; then
    PROJECT_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
  else
    PROJECT_ROOT="/var/www/gydschain"
  fi
fi

NODE_TYPE="${1:-fullnode}"
case "$NODE_TYPE" in
  fullnode) shift || true; exec env PROJECT_ROOT="$PROJECT_ROOT" bash "$SCRIPT_DIR/install-fullnode.sh" "$@" ;;
  bootnode|genesis|boostnode)
    shift || true
    exec bash "$SCRIPT_DIR/install-${NODE_TYPE}.sh" "$@"
    ;;
  rpc) shift || true; exec env PROJECT_ROOT="$PROJECT_ROOT" bash "$SCRIPT_DIR/install-rpcnode.sh" "$@" ;;
  validator) shift || true; exec env PROJECT_ROOT="$PROJECT_ROOT" bash "$SCRIPT_DIR/install-validatornode.sh" "$@" ;;
  lite|litenode) shift || true; exec env PROJECT_ROOT="$PROJECT_ROOT" bash "$SCRIPT_DIR/install-litenode.sh" "$@" ;;
  *) echo "Usage: $0 [fullnode|rpc|litenode|validator|bootnode|genesis|boostnode]"; exit 1 ;;
esac

INSTALL_DIR="/opt/gydschain"
DATA_DIR="/var/lib/gydschain"
LOG_DIR="/var/log/gydschain"
SERVICE_NAME="gydschain-${NODE_TYPE}"
GO_VERSION="${GO_VERSION:-1.25.0}"

CHAIN_ID="${CHAIN_ID:-198282}"
BLOCK_TIME="${BLOCK_TIME:-120}"
P2P_PORT="${P2P_PORT:-30303}"
RPC_PORT="${RPC_PORT:-8546}"

NODE_SOURCE_DIR="${NODE_SOURCE_DIR:-${PROJECT_ROOT}/node-fixes/fullnode}"

GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; RED='\033[0;31m'; NC='\033[0m'
log()  { echo -e "${GREEN}[+]${NC} $*"; }
warn() { echo -e "${YELLOW}[!]${NC} $*"; }
err()  { echo -e "${RED}[✗]${NC} $*" >&2; }

echo -e "${CYAN}"
echo "╔═══════════════════════════════════════════════════════════╗"
echo "║   GYDSchain Node Installer (${NODE_TYPE})                 "
echo "║   Chain ID: ${CHAIN_ID}  |  Block: ${BLOCK_TIME}s         "
echo "╚═══════════════════════════════════════════════════════════╝"
echo -e "${NC}"

[[ $EUID -eq 0 ]] || { err "Run as root (sudo)."; exit 1; }

[[ -f "$NODE_SOURCE_DIR/go.mod" ]] || { err "Local fullnode source not found at ${NODE_SOURCE_DIR}; set PROJECT_ROOT to the checked-out project."; exit 1; }
grep -Fqx "module github.com/gydschain/fullnode" "$NODE_SOURCE_DIR/go.mod" || {
  err "Unexpected Go module in ${NODE_SOURCE_DIR}/go.mod; refusing to build another node source."
  exit 1
}

# ─── 1. Deps ──────────────────────────────────────────────────────
log "[1/8] Installing apt packages..."
export DEBIAN_FRONTEND=noninteractive
apt_update_safe
apt-get install -y -qq build-essential curl wget jq openssl ufw fail2ban iptables logrotate ca-certificates

# ─── 2. Go ────────────────────────────────────────────────────────
log "[2/8] Installing Go ${GO_VERSION}..."
if ! command -v go >/dev/null || [[ "$(go version | awk '{print $3}')" != "go${GO_VERSION}" ]]; then
  cd /tmp
  wget -q "https://go.dev/dl/go${GO_VERSION}.linux-amd64.tar.gz" -O go.tgz
  rm -rf /usr/local/go && tar -C /usr/local -xzf go.tgz && rm go.tgz
  ln -sf /usr/local/go/bin/go    /usr/local/bin/go
  ln -sf /usr/local/go/bin/gofmt /usr/local/bin/gofmt
fi

# ─── 3. Dirs ──────────────────────────────────────────────────────
log "[3/8] Creating directories..."
mkdir -p "$INSTALL_DIR" "$DATA_DIR" "$LOG_DIR" "$INSTALL_DIR/keys"

# ─── 4. Build the selected mode from fullnode ─────────────────────
log "[4/8] Building fullnode from local source ${NODE_SOURCE_DIR}..."
pushd "$NODE_SOURCE_DIR" >/dev/null
go mod download
go build -ldflags="-s -w" -o "$INSTALL_DIR/gyds-fullnode" .
popd >/dev/null

# ─── 5. Firewall ──────────────────────────────────────────────────
log "[5/8] Configuring ufw..."
ufw --force reset >/dev/null 2>&1 || true
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow ssh >/dev/null
ufw limit ssh/tcp >/dev/null
ufw allow 80/tcp comment 'HTTP' >/dev/null
ufw allow 443/tcp comment 'HTTPS' >/dev/null
ufw allow ${P2P_PORT}/tcp comment 'GYDS P2P TCP' >/dev/null
ufw allow ${P2P_PORT}/udp comment 'GYDS P2P UDP' >/dev/null
case "$NODE_TYPE" in
  validator|fullnode|rpc) ufw allow ${RPC_PORT}/tcp comment 'GYDS RPC' >/dev/null ;;
  bootnode) ;; # no RPC for bootnodes
esac
ufw allow 51820/udp comment 'WireGuard' >/dev/null
ufw --force enable >/dev/null

# ─── 6. fail2ban ──────────────────────────────────────────────────
log "[6/8] Configuring fail2ban..."
cat > /etc/fail2ban/jail.d/gydschain.conf <<EOF
[sshd]
enabled = true
maxretry = 5
bantime = 3600
EOF
systemctl enable fail2ban >/dev/null 2>&1 && systemctl restart fail2ban >/dev/null 2>&1 || true

# ─── 7. Build exec command + systemd unit ─────────────────────────
log "[7/8] Installing systemd service: ${SERVICE_NAME}..."
KEY_FILE="$INSTALL_DIR/keys/${NODE_TYPE}.key"
[[ -f "$KEY_FILE" ]] || { openssl rand -hex 32 > "$KEY_FILE"; chmod 600 "$KEY_FILE"; }

case "$NODE_TYPE" in
  validator|fullnode|rpc|lite|litenode)
    MODE="$NODE_TYPE"
    [[ "$MODE" == "fullnode" ]] && MODE="full"
    [[ "$MODE" == "litenode" ]] && MODE="lite"
    EXEC_CMD="GYDS_NODE_MODE=${MODE} GYDS_CHAIN_ID=${CHAIN_ID} GYDS_RPC_PORT=${RPC_PORT} GYDS_P2P_PORT=${P2P_PORT} GYDS_DATA_DIR=${DATA_DIR} ${INSTALL_DIR}/gyds-fullnode start"
    ;;
  bootnode)
    err "bootnode mode is not implemented in fullnode.git yet; use install-bootnode.sh after that mode is added."
    exit 1
    ;;
esac

cat > /etc/systemd/system/${SERVICE_NAME}.service <<EOF
[Unit]
Description=GYDSchain ${NODE_TYPE} node
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
WorkingDirectory=${INSTALL_DIR}
ExecStart=${EXEC_CMD}
Restart=always
RestartSec=10
LimitNOFILE=65535
StandardOutput=append:${LOG_DIR}/${NODE_TYPE}.log
StandardError=append:${LOG_DIR}/${NODE_TYPE}-error.log
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=${DATA_DIR} ${LOG_DIR} ${INSTALL_DIR}

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/logrotate.d/gydschain-${NODE_TYPE} <<EOF
${LOG_DIR}/${NODE_TYPE}*.log {
    daily
    rotate 14
    compress
    delaycompress
    missingok
    notifempty
    create 0640 root root
}
EOF

systemctl daemon-reload
systemctl enable ${SERVICE_NAME} >/dev/null 2>&1
systemctl restart ${SERVICE_NAME} || true

log "[8/8] Done."

cat <<EOF

╔═══════════════════════════════════════════════════════════╗
║  ✅ GYDSchain ${NODE_TYPE} installed                       
╚═══════════════════════════════════════════════════════════╝
  Service:  ${SERVICE_NAME}
  Logs:     ${LOG_DIR}/${NODE_TYPE}.log
  Data:     ${DATA_DIR}
  Manage:   systemctl status ${SERVICE_NAME}
            journalctl -u ${SERVICE_NAME} -f
EOF
