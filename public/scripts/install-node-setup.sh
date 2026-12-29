#!/usr/bin/env bash
# Install one GYDSchain node using gyds-explorer's node-setup.sh.
#
# Usage: install-node-setup.sh <main|genesis|full|fullnode|lite|litenode|rpc|rpcnode|boost|boostnode|validator|validatornode>
#
# Default source: https://github.com/hc172808/gyds-explorer.git
# Override for offline/testing: GYDS_NODE_SETUP_SCRIPT=/path/to/node-setup.sh
# Other overrides: GYDS_NODE_SETUP_REPO, GYDS_NODE_SETUP_CONFIG_DIR,
# GYDS_MAIN_NODE_IP, GYDS_MAIN_NODE_ENODE, GYDS_FULL_NODE_IPS,
# GYDS_GENESIS_FILE, GYDS_PUBLIC_RPC, GYDS_P2P_ADVERTISE_IP,
# GYDS_P2P_FIREWALL_SCOPE, GYDS_NODE_SETUP_NAME, GYDS_NODE_SETUP_ADMIN_WALLET,
# GYDS_VALIDATOR_ADDRESS, GYDS_NODE_SETUP_VALIDATOR_PASSWORD.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GUIDE_PATH="${SCRIPT_DIR}/../../INSTALL_MODES_GUIDE.md"

log()  { printf '[node-setup] %s\n' "$*"; }
info() { printf '[node-setup] %s\n' "$*"; }
warn() { printf '[node-setup] WARNING: %s\n' "$*" >&2; }
err()  { printf '[node-setup] ERROR: %s\n' "$*" >&2; exit 1; }

NODE_SETUP_REPO="${GYDS_NODE_SETUP_REPO:-https://github.com/hc172808/gyds-explorer.git}"
NODE_SETUP_SCRIPT_OVERRIDE="${GYDS_NODE_SETUP_SCRIPT:-}"
NETWORK_ENV_VALUE="${NETWORK_ENV:-mainnet}"
NETWORK_ENV_VALUE="${NETWORK_ENV_VALUE,,}"

case "${1:-}" in
  main|genesis|genesisnode) NODE_SETUP_TYPE="main" ;;
  full|fullnode)            NODE_SETUP_TYPE="full" ;;
  lite|litenode)            NODE_SETUP_TYPE="lite" ;;
  rpc|rpcnode)              NODE_SETUP_TYPE="rpc" ;;
  boost|boostnode)          NODE_SETUP_TYPE="boost" ;;
  validator|validatornode)  NODE_SETUP_TYPE="validator" ;;
  *)
    err "Choose a node role: main|genesis, full|fullnode, lite|litenode, rpc|rpcnode, boost|boostnode, or validator|validatornode. See ${GUIDE_PATH}."
    ;;
esac

if [[ "$NETWORK_ENV_VALUE" == "testnet" ]]; then
  CONFIG_DIR="${GYDS_NODE_SETUP_CONFIG_DIR:-/etc/gyds-testnet}"
  SERVICE_NAME="gyds-node-testnet"
else
  CONFIG_DIR="${GYDS_NODE_SETUP_CONFIG_DIR:-/etc/gyds}"
  SERVICE_NAME="gyds-node"
fi

INTERACTIVE_NODE_SETUP=0
if [[ "${NONINTERACTIVE:-0}" != "1" && -t 0 ]]; then
  INTERACTIVE_NODE_SETUP=1
fi

WORK_DIR="$(mktemp -d)"
cleanup() { rm -rf "$WORK_DIR"; }
trap cleanup EXIT

if [[ -n "$NODE_SETUP_SCRIPT_OVERRIDE" ]]; then
  [[ -f "$NODE_SETUP_SCRIPT_OVERRIDE" ]] || err "GYDS_NODE_SETUP_SCRIPT not found: ${NODE_SETUP_SCRIPT_OVERRIDE}"
  NODE_SETUP_SCRIPT="$NODE_SETUP_SCRIPT_OVERRIDE"
  CLONED_NODE_SETUP=0
else
  command -v git >/dev/null 2>&1 || err "git is required to fetch ${NODE_SETUP_REPO}. Install git or set GYDS_NODE_SETUP_SCRIPT to a local node-setup.sh."
  info "Fetching gyds-explorer node-setup.sh from ${NODE_SETUP_REPO} ..."
  if ! git clone --quiet --depth 1 "$NODE_SETUP_REPO" "$WORK_DIR/repo" >/dev/null 2>&1; then
    err "Could not clone ${NODE_SETUP_REPO}. Check network access and try again; see ${GUIDE_PATH}."
  fi
  NODE_SETUP_SCRIPT="${WORK_DIR}/repo/node-setup.sh"
  [[ -f "$NODE_SETUP_SCRIPT" ]] || err "node-setup.sh was not found in ${NODE_SETUP_REPO}."
  [[ -f "${WORK_DIR}/repo/scripts/node-setup-helpers.sh" ]] || err "scripts/node-setup-helpers.sh is missing from ${NODE_SETUP_REPO}."
  chmod +x "$NODE_SETUP_SCRIPT"
  CLONED_NODE_SETUP=1
fi

# Values can come from GYDS_* variables or the native node-setup variable names.
MAIN_IP="${GYDS_MAIN_NODE_IP:-${MAIN_NODE_IP:-}}"
MAIN_ENODE="${GYDS_MAIN_NODE_ENODE:-${MAIN_NODE_ENODE:-${GYDS_BOOTSTRAP_NODES:-}}}"
FULL_IPS="${GYDS_FULL_NODE_IPS:-${FULL_NODE_IPS:-}}"
P2P_ADVERTISE_IP_VAL="${GYDS_P2P_ADVERTISE_IP:-${P2P_ADVERTISE_IP:-}}"
P2P_FIREWALL_SCOPE_VAL="${GYDS_P2P_FIREWALL_SCOPE:-${P2P_FIREWALL_SCOPE:-}}"
P2P_VPN_INTERFACE_VAL="${GYDS_P2P_VPN_INTERFACE:-${P2P_VPN_INTERFACE:-}}"
P2P_VPN_CIDR_VAL="${GYDS_P2P_VPN_CIDR:-${P2P_VPN_CIDR:-}}"
RPC_VPN_BIND_IP_VAL="${GYDS_RPC_VPN_BIND_IP:-${RPC_VPN_BIND_IP:-}}"
PUBLIC_RPC_VAL="${GYDS_PUBLIC_RPC:-${PUBLIC_RPC:-}}"
VALIDATOR_ADDRESS_VAL="${GYDS_VALIDATOR_ADDRESS:-${VALIDATOR_ADDRESS:-}}"
VALIDATOR_PASSWORD_VAL="${GYDS_NODE_SETUP_VALIDATOR_PASSWORD:-}"
ADMIN_WALLET_VAL="${GYDS_NODE_SETUP_ADMIN_WALLET:-${ADMIN_WALLET:-}}"
ADMIN_LABEL_VAL="${GYDS_NODE_SETUP_ADMIN_LABEL:-${ADMIN_WALLET_LABEL:-}}"
NODE_NAME_VAL="${GYDS_NODE_SETUP_NAME:-${NODE_NAME:-}}"
GENESIS_FILE_VAL="${GYDS_GENESIS_FILE:-${GENESIS_FILE:-}}"

require_single_line() {
  local name="$1" value="$2"
  [[ "$value" == *$'\n'* || "$value" == *$'\r'* ]] && err "${name} must be a single line."
  return 0
}

if [[ "$INTERACTIVE_NODE_SETUP" != "1" ]]; then
  case "$NODE_SETUP_TYPE" in
    full|rpc|boost|validator)
      [[ -n "$MAIN_IP" ]] || err "MAIN_NODE_IP is required for a ${NODE_SETUP_TYPE} node. Set GYDS_MAIN_NODE_IP=<main-node-ip> and rerun, or run interactively. See ${GUIDE_PATH}."
      ;;
    lite)
      [[ -n "$FULL_IPS" ]] || err "FULL_NODE_IPS is required for a lite node. Set GYDS_FULL_NODE_IPS=<full-node-ip[,full-node-ip]> and rerun, or run interactively. See ${GUIDE_PATH}."
      ;;
  esac
  if [[ "$NODE_SETUP_TYPE" == "validator" && -z "$VALIDATOR_PASSWORD_VAL" ]]; then
    if command -v openssl >/dev/null 2>&1; then
      VALIDATOR_PASSWORD_VAL="$(openssl rand -hex 24)"
    else
      VALIDATOR_PASSWORD_VAL="$(od -An -tx1 -N24 /dev/urandom | tr -d ' \n')"
    fi
    [[ ${#VALIDATOR_PASSWORD_VAL} -ge 24 ]] || err "Could not generate a validator password."
    GENERATED_VALIDATOR_PASSWORD=1
  else
    GENERATED_VALIDATOR_PASSWORD=0
  fi
else
  GENERATED_VALIDATOR_PASSWORD=0
fi

# Non-main nodes must use the exact genesis.json created by the MAIN node.
if [[ "$NODE_SETUP_TYPE" != "main" && ! -f "${CONFIG_DIR}/genesis.json" ]]; then
  if [[ -n "$GENESIS_FILE_VAL" ]]; then
    [[ -f "$GENESIS_FILE_VAL" ]] || err "GENESIS_FILE not found: ${GENESIS_FILE_VAL}"
    mkdir -p "$CONFIG_DIR"
    install -m 600 "$GENESIS_FILE_VAL" "${CONFIG_DIR}/genesis.json"
    log "Installed genesis.json from ${GENESIS_FILE_VAL} to ${CONFIG_DIR}/genesis.json"
  elif [[ "$INTERACTIVE_NODE_SETUP" == "1" ]]; then
    read -rp "Path to genesis.json copied from the MAIN node: " GENESIS_FILE_VAL
    [[ -n "$GENESIS_FILE_VAL" && -f "$GENESIS_FILE_VAL" ]] || err "A verified genesis.json from the MAIN node is required for ${NODE_SETUP_TYPE} nodes. Copy /etc/gyds/genesis.json from the MAIN server and rerun."
    mkdir -p "$CONFIG_DIR"
    install -m 600 "$GENESIS_FILE_VAL" "${CONFIG_DIR}/genesis.json"
    log "Installed genesis.json from ${GENESIS_FILE_VAL} to ${CONFIG_DIR}/genesis.json"
  else
    err "A genesis.json from the MAIN node is required for ${NODE_SETUP_TYPE} nodes. Copy /etc/gyds/genesis.json from the MAIN server to ${CONFIG_DIR}/genesis.json, or set GYDS_GENESIS_FILE=/path/to/genesis.json, then rerun. See ${GUIDE_PATH}."
  fi
fi

# Export values to node-setup and, for a fresh clone, write its preferred
# first-read node.env so saved dashboard settings are honored.
export NODE_TYPE="$NODE_SETUP_TYPE"
[[ -n "$NODE_NAME_VAL" ]] && export NODE_NAME="$NODE_NAME_VAL"
[[ -n "$MAIN_IP" ]] && export MAIN_NODE_IP="$MAIN_IP"
[[ -n "$MAIN_ENODE" ]] && export MAIN_NODE_ENODE="$MAIN_ENODE"
[[ -n "$FULL_IPS" ]] && export FULL_NODE_IPS="$FULL_IPS"
[[ -n "$P2P_ADVERTISE_IP_VAL" ]] && export P2P_ADVERTISE_IP="$P2P_ADVERTISE_IP_VAL"
[[ -n "$P2P_FIREWALL_SCOPE_VAL" ]] && export P2P_FIREWALL_SCOPE="$P2P_FIREWALL_SCOPE_VAL"
[[ -n "$P2P_VPN_INTERFACE_VAL" ]] && export P2P_VPN_INTERFACE="$P2P_VPN_INTERFACE_VAL"
[[ -n "$P2P_VPN_CIDR_VAL" ]] && export P2P_VPN_CIDR="$P2P_VPN_CIDR_VAL"
[[ -n "$RPC_VPN_BIND_IP_VAL" ]] && export RPC_VPN_BIND_IP="$RPC_VPN_BIND_IP_VAL"
[[ -n "$PUBLIC_RPC_VAL" ]] && export PUBLIC_RPC="$PUBLIC_RPC_VAL"
[[ -n "$VALIDATOR_ADDRESS_VAL" ]] && export VALIDATOR_ADDRESS="$VALIDATOR_ADDRESS_VAL"
[[ -n "$ADMIN_WALLET_VAL" ]] && export ADMIN_WALLET="$ADMIN_WALLET_VAL"
[[ -n "$ADMIN_LABEL_VAL" ]] && export ADMIN_WALLET_LABEL="$ADMIN_LABEL_VAL"

if [[ "$CLONED_NODE_SETUP" == "1" ]]; then
  ENV_FILE="${WORK_DIR}/repo/node.env"
  : > "$ENV_FILE"
  write_env_value() {
    local key="$1" value="$2"
    [[ -n "$value" ]] || return 0
    require_single_line "$key" "$value"
    printf '%s=%s\n' "$key" "$value" >> "$ENV_FILE"
  }
  write_env_value NODE_TYPE "$NODE_SETUP_TYPE"
  write_env_value NODE_NAME "$NODE_NAME_VAL"
  write_env_value MAIN_NODE_IP "$MAIN_IP"
  write_env_value MAIN_NODE_ENODE "$MAIN_ENODE"
  write_env_value FULL_NODE_IPS "$FULL_IPS"
  write_env_value P2P_ADVERTISE_IP "$P2P_ADVERTISE_IP_VAL"
  write_env_value P2P_FIREWALL_SCOPE "$P2P_FIREWALL_SCOPE_VAL"
  write_env_value P2P_VPN_INTERFACE "$P2P_VPN_INTERFACE_VAL"
  write_env_value P2P_VPN_CIDR "$P2P_VPN_CIDR_VAL"
  write_env_value RPC_VPN_BIND_IP "$RPC_VPN_BIND_IP_VAL"
  write_env_value PUBLIC_RPC "$PUBLIC_RPC_VAL"
  write_env_value VALIDATOR_ADDRESS "$VALIDATOR_ADDRESS_VAL"
  write_env_value ADMIN_WALLET "$ADMIN_WALLET_VAL"
  write_env_value ADMIN_WALLET_LABEL "$ADMIN_LABEL_VAL"
  write_env_value NETWORK_ENV "$NETWORK_ENV_VALUE"
  chmod 600 "$ENV_FILE"
fi

if [[ "$INTERACTIVE_NODE_SETUP" == "1" ]]; then
  info "Running gyds-explorer node-setup.sh for ${NODE_SETUP_TYPE} (interactive prompts follow)."
  bash "$NODE_SETUP_SCRIPT"
else
  # node-setup.sh reads a few prompts even with .env values. Feed the exact
  # answers for the prompts it will show for each role.
  ANSWERS=("$NODE_NAME_VAL")
  case "$NODE_SETUP_TYPE" in
    main)
      if [[ -z "$ADMIN_WALLET_VAL" ]]; then
        ANSWERS+=("")
      fi
      ANSWERS+=("$ADMIN_LABEL_VAL")
      ;;
    full|rpc|boost|validator)
      if [[ -z "$MAIN_ENODE" ]]; then
        ANSWERS+=("")
      fi
      if [[ "$NODE_SETUP_TYPE" == "validator" ]]; then
        if [[ -z "$VALIDATOR_ADDRESS_VAL" ]]; then
          ANSWERS+=("")
        fi
        ANSWERS+=("$VALIDATOR_PASSWORD_VAL")
      fi
      ;;
    lite)
      if [[ -z "$MAIN_ENODE" ]]; then
        ANSWERS+=("")
      fi
      ;;
  esac
  info "Running gyds-explorer node-setup.sh for ${NODE_SETUP_TYPE} (unattended)."
  printf '%s\n' "${ANSWERS[@]}" | bash "$NODE_SETUP_SCRIPT"
fi

if [[ "$NODE_SETUP_TYPE" == "validator" && "$GENERATED_VALIDATOR_PASSWORD" == "1" ]]; then
  log "A generated validator password was saved by node-setup.sh at ${CONFIG_DIR}/validator-password.txt (root-readable)."
fi

log "Node setup finished with gyds-explorer node-setup.sh (NODE_TYPE=${NODE_SETUP_TYPE})."
info "Service: ${SERVICE_NAME}.service  |  Config: ${CONFIG_DIR}/node.env"
info "Check: sudo systemctl status ${SERVICE_NAME} --no-pager  |  sudo gyds-status  |  sudo journalctl -u ${SERVICE_NAME} -n 100 --no-pager"
info "Full setup guide: ${GUIDE_PATH}"
