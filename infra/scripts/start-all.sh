#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.bun/bin:/opt/homebrew/opt/postgresql@16/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
LOG_DIR="$HOME/Library/Logs/matrix-agent"
mkdir -p "$LOG_DIR"

# Load .env if present
if [ -f "$ROOT_DIR/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  source "$ROOT_DIR/.env"
  set +a
fi

MLX_PORT="${MLX_PORT:-8080}"
SERVER_PORT="${OMNI_PORT:-3000}"
MLX_BOOT_MODEL="${MLX_BOOT_MODEL:-${MLX_FAST_MODEL:-mlx-community/gemma-4-e4b-it-OptiQ-4bit}}"

echo "◈ Matrix Agent — One-Click Stack Startup"

# 1. PostgreSQL 16
if command -v pg_isready >/dev/null 2>&1; then
  if ! pg_isready -q 2>/dev/null; then
    echo "  [1/3] Starting PostgreSQL 16..."
    brew services start postgresql@16 >/dev/null 2>&1 || true
    for _ in $(seq 1 15); do
      pg_isready -q 2>/dev/null && break
      sleep 1
    done
  fi
fi

# 2. Local MLX Server (:8080)
if curl -sf "http://127.0.0.1:${MLX_PORT}/v1/models" >/dev/null 2>&1; then
  echo "  [1/3] mlx_lm.server already running on :${MLX_PORT}"
else
  echo "  [1/3] Starting mlx_lm.server on :${MLX_PORT} (model: ${MLX_BOOT_MODEL})..."
  if command -v mlx_lm.server >/dev/null 2>&1; then
    nohup mlx_lm.server --model "$MLX_BOOT_MODEL" --host 127.0.0.1 --port "$MLX_PORT" \
      >"$LOG_DIR/mlx-lm.log" 2>&1 &
  else
    nohup python3 -m mlx_lm.server --model "$MLX_BOOT_MODEL" --host 127.0.0.1 --port "$MLX_PORT" \
      >"$LOG_DIR/mlx-lm.log" 2>&1 &
  fi
  echo $! >"$LOG_DIR/mlx-lm.pid"

  echo -n "        Waiting for mlx_lm.server"
  MLX_READY=0
  for _ in $(seq 1 90); do
    if curl -sf "http://127.0.0.1:${MLX_PORT}/v1/models" >/dev/null 2>&1; then
      MLX_READY=1
      break
    fi
    if ! kill -0 "$(cat "$LOG_DIR/mlx-lm.pid")" 2>/dev/null; then
      echo ""
      echo "✗ mlx_lm.server exited unexpectedly. Check log: $LOG_DIR/mlx-lm.log"
      tail -n 20 "$LOG_DIR/mlx-lm.log" || true
      exit 1
    fi
    echo -n "."
    sleep 1
  done
  echo ""
  if [ "$MLX_READY" -eq 1 ]; then
    echo "        ✓ mlx_lm.server ready"
  else
    echo "        ⚠ mlx_lm.server is still loading model weights in background ($LOG_DIR/mlx-lm.log)"
  fi
fi

# 3. Dual-Core Agent Server (:3000)
if curl -sf "http://127.0.0.1:${SERVER_PORT}/health" >/dev/null 2>&1; then
  echo "  [2/3] agent-server already running on :${SERVER_PORT}"
else
  echo "  [2/3] Starting agent-server on :${SERVER_PORT}..."
  nohup bun run --cwd "$ROOT_DIR/ts-stack/packages/agent-server" start \
    >"$LOG_DIR/agent-server.log" 2>&1 &
  echo $! >"$LOG_DIR/agent-server.pid"

  for _ in $(seq 1 30); do
    if curl -sf "http://127.0.0.1:${SERVER_PORT}/health" >/dev/null 2>&1; then
      break
    fi
    sleep 0.5
  done
  echo "        ✓ agent-server ready"
fi

# 4. Foreground Full-Screen OpenTUI CLI (inherits real TTY)
echo "  [3/3] Launching Matrix Agent OpenTUI CLI..."
exec bun run --cwd "$ROOT_DIR/ts-stack/apps/cli" dev "$@"
