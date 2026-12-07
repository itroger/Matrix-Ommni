#!/usr/bin/env bash
# Prebuild wrapper invoked by SwiftPM's WebViewBundlePlugin on every
# `swift build` / `swift run` of MatrixAgentMac. Delegates to the canonical
# infra/scripts/build-webview-bundle.sh (which is incremental: it rebuilds
# the Vite bundle only when webview / markdown-renderer sources changed).
#
# SwiftPM runs prebuild commands inside a sandbox that only permits writes
# to the plugin output directory, so a full Vite rebuild may be impossible
# from within `swift build`. Policy:
#   - Bundle up to date        -> read-only check, exit 0 (sandbox-safe).
#   - Stale/missing + writable -> rebuild automatically.
#   - Stale/missing + sandbox  -> HARD ERROR with the exact remediation.
#     The stale bundle can never be silently served again.
set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
TS_DIR="$ROOT_DIR/ts-stack"
STAGE_DIR="$ROOT_DIR/apple-stack/macOS-App/Sources/MatrixAgentMac/Resources/WebAssets"

# SwiftPM prebuild commands run with a minimal environment: a restricted
# PATH (excludes ~/.bun/bin and Homebrew) and sometimes no HOME. Normalize
# both before looking for bun.
if [[ -z "${HOME:-}" ]]; then
  HOME="$(eval echo ~"$(id -un)")"
  export HOME
fi
export PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

BUILD_SCRIPT="$ROOT_DIR/infra/scripts/build-webview-bundle.sh"

# Fast path: the incremental script detects an up-to-date bundle with
# read-only checks, which always succeeds inside the sandbox.
if bash "$BUILD_SCRIPT" 2>/dev/null; then
  exit 0
fi

# The bundle is stale or missing and could not be rebuilt. Detect whether
# the SwiftPM sandbox is what blocked us (writes outside the plugin output
# directory are denied) versus a tooling problem (bun missing, etc.).
if ! command -v bun >/dev/null 2>&1; then
  echo "error: WKWebView render bundle needs a rebuild and bun is not installed." >&2
  echo "error: install bun (https://bun.sh), then re-run this build." >&2
  exit 1
fi

if ! touch "$TS_DIR/.webview-sandbox-probe" 2>/dev/null; then
  echo "error: WKWebView render bundle (Resources/WebAssets) is stale or missing." >&2
  echo "error: the SwiftPM build sandbox blocks the automatic Vite rebuild." >&2
  echo "error: fix it with either of:" >&2
  echo "error:   1. swift build --disable-sandbox   # plugin rebuilds it for you" >&2
  echo "error:   2. ./infra/scripts/build-webview-bundle.sh && swift build" >&2
  exit 1
fi
rm -f "$TS_DIR/.webview-sandbox-probe"

# Writable (sandbox disabled, e.g. `swift build --disable-sandbox` or Xcode)
# but the rebuild still failed — surface the real error.
bash "$BUILD_SCRIPT" || exit 1
