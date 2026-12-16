#!/usr/bin/env bash
# Shared environment + process helpers for Matrix Agent ops scripts.
# Source this file from scripts in this directory:
#   source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_common.sh"
# and use its `stop_port_listeners`, `wait_port_free`, `force_stop_port` and
# `stop_pid_file` helpers instead of re-implementing lsof/kill loops.

export PATH="$HOME/.bun/bin:$HOME/.opencode/bin:$HOME/.local/bin:/opt/homebrew/opt/postgresql@16/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

_COMMON_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT_DIR="${SCRIPT_DIR:-$_COMMON_DIR}"
ROOT_DIR="${ROOT_DIR:-$(cd "$SCRIPT_DIR/../.." && pwd)}"
LOG_DIR="${LOG_DIR:-$HOME/Library/Logs/matrix-agent}"
mkdir -p "$LOG_DIR"

if [ -f "$ROOT_DIR/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  source "$ROOT_DIR/.env"
  set +a
fi

# Keep in sync with shared-types `DEFAULT_MLX_MODEL` / CoreConfig.
MATRIX_DEFAULT_MLX_MODEL="mlx-community/gemma-4-12B-it-8bit"

# Resolve the Python interpreter for local MLX services:
# 1. Explicit MATRIX_PYTHON override
# 2. Dedicated uv-managed virtualenv under infra/.venv
# 3. Fallback to system/Homebrew python3 (preserves existing environments)
resolve_matrix_python() {
  if [ -n "${MATRIX_PYTHON:-}" ] && [ -x "${MATRIX_PYTHON}" ]; then
    echo "$MATRIX_PYTHON"
    return 0
  fi
  if [ -x "$ROOT_DIR/infra/.venv/bin/python" ]; then
    echo "$ROOT_DIR/infra/.venv/bin/python"
    return 0
  fi
  command -v python3
}

# Only LISTENers, never clients holding established SSE/HTTP connections.
listeners_on_port() {
  local port="$1"
  lsof -ti "tcp:${port}" -sTCP:LISTEN 2>/dev/null || true
}

stop_port_listeners() {
  local port="$1"
  local pid
  for pid in $(listeners_on_port "$port"); do
    kill "$pid" 2>/dev/null || true
  done
}

wait_port_free() {
  local port="$1"
  local tries="${2:-20}"
  local _i
  for ((_i = 0; _i < tries; _i += 1)); do
    if [ -z "$(listeners_on_port "$port")" ]; then
      return 0
    fi
    sleep 0.5
  done
  return 1
}

# SIGTERM listeners, wait up to `tries`, then escalate to SIGKILL.
force_stop_port() {
  local port="$1"
  local tries="${2:-15}"
  local pid
  stop_port_listeners "$port"
  if wait_port_free "$port" "$tries"; then
    return 0
  fi
  echo "Port :${port} still occupied after SIGTERM; escalating to SIGKILL..."
  for pid in $(listeners_on_port "$port"); do
    kill -9 "$pid" 2>/dev/null || true
  done
  wait_port_free "$port" 5
}

stop_pid_file() {
  local pid_file="$1"
  [ -f "$pid_file" ] || return 0
  local pid
  pid="$(cat "$pid_file" 2>/dev/null || true)"
  if [ -n "$pid" ]; then
    kill "$pid" 2>/dev/null || true
  fi
}

# Boot out a launchd KeepAlive service so it cannot respawn the old process.
bootout_launchd_service() {
  local label="$1"
  local service="gui/$(id -u)/${label}"
  if launchctl print "$service" >/dev/null 2>&1; then
    echo "Stopping launchd service ${label}..."
    launchctl bootout "$service" 2>/dev/null || true
  fi
}
