#!/usr/bin/env bash
# Build the native MLX Swift OpenAI-compatible inference server
# (apple-stack/MLXSwiftServer): text chat, VLM chat and embeddings.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
PACKAGE_DIR="$ROOT_DIR/apple-stack/MLXSwiftServer"

if ! command -v swift >/dev/null 2>&1; then
  echo "✗ swift toolchain not found. Install Xcode / Swift 6.2+ first." >&2
  exit 1
fi

source "$SCRIPT_DIR/_swift_build_guard.sh"
matrix_clean_stale_swift_build "$PACKAGE_DIR"

echo "Building MLX Swift server (release)..."
if ! swift build -c release --package-path "$PACKAGE_DIR"; then
  echo "✗ Swift build failed." >&2
  echo "  If Metal compilation fails, install the Metal toolchain once:" >&2
  echo "    xcodebuild -downloadComponent MetalToolchain" >&2
  exit 1
fi
echo "✓ MLX Swift server ready: $PACKAGE_DIR/.build/release/mlx-swift-server"
