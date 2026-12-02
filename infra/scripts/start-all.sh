#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.bun/bin:$HOME/.opencode/bin:$HOME/.local/bin:/opt/homebrew/opt/postgresql@16/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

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
OPENCODE_PORT="${OPENCODE_PORT:-4096}"
SERVER_PORT="${OMNI_PORT:-3000}"
MLX_BOOT_MODEL="${MLX_BOOT_MODEL:-${MLX_FAST_MODEL:-mlx-community/gemma-4-e4b-it-OptiQ-4bit}}"

echo "◈ Matrix Agent — One-Click Stack Startup"

# 1. PostgreSQL 16
if command -v pg_isready >/dev/null 2>&1; then
  if ! pg_isready -q 2>/dev/null; then
    echo "  [0/4] Starting PostgreSQL 16..."
    brew services start postgresql@16 >/dev/null 2>&1 || true
    for _ in $(seq 1 15); do
      pg_isready -q 2>/dev/null && break
      sleep 1
    done
  fi
fi

# 2. Local MLX Server (:8080)
if curl -sf "http://127.0.0.1:${MLX_PORT}/v1/models" >/dev/null 2>&1; then
  echo "  [1/4] mlx_lm.server already running on :${MLX_PORT}"
else
  echo "  [1/4] Starting mlx_lm.server on :${MLX_PORT} (model: ${MLX_BOOT_MODEL})..."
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

# 3. Local OpenCode 2.x Serve (:4096) for Code Mode
if curl -sf "http://127.0.0.1:${OPENCODE_PORT}/api/info" >/dev/null 2>&1; then
  echo "  [2/4] OpenCode 2.x Serve already running on :${OPENCODE_PORT}"
elif command -v opencode >/dev/null 2>&1; then
  echo "  [2/4] Starting OpenCode 2.x Serve on :${OPENCODE_PORT}..."
  nohup opencode serve --hostname 127.0.0.1 --port "$OPENCODE_PORT" \
    >"$LOG_DIR/opencode-serve.log" 2>&1 &
  echo $! >"$LOG_DIR/opencode-serve.pid"

  OC_READY=0
  for _ in $(seq 1 30); do
    if curl -sf "http://127.0.0.1:${OPENCODE_PORT}/api/info" >/dev/null 2>&1; then
      OC_READY=1
      break
    fi
    sleep 0.5
  done
  if [ "$OC_READY" -eq 1 ]; then
    echo "        ✓ OpenCode 2.x Serve ready"
  else
    echo "        ⚠ OpenCode 2.x Serve did not respond on :${OPENCODE_PORT} (Code Mode will fall back to ModelRouter)"
  fi
else
  echo "  [2/4] opencode binary not found; Code Mode will use ModelRouter fallback"
fi

# 4. Dual-Core Agent Server (:3000)
if curl -sf "http://127.0.0.1:${SERVER_PORT}/health" >/dev/null 2>&1; then
  echo "  [3/4] agent-server already running on :${SERVER_PORT}"
else
  echo "  [3/4] Starting agent-server on :${SERVER_PORT}..."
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

# 5. Foreground Full-Screen OpenTUI CLI (inherits real TTY)
echo "  [4/4] Launching Matrix Agent OpenTUI CLI..."
exec bun run --cwd "$ROOT_DIR/ts-stack/apps/cli" dev "$@"
