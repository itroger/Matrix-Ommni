#!/usr/bin/env bash
# Restart the local image-generation service (infra/mlx-imagegen/server.py,
# mlx-vlm / FLUX 3 Image Klein) on :8082.
#
# Companion to restart-mlx.sh: lets the operator restart the image service in
# isolation (e.g. after a Metal OOM or a model/quantization change) without
# touching mlx_lm.server or the rest of the stack. The model loads lazily on
# the first request unless MLX_IMAGE_PRELOAD=1 is set.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_common.sh
source "$SCRIPT_DIR/_common.sh"

PORT="${MLX_IMAGE_PORT:-8082}"
PID_FILE="$LOG_DIR/mlx-imagegen.pid"
LOG_FILE="$LOG_DIR/mlx-imagegen.log"

MATRIX_PYTHON_BIN="$(resolve_matrix_python)"
if ! "$MATRIX_PYTHON_BIN" -c "import mlx_vlm.models.flux3.pipeline" >/dev/null 2>&1; then
  echo "✗ mlx-vlm (with FLUX 3 pipeline) is not installed in $MATRIX_PYTHON_BIN."
  echo "  Install with: uv sync --project $ROOT_DIR/infra --extra imagegen"
  echo "  (Legacy fallback: pip3 install -r $ROOT_DIR/infra/mlx-imagegen/requirements.txt)"
  exit 1
fi

echo "Stopping existing mlx-imagegen on :${PORT}..."
stop_pid_file "$PID_FILE"
force_stop_port "$PORT" 15 || {
  echo "✗ Could not free port :${PORT} (remaining PIDs: $(listeners_on_port "$PORT" | tr '\n' ' '))"
  exit 1
}

echo "Starting mlx-imagegen on :${PORT} (model: ${MLX_IMAGE_MODEL:-mlx-community/flux-3-image-klein-bf16}, pup: ${MLX_IMAGE_PUP_MODEL:-mlx-community/flux-3-image-klein-pup-4bit})..."
nohup "$MATRIX_PYTHON_BIN" "$ROOT_DIR/infra/mlx-imagegen/server.py" >>"$LOG_FILE" 2>&1 &
echo $! >"$PID_FILE"

# The model loads lazily, so /health answers within seconds even though the
# ~20 GB weights are not resident yet.
echo -n "Waiting for mlx-imagegen"
READY=0
for _ in $(seq 1 40); do
  if curl -sf "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
    READY=1
    break
  fi
  if ! kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
    echo ""
    echo "✗ mlx-imagegen exited unexpectedly. Check log: $LOG_FILE"
    tail -n 20 "$LOG_FILE" || true
    exit 1
  fi
  echo -n "."
  sleep 1
done
echo ""

if [ "$READY" -ne 1 ]; then
  echo "✗ mlx-imagegen did not become ready within 40s."
  echo "  Log: $LOG_FILE"
  tail -n 20 "$LOG_FILE" || true
  exit 2
fi

echo "✓ mlx-imagegen ready on http://127.0.0.1:${PORT} (model loads lazily on first request)"
