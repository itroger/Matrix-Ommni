#!/usr/bin/env bash
# Runs a command against a brand-new, throwaway PostgreSQL 19 cluster.
#
# The cluster is initialized in a temporary directory on an ephemeral port,
# never touches the user's existing PostgreSQL service/database, and is
# removed on exit. pgvector/uuid-ossp extensions are installed in the default
# `matrix_ci` database by applying infra/postgres/001_init.sql (extension
# bootstrap only — business tables are created by the real Drizzle Migrator).
#
# Usage:
#   PG_BIN_DIR=/opt/homebrew/opt/postgresql@19/bin \
#     ./infra/scripts/with-ephemeral-postgres.sh <command> [args...]
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "Usage: $0 <command> [args...]" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

resolve_pg_bin() {
  local candidate
  if [ -n "${PG_BIN_DIR:-}" ] && [ -x "$PG_BIN_DIR/initdb" ]; then
    printf '%s\n' "$PG_BIN_DIR"
    return 0
  fi
  if candidate="$(command -v initdb 2>/dev/null)"; then
    dirname "$candidate"
    return 0
  fi
  for candidate in \
    /opt/homebrew/opt/postgresql@19/bin \
    /opt/homebrew/opt/postgresql@18/bin \
    /opt/homebrew/opt/postgresql@17/bin \
    /usr/lib/postgresql/19/bin \
    /usr/lib/postgresql/18/bin; do
    if [ -x "$candidate/initdb" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

PG_BIN="$(resolve_pg_bin)" || {
  echo "PostgreSQL server binaries (initdb/pg_ctl) not found. Set PG_BIN_DIR." >&2
  exit 1
}
export PATH="$PG_BIN:$PATH"

if ! command -v python3 >/dev/null 2>&1; then
  echo "python3 is required to allocate an ephemeral PostgreSQL port." >&2
  exit 1
fi

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/matrix-pg-ephemeral.XXXXXX")"
DATA_DIR="$TMP_ROOT/data"
SOCKET_DIR="$TMP_ROOT/socket"
LOG_FILE="$TMP_ROOT/postgres.log"
mkdir -p "$SOCKET_DIR"

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [ -f "$DATA_DIR/postmaster.pid" ]; then
    pg_ctl -D "$DATA_DIR" -m immediate stop >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP_ROOT"
  exit "$status"
}
trap cleanup EXIT INT TERM

if [ -n "${MATRIX_PG_TEST_PORT:-}" ]; then
  PORT="$MATRIX_PG_TEST_PORT"
else
  PORT="$(python3 - <<'PY'
import socket

sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
sock.bind(("127.0.0.1", 0))
print(sock.getsockname()[1])
sock.close()
PY
)"
fi

initdb -D "$DATA_DIR" \
  --auth=trust \
  --username=postgres \
  --no-locale \
  --encoding=UTF8 >/dev/null

pg_ctl -D "$DATA_DIR" \
  -l "$LOG_FILE" \
  -o "-p $PORT -k $SOCKET_DIR -h 127.0.0.1 -c fsync=off -c synchronous_commit=off -c full_page_writes=off" \
  start >/dev/null

for _ in $(seq 1 50); do
  if pg_isready -h 127.0.0.1 -p "$PORT" -U postgres -q; then
    break
  fi
  sleep 0.2
done
if ! pg_isready -h 127.0.0.1 -p "$PORT" -U postgres -q; then
  cat "$LOG_FILE" >&2
  exit 1
fi

createdb -h 127.0.0.1 -p "$PORT" -U postgres matrix_ci
psql -h 127.0.0.1 -p "$PORT" -U postgres -d matrix_ci \
  -v ON_ERROR_STOP=1 -f "$REPO_DIR/infra/postgres/001_init.sql" >/dev/null

export OMNI_PG_INTEGRATION_URL="postgres://postgres@127.0.0.1:$PORT/matrix_ci"
export MATRIX_PG_ISOLATED_INSTANCE=1
export MATRIX_PG_TEST_INSTANCE_DIR="$DATA_DIR"
export MATRIX_PG_TEST_ADMIN_URL="postgres://postgres@127.0.0.1:$PORT/postgres"

"$@"
