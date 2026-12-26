#!/usr/bin/env bash
# Generates installer credentials once and saves them in a private file.
# Usage: source install-credentials.sh <mode>
# Existing values in the file are reused, so re-running never changes passwords.
GYDS_CREDENTIALS_FILE="${GYDS_CREDENTIALS_FILE:-/root/gydschain-credentials.env}"

# Generate enough random bytes that the result is always exactly $1 characters
# after removing non-alphanumerics, and avoid `head` closing the pipe early
# (a SIGPIPE would fail the pipeline under `set -o pipefail`).
_gyds_rand() {
  local len="$1" out=""
  while (( ${#out} < len )); do
    out+="$(openssl rand -base64 $(( len * 2 )) | tr -dc 'A-Za-z0-9')"
  done
  printf '%s' "${out:0:len}"
}

gyds_load_or_create_credentials() {
  local mode="$1" dir
  dir="$(dirname "$GYDS_CREDENTIALS_FILE")"
  mkdir -p "$dir"
  umask 077
  if [[ -f "$GYDS_CREDENTIALS_FILE" ]]; then
    # Parse only KEY=VALUE lines with known names; never execute the file.
    local key val
    while IFS='=' read -r key val; do
      case "$key" in
        FOUNDER_PASSWORD|ADMIN_PASSWORD|SESSION_SECRET|PG_USER|PG_PASS|PG_DBNAME|PGADMIN_PASSWORD)
          [[ -z "${!key:-}" ]] && printf -v "$key" '%s' "$val" ;;
      esac
    done < "$GYDS_CREDENTIALS_FILE"
  fi
  FOUNDER_PASSWORD="${FOUNDER_PASSWORD:-$(_gyds_rand 24)}"
  ADMIN_PASSWORD="${ADMIN_PASSWORD:-$(_gyds_rand 24)}"
  while [[ "$ADMIN_PASSWORD" == "$FOUNDER_PASSWORD" ]]; do ADMIN_PASSWORD="$(_gyds_rand 24)"; done
  SESSION_SECRET="${SESSION_SECRET:-$(_gyds_rand 64)}"
  PG_USER="${PG_USER:-gydschain}"
  PG_DBNAME="${PG_DBNAME:-gydschain}"
  PG_PASS="${PG_PASS:-$(_gyds_rand 32)}"
  PGADMIN_PASSWORD="${PGADMIN_PASSWORD:-$(_gyds_rand 20)}"

  local tmp="${GYDS_CREDENTIALS_FILE}.tmp.$$"
  {
    echo "# GYDS Chain installer credentials — keep private (generated $(date -u '+%Y-%m-%d %H:%M UTC'), mode: $mode)"
    echo "FOUNDER_USERNAME=founder"
    echo "FOUNDER_PASSWORD=$FOUNDER_PASSWORD"
    echo "ADMIN_USERNAME=admin"
    echo "ADMIN_PASSWORD=$ADMIN_PASSWORD"
    echo "SESSION_SECRET=$SESSION_SECRET"
    echo "PG_USER=$PG_USER"
    echo "PG_DBNAME=$PG_DBNAME"
    echo "PG_PASS=$PG_PASS"
    echo "PGADMIN_PASSWORD=$PGADMIN_PASSWORD"
  } > "$tmp"
  chmod 600 "$tmp"
  mv -f "$tmp" "$GYDS_CREDENTIALS_FILE"
  export FOUNDER_PASSWORD ADMIN_PASSWORD SESSION_SECRET PG_USER PG_DBNAME PG_PASS PGADMIN_PASSWORD
}

gyds_record_node_keys() {
  # Records where node key files live (paths only, never key contents).
  local f
  for f in /var/lib/gyds*/*/nodekey /var/lib/gyds*/nodekey /etc/gyds*/*.key; do
    [[ -f "$f" ]] && ! grep -qxF "NODE_KEY_FILE=$f" "$GYDS_CREDENTIALS_FILE" && \
      echo "NODE_KEY_FILE=$f" >> "$GYDS_CREDENTIALS_FILE"
  done
  return 0
}
