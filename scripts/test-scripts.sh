#!/usr/bin/env bash
#═══════════════════════════════════════════════════════════════════════════════
#  GYDSchain — Script Test Suite
#  Tests all bash scripts for syntax, structure, and required content.
#  Safe to run on any machine — no changes are made to the system.
#
#  Usage:
#    bash scripts/test-scripts.sh           # test all scripts
#    bash scripts/test-scripts.sh --verbose # verbose output
#═══════════════════════════════════════════════════════════════════════════════
set -euo pipefail

VERBOSE=false
[[ "${1:-}" == "--verbose" ]] && VERBOSE=true

# ─── Colors ──────────────────────────────────────────────────────────────────
GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'
RED='\033[0;31m'; BOLD='\033[1m'; NC='\033[0m'
PASS=0; FAIL=0; WARN=0

pass() { echo -e "  ${GREEN}[PASS]${NC} $*"; PASS=$((PASS + 1)); }
fail() { echo -e "  ${RED}[FAIL]${NC} $*"; FAIL=$((FAIL + 1)); }
warn() { echo -e "  ${YELLOW}[WARN]${NC} $*"; WARN=$((WARN + 1)); }
info() { echo -e "  ${CYAN}[INFO]${NC} $*"; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

echo ""
echo -e "${BOLD}${CYAN}GYDSchain Script Test Suite${NC}"
echo -e "────────────────────────────────────────"
echo ""

# ─── Helpers ─────────────────────────────────────────────────────────────────
check_syntax() {
  local file="$1"
  if bash -n "$file" 2>/dev/null; then
    pass "Syntax OK: $(basename "$file")"
    return 0
  else
    fail "Syntax error in: $(basename "$file")"
    bash -n "$file" 2>&1 | sed 's/^/    /'
    return 1
  fi
}

check_executable() {
  local file="$1"
  if [[ -x "$file" ]]; then
    pass "Executable: $(basename "$file")"
  else
    warn "Not executable: $(basename "$file") (run: chmod +x $file)"
  fi
}

check_shebang() {
  local file="$1"
  local first name
  first="$(head -1 "$file")"
  name="$(basename "$file")"
  if [[ "$first" == "#!/usr/bin/env bash" || "$first" == "#!/bin/bash" ]]; then
    pass "Shebang OK: $(basename "$file")"
  elif [[ "$first" == "#!/data/data/com.termux/files/usr/bin/bash" && "$name" == "install-termux.sh" ]]; then
    pass "Termux shebang OK: $name"
  else
    warn "Unrecognized shebang in $(basename "$file"): $first"
  fi
}

check_contains() {
  local file="$1"
  local pattern="$2"
  local label="$3"
  if grep -q -- "$pattern" "$file" 2>/dev/null; then
    [[ "$VERBOSE" == "true" ]] && pass "$label: $(basename "$file")"
    return 0
  else
    fail "Missing '$label' in $(basename "$file")"
    return 1
  fi
}

check_no_pattern() {
  local file="$1"
  local pattern="$2"
  local label="$3"
  if grep -q -- "$pattern" "$file" 2>/dev/null; then
    fail "Found dangerous pattern '$label' in $(basename "$file")"
    grep -n "$pattern" "$file" | head -3 | sed 's/^/    /'
    return 1
  else
    [[ "$VERBOSE" == "true" ]] && pass "No '$label' in $(basename "$file")"
    return 0
  fi
}

# ═════════════════════════════════════════════════════════════════════════════
echo -e "${BOLD}[ 1 ] Locate scripts${NC}"
# ═════════════════════════════════════════════════════════════════════════════

SCRIPTS=(
  "$SCRIPT_DIR/setup-ubuntu-server.sh"
  "$SCRIPT_DIR/setup-validator-node.sh"
  "$REPO_ROOT/public/scripts/install-fullnode-service.sh"
  "$REPO_ROOT/install.sh"
)

# Also include legacy scripts in public/scripts/
LEGACY_SCRIPTS=()
for f in "$REPO_ROOT/public/scripts/"*.sh; do
  [[ -f "$f" ]] && LEGACY_SCRIPTS+=("$f")
done

ALL_SCRIPTS=("${SCRIPTS[@]}" "${LEGACY_SCRIPTS[@]}")
SYNTAX_SCRIPTS=()
while IFS= read -r -d '' f; do
  SYNTAX_SCRIPTS+=("$f")
done < <(find "$REPO_ROOT" -type f -name '*.sh' \
  -not -path "$REPO_ROOT/.git/*" \
  -not -path "$REPO_ROOT/node_modules/*" \
  -not -path "$REPO_ROOT/dist/*" \
  -not -path "$REPO_ROOT/.local/*" \
  -not -path "$REPO_ROOT/.cache/*" \
  -not -path "$REPO_ROOT/attached_assets/*" -print0)

for s in "${ALL_SCRIPTS[@]}"; do
  if [[ -f "$s" ]]; then
    pass "Found: ${s#$REPO_ROOT/}"
  else
    fail "Missing: ${s#$REPO_ROOT/}"
  fi
done

echo ""
echo -e "${BOLD}[ 2 ] Syntax check (bash -n)${NC}"
# ═════════════════════════════════════════════════════════════════════════════
info "Checking ${#SYNTAX_SCRIPTS[@]} project shell scripts (excluding generated dist and tooling)"
for s in "${SYNTAX_SCRIPTS[@]}"; do
  check_syntax "$s"
done

echo ""
echo -e "${BOLD}[ 2a ] ShellCheck error-level scan${NC}"
if command -v shellcheck >/dev/null 2>&1; then
  if shellcheck --severity=error "${SYNTAX_SCRIPTS[@]}"; then
    pass "No ShellCheck error-level findings"
  else
    fail "ShellCheck error-level findings"
  fi
else
  warn "ShellCheck is not installed; skipping its error-level scan"
fi

echo ""
echo -e "${BOLD}[ 3 ] Shebang check${NC}"
# ═════════════════════════════════════════════════════════════════════════════
for s in "${ALL_SCRIPTS[@]}"; do
  [[ -f "$s" ]] && check_shebang "$s"
done

echo ""
echo -e "${BOLD}[ 4 ] Executable bit${NC}"
# ═════════════════════════════════════════════════════════════════════════════
for s in "${ALL_SCRIPTS[@]}"; do
  [[ -f "$s" ]] && check_executable "$s"
done

echo ""
echo -e "${BOLD}[ 5 ] Required content — setup-ubuntu-server.sh${NC}"
# ═════════════════════════════════════════════════════════════════════════════
S="$SCRIPT_DIR/setup-ubuntu-server.sh"
if [[ -f "$S" ]]; then
  check_contains "$S" "set -euo pipefail"    "strict mode"
  check_contains "$S" "EUID -eq 0"           "root check"
  check_contains "$S" "GO_VERSION"           "Go installation"
  check_contains "$S" "apt-get"              "apt package install"
  check_contains "$S" "ufw"                  "firewall setup"
  check_contains "$S" "fail2ban"             "fail2ban setup"
  check_contains "$S" "nginx"                "nginx setup"
  check_contains "$S" "certbot"              "SSL/certbot"
  check_contains "$S" "wireguard"            "WireGuard"
  check_contains "$S" "gyds-fullnode"        "binary install"
  check_contains "$S" "logrotate"            "log rotation"
  check_contains "$S" "sysctl"               "kernel tuning"
  check_contains "$S" "CHAIN_ID"             "chain ID config"
  check_contains "$S" "198282"                "correct chain ID"
  check_contains "$S" "netlifegy.com"        "domain reference"
  check_contains "$S" "gydschain"            "service user"
fi

echo ""
echo -e "${BOLD}[ 6 ] Required content — setup-validator-node.sh${NC}"
# ═════════════════════════════════════════════════════════════════════════════
S="$SCRIPT_DIR/setup-validator-node.sh"
if [[ -f "$S" ]]; then
  check_contains "$S" "set -euo pipefail"        "strict mode"
  check_contains "$S" "EUID -eq 0"               "root check"
  check_contains "$S" "WALLET_ADDR"              "wallet address"
  check_contains "$S" "validator.key"            "validator key"
  check_contains "$S" "validator.toml"           "config file"
  check_contains "$S" "gyds-validator.service"   "systemd service"
  check_contains "$S" "systemctl enable"         "service enable"
  check_contains "$S" "systemctl start"          "service start"
  check_contains "$S" "WireGuard"                "WireGuard"
  check_contains "$S" "commission"               "commission config"
  check_contains "$S" "slashing"                 "slashing config"
  check_contains "$S" "NoNewPrivileges"          "systemd hardening"
  check_contains "$S" "ProtectSystem"            "systemd hardening"
  check_contains "$S" "logrotate"                "log rotation"
  check_contains "$S" "CHAIN_ID"                 "chain ID"
  check_contains "$S" "198282"                    "correct chain ID"
  check_contains "$S" 'WALLET_ADDR.*=~'           "wallet address validation"
  check_contains "$S" "BACK UP"                  "key backup warning"
fi

echo ""
echo -e "${BOLD}[ 7 ] Installer regression checks${NC}"
# ═════════════════════════════════════════════════════════════════════════════
if command -v python3 >/dev/null 2>&1; then
  if python3 "$SCRIPT_DIR/test-install.py"; then
    pass "Master installer isolated execution regressions"
  else
    fail "Master installer isolated execution regressions"
  fi
  if python3 "$SCRIPT_DIR/test-node-registration.py"; then
    pass "Local node registration isolation regression"
  else
    fail "Local node registration isolation regression"
  fi
  if python3 "$SCRIPT_DIR/test-install-all-nodes.py"; then
    pass "Independent node installation failure regression"
  else
    fail "Independent node installation failure regression"
  fi
  if python3 "$SCRIPT_DIR/test-install-node-setup.py"; then
    pass "gyds-explorer node-setup installer wrapper regression"
  else
    fail "gyds-explorer node-setup installer wrapper regression"
  fi
else
  warn "Python 3 unavailable; skipping isolated installer and node-registration checks"
fi
check_contains "$REPO_ROOT/install.sh" "does not deploy the dashboard" "requirements-only warning"
check_contains "$REPO_ROOT/install.sh" "dashboard has NOT been deployed" "requirements-only completion notice"
check_contains "$REPO_ROOT/install.sh" "cannot complete the dashboard installation" "dashboard install failure is not masked"
check_contains "$REPO_ROOT/install.sh" "run_node_setup \"genesis\"" "mode 4 installs MAIN node with node-setup.sh"
check_contains "$REPO_ROOT/install.sh" "install-node-setup.sh" "modes 3 and 4 call the gyds-explorer node-setup wrapper"
check_contains "$REPO_ROOT/install.sh" "https://github.com/hc172808/gyds-explorer.git" "installer uses gyds-explorer node-setup source"
check_contains "$REPO_ROOT/public/scripts/install-node-setup.sh" "NODE_SETUP_TYPE=\"main\"" "node setup wrapper maps genesis to NODE_SETUP_TYPE=main"
check_contains "$REPO_ROOT/public/scripts/install-node-setup.sh" "git clone --quiet --depth 1" "node setup wrapper clones gyds-explorer"
check_contains "$REPO_ROOT/public/scripts/install-node-setup.sh" "GYDS_MAIN_NODE_IP" "node setup wrapper supports non-interactive MAIN IP"
check_contains "$REPO_ROOT/public/scripts/register-local-nodes.sh" "register_node_setup_service" "dashboard registers gyds-node node-setup services"
check_contains "$REPO_ROOT/INSTALL_MODES_GUIDE.md" "one node per server" "full mode guide explains one node per server"
check_contains "$REPO_ROOT/INSTALL_MODES_GUIDE.md" "Mode 4 — full stack" "full mode guide covers mode 4"
check_contains "$REPO_ROOT/INSTALL_MODES_GUIDE.md" "GYDS_FULL_NODE_IPS" "full mode guide documents lite node settings"
check_contains "$REPO_ROOT/public/scripts/apt-helpers.sh" "apt_update_safe" "shared apt repository repair helper"
check_contains "$REPO_ROOT/public/scripts/apt-helpers.sh" "apt_key_install" "world-readable apt key installation helper"
check_contains "$REPO_ROOT/public/scripts/node-network.sh" "apt-helpers.sh" "node installers load shared apt helpers"
check_contains "$REPO_ROOT/install.sh" "--node-scripts" "optional node scripts source option"
check_contains "$REPO_ROOT/src/components/admin/NodeInstaller.tsx" "EXTERNAL_NODE_SETUP" "optional external node-setup.sh support"
check_contains "$REPO_ROOT/server/routes.ts" "GYDS_NODE_SCRIPTS_URL" "admin-configurable node scripts source"
check_contains "$REPO_ROOT/public/scripts/install-bootnode.sh" "node-fixes/common" "bootnode build stages shared Go module"
check_contains "$REPO_ROOT/public/scripts/install-all-nodes.sh" '${USER:-}' "lite-node target user works without USER env"
check_contains "$REPO_ROOT/public/scripts/deploy-dashboard.sh" "export -n NODE_ENV" "redeploy npm build keeps dev dependencies"
check_contains "$REPO_ROOT/public/scripts/deploy-dashboard.sh" "api-out.log" "dashboard reclaims PM2 log ownership"
check_contains "$REPO_ROOT/public/scripts/install-bootnode.sh" "bootnode-error.log" "bootnode only owns its own log files"
check_contains "$REPO_ROOT/node-fixes/fullnode/rpc/server.go" "resolveBlockByNumber" "fullnode RPC serves eth_getBlockByNumber by requested number"
check_contains "$REPO_ROOT/node-fixes/rpcnode/rpc/server.go" "resolveBlockByNumber" "rpcnode RPC serves eth_getBlockByNumber by requested number"
check_contains "$REPO_ROOT/node-fixes/genesis/rpc/server.go" "resolveBlockByNumber" "genesis RPC serves eth_getBlockByNumber by requested number"
check_contains "$REPO_ROOT/node-fixes/boostnode/rpc/server.go" "resolveBlockByNumber" "boostnode RPC serves eth_getBlockByNumber by requested number"
check_contains "$REPO_ROOT/node-fixes/validatornode/rpc/server.go" "resolveBlockByNumber" "validator RPC serves eth_getBlockByNumber by requested number"
check_contains "$REPO_ROOT/server/routes.ts" "parseNodeRpcTarget" "Add Node by URL supports https and explicit ports"
check_contains "$REPO_ROOT/server/routes.ts" "rpc_url" "node endpoints store and use full RPC URLs"
check_contains "$REPO_ROOT/server/startup-migrate.ts" "node_installations ADD COLUMN IF NOT EXISTS rpc_url" "node rpc_url migration"
check_contains "$REPO_ROOT/src/components/admin/NodeInstaller.tsx" "NODE_RPC_PORTS" "node registration uses role-specific RPC ports"
check_contains "$REPO_ROOT/src/components/admin/NodeInstaller.tsx" "PUBLIC_RPC=yes" "remote node-setup commands can expose RPC for monitoring"
check_contains "$REPO_ROOT/src/components/admin/NodeInstaller.tsx" "switch-use-node-setup-local" "node-setup.sh is optional for localhost nodes"
check_contains "$REPO_ROOT/src/pages/Admin.tsx" "addNodeVpnIp" "Add Node by URL has an optional VPN IP field"
check_no_pattern "$REPO_ROOT/src/pages/Admin.tsx" '10\.0\.0\.\${' "no auto-assigned VPN IPs in node list"
check_contains "$REPO_ROOT/server/startup-migrate.ts" "node_installations ADD COLUMN IF NOT EXISTS vpn_ip" "explicit node vpn_ip migration"
check_contains "$REPO_ROOT/server/defiProtocol.ts" "registerDeFiProtocolRoutes" "real DeFi protocol routes are registered"
check_contains "$REPO_ROOT/server/defiProtocol.ts" "pending_source_proof" "bridge requires source proof before settlement"
check_contains "$REPO_ROOT/server/defiProtocol.ts" "matchOrderBook" "order matching engine uses price-time fills"
check_contains "$REPO_ROOT/server/privilegedWallets.ts" "0xbeeb0034a7a0019fe12aa36025082d072ebd4a34" "configured admin wallet is privileged"
check_contains "$REPO_ROOT/server/nodeBuilder.ts" "registerNodeBuilderRoutes" "admin node builder routes exist"
check_contains "$REPO_ROOT/server/nodeBuilder.ts" "/api/admin/nodes/build" "admin can trigger node builds"
check_contains "$REPO_ROOT/server/nodeBuilder.ts" "ENODE_PATTERN" "node builder validates enode URLs"
check_contains "$REPO_ROOT/src/components/admin/NodeBuilder.tsx" "Build Nodes from Dashboard" "admin dashboard includes node builder UI"
check_contains "$REPO_ROOT/server/chainRpc.ts" "GYDS_NODE_RPC_URLS" "node RPC env lists feed Genesis Time"
check_contains "$REPO_ROOT/server/chainRpc.ts" "GYDS_GENESIS_RPC_URL" "genesis RPC env URL is configured"
check_contains "$REPO_ROOT/server/genesisStatus.ts" "diagnoseGenesisRpc" "genesis status reports per-RPC diagnostics"
check_contains "$REPO_ROOT/public/scripts/deploy-dashboard.sh" "ENABLE_SERVER_UPDATES" "dashboard deploy enables server updates"
check_contains "$REPO_ROOT/public/scripts/deploy-dashboard.sh" "DASHBOARD_UPDATE_STATE_DIR" "dashboard deploy configures update state directory"
check_contains "$REPO_ROOT/.env" "ENABLE_SERVER_UPDATES=true" "environment enables server updates"
check_contains "$REPO_ROOT/.env" "GYDS_NODE_RPC_URLS=" "environment exposes node RPC URL list"
if grep -rq "supabase" "$REPO_ROOT/src/components/defi" --include='*.tsx' --include='*.ts'; then
  fail "DeFi components must use Express APIs instead of direct Supabase access"
else
  [[ "$VERBOSE" == "true" ]] && pass "DeFi components do not use Supabase directly"
fi
check_no_pattern "$REPO_ROOT/server/routes.ts" "nextOctet" "WireGuard sync never auto-allocates VPN IPs"
check_contains "$REPO_ROOT/public/scripts/register-local-nodes.sh" "GYDS_RPC_PORT" "local node registration reads configured RPC ports"
check_contains "$REPO_ROOT/public/scripts/install-all-nodes.sh" "Skipping bootnode" "unsupported bootnode skipped during all-nodes install"
check_contains "$REPO_ROOT/public/scripts/install-all-nodes.sh" "BOOTNODE_INSTALLED" "only report bootnode service when installed"
check_contains "$REPO_ROOT/public/scripts/install-all-nodes.sh" "FAILED_NODES" "failed node roles are recorded without aborting other roles"
check_contains "$REPO_ROOT/public/scripts/install-all-nodes.sh" "continuing with other selected node roles" "node install failure does not stop remaining roles"
check_contains "$REPO_ROOT/public/scripts/install-all-nodes.sh" "SKIPPED_NODES" "ineligible node roles are reported as skipped"
check_contains "$REPO_ROOT/public/scripts/install-all-nodes.sh" "GYDS_RPC_PORT=8547" "lite/RPC nodes use a non-conflicting port"
check_contains "$REPO_ROOT/public/scripts/install-all-nodes.sh" "register-local-nodes.sh" "all-nodes installation registers local services"
check_contains "$REPO_ROOT/public/scripts/install-litenode.sh" "systemctl --user start gyds-litenode" "lite-node installer starts its service"
check_contains "$REPO_ROOT/public/scripts/register-local-nodes.sh" "INSERT INTO node_installations" "local node registration writes dashboard rows"
check_contains "$REPO_ROOT/server/routes.ts" "Math.max(netNodes.length, registeredRunningNodes)" "network stats include registered services"
check_contains "$REPO_ROOT/public/scripts/install-bootnode.sh" 'GO_VERSION="${GO_VERSION:-1.25.0}"' "bootnode Go version matches canonical source"
check_contains "$REPO_ROOT/public/scripts/install-bootnode.sh" "require_mainnet_genesis_hash" "bootnode mainnet hash preflight"
check_contains "$REPO_ROOT/public/scripts/install-bootnode.sh" "GYDS_GENESIS_HASH" "bootnode hash comes from explicit config"
check_contains "$REPO_ROOT/public/scripts/install-bootnode.sh" "--config=\${CONFIG_FILE}" "bootnode systemd uses its generated config"
check_contains "$REPO_ROOT/public/scripts/install-bootnode.sh" "--genesis-hash=\${GENESIS_HASH}" "bootnode passes the genesis hash"
check_contains "$REPO_ROOT/public/scripts/ensure-api-boot.sh" 'ExecStart=${PM2_BIN} resurrect' "dashboard PM2 process list restores at boot"
check_contains "$REPO_ROOT/public/scripts/ensure-api-boot.sh" "systemctl enable" "dashboard API boot service is enabled"
check_contains "$REPO_ROOT/public/scripts/ensure-api-boot.sh" "systemctl is-active" "dashboard API boot service is verified"
check_contains "$REPO_ROOT/public/scripts/deploy-dashboard.sh" "ensure-api-boot.sh" "dashboard deployment configures API boot startup"
check_contains "$REPO_ROOT/public/scripts/setup-server.sh" "ensure-api-boot.sh" "server setup configures API boot startup"
check_contains "$REPO_ROOT/public/scripts/gyds-update.sh" "pm2_as_app_user" "safe updates control PM2 as the app owner"
check_contains "$REPO_ROOT/public/scripts/gyds-update.sh" "ensure-api-boot.sh" "safe updates repair API boot startup"
check_no_pattern "$REPO_ROOT/public/scripts/deploy-dashboard.sh" "pm2 startup systemd.*tail -1" "unchecked PM2 startup pipeline"
check_no_pattern "$REPO_ROOT/public/scripts/setup-server.sh" "pm2 startup systemd.*tail -1" "unchecked PM2 startup pipeline"
check_contains "$REPO_ROOT/public/scripts/install-litenode.sh" "loginctl enable-linger" "lite-node user service is configured for boot"
check_contains "$REPO_ROOT/public/scripts/install-litenode.sh" "default.target.wants/gyds-litenode.service" "lite-node user unit is enabled for the default target"
check_contains "$REPO_ROOT/public/scripts/install-all-nodes.sh" "loginctl enable-linger" "bulk lite-node install enables boot startup"
check_contains "$REPO_ROOT/public/scripts/uninstall-node.sh" "Type UNINSTALL to continue" "node uninstall requires explicit confirmation"
check_contains "$REPO_ROOT/public/scripts/uninstall-node.sh" "chain data, validator keys, wallets" "node uninstall preserves node data"
check_no_pattern "$REPO_ROOT/public/scripts/uninstall-node.sh" "rm -rf" "recursive node-data deletion"
if output="$(bash "$REPO_ROOT/public/scripts/uninstall-node.sh" --dry-run fullnode rpcnode 2>&1)"; then
  if [[ "$output" == *"gyds-fullnode.service"* && "$output" == *"gyds-rpcnode.service"* && "$output" == *"chain data, wallets, validator keys, configs, and logs are not removed"* ]]; then
    pass "Node uninstaller dry-run lists selected services and preserves data"
  else
    fail "Node uninstaller dry-run did not show the expected safe plan: $output"
  fi
else
  fail "Node uninstaller dry-run failed: $output"
fi
if output="$(CHAIN_ID=198282 GYDS_GENESIS_HASH= GYDS_CONF=/dev/null bash "$REPO_ROOT/public/scripts/install-bootnode.sh" 2>&1)"; then
  fail "Bootnode installer accepted a missing mainnet genesis hash"
elif [[ "$output" == *"verified mainnet genesis hash is required"* ]]; then
  pass "Bootnode installer rejects missing mainnet genesis hash before setup"
else
  fail "Bootnode missing-hash rejection was unclear: $output"
fi
if output="$(CHAIN_ID=198282 GYDS_GENESIS_HASH=0x123 GYDS_CONF=/dev/null bash "$REPO_ROOT/public/scripts/install-bootnode.sh" 2>&1)"; then
  fail "Bootnode installer accepted a malformed mainnet genesis hash"
elif [[ "$output" == *"must be a non-zero 0x-prefixed 32-byte hash"* ]]; then
  pass "Bootnode installer rejects malformed genesis hash before setup"
else
  fail "Bootnode malformed-hash rejection was unclear: $output"
fi
check_contains "$REPO_ROOT/public/scripts/deploy-dashboard.sh" "Non-interactive mode" "non-interactive deploy path"
check_contains "$REPO_ROOT/public/scripts/deploy-dashboard.sh" "ALLOW_EXISTING_DB_MIGRATIONS" "existing DB migration approval"
check_contains "$REPO_ROOT/public/scripts/deploy-dashboard.sh" "Welcome to nginx" "default Nginx page verification"
check_contains "$REPO_ROOT/public/scripts/deploy-dashboard.sh" "/api/auth/captcha/health" "dashboard auth API health check"
check_contains "$REPO_ROOT/public/scripts/deploy-dashboard.sh" "Login/register route verified" "dashboard login route verification"
check_contains "$REPO_ROOT/public/scripts/gyds-watchdog.sh" "/api/auth/captcha" "watchdog checks the API process"
check_contains "$REPO_ROOT/public/scripts/gyds-watchdog.sh" "/api/health/db" "watchdog checks database connectivity"
check_contains "$REPO_ROOT/public/scripts/gyds-watchdog.sh" "RESTART_COOLDOWN_SECONDS" "watchdog prevents restart loops"
check_contains "$REPO_ROOT/public/scripts/gyds-update.sh" "install_watchdog" "git updater installs/refreshes the watchdog"
check_contains "$REPO_ROOT/public/scripts/deploy-dashboard.sh" "gyds-watchdog" "dashboard deploy installs the watchdog"
check_contains "$REPO_ROOT/install.sh" 'run_script "gyds-update.sh"' "menu update uses the account-safe updater"
check_contains "$REPO_ROOT/public/scripts/gyds-update.sh" "check_migration_identity_safety" "database updates guard account identity"
check_contains "$REPO_ROOT/public/scripts/gyds-update.sh" "install_redeploy_compat" "installed redeploy alias uses safe update path"
check_contains "$REPO_ROOT/public/scripts/deploy-dashboard.sh" "account-safe updater" "redeploy command uses the guarded updater"
check_contains "$REPO_ROOT/public/scripts/deploy-dashboard.sh" "check-migration-identity-safety.py" "dashboard setup guards account identity migrations"
check_contains "$REPO_ROOT/public/scripts/redeploy.sh" "check-migration-identity-safety.py" "legacy redeploy checks account identity"
check_contains "$REPO_ROOT/public/scripts/setup-server.sh" "account-safe updater" "server setup installs the safe update command"
check_contains "$REPO_ROOT/server/seed.ts" "ON CONFLICT (username) DO NOTHING" "bootstrap seeding preserves existing credentials"
check_no_pattern "$REPO_ROOT/server/seed.ts" "DO UPDATE SET password_hash" "bootstrap password reset"
check_contains "$REPO_ROOT/server/seed.ts" "getBootstrapPasswordError" "bootstrap account seeding validates credentials"
check_no_pattern "$REPO_ROOT/server/seed.ts" '?? "password"' "predictable bootstrap password fallback"
check_contains "$REPO_ROOT/public/scripts/deploy-dashboard.sh" "read -rsp" "bootstrap password entry is hidden"
check_contains "$REPO_ROOT/public/scripts/deploy-dashboard.sh" "validate_bootstrap_passwords" "installer validates bootstrap passwords before setup"
check_contains "$REPO_ROOT/public/scripts/deploy-dashboard.sh" 'env_file_set "$ENV_FILE" FOUNDER_PASSWORD' "founder bootstrap password is saved to the restricted environment file"
check_contains "$REPO_ROOT/public/scripts/deploy-dashboard.sh" 'chmod 600 "$ENV_FILE"' "application environment file stays restricted"
check_contains "$REPO_ROOT/public/scripts/deploy-dashboard.sh" 'chmod 600 "$APP_DIR/gyds-config.env"' "shared environment file stays restricted"
for migration in "$REPO_ROOT"/migrations/*.sql; do
  if python3 "$REPO_ROOT/public/scripts/check-migration-identity-safety.py" "$migration" >/dev/null 2>&1; then
    pass "Migration preserves usernames and passwords: $(basename "$migration")"
  else
    fail "Migration changes usernames or passwords: $(basename "$migration")"
  fi
done
check_contains "$REPO_ROOT/public/scripts/setup-server.sh" "cron" "fresh server setup installs cron"
check_contains "$REPO_ROOT/server/routes.ts" 'app.get("/api/health/db"' "dedicated database health endpoint"

echo ""
echo -e "${BOLD}[ 7a ] Local node source and mode checks${NC}"
# ═════════════════════════════════════════════════════════════════════════════
for spec in \
  "fullnode|install-fullnode.sh|github.com/gydschain/fullnode" \
  "rpcnode|install-rpcnode.sh|github.com/gydschain/rpcnode" \
  "litenode|install-litenode.sh|github.com/gydschain/litenode" \
  "boostnode|install-boostnode.sh|github.com/gydschain/boostnode" \
  "genesis|install-genesis.sh|github.com/gydschain/genesis" \
  "validatornode|install-validatornode.sh|github.com/gydschain/validatornode"; do
  IFS='|' read -r role installer module <<< "$spec"
  check_contains "$REPO_ROOT/public/scripts/$installer" "node-fixes/$role" "$role installer uses its bundled source"
  check_contains "$REPO_ROOT/node-fixes/$role/go.mod" "$module" "$role local Go module"
done
check_contains "$REPO_ROOT/public/scripts/install-bootnode.sh" "public/blockchain-go" "bootnode installer uses bundled source"
check_contains "$REPO_ROOT/public/scripts/install-rpcnode.sh" "198282)" "RPC installer accepts mainnet chain ID"
check_contains "$REPO_ROOT/public/scripts/install-rpcnode.sh" "198281)" "RPC installer accepts testnet chain ID"
check_contains "$REPO_ROOT/public/scripts/install-rpcnode.sh" "Unrecognized chain ID" "RPC installer rejects unknown chain IDs clearly"
check_contains "$REPO_ROOT/node-fixes/rpcnode/rpc/server.go" 'fmt.Sprintf("0x%x", s.chainID)' "RPC endpoint reports configured chain ID"
check_contains "$REPO_ROOT/node-fixes/rpcnode/rpc/server.go" 'strconv.FormatInt(s.chainID, 10)' "RPC net_version reports configured chain ID"
for installer in install-fullnode.sh install-rpcnode.sh install-boostnode.sh install-validatornode.sh install-genesis.sh install-litenode.sh; do
  check_contains "$REPO_ROOT/public/scripts/$installer" "node_network_resolve_p2p_host" "$installer resolves the advertised P2P host"
done
check_contains "$REPO_ROOT/public/scripts/node-network.sh" 'node_network_allow_p2p_tcp' "shared firewall helper opens P2P TCP"
check_contains "$REPO_ROOT/public/scripts/install-litenode.sh" 'LITE_P2P_PORT=' "lite installer passes its actual P2P setting"
check_contains "$REPO_ROOT/public/scripts/install-all-nodes.sh" 'LITE_RPC_ENDPOINTS=' "multi-node lite install uses an RPC sync source"
check_contains "$REPO_ROOT/node-fixes/litenode/main.go" 'nodep2p.NewListener' "lite node starts its P2P listener"
check_contains "$REPO_ROOT/node-fixes/fullnode/rpc/server.go" 'host = "127.0.0.1"' "fullnode RPC defaults to loopback"
check_contains "$REPO_ROOT/node-fixes/validatornode/rpc/server.go" 'host = "127.0.0.1"' "validator RPC defaults to loopback"
check_contains "$REPO_ROOT/public/scripts/install-rpcnode.sh" 'proxy_pass         http://127.0.0.1:${RPC_PORT};' "RPC node WS proxy uses the shared RPC listener"
check_contains "$REPO_ROOT/public/scripts/install-validatornode.sh" 'proxy_pass         http://127.0.0.1:${RPC_PORT};' "validator WS proxy uses the shared RPC listener"
check_no_pattern "$REPO_ROOT/public/scripts/install-validatornode.sh" 'ufw --force reset' "validator installer preserves existing firewall policy"
check_no_pattern "$REPO_ROOT/public/scripts/install-fullnode.sh" 'ufw --force reset' "fullnode installer preserves existing firewall policy"
check_contains "$REPO_ROOT/public/scripts/install-node.sh" 'install-fullnode.sh' "universal fullnode install uses the shared fullnode installer"
check_contains "$REPO_ROOT/src/components/admin/NodeInstaller.tsx" "raw.githubusercontent.com/hc172808/guardian-chain/main/public/scripts" "admin installer fetches scripts from the project GitHub path"
check_contains "$REPO_ROOT/src/components/admin/NodeInstaller.tsx" "fetch_node_script" "admin installer downloads scripts before running them"
  check_contains "$REPO_ROOT/src/components/admin/NodeInstaller.tsx" 'fetch_node_script node-network.sh' "admin installer fetches the shared network helper"
  check_contains "$REPO_ROOT/src/components/admin/NodeInstaller.tsx" 'fetch_node_script node-source-preflight.sh' "admin installer fetches the shared source preflight helper"
check_contains "$REPO_ROOT/src/components/admin/NodeInstaller.tsx" "GitHub unavailable; using local" "admin installer falls back to local scripts"
check_contains "$REPO_ROOT/src/components/admin/NodeInstaller.tsx" 'bash "$SCRIPT_PATH"' "admin installer runs the downloaded or fallback script"
check_contains "$REPO_ROOT/src/components/admin/NodeInstaller.tsx" "uninstall-node.sh" "admin installer offers node uninstallation"
if grep -Eq 'github\.com/hc172808/(fullnode|genesis|rpcnode|boostnode|litenode|validatornode|bootnode)(\.git)?' \
  "$REPO_ROOT"/public/scripts/install-*.sh; then
  fail "Node installers reference separate remote node repositories"
else
  pass "Node installers do not reference separate remote node repositories"
fi
check_no_pattern "$REPO_ROOT/src/components/admin/NodeInstaller.tsx" "NodeRepoSync" "node repository sync UI"
check_no_pattern "$REPO_ROOT/src/pages/Admin.tsx" "NodeRepoSync" "node repository sync UI"
check_no_pattern "$REPO_ROOT/server/routes.ts" "/api/webhooks/github" "node repository webhook endpoint"
check_no_pattern "$REPO_ROOT/src/pages/Setup.tsx" "GITHUB_WEBHOOK_SECRET" "node repository webhook setup"
check_contains "$REPO_ROOT/shared/schema.ts" 'isPublic: boolean("is_public")' "profile privacy schema column"
check_contains "$REPO_ROOT/server/startup-migrate.ts" "ALTER TABLE profiles ADD COLUMN IF NOT EXISTS is_public" "profile privacy startup migration"
check_contains "$REPO_ROOT/server/routes.ts" 'UPDATE profiles SET is_public=\$1, updated_at=NOW() WHERE user_id=\$2' "profile privacy updates do not require a unique index"
check_contains "$REPO_ROOT/server/routes.ts" "INSERT INTO profiles (user_id, is_public)" "profile privacy creates a missing profile"
check_contains "$REPO_ROOT/public/scripts/install-fullnode-service.sh" "prepare_local_source()" "fullnode installer uses the checked-out source"
check_contains "$REPO_ROOT/public/scripts/install-fullnode-service.sh" "Using local project source" "fullnode installer identifies local source"
check_no_pattern "$REPO_ROOT/public/scripts/install-fullnode-service.sh" "git clone" "remote node repository clone"
check_no_pattern "$REPO_ROOT/public/scripts/install-fullnode-service.sh" "git pull" "remote node repository pull"
check_contains "$REPO_ROOT/public/scripts/install-fullnode-service.sh" "test ./..." "installer tests source before replacing binary"
check_contains "$REPO_ROOT/public/scripts/install-fullnode-service.sh" "SetLoopbackOnly()" "fresh fullnode listeners bind to loopback"
check_contains "$REPO_ROOT/public/scripts/install-fullnode-service.sh" "Existing native service found; its current listener binding will be preserved." "existing service binding is preserved"
check_contains "$REPO_ROOT/public/scripts/install-fullnode-service.sh" "apply_new_service_loopback_hardening" "fresh service loopback hardening"
check_contains "$REPO_ROOT/public/scripts/install-fullnode-service.sh" "other GYDS_RPC_HOST values are not supported" "reject unsafe new-service RPC binds"
check_no_pattern "$REPO_ROOT/public/scripts/install-fullnode-service.sh" "reset --hard" "destructive source reset"
check_no_pattern "$REPO_ROOT/public/scripts/install-fullnode-service.sh" "ufw --force reset" "firewall reset"
if command -v python3 >/dev/null 2>&1; then
  if python3 - "$REPO_ROOT/public/scripts/install-fullnode-service.sh" <<'PY'
import pathlib
import subprocess
import sys
import tempfile

source = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")
offset = 0
count = 0
blocks = []
marker = "<<'PY'\n"
while True:
    heredoc = source.find(marker, offset)
    if heredoc < 0:
        break
    start = heredoc + len(marker)
    end = source.find("\nPY\n", start)
    if end < 0:
        raise SystemExit("unterminated embedded Python heredoc")
    block = source[start:end]
    count += 1
    compile(block, f"fullnode-installer-python-{count}", "exec")
    blocks.append(block)
    offset = end + len("\nPY\n")
if count == 0:
    raise SystemExit("no embedded Python heredocs found")

patcher = next((block for block in blocks if "func runFullNode(" in block), None)
if patcher is None:
    raise SystemExit("loopback build-worktree patcher was not found")
fixture = """package main
func runFullNode(cfg *Config) error {
    rpcSrv.SetNodeMode(cfg.NodeMode)
    return nil
}
func runLiteNode() {}
"""
with tempfile.TemporaryDirectory() as directory:
    main_go = pathlib.Path(directory) / "main.go"
    main_go.write_text(fixture, encoding="utf-8")
    subprocess.run([sys.executable, "-c", patcher, str(main_go)], check=True)
    patched = main_go.read_text(encoding="utf-8")
    loopback = patched.find("rpcSrv.SetLoopbackOnly()")
    node_mode = patched.find("rpcSrv.SetNodeMode(cfg.NodeMode)")
    if loopback < 0 or node_mode < 0 or loopback > node_mode:
        raise SystemExit("loopback patch was not inserted before node-mode setup")
    if patched.count("rpcSrv.SetLoopbackOnly()") != 1:
        raise SystemExit("loopback patch was inserted more than once")
PY
  then
    pass "Embedded Python blocks compile and loopback overlay is scoped correctly"
  else
    fail "Invalid embedded Go download metadata parser"
  fi
else
  warn "Python 3 unavailable; skipping embedded metadata parser syntax check"
fi
check_contains "$REPO_ROOT/public/scripts/install-localnode.sh" 'GYDS_NODE_MODE=${NODE_MODE}' "role-based localnode mode"
check_contains "$REPO_ROOT/public/scripts/install-termux.sh" "GYDS_NODE_MODE=lite" "Termux lite mode"
check_contains "$REPO_ROOT/public/scripts/install-node.sh" 'MODE="lite"' "universal installer lite mode"
check_contains "$SCRIPT_DIR/setup-ubuntu-server.sh" "GYDS_NODE_MODE=lite" "Ubuntu lite wrapper"
check_contains "$REPO_ROOT/public/scripts/install-localnode.sh" "/api/ws" "canonical WebSocket endpoint"
check_contains "$SCRIPT_DIR/setup-ubuntu-server.sh" "/api/ws" "canonical WebSocket endpoint"
check_no_pattern "$REPO_ROOT/public/scripts/install-localnode.sh" "public/blockchain-go" "legacy blockchain-go source"
check_no_pattern "$REPO_ROOT/public/scripts/install-termux.sh" "public/blockchain-go" "legacy blockchain-go source"
check_no_pattern "$SCRIPT_DIR/setup-ubuntu-server.sh" "public/blockchain-go" "legacy blockchain-go source"
if output="$(bash "$REPO_ROOT/public/scripts/install-node.sh" bootnode 2>&1)"; then
  fail "Universal bootnode installer unexpectedly completed without configuration"
elif [[ "$output" == *"verified mainnet genesis hash is required"* ]]; then
  pass "Universal installer dispatches bootnode to its local hash preflight"
else
  fail "Universal bootnode installer did not reach its local preflight: $output"
fi
if output="$(NODE_TYPE=validator bash "$REPO_ROOT/public/scripts/install-localnode.sh" 2>&1)"; then
  fail "Local-network installer accepted validator mode"
elif [[ "$output" == *"remains on the dedicated setup script"* ]]; then
  pass "Local-network installer leaves validator setup on its dedicated path"
else
  fail "Local-network validator rejection was unclear: $output"
fi

echo ""
echo -e "${BOLD}[ 8 ] Security checks${NC}"
# ═════════════════════════════════════════════════════════════════════════════
for s in "${SCRIPTS[@]}"; do
  [[ ! -f "$s" ]] && continue
  # No hardcoded passwords
  check_no_pattern "$s" "password=.*[a-z0-9]" "hardcoded password"
  # No curl | bash patterns
  check_no_pattern "$s" "curl.*|.*bash"        "curl-pipe-bash"
  check_no_pattern "$s" "wget.*|.*bash"        "wget-pipe-bash"
  # set -e should be present
  check_contains   "$s" "set -e"               "error-exit mode"
done

echo ""
echo -e "${BOLD}[ 9 ] Legacy scripts in public/scripts/${NC}"
# ═════════════════════════════════════════════════════════════════════════════
for s in "${LEGACY_SCRIPTS[@]}"; do
  [[ ! -f "$s" ]] && continue
  NAME="$(basename "$s")"
  # Syntax check only for legacy — don't enforce all new standards
  if bash -n "$s" 2>/dev/null; then
    pass "Syntax OK: $NAME"
  else
    fail "Syntax error: $NAME"
  fi
done

echo ""
echo -e "${BOLD}[ 10 ] Chain ID consistency${NC}"
# ═════════════════════════════════════════════════════════════════════════════
info "Checking all scripts reference chain ID 198282 (not other IDs)..."
WRONG_ID=0
for s in "${ALL_SCRIPTS[@]}"; do
  [[ ! -f "$s" ]] && continue
  # Check for wrong chain IDs (1=mainnet, 5=goerli, etc.)
  if grep -qE 'CHAIN_ID[=: ]+[0-9]+' "$s"; then
    IDS="$(grep -oE 'CHAIN_ID[=: ]+[0-9]+' "$s" | grep -oE '[0-9]+' | sort -u)"
    for id in $IDS; do
      if [[ "$id" != "198282" && "$id" != "0" ]]; then
        warn "Unexpected chain ID $id in $(basename "$s")"
        WRONG_ID=1
      fi
    done
  fi
done
[[ "$WRONG_ID" -eq 0 ]] && pass "All chain IDs are 198282"

echo ""
echo -e "${BOLD}[ 11 ] Help flag smoke test${NC}"
# ═════════════════════════════════════════════════════════════════════════════
for s in "${SCRIPTS[@]}"; do
  [[ ! -f "$s" ]] && continue
  # Capture the output before grepping: piping a short-lived script into
  # `grep -q` can trigger SIGPIPE under pipefail and produce flaky failures.
  help_output="$(bash "$s" --help 2>/dev/null || true)"
  if grep -q "Usage\|usage\|--" <<< "$help_output"; then
    pass "--help works: $(basename "$s")"
  else
    warn "--help not implemented or no output: $(basename "$s")"
  fi
done

# ═════════════════════════════════════════════════════════════════════════════
echo ""
echo -e "────────────────────────────────────────"
echo -e "${BOLD}Results:${NC}  ${GREEN}${PASS} passed${NC}  ${RED}${FAIL} failed${NC}  ${YELLOW}${WARN} warnings${NC}"
echo ""

if (( FAIL > 0 )); then
  echo -e "${RED}${BOLD}❌  ${FAIL} test(s) failed. Fix issues above before deploying.${NC}"
  echo ""
  exit 1
elif (( WARN > 0 )); then
  echo -e "${YELLOW}${BOLD}⚠️   All tests passed with ${WARN} warning(s).${NC}"
  echo -e "    Warnings won't block deployment but should be reviewed."
  echo ""
  exit 0
else
  echo -e "${GREEN}${BOLD}✅  All ${PASS} tests passed.${NC}"
  echo ""
  exit 0
fi
