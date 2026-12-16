#!/usr/bin/env bash
set -euo pipefail

LOG_DIR="$HOME/Library/Logs/matrix-agent"

# Boot out launchd services first: both plists use KeepAlive, so killing the
# processes directly would make launchd respawn them immediately.
for label in com.matrix-agent.server com.matrix-agent.mlx-lm; do
  service="gui/$(id -u)/${label}"
  if launchctl print "$service" >/dev/null 2>&1; then
    echo "Stopping launchd service ${label}..."
    launchctl bootout "$service" 2>/dev/null || true
  fi
done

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
stop_pid_file "web workbench" "web.pid"
stop_pid_file "opencode serve" "opencode-serve.pid"
stop_pid_file "mlx-swift-embeddings" "mlx-embeddings.pid"
stop_pid_file "mlx-imagegen" "mlx-imagegen.pid"
stop_pid_file "mlx-swift-text" "mlx-lm.pid"
stop_pid_file "mlx-swift-vlm" "mlx-vlm.pid"

# The web dev server runs through bun/next; clear any lingering listener too.
# `-sTCP:LISTEN` avoids killing browsers/apps holding client connections.
WEB_PORT="$(cat "$LOG_DIR/web.port" 2>/dev/null || echo "${WEB_PORT:-3001}")"
lsof -ti "tcp:${WEB_PORT}" -sTCP:LISTEN 2>/dev/null | xargs kill 2>/dev/null || true
rm -f "$LOG_DIR/web.port"

# Quit the macOS app launched by start-all.sh (graceful, with TERM fallback).
if pgrep -x "MatrixAgentMac" >/dev/null 2>&1; then
  echo "Quitting Matrix Agent macOS app..."
  osascript -e 'tell application "Matrix Agent" to quit' >/dev/null 2>&1 \
    || pkill -x "MatrixAgentMac" 2>/dev/null \
    || true
fi

echo "✓ Matrix Agent background services stopped."
