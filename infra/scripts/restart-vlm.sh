#!/usr/bin/env bash
# Restart the local mlx_vlm.server (vision-language channel, OpenAI-compatible).
#
# Why this exists: `mlx_lm.server` only serves text, so image attachments on
# local models are degraded to text placeholders. `mlx_vlm.server` hosts the
# same gemma weights through a vision-aware OpenAI-compatible endpoint that
# accepts `image_url` parts (including base64 data URLs). Like mlx_lm.server,
# it hosts one model at a time, so switching weights requires a restart.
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

PORT="${MLX_VLM_PORT:-8083}"
MODEL="${1:-${MLX_VLM_MODEL:-mlx-community/gemma-4-12B-it-8bit}}"
PID_FILE="$LOG_DIR/mlx-vlm.pid"
LOG_FILE="$LOG_DIR/mlx-vlm.log"

# Only kill processes LISTENing on the port (same rationale as restart-mlx.sh).
listeners_on_port() {
  lsof -ti "tcp:${PORT}" -sTCP:LISTEN 2>/dev/null || true
}

echo "Stopping existing mlx_vlm.server on :${PORT}..."
if [ -f "$PID_FILE" ]; then
  OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
  if [ -n "$OLD_PID" ]; then
    kill "$OLD_PID" 2>/dev/null || true
  fi
fi
for pid in $(listeners_on_port); do
  kill "$pid" 2>/dev/null || true
done
for _ in $(seq 1 15); do
  if [ -z "$(listeners_on_port)" ]; then
    break
  fi
  sleep 1
done

echo "Starting mlx_vlm.server on :${PORT} (model: ${MODEL})..."
if command -v mlx_vlm.server >/dev/null 2>&1; then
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

echo -n "Waiting for mlx_vlm.server"
READY=0
for _ in $(seq 1 120); do
  if curl -sf "http://127.0.0.1:${PORT}/v1/models" >/dev/null 2>&1; then
    READY=1
    break
  fi
  if ! kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
    echo ""
    echo "✗ mlx_vlm.server exited unexpectedly. Check log: $LOG_FILE"
    tail -n 20 "$LOG_FILE" || true
    exit 1
  fi
  echo -n "."
  sleep 1
done
echo ""

if [ "$READY" -ne 1 ]; then
  echo ""
  echo "✗ mlx_vlm.server did not become ready within 120s (still loading weights?)."
  echo "  Log: $LOG_FILE"
  tail -n 20 "$LOG_FILE" || true
  exit 2
fi

# `GET /v1/models` can succeed while generation is broken, so probe an actual
# text-only completion to confirm the server is usable.
echo -n "Verifying generation..."
RESP="$(curl -s --max-time 60 -X POST "http://127.0.0.1:${PORT}/v1/chat/completions" \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"ping"}],"max_tokens":1}' 2>/dev/null || true)"
if [ -z "$RESP" ]; then
  echo " ✗"
  echo "✗ Generation probe failed; check $LOG_FILE"
  exit 1
fi
echo " ✓"
echo "✓ mlx_vlm.server ready on http://127.0.0.1:${PORT} (model: ${MODEL})"
