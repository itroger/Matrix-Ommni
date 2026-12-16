#!/usr/bin/env bash
# Build the WKWebView render bundle (Vite SPA) via Turborepo and sync it into
# the Swift package resource staging directory used by `swift run` development
# builds. The .app packaging script (package-macos-app.sh) copies the same
# staged bundle into Contents/Resources/WebAssets, which is what
# LocalAssetSchemeHandler serves under the app://local scheme at runtime.
#
# The WebAssets staging directory is a pure build artifact (git-ignored).
# SwiftPM's WebViewBundlePlugin runs this script as a prebuild command on
# every `swift build` so the staged bundle can never silently go stale.
#
# Incremental builds are delegated to Turborepo (`@matrix-agent/webview` +
# transitive workspace dependencies such as `@matrix-agent/markdown-renderer`
# and `@matrix-agent/shared-types`). Force a clean rebuild with:
#   MATRIX_FORCE_WEBVIEW_BUILD=1
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TS_DIR="$ROOT_DIR/ts-stack"
WEBVIEW_DIR="$TS_DIR/apps/webview"
STAGE_DIR="$ROOT_DIR/apple-stack/macOS-App/Sources/MatrixAgentMac/Resources/WebAssets"

if [[ ! -d "$TS_DIR/node_modules" || "$TS_DIR/bun.lock" -nt "$TS_DIR/node_modules" ]]; then
  echo "==> Installing ts-stack dependencies..."
  (cd "$TS_DIR" && bun install --frozen-lockfile >/dev/null 2>&1 || bun install >/dev/null)
fi

TURBO_ARGS=(run build --filter=@matrix-agent/webview)
if [[ "${MATRIX_FORCE_WEBVIEW_BUILD:-0}" == "1" ]]; then
  echo "==> Building WKWebView render bundle (forced rebuild via Turborepo)..."
  TURBO_ARGS+=(--force)
else
  echo "==> Building WKWebView render bundle (incremental via Turborepo)..."
fi

(cd "$TS_DIR" && bunx turbo "${TURBO_ARGS[@]}")

if [[ ! -f "$WEBVIEW_DIR/dist/index.html" ]]; then
  echo "Error: webview build output missing ($WEBVIEW_DIR/dist/index.html)" >&2
  exit 1
fi

echo "==> Syncing render bundle -> $STAGE_DIR"
mkdir -p "$STAGE_DIR"
if command -v rsync >/dev/null 2>&1; then
  rsync -a --delete "$WEBVIEW_DIR/dist/" "$STAGE_DIR/"
else
  rm -rf "$STAGE_DIR"
  mkdir -p "$(dirname "$STAGE_DIR")"
  cp -R "$WEBVIEW_DIR/dist" "$STAGE_DIR"
fi

echo "✓ WKWebView render bundle ready: $STAGE_DIR ($(du -sh "$STAGE_DIR" | cut -f1))"
