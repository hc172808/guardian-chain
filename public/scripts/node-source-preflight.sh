#!/usr/bin/env bash
set -euo pipefail

if (( $# < 2 || $# > 3 )); then
  echo "Usage: node-source-preflight.sh PROJECT_ROOT ROLE [SOURCE_DIR]" >&2
  exit 2
fi

PROJECT_ROOT="$1"
ROLE="$2"
SOURCE_DIR="${3:-}"
PACKAGE_DIR=""

case "$ROLE" in
  bootnode)
    SOURCE_DIR="${SOURCE_DIR:-${PROJECT_ROOT}/public/blockchain-go}"
    EXPECTED_MODULE="chaincore"
    PACKAGE_DIR="cmd/bootnode"
    ;;
  fullnode)
    SOURCE_DIR="${SOURCE_DIR:-${PROJECT_ROOT}/node-fixes/fullnode}"
    EXPECTED_MODULE="github.com/gydschain/fullnode"
    ;;
  rpcnode)
    SOURCE_DIR="${SOURCE_DIR:-${PROJECT_ROOT}/node-fixes/rpcnode}"
    EXPECTED_MODULE="github.com/gydschain/rpcnode"
    ;;
  litenode)
    SOURCE_DIR="${SOURCE_DIR:-${PROJECT_ROOT}/node-fixes/litenode}"
    EXPECTED_MODULE="github.com/gydschain/litenode"
    ;;
  validatornode)
    SOURCE_DIR="${SOURCE_DIR:-${PROJECT_ROOT}/node-fixes/validatornode}"
    EXPECTED_MODULE="github.com/gydschain/validatornode"
    ;;
  genesis)
    SOURCE_DIR="${SOURCE_DIR:-${PROJECT_ROOT}/node-fixes/genesis}"
    EXPECTED_MODULE="github.com/gydschain/genesis"
    ;;
  *)
    echo "Unknown node source role: $ROLE" >&2
    exit 2
    ;;
esac

if [[ ! -f "$SOURCE_DIR/go.mod" ]]; then
  echo "Source preflight failed for $ROLE: missing $SOURCE_DIR/go.mod. Check out the complete project or set the source directory correctly. No installation changes have been made." >&2
  exit 1
fi

if ! grep -Fqx "module $EXPECTED_MODULE" "$SOURCE_DIR/go.mod"; then
  echo "Source preflight failed for $ROLE: $SOURCE_DIR/go.mod must declare module $EXPECTED_MODULE. No installation changes have been made." >&2
  exit 1
fi

if [[ -n "$PACKAGE_DIR" ]]; then
  SOURCE_CHECK_DIR="$SOURCE_DIR/$PACKAGE_DIR"
  if [[ ! -d "$SOURCE_CHECK_DIR" ]]; then
    echo "Source preflight failed for $ROLE: missing entry-point directory $SOURCE_CHECK_DIR. No installation changes have been made." >&2
    exit 1
  fi
else
  SOURCE_CHECK_DIR="$SOURCE_DIR"
fi

shopt -s nullglob
GO_FILES=("$SOURCE_CHECK_DIR"/*.go)
if (( ${#GO_FILES[@]} == 0 )); then
  echo "Source preflight failed for $ROLE: no Go source files found in $SOURCE_CHECK_DIR. No installation changes have been made." >&2
  exit 1
fi

echo "Source preflight passed for $ROLE: $SOURCE_DIR"
