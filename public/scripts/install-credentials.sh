#!/usr/bin/env bash
# Generates installer credentials once and saves them in a private file.
# Usage: source install-credentials.sh; gyds_load_or_create_credentials <mode>
# Existing values are reused, so re-running never changes passwords or secrets.
# The file is parsed as data, never sourced, and stays owner-only (mode 600).

GYDS_CREDENTIALS_FILE="${GYDS_CREDENTIALS_FILE:-/root/gydschain-credentials.env}"

# Generate exactly $1 alphanumeric characters. Uses openssl when available and
# falls back to /dev/urandom so credential generation never hangs or fails on a
# host without openssl. Reads the whole source into one variable so a pipeline
# never gets SIGPIPE (which would abort under `set -o pipefail`).
_gyds_rand() {
  local len="$1" out=""
  for _ in 1 2 3 4 5; do
    if command -v openssl >/dev/null 2>&1; then
      out+="$(openssl rand -base64 $(( len * 2 )) 2>/dev/null | LC_ALL=C tr -dc 'A-Za-z0-9' || true)"
    fi
    if (( ${#out} < len )) && [[ -r /dev/urandom ]] && command -v od >/dev/null 2>&1; then
      out+="$(od -An -N "$(( len * 2 ))" -tx1 /dev/urandom 2>/dev/null | LC_ALL=C tr -d ' \n' || true)"
    fi
    (( ${#out} >= len )) && break
  done
  (( ${#out} >= len )) || {
    echo "ERROR: could not generate random credentials (need openssl or coreutils od with /dev/urandom)." >&2
    return 1
  }
  printf '%s' "${out:0:len}"
}

# Fill variable $1 from KEY=VALUE lines of file $2 when it is still empty.
_gyds_credential_from_file() {
  local want="$1" file="$2" key val
  [[ -n "${!want:-}" || ! -r "$file" ]] && return 0
  while IFS='=' read -r key val || [[ -n "$key" ]]; do
    [[ "$key" == "$want" ]] || continue
    val="${val%$'\r'}"
    case "$val" in
      \"*\") val="${val#\"}"; val="${val%\"}" ;;
      \'*\') val="${val#\'}"; val="${val%\'}" ;;
    esac
    if [[ -z "${!want:-}" && -n "$val" ]]; then
      printf -v "$want" '%s' "$val"
    fi
  done < "$file"
}

_gyds_generate() {
  local name="$1" len="$2" value
  [[ -n "${!name:-}" ]] && return 0
  # Assign separately: `local value=$(...)` would hide a generator failure.
  value="$(_gyds_rand "$len")" || return 1
  printf -v "$name" '%s' "$value"
}

gyds_load_or_create_credentials() {
  local mode="${1:-install}"
  local file="$GYDS_CREDENTIALS_FILE"
  local app_dir="${APP_DIR:-/var/www/gydschain}"
  local app_env="${app_dir}/.env"
  local line key m is_managed deployed_url="" url_user="" url_pass="" url_db=""
  local -a extra_lines=()
  local -a managed=(
    FOUNDER_USERNAME FOUNDER_PASSWORD ADMIN_USERNAME ADMIN_PASSWORD
    SESSION_SECRET PG_USER PG_DBNAME PG_PASS PGADMIN_EMAIL PGADMIN_PASSWORD
    WALLET_ENCRYPTION_KEY
  )

  mkdir -p "$(dirname "$file")"
  # Do not change the process umask here: it would leak into every child script
  # (it previously created apt keyrings mode 0600, breaking apt's _apt user).
  # The credentials file itself is restricted explicitly with chmod 600 below.

  # Keep non-managed entries from an earlier run (recorded NODE_KEY_FILE paths).
  if [[ -f "$file" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
      [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)= ]] || continue
      key="${BASH_REMATCH[1]}"
      is_managed=0
      for m in "${managed[@]}"; do
        [[ "$key" == "$m" ]] && { is_managed=1; break; }
      done
      (( is_managed == 0 )) && extra_lines+=("$line")
    done < "$file"
  fi

  # Reuse deployed database credentials when the dashboard .env has them.
  if [[ -r "$app_env" ]]; then
    deployed_url="$(grep -m1 -E '^DATABASE_URL=' "$app_env" 2>/dev/null || true)"
    deployed_url="${deployed_url#DATABASE_URL=}"
    if [[ "$deployed_url" =~ ^postgres(ql)?://([^:]+):([^@]+)@[^/]+/([^?]+) ]]; then
      url_user="${BASH_REMATCH[2]}"
      url_pass="${BASH_REMATCH[3]}"
      url_db="${BASH_REMATCH[4]}"
    fi
  fi

  # Precedence: exported environment -> existing credentials file -> existing
  # dashboard .env -> freshly generated. Nothing is ever rotated on a re-run.
  for key in "${managed[@]}"; do
    _gyds_credential_from_file "$key" "$file"
  done
  for key in FOUNDER_PASSWORD ADMIN_PASSWORD SESSION_SECRET WALLET_ENCRYPTION_KEY; do
    _gyds_credential_from_file "$key" "$app_env"
  done
  _gyds_credential_from_file PG_USER "$app_env"
  _gyds_credential_from_file PG_DBNAME "$app_env"
  _gyds_credential_from_file PG_PASS "$app_env"

  FOUNDER_USERNAME="${FOUNDER_USERNAME:-founder}"
  ADMIN_USERNAME="${ADMIN_USERNAME:-admin}"
  _gyds_generate FOUNDER_PASSWORD 24 || return 1
  _gyds_generate ADMIN_PASSWORD 24 || return 1
  while [[ "$ADMIN_PASSWORD" == "$FOUNDER_PASSWORD" ]]; do
    ADMIN_PASSWORD="$(_gyds_rand 24)" || return 1
  done
  _gyds_generate SESSION_SECRET 64 || return 1
  _gyds_generate WALLET_ENCRYPTION_KEY 64 || return 1
  PG_USER="${PG_USER:-${url_user:-gydschain}}"
  PG_DBNAME="${PG_DBNAME:-${url_db:-gydschain}}"
  PG_PASS="${PG_PASS:-${url_pass:-}}"
  _gyds_generate PG_PASS 32 || return 1
  PGADMIN_EMAIL="${PGADMIN_EMAIL:-admin@${DOMAIN:-netlifegy.com}}"
  _gyds_generate PGADMIN_PASSWORD 20 || return 1

  local tmp="${file}.tmp.$$"
  {
    echo "# GYDS Chain installer credentials — keep private (generated $(date -u '+%Y-%m-%d %H:%M UTC'), mode: $mode)"
    echo "FOUNDER_USERNAME=$FOUNDER_USERNAME"
    echo "FOUNDER_PASSWORD=$FOUNDER_PASSWORD"
    echo "ADMIN_USERNAME=$ADMIN_USERNAME"
    echo "ADMIN_PASSWORD=$ADMIN_PASSWORD"
    echo "SESSION_SECRET=$SESSION_SECRET"
    echo "PG_USER=$PG_USER"
    echo "PG_DBNAME=$PG_DBNAME"
    echo "PG_PASS=$PG_PASS"
    echo "PGADMIN_EMAIL=$PGADMIN_EMAIL"
    echo "PGADMIN_PASSWORD=$PGADMIN_PASSWORD"
    echo "WALLET_ENCRYPTION_KEY=$WALLET_ENCRYPTION_KEY"
    if (( ${#extra_lines[@]} > 0 )); then
      printf '%s\n' "${extra_lines[@]}"
    fi
  } > "$tmp"
  chmod 600 "$tmp"
  mv -f "$tmp" "$file"
  export GYDS_CREDENTIALS_FILE FOUNDER_USERNAME FOUNDER_PASSWORD ADMIN_USERNAME ADMIN_PASSWORD \
    SESSION_SECRET PG_USER PG_DBNAME PG_PASS PGADMIN_EMAIL PGADMIN_PASSWORD \
    WALLET_ENCRYPTION_KEY
}

gyds_record_node_keys() {
  # Records where node key files live (paths only, never key contents).
  local f
  [[ -f "$GYDS_CREDENTIALS_FILE" ]] || return 0
  shopt -s nullglob
  for f in \
    /var/lib/gyds*/nodekey \
    /var/lib/gyds*/*/nodekey \
    /var/lib/gyds*/keystore/*.key \
    /var/lib/gyds*/bootnode/*.key \
    /var/lib/gyds*/keys/*.key \
    /opt/gyds*/keys/*.key \
    /etc/gyds*/*.key; do
    [[ -f "$f" ]] || continue
    grep -qxF "NODE_KEY_FILE=$f" "$GYDS_CREDENTIALS_FILE" && continue
    echo "NODE_KEY_FILE=$f" >> "$GYDS_CREDENTIALS_FILE"
  done
  shopt -u nullglob
  return 0
}
