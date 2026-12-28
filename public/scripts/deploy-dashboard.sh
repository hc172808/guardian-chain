#!/usr/bin/env bash
# ╔══════════════════════════════════════════════════════════════════════════╗
# ║  ChainCore Dashboard — Full Deploy Script v4.0.0                       ║
# ║  Supports: main domain, subdomain, Cloudflare Proxy, CF Tunnel         ║
# ║                                                                         ║
# ║  Usage examples:                                                        ║
# ║    Subdomain + Cloudflare Proxy:                                        ║
# ║      SUBDOMAIN=app DOMAIN=netlifegy.com bash deploy-dashboard.sh       ║
# ║                                                                         ║
# ║    Cloudflare Tunnel:                                                   ║
# ║      SUBDOMAIN=app DOMAIN=netlifegy.com \                              ║
# ║      CF_TUNNEL_TOKEN=<token> bash deploy-dashboard.sh                  ║
# ║                                                                         ║
# ║    Root domain + certbot SSL (no Cloudflare):                          ║
# ║      SUBDOMAIN="" DOMAIN=netlifegy.com USE_CERTBOT=1 bash deploy-dashboard.sh ║
# ╚══════════════════════════════════════════════════════════════════════════╝
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/env-file.sh"
# Shared apt repository helpers (repair/disable broken third-party repos such
# as an unreadable PostgreSQL signing key).
if [[ -r "${SCRIPT_DIR}/apt-helpers.sh" ]]; then
  # shellcheck source=/dev/null
  source "${SCRIPT_DIR}/apt-helpers.sh"
fi
if ! declare -F apt_update_safe >/dev/null 2>&1; then
  apt_update_safe() { DEBIAN_FRONTEND=noninteractive apt-get update -qq; }
  apt_key_install() { return 1; }
fi

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; BOLD='\033[1m'; DIM='\033[2m'; NC='\033[0m'
log()    { echo -e "${GREEN}[✓]${NC} $*"; }
warn()   { echo -e "${YELLOW}[!]${NC} $*"; }
err()    { echo -e "${RED}[✗]${NC} $*" >&2; }
info()   { echo -e "${CYAN}[→]${NC} $*"; }
step()   { echo ""; echo -e "${BOLD}${GREEN}━━━ $* ━━━${NC}"; }

gen_hex_secret() {
  local bytes="$1"
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "$bytes" 2>/dev/null && return 0
  fi
  od -An -N "$bytes" -tx1 /dev/urandom | LC_ALL=C tr -d ' \n'
}

# ─── Configuration ────────────────────────────────────────────────────────────
APP_DIR="${APP_DIR:-/var/www/gydschain}"
env_file_load_unset "${APP_DIR}/.env"
# Keep the configured NODE_ENV value for rewriting .env, but do not export it:
# an exported NODE_ENV=production makes npm skip devDependencies (including Vite),
# which breaks the build when redeploying over an existing .env.
export -n NODE_ENV 2>/dev/null || true

SUBDOMAIN="${SUBDOMAIN-app}"                        # defaults to "app"; set empty explicitly to use DOMAIN directly
DOMAIN="${DOMAIN:-netlifegy.com}"
GYDS_RPC_DOMAIN="${GYDS_RPC_DOMAIN:-rpc.${DOMAIN}}"
FQDN="${SUBDOMAIN:+${SUBDOMAIN}.}${DOMAIN}"        # app.netlifegy.com or netlifegy.com
USE_CERTBOT="${USE_CERTBOT:-0}"                     # set to 1 for direct SSL (non-Cloudflare)
SSL_EMAIL="${GYDS_SSL_EMAIL:-${EMAIL:-}}"
CF_TUNNEL_TOKEN="${CF_TUNNEL_TOKEN:-}"
REPO_URL="${REPO_URL:-https://github.com/hc172808/guardian-chain.git}"
BRANCH="${BRANCH:-main}"
REPLACE_APP_CHECKOUT="${REPLACE_APP_CHECKOUT:-0}"
NODE_USER="${SUDO_USER:-ubuntu}"
[[ "$NODE_USER" == "root" ]] && NODE_USER="ubuntu"
PORT_API="${PORT_API:-${PORT:-5001}}"
SESSION_SECRET="${SESSION_SECRET:-$(gen_hex_secret 32)}"
NODE_ENV="${NODE_ENV:-production}"

# ── Optional extras (skippable) ───────────────────────────────────────────────
# For an unattended deployment against a populated database, set
# ALLOW_EXISTING_DB_MIGRATIONS=1 only after reviewing the migration warning and taking a backup.
ADMIN_WALLET="${ADMIN_WALLET:-}"
FOUNDER_WALLET="${FOUNDER_WALLET:-${FOUNDER_WALLET_ADDRESS:-}}"
FOUNDER_WALLET_ADDRESS="${FOUNDER_WALLET_ADDRESS:-${FOUNDER_WALLET:-}}"
REWARD_ADDRESS="${REWARD_ADDRESS:-}"
GYDS_TREASURY_FOUNDER_ADDRESS="${GYDS_TREASURY_FOUNDER_ADDRESS:-}"
GYDS_TREASURY_MINING_POOL_ADDRESS="${GYDS_TREASURY_MINING_POOL_ADDRESS:-}"
GYDS_TREASURY_LIQUIDITY_POOL_ADDRESS="${GYDS_TREASURY_LIQUIDITY_POOL_ADDRESS:-}"
GYDS_TREASURY_STAKING_REWARDS_ADDRESS="${GYDS_TREASURY_STAKING_REWARDS_ADDRESS:-}"
GYDS_TREASURY_DEVELOPMENT_FUND_ADDRESS="${GYDS_TREASURY_DEVELOPMENT_FUND_ADDRESS:-}"
GYDS_TREASURY_TEAM_ADDRESS="${GYDS_TREASURY_TEAM_ADDRESS:-}"
GITHUB_TOKEN="${GITHUB_TOKEN:-}"
HCAPTCHA_SITE_KEY="${HCAPTCHA_SITE_KEY:-}"
HCAPTCHA_SECRET_KEY="${HCAPTCHA_SECRET_KEY:-}"
TELEGRAM_BOT_TOKEN="${TELEGRAM_BOT_TOKEN:-}"
TELEGRAM_CHAT_ID="${TELEGRAM_CHAT_ID:-}"
SMTP_HOST="${SMTP_HOST:-}"
SMTP_PORT="${SMTP_PORT:-587}"
SMTP_USER="${SMTP_USER:-}"
SMTP_PASS="${SMTP_PASS:-}"
SMTP_FROM="${SMTP_FROM:-}"
WA_TOKEN="${WA_TOKEN:-}"
WA_PHONE_ID="${WA_PHONE_ID:-}"
GYDS_BOOTSTRAP_NODES="${GYDS_BOOTSTRAP_NODES:-}"
# Optional custom node scripts source (for example hc172808/gyds-explorer, a
# GitHub repo URL, or a raw scripts base URL). Empty keeps the bundled scripts.
GYDS_NODE_SCRIPTS_URL="${GYDS_NODE_SCRIPTS_URL:-}"
FOUNDER_PASSWORD="${FOUNDER_PASSWORD:-}"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-}"

# Helper: prompt with current value shown; Enter = keep/skip
prompt_opt() {
  local varname="$1" label="$2" sensitivity="${3:-normal}"
  local current; current="${!varname:-}"
  if [[ -n "$current" ]]; then
    if [[ "$sensitivity" == "secret" ]]; then
      read -rsp "  ${label} [configured; Enter to keep]: " _v || true
      echo
    else
      read -rp "  ${label} [${current}]: " _v || true
    fi
    [[ -n "$_v" ]] && printf -v "$varname" '%s' "$_v" || true
  else
    if [[ "$sensitivity" == "secret" ]]; then
      read -rsp "  ${label} (Enter to skip): " _v || true
      echo
    else
      read -rp "  ${label} (Enter to skip): " _v || true
    fi
    [[ -n "$_v" ]] && printf -v "$varname" '%s' "$_v" || true
  fi
}

bootstrap_password_is_valid() {
  local value="${1:-}"
  [[ ${#value} -ge 16 ]] &&
    [[ "$value" != [[:space:]]* ]] &&
    [[ "$value" != *[[:space:]] ]] &&
    [[ "$value" != *$'\n'* ]] &&
    [[ "$value" != *$'\r'* ]]
}

validate_bootstrap_passwords() {
  if ! bootstrap_password_is_valid "$FOUNDER_PASSWORD" ||
     ! bootstrap_password_is_valid "$ADMIN_PASSWORD"; then
    err "Founder and admin bootstrap passwords are required and must each be at least 16 characters, without leading/trailing whitespace or line breaks."
    return 1
  fi
  if [[ "$FOUNDER_PASSWORD" == "$ADMIN_PASSWORD" ]]; then
    err "Founder and admin bootstrap passwords must be different."
    return 1
  fi
}

prompt_bootstrap_password() {
  local varname="$1" label="$2" current candidate="" confirmation=""
  current="${!varname:-}"

  if bootstrap_password_is_valid "$current"; then
    read -rsp "  ${label} [configured; Enter keeps it]: " candidate || return 1
    echo
    [[ -z "$candidate" ]] && return 0
  elif [[ -n "$current" ]]; then
    warn "The configured ${label,,} does not meet the password requirements; enter a replacement."
  fi

  while true; do
    if [[ -z "$candidate" ]]; then
      read -rsp "  ${label} (minimum 16 characters): " candidate || return 1
      echo
    fi
    if ! bootstrap_password_is_valid "$candidate"; then
      err "Use at least 16 characters with no leading/trailing whitespace or line breaks."
      candidate=""
      continue
    fi

    read -rsp "  Confirm ${label}: " confirmation || return 1
    echo
    if [[ "$candidate" != "$confirmation" ]]; then
      err "The entries did not match. Try again."
      candidate=""
      confirmation=""
      continue
    fi

    printf -v "$varname" '%s' "$candidate"
    return 0
  done
}

# Only prompt interactively (skip if NONINTERACTIVE=1 or piped)
if [[ "${NONINTERACTIVE:-0}" != "1" ]] && [[ -t 0 ]]; then
  echo ""
  echo -e "${BOLD}${CYAN}━━━ Optional Configuration ━━━${NC}"

  echo ""
  if bootstrap_password_is_valid "$FOUNDER_PASSWORD" &&
     bootstrap_password_is_valid "$ADMIN_PASSWORD" &&
     [[ "$FOUNDER_PASSWORD" != "$ADMIN_PASSWORD" ]]; then
    info "Using the automatically generated founder/admin bootstrap passwords"
    info "(saved in ${GYDS_CREDENTIALS_FILE:-the installer credentials file})."
  else
    echo -e "${YELLOW}  ▸ Bootstrap account protection (required)${NC}"
    prompt_bootstrap_password FOUNDER_PASSWORD "Founder bootstrap password" || {
      err "Could not read the founder bootstrap password."
      exit 1
    }
    prompt_bootstrap_password ADMIN_PASSWORD "Admin bootstrap password" || {
      err "Could not read the admin bootstrap password."
      exit 1
    }
    if [[ "$FOUNDER_PASSWORD" == "$ADMIN_PASSWORD" ]]; then
      err "Founder and admin bootstrap passwords must be different; enter a new admin password."
      ADMIN_PASSWORD=""
      prompt_bootstrap_password ADMIN_PASSWORD "Admin bootstrap password" || {
        err "Could not read a distinct admin bootstrap password."
        exit 1
      }
    fi
  fi

  echo ""
  echo -e "${YELLOW}  ▸ Wallets${NC}"
  prompt_opt ADMIN_WALLET        "Admin wallet address    (0x...)"
  prompt_opt FOUNDER_WALLET      "Founder wallet address  (0x...)"
  prompt_opt REWARD_ADDRESS      "Mining/reward wallet    (0x...)"
  echo ""
  echo -e "${YELLOW}  ▸ Genesis treasury recipients  (leave all blank to configure later)${NC}"
  prompt_opt GYDS_TREASURY_FOUNDER_ADDRESS        "Genesis founder recipient       (0x...)"
  prompt_opt GYDS_TREASURY_MINING_POOL_ADDRESS    "Mining pool recipient            (0x...)"
  prompt_opt GYDS_TREASURY_LIQUIDITY_POOL_ADDRESS "Liquidity pool recipient         (0x...)"
  prompt_opt GYDS_TREASURY_STAKING_REWARDS_ADDRESS "Staking rewards recipient        (0x...)"
  prompt_opt GYDS_TREASURY_DEVELOPMENT_FUND_ADDRESS "Development fund recipient       (0x...)"
  prompt_opt GYDS_TREASURY_TEAM_ADDRESS           "Team recipient                   (0x...)"

  echo ""
  echo -e "${YELLOW}  ▸ Repository access${NC}"
  prompt_opt GITHUB_TOKEN        "GitHub Personal Access Token" secret

  echo ""
  echo -e "${YELLOW}  ▸ hCaptcha (faucet protection)${NC}"
  prompt_opt HCAPTCHA_SITE_KEY   "hCaptcha site key   (public, sent to browser)"
  prompt_opt HCAPTCHA_SECRET_KEY "hCaptcha secret key (server-side only)" secret

  echo ""
  echo -e "${YELLOW}  ▸ Telegram alerts${NC}"
  prompt_opt TELEGRAM_BOT_TOKEN  "Telegram bot token" secret
  prompt_opt TELEGRAM_CHAT_ID    "Telegram chat ID"

  echo ""
  echo -e "${YELLOW}  ▸ Email / SMTP${NC}"
  prompt_opt SMTP_HOST           "SMTP host  (e.g. smtp.gmail.com)"
  prompt_opt SMTP_PORT           "SMTP port  [587]"
  prompt_opt SMTP_USER           "SMTP username / email"
  prompt_opt SMTP_PASS           "SMTP password" secret
  prompt_opt SMTP_FROM           "From email address"

  echo ""
  echo -e "${YELLOW}  ▸ WhatsApp (Meta Business API)${NC}"
  prompt_opt WA_TOKEN            "WhatsApp API token" secret
  prompt_opt WA_PHONE_ID         "WhatsApp phone number ID"

  echo ""
  echo -e "${YELLOW}  ▸ Network${NC}"
  prompt_opt GYDS_BOOTSTRAP_NODES "Bootstrap node(s) (comma-separated enode://...)"

  echo ""
  echo -e "${YELLOW}  ▸ Node installer (optional)${NC}"
  prompt_opt GYDS_NODE_SCRIPTS_URL "Node scripts repo or URL (e.g. hc172808/gyds-explorer; Enter for bundled scripts)"

  echo ""
fi

if ! validate_bootstrap_passwords; then
  err "Configure distinct FOUNDER_PASSWORD and ADMIN_PASSWORD values through the hidden prompts or a protected non-interactive environment before installing."
  exit 1
fi
if [[ -n "${GYDS_NODE_SCRIPTS_URL:-}" && ! "${GYDS_NODE_SCRIPTS_URL}" =~ ^[A-Za-z0-9._:/@-]{1,300}$ ]]; then
  err "GYDS_NODE_SCRIPTS_URL must be a github owner/repo (e.g. hc172808/gyds-explorer), a repo URL, or a raw scripts URL."
  exit 1
fi
# Do not pass privileged credentials to package installers, build tools, or PM2.
# The application reads them from the mode-600 .env file at startup.
export -n FOUNDER_PASSWORD ADMIN_PASSWORD

echo -e "${BOLD}${CYAN}"
echo "╔══════════════════════════════════════════════════════════════════╗"
echo "║   ChainCore Dashboard Deployment v4.0.0                         ║"
printf "║   Domain: %-52s ║\n" "$FQDN"
printf "║   Dir:    %-52s ║\n" "$APP_DIR"
echo "╚══════════════════════════════════════════════════════════════════╝"
echo -e "${NC}"

# ─── Pre-flight ───────────────────────────────────────────────────────────────
[[ $EUID -eq 0 ]] || { err "Run as root: sudo bash deploy-dashboard.sh"; exit 1; }

if [[ "$USE_CERTBOT" == "1" && -z "$SSL_EMAIL" ]]; then
    warn "USE_CERTBOT=1 requires SSL_EMAIL"
    if [[ "${NONINTERACTIVE:-0}" == "1" || ! -t 0 ]]; then
        err "Set GYDS_SSL_EMAIL (or EMAIL) when using USE_CERTBOT=1 in non-interactive mode."
        exit 1
    fi
    read -rp "Email for SSL cert: " SSL_EMAIL
    [[ -n "$SSL_EMAIL" ]] || { err "Email required for certbot"; exit 1; }
fi

info "Deployment configuration:"
echo "  Domain (FQDN):  $FQDN"
echo "  RPC domain:     $GYDS_RPC_DOMAIN"
echo "  Subdomain:      ${SUBDOMAIN:-<root domain>}"
echo "  App dir:        $APP_DIR"
echo "  Repo:           $REPO_URL"
echo "  Branch:         $BRANCH"
echo "  API port:       $PORT_API"
echo "  CF Tunnel:      ${CF_TUNNEL_TOKEN:+yes}${CF_TUNNEL_TOKEN:-no}"
echo "  Certbot SSL:    ${USE_CERTBOT}"
echo ""
if [[ "${NONINTERACTIVE:-0}" == "1" || ! -t 0 ]]; then
    info "Non-interactive mode — continuing with the supplied configuration and defaults."
else
    read -rp "Continue? (y/N) " -n 1 reply; echo
    [[ "$reply" =~ ^[Yy]$ ]] || exit 0
fi

# ─── Step 1: System packages ──────────────────────────────────────────────────
step "1/8 — System packages"
export DEBIAN_FRONTEND=noninteractive
if ! apt_update_safe; then
    err "apt-get update failed. Review the repository errors above, fix or remove the failing source, then rerun."
    exit 1
fi
PKGS="git curl wget build-essential nginx postgresql postgresql-contrib ufw fail2ban jq cron"
[[ "$USE_CERTBOT" == "1" ]] && PKGS="$PKGS certbot python3-certbot-nginx"
if ! apt-get install -y -qq $PKGS; then
    err "Required system packages could not be installed. Review the apt errors above and rerun."
    exit 1
fi
systemctl enable --now cron 2>/dev/null || systemctl enable cron 2>/dev/null || true

if ! command -v node &>/dev/null || [[ "$(node --version | cut -d. -f1 | tr -d v)" -lt 20 ]]; then
    info "Installing Node.js 22 LTS..."
    if curl -fsSL --retry 2 --connect-timeout 15 --max-time 60 \
        https://deb.nodesource.com/setup_22.x -o /tmp/gyds-nodesource-setup.sh; then
        bash /tmp/gyds-nodesource-setup.sh >/dev/null 2>&1 || warn "NodeSource setup reported issues; continuing with the current apt sources."
        rm -f /tmp/gyds-nodesource-setup.sh
        apt_update_safe || true
        apt-get install -y -qq nodejs || { err "Node.js installation failed. Install Node.js 20+ and rerun."; exit 1; }
    else
        err "Could not download the Node.js setup script. Check internet connectivity and rerun."
        exit 1
    fi
fi
npm install -g pm2 --silent 2>/dev/null || true
log "Node $(node --version) | PM2 $(pm2 --version 2>/dev/null | tail -1)"

# ─── Step 2: PostgreSQL ───────────────────────────────────────────────────────
step "2/8 — PostgreSQL"

# ── Ask whether to use an existing DB or create a new one ────────────────────
echo ""
echo -e "${CYAN}PostgreSQL setup:${NC}"
echo "  [1] Create a new local database (auto-configure)"
echo "  [2] Use an existing database (provide connection details)"
echo ""
if [[ -n "${DATABASE_URL:-}" ]]; then
    echo -e "${YELLOW}DATABASE_URL is already set in environment — using it.${NC}"
    if [[ "${NONINTERACTIVE:-0}" == "1" || ! -t 0 ]]; then
        PG_MODE="existing_url"
    else
        read -rp "  Use this existing value? (Y/n) " -n 1 _use_existing; echo
        if [[ ! "$_use_existing" =~ ^[Nn]$ ]]; then
            PG_MODE="existing_url"
        else
            unset DATABASE_URL
            PG_MODE=""
        fi
    fi
fi

if [[ -z "${PG_MODE:-}" ]]; then
    if [[ "${NONINTERACTIVE:-0}" == "1" || ! -t 0 ]]; then
        PG_CHOICE="1"
        info "Non-interactive mode — creating a new local database with generated credentials."
    else
        read -rp "Choice [1/2]: " -n 1 PG_CHOICE; echo
    fi
    if [[ "$PG_CHOICE" == "2" ]]; then
        PG_MODE="existing"
        echo ""
        echo -e "${CYAN}Enter your PostgreSQL connection details:${NC}"
        read -rp "  Host         [localhost]: " PG_HOST;   PG_HOST="${PG_HOST:-localhost}"
        read -rp "  Port         [5432]:      " PG_PORT;   PG_PORT="${PG_PORT:-5432}"
        read -rp "  Database name:            " PG_DBNAME
        read -rp "  Username:                 " PG_USER
        read -rsp "  Password:                 " PG_PASS; echo
        [[ -z "$PG_DBNAME" || -z "$PG_USER" ]] && { err "Database name and username are required."; exit 1; }
        DATABASE_URL="postgresql://${PG_USER}:${PG_PASS}@${PG_HOST}:${PG_PORT}/${PG_DBNAME}"
        echo ""
        info "Testing connection..."
        if ! psql "$DATABASE_URL" -c "SELECT 1;" &>/dev/null; then
            err "Cannot connect to PostgreSQL with those credentials. Check host/port/user/password and try again."
            exit 1
        fi
        log "Connection OK → ${PG_HOST}:${PG_PORT}/${PG_DBNAME}"
    else
        PG_MODE="new"
        systemctl enable postgresql --now 2>/dev/null || true
        sleep 2
        PG_DBNAME="${PG_DBNAME:-gydschain}"
        PG_USER="${PG_USER:-gydschain}"
        PG_PASS="${PG_PASS:-$(gen_hex_secret 16)}"
        echo ""
        echo -e "${CYAN}New local database will be created with these settings:${NC}"
        echo "  Database: $PG_DBNAME"
        echo "  User:     $PG_USER"
        echo "  Password: generated and saved in the app's .env file"
        echo ""
        _custom="n"
        if [[ "${NONINTERACTIVE:-0}" != "1" && -t 0 ]]; then
            read -rp "  Customise these values? (y/N) " -n 1 _custom; echo
        fi
        if [[ "$_custom" =~ ^[Yy]$ ]]; then
            read -rp "  Database name [$PG_DBNAME]: " _in; [[ -n "$_in" ]] && PG_DBNAME="$_in"
            read -rp "  Username      [$PG_USER]:   " _in; [[ -n "$_in" ]] && PG_USER="$_in"
            read -rsp "  Password (leave blank to keep generated): " _in; echo
            [[ -n "$_in" ]] && PG_PASS="$_in"
        fi
        su - postgres -c "psql -qc \"SELECT 1 FROM pg_roles WHERE rolname='${PG_USER}'\" | grep -q 1 || psql -qc \"CREATE USER ${PG_USER} WITH PASSWORD '${PG_PASS}';\"" 2>/dev/null || true
        su - postgres -c "psql -qc \"SELECT 1 FROM pg_database WHERE datname='${PG_DBNAME}'\" | grep -q 1 || psql -qc \"CREATE DATABASE ${PG_DBNAME} OWNER ${PG_USER};\"" 2>/dev/null || true
        DATABASE_URL="postgresql://${PG_USER}:${PG_PASS}@localhost/${PG_DBNAME}"
    fi
fi

# ── Check for existing data — warn before any migration runs ─────────────────
_EXISTING_TABLES=$(psql "$DATABASE_URL" -t -c "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE';" 2>/dev/null | tr -d ' ' || echo "0")
if [[ "$_EXISTING_TABLES" -gt 0 ]]; then
    echo ""
    echo -e "${YELLOW}┌─────────────────────────────────────────────────────────────────┐${NC}"
    echo -e "${YELLOW}│  ⚠  EXISTING DATABASE DETECTED                                   │${NC}"
    echo -e "${YELLOW}│                                                                   │${NC}"
    printf  "${YELLOW}│  Found ${BOLD}%-2s table(s)${NC}${YELLOW} in database '%-30s' │${NC}\n" "$_EXISTING_TABLES" "${PG_DBNAME:-$DATABASE_URL}"
    echo -e "${YELLOW}│                                                                   │${NC}"
    echo -e "${YELLOW}│  The migration step will run IF NOT EXISTS / ON CONFLICT DO      │${NC}"
    echo -e "${YELLOW}│  NOTHING statements — it will NOT drop or overwrite existing      │${NC}"
    echo -e "${YELLOW}│  rows. However, schema changes (ALTER TABLE / new columns) will  │${NC}"
    echo -e "${YELLOW}│  be applied.                                                      │${NC}"
    echo -e "${YELLOW}│                                                                   │${NC}"
    echo -e "${YELLOW}│  Your existing data is safe UNLESS you chose to wipe the DB.     │${NC}"
    echo -e "${YELLOW}└─────────────────────────────────────────────────────────────────┘${NC}"
    if [[ "${NONINTERACTIVE:-0}" == "1" || ! -t 0 ]]; then
        if [[ "${ALLOW_EXISTING_DB_MIGRATIONS:-0}" != "1" ]]; then
            err "Refusing to migrate an existing database in non-interactive mode."
            err "Back up the database, then rerun with ALLOW_EXISTING_DB_MIGRATIONS=1 to approve additive migrations."
            exit 1
        fi
        warn "ALLOW_EXISTING_DB_MIGRATIONS=1 — applying the documented additive migrations."
    else
        echo ""
        read -rp "Continue and apply migrations to the existing database? (y/N) " -n 1 _mig_ok; echo
        [[ "$_mig_ok" =~ ^[Yy]$ ]] || { warn "Aborted — no changes made to the database."; exit 0; }
    fi
fi

log "Database ready: ${PG_DBNAME:-${DATABASE_URL%%@*}@...} (${_EXISTING_TABLES} existing tables)"

# ─── Step 3: Clone / pull repo ────────────────────────────────────────────────
step "3/8 — Repository"
mkdir -p "$(dirname "$APP_DIR")"
REPO_AUTH="${REPO_URL}"
[[ -n "${GITHUB_TOKEN:-}" ]] && REPO_AUTH="${REPO_URL/https:\/\//https:\/\/${GITHUB_TOKEN}@}"

normalize_repo_url() {
    local value="${1%/}"
    case "$value" in
        https://*) value="${value#https://}"; value="${value#*@}" ;;
        http://*)  value="${value#http://}"; value="${value#*@}" ;;
        git@*)     value="${value#git@}"; value="${value/:/\/}" ;;
        ssh://*)   value="${value#ssh://}"; value="${value#*@}" ;;
    esac
    value="${value%.git}"
    printf '%s' "${value,,}"
}

PRESERVED_ENV_FILE=""
backup_existing_app_dir() {
    local backup
    backup="${APP_DIR}.backup-$(date +%Y%m%d-%H%M%S)"
    while [[ -e "$backup" ]]; do backup="${backup}-$(printf '%04d' "$RANDOM")"; done
  [[ -f "$APP_DIR/.env" ]] && PRESERVED_ENV_FILE="${backup}/.env"
    mv "$APP_DIR" "$backup"
    warn "Preserved the previous directory at $backup"
}

if [[ -d "$APP_DIR/.git" ]]; then
    CURRENT_REPO="$(git -C "$APP_DIR" remote get-url origin 2>/dev/null || true)"
    if [[ -z "$CURRENT_REPO" ]] || [[ "$(normalize_repo_url "$CURRENT_REPO")" != "$(normalize_repo_url "$REPO_URL")" ]]; then
        if [[ "$REPLACE_APP_CHECKOUT" != "1" ]]; then
            err "APP_DIR contains a different repository, so no files were changed."
            err "Expected dashboard repo: $REPO_URL"
            err "Set REPLACE_APP_CHECKOUT=1 to preserve the old directory under APP_DIR.backup-TIMESTAMP and install the dashboard."
            exit 1
        fi
        backup_existing_app_dir
        info "Cloning dashboard repo $REPO_URL..."
        git clone --branch "$BRANCH" "$REPO_AUTH" "$APP_DIR"
        [[ -n "${GITHUB_TOKEN:-}" ]] && git -C "$APP_DIR" remote set-url origin "$REPO_AUTH"
        log "Cloned to $APP_DIR"
    else
        info "Updating dashboard from $BRANCH..."
        git -C "$APP_DIR" config pull.rebase false
        git -C "$APP_DIR" fetch origin
        git -C "$APP_DIR" checkout "$BRANCH" 2>/dev/null || true
        git -C "$APP_DIR" pull --ff-only origin "$BRANCH"
        log "Updated: $(git -C "$APP_DIR" log -1 --format='%h %s')"
    fi
elif [[ -e "$APP_DIR" ]]; then
    if [[ "$REPLACE_APP_CHECKOUT" != "1" ]]; then
        err "APP_DIR exists but is not a Git checkout; refusing to clone over it."
        err "Set REPLACE_APP_CHECKOUT=1 to preserve it under APP_DIR.backup-TIMESTAMP and install the dashboard."
        exit 1
    fi
    backup_existing_app_dir
    info "Cloning dashboard repo $REPO_URL..."
    git clone --branch "$BRANCH" "$REPO_AUTH" "$APP_DIR"
    [[ -n "${GITHUB_TOKEN:-}" ]] && git -C "$APP_DIR" remote set-url origin "$REPO_AUTH"
    log "Cloned to $APP_DIR"
else
    info "Cloning repository..."
    git clone --branch "$BRANCH" "$REPO_AUTH" "$APP_DIR"
    [[ -n "${GITHUB_TOKEN:-}" ]] && git -C "$APP_DIR" remote set-url origin "$REPO_AUTH"
    log "Cloned to $APP_DIR"
fi
if [[ ! -f "$APP_DIR/package.json" || ! -f "$APP_DIR/server/index.ts" || ! -d "$APP_DIR/src" ]]; then
    err "The selected repository is not the ChainCore dashboard root (expected package.json, server/index.ts, and src/)."
    err "Set REPO_URL to the dashboard repository before running setup; npm install was not started."
    exit 1
fi
id -u "$NODE_USER" &>/dev/null && chown -R "$NODE_USER:$NODE_USER" "$APP_DIR" || true

# Optional auto-pull cron (every 5 min if GITHUB_TOKEN set)
if [[ -n "${GITHUB_TOKEN:-}" ]]; then
    echo "*/5 * * * * root cd ${APP_DIR} && git pull --ff-only origin \$(git branch --show-current) >> /var/log/gydschain/git-pull.log 2>&1" > /etc/cron.d/gydschain-git-pull
    chmod 644 /etc/cron.d/gydschain-git-pull
    log "Auto-pull cron: every 5 minutes"
fi

# ─── Step 4: Install + build ──────────────────────────────────────────────────
step "4/8 — Install & build"
mkdir -p /var/log/gydschain
id -u "$NODE_USER" &>/dev/null && chown "$NODE_USER:$NODE_USER" /var/log/gydschain || true
# API logs must be writable by the PM2 user even if an earlier run or a node
# installer created them under a different account.
if id -u "$NODE_USER" &>/dev/null; then
    for _api_log in /var/log/gydschain/api-out.log /var/log/gydschain/api-error.log; do
        [[ -e "$_api_log" ]] && chown "$NODE_USER:$NODE_USER" "$_api_log" 2>/dev/null || true
    done
fi

APP_URL="${APP_URL:-https://${FQDN}}"

# ── Create/merge .env from the tracked example without losing server settings ──
ENV_FILE="${APP_DIR}/.env"
ENV_EXAMPLE="${APP_DIR}/.env.example"
if [[ ! -f "$ENV_FILE" && -n "$PRESERVED_ENV_FILE" && -f "$PRESERVED_ENV_FILE" ]]; then
  cp -p "$PRESERVED_ENV_FILE" "$ENV_FILE"
fi
if ! env_file_initialize "$ENV_FILE" "$ENV_EXAMPLE"; then
  err "Could not create ${ENV_FILE}; the tracked .env.example is missing."
  exit 1
fi
env_file_merge_missing "$ENV_FILE" "$ENV_EXAMPLE"

# These values come from the installer/database setup. Existing secrets and
# optional settings were loaded first and are preserved unless explicitly changed.
env_file_set "$ENV_FILE" NODE_ENV "$NODE_ENV"
env_file_set "$ENV_FILE" PORT "$PORT_API"
env_file_set "$ENV_FILE" DATABASE_URL "$DATABASE_URL"
env_file_set "$ENV_FILE" SESSION_SECRET "$SESSION_SECRET"
env_file_set "$ENV_FILE" APP_URL "$APP_URL"
env_file_set "$ENV_FILE" DOMAIN "$DOMAIN"
env_file_set "$ENV_FILE" SUBDOMAIN "$SUBDOMAIN"
env_file_set "$ENV_FILE" REPLIT_DOMAINS "${FQDN},${DOMAIN}"
env_file_set "$ENV_FILE" GYDS_NETWORK "${GYDS_NETWORK:-mainnet}"
env_file_set "$ENV_FILE" GYDS_CHAIN_ID "${GYDS_CHAIN_ID:-198282}"
env_file_set "$ENV_FILE" GYDS_RPC_URL "${GYDS_RPC_URL:-http://127.0.0.1:8545}"
env_file_set "$ENV_FILE" GYDS_LOCAL_RPC_URL "${GYDS_LOCAL_RPC_URL:-http://127.0.0.1:8545}"
env_file_set "$ENV_FILE" GYDS_TESTNET_RPC_URL "${GYDS_TESTNET_RPC_URL:-http://127.0.0.1:8600}"
env_file_set "$ENV_FILE" GYDS_TESTNET_LOCAL_RPC_URL "${GYDS_TESTNET_LOCAL_RPC_URL:-http://127.0.0.1:8600}"

[[ -n "$ADMIN_WALLET" ]] && env_file_set "$ENV_FILE" ADMIN_WALLET "$ADMIN_WALLET"
env_file_set "$ENV_FILE" FOUNDER_PASSWORD "$FOUNDER_PASSWORD"
env_file_set "$ENV_FILE" ADMIN_PASSWORD "$ADMIN_PASSWORD"
[[ -n "${WALLET_ENCRYPTION_KEY:-}" ]] && env_file_set "$ENV_FILE" WALLET_ENCRYPTION_KEY "$WALLET_ENCRYPTION_KEY"
if [[ -n "$FOUNDER_WALLET" ]]; then
  FOUNDER_WALLET_ADDRESS="$FOUNDER_WALLET"
  env_file_set "$ENV_FILE" FOUNDER_WALLET "$FOUNDER_WALLET"
  env_file_set "$ENV_FILE" FOUNDER_WALLET_ADDRESS "$FOUNDER_WALLET_ADDRESS"
fi
[[ -n "$REWARD_ADDRESS" ]] && env_file_set "$ENV_FILE" REWARD_ADDRESS "$REWARD_ADDRESS"
[[ -n "$GYDS_TREASURY_FOUNDER_ADDRESS" ]] && env_file_set "$ENV_FILE" GYDS_TREASURY_FOUNDER_ADDRESS "$GYDS_TREASURY_FOUNDER_ADDRESS"
[[ -n "$GYDS_TREASURY_MINING_POOL_ADDRESS" ]] && env_file_set "$ENV_FILE" GYDS_TREASURY_MINING_POOL_ADDRESS "$GYDS_TREASURY_MINING_POOL_ADDRESS"
[[ -n "$GYDS_TREASURY_LIQUIDITY_POOL_ADDRESS" ]] && env_file_set "$ENV_FILE" GYDS_TREASURY_LIQUIDITY_POOL_ADDRESS "$GYDS_TREASURY_LIQUIDITY_POOL_ADDRESS"
[[ -n "$GYDS_TREASURY_STAKING_REWARDS_ADDRESS" ]] && env_file_set "$ENV_FILE" GYDS_TREASURY_STAKING_REWARDS_ADDRESS "$GYDS_TREASURY_STAKING_REWARDS_ADDRESS"
[[ -n "$GYDS_TREASURY_DEVELOPMENT_FUND_ADDRESS" ]] && env_file_set "$ENV_FILE" GYDS_TREASURY_DEVELOPMENT_FUND_ADDRESS "$GYDS_TREASURY_DEVELOPMENT_FUND_ADDRESS"
[[ -n "$GYDS_TREASURY_TEAM_ADDRESS" ]] && env_file_set "$ENV_FILE" GYDS_TREASURY_TEAM_ADDRESS "$GYDS_TREASURY_TEAM_ADDRESS"
[[ -n "$GITHUB_TOKEN" ]] && env_file_set "$ENV_FILE" GITHUB_TOKEN "$GITHUB_TOKEN"
[[ -n "$HCAPTCHA_SITE_KEY" ]] && env_file_set "$ENV_FILE" VITE_HCAPTCHA_SITE_KEY "$HCAPTCHA_SITE_KEY"
[[ -n "$HCAPTCHA_SECRET_KEY" ]] && env_file_set "$ENV_FILE" HCAPTCHA_SECRET_KEY "$HCAPTCHA_SECRET_KEY"
[[ -n "$TELEGRAM_BOT_TOKEN" ]] && env_file_set "$ENV_FILE" TELEGRAM_BOT_TOKEN "$TELEGRAM_BOT_TOKEN"
[[ -n "$TELEGRAM_CHAT_ID" ]] && env_file_set "$ENV_FILE" TELEGRAM_CHAT_ID "$TELEGRAM_CHAT_ID"
[[ -n "$SMTP_HOST" ]] && env_file_set "$ENV_FILE" SMTP_HOST "$SMTP_HOST"
[[ -n "$SMTP_PORT" ]] && env_file_set "$ENV_FILE" SMTP_PORT "$SMTP_PORT"
[[ -n "$SMTP_USER" ]] && env_file_set "$ENV_FILE" SMTP_USER "$SMTP_USER"
[[ -n "$SMTP_PASS" ]] && env_file_set "$ENV_FILE" SMTP_PASS "$SMTP_PASS"
[[ -n "$SMTP_FROM" ]] && env_file_set "$ENV_FILE" SMTP_FROM "$SMTP_FROM"
[[ -n "$WA_TOKEN" ]] && env_file_set "$ENV_FILE" WHATSAPP_TOKEN "$WA_TOKEN"
[[ -n "$WA_PHONE_ID" ]] && env_file_set "$ENV_FILE" WHATSAPP_PHONE_ID "$WA_PHONE_ID"
[[ -n "$GYDS_BOOTSTRAP_NODES" ]] && env_file_set "$ENV_FILE" GYDS_BOOTSTRAP_NODES "$GYDS_BOOTSTRAP_NODES"
[[ -n "$GYDS_NODE_SCRIPTS_URL" ]] && env_file_set "$ENV_FILE" GYDS_NODE_SCRIPTS_URL "$GYDS_NODE_SCRIPTS_URL"

# Server-side GitHub updater settings (Admin → GitHub Sync → Pull, rebuild & restart).
UPDATE_STATE_DIR="${DASHBOARD_UPDATE_STATE_DIR:-/var/lib/gydschain-updates}"
if [[ "$UPDATE_STATE_DIR" != /* ]]; then
    UPDATE_STATE_DIR="/var/lib/gydschain-updates"
fi
case "${UPDATE_STATE_DIR}/" in
    "${APP_DIR}/"*) UPDATE_STATE_DIR="/var/lib/gydschain-updates" ;;
esac
env_file_set "$ENV_FILE" ENABLE_SERVER_UPDATES "true"
env_file_set "$ENV_FILE" DASHBOARD_APP_DIR "$APP_DIR"
env_file_set "$ENV_FILE" DASHBOARD_UPDATE_STATE_DIR "$UPDATE_STATE_DIR"
env_file_set "$ENV_FILE" PM2_APP "gydschain-api"
env_file_set "$ENV_FILE" UPDATE_HEALTH_URL "http://127.0.0.1:${PORT_API}/api/deployment-health"

chmod 600 "$ENV_FILE"
id -u "$NODE_USER" &>/dev/null && chown "$NODE_USER:$NODE_USER" "$ENV_FILE" || true
unset FOUNDER_PASSWORD ADMIN_PASSWORD
# Keep the remaining secrets out of npm/build/PM2 child environments; the app
# reads them from the mode-600 .env file at startup.
export -n SESSION_SECRET PG_PASS WALLET_ENCRYPTION_KEY PGADMIN_PASSWORD 2>/dev/null || true

# ── Write shared gyds-config.env (sourced by node/install scripts) ────────────
# This file is safe to source from any sibling deploy script.
# Only non-empty values are written, so sourcing it never clears a variable
# that was already set in the environment.
{
  echo "# GYDSchain shared configuration — auto-generated by deploy-dashboard.sh"
  echo "# Source this file at the top of any install/deploy script:"
  echo "#   GYDS_CONF=\"\${GYDS_CONF:-/var/www/gydschain/gyds-config.env}\""
  echo "#   [[ -f \"\$GYDS_CONF\" ]] && source \"\$GYDS_CONF\""
  echo ""
  echo "GYDS_CHAIN_ID=198282"
  echo "DOMAIN=${DOMAIN}"
  echo "FQDN=${FQDN}"
  echo "GYDS_RPC_DOMAIN=${GYDS_RPC_DOMAIN}"
  [[ -n "$ADMIN_WALLET"         ]] && echo "GYDS_ADMIN_WALLET=${ADMIN_WALLET}"
  [[ -n "$FOUNDER_WALLET"       ]] && echo "GYDS_FOUNDER_WALLET=${FOUNDER_WALLET}"
  [[ -n "$REWARD_ADDRESS"       ]] && echo "GYDS_REWARD_ADDRESS=${REWARD_ADDRESS}"
  [[ -n "$REWARD_ADDRESS"       ]] && echo "GYDS_MINING_WALLET=${REWARD_ADDRESS}"
  [[ -n "$GITHUB_TOKEN"         ]] && echo "GITHUB_TOKEN=${GITHUB_TOKEN}"
  [[ -n "$TELEGRAM_BOT_TOKEN"   ]] && echo "TELEGRAM_BOT_TOKEN=${TELEGRAM_BOT_TOKEN}"
  [[ -n "$TELEGRAM_CHAT_ID"     ]] && echo "TELEGRAM_CHAT_ID=${TELEGRAM_CHAT_ID}"
  [[ -n "$SMTP_HOST"            ]] && echo "SMTP_HOST=${SMTP_HOST}"
  [[ -n "$SMTP_PORT"            ]] && echo "SMTP_PORT=${SMTP_PORT}"
  [[ -n "$SMTP_USER"            ]] && echo "SMTP_USER=${SMTP_USER}"
  [[ -n "$SMTP_PASS"            ]] && echo "SMTP_PASS=${SMTP_PASS}"
  [[ -n "$SMTP_FROM"            ]] && echo "SMTP_FROM=${SMTP_FROM}"
  [[ -n "$WA_TOKEN"             ]] && echo "WHATSAPP_TOKEN=${WA_TOKEN}"
  [[ -n "$WA_PHONE_ID"          ]] && echo "WHATSAPP_PHONE_ID=${WA_PHONE_ID}"
  [[ -n "$GYDS_BOOTSTRAP_NODES" ]] && echo "GYDS_BOOTSTRAP_NODES=${GYDS_BOOTSTRAP_NODES}"
  [[ -n "$GYDS_NODE_SCRIPTS_URL" ]] && echo "GYDS_NODE_SCRIPTS_URL=${GYDS_NODE_SCRIPTS_URL}"
} > "$APP_DIR/gyds-config.env"
chmod 600 "$APP_DIR/gyds-config.env"
id -u "$NODE_USER" &>/dev/null && chown "$NODE_USER:$NODE_USER" "$APP_DIR/gyds-config.env" || true
log "Shared config written → $APP_DIR/gyds-config.env"

# Private state directory for the admin updater (outside the repository).
if install -d -m 700 "$UPDATE_STATE_DIR" 2>/dev/null; then
    if id -u "$NODE_USER" &>/dev/null; then
        chown -R "$NODE_USER:$NODE_USER" "$UPDATE_STATE_DIR" || true
    fi
    chmod 700 "$UPDATE_STATE_DIR"
    log "Server update state directory ready → $UPDATE_STATE_DIR"
else
    warn "Could not create update state directory $UPDATE_STATE_DIR; admin updates will fall back to the app user's home."
fi
chmod 755 "$APP_DIR/public/scripts/dashboard-update.sh" 2>/dev/null || true
id -u "$NODE_USER" &>/dev/null && chown "$NODE_USER:$NODE_USER" "$APP_DIR/public/scripts/dashboard-update.sh" 2>/dev/null || true

cd "$APP_DIR"

# ── Reset npm to public registry ──────────────────────────────────────────────
# package-lock.json generated inside Replit has all resolved URLs pointing to
# package-firewall.replit.local (Replit's internal mirror), which is unreachable
# on any external server.  Three-step purge:
#   1. Force user-level registry to npmjs.org
#   2. Delete the lock file so npm regenerates it cleanly
#   3. Purge the npm cache so no stale .tgz files from the Replit mirror survive
# ── Force public npm registry everywhere ─────────────────────────────────
# Replit builds with an internal mirror (package-firewall.replit.local)
# that is unreachable from external servers.  Clear every level:
#   • global npmrc   → overrides anything set by npm config
#   • user npmrc     → ~/.npmrc can pin Replit's registry
#   • project .npmrc → may have been committed from Replit workspace
#   • lock file      → contains resolved Replit-mirror URLs; regenerate it
#   • cache          → stale .tgz files pointing to the internal mirror
npm config set registry https://registry.npmjs.org/ --global
npm config set registry https://registry.npmjs.org/
echo "registry=https://registry.npmjs.org/" > /root/.npmrc
echo "registry=https://registry.npmjs.org/" > /etc/npmrc 2>/dev/null || true
rm -f .npmrc
# Repair Replit mirror URLs if an older branch still contains them instead of
# deleting the tracked lockfile; the admin updater requires a clean git tree.
if [[ -f package-lock.json ]] && grep -q 'package-firewall\.replit\.' package-lock.json; then
    sed -i 's#http://package-firewall\.replit\.local/npm/#https://registry.npmjs.org/#g; s#http://package-firewall\.replit\.internal/npm/#https://registry.npmjs.org/#g' package-lock.json
fi
npm cache clean --force 2>/dev/null || true
log "npm registry → registry.npmjs.org (all levels, cache cleared)"

# Verify registry is reachable before spending time on install
info "Checking registry connectivity..."
if ! curl -sf --max-time 10 https://registry.npmjs.org/ > /dev/null 2>&1; then
    warn "registry.npmjs.org unreachable — trying mirror..."
    npm config set registry https://registry.npmmirror.com/ --global
    npm config set registry https://registry.npmmirror.com/
    echo "registry=https://registry.npmmirror.com/" > /root/.npmrc
fi

# ── Install dependencies ──────────────────────────────────────────────────
info "Running npm install — this downloads ~300 packages; 3-10 min on first run."
info "You will see each package name scroll by (no spinner). Do NOT interrupt."
NODE_ENV=development npm install \
    --include=dev \
    --legacy-peer-deps \
    --no-audit \
    --no-fund \
    --progress=false \
    --loglevel=warn \
    2>&1 | tee /tmp/gyds-npm-install.log || {
        err "npm install failed — last 40 lines:"
        tail -40 /tmp/gyds-npm-install.log >&2
        exit 1
    }
log "Dependencies installed ($(ls node_modules | wc -l) packages)"

# Keep the tracked dependency files clean so the admin updater's git checks
# succeed even if npm rewrote metadata during install.
if git -C "$APP_DIR" show HEAD:package-lock.json 2>/dev/null | grep -q 'package-firewall\.replit\.'; then
    log "Lockfile in this branch still references the Replit mirror; keeping the repaired working copy."
else
    git -C "$APP_DIR" checkout -- package-lock.json 2>/dev/null || true
fi

# ── Build frontend ────────────────────────────────────────────────────────
# Large React apps routinely exceed Node's default 512 MB heap during Vite
# bundling. Give the build process 2 GB; fall back to 3 GB if that fails.
info "Building frontend — this takes 2-5 min, watch for progress below..."
if ! NODE_OPTIONS="--max-old-space-size=2048" npm run build 2>&1 | tee /tmp/gyds-build.log; then
    warn "Build failed with 2 GB heap — retrying with 3 GB..."
    if ! NODE_OPTIONS="--max-old-space-size=3072" npm run build 2>&1 | tee /tmp/gyds-build.log; then
        err "Build failed. Full output:"
        cat /tmp/gyds-build.log >&2
        exit 1
    fi
fi
log "Build complete → $APP_DIR/dist"

step "4b/8 — DB schema migrations"
# drizzle-kit push requires an interactive TTY and will fail non-interactively.
# Instead, we apply each numbered migration file directly via psql.
# ON_ERROR_STOP=0 means a "relation already exists" error on an existing DB won't
# abort the run — every statement is attempted, so additive changes always apply.
info "Applying DB migrations via psql (non-interactive, idempotent)..."
cd "$APP_DIR"
export DATABASE_URL
MIGRATION_SAFETY_CHECKER="$APP_DIR/public/scripts/check-migration-identity-safety.py"
if [[ ! -f "$MIGRATION_SAFETY_CHECKER" ]]; then
    err "Account-safety migration checker is missing; refusing to run database migrations."
    exit 1
fi
migration_ok=0
migration_fail=0
for f in $(ls "$APP_DIR"/migrations/*.sql 2>/dev/null | sort); do
    if ! python3 "$MIGRATION_SAFETY_CHECKER" "$f"; then
        err "Migration $(basename "$f") is unsafe or could not be checked; refusing to continue."
        exit 1
    fi
    if psql "$DATABASE_URL" -v ON_ERROR_STOP=0 -f "$f" > /tmp/mig-last.log 2>&1; then
        log "  ✓  $(basename "$f")"
        (( migration_ok++ )) || true
    else
        warn "  ⚠  $(basename "$f") — see /tmp/mig-last.log"
        (( migration_fail++ )) || true
    fi
done
log "Migrations done: ${migration_ok} OK, ${migration_fail} with warnings"
# NOTE: the server's startup-migrate.ts creates all remaining tables idempotently
# at boot time, so any tables missed by the migration files are still created.
cd "$APP_DIR"

# Hand the checkout, dependencies and build output back to the PM2 user so the
# admin updater can run git/npm/build as that same account.
if id -u "$NODE_USER" &>/dev/null; then
    chown -R "$NODE_USER:$NODE_USER" "$APP_DIR" || true
fi

# ─── Step 5: PM2 ──────────────────────────────────────────────────────────────
step "5/8 — PM2 service"
cat > "$APP_DIR/ecosystem.config.cjs" <<PM2CFG
module.exports = {
  apps: [{
    name: 'gydschain-api',
    script: 'server/index.ts',
    interpreter: 'node',
    interpreter_args: '--import tsx/esm',
    cwd: '${APP_DIR}',
    env: {
      NODE_ENV: 'production',
      PORT: '${PORT_API}',
      DATABASE_URL: '${DATABASE_URL}',
      SESSION_SECRET: '${SESSION_SECRET}',
      APP_URL: '${APP_URL}',
      REPLIT_DOMAINS: '${FQDN},${DOMAIN}',
$(
  [[ -n "$ADMIN_WALLET"         ]] && echo "      ADMIN_WALLET: '${ADMIN_WALLET}',"
  [[ -n "$FOUNDER_WALLET"       ]] && echo "      FOUNDER_WALLET: '${FOUNDER_WALLET}',"
  [[ -n "$REWARD_ADDRESS"       ]] && echo "      REWARD_ADDRESS: '${REWARD_ADDRESS}',"
  [[ -n "$TELEGRAM_BOT_TOKEN"   ]] && echo "      TELEGRAM_BOT_TOKEN: '${TELEGRAM_BOT_TOKEN}',"
  [[ -n "$TELEGRAM_CHAT_ID"     ]] && echo "      TELEGRAM_CHAT_ID: '${TELEGRAM_CHAT_ID}',"
  [[ -n "$SMTP_HOST"            ]] && echo "      SMTP_HOST: '${SMTP_HOST}',"
  [[ -n "$SMTP_PORT"            ]] && echo "      SMTP_PORT: '${SMTP_PORT}',"
  [[ -n "$SMTP_USER"            ]] && echo "      SMTP_USER: '${SMTP_USER}',"
  [[ -n "$SMTP_PASS"            ]] && echo "      SMTP_PASS: '${SMTP_PASS}',"
  [[ -n "$SMTP_FROM"            ]] && echo "      SMTP_FROM: '${SMTP_FROM}',"
  [[ -n "$WA_TOKEN"             ]] && echo "      WHATSAPP_TOKEN: '${WA_TOKEN}',"
  [[ -n "$WA_PHONE_ID"          ]] && echo "      WHATSAPP_PHONE_ID: '${WA_PHONE_ID}',"
  [[ -n "$HCAPTCHA_SECRET_KEY"  ]] && echo "      HCAPTCHA_SECRET_KEY: '${HCAPTCHA_SECRET_KEY}',"
  [[ -n "$GYDS_BOOTSTRAP_NODES" ]] && echo "      GYDS_BOOTSTRAP_NODES: '${GYDS_BOOTSTRAP_NODES}',"
  true
)
    },
    watch: false,
    max_memory_restart: '512M',
    restart_delay: 3000,
    error_file: '/var/log/gydschain/api-error.log',
    out_file:   '/var/log/gydschain/api-out.log',
    log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    merge_logs: true,
  }]
};
PM2CFG
id -u "$NODE_USER" &>/dev/null && chown "$NODE_USER:$NODE_USER" "$APP_DIR/ecosystem.config.cjs" || true

if id -u "$NODE_USER" &>/dev/null; then
    if ! su - "$NODE_USER" -c "pm2 delete gydschain-api >/dev/null 2>&1 || true; pm2 start '$APP_DIR/ecosystem.config.cjs' && pm2 save --force"; then
        err "PM2 could not start gydschain-api as ${NODE_USER}."
        exit 1
    fi
    PM2_RUN_USER="$NODE_USER"
else
    pm2 delete gydschain-api 2>/dev/null || true
    pm2 start "$APP_DIR/ecosystem.config.cjs"
    pm2 save --force
    PM2_RUN_USER="root"
fi
if [[ ! -f "$APP_DIR/public/scripts/ensure-api-boot.sh" ]]; then
    err "Missing PM2 boot setup helper: $APP_DIR/public/scripts/ensure-api-boot.sh"
    exit 1
fi
bash "$APP_DIR/public/scripts/ensure-api-boot.sh" "$PM2_RUN_USER"
log "PM2: gydschain-api → port $PORT_API"

# Install an independent API/database watchdog. PM2 restarts crashed processes;
# this also catches a hung API or lost database connection.
install -m 755 "$APP_DIR/public/scripts/gyds-watchdog.sh" /usr/local/bin/gyds-watchdog
cat > /etc/cron.d/gyds-watchdog <<CRON
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
* * * * * root APP_PORT=${PORT_API} PM2_APP=gydschain-api PM2_USER=${NODE_USER} LOG_FILE=/var/log/gydschain/watchdog.log /usr/bin/flock -n /run/gyds-watchdog.lock /usr/local/bin/gyds-watchdog
CRON
chmod 644 /etc/cron.d/gyds-watchdog
log "API/database watchdog installed (minute checks; 5-minute restart cooldown)"

# Confirm the API is alive before configuring the public site.
API_HEALTH=""
for attempt in $(seq 1 30); do
    API_HEALTH=$(curl -fsS --max-time 3 "http://127.0.0.1:${PORT_API}/api/auth/captcha/health" 2>/dev/null || true)
    if grep -q '"ok"[[:space:]]*:[[:space:]]*true' <<< "$API_HEALTH"; then
        break
    fi
    sleep 2
done
if ! grep -q '"ok"[[:space:]]*:[[:space:]]*true' <<< "$API_HEALTH"; then
    err "Dashboard API did not become healthy on port ${PORT_API}."
    err "Check: pm2 status && pm2 logs gydschain-api --lines 80"
    exit 1
fi
log "Auth API health check passed"

BOOTSTRAP_USERS=$(psql "$DATABASE_URL" -Atc "SELECT COUNT(DISTINCT username) FROM users WHERE username IN ('founder','admin')" 2>/dev/null || echo "0")
if [[ "$BOOTSTRAP_USERS" != "2" ]]; then
    warn "Founder/admin bootstrap accounts were not both found after startup."
    warn "Check PM2 logs for [seed] errors. Public registration can still be used at ${APP_URL%/}/auth."
else
    log "Founder/admin bootstrap accounts are present in the database."
fi

# ─── Step 6: Nginx ────────────────────────────────────────────────────────────
step "6/8 — Nginx"
NGINX_CONF="/etc/nginx/sites-available/gydschain"

# Cloudflare real-IP snippet
cat > /etc/nginx/snippets/cloudflare-real-ip.conf <<'CFIP'
set_real_ip_from 103.21.244.0/22; set_real_ip_from 103.22.200.0/22;
set_real_ip_from 103.31.4.0/22;   set_real_ip_from 104.16.0.0/13;
set_real_ip_from 104.24.0.0/14;   set_real_ip_from 108.162.192.0/18;
set_real_ip_from 131.0.72.0/22;   set_real_ip_from 141.101.64.0/18;
set_real_ip_from 162.158.0.0/15;  set_real_ip_from 172.64.0.0/13;
set_real_ip_from 173.245.48.0/20; set_real_ip_from 188.114.96.0/20;
set_real_ip_from 190.93.240.0/20; set_real_ip_from 197.234.240.0/22;
set_real_ip_from 198.41.128.0/17;
set_real_ip_from 2400:cb00::/32;  set_real_ip_from 2606:4700::/32;
real_ip_header CF-Connecting-IP;
CFIP

# Determine if Cloudflare or direct SSL
NGINX_SERVER_NAMES="${FQDN}"
[[ -z "$SUBDOMAIN" ]] && NGINX_SERVER_NAMES="${DOMAIN} www.${DOMAIN}"

tee "$NGINX_CONF" > /dev/null <<NGINXEOF
server {
    listen 80;
    server_name ${NGINX_SERVER_NAMES};

    include /etc/nginx/snippets/cloudflare-real-ip.conf;

    location /api/ {
        proxy_pass         http://127.0.0.1:${PORT_API};
        proxy_http_version 1.1;
        proxy_set_header   Upgrade \$http_upgrade;
        proxy_set_header   Connection 'upgrade';
        proxy_set_header   Host \$host;
        proxy_set_header   X-Real-IP \$remote_addr;
        proxy_set_header   X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto \$http_x_forwarded_proto;
        proxy_read_timeout 60s;
    }

    location /ws {
        proxy_pass         http://127.0.0.1:${PORT_API};
        proxy_http_version 1.1;
        proxy_set_header   Upgrade \$http_upgrade;
        proxy_set_header   Connection "Upgrade";
        proxy_set_header   Host \$host;
        proxy_read_timeout 3600s;
    }

    root ${APP_DIR}/dist;
    index index.html;

    location / {
        try_files \$uri \$uri/ /index.html;
        add_header Cache-Control "no-cache, no-store, must-revalidate";
        add_header X-Frame-Options "SAMEORIGIN" always;
        add_header X-Content-Type-Options "nosniff" always;
    }

    location ~* \.(js|css|woff2?|ttf|eot|svg|ico|webp|avif|png|jpg|jpeg|gif)\$ {
        expires 365d;
        add_header Cache-Control "public, immutable";
        access_log off;
    }

    location = /health {
        access_log off;
        add_header Content-Type "application/json";
        return 200 '{"status":"ok","service":"gyds-dashboard","chain":198282}';
    }

    location ~ /\. { deny all; }
    location ~* \.(env|key|pem|sh|sql)\$ { deny all; return 404; }
    error_page 404 /index.html;

    access_log /var/log/gydschain/nginx-access.log;
    error_log  /var/log/gydschain/nginx-error.log warn;
}
NGINXEOF

rm -f /etc/nginx/sites-enabled/default 2>/dev/null || true
ln -sf "$NGINX_CONF" /etc/nginx/sites-enabled/gydschain
if ! nginx -t; then
    err "Nginx configuration is invalid; refusing to report a successful dashboard deployment."
    exit 1
fi
if command -v systemctl >/dev/null 2>&1 && systemctl reload nginx 2>/dev/null; then
    :
elif command -v systemctl >/dev/null 2>&1 && systemctl restart nginx 2>/dev/null; then
    :
elif nginx -s reload 2>/dev/null; then
    :
else
    nginx || true
fi
systemctl enable nginx 2>/dev/null || true
log "Nginx: $FQDN → $APP_DIR/dist"

# Verify the configured virtual host serves the app, not Ubuntu's default page.
# Give Nginx workers time to finish a graceful reload before treating a stale
# response from the previous config as a deployment failure.
NGINX_RESPONSE=""
for attempt in {1..10}; do
    NGINX_RESPONSE=$(curl -fsS --max-time 10 -H "Host: ${FQDN}" http://127.0.0.1/ 2>/dev/null || true)
    if [[ -n "$NGINX_RESPONSE" ]] && ! grep -qi "Welcome to nginx" <<< "$NGINX_RESPONSE"; then
        break
    fi
    [[ "$attempt" -eq 10 ]] || sleep 1
done
if [[ -z "$NGINX_RESPONSE" ]]; then
    warn "Could not verify the dashboard over local HTTP; check Nginx and the server logs."
elif grep -qi "Welcome to nginx" <<< "$NGINX_RESPONSE"; then
    err "Nginx is still serving its default welcome page. Inspect enabled sites with: nginx -T"
    exit 1
else
    log "Nginx virtual host serves the dashboard for ${FQDN}"
fi

AUTH_HTTP_CODE=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 10 -H "Host: ${FQDN}" http://127.0.0.1/auth 2>/dev/null || true)
if [[ "$AUTH_HTTP_CODE" != "200" ]]; then
    err "The login route /auth returned HTTP ${AUTH_HTTP_CODE:-no response} through Nginx."
    err "The dashboard is not ready for sign-in; inspect the enabled Nginx site and PM2 logs."
    exit 1
fi
log "Login/register route verified: ${APP_URL%/}/auth"

# ─── Step 7: UFW Firewall ──────────────────────────────────────────────────────
step "7/8 — Firewall"
ufw default deny incoming 2>/dev/null || true
ufw default allow outgoing 2>/dev/null || true
ufw allow ssh
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 30303/tcp
ufw allow 30303/udp
ufw deny "${PORT_API}/tcp"
ufw --force enable
log "UFW: SSH + HTTP(80) + HTTPS(443) + P2P(30303) | API port blocked"

# ─── Step 8: SSL (certbot — only if USE_CERTBOT=1) ────────────────────────────
step "8/8 — SSL"
if [[ "$USE_CERTBOT" == "1" ]]; then
    info "Obtaining SSL cert for $FQDN..."
    CERTBOT_DOMAINS="-d $FQDN"
    [[ -z "$SUBDOMAIN" ]] && CERTBOT_DOMAINS="-d $DOMAIN -d www.$DOMAIN"
    certbot --nginx $CERTBOT_DOMAINS \
        --non-interactive --agree-tos --email "$SSL_EMAIL" \
        --redirect --hsts --staple-ocsp || warn "SSL failed — run again once DNS propagates"
elif [[ -n "$CF_TUNNEL_TOKEN" ]]; then
    info "Installing Cloudflare Tunnel..."
    if ! command -v cloudflared &>/dev/null; then
        if apt_key_install https://pkg.cloudflare.com/cloudflare-main.gpg /usr/share/keyrings/cloudflare-main.gpg && \
            echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' > /etc/apt/sources.list.d/cloudflared.list && \
            apt_update_safe && apt-get install -y -qq cloudflared; then
            :
        else
            rm -f /etc/apt/sources.list.d/cloudflared.list
            warn "Cloudflare Tunnel package install failed; install cloudflared manually if TLS tunneling is needed."
        fi
    fi
    cloudflared service install "$CF_TUNNEL_TOKEN"
    systemctl enable cloudflared --now 2>/dev/null || true
    log "Cloudflare Tunnel active"
else
    warn "Skipping SSL — Cloudflare Proxy mode assumed"
    warn "In Cloudflare dashboard: DNS A record for ${FQDN} → your IP (Proxied)"
fi

# Install redeploy helper
cat > /usr/local/bin/gyds-redeploy <<RDEPLOY
#!/usr/bin/env bash
# Compatibility wrapper — all updates use the account-safe updater.
# Usage: gyds-redeploy [--skip-db] [--skip-build]
set -euo pipefail

APP_DIR="${APP_DIR}"
UPDATE_SCRIPT="\${APP_DIR}/public/scripts/gyds-update.sh"
if [[ ! -f "\$UPDATE_SCRIPT" ]]; then
    echo "Missing account-safe updater: \$UPDATE_SCRIPT" >&2
    exit 1
fi
UPDATE_ARGS=()
for arg in "\$@"; do
  case "\$arg" in
    --skip-db)    UPDATE_ARGS+=(--no-db) ;;
    --skip-build) UPDATE_ARGS+=(--no-build) ;;
    *)            UPDATE_ARGS+=("\$arg") ;;
  esac
done
exec bash "\$UPDATE_SCRIPT" "\${UPDATE_ARGS[@]}"
RDEPLOY
chmod +x /usr/local/bin/gyds-redeploy

# Logrotate
cat > /etc/logrotate.d/gydschain <<LOGROTATE
/var/log/gydschain/*.log {
    daily
    rotate 14
    compress
    delaycompress
    missingok
    notifempty
    create 640 ${NODE_USER} adm
    postrotate
        pm2 flush 2>/dev/null || true
    endscript
}
LOGROTATE

# ─── Done ─────────────────────────────────────────────────────────────────────
PUBLIC_IP="$(curl -sf4 ifconfig.me 2>/dev/null || hostname -I | awk '{print $1}')"

echo ""
echo -e "${GREEN}╔══════════════════════════════════════════════════════════════════╗${NC}"
echo -e "${GREEN}║  ✅  ChainCore deployed!                                         ║${NC}"
echo -e "${GREEN}╚══════════════════════════════════════════════════════════════════╝${NC}"
echo ""
echo -e "${CYAN}URL:${NC}        http://${FQDN}  (HTTPS via Cloudflare)"
echo -e "${CYAN}Login:${NC}      ${APP_URL%/}/auth  (Sign In / Register)"
echo -e "${CYAN}API:${NC}        http://${FQDN}/api/"
echo -e "${CYAN}Health:${NC}     http://${FQDN}/health"
echo -e "${CYAN}Server IP:${NC}  ${PUBLIC_IP}"
echo ""
if [[ -z "$SUBDOMAIN" ]]; then
    echo -e "${CYAN}Cloudflare DNS:${NC}"
    echo -e "  A  ${DOMAIN}      → ${PUBLIC_IP}  (Proxied)"
    echo -e "  A  www.${DOMAIN}  → ${PUBLIC_IP}  (Proxied)"
else
    echo -e "${CYAN}Cloudflare DNS:${NC}"
    echo -e "  A  ${SUBDOMAIN}.${DOMAIN}  → ${PUBLIC_IP}  (Proxied / orange cloud)"
fi
echo ""
echo -e "${CYAN}Manage:${NC}"
echo -e "  sudo -u ${PM2_RUN_USER} pm2 status"
echo -e "  sudo -u ${PM2_RUN_USER} pm2 logs gydschain-api --lines 50"
echo -e "  systemctl status pm2-${PM2_RUN_USER}.service  (enabled at boot)"
echo -e "  gyds-redeploy          ← pull + build + reload"
echo ""
echo -e "${YELLOW}Configuration saved:${NC} ${APP_DIR}/.env (permissions 600)"
echo -e "${DIM}Database and session secrets are stored in that file and were not printed.${NC}"
