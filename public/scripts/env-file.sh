#!/usr/bin/env bash
# Small, non-executing helpers for preserving application .env files.

env_file_load_unset() {
  local file="$1" line key value
  [[ -f "$file" ]] || return 0

  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" =~ ^[[:space:]]*# ]] && continue
    [[ "$line" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || continue
    key="${BASH_REMATCH[1]}"
    value="${BASH_REMATCH[2]}"
    [[ -n "$value" && -z "${!key:-}" ]] || continue
    export "$key=$value"
  done < "$file"
}

env_file_initialize() {
  local file="$1" example="$2"
  if [[ ! -f "$file" ]]; then
    [[ -f "$example" ]] || return 1
    cp "$example" "$file"
  fi
  chmod 600 "$file"
}

env_file_merge_missing() {
  local file="$1" example="$2" line key added=0
  local -A seen=()
  [[ -f "$file" && -f "$example" ]] || return 1

  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)= ]] || continue
    seen["${BASH_REMATCH[1]}"]=1
  done < "$file"

  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)= ]] || continue
    key="${BASH_REMATCH[1]}"
    [[ -n "${seen[$key]+present}" ]] && continue
    if (( added == 0 )); then
      printf '\n# Additional defaults copied from .env.example by the installer\n' >> "$file"
    fi
    printf '%s\n' "$line" >> "$file"
    seen["$key"]=1
    added=1
  done < "$example"

  chmod 600 "$file"
}

env_file_set() {
  local file="$1" key="$2" value="$3" line temp
  [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || return 1
  [[ "$value" != *$'\n'* && "$value" != *$'\r'* ]] || return 1
  [[ -f "$file" ]] || return 1

  temp="$(mktemp "${file}.tmp.XXXXXX")"
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" == "$key="* ]] && continue
    printf '%s\n' "$line" >> "$temp"
  done < "$file"
  printf '%s=%s\n' "$key" "$value" >> "$temp"
  chmod 600 "$temp"
  mv "$temp" "$file"
}
