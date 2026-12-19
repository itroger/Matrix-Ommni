#!/usr/bin/env bash
# Restart the native MLX Swift text server (:8080), optionally with a
# different boot model.
#
# The Swift server is single-model: switching models restarts the process with
# `--model <id>`. Readiness is verified with a real one-token generation, not
# just `GET /v1/models`, so `start-all.sh` never hands a turn to weights that
# are still loading.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_common.sh
source "$SCRIPT_DIR/_common.sh"

PORT="${MLX_PORT:-8080}"
MODEL="${1:-${MLX_BOOT_MODEL:-${MLX_DEFAULT_MODEL:-$MATRIX_DEFAULT_MLX_MODEL}}}"
if matrix_model_requires_vlm "$MODEL"; then
  echo "ℹ ${MODEL} requires the MLX Swift VLM server; delegating to restart-vlm.sh"
  exec "$SCRIPT_DIR/restart-vlm.sh" "$MODEL" "${2:-}"
fi
PID_FILE="$LOG_DIR/mlx-lm.pid"
LOG_FILE="$LOG_DIR/mlx-lm.log"
LABEL="com.matrix-agent.mlx-lm"
PLIST_FILE="$HOME/Library/LaunchAgents/${LABEL}.plist"

# If launchd owns the service (KeepAlive), a plain `kill` makes launchd
# respawn the old boot model immediately, which then races the new server
# for :PORT and doubles unified-memory usage. Boot the service out first.
bootout_launchd_service "$LABEL"

echo "Stopping existing MLX server on :${PORT}..."
stop_pid_file "$PID_FILE"
# Also clear anything else LISTENing on the port (e.g. a manually started server).
force_stop_port "$PORT" 15 || {
  echo "✗ Could not free port :${PORT} (remaining PIDs: $(listeners_on_port "$PORT" | tr '\n' ' '))"
  exit 1
}

MLX_SWIFT_BIN="$(resolve_mlx_swift_bin)"
EXTRA_ARGS=()
if [ -n "${MLX_MAX_BODY_BYTES:-}" ]; then
  EXTRA_ARGS+=(--max-body-bytes "$MLX_MAX_BODY_BYTES")
fi
echo "Starting MLX Swift text server on :${PORT} (model: ${MODEL})..."
nohup "$MLX_SWIFT_BIN" text \
  --model "$MODEL" \
  --host "${MLX_HOST:-127.0.0.1}" \
  --port "$PORT" \
  --max-tokens "${MLX_MAX_TOKENS:-8192}" \
  ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"} \
  >>"$LOG_FILE" 2>&1 &
echo $! >"$PID_FILE"

# `GET /v1/models` answers 200 while weights are still loading, so the only
# trustworthy readiness signal is a real generation returning HTTP 200.
PROBE_PAYLOAD="$(printf '{"model":"%s","messages":[{"role":"user","content":"ping"}],"max_tokens":1}' "$MODEL")"
probe_generation() {
  curl -s -o /dev/null -w '%{http_code}' --max-time 30 -X POST \
    "http://127.0.0.1:${PORT}/v1/chat/completions" \
    -H 'Content-Type: application/json' \
    -d "$PROBE_PAYLOAD" \
    2>/dev/null || true
}

echo "Waiting for MLX Swift generation readiness..."
READY=0
for _ in $(seq 1 150); do
  if [ "$(probe_generation)" = "200" ]; then
    READY=1
    break
  fi
  if ! kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
    echo ""
    echo "✗ MLX Swift server exited unexpectedly. Check log: $LOG_FILE"
    tail -n 20 "$LOG_FILE" || true
    exit 1
  fi
  echo -n "."
  sleep 2
done
echo ""

if [ "$READY" -ne 1 ]; then
  echo ""
  echo "✗ MLX Swift server did not become generation-ready in time."
  echo "  Log: $LOG_FILE"
  tail -n 20 "$LOG_FILE" || true
  exit 2
fi
echo "✓ MLX Swift text server ready on http://127.0.0.1:${PORT} (generation verified)"
if [ -f "$PLIST_FILE" ]; then
  echo "ℹ launchd service ${LABEL} was booted out for this manual run."
  echo "  To hand control back to launchd: launchctl bootstrap \"gui/$(id -u)\" \"$PLIST_FILE\""
fi
