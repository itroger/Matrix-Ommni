#!/usr/bin/env bash
# Restart the local mlx_vlm.server (vision-language channel, OpenAI-compatible).
#
# Why this exists: `mlx_lm.server` only serves text, so image attachments on
# local models are degraded to text placeholders. `mlx_vlm.server` hosts the
# same gemma weights through a vision-aware OpenAI-compatible endpoint that
# accepts `image_url` parts (including base64 data URLs). Like mlx_lm.server,
# it hosts one model at a time, so switching weights requires a restart.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_common.sh
source "$SCRIPT_DIR/_common.sh"

PORT="${MLX_VLM_PORT:-8083}"
MODEL="${1:-${MLX_VLM_MODEL:-mlx-community/flux-3-image-klein-pup-4bit}}"
PID_FILE="$LOG_DIR/mlx-vlm.pid"
LOG_FILE="$LOG_DIR/mlx-vlm.log"

echo "Stopping existing mlx_vlm.server on :${PORT}..."
stop_pid_file "$PID_FILE"
force_stop_port "$PORT" 15 || {
  echo "✗ Could not free port :${PORT} (remaining PIDs: $(listeners_on_port "$PORT" | tr '\n' ' '))"
  exit 1
}

MATRIX_PYTHON_BIN="$(resolve_matrix_python)"
echo "Starting mlx_vlm.server on :${PORT} (model: ${MODEL})..."
if [ -x "$ROOT_DIR/infra/.venv/bin/mlx_vlm.server" ]; then
  nohup "$ROOT_DIR/infra/.venv/bin/mlx_vlm.server" \
    --model "$MODEL" \
    --host 127.0.0.1 \
    --port "$PORT" \
    >>"$LOG_FILE" 2>&1 &
elif "$MATRIX_PYTHON_BIN" -c "import mlx_vlm" >/dev/null 2>&1; then
  nohup "$MATRIX_PYTHON_BIN" -m mlx_vlm.server \
    --model "$MODEL" \
    --host 127.0.0.1 \
    --port "$PORT" \
    >>"$LOG_FILE" 2>&1 &
elif command -v mlx_vlm.server >/dev/null 2>&1; then
  nohup mlx_vlm.server \
    --model "$MODEL" \
    --host 127.0.0.1 \
    --port "$PORT" \
    >>"$LOG_FILE" 2>&1 &
else
  nohup python3 -m mlx_vlm.server \
    --model "$MODEL" \
    --host 127.0.0.1 \
    --port "$PORT" \
    >>"$LOG_FILE" 2>&1 &
fi
echo $! >"$PID_FILE"

# `GET /v1/models` answers 200 even while weights are still loading and chat
# completions fail with 503, so the only trustworthy readiness signal is a real
# generation returning HTTP 200. The `model` field is required by the server's
# request schema (a probe without it is rejected with 422).
PROBE_PAYLOAD="$(python3 -c 'import json, sys; print(json.dumps({"model": sys.argv[1], "messages": [{"role": "user", "content": "ping"}], "max_tokens": 1}))' "$MODEL")"
probe_generation() {
  curl -s -o /dev/null -w '%{http_code}' --max-time 60 -X POST \
    "http://127.0.0.1:${PORT}/v1/chat/completions" \
    -H 'Content-Type: application/json' \
    -d "$PROBE_PAYLOAD" \
    2>/dev/null || true
}

echo "Waiting for mlx_vlm.server generation readiness..."
READY=0
for _ in $(seq 1 150); do
  if [ "$(probe_generation)" = "200" ]; then
    READY=1
    break
  fi
  if ! kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
    echo "✗ mlx_vlm.server exited unexpectedly. Check log: $LOG_FILE"
    tail -n 20 "$LOG_FILE" || true
    exit 1
  fi
  sleep 2
done

if [ "$READY" -ne 1 ]; then
  echo ""
  echo "✗ mlx_vlm.server did not become generation-ready in time (still loading weights?)."
  echo "  Log: $LOG_FILE"
  tail -n 20 "$LOG_FILE" || true
  exit 2
fi
echo "✓ mlx_vlm.server ready on http://127.0.0.1:${PORT} (model: ${MODEL}, generation verified)"
