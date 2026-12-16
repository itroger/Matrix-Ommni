#!/usr/bin/env bash
# Restart the native MLX Swift embeddings server (:8081).
#
# EmbeddingGemma-2 outputs 2304-dim normalized vectors, matching the pgvector
# schema. Weights load asynchronously in the background after /health responds
# (POST /unload releases them on demand).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_common.sh
source "$SCRIPT_DIR/_common.sh"

PORT="${MLX_EMBEDDING_PORT:-8081}"
MODEL="${1:-${MLX_EMBEDDING_MODEL:-mlx-community/embeddinggemma-2-8bit}}"
PID_FILE="$LOG_DIR/mlx-embeddings.pid"
LOG_FILE="$LOG_DIR/mlx-embeddings.log"

echo "Stopping existing MLX Swift embeddings server on :${PORT}..."
stop_pid_file "$PID_FILE"
force_stop_port "$PORT" 15 || {
  echo "✗ Could not free port :${PORT} (remaining PIDs: $(listeners_on_port "$PORT" | tr '\n' ' '))"
  exit 1
}

MLX_SWIFT_BIN="$(resolve_mlx_swift_bin)"
DIMENSIONS="${MLX_EMBEDDING_DIMENSIONS:-${EMBEDDING_DIMENSIONS:-2304}}"
EXTRA_ARGS=()
if [ -n "${MLX_EMBEDDING_MAX_BODY_BYTES:-}" ]; then
  EXTRA_ARGS+=(--max-body-bytes "$MLX_EMBEDDING_MAX_BODY_BYTES")
fi
echo "Starting MLX Swift embeddings server on :${PORT} (model: ${MODEL}, dims: ${DIMENSIONS})..."
nohup "$MLX_SWIFT_BIN" embeddings \
  --model "$MODEL" \
  --host "${MLX_EMBEDDING_HOST:-127.0.0.1}" \
  --port "$PORT" \
  --max-length "${MLX_EMBEDDING_MAX_LENGTH:-512}" \
  --dimensions "$DIMENSIONS" \
  ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"} \
  >>"$LOG_FILE" 2>&1 &
echo $! >"$PID_FILE"

echo -n "Waiting for MLX Swift embeddings"
READY=0
for _ in $(seq 1 60); do
  if curl -sf "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
    READY=1
    break
  fi
  if ! kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
    echo ""
    echo "✗ MLX Swift embeddings server exited unexpectedly. Check log: $LOG_FILE"
    tail -n 20 "$LOG_FILE" || true
    exit 1
  fi
  echo -n "."
  sleep 0.5
done
echo ""

if [ "$READY" -ne 1 ]; then
  echo "✗ MLX Swift embeddings server did not become ready in time."
  echo "  Log: $LOG_FILE"
  tail -n 20 "$LOG_FILE" || true
  exit 2
fi
echo "✓ MLX Swift embeddings server ready on http://127.0.0.1:${PORT} (weights load lazily on first request)"
