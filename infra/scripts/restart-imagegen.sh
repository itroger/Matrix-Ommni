#!/usr/bin/env bash
# Restart the local image-generation service (infra/mlx-imagegen/server.py,
# mlx-vlm / FLUX 3 Image Klein) on :8082.
#
# Companion to restart-mlx.sh: lets the operator restart the image service in
# isolation (e.g. after a Metal OOM or a model/quantization change) without
# touching mlx_lm.server or the rest of the stack. The model loads lazily on
# the first request unless MLX_IMAGE_PRELOAD=1 is set.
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

PORT="${MLX_IMAGE_PORT:-8082}"
PID_FILE="$LOG_DIR/mlx-imagegen.pid"
LOG_FILE="$LOG_DIR/mlx-imagegen.log"

if ! python3 -c "import mlx_vlm.models.flux3.pipeline" >/dev/null 2>&1; then
  echo "✗ mlx-vlm (with FLUX 3 pipeline) is not installed in the current python3."
  echo "  Install with: pip3 install -r $ROOT_DIR/infra/mlx-imagegen/requirements.txt"
  exit 1
fi

# Only kill processes LISTENing on the port; clients holding established
# connections (browser tabs, curl) must survive (same rationale as
# restart-mlx.sh).
listeners_on_port() {
  lsof -ti "tcp:${PORT}" -sTCP:LISTEN 2>/dev/null || true
}

echo "Stopping existing mlx-imagegen on :${PORT}..."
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

echo "Starting mlx-imagegen on :${PORT} (model: ${MLX_IMAGE_MODEL:-mlx-community/flux-3-image-klein-bf16}, pup: ${MLX_IMAGE_PUP_MODEL:-mlx-community/flux-3-image-klein-pup-4bit})..."
nohup python3 "$ROOT_DIR/infra/mlx-imagegen/server.py" >>"$LOG_FILE" 2>&1 &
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
