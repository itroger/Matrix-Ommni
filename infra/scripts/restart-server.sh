#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
LOG_DIR="$HOME/Library/Logs/matrix-agent"
mkdir -p "$LOG_DIR"

if [ -f "$ROOT_DIR/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  source "$ROOT_DIR/.env"
  set +a
fi

SERVER_PORT="${OMNI_PORT:-3000}"

if [ -f "$LOG_DIR/agent-server.pid" ]; then
  OLD_PID="$(cat "$LOG_DIR/agent-server.pid")"
  if kill -0 "$OLD_PID" 2>/dev/null; then
    kill "$OLD_PID" 2>/dev/null || true
    sleep 0.5
  fi
fi

# If launchd owns the agent-server (KeepAlive), killing it would trigger an
# immediate respawn that fights the new process for port 3000. Boot it out.
AGENT_LABEL="com.matrix-agent.server"
AGENT_SERVICE="gui/$(id -u)/${AGENT_LABEL}"
if launchctl print "$AGENT_SERVICE" >/dev/null 2>&1; then
  launchctl bootout "$AGENT_SERVICE" 2>/dev/null || true
fi

# Also clear any manual port listener if still up.
# `-sTCP:LISTEN` restricts the match to the listener itself; without it,
# `lsof -ti tcp:PORT` also kills clients holding SSE/HTTP connections
# (Chrome, Safari, MatrixAgentMac, etc.).
lsof -ti "tcp:${SERVER_PORT}" -sTCP:LISTEN 2>/dev/null | xargs kill 2>/dev/null || true
sleep 0.3

nohup bun run --cwd "$ROOT_DIR/ts-stack/packages/agent-server" start \
  >"$LOG_DIR/agent-server.log" 2>&1 &
echo $! >"$LOG_DIR/agent-server.pid"

for _ in $(seq 1 20); do
  if curl -sf "http://127.0.0.1:${SERVER_PORT}/health" >/dev/null 2>&1; then
    echo "✓ agent-server restarted cleanly on :${SERVER_PORT} (pid $(cat "$LOG_DIR/agent-server.pid"))"
    exit 0
  fi
  sleep 0.3
done

echo "✗ agent-server failed to restart; check $LOG_DIR/agent-server.log"
exit 1
