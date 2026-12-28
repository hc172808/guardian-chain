#!/usr/bin/env bash
# ╔══════════════════════════════════════════════════════════════════════════════╗
# ║  ChainCore / GYDSchain — Master Installer v2.0.0                           ║
# ║  One-command entry point for any server setup scenario.                    ║
# ║                                                                              ║
# ║  Supported OS:                                                              ║
# ║    • Ubuntu 20.04 / 22.04 / 24.04 LTS  (recommended)                      ║
# ║    • Debian 11 / 12                                                         ║
# ║    • CentOS / Rocky / AlmaLinux 8 & 9                                      ║
# ║    • Fedora 38+                                                             ║
# ║                                                                              ║
# ║  Usage:                                                                      ║
# ║    sudo bash install.sh                      # interactive menu             ║
# ║    sudo bash install.sh --dashboard          # dashboard only               ║
# ║    sudo bash install.sh --requirements       # system deps only             ║
# ║    sudo bash install.sh --fullnode           # full blockchain node         ║
# ║    sudo bash install.sh --all                # everything                   ║
# ║    sudo bash install.sh --dashboard --noninteractive # unattended          ║
# ╚══════════════════════════════════════════════════════════════════════════════╝
# -E: make the ERR trap fire inside functions too (e.g. run_script), so a
# failing node installer always prints the "Installation failed" notice.
set -e
set -Euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# ─── Colours ──────────────────────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
CYAN='\033[0;36m'; BOLD='\033[1m'; NC='\033[0m'
log()    { echo -e "${GREEN}[✓]${NC} $*"; }
warn()   { echo -e "${YELLOW}[!]${NC} $*"; }
err()    { echo -e "${RED}[✗]${NC} $*" >&2; }
info()   { echo -e "${CYAN}[→]${NC} $*"; }
step()   { echo ""; echo -e "${BOLD}${GREEN}━━━ $* ━━━${NC}"; }

# ─── OS detection ─────────────────────────────────────────────────────────────
if [[ -f /etc/os-release ]]; then
  # shellcheck disable=SC1091
  source /etc/os-release
  OS_NAME="${PRETTY_NAME:-unknown}"
else
  OS_NAME="$(uname -s)"
fi

# ─── Argument parsing ─────────────────────────────────────────────────────────
MODE=""
NONINTERACTIVE="${NONINTERACTIVE:-0}"
REQUIREMENT_ARGS=()

select_mode() {
  if [[ -n "$MODE" && "$MODE" != "$1" ]]; then
    err "Choose only one installation mode (received $MODE and $1)."
    exit 1
  fi
  MODE="$1"
}

NODE_SCRIPTS_SOURCE=""
while [[ $# -gt 0 ]]; do
  arg="$1"
  case "$arg" in
    --requirements|-r) select_mode requirements ;;
    --dashboard|-d)    select_mode dashboard ;;
    --fullnode)        select_mode fullnode ;;
    --litenode)        select_mode litenode ;;
    --validator)       select_mode validator ;;
    --rpc)             select_mode rpc ;;
    --bootnode)        select_mode bootnode ;;
    --genesis)         select_mode genesis ;;
    --all|-a)          select_mode all ;;
    --redeploy)        select_mode redeploy ;;
    --minimal|--no-docker|--no-go|--no-wireguard|--certbot|--pg-client-only)
      REQUIREMENT_ARGS+=("$arg") ;;
    --noninteractive|--non-interactive) NONINTERACTIVE=1 ;;
    --node-scripts|--node-scripts-source)
      [[ $# -ge 2 && -n "${2:-}" && "${2:-}" != --* ]] || {
        err "--node-scripts requires a value: github owner/repo (e.g. hc172808/gyds-explorer), a repo URL, or a raw scripts URL."
        exit 1
      }
      NODE_SCRIPTS_SOURCE="$2"
      shift 2
      continue ;;
    -h|--help)
      sed -n '3,18p' "$0" | sed 's/^# //' | sed 's/^#//'
      echo "  --redeploy                 Update an existing installation"
      echo "  --noninteractive           Skip prompts (requires a mode)"
      echo "  --node-scripts SOURCE      Optional node scripts repo (owner/repo, repo URL, or raw URL), e.g. hc172808/gyds-explorer"
      echo "  --requirements options: --minimal --no-docker --no-go --no-wireguard --certbot --pg-client-only"
      exit 0 ;;
    *) err "Unknown flag: $arg. Use --help for supported options."; exit 1 ;;
  esac
  shift
done
if [[ -n "$NODE_SCRIPTS_SOURCE" ]]; then
  GYDS_NODE_SCRIPTS_URL="$NODE_SCRIPTS_SOURCE"
fi
export GYDS_NODE_SCRIPTS_URL="${GYDS_NODE_SCRIPTS_URL:-}"

validate_node_scripts_source() {
  [[ -n "${GYDS_NODE_SCRIPTS_URL:-}" ]] || return 0
  if [[ ! "${GYDS_NODE_SCRIPTS_URL}" =~ ^[A-Za-z0-9._:/@-]{1,300}$ ]]; then
    err "GYDS_NODE_SCRIPTS_URL / --node-scripts must be a github owner/repo, a repo URL, or a raw scripts URL using only letters, digits, . _ : / @ - (max 300 characters)."
    exit 1
  fi
  export GYDS_NODE_SCRIPTS_URL
  return 0
}
validate_node_scripts_source

[[ "$NONINTERACTIVE" =~ ^[01]$ ]] || { err "NONINTERACTIVE must be 0 or 1."; exit 1; }
export NONINTERACTIVE
if [[ "$NONINTERACTIVE" == "1" && -z "$MODE" ]]; then
  err "No mode selected. Use --help for usage."
  exit 1
fi
if [[ "$NONINTERACTIVE" != "1" && ! -t 0 ]]; then
  err "No interactive terminal. Supply a mode and --noninteractive."
  exit 1
fi

# ─── Root check (help is available without sudo) ───────────────────────────────
[[ $EUID -eq 0 ]] || { err "Run as root:  sudo bash install.sh $*"; exit 1; }

# ─── Banner ───────────────────────────────────────────────────────────────────
clear 2>/dev/null || true
echo -e "${BOLD}${CYAN}"
cat << 'BANNER'
  ██████╗ ██╗   ██╗██████╗ ███████╗     ██████╗██╗  ██╗ █████╗ ██╗███╗   ██╗
 ██╔════╝ ╚██╗ ██╔╝██╔══██╗██╔════╝    ██╔════╝██║  ██║██╔══██╗██║████╗  ██║
 ██║  ███╗ ╚████╔╝ ██║  ██║███████╗    ██║     ███████║███████║██║██╔██╗ ██║
 ██║   ██║  ╚██╔╝  ██║  ██║╚════██║    ██║     ██╔══██║██╔══██║██║██║╚██╗██║
 ╚██████╔╝   ██║   ██████╔╝███████║    ╚██████╗██║  ██║██║  ██║██║██║ ╚████║
  ╚═════╝    ╚═╝   ╚═════╝ ╚══════╝     ╚═════╝╚═╝  ╚═╝╚═╝  ╚═╝╚═╝╚═╝  ╚═══╝
BANNER
echo -e "${NC}"
echo -e "  ${BOLD}ChainCore / GYDSchain — Master Installer v2.0.0${NC}"
echo -e "  Chain ID: ${CYAN}198282${NC}  |  OS: ${CYAN}${OS_NAME}${NC}"
echo -e "  $(date '+%Y-%m-%d %H:%M:%S %Z')"
echo ""

# ─── Interactive menu (if no mode flag given) ─────────────────────────────────
if [[ -z "$MODE" && "$NONINTERACTIVE" != "1" ]]; then
  echo -e "  ${BOLD}What would you like to install?${NC}"
  echo ""
  echo -e "  ${GREEN}[1]${NC}  System requirements only — does not deploy the dashboard"
  echo -e "       (The default Nginx welcome page remains until you choose option 2)"
  echo -e "       (Node.js, npm, PM2, PostgreSQL, Nginx, UFW, fail2ban, Go, Docker, WireGuard)"
  echo ""
  echo -e "  ${GREEN}[2]${NC}  ChainCore Dashboard"
  echo -e "       (Full web dashboard + API server + database + Nginx — installs requirements first)"
  echo ""
  echo -e "  ${GREEN}[3]${NC}  Blockchain nodes — pick which type(s):"
  echo -e "       [3a] Full node + RPC      (stores full chain state, serves JSON-RPC)"
  echo -e "       [3b] Lite node            (light client, minimal storage)"
  echo -e "       [3c] Validator node       (participates in PoS consensus)"
  echo -e "       [3d] RPC node             (dedicated JSON-RPC endpoint)"
  echo -e "       [3e] Bootnode             (peer discovery only)"
  echo -e "       [3f] Genesis node         (network genesis/bootstrap)"
  echo ""
  echo -e "  ${GREEN}[4]${NC}  Standard stack (requirements + dashboard + bootnode + full + lite)"
  echo -e "       (Excludes validator, genesis, and dedicated RPC; install those separately)"
  echo ""
  echo -e "  ${GREEN}[5]${NC}  Update / redeploy existing installation"
  echo ""
  echo -e "  ${RED}[q]${NC}  Quit"
  echo ""
  read -rp "  Your choice: " MENU_CHOICE
  echo ""

  case "$MENU_CHOICE" in
    1)   MODE="requirements" ;;
    2)   MODE="dashboard" ;;
    3)
      echo -e "  ${BOLD}Node types (enter sub-option, e.g. 3a or 3b):${NC}"
      read -rp "  Sub-choice: " MENU_SUB
      case "$MENU_SUB" in
        3a|a) MODE="fullnode" ;;
        3b|b) MODE="litenode" ;;
        3c|c) MODE="validator" ;;
        3d|d) MODE="rpc" ;;
        3e|e) MODE="bootnode" ;;
        3f|f) MODE="genesis" ;;
        *)    err "Unknown sub-choice: $MENU_SUB"; exit 1 ;;
      esac
      ;;
    4)  MODE="all" ;;
    5)  MODE="redeploy" ;;
    q|Q) echo "Aborted."; exit 0 ;;
    *)  err "Invalid choice: $MENU_CHOICE"; exit 1 ;;
  esac
fi

[[ -n "$MODE" ]] || { err "No mode selected. Use --help for usage."; exit 1; }
if (( ${#REQUIREMENT_ARGS[@]} > 0 )) && [[ "$MODE" != "requirements" ]]; then
  err "Requirements options can only be used with --requirements."
  exit 1
fi

# ─── Helper: resolve script path ──────────────────────────────────────────────
find_script() {
  local name="$1"
  local locations=(
    "${SCRIPT_DIR}/public/scripts/${name}"
    "${SCRIPT_DIR}/scripts/${name}"
    "/var/www/gydschain/public/scripts/${name}"
    "/opt/gydschain/public/scripts/${name}"
  )
  for loc in "${locations[@]}"; do
    [[ -f "$loc" ]] && { echo "$loc"; return 0; }
  done
  echo ""
  return 1
}

require_script() {
  local path
  path=$(find_script "$1") || {
    err "Script not found: $1"
    err "Expected in: ${SCRIPT_DIR}/public/scripts/ or ${SCRIPT_DIR}/scripts/"
    return 1
  }
  printf '%s\n' "$path"
}

run_script() {
  local script="$1"; shift
  local path
  path=$(find_script "$script" || true)
  if [[ -z "$path" ]]; then
    err "Script not found: $script"
    err "Expected in: ${SCRIPT_DIR}/public/scripts/ or ${SCRIPT_DIR}/scripts/"
    exit 1
  fi
  info "Running: $path $*"
  bash "$path" "$@"
}

# Network settings can be added later in Admin → Server Config or in .env.
# Read them from those files (never executed, only KEY=VALUE lines) so a rerun
# of this installer picks them up without exporting anything by hand.
NETWORK_SETTING_KEYS=(GYDS_GENESIS_HASH GYDS_BOOTSTRAP_NODES GYDS_ALLOWED_NODES LITE_RPC_ENDPOINTS GYDS_UPSTREAM_RPC GYDS_NODE_SCRIPTS_URL)
load_saved_network_settings() {
  local app_dir="${APP_DIR:-/var/www/gydschain}" file key val wanted
  for file in "${app_dir}/gyds-config.env" "${app_dir}/.env" "${SCRIPT_DIR}/.env"; do
    [[ -f "$file" && -r "$file" ]] || continue
    while IFS='=' read -r key val || [[ -n "$key" ]]; do
      key="${key#export }"
      key="${key//[[:space:]]/}"
      for wanted in "${NETWORK_SETTING_KEYS[@]}"; do
        [[ "$key" == "$wanted" ]] || continue
        val="${val%$'\r'}"
        val="${val#\"}"; val="${val%\"}"
        val="${val#\'}"; val="${val%\'}"
        [[ -z "${!key:-}" && -n "$val" ]] && printf -v "$key" '%s' "$val"
      done
    done < "$file"
  done
  return 0
}

network_settings_apply() {
  [[ "$MODE" == "all" || "$MODE" == "litenode" || "$MODE" == "bootnode" ]]
}

genesis_hash_needed() {
  [[ "$MODE" == "all" || "$MODE" == "bootnode" ]] && [[ "${CHAIN_ID:-198282}" == "198282" ]]
}

prompt_all_configuration() {
  network_settings_apply || return 0
  [[ "$NONINTERACTIVE" != "1" && -t 0 ]] || return 0
  step "Network settings (optional — press Enter to skip and add them later)"
  if genesis_hash_needed && [[ -z "${GYDS_GENESIS_HASH:-}" ]]; then
    read -rp "Verified mainnet genesis hash (0x + 64 hex characters): " GYDS_GENESIS_HASH || true
  fi
  if [[ "$MODE" != "bootnode" ]]; then
    if [[ -z "${GYDS_BOOTSTRAP_NODES:-}" ]]; then
      read -rp "Trusted bootstrap peer(s), comma-separated: " GYDS_BOOTSTRAP_NODES || true
    fi
    if [[ -z "${GYDS_ALLOWED_NODES:-}" ]]; then
      read -rp "Approved lite-node peer ID(s), comma-separated: " GYDS_ALLOWED_NODES || true
    fi
  fi
}

# Missing settings no longer stop the install: the roles that need them are
# left waiting and everything else is installed. Values that are present but
# malformed are still rejected before any change is made.
validate_all_configuration() {
  network_settings_apply || return 0
  local pending=()
  if genesis_hash_needed; then
    if [[ -z "${GYDS_GENESIS_HASH:-}" ]]; then
      pending+=("GYDS_GENESIS_HASH — needed by the bootnode")
    elif [[ ! "${GYDS_GENESIS_HASH}" =~ ^0x[[:xdigit:]]{64}$ || "${GYDS_GENESIS_HASH,,}" =~ ^0x0{64}$ ]]; then
      err "GYDS_GENESIS_HASH must be a non-zero 0x-prefixed 32-byte hash."
      err "No packages or services were changed. Correct the value (or remove it to add later) and rerun."
      return 1
    fi
  fi
  if [[ "$MODE" != "bootnode" ]]; then
    [[ -n "${GYDS_BOOTSTRAP_NODES:-}" ]] || pending+=("GYDS_BOOTSTRAP_NODES — trusted bootstrap peer(s), needed by the lite node")
    [[ -n "${GYDS_ALLOWED_NODES:-}" ]] || pending+=("GYDS_ALLOWED_NODES — approved peer ID(s), needed by the lite node")
  fi
  if (( ${#pending[@]} > 0 )); then
    warn "These network settings are not set yet, so the nodes that need them will wait:"
    printf '      - %s\n' "${pending[@]}"
    warn "The rest of the installation will continue. Add them later in Admin → Server Config"
    warn "or in ${APP_DIR:-/var/www/gydschain}/.env, then rerun this installer with the same option."
  fi
  if [[ "$MODE" == "bootnode" && -z "${GYDS_GENESIS_HASH:-}" ]] && genesis_hash_needed; then
    BOOTNODE_PENDING=1
  fi
  export GYDS_BOOTSTRAP_NODES="${GYDS_BOOTSTRAP_NODES:-}" GYDS_ALLOWED_NODES="${GYDS_ALLOWED_NODES:-}"
  export GYDS_GENESIS_HASH="${GYDS_GENESIS_HASH:-}"
  [[ -n "${LITE_RPC_ENDPOINTS:-}" ]] && export LITE_RPC_ENDPOINTS
  [[ -n "${GYDS_UPSTREAM_RPC:-}" ]] && export GYDS_UPSTREAM_RPC
  [[ -n "${CHAIN_ID:-}" ]] && export CHAIN_ID
  return 0
}

# Validate every dependency before installing packages or changing services.
case "$MODE" in
  requirements) require_script "requirements.sh" >/dev/null ;;
  dashboard)
    require_script "requirements.sh" >/dev/null
    require_script "deploy-dashboard.sh" >/dev/null
    require_script "env-file.sh" >/dev/null
    require_script "install-credentials.sh" >/dev/null ;;
  all)
    require_script "requirements.sh" >/dev/null
    require_script "deploy-dashboard.sh" >/dev/null
    require_script "env-file.sh" >/dev/null
    require_script "install-all-nodes.sh" >/dev/null
    require_script "install-bootnode.sh" >/dev/null
    require_script "install-fullnode.sh" >/dev/null
    require_script "install-litenode.sh" >/dev/null
    require_script "node-network.sh" >/dev/null
    require_script "node-profile.sh" >/dev/null
    NODE_SOURCE_PREFLIGHT=$(require_script "node-source-preflight.sh") ;;
  fullnode|litenode|validator|rpc|bootnode|genesis)
    require_script "requirements.sh" >/dev/null
    require_script "node-network.sh" >/dev/null
    case "$MODE" in fullnode|litenode) require_script "node-profile.sh" >/dev/null ;; esac
    # The lite node is installed through the multi-node installer.
    [[ "$MODE" != "litenode" ]] || require_script "install-all-nodes.sh" >/dev/null
    NODE_SOURCE_PREFLIGHT=$(require_script "node-source-preflight.sh")
    NODE_SCRIPT="install-${MODE}.sh"
    case "$MODE" in
      validator) NODE_SCRIPT="install-validatornode.sh" ;;
      rpc) NODE_SCRIPT="install-rpcnode.sh" ;;
    esac
    require_script "$NODE_SCRIPT" >/dev/null ;;
  redeploy)
    require_script "gyds-update.sh" >/dev/null ;;
esac
BOOTNODE_PENDING=0
load_saved_network_settings
validate_node_scripts_source
prompt_all_configuration
validate_all_configuration

preflight_node_source() {
  local role="$1" source_dir="${2:-}"
  bash "$NODE_SOURCE_PREFLIGHT" "$PROJECT_ROOT" "$role" "$source_dir"
}

if [[ -n "${NODE_SOURCE_PREFLIGHT:-}" ]]; then
  PROJECT_ROOT="${PROJECT_ROOT:-$(cd "$(dirname "$NODE_SOURCE_PREFLIGHT")/../.." && pwd)}"
  case "$MODE" in
    all)
      preflight_node_source bootnode
      preflight_node_source fullnode
      preflight_node_source litenode
      ;;
    fullnode) preflight_node_source fullnode "${NODE_SOURCE_DIR:-}" ;;
    litenode) preflight_node_source litenode "${NODE_SOURCE_DIR:-}" ;;
    validator) preflight_node_source validatornode "${NODE_SOURCE_DIR:-}" ;;
    rpc) preflight_node_source rpcnode "${NODE_SOURCE_DIR:-}" ;;
    bootnode) preflight_node_source bootnode "${SRC_DIR:-}" ;;
    genesis) preflight_node_source genesis "${NODE_SOURCE_DIR:-}" ;;
  esac
fi

REQ_SCRIPT=$(find_script "requirements.sh" || true)
# Do not print the failing command: it could contain credentials.
trap 'status=$?; err "Installation failed during $MODE (line $LINENO, exit $status). Review the preceding error; installation is incomplete."; exit "$status"' ERR

# Every installation mode that deploys the dashboard or a node generates all of
# its credentials automatically and saves them to one private file. Re-runs
# reuse the existing values instead of rotating them.
case "$MODE" in
  dashboard|all|fullnode|litenode|validator|rpc|bootnode|genesis)
    CRED_SCRIPT=$(require_script "install-credentials.sh")
    # shellcheck source=/dev/null
    source "$CRED_SCRIPT"
    gyds_load_or_create_credentials "$MODE"
    [[ "$MODE" == "all" ]] && NONINTERACTIVE=1
    log "Credentials generated and saved to $GYDS_CREDENTIALS_FILE (private, owner-only)"
    if [[ "$MODE" != "dashboard" && "$MODE" != "all" ]]; then
      # Node installers never consume the dashboard credentials, so keep them
      # out of their child environments (they stay in the private file).
      export -n FOUNDER_USERNAME FOUNDER_PASSWORD ADMIN_USERNAME ADMIN_PASSWORD \
        SESSION_SECRET PG_USER PG_DBNAME PG_PASS PGADMIN_EMAIL PGADMIN_PASSWORD \
        WALLET_ENCRYPTION_KEY 2>/dev/null || true
    fi
    ;;
esac

# ─── Execute chosen mode ───────────────────────────────────────────────────────
case "$MODE" in

  # ── 1. Requirements only ───────────────────────────────────────────────────
  requirements)
    step "Installing system requirements"
    # Expand safely when empty: older Bash treats an empty array as unset under set -u.
    NONINTERACTIVE="$NONINTERACTIVE" bash "$REQ_SCRIPT" ${REQUIREMENT_ARGS[@]+"${REQUIREMENT_ARGS[@]}"}
    ;;

  # ── 2. Dashboard ───────────────────────────────────────────────────────────
  dashboard)
    step "Installing requirements + ChainCore Dashboard"

    # Install requirements first
    if [[ -f "$REQ_SCRIPT" ]]; then
      info "Step 1/2 — System requirements"
      NONINTERACTIVE="$NONINTERACTIVE" bash "$REQ_SCRIPT" --minimal
    fi

    info "Step 2/2 — ChainCore Dashboard"
    DEPLOY_SCRIPT=$(find_script "deploy-dashboard.sh")
    [[ -n "$DEPLOY_SCRIPT" ]] || { err "deploy-dashboard.sh not found"; exit 1; }
    NONINTERACTIVE="$NONINTERACTIVE" bash "$DEPLOY_SCRIPT"
    ;;

  # ── 3. Individual node types ───────────────────────────────────────────────
  fullnode)
    step "Installing requirements + Full Node"
    NONINTERACTIVE="$NONINTERACTIVE" bash "$REQ_SCRIPT" --no-docker
    run_script "install-fullnode.sh"
    ;;

  litenode)
    step "Installing requirements + Lite Node"
    NONINTERACTIVE="$NONINTERACTIVE" bash "$REQ_SCRIPT" --no-docker --no-wireguard
    run_script "install-all-nodes.sh" --litenode
    ;;

  validator)
    step "Installing requirements + Validator Node"
    NONINTERACTIVE="$NONINTERACTIVE" bash "$REQ_SCRIPT"
    run_script "install-validatornode.sh"
    ;;

  rpc)
    step "Installing requirements + RPC Node"
    NONINTERACTIVE="$NONINTERACTIVE" bash "$REQ_SCRIPT" --no-docker
    run_script "install-rpcnode.sh"
    ;;

  bootnode)
    step "Installing requirements + Bootnode"
    NONINTERACTIVE="$NONINTERACTIVE" bash "$REQ_SCRIPT" --no-docker
    if [[ "$BOOTNODE_PENDING" == "1" ]]; then
      warn "Bootnode is waiting for GYDS_GENESIS_HASH. Add it in Admin → Server Config or .env,"
      warn "then rerun: sudo bash \"$SCRIPT_DIR/install.sh\" --bootnode"
    else
      run_script "install-bootnode.sh"
    fi
    ;;

  genesis)
    step "Installing requirements + Genesis Node"
    NONINTERACTIVE="$NONINTERACTIVE" bash "$REQ_SCRIPT"
    run_script "install-genesis.sh"
    ;;

  # ── 4. Standard stack ───────────────────────────────────────────────────────
  all)
    step "Standard stack — requirements + dashboard + bootnode + full + lite nodes"
    warn "Validator, genesis, and dedicated RPC nodes are not included; install those separately. This may take 15-30 minutes."

    if [[ "$NONINTERACTIVE" != "1" ]]; then
      read -rp "Continue? (y/N) " -n 1 _all_ok; echo
      [[ "$_all_ok" =~ ^[Yy]$ ]] || { echo "Aborted."; exit 0; }
    fi

    info "1/3 — System requirements"
    NONINTERACTIVE=1 bash "$REQ_SCRIPT"

    info "2/3 — ChainCore Dashboard"
    DEPLOY_SCRIPT=$(find_script "deploy-dashboard.sh")
    if [[ -n "$DEPLOY_SCRIPT" ]]; then
      NONINTERACTIVE=1 bash "$DEPLOY_SCRIPT"
    else
      err "deploy-dashboard.sh not found — cannot complete the dashboard installation"
      exit 1
    fi

    info "3/3 — Standard node bundle (bootnode + full + lite)"
    ALL_NODES_SCRIPT=$(find_script "install-all-nodes.sh")
    if [[ -z "$ALL_NODES_SCRIPT" ]]; then
      err "install-all-nodes.sh was not found; the dashboard is installed, but node installation did not run."
      exit 1
    fi
    if ! NONINTERACTIVE=1 bash "$ALL_NODES_SCRIPT" --all; then
      err "Some node roles were skipped or failed. Other selected roles were attempted; check the node installer output and logs."
      exit 1
    fi
    ;;

  # ── 5. Redeploy / update ────────────────────────────────────────────────────
  redeploy)
    step "Updating existing installation — preserving user accounts"
    run_script "gyds-update.sh"
    ;;

  *)
    err "Unknown mode: $MODE"
    exit 1
    ;;
esac

# The credentials were saved to the mode-600 .env by the dashboard deploy;
# stop exporting them to later helper processes.
export -n FOUNDER_PASSWORD ADMIN_PASSWORD SESSION_SECRET PG_PASS WALLET_ENCRYPTION_KEY PGADMIN_PASSWORD 2>/dev/null || true

# Register services installed on this host in the dashboard database.
# The all/lite installers perform this after installing their user/system units.
if [[ "$MODE" != "requirements" && "$MODE" != "all" && "$MODE" != "litenode" ]]; then
  REGISTER_SCRIPT=$(find_script "register-local-nodes.sh" || true)
  if [[ -n "$REGISTER_SCRIPT" ]]; then
    APP_DIR="${APP_DIR:-/var/www/gydschain}" bash "$REGISTER_SCRIPT" || \
      warn "Local node registration did not complete; the dashboard may still show zero nodes."
  fi
fi

echo ""
if [[ "$MODE" == "requirements" ]]; then
  log "System requirements installed — the dashboard has NOT been deployed."
  info "To install the dashboard and replace the Nginx welcome page, run:"
  echo "  sudo bash \"$SCRIPT_DIR/install.sh\" --dashboard"
else
  log "Installation complete — $(date '+%Y-%m-%d %H:%M:%S')"
  if [[ "$MODE" == "dashboard" || "$MODE" == "all" ]]; then
    info "Nodes can be installed now or later from Admin → Node Installer, or by rerunning:"
    echo "  sudo bash \"$SCRIPT_DIR/install.sh\" --fullnode   # also --litenode --validator --rpc --bootnode --genesis"
    if [[ -n "${GYDS_NODE_SCRIPTS_URL:-}" ]]; then
      info "Node scripts source: $GYDS_NODE_SCRIPTS_URL (editable later in Admin → Server Config)"
    fi
  fi
fi
# Only modes that sourced install-credentials.sh define gyds_record_node_keys;
# a GYDS_CREDENTIALS_FILE inherited from the environment must not crash
# dashboard/requirements/redeploy runs after a successful install.
if [[ -n "${GYDS_CREDENTIALS_FILE:-}" && -f "$GYDS_CREDENTIALS_FILE" ]] &&
    declare -F gyds_record_node_keys >/dev/null; then
  gyds_record_node_keys
  info "Auto-generated credentials (founder/admin logins, database, pgAdmin, wallet key):"
  info "  $GYDS_CREDENTIALS_FILE (owner-only, mode 600)"
  info "View them with: sudo cat $GYDS_CREDENTIALS_FILE"
fi
