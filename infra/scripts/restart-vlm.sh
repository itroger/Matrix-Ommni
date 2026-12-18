#!/usr/bin/env bash
# Restart the native MLX Swift vision-language server (:8083), OpenAI-compatible.
#
# Hosts the local VLM channel (default: FLUX 3 Klein PUP) for image/audio
# attachments and explicitly selected VLM turns. Like the text server it hosts
# one model at a time, so switching weights restarts the process.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_common.sh
source "$SCRIPT_DIR/_common.sh"

PORT="${MLX_VLM_PORT:-8083}"
MODEL="${1:-${MLX_VLM_MODEL:-mlx-community/flux-3-image-klein-pup-4bit}}"
PID_FILE="$LOG_DIR/mlx-vlm.pid"
LOG_FILE="$LOG_DIR/mlx-vlm.log"

echo "Stopping existing MLX Swift VLM server on :${PORT}..."
stop_pid_file "$PID_FILE"
force_stop_port "$PORT" 15 || {
  echo "✗ Could not free port :${PORT} (remaining PIDs: $(listeners_on_port "$PORT" | tr '\n' ' '))"
  exit 1
}

MLX_SWIFT_BIN="$(resolve_mlx_swift_bin)"
EXTRA_ARGS=()
if [ "${2:-}" = "--lazy" ]; then
  EXTRA_ARGS+=(--no-preload)
fi
if [ -n "${MLX_VLM_MAX_BODY_BYTES:-}" ]; then
  EXTRA_ARGS+=(--max-body-bytes "$MLX_VLM_MAX_BODY_BYTES")
fi
echo "Starting MLX Swift VLM server on :${PORT} (model: ${MODEL})..."
nohup "$MLX_SWIFT_BIN" vlm \
  --model "$MODEL" \
  --host "${MLX_VLM_HOST:-127.0.0.1}" \
  --port "$PORT" \
  --max-tokens "${MLX_VLM_MAX_TOKENS:-8192}" \
  ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"} \
  >>"$LOG_FILE" 2>&1 &
echo $! >"$PID_FILE"

# The full stack starts text warm. Keep vision cold until its queue slot.
if [ "${2:-}" = "--lazy" ]; then
  for _ in $(seq 1 60); do
    if curl -sf --max-time 2 "http://127.0.0.1:${PORT}/health" | grep -q '"engine":"mlx-swift"'; then
      exit 0
    fi
    kill -0 "$(cat "$PID_FILE")" 2>/dev/null || exit 1
    sleep 1
  done
  exit 2
fi

# `GET /v1/models` answers 200 even while weights are loading, so readiness is
# verified with a real one-token generation returning HTTP 200.
PROBE_PAYLOAD="$(printf '{"model":"%s","messages":[{"role":"user","content":"ping"}],"max_tokens":1}' "$MODEL")"
probe_generation() {
  curl -s -o /dev/null -w '%{http_code}' --max-time 60 -X POST \
    "http://127.0.0.1:${PORT}/v1/chat/completions" \
    -H 'Content-Type: application/json' \
    -d "$PROBE_PAYLOAD" \
    2>/dev/null || true
}

echo "Waiting for MLX Swift VLM generation readiness..."
READY=0
for _ in $(seq 1 150); do
  if [ "$(probe_generation)" = "200" ]; then
    READY=1
    break
  fi
  if ! kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
    echo "✗ MLX Swift VLM server exited unexpectedly. Check log: $LOG_FILE"
    tail -n 20 "$LOG_FILE" || true
    exit 1
  fi
  sleep 2
done

if [ "$READY" -ne 1 ]; then
  echo ""
  echo "✗ MLX Swift VLM server did not become generation-ready in time."
  echo "  Log: $LOG_FILE"
  tail -n 20 "$LOG_FILE" || true
  exit 2
fi
echo "✓ MLX Swift VLM server ready on http://127.0.0.1:${PORT} (model: ${MODEL}, generation verified)"
