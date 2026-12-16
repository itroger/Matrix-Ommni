#!/usr/bin/env bash
# Restart the local mlx_lm.server, optionally with a different boot model.
#
# Why this exists: `mlx_lm.server` keeps answering `GET /v1/models` even after
# its generation thread dies from a Metal OOM ("generation thread died"). The
# process looks healthy but every chat request returns 404, so the app needs
# an explicit restart. This script also applies conservative memory guards so
# concurrent prompts are less likely to trigger the OOM in the first place.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_common.sh
source "$SCRIPT_DIR/_common.sh"

PORT="${MLX_PORT:-8080}"
MODEL="${1:-${MLX_BOOT_MODEL:-$MATRIX_DEFAULT_MLX_MODEL}}"
PROMPT_CACHE_SIZE="${MLX_PROMPT_CACHE_SIZE:-4}"
PROMPT_CONCURRENCY="${MLX_PROMPT_CONCURRENCY:-1}"
PID_FILE="$LOG_DIR/mlx-lm.pid"
LOG_FILE="$LOG_DIR/mlx-lm.log"
LABEL="com.matrix-agent.mlx-lm"
PLIST_FILE="$HOME/Library/LaunchAgents/${LABEL}.plist"

# If launchd owns the mlx service (KeepAlive), a plain `kill` makes launchd
# respawn the old boot model immediately, which then races the new server
# for :PORT and doubles unified-memory usage. Boot the service out first.
bootout_launchd_service "$LABEL"

echo "Stopping existing mlx_lm.server on :${PORT}..."
stop_pid_file "$PID_FILE"
# Also clear anything else LISTENing on the port (e.g. a manually started server).
force_stop_port "$PORT" 15 || {
  echo "✗ Could not free port :${PORT} (remaining PIDs: $(listeners_on_port "$PORT" | tr '\n' ' '))"
  exit 1
}

MATRIX_PYTHON_BIN="$(resolve_matrix_python)"
echo "Starting mlx_lm.server on :${PORT} (model: ${MODEL})..."
echo "  prompt-cache-size=${PROMPT_CACHE_SIZE} prompt-concurrency=${PROMPT_CONCURRENCY}"
if [ -x "$ROOT_DIR/infra/.venv/bin/mlx_lm.server" ]; then
  nohup "$ROOT_DIR/infra/.venv/bin/mlx_lm.server" \
    --model "$MODEL" \
    --host 127.0.0.1 \
    --port "$PORT" \
    --prompt-cache-size "$PROMPT_CACHE_SIZE" \
    --prompt-concurrency "$PROMPT_CONCURRENCY" \
    >>"$LOG_FILE" 2>&1 &
elif "$MATRIX_PYTHON_BIN" -c "import mlx_lm" >/dev/null 2>&1; then
  nohup "$MATRIX_PYTHON_BIN" -m mlx_lm.server \
    --model "$MODEL" \
    --host 127.0.0.1 \
    --port "$PORT" \
    --prompt-cache-size "$PROMPT_CACHE_SIZE" \
    --prompt-concurrency "$PROMPT_CONCURRENCY" \
    >>"$LOG_FILE" 2>&1 &
elif command -v mlx_lm.server >/dev/null 2>&1; then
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
