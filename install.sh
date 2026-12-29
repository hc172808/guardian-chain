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
# ║    sudo bash install.sh --requirements       # system deps only             ║
# ║    sudo bash install.sh --dashboard          # dashboard only               ║
# ║    sudo bash install.sh --fullnode           # one node on this server      ║
# ║    sudo bash install.sh --litenode           # (also --validator --rpc      ║
# ║    sudo bash install.sh --boost --genesis    #  --boost --genesis)          ║
# ║    sudo bash install.sh --all                # dashboard + MAIN node        ║
# ║    sudo bash install.sh --redeploy           # update existing install      ║
# ║  Nodes in modes 3 and 4 are installed with gyds-explorer node-setup.sh:      ║
# ║    https://github.com/hc172808/gyds-explorer.git                            ║
# ║  Full mode guide: INSTALL_MODES_GUIDE.md                                     ║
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
    --boost)           select_mode boost ;;
    --genesis|--main)  select_mode genesis ;;
    --bootnode)
      err "The standalone bootnode role is not provided by gyds-explorer node-setup.sh. Use --fullnode (a full node can serve as a peering/bootstrap node) or --boost. See INSTALL_MODES_GUIDE.md."
      exit 1 ;;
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
      sed -n '3,24p' "$0" | sed 's/^# //' | sed 's/^#//'
      echo "  --redeploy                 Update an existing installation"
      echo "  --noninteractive           Skip prompts (requires a mode)"
      echo "  --node-scripts SOURCE      Optional node scripts repo for the dashboard Node Installer, e.g. hc172808/gyds-explorer"
      echo "  --requirements options: --minimal --no-docker --no-go --no-wireguard --certbot --pg-client-only"
      echo ""
      echo "  Modes 3 (single node) and 4 (dashboard + MAIN node) use gyds-explorer node-setup.sh:"
      echo "    https://github.com/hc172808/gyds-explorer.git"
      echo "  Each node-setup.sh install handles ONE node per server; see INSTALL_MODES_GUIDE.md."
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
  echo -e "  ${GREEN}[3]${NC}  Blockchain node — ONE node per server via gyds-explorer node-setup.sh:"
  echo -e "       [3a] Full node            (NODE_TYPE=full, syncs from MAIN)"
  echo -e "       [3b] Lite node            (NODE_TYPE=lite, syncs from FULL nodes)"
  echo -e "       [3c] Validator node       (NODE_TYPE=validator, Clique authority)"
  echo -e "       [3d] RPC node             (NODE_TYPE=rpc, public JSON-RPC endpoint)"
  echo -e "       [3e] Boost node           (NODE_TYPE=boost, extra archive RPC)"
  echo -e "       [3f] Genesis / MAIN node  (NODE_TYPE=main, one authority per network)"
  echo ""
  echo -e "  ${GREEN}[4]${NC}  Full stack (requirements + dashboard + MAIN node via node-setup.sh)"
  echo -e "       (Add full/lite/rpc/boost/validator nodes on other servers with option 3)"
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
        3e|e) MODE="boost" ;;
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

# Modes 3 (single node) and 4 (dashboard + MAIN node) install nodes with
# gyds-explorer's node-setup.sh. See INSTALL_MODES_GUIDE.md for the full guide.
run_node_setup() {
  local role="$1" wrapper
  wrapper=$(require_script "install-node-setup.sh")
  info "Installing ${role} node with gyds-explorer node-setup.sh..."
  bash "$wrapper" "$role"
}

# Network settings can be added later in Admin → Server Config or in .env.
# Read them from those files (never executed, only KEY=VALUE lines) so a rerun
# of this installer picks them up without exporting anything by hand.
NETWORK_SETTING_KEYS=(
  GYDS_NODE_SCRIPTS_URL
  GYDS_NODE_SETUP_REPO
  GYDS_NODE_SETUP_SCRIPT
  GYDS_MAIN_NODE_IP GYDS_MAIN_NODE_ENODE GYDS_FULL_NODE_IPS
  GYDS_GENESIS_FILE GYDS_PUBLIC_RPC GYDS_P2P_ADVERTISE_IP
  GYDS_P2P_FIREWALL_SCOPE GYDS_P2P_VPN_INTERFACE GYDS_P2P_VPN_CIDR
  GYDS_RPC_VPN_BIND_IP GYDS_VALIDATOR_ADDRESS
  GYDS_NODE_SETUP_ADMIN_WALLET GYDS_NODE_SETUP_ADMIN_LABEL
  GYDS_NODE_SETUP_VALIDATOR_PASSWORD GYDS_NODE_SETUP_NAME
)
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
    require_script "install-node-setup.sh" >/dev/null ;;
  fullnode|litenode|validator|rpc|boost|genesis)
    require_script "requirements.sh" >/dev/null
    require_script "install-node-setup.sh" >/dev/null ;;
  redeploy)
    require_script "gyds-update.sh" >/dev/null ;;
esac
load_saved_network_settings
validate_node_scripts_source
export GYDS_NODE_SETUP_REPO="${GYDS_NODE_SETUP_REPO:-https://github.com/hc172808/gyds-explorer.git}"

REQ_SCRIPT=$(find_script "requirements.sh" || true)
# Do not print the failing command: it could contain credentials.
trap 'status=$?; err "Installation failed during $MODE (line $LINENO, exit $status). Review the preceding error; installation is incomplete."; exit "$status"' ERR

# Every installation mode that deploys the dashboard or a node generates all of
# its credentials automatically and saves them to one private file. Re-runs
# reuse the existing values instead of rotating them.
case "$MODE" in
  dashboard|all|fullnode|litenode|validator|rpc|boost|genesis)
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
    step "Installing requirements + Full node (gyds-explorer node-setup.sh)"
    NONINTERACTIVE="$NONINTERACTIVE" bash "$REQ_SCRIPT" --no-docker
    run_node_setup "fullnode"
    ;;

  litenode)
    step "Installing requirements + Lite node (gyds-explorer node-setup.sh)"
    NONINTERACTIVE="$NONINTERACTIVE" bash "$REQ_SCRIPT" --no-docker --no-wireguard
    run_node_setup "litenode"
    ;;

  validator)
    step "Installing requirements + Validator node (gyds-explorer node-setup.sh)"
    NONINTERACTIVE="$NONINTERACTIVE" bash "$REQ_SCRIPT"
    run_node_setup "validator"
    ;;

  rpc)
    step "Installing requirements + RPC node (gyds-explorer node-setup.sh)"
    NONINTERACTIVE="$NONINTERACTIVE" bash "$REQ_SCRIPT" --no-docker
    run_node_setup "rpc"
    ;;

  boost)
    step "Installing requirements + Boost node (gyds-explorer node-setup.sh)"
    NONINTERACTIVE="$NONINTERACTIVE" bash "$REQ_SCRIPT" --no-docker
    run_node_setup "boost"
    ;;

  genesis)
    step "Installing requirements + MAIN (genesis) node (gyds-explorer node-setup.sh)"
    NONINTERACTIVE="$NONINTERACTIVE" bash "$REQ_SCRIPT"
    run_node_setup "genesis"
    ;;

  # ── 4. Full stack ───────────────────────────────────────────────────────────
  all)
    step "Full stack — requirements + dashboard + MAIN node (gyds-explorer node-setup.sh)"
    warn "gyds-explorer node-setup.sh installs ONE node per server. This mode sets up the dashboard and a MAIN node on this server."
    warn "Install full, lite, rpc, boost, or validator nodes on other servers with option 3. See INSTALL_MODES_GUIDE.md."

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

    info "3/3 — MAIN node via gyds-explorer node-setup.sh"
    run_node_setup "genesis"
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
if [[ "$MODE" != "requirements" && "$MODE" != "dashboard" && "$MODE" != "redeploy" ]]; then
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
  case "$MODE" in
    fullnode|litenode|validator|rpc|boost|genesis|all)
      info "Nodes were installed with gyds-explorer node-setup.sh: ${GYDS_NODE_SETUP_REPO:-https://github.com/hc172808/gyds-explorer.git}"
      info "Check the node: sudo systemctl status gyds-node --no-pager | sudo gyds-status"
      info "Full mode and node connection guide: ${SCRIPT_DIR}/INSTALL_MODES_GUIDE.md"
      ;;
  esac
  if [[ "$MODE" == "dashboard" || "$MODE" == "all" ]]; then
    info "Add or install more nodes now or later from Admin → Node Installer, or on each node server with:"
    echo "  sudo bash \"$SCRIPT_DIR/install.sh\" --fullnode   # also --litenode --validator --rpc --boost --genesis"
    info "Note: gyds-explorer node-setup.sh sets up ONE node per server; use option 3 on each node server."
    if [[ -n "${GYDS_NODE_SCRIPTS_URL:-}" ]]; then
      info "Node scripts source: $GYDS_NODE_SCRIPTS_URL (dashboard Node Installer; editable later in Admin → Server Config)"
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
