#!/usr/bin/env bash
# Build the WKWebView render bundle (Vite SPA) and sync it into the Swift
# package resource staging directory used by `swift run` development builds.
# The .app packaging script (package-macos-app.sh) copies the same dist/
# into Contents/Resources/WebAssets, which is what LocalAssetSchemeHandler
# serves under the app://local scheme at runtime.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TS_DIR="$ROOT_DIR/ts-stack"
WEBVIEW_DIR="$TS_DIR/apps/webview"
STAGE_DIR="$ROOT_DIR/apple-stack/macOS-App/Sources/MatrixAgentMac/Resources/WebAssets"

echo "==> Building WKWebView render bundle (Vite + React)..."
(cd "$TS_DIR" && bun install --frozen-lockfile >/dev/null 2>&1 || bun install >/dev/null)
(cd "$TS_DIR" && bun run --cwd apps/webview build)

if [[ ! -f "$WEBVIEW_DIR/dist/index.html" ]]; then
  echo "Error: webview build output missing ($WEBVIEW_DIR/dist/index.html)" >&2
  exit 1
fi

echo "==> Syncing render bundle -> $STAGE_DIR"
rm -rf "$STAGE_DIR"
mkdir -p "$(dirname "$STAGE_DIR")"
cp -R "$WEBVIEW_DIR/dist" "$STAGE_DIR"

echo "✓ WKWebView render bundle ready: $STAGE_DIR ($(du -sh "$STAGE_DIR" | cut -f1))"
