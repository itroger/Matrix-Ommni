#!/usr/bin/env bash
# Build the WKWebView render bundle (Vite SPA) and sync it into the Swift
# package resource staging directory used by `swift run` development builds.
# The .app packaging script (package-macos-app.sh) copies the same dist/
# into Contents/Resources/WebAssets, which is what LocalAssetSchemeHandler
# serves under the app://local scheme at runtime.
#
# The WebAssets staging directory is a pure build artifact (git-ignored).
# SwiftPM's WebViewBundlePlugin runs this script as a prebuild command on
# every `swift build` so the staged bundle can never silently go stale.
# The script is incremental: it skips the Vite build when no bundle source
# is newer than the staged output. Force a rebuild with
# MATRIX_FORCE_WEBVIEW_BUILD=1.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TS_DIR="$ROOT_DIR/ts-stack"
WEBVIEW_DIR="$TS_DIR/apps/webview"
MARKDOWN_DIR="$TS_DIR/packages/markdown-renderer"
STAGE_DIR="$ROOT_DIR/apple-stack/macOS-App/Sources/MatrixAgentMac/Resources/WebAssets"

# Inputs that feed the bundle: the webview app itself, the shared
# markdown-renderer package, and lockfile/build config.
BUNDLE_INPUTS=(
  "$WEBVIEW_DIR/src"
  "$MARKDOWN_DIR/src"
  "$WEBVIEW_DIR/index.html"
  "$WEBVIEW_DIR/vite.config.ts"
  "$WEBVIEW_DIR/package.json"
  "$MARKDOWN_DIR/package.json"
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
