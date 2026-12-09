#!/usr/bin/env bash
# Restart the local mlx_lm.server, optionally with a different boot model.
#
# Why this exists: `mlx_lm.server` keeps answering `GET /v1/models` even after
# its generation thread dies from a Metal OOM ("generation thread died"). The
# process looks healthy but every chat request returns 404, so the app needs
# an explicit restart. This script also applies conservative memory guards so
# concurrent prompts are less likely to trigger the OOM in the first place.
set -euo pipefail

export PATH="$HOME/.bun/bin:$HOME/.opencode/bin:$HOME/.local/bin:/opt/homebrew/opt/postgresql@16/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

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

PORT="${MLX_PORT:-8080}"
MODEL="${1:-${MLX_BOOT_MODEL:-${MLX_DEFAULT_MODEL:-mlx-community/gemma-4-12B-it-8bit}}}"
PROMPT_CACHE_SIZE="${MLX_PROMPT_CACHE_SIZE:-4}"
PROMPT_CONCURRENCY="${MLX_PROMPT_CONCURRENCY:-1}"
PID_FILE="$LOG_DIR/mlx-lm.pid"
LOG_FILE="$LOG_DIR/mlx-lm.log"
LABEL="com.matrix-agent.mlx-lm"
LAUNCHD_SERVICE="gui/$(id -u)/${LABEL}"
PLIST_FILE="$HOME/Library/LaunchAgents/${LABEL}.plist"

# Only kill processes LISTENing on the port. Without `-sTCP:LISTEN`,
# `lsof -ti tcp:PORT` also matches clients holding established connections
# (Chrome/Safari tabs with SSE streams, MatrixAgentMac, curl, etc.).
listeners_on_port() {
  lsof -ti "tcp:${PORT}" -sTCP:LISTEN 2>/dev/null || true
}

# If launchd owns the mlx service (KeepAlive), a plain `kill` makes launchd
# respawn the old boot model immediately, which then races the new server
# for :PORT and doubles unified-memory usage. Boot the service out first.
if launchctl print "$LAUNCHD_SERVICE" >/dev/null 2>&1; then
  echo "Stopping launchd service ${LABEL} (KeepAlive would respawn it)..."
  launchctl bootout "$LAUNCHD_SERVICE" 2>/dev/null || true
fi

echo "Stopping existing mlx_lm.server on :${PORT}..."
if [ -f "$PID_FILE" ]; then
  OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
  if [ -n "$OLD_PID" ]; then
    kill "$OLD_PID" 2>/dev/null || true
  fi
fi
# Also clear anything else LISTENing on the port (e.g. a manually started server).
for pid in $(listeners_on_port); do
  kill "$pid" 2>/dev/null || true
done
for _ in $(seq 1 15); do
  if [ -z "$(listeners_on_port)" ]; then
    break
  fi
  sleep 1
done
if [ -n "$(listeners_on_port)" ]; then
  echo "Port :${PORT} still occupied after SIGTERM; escalating to SIGKILL..."
  for pid in $(listeners_on_port); do
    kill -9 "$pid" 2>/dev/null || true
  done
  for _ in $(seq 1 5); do
    if [ -z "$(listeners_on_port)" ]; then
      break
    fi
    sleep 1
  done
  if [ -n "$(listeners_on_port)" ]; then
    echo "✗ Could not free port :${PORT} (remaining PIDs: $(listeners_on_port | tr '\n' ' '))"
    exit 1
  fi
fi

echo "Starting mlx_lm.server on :${PORT} (model: ${MODEL})..."
echo "  prompt-cache-size=${PROMPT_CACHE_SIZE} prompt-concurrency=${PROMPT_CONCURRENCY}"
if command -v mlx_lm.server >/dev/null 2>&1; then
  nohup mlx_lm.server \
    --model "$MODEL" \
    --host 127.0.0.1 \
    --port "$PORT" \
    --prompt-cache-size "$PROMPT_CACHE_SIZE" \
    --prompt-concurrency "$PROMPT_CONCURRENCY" \
    >>"$LOG_FILE" 2>&1 &
else
  nohup python3 -m mlx_lm.server \
    --model "$MODEL" \
    --host 127.0.0.1 \
    --port "$PORT" \
    --prompt-cache-size "$PROMPT_CACHE_SIZE" \
    --prompt-concurrency "$PROMPT_CONCURRENCY" \
    >>"$LOG_FILE" 2>&1 &
fi
echo $! >"$PID_FILE"

# `GET /v1/models` succeeds while weights are still loading (completions then
# fail with 503) and even when the generation thread is dead, so the only
# trustworthy readiness signal is a real generation returning HTTP 200. The
# `model` field keeps the probe valid for server builds that require it.
PROBE_PAYLOAD="$(python3 -c 'import json, sys; print(json.dumps({"model": sys.argv[1], "messages": [{"role": "user", "content": "ping"}], "max_tokens": 1}))' "$MODEL")"
probe_generation() {
  curl -s -o /dev/null -w '%{http_code}' --max-time 30 -X POST \
    "http://127.0.0.1:${PORT}/v1/chat/completions" \
    -H 'Content-Type: application/json' \
    -d "$PROBE_PAYLOAD" \
    2>/dev/null || true
}

echo "Waiting for mlx_lm.server generation readiness..."
READY=0
for _ in $(seq 1 150); do
  if [ "$(probe_generation)" = "200" ]; then
    READY=1
    break
  fi
  if ! kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
    echo ""
    echo "✗ mlx_lm.server exited unexpectedly. Check log: $LOG_FILE"
    tail -n 20 "$LOG_FILE" || true
    exit 1
  fi
  echo -n "."
  sleep 2
done
echo ""

if [ "$READY" -ne 1 ]; then
  echo ""
  echo "✗ mlx_lm.server did not become generation-ready in time (still loading weights or generation thread dead?)."
  echo "  Log: $LOG_FILE"
  tail -n 20 "$LOG_FILE" || true
  # Exit non-zero so start-all.sh / CI does not treat an unready server as
  # success. Model loading beyond the wait budget is possible, but the operator
  # should decide whether to keep waiting, not have the script silently pass.
  exit 2
fi
echo "✓ mlx_lm.server ready on http://127.0.0.1:${PORT} (generation verified)"
if [ -f "$PLIST_FILE" ]; then
  echo "ℹ launchd service ${LABEL} was booted out for this manual run."
  echo "  To hand control back to launchd: launchctl bootstrap \"gui/$(id -u)\" \"$PLIST_FILE\""
fi
