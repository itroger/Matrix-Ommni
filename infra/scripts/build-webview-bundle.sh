#!/usr/bin/env bash
# Build the WKWebView render bundle (Vite SPA) directly with Vite and package
# it into the Swift package resource staging directory used by `swift build` /
# `swift run` development builds. The .app packaging script
# (package-macos-app.sh) copies the same staged bundle into
# Contents/Resources/WebAssets, which is what LocalAssetSchemeHandler serves
# under the app://local scheme at runtime.
#
# This script is intentionally independent of Turborepo: SwiftPM no longer
# invokes a build plugin, so `swift build` never needs Turbo's cache/config or
# sandbox privileges. Run this script before `swift build` / `swift run` after
# changing webview or shared renderer sources; `package-macos-app.sh` and
# `start-all.sh` call it automatically.
#
# The WebAssets staging directory is a pure build artifact (git-ignored).
# Incremental builds are skipped when no bundle input is newer than the staged
# index.html. Force a clean rebuild with:
#   MATRIX_FORCE_WEBVIEW_BUILD=1
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TS_DIR="$ROOT_DIR/ts-stack"
WEBVIEW_DIR="$TS_DIR/apps/webview"
MARKDOWN_DIR="$TS_DIR/packages/markdown-renderer"
SHARED_TYPES_DIR="$TS_DIR/packages/shared-types"
STAGE_DIR="$ROOT_DIR/apple-stack/macOS-App/Sources/MatrixAgentMac/Resources/WebAssets"

# Inputs that feed the bundle: the webview app itself, its shared workspace
# dependencies, and lockfile / build config.
BUNDLE_INPUTS=(
  "$WEBVIEW_DIR/src"
  "$MARKDOWN_DIR/src"
  "$SHARED_TYPES_DIR/src"
  "$WEBVIEW_DIR/index.html"
  "$WEBVIEW_DIR/vite.config.ts"
  "$WEBVIEW_DIR/package.json"
  "$MARKDOWN_DIR/package.json"
  "$SHARED_TYPES_DIR/package.json"
  "$TS_DIR/tsconfig.base.json"
  "$TS_DIR/bun.lock"
)

if [[ "${MATRIX_FORCE_WEBVIEW_BUILD:-0}" != "1" && -f "$STAGE_DIR/index.html" ]]; then
  existing_inputs=()
  missing=0
  for input in "${BUNDLE_INPUTS[@]}"; do
    if [[ -e "$input" ]]; then
      existing_inputs+=("$input")
    else
      missing=1
    fi
  done
  # A missing input means the tree layout changed — fall through and rebuild.
  if [[ "$missing" -eq 0 ]]; then
    stale_input="$(find "${existing_inputs[@]}" -type f -newer "$STAGE_DIR/index.html" -print -quit)"
    if [[ -z "$stale_input" ]]; then
      echo "==> WKWebView render bundle up to date: $STAGE_DIR"
      exit 0
    fi
    echo "==> Bundle source changed: $stale_input"
  fi
fi

if [[ ! -d "$TS_DIR/node_modules" || "$TS_DIR/bun.lock" -nt "$TS_DIR/node_modules" ]]; then
  echo "==> Installing ts-stack dependencies..."
  (cd "$TS_DIR" && bun install --frozen-lockfile >/dev/null 2>&1 || bun install >/dev/null)
fi

echo "==> Building WKWebView render bundle (standalone Vite build)..."
(cd "$WEBVIEW_DIR" && bun run build)

if [[ ! -f "$WEBVIEW_DIR/dist/index.html" ]]; then
  echo "Error: webview build output missing ($WEBVIEW_DIR/dist/index.html)" >&2
  exit 1
fi

echo "==> Packaging render bundle -> $STAGE_DIR"
mkdir -p "$STAGE_DIR"
if command -v rsync >/dev/null 2>&1; then
  rsync -a --delete "$WEBVIEW_DIR/dist/" "$STAGE_DIR/"
else
  rm -rf "$STAGE_DIR"
  mkdir -p "$(dirname "$STAGE_DIR")"
  cp -R "$WEBVIEW_DIR/dist" "$STAGE_DIR"
fi

echo "✓ WKWebView render bundle ready: $STAGE_DIR ($(du -sh "$STAGE_DIR" | cut -f1))"
