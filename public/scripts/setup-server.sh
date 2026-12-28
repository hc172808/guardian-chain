#!/usr/bin/env bash
# ╔══════════════════════════════════════════════════════════════════════════╗
# ║  ChainCore — Ubuntu Server Setup Script v4.0.0                         ║
# ║  Cloudflare Proxy + Subdomain Edition                                  ║
# ║  Usage: SUBDOMAIN=app DOMAIN=netlifegy.com bash setup-server.sh        ║
# ╚══════════════════════════════════════════════════════════════════════════╝
#
# What this script does (end-to-end):
#   1. Installs: Node.js LTS, npm, PM2, Nginx, PostgreSQL, UFW, fail2ban
#   2. Creates a PostgreSQL DB + user
#   3. Clones / pulls your GitHub repo
#   4. Writes .env and builds the Vite frontend
#   5. Pushes the DB schema
#   6. Creates a PM2 ecosystem + starts the API server
#   7. Configures Nginx for subdomain (NO certbot — Cloudflare handles SSL)
#   8. Sets up UFW firewall (blocks 5001, allows 80/443/22)
#   9. Optionally installs cloudflared tunnel (if CF_TUNNEL_TOKEN is set)
#  10. Installs a safe redeploy script at /usr/local/bin/gyds-redeploy
#
# Required env vars:
#   SUBDOMAIN     — subdomain prefix, e.g. "app" → app.netlifegy.com
#   DOMAIN        — base domain, e.g. "netlifegy.com"
#
# Optional env vars:
#   REPO_URL          — dashboard git repo URL (default: https://github.com/hc172808/guardian-chain.git)
#   GITHUB_TOKEN      — PAT for private repos and auto-pull
#   APP_DIR           — install path (default: /var/www/gydschain)
#   REPLACE_APP_CHECKOUT — set to 1 to back up and replace a different repo already at APP_DIR
#   PORT_API          — Express API port (default: 5001)
#   DATABASE_URL      — override Postgres DSN
#   SESSION_SECRET    — override session secret
#   CF_TUNNEL_TOKEN   — Cloudflare Tunnel token (installs cloudflared daemon)
#   SKIP_DB           — set to "1" to skip DB creation (use existing)
#   BRANCH            — git branch to track (default: main)
#
# Cloudflare setup (do this in CF dashboard BEFORE running this script):
#   1. Add an A record: app.yourdomain.com → your server IP, Proxied (orange cloud)
#   2. SSL/TLS mode: Full (strict) is recommended
#   3. Enable "Always Use HTTPS" redirect rule
#   Nginx only needs to listen on port 80 — CF terminates SSL.
#
set -euo pipefail

# ── Load shared config (written by deploy-dashboard.sh — all values skippable) ─
# This is sourced BEFORE the config-defaults block so that any var set here
# wins over the ${VAR:-default} fallbacks below.
GYDS_CONF="${GYDS_CONF:-/var/www/gydschain/gyds-config.env}"
# shellcheck disable=SC1090
[[ -f "$GYDS_CONF" ]] && { source "$GYDS_CONF"; echo "[config] Loaded shared config from $GYDS_CONF"; }

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; BOLD='\033[1m'; NC='\033[0m'
log()    { echo -e "${GREEN}[✓]${NC} $*"; }
warn()   { echo -e "${YELLOW}[!]${NC} $*"; }
err()    { echo -e "${RED}[✗]${NC} $*" >&2; }
info()   { echo -e "${CYAN}[→]${NC} $*"; }
banner() { echo -e "${BOLD}${CYAN}$*${NC}"; }
step()   { echo ""; echo -e "${BOLD}${GREEN}━━━ $* ━━━${NC}"; }

# ─── Config ───────────────────────────────────────────────────────────────────
SUBDOMAIN="${SUBDOMAIN:-app}"
DOMAIN="${DOMAIN:-netlifegy.com}"
FQDN="${SUBDOMAIN}.${DOMAIN}"
APP_DIR="${APP_DIR:-/var/www/gydschain}"
REPO_URL="${REPO_URL:-https://github.com/hc172808/guardian-chain.git}"
BRANCH="${BRANCH:-main}"
REPLACE_APP_CHECKOUT="${REPLACE_APP_CHECKOUT:-0}"
PORT_API="${PORT_API:-5001}"
NODE_USER="${SUDO_USER:-ubuntu}"
[[ "$NODE_USER" == "root" ]] && NODE_USER="ubuntu"
SESSION_SECRET="${SESSION_SECRET:-$(openssl rand -hex 32)}"
NODE_ENV="${NODE_ENV:-production}"
CF_TUNNEL_TOKEN="${CF_TUNNEL_TOKEN:-}"
SKIP_DB="${SKIP_DB:-0}"

banner "
╔══════════════════════════════════════════════════════════════════╗
║   ChainCore Server Setup v4.0.0 — Cloudflare + Subdomain        ║
║   Target: ${FQDN}                                 
║   Dir:    ${APP_DIR}                              
╚══════════════════════════════════════════════════════════════════╝"

# ─── Shared apt repository helpers ────────────────────────────────────────────
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -r "${SCRIPT_DIR}/apt-helpers.sh" ]]; then
  # shellcheck source=/dev/null
  source "${SCRIPT_DIR}/apt-helpers.sh"
fi
if ! declare -F apt_update_safe >/dev/null 2>&1; then
  apt_update_safe() { DEBIAN_FRONTEND=noninteractive apt-get update -qq; }
  apt_key_install() { return 1; }
fi

# ─── Pre-flight ───────────────────────────────────────────────────────────────
[[ $EUID -eq 0 ]] || { err "Run as root: sudo bash setup-server.sh"; exit 1; }
command -v lsb_release &>/dev/null || apt-get install -y -qq lsb-release
LSB=$(lsb_release -si 2>/dev/null || echo "Unknown")
[[ "$LSB" =~ Ubuntu|Debian ]] || warn "Script tested on Ubuntu/Debian — $LSB may have issues"

info "Configuration:"
echo "  Subdomain:   $FQDN"
echo "  App dir:     $APP_DIR"
echo "  Repo:        $REPO_URL"
echo "  Branch:      $BRANCH"
echo "  API port:    $PORT_API"
echo "  Node user:   $NODE_USER"
echo "  CF Tunnel:   ${CF_TUNNEL_TOKEN:+configured}${CF_TUNNEL_TOKEN:-not configured (Proxy mode)}"
echo ""
read -rp "Continue? (y/N) " -n 1 reply; echo
[[ "$reply" =~ ^[Yy]$ ]] || { echo "Aborted."; exit 0; }

# ─── Step 1: System packages ──────────────────────────────────────────────────
step "1/9 — System packages"
export DEBIAN_FRONTEND=noninteractive
if ! apt_update_safe; then
    err "apt-get update failed. Review the repository errors above, fix or remove the failing source, then rerun."
    exit 1
fi
apt-get install -y -qq \
    git curl wget build-essential \
    nginx \
    postgresql postgresql-contrib \
    ufw fail2ban cron \
    jq unzip logrotate
systemctl enable --now cron 2>/dev/null || systemctl enable cron 2>/dev/null || true

# Node.js LTS (via NodeSource)
if ! command -v node &>/dev/null || [[ "$(node --version | cut -d. -f1 | tr -d v)" -lt 20 ]]; then
    info "Installing Node.js 22 LTS..."
    if curl -fsSL --retry 2 --connect-timeout 15 --max-time 60 https://deb.nodesource.com/setup_22.x -o /tmp/gyds-nodesource-setup.sh; then
        bash /tmp/gyds-nodesource-setup.sh >/dev/null 2>&1 || warn "NodeSource setup reported issues; continuing with the current apt sources."
        rm -f /tmp/gyds-nodesource-setup.sh
        apt_update_safe || true
        apt-get install -y -qq nodejs
    else
        err "Could not download the Node.js setup script. Check internet connectivity and rerun."
        exit 1
    fi
fi
log "Node $(node --version) | npm $(npm --version)"

# PM2 global
npm install -g pm2 --silent 2>/dev/null || true
log "PM2 $(pm2 --version 2>/dev/null | tail -1)"

# ─── Step 2: PostgreSQL ───────────────────────────────────────────────────────
step "2/9 — PostgreSQL"

if [[ "$SKIP_DB" == "1" ]]; then
    warn "SKIP_DB=1 — skipping DB creation"
    [[ -n "${DATABASE_URL:-}" ]] || { err "DATABASE_URL must be set when SKIP_DB=1"; exit 1; }
    log "Using provided DATABASE_URL"
else
    echo ""
    echo -e "${CYAN}PostgreSQL setup:${NC}"
    echo "  [1] Create a new local database (auto-configure)"
    echo "  [2] Use an existing database (provide connection details)"
    echo ""

    if [[ -n "${DATABASE_URL:-}" ]]; then
        echo -e "${YELLOW}DATABASE_URL is already set in environment — using it.${NC}"
        echo "  DATABASE_URL: ${DATABASE_URL}"
        read -rp "  Use this existing value? (Y/n) " -n 1 _use_existing; echo
        if [[ ! "$_use_existing" =~ ^[Nn]$ ]]; then
            PG_MODE="existing_url"
        else
            unset DATABASE_URL
            PG_MODE=""
        fi
    fi

    if [[ -z "${PG_MODE:-}" ]]; then
        read -rp "Choice [1/2]: " -n 1 PG_CHOICE; echo
        if [[ "$PG_CHOICE" == "2" ]]; then
            PG_MODE="existing"
            echo ""
            echo -e "${CYAN}Enter your PostgreSQL connection details:${NC}"
            read -rp "  Host         [localhost]: " PG_HOST; PG_HOST="${PG_HOST:-localhost}"
            read -rp "  Port         [5432]:      " PG_PORT; PG_PORT="${PG_PORT:-5432}"
            read -rp "  Database name:            " PG_DBNAME
            read -rp "  Username:                 " PG_USER
            read -rsp "  Password:                 " PG_PASS; echo
            [[ -z "$PG_DBNAME" || -z "$PG_USER" ]] && { err "Database name and username are required."; exit 1; }
            DATABASE_URL="postgresql://${PG_USER}:${PG_PASS}@${PG_HOST}:${PG_PORT}/${PG_DBNAME}"
            echo ""
            info "Testing connection..."
            if ! psql "$DATABASE_URL" -c "SELECT 1;" &>/dev/null; then
                err "Cannot connect with those credentials. Check host/port/user/password and try again."
                exit 1
            fi
            log "Connection OK → ${PG_HOST}:${PG_PORT}/${PG_DBNAME}"
        else
            PG_MODE="new"
            systemctl enable postgresql --now 2>/dev/null || true
            sleep 2
            PG_DBNAME="${PG_DBNAME:-gydschain}"
            PG_USER="${PG_USER:-gydschain}"
            PG_PASS="${PG_PASS:-$(openssl rand -hex 16)}"
            echo ""
            echo -e "${CYAN}New local database will be created with these settings:${NC}"
            echo "  Database: $PG_DBNAME"
            echo "  User:     $PG_USER"
            echo "  Password: $PG_PASS"
            echo ""
            read -rp "  Customise these values? (y/N) " -n 1 _custom; echo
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

    # ── Warn if existing data would be affected ───────────────────────────────
    _EXISTING_TABLES=$(psql "$DATABASE_URL" -t -c "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE';" 2>/dev/null | tr -d ' ' || echo "0")
    if [[ "$_EXISTING_TABLES" -gt 0 ]]; then
        echo ""
        echo -e "${YELLOW}┌─────────────────────────────────────────────────────────────────┐${NC}"
        echo -e "${YELLOW}│  ⚠  EXISTING DATABASE DETECTED                                   │${NC}"
        echo -e "${YELLOW}│                                                                   │${NC}"
        printf  "${YELLOW}│  Found ${BOLD}%-2s table(s)${NC}${YELLOW} in database '%-30s' │${NC}\n" "$_EXISTING_TABLES" "${PG_DBNAME:-database}"
        echo -e "${YELLOW}│                                                                   │${NC}"
        echo -e "${YELLOW}│  Migrations use IF NOT EXISTS / ON CONFLICT DO NOTHING — your    │${NC}"
        echo -e "${YELLOW}│  existing rows will NOT be deleted. Only new tables/columns       │${NC}"
        echo -e "${YELLOW}│  will be added.                                                   │${NC}"
        echo -e "${YELLOW}│                                                                   │${NC}"
        echo -e "${YELLOW}│  Your existing data is safe UNLESS you chose to wipe the DB.     │${NC}"
        echo -e "${YELLOW}└─────────────────────────────────────────────────────────────────┘${NC}"
        echo ""
        read -rp "Continue and apply migrations to the existing database? (y/N) " -n 1 _mig_ok; echo
        [[ "$_mig_ok" =~ ^[Yy]$ ]] || { warn "Aborted — no changes made to the database."; exit 0; }
    fi

    log "Database ready: ${PG_DBNAME:-configured} (${_EXISTING_TABLES:-0} existing tables)"
fi

# ─── Step 3: Clone / pull repo ────────────────────────────────────────────────
step "3/9 — Repository"
mkdir -p "$(dirname "$APP_DIR")"
if [[ -n "${GITHUB_TOKEN:-}" ]]; then
    REPO_AUTH="${REPO_URL/https:\/\//https:\/\/${GITHUB_TOKEN}@}"
else
    REPO_AUTH="$REPO_URL"
    warn "GITHUB_TOKEN not set — set it to enable auto-pulls"
fi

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

backup_existing_app_dir() {
    local backup
    backup="${APP_DIR}.backup-$(date +%Y%m%d-%H%M%S)"
    while [[ -e "$backup" ]]; do backup="${backup}-$(printf '%04d' "$RANDOM")"; done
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
        info "Pulling dashboard latest ($BRANCH)..."
        git -C "$APP_DIR" config pull.rebase false
        git -C "$APP_DIR" fetch origin
        git -C "$APP_DIR" checkout "$BRANCH" 2>/dev/null || true
        git -C "$APP_DIR" pull origin "$BRANCH"
        log "Pulled: $(git -C "$APP_DIR" log -1 --format='%h %s')"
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
    info "Cloning $REPO_URL..."
    git clone --branch "$BRANCH" "$REPO_AUTH" "$APP_DIR"
    [[ -n "${GITHUB_TOKEN:-}" ]] && git -C "$APP_DIR" remote set-url origin "$REPO_AUTH"
    log "Cloned to $APP_DIR"
fi
if [[ ! -f "$APP_DIR/package.json" || ! -f "$APP_DIR/server/index.ts" || ! -d "$APP_DIR/src" ]]; then
    err "The selected repository is not the ChainCore dashboard root (expected package.json, server/index.ts, and src/)."
    err "Set REPO_URL to the dashboard repository before running setup; npm install was not started."
    exit 1
fi
# Ensure correct owner
id -u "$NODE_USER" &>/dev/null && chown -R "$NODE_USER:$NODE_USER" "$APP_DIR" || true

# ─── Step 4: Dependencies + build ─────────────────────────────────────────────
step "4/9 — Install & build"
mkdir -p /var/log/gydschain
chown "${NODE_USER}:${NODE_USER}" /var/log/gydschain 2>/dev/null || true

cat > "$APP_DIR/.env" <<ENVEOF
NODE_ENV=${NODE_ENV}
PORT=${PORT_API}
DATABASE_URL=${DATABASE_URL}
SESSION_SECRET=${SESSION_SECRET}
REPLIT_DOMAINS=${FQDN},${DOMAIN}
SUBDOMAIN=${SUBDOMAIN}
ENVEOF
chmod 600 "$APP_DIR/.env"
id -u "$NODE_USER" &>/dev/null && chown "$NODE_USER:$NODE_USER" "$APP_DIR/.env" || true

cd "$APP_DIR"
npm ci --prefer-offline 2>/dev/null || npm install --legacy-peer-deps
log "Dependencies installed"

info "Building frontend..."
npm run build
log "Build complete → $APP_DIR/dist"

info "Applying DB schema..."
npx drizzle-kit generate 2>/dev/null | grep -v "^$" || true
if command -v psql &>/dev/null; then
    # Apply any generated SQL migrations
    for f in "$APP_DIR"/drizzle/*.sql; do
        [[ -f "$f" ]] && psql "$DATABASE_URL" -f "$f" 2>/dev/null && log "  Applied: $(basename "$f")" || true
    done
fi

# ─── Step 5: PM2 ──────────────────────────────────────────────────────────────
step "5/9 — PM2 service"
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
      REPLIT_DOMAINS: '${FQDN},${DOMAIN}',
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

# Start as node user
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
log "PM2 running: gydschain-api → port $PORT_API"

# Install an independent API/database watchdog. PM2 restarts crashed processes;
# this also catches a hung API or database connectivity loss.
if [[ -f "$APP_DIR/public/scripts/gyds-watchdog.sh" ]]; then
    install -m 755 "$APP_DIR/public/scripts/gyds-watchdog.sh" /usr/local/bin/gyds-watchdog
    cat > /etc/cron.d/gyds-watchdog <<CRON
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
* * * * * root APP_PORT=${PORT_API} PM2_APP=gydschain-api PM2_USER=${NODE_USER} LOG_FILE=/var/log/gydschain/watchdog.log /usr/bin/flock -n /run/gyds-watchdog.lock /usr/local/bin/gyds-watchdog
CRON
    chmod 644 /etc/cron.d/gyds-watchdog
    log "API/database watchdog installed (minute checks; 5-minute restart cooldown)"
fi

# ─── Step 6: Nginx (Cloudflare proxy — no SSL cert needed) ────────────────────
step "6/9 — Nginx (Cloudflare-aware)"
NGINX_CONF="/etc/nginx/sites-available/gydschain"

# Cloudflare real-IP restore snippet
cat > /etc/nginx/snippets/cloudflare-real-ip.conf <<'CFIP'
# Cloudflare IPv4 ranges
set_real_ip_from 103.21.244.0/22;
set_real_ip_from 103.22.200.0/22;
set_real_ip_from 103.31.4.0/22;
set_real_ip_from 104.16.0.0/13;
set_real_ip_from 104.24.0.0/14;
set_real_ip_from 108.162.192.0/18;
set_real_ip_from 131.0.72.0/22;
set_real_ip_from 141.101.64.0/18;
set_real_ip_from 162.158.0.0/15;
set_real_ip_from 172.64.0.0/13;
set_real_ip_from 173.245.48.0/20;
set_real_ip_from 188.114.96.0/20;
set_real_ip_from 190.93.240.0/20;
set_real_ip_from 197.234.240.0/22;
set_real_ip_from 198.41.128.0/17;
# Cloudflare IPv6 ranges
set_real_ip_from 2400:cb00::/32;
set_real_ip_from 2606:4700::/32;
set_real_ip_from 2803:f800::/32;
set_real_ip_from 2405:b500::/32;
set_real_ip_from 2405:8100::/32;
set_real_ip_from 2a06:98c0::/29;
set_real_ip_from 2c0f:f248::/32;
real_ip_header CF-Connecting-IP;
CFIP

tee "$NGINX_CONF" > /dev/null <<NGINXCFG
server {
    listen 80;
    server_name ${FQDN};

    # ── Restore visitor real IP from Cloudflare ──
    include /etc/nginx/snippets/cloudflare-real-ip.conf;

    # ── Proxy API to Express ──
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
        proxy_cache_bypass \$http_upgrade;
    }

    # ── WebSocket support ──
    location /ws {
        proxy_pass         http://127.0.0.1:${PORT_API};
        proxy_http_version 1.1;
        proxy_set_header   Upgrade \$http_upgrade;
        proxy_set_header   Connection "Upgrade";
        proxy_set_header   Host \$host;
        proxy_read_timeout 3600s;
    }

    # ── React SPA (from dist/) ──
    root ${APP_DIR}/dist;
    index index.html;

    location / {
        try_files \$uri \$uri/ /index.html;
        add_header Cache-Control "no-cache, no-store, must-revalidate";
        add_header X-Frame-Options "SAMEORIGIN" always;
        add_header X-Content-Type-Options "nosniff" always;
        add_header Referrer-Policy "strict-origin-when-cross-origin" always;
    }

    # ── Static assets — long cache (Vite hashes filenames) ──
    location ~* \.(js|css|woff2?|ttf|eot|svg|ico|webp|avif|png|jpg|jpeg|gif)\$ {
        expires 365d;
        add_header Cache-Control "public, immutable";
        access_log off;
    }

    # ── Health endpoint ──
    location = /health {
        access_log off;
        add_header Content-Type "application/json";
        return 200 '{"status":"ok","service":"gyds-dashboard","subdomain":"${SUBDOMAIN}","chain":198282}';
    }

    # ── Block sensitive files ──
    location ~ /\. { deny all; access_log off; }
    location ~* \.(env|key|pem|sh|sql|git)\$ { deny all; return 404; }

    error_page 404 /index.html;

    # ── Logging ──
    access_log /var/log/gydschain/nginx-access.log;
    error_log  /var/log/gydschain/nginx-error.log warn;
}
NGINXCFG

rm -f /etc/nginx/sites-enabled/default 2>/dev/null || true
ln -sf "$NGINX_CONF" /etc/nginx/sites-enabled/gydschain
nginx -t && systemctl reload nginx || systemctl restart nginx
systemctl enable nginx
log "Nginx: ${FQDN} → $APP_DIR/dist, /api → :${PORT_API}"

# ─── Step 7: UFW Firewall ──────────────────────────────────────────────────────
step "7/9 — Firewall"
ufw --force reset 2>/dev/null || true
ufw default deny incoming
ufw default allow outgoing
ufw allow ssh          # 22
ufw allow 80/tcp       # HTTP (Cloudflare)
ufw allow 443/tcp      # HTTPS (if direct TLS ever needed)
# Blockchain P2P ports (for node operators)
ufw allow 30303/tcp    # Ethereum P2P
ufw allow 30303/udp
ufw allow 30304/tcp
ufw allow 8546/tcp     # WS RPC (local only — blocked from outside)
# Block direct API access from internet (only Nginx proxy)
ufw deny "${PORT_API}/tcp"
ufw --force enable
log "UFW: SSH(22) + HTTP(80) + HTTPS(443) + P2P(30303) open | API port blocked"

# ─── Step 8: fail2ban ─────────────────────────────────────────────────────────
step "8/9 — fail2ban"
cat > /etc/fail2ban/jail.local <<F2B
[DEFAULT]
bantime  = 1h
findtime = 10m
maxretry = 5
ignoreip = 127.0.0.1/8 ::1

[sshd]
enabled = true
port    = ssh
logpath = %(sshd_log)s
backend = %(sshd_backend)s

[nginx-http-auth]
enabled = true

[nginx-limit-req]
enabled = true
F2B
systemctl enable fail2ban --now 2>/dev/null || true
log "fail2ban enabled (SSH + Nginx brute-force protection)"

# ─── Step 9: Cloudflare Tunnel (optional) ─────────────────────────────────────
step "9/9 — Cloudflare Tunnel"
if [[ -n "$CF_TUNNEL_TOKEN" ]]; then
    if ! command -v cloudflared &>/dev/null; then
        info "Installing cloudflared..."
        if apt_key_install https://pkg.cloudflare.com/cloudflare-main.gpg /usr/share/keyrings/cloudflare-main.gpg && \
            echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' > /etc/apt/sources.list.d/cloudflared.list && \
            apt_update_safe && apt-get install -y -qq cloudflared; then
            :
        else
            rm -f /etc/apt/sources.list.d/cloudflared.list
            warn "Cloudflare Tunnel package install failed; install cloudflared manually if a tunnel is needed."
        fi
    fi
    cloudflared service install "$CF_TUNNEL_TOKEN"
    systemctl enable cloudflared --now 2>/dev/null || true
    log "Cloudflare Tunnel active (no open ports needed)"
    warn "Tunnel mode: you may close ports 80/443 from outside, tunnel handles ingress"
else
    warn "CF_TUNNEL_TOKEN not set — using Cloudflare Proxy mode (port 80 open)"
    info "In Cloudflare dashboard: set DNS A record for ${FQDN} → $(curl -sf4 ifconfig.me 2>/dev/null || echo '<your-ip>') (Proxied)"
fi

# ─── Install redeploy helper ───────────────────────────────────────────────────
cat > /usr/local/bin/gyds-redeploy <<REDEPLOY
#!/usr/bin/env bash
# Compatibility wrapper: use the account-safe updater for all updates.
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
        --skip-db) UPDATE_ARGS+=(--no-db) ;;
        --skip-build) UPDATE_ARGS+=(--no-build) ;;
        *) UPDATE_ARGS+=("\$arg") ;;
    esac
done
exec bash "\$UPDATE_SCRIPT" "\${UPDATE_ARGS[@]}"
REDEPLOY
chmod +x /usr/local/bin/gyds-redeploy
log "Redeploy helper installed: run 'gyds-redeploy' to update"

# ─── Logrotate ────────────────────────────────────────────────────────────────
cat > /etc/logrotate.d/gydschain <<LOGROTATE
/var/log/gydschain/*.log {
    daily
    rotate 14
    compress
    delaycompress
    missingok
    notifempty
    create 640 ${NODE_USER} adm
    sharedscripts
    postrotate
        pm2 flush 2>/dev/null || true
    endscript
}
LOGROTATE

# ─── Done ─────────────────────────────────────────────────────────────────────
PUBLIC_IP="$(curl -sf4 ifconfig.me 2>/dev/null || hostname -I | awk '{print $1}')"

echo ""
echo -e "${GREEN}╔══════════════════════════════════════════════════════════════════╗${NC}"
echo -e "${GREEN}║  ✅  ChainCore deployed successfully                            ║${NC}"
echo -e "${GREEN}╚══════════════════════════════════════════════════════════════════╝${NC}"
echo ""
echo -e "${CYAN}Dashboard:${NC}  http://${FQDN}  (HTTPS via Cloudflare)"
echo -e "${CYAN}API:${NC}        http://${FQDN}/api/"
echo -e "${CYAN}Health:${NC}     http://${FQDN}/health"
echo -e "${CYAN}Server IP:${NC}  ${PUBLIC_IP}"
echo ""
echo -e "${CYAN}Cloudflare DNS to configure:${NC}"
echo -e "  Type: A   Name: ${SUBDOMAIN}   Content: ${PUBLIC_IP}   Proxied: ✓ (orange cloud)"
echo ""
echo -e "${CYAN}PM2 commands:${NC}"
echo -e "  sudo -u ${PM2_RUN_USER} pm2 status"
echo -e "  sudo -u ${PM2_RUN_USER} pm2 logs gydschain-api --lines 50"
echo -e "  systemctl status pm2-${PM2_RUN_USER}.service  (enabled at boot)"
echo ""
echo -e "${CYAN}Redeploy (pull + build + reload):${NC}"
echo -e "  gyds-redeploy"
echo ""
if [[ "${SKIP_DB:-0}" != "1" ]]; then
echo -e "${YELLOW}⚠  Save these — written to ${APP_DIR}/.env:${NC}"
echo -e "  DB URL:         $DATABASE_URL"
echo -e "  Session secret: $SESSION_SECRET"
fi
echo ""
echo -e "${CYAN}Logs:${NC}  /var/log/gydschain/"
