#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.bun/bin:$HOME/.opencode/bin:$HOME/.local/bin:/opt/homebrew/opt/postgresql@16/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
LOG_DIR="$HOME/Library/Logs/matrix-agent"
mkdir -p "$LOG_DIR"

MAC_APP_DIR="$ROOT_DIR/apple-stack/macOS-App"
MAC_APP_BUNDLE="$MAC_APP_DIR/dist/Matrix Agent.app"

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
WEB_PORT="${WEB_PORT:-3001}"
MLX_BOOT_MODEL="${MLX_BOOT_MODEL:-${MLX_DEFAULT_MODEL:-mlx-community/gemma-4-12B-it-8bit}}"
MLX_EMBEDDING_PORT="${MLX_EMBEDDING_PORT:-8081}"
MLX_EMBEDDING_MODEL="${MLX_EMBEDDING_MODEL:-mlx-community/embeddinggemma-2-8bit}"

# Set MATRIX_SKIP_WEB=1 to leave the web workbench down,
# MATRIX_SKIP_CLI=1 to leave the terminal CLI closed (backend + web + macOS only),
# MATRIX_SKIP_MACOS=1 to leave the macOS app closed,
# MATRIX_OPEN_WEB=0 to keep the browser closed after startup,
# MATRIX_MACOS_REBUILD=1 to force a fresh release build of the macOS app.
# The agent-server and web workbench are always restarted from current source
# (bun executes src/ directly, so every start is the latest code); the macOS
# app is rebuilt whenever any Swift/webview source is newer than the bundle,
# and a running instance is quit first so the fresh build is actually loaded.
SKIP_WEB="${MATRIX_SKIP_WEB:-0}"
SKIP_CLI="${MATRIX_SKIP_CLI:-0}"
SKIP_MACOS="${MATRIX_SKIP_MACOS:-0}"
OPEN_WEB="${MATRIX_OPEN_WEB:-1}"
MACOS_REBUILD="${MATRIX_MACOS_REBUILD:-0}"

# OpenCode 2.5.1 requires auth, so a running server may answer 401 instead of 200.
opencode_ready() {
  local status
  status="$(curl -s -o /dev/null -w '%{http_code}' \
    "http://127.0.0.1:${OPENCODE_PORT}/api/info" 2>/dev/null || true)"
  [ "$status" = "200" ] || [ "$status" = "401" ]
}

# Kill any process listening on a local port so a fresh instance started from
# current source can bind it. `-sTCP:LISTEN` avoids killing apps/clients that
# only hold client connections to the port.
stop_port_listener() {
  local port="$1"
  lsof -ti "tcp:${port}" -sTCP:LISTEN 2>/dev/null | xargs kill 2>/dev/null || true
}

# Wait until a local port is free (bounded), so a restart never races the old
# process still releasing the listener.
wait_port_free() {
  local port="$1"
  local tries="${2:-20}"
  for _ in $(seq 1 "$tries"); do
    if ! lsof -ti "tcp:${port}" -sTCP:LISTEN >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.5
  done
  return 1
}

echo "◈ Matrix Agent — One-Click Stack Startup (CLI + Web + macOS)"

# 1. PostgreSQL 16
if command -v pg_isready >/dev/null 2>&1; then
  if ! pg_isready -q 2>/dev/null; then
    echo "  [0/6] Starting PostgreSQL 16..."
    brew services start postgresql@16 >/dev/null 2>&1 || true
    for _ in $(seq 1 15); do
      pg_isready -q 2>/dev/null && break
      sleep 1
    done
  fi
fi

# 2. Local MLX Server (:8080)
# `GET /v1/models` keeps returning 200 after the generation thread dies from a
# Metal OOM ("generation thread died"), so verify with a tiny completion before
# trusting an existing server; otherwise restart it with memory guards.
mlx_alive() {
  curl -sf "http://127.0.0.1:${MLX_PORT}/v1/models" >/dev/null 2>&1
}
mlx_generation_ok() {
  local resp
  resp="$(curl -s --max-time 30 -X POST "http://127.0.0.1:${MLX_PORT}/v1/chat/completions" \
    -H 'Content-Type: application/json' \
    -d '{"messages":[{"role":"user","content":"ping"}],"max_tokens":1}' 2>/dev/null || true)"
  if [ -z "$resp" ]; then
    return 1
  fi
  if [[ "$resp" == *"generation thread died"* ]]; then
    return 1
  fi
  return 0
}
if mlx_alive && mlx_generation_ok; then
  echo "  [1/6] mlx_lm.server already running on :${MLX_PORT}"
else
  echo "  [1/6] Starting mlx_lm.server on :${MLX_PORT} (model: ${MLX_BOOT_MODEL})..."
  "$SCRIPT_DIR/restart-mlx.sh" "${MLX_BOOT_MODEL}"
fi

# 2.5 Local MLX Embeddings Server (:8081, mlx-embeddings)
if curl -sf "http://127.0.0.1:${MLX_EMBEDDING_PORT}/health" >/dev/null 2>&1; then
  echo "        ✓ mlx-embeddings already running on :${MLX_EMBEDDING_PORT}"
elif python3 -c "import mlx_embeddings" >/dev/null 2>&1; then
  echo "        Starting mlx-embeddings on :${MLX_EMBEDDING_PORT} (model: ${MLX_EMBEDDING_MODEL})..."
  MLX_EMBEDDING_MODEL="$MLX_EMBEDDING_MODEL" MLX_EMBEDDING_PORT="$MLX_EMBEDDING_PORT" \
    nohup python3 "$ROOT_DIR/infra/mlx-embeddings/server.py" \
    >"$LOG_DIR/mlx-embeddings.log" 2>&1 &
  echo $! >"$LOG_DIR/mlx-embeddings.pid"

  EMB_READY=0
  for _ in $(seq 1 40); do
    if curl -sf "http://127.0.0.1:${MLX_EMBEDDING_PORT}/health" >/dev/null 2>&1; then
      EMB_READY=1
      break
    fi
    sleep 0.5
  done
  if [ "$EMB_READY" -eq 1 ]; then
    echo "        ✓ mlx-embeddings ready"
  else
    echo "        ⚠ mlx-embeddings did not respond on :${MLX_EMBEDDING_PORT} ($LOG_DIR/mlx-embeddings.log)"
  fi
else
  echo "        ⚠ mlx-embeddings not installed; embeddings fall back to local hash (pip3 install mlx-embeddings)"
fi

# 2.6 Local MLX Image Generation (:8082, mlx-vlm / FLUX 3 Image Klein)
# Heavy service (~20 GB weights, lazy model load). Skipped unless mlx-vlm with
# FLUX 3 pipeline support is installed; the image.generate/image.edit MCP tools
# then report the service as unreachable instead of silently hanging.
if curl -sf "http://127.0.0.1:${MLX_IMAGE_PORT:-8082}/health" >/dev/null 2>&1; then
  echo "        ✓ mlx-imagegen already running on :${MLX_IMAGE_PORT:-8082}"
elif python3 -c "import mlx_vlm.models.flux3.pipeline" >/dev/null 2>&1; then
  echo "        Starting mlx-imagegen on :${MLX_IMAGE_PORT:-8082} (model: ${MLX_IMAGE_MODEL:-mlx-community/flux-3-image-klein-bf16})..."
  if bash "$SCRIPT_DIR/restart-imagegen.sh" >/dev/null 2>&1; then
    echo "        ✓ mlx-imagegen ready (model loads lazily on first request)"
  else
    echo "        ⚠ mlx-imagegen did not respond on :${MLX_IMAGE_PORT:-8082} ($LOG_DIR/mlx-imagegen.log)"
  fi
else
  echo "        ⚠ mlx-imagegen not installed; image tools disabled (pip3 install -r $ROOT_DIR/infra/mlx-imagegen/requirements.txt)"
fi

# 2.7 Local MLX Vision Server (:8083, mlx-vlm)
# Serves the vision-language channel for local image inputs. `mlx_lm.server`
# is text-only, so image attachments need this OpenAI-compatible server that
# accepts `image_url` parts. Skipped unless mlx-vlm is installed; the chat
# engine then keeps degrading images to text placeholders.
MLX_VLM_PORT="${MLX_VLM_PORT:-8083}"
MLX_VLM_MODEL="${MLX_VLM_MODEL:-mlx-community/flux-3-image-klein-pup-4bit}"
if curl -sf "http://127.0.0.1:${MLX_VLM_PORT}/v1/models" >/dev/null 2>&1; then
  echo "        ✓ mlx_vlm.server already running on :${MLX_VLM_PORT}"
elif python3 -c "import mlx_vlm" >/dev/null 2>&1; then
  echo "        Starting mlx_vlm.server on :${MLX_VLM_PORT} (model: ${MLX_VLM_MODEL})..."
  if bash "$SCRIPT_DIR/restart-vlm.sh" "$MLX_VLM_MODEL" >/dev/null 2>&1; then
    echo "        ✓ mlx-vlm ready (local image input enabled)"
  else
    echo "        ⚠ mlx-vlm did not respond on :${MLX_VLM_PORT} ($LOG_DIR/mlx-vlm.log)"
  fi
else
  echo "        ⚠ mlx-vlm not installed; local models stay text-only (pip3 install mlx-vlm)"
fi

# 3. Local OpenCode 2.x Serve (:4096) for Code Mode
# OpenCode 2.5+ enforces HTTP Basic Auth on every API call. Launching with
# `--service` writes `$XDG_STATE_HOME/opencode/service.json` (default
# `~/.local/state/opencode/service.json`) so `@opencode/client` `Service.discover()`
# can automatically read the Basic Auth password. If an existing `:4096` process
# answers 401 without a service registration (and no OPENCODE_SERVER_PASSWORD is
# configured), restart it with `--service` so Code Mode `/`, `@`, and turns work.
OPENCODE_SERVICE_FILE="${XDG_STATE_HOME:-$HOME/.local/state}/opencode/service.json"
opencode_needs_service_restart() {
  [ -n "${OPENCODE_SERVER_PASSWORD:-}" ] && return 1
  local status
  status="$(curl -s -o /dev/null -w '%{http_code}' \
    "http://127.0.0.1:${OPENCODE_PORT}/api/info" 2>/dev/null || true)"
  [ "$status" = "401" ] && [ ! -s "$OPENCODE_SERVICE_FILE" ]
}

if opencode_ready && ! opencode_needs_service_restart; then
  echo "  [2/6] OpenCode 2.x Serve already running on :${OPENCODE_PORT}"
elif command -v opencode >/dev/null 2>&1; then
  if opencode_needs_service_restart; then
    echo "  [2/6] Restarting OpenCode 2.x Serve on :${OPENCODE_PORT} with --service (enables auth discovery)..."
    stop_port_listener "$OPENCODE_PORT"
    wait_port_free "$OPENCODE_PORT" || true
  else
    echo "  [2/6] Starting OpenCode 2.x Serve on :${OPENCODE_PORT}..."
  fi
  nohup opencode serve --service --hostname 127.0.0.1 --port "$OPENCODE_PORT" \
    >"$LOG_DIR/opencode-serve.log" 2>&1 &
  echo $! >"$LOG_DIR/opencode-serve.pid"

  OC_READY=0
  for _ in $(seq 1 30); do
    if opencode_ready; then
      OC_READY=1
      break
    fi
    sleep 0.5
  done
  if [ "$OC_READY" -eq 1 ]; then
    echo "        ✓ OpenCode 2.x Serve ready"
  else
    echo "        ⚠ OpenCode 2.x Serve did not respond on :${OPENCODE_PORT} (Code Mode unavailable until it starts)"
  fi
else
  echo "  [2/6] opencode binary not found; Code Mode is unavailable (no built-in fallback)"
fi

# 4. Dual-Core Agent Server (:3000)
# Always restart from current source so the running process never serves code
# from a previous session: bun executes src/ directly, so a fresh start is the
# latest code. Reusing a live listener (or a launchd KeepAlive respawn) would
# silently keep stale code around.
launchctl bootout "gui/$(id -u)/com.matrix-agent.server" >/dev/null 2>&1 || true
if [ -f "$LOG_DIR/agent-server.pid" ]; then
  kill "$(cat "$LOG_DIR/agent-server.pid")" 2>/dev/null || true
  rm -f "$LOG_DIR/agent-server.pid"
fi
stop_port_listener "$SERVER_PORT"
if wait_port_free "$SERVER_PORT"; then
  echo "  [3/6] Starting agent-server on :${SERVER_PORT} (latest code)..."
  nohup bun run --cwd "$ROOT_DIR/ts-stack/packages/agent-server" start \
    >"$LOG_DIR/agent-server.log" 2>&1 &
  echo $! >"$LOG_DIR/agent-server.pid"

  SERVER_READY=0
  for _ in $(seq 1 30); do
    if curl -sf "http://127.0.0.1:${SERVER_PORT}/health" >/dev/null 2>&1; then
      SERVER_READY=1
      break
    fi
    sleep 0.5
  done
  if [ "$SERVER_READY" -eq 1 ]; then
    echo "        ✓ agent-server ready"
  else
    echo "        ✗ agent-server did not become ready on :${SERVER_PORT} ($LOG_DIR/agent-server.log)"
    tail -n 20 "$LOG_DIR/agent-server.log" || true
    exit 1
  fi
else
  echo "  [3/6] ⚠ port ${SERVER_PORT} still held by an old process; leaving it as-is"
fi

# Propagate the local API token to clients started by this script. A real
# OMNI_AUTH_TOKEN is mirrored into the Keychain so native apps (which read it
# via Security framework / `security`) stay in sync; otherwise reuse the
# server-generated token. The legacy auth-token file under ~/Library/Logs is
# migrated once and removed — that directory is swept by sysdiagnose and log
# cleanup tooling and must not hold secrets.
KEYCHAIN_SERVICE="com.matrix-agent.server"
KEYCHAIN_ACCOUNT="local-api-token"
store_keychain_token() {
  local token="$1"
  token="${token//$'\r'/}"
  token="${token//$'\n'/}"
  local escaped="${token//\\/\\\\}"
  escaped="${escaped//\"/\\\"}"
  printf 'add-generic-password -U -s "%s" -a "%s" -w "%s"\n' \
    "$KEYCHAIN_SERVICE" "$KEYCHAIN_ACCOUNT" "$escaped" \
    | security -i -q >/dev/null 2>&1 || true
}
if [ -n "${OMNI_AUTH_TOKEN:-}" ] && [ "${OMNI_AUTH_TOKEN}" != "change-me-in-tailscale-or-local" ]; then
  store_keychain_token "$OMNI_AUTH_TOKEN"
  # NOTE: never export this as NEXT_PUBLIC_* — Next.js inlines those into the
  # unauthenticated browser bundle. The web UI fetches it server-side via the
  # loopback-only /api/local-token route instead.
else
  OMNI_AUTH_TOKEN="$(security find-generic-password -s "$KEYCHAIN_SERVICE" -a "$KEYCHAIN_ACCOUNT" -w 2>/dev/null | tr -d '[:space:]' || true)"
  if [ -z "$OMNI_AUTH_TOKEN" ] && [ -f "$LOG_DIR/auth-token" ]; then
    OMNI_AUTH_TOKEN="$(tr -d '[:space:]' < "$LOG_DIR/auth-token")"
    if [ -n "$OMNI_AUTH_TOKEN" ]; then
      store_keychain_token "$OMNI_AUTH_TOKEN"
      rm -f "$LOG_DIR/auth-token"
    fi
  fi
  if [ -n "$OMNI_AUTH_TOKEN" ]; then
    export OMNI_AUTH_TOKEN
  fi
fi

# 5. Web Workbench (Next.js :3001)
if [ "$SKIP_WEB" = "1" ]; then
  echo "  [4/6] Web workbench skipped (MATRIX_SKIP_WEB=1)"
else
  # Always restart the dev server from current source: `next dev` compiles at
  # startup, so a fresh process is guaranteed to serve the latest code instead
  # of reusing a session-old listener.
  if [ -f "$LOG_DIR/web.pid" ]; then
    kill "$(cat "$LOG_DIR/web.pid")" 2>/dev/null || true
    rm -f "$LOG_DIR/web.pid"
  fi
  stop_port_listener "$WEB_PORT"
  wait_port_free "$WEB_PORT" || true
  echo "  [4/6] Starting web workbench on :${WEB_PORT} (latest code)..."
  # Bind to loopback only: binding 0.0.0.0 would expose the workbench (and any
  # token it holds) to every device on the LAN.
  nohup bun run --cwd "$ROOT_DIR/ts-stack/apps/web" dev -- --port "$WEB_PORT" --hostname 127.0.0.1 \
    >"$LOG_DIR/web.log" 2>&1 &
  echo $! >"$LOG_DIR/web.pid"
  echo "$WEB_PORT" >"$LOG_DIR/web.port"

  echo -n "        Waiting for web workbench"
  WEB_READY=0
  for _ in $(seq 1 240); do
    if curl -sf "http://127.0.0.1:${WEB_PORT}" >/dev/null 2>&1; then
      WEB_READY=1
      break
    fi
    echo -n "."
    sleep 0.5
  done
  echo ""
  if [ "$WEB_READY" -eq 1 ]; then
    LISTENER_PID="$(lsof -ti "tcp:${WEB_PORT}" -sTCP:LISTEN 2>/dev/null | head -n 1 || true)"
    if [ -n "$LISTENER_PID" ]; then
      echo "$LISTENER_PID" >"$LOG_DIR/web.pid"
    fi
    echo "        ✓ web workbench ready → http://localhost:${WEB_PORT}"
  else
    echo "        ⚠ web workbench is still compiling in background ($LOG_DIR/web.log)"
  fi
fi

# Open the web workbench in the default browser once the stack is up.
WEB_URL="http://localhost:${WEB_PORT}"
if [ "$SKIP_WEB" != "1" ] && [ "$OPEN_WEB" = "1" ]; then
  if command -v open >/dev/null 2>&1; then
    open "$WEB_URL" >/dev/null 2>&1 || true
    echo "        ↗ opening ${WEB_URL} in your browser"
  elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$WEB_URL" >/dev/null 2>&1 || true
    echo "        ↗ opening ${WEB_URL} in your browser"
  fi
fi

# 6. macOS Native App (build/pack on demand, then launch)
if [ "$SKIP_MACOS" = "1" ]; then
  echo "  [5/6] macOS app skipped (MATRIX_SKIP_MACOS=1)"
else
  echo "  [5/6] Preparing macOS app..."
  NEED_MACOS_BUILD=0
  MACOS_READY=0

  if [ ! -d "$MAC_APP_BUNDLE" ]; then
    NEED_MACOS_BUILD=1
  elif [ "$MACOS_REBUILD" = "1" ]; then
    NEED_MACOS_BUILD=1
  elif find \
    "$MAC_APP_DIR/Sources" \
    "$MAC_APP_DIR/Package.swift" \
    "$ROOT_DIR/apple-stack/Packages/AgentCoreKit/Sources" \
    "$ROOT_DIR/apple-stack/Packages/AgentCoreKit/Package.swift" \
    "$ROOT_DIR/ts-stack/apps/webview/src" \
    "$ROOT_DIR/ts-stack/apps/webview/index.html" \
    "$ROOT_DIR/ts-stack/apps/webview/vite.config.ts" \
    "$ROOT_DIR/ts-stack/apps/webview/package.json" \
    "$ROOT_DIR/ts-stack/packages/markdown-renderer/src" \
    "$ROOT_DIR/ts-stack/packages/markdown-renderer/package.json" \
    "$SCRIPT_DIR/package-macos-app.sh" \
    "$SCRIPT_DIR/build-webview-bundle.sh" \
    -type f -newer "$MAC_APP_BUNDLE" -print -quit 2>/dev/null | grep -q .; then
    NEED_MACOS_BUILD=1
  fi

  if [ "$NEED_MACOS_BUILD" = "1" ]; then
    echo "        Building Matrix Agent.app (release)..."
    if bash "$SCRIPT_DIR/package-macos-app.sh" >"$LOG_DIR/macos-app-build.log" 2>&1; then
      MACOS_READY=1
      echo "        ✓ macOS app packaged"
    else
      echo "        ✗ macOS app build failed; see $LOG_DIR/macos-app-build.log"
      tail -n 20 "$LOG_DIR/macos-app-build.log" || true
    fi
  elif [ -d "$MAC_APP_BUNDLE" ]; then
    MACOS_READY=1
    echo "        ✓ macOS app bundle is up to date"
  fi

  if [ "$MACOS_READY" = "1" ] && [ -d "$MAC_APP_BUNDLE" ]; then
    # Quit any instance launched earlier: `open` on a running app only
    # re-activates the old process, which would keep serving the previous
    # build even though the bundle on disk is fresh.
    if pgrep -x "MatrixAgentMac" >/dev/null 2>&1; then
      osascript -e 'tell application "Matrix Agent" to quit' >/dev/null 2>&1 \
        || pkill -x "MatrixAgentMac" 2>/dev/null \
        || true
      for _ in $(seq 1 20); do
        pgrep -x "MatrixAgentMac" >/dev/null 2>&1 || break
        sleep 0.5
      done
    fi
    if open "$MAC_APP_BUNDLE" >/dev/null 2>&1; then
      echo "        ↗ launched Matrix Agent.app (fresh build)"
    else
      echo "        ⚠ could not open $MAC_APP_BUNDLE"
    fi
  fi
fi

# 7. Foreground Full-Screen OpenTUI CLI (inherits real TTY)
if [ "$SKIP_CLI" = "1" ]; then
  echo "  [6/6] CLI skipped (MATRIX_SKIP_CLI=1)"
  echo "◈ Matrix Agent stack is up. Web: ${WEB_URL}  API: http://127.0.0.1:${SERVER_PORT}"
  exit 0
fi

echo "  [6/6] Launching Matrix Agent OpenTUI CLI..."
exec bun run --cwd "$ROOT_DIR/ts-stack/apps/cli" dev "$@"
