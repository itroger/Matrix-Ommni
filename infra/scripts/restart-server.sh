#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
LOG_DIR="$HOME/Library/Logs/matrix-agent"
mkdir -p "$LOG_DIR"

if [ -f "$LOG_DIR/agent-server.pid" ]; then
  OLD_PID="$(cat "$LOG_DIR/agent-server.pid")"
  if kill -0 "$OLD_PID" 2>/dev/null; then
    kill "$OLD_PID" 2>/dev/null || true
    sleep 0.5
  fi
fi

# Also clear any manual port 3000 listener if still up
lsof -ti tcp:3000 | xargs kill 2>/dev/null || true
sleep 0.3

nohup bun run --cwd "$ROOT_DIR/ts-stack/packages/agent-server" start \
  >"$LOG_DIR/agent-server.log" 2>&1 &
echo $! >"$LOG_DIR/agent-server.pid"

for _ in $(seq 1 20); do
  if curl -sf "http://127.0.0.1:3000/health" >/dev/null 2>&1; then
    echo "✓ agent-server restarted cleanly (pid $(cat "$LOG_DIR/agent-server.pid"))"
    exit 0
  fi
  sleep 0.3
done

echo "✗ agent-server failed to restart; check $LOG_DIR/agent-server.log"
exit 1
