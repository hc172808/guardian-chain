#!/usr/bin/env bash
# Shared Debian/Ubuntu APT repository helpers.
# Sourced by the GYDSchain installers; nothing here runs unless called.
# These helpers keep apt usable when a third-party repository on the host has a
# missing, expired or unreadable signing key (the common NO_PUBKEY failure).

APT_HELPERS_PGDG_KEY_URL="https://www.postgresql.org/media/keys/ACCC4CF8.asc"
APT_HELPERS_PGDG_KEY_FPR="7FCC7D46ACCC4CF8"
APT_HELPERS_PGDG_KEY_FILE="/usr/share/postgresql-common/pgdg/apt.postgresql.org.gpg"
APT_HELPERS_PGDG_LIST="/etc/apt/sources.list.d/pgdg.list"
APT_HELPERS_PGDG_HOST="apt.postgresql.org"

# Optional command prefix for apt operations (for example: APT_HELPERS_ROOT=(sudo)).
APT_HELPERS_ROOT=()

apt_helpers_run() {
  if (( ${#APT_HELPERS_ROOT[@]} > 0 )); then
    "${APT_HELPERS_ROOT[@]}" "$@"
  else
    "$@"
  fi
}

# Print the distribution codename (jammy, noble, bookworm, ...).
apt_codename() {
  local codename=""
  local os_release="${APT_HELPERS_OS_RELEASE:-/etc/os-release}"
  if [[ -r "$os_release" ]]; then
    # shellcheck disable=SC1090
    codename="$( . "$os_release" >/dev/null 2>&1; printf '%s' "${VERSION_CODENAME:-}" )"
  fi
  if [[ -z "$codename" ]] && command -v lsb_release >/dev/null 2>&1; then
    codename="$(lsb_release -cs 2>/dev/null || true)"
  fi
  [[ -n "$codename" ]] || return 1
  printf '%s' "$codename"
}

# Download an ASCII-armored signing key and install its binary keyring at $2.
# The keyring is always world-readable (mode 0644): apt's sandboxed _apt user
# must be able to read it, otherwise apt reports NO_PUBKEY.
# Optional $3 is the expected (suffix of the) fingerprint.
apt_key_install() {
  local url="$1" dest="$2" fingerprint="${3:-}"
  local tmpdir key_file gpg_file fprs want
  command -v gpg >/dev/null 2>&1 || return 1
  command -v curl >/dev/null 2>&1 || return 1
  tmpdir="$(mktemp -d)" || return 1
  key_file="${tmpdir}/key.asc"
  gpg_file="${tmpdir}/key.gpg"
  if ! curl -fsSL --retry 2 --connect-timeout 15 --max-time 60 "$url" -o "$key_file"; then
    rm -f "$key_file"; rmdir "$tmpdir" 2>/dev/null || true
    return 1
  fi
  # --batch --yes: never prompt and overwrite temp output without asking.
  if ! gpg --batch --yes --dearmor -o "$gpg_file" "$key_file" >/dev/null 2>&1; then
    rm -f "$key_file" "$gpg_file"; rmdir "$tmpdir" 2>/dev/null || true
    return 1
  fi
  if [[ ! -s "$gpg_file" ]]; then
    rm -f "$key_file" "$gpg_file"; rmdir "$tmpdir" 2>/dev/null || true
    return 1
  fi
  if [[ -n "$fingerprint" ]]; then
    want="${fingerprint^^}"
    fprs="$(gpg --batch --with-colons --import-options show-only --import "$gpg_file" 2>/dev/null |
      awk -F: '$1 == "fpr" { print toupper($10) }' || true)"
    if [[ "$fprs" != *"$want"* ]]; then
      rm -f "$key_file" "$gpg_file"; rmdir "$tmpdir" 2>/dev/null || true
      return 1
    fi
  fi
  if ! apt_helpers_run install -D -m 0644 "$gpg_file" "$dest"; then
    rm -f "$key_file" "$gpg_file"; rmdir "$tmpdir" 2>/dev/null || true
    return 1
  fi
  rm -f "$key_file" "$gpg_file"
  rmdir "$tmpdir" 2>/dev/null || true
  return 0
}

# Make every configured apt keyring readable by apt's _apt user.
apt_repair_key_permissions() {
  local f
  for f in \
    /etc/apt/keyrings/*.gpg /etc/apt/keyrings/*.asc \
    /usr/share/keyrings/*.gpg /usr/share/keyrings/*.asc \
    /usr/share/postgresql-common/pgdg/*.gpg /usr/share/postgresql-common/pgdg/*.asc; do
    [[ -f "$f" ]] || continue
    apt_helpers_run chmod a+r "$f" 2>/dev/null || true
  done
  return 0
}

# Configure the official PostgreSQL apt repository with a trusted, readable key.
# Returns non-zero (without leaving a broken pgdg.list behind) on failure.
apt_pgdg_setup() {
  command -v apt-get >/dev/null 2>&1 || return 1
  local codename tmp
  codename="$(apt_codename)" || return 1
  apt_key_install "$APT_HELPERS_PGDG_KEY_URL" "$APT_HELPERS_PGDG_KEY_FILE" "$APT_HELPERS_PGDG_KEY_FPR" || return 1
  apt_helpers_run install -d -m 0755 /etc/apt/sources.list.d || return 1
  tmp="$(mktemp)" || return 1
  {
    echo "# Added by the GYDSchain installer — PostgreSQL packages (pgdg)"
    echo "deb [signed-by=${APT_HELPERS_PGDG_KEY_FILE}] https://${APT_HELPERS_PGDG_HOST}/pub/repos/apt ${codename}-pgdg main"
  } > "$tmp"
  if ! apt_helpers_run install -m 0644 "$tmp" "$APT_HELPERS_PGDG_LIST"; then
    rm -f "$tmp"
    return 1
  fi
  rm -f "$tmp"
  return 0
}

# Repair any pgdg apt source on the host, or disable it when it cannot be trusted.
apt_repair_pgdg() {
  command -v apt-get >/dev/null 2>&1 || return 0
  local f repaired=0
  local -a files=()
  local -a candidates=(/etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources)
  for f in "${candidates[@]}"; do
    [[ -f "$f" ]] || continue
    if grep -qE 'apt\.postgresql\.org|pgdg' "$f" 2>/dev/null; then
      files+=("$f")
    fi
  done
  if [[ -f /etc/apt/sources.list ]] && grep -qE 'apt\.postgresql\.org|pgdg' /etc/apt/sources.list 2>/dev/null; then
    files+=(/etc/apt/sources.list)
  fi
  (( ${#files[@]} > 0 )) || return 0

  if apt_pgdg_setup; then
    repaired=1
  fi

  for f in "${files[@]}"; do
    if [[ "$f" == "/etc/apt/sources.list" ]]; then
      # Never move the main sources file; only comment out its pgdg lines.
      apt_helpers_run sed -i -E 's@^[[:space:]]*(deb(-src)?[[:space:]].*(apt\.postgresql\.org|pgdg).*)$@# disabled-by-gyds: \1@' /etc/apt/sources.list 2>/dev/null || true
      continue
    fi
    if [[ "$repaired" == "1" && "$f" == "$APT_HELPERS_PGDG_LIST" ]]; then
      continue
    fi
    # Old or duplicate pgdg source files: park them (apt ignores *.disabled-by-gyds).
    apt_helpers_run mv -f "$f" "${f}.disabled-by-gyds" 2>/dev/null || true
  done

  if [[ "$repaired" != "1" ]]; then
    echo "WARNING: Could not repair the PostgreSQL apt signing key; disabled its repository so apt can continue." >&2
    return 1
  fi
  return 0
}

# Disable the third-party apt sources whose hosts appear in an apt error output.
apt_disable_failing_sources() {
  local output="$1" host f moved=0
  local -a hosts=()
  while IFS= read -r host; do
    [[ -n "$host" ]] || continue
    case "${host,,}" in
      *ubuntu.com|*debian.org|*canonical.com) continue ;;
    esac
    hosts+=("$host")
  done < <(
    printf '%s\n' "$output" |
      grep -iE '^(E|W):.*(GPG error|not signed|NO_PUBKEY|Failed to fetch|does not have a Release file|is not signed)' |
      grep -oE 'https?://[^ ]+' |
      sed -E 's#^https?://##' |
      awk -F/ '{ print $1 }' |
      sort -u || true
  )
  (( ${#hosts[@]} > 0 )) || return 1

  for f in /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; do
    [[ -f "$f" ]] || continue
    for host in "${hosts[@]}"; do
      if grep -qiF "$host" "$f" 2>/dev/null; then
        apt_helpers_run mv -f "$f" "${f}.disabled-by-gyds" 2>/dev/null || true
        echo "WARNING: Disabled unreachable or unsigned apt source $(basename "$f") (${host}) so the installer can continue." >&2
        moved=1
        break
      fi
    done
  done
  for host in "${hosts[@]}"; do
    if [[ -f /etc/apt/sources.list ]] && grep -qiF "$host" /etc/apt/sources.list 2>/dev/null; then
      local escaped="${host//./\\.}"
      apt_helpers_run sed -i -E "s@^[[:space:]]*(deb(-src)?[[:space:]].*${escaped}.*)\$@# disabled-by-gyds: \\1@" /etc/apt/sources.list 2>/dev/null || true
      moved=1
    fi
  done
  (( moved > 0 ))
}

# Run apt-get update and, if a third-party repository is broken, repair or
# disable it before retrying. Returns non-zero only when apt still fails.
apt_update_safe() {
  command -v apt-get >/dev/null 2>&1 || return 0
  export DEBIAN_FRONTEND=noninteractive
  local output
  if output="$(apt_helpers_run apt-get update -qq 2>&1)"; then
    return 0
  fi
  printf '%s\n' "$output" >&2
  echo "WARNING: apt-get update failed; checking package repository keys..." >&2
  apt_repair_key_permissions >&2 || true
  if output="$(apt_helpers_run apt-get update -qq 2>&1)"; then
    return 0
  fi
  printf '%s\n' "$output" >&2
  apt_repair_pgdg >&2 || true
  if output="$(apt_helpers_run apt-get update -qq 2>&1)"; then
    return 0
  fi
  printf '%s\n' "$output" >&2
  apt_disable_failing_sources "$output" >&2 || true
  if output="$(apt_helpers_run apt-get update -qq 2>&1)"; then
    return 0
  fi
  printf '%s\n' "$output" >&2
  return 1
}
