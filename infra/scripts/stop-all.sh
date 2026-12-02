#!/usr/bin/env bash
set -euo pipefail

LOG_DIR="$HOME/Library/Logs/matrix-agent"

stop_pid_file() {
  local name="$1"
  local file="$LOG_DIR/$2"
  if [ -f "$file" ]; then
    local pid
    pid="$(cat "$file")"
    if kill -0 "$pid" 2>/dev/null; then
      echo "Stopping $name (pid $pid)..."
      kill "$pid" 2>/dev/null || true
    fi
    rm -f "$file"
  fi
}

stop_pid_file "agent-server" "agent-server.pid"
stop_pid_file "opencode serve" "opencode-serve.pid"
stop_pid_file "mlx_lm.server" "mlx-lm.pid"

echo "✓ Matrix Agent background services stopped."
