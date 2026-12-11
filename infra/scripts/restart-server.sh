#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_common.sh
source "$SCRIPT_DIR/_common.sh"

SERVER_PORT="${OMNI_PORT:-3000}"
PID_FILE="$LOG_DIR/agent-server.pid"

stop_pid_file "$PID_FILE"

# If launchd owns the agent-server (KeepAlive), killing it would trigger an
# immediate respawn that fights the new process for port 3000. Boot it out.
bootout_launchd_service "com.matrix-agent.server"

# Also clear any manual port listener if still up (LISTENers only, so SSE
# clients such as Chrome / MatrixAgentMac survive).
stop_port_listeners "$SERVER_PORT"
wait_port_free "$SERVER_PORT" 5 || true

nohup bun run --cwd "$ROOT_DIR/ts-stack/packages/agent-server" start \
  >"$LOG_DIR/agent-server.log" 2>&1 &
echo $! >"$PID_FILE"

for _ in $(seq 1 20); do
  if curl -sf "http://127.0.0.1:${SERVER_PORT}/health" >/dev/null 2>&1; then
    echo "✓ agent-server restarted cleanly on :${SERVER_PORT} (pid $(cat "$PID_FILE"))"
    exit 0
  fi
  sleep 0.3
done

echo "✗ agent-server failed to restart; check $LOG_DIR/agent-server.log"
exit 1
