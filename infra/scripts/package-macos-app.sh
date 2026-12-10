#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
MAC_PKG_DIR="$ROOT_DIR/apple-stack/macOS-App"
DIST_DIR="$MAC_PKG_DIR/dist"
APP_NAME="Matrix Agent.app"
APP_BUNDLE="$DIST_DIR/$APP_NAME"
EXECUTABLE_NAME="MatrixAgentMac"
INSTALL_TO_APPLICATIONS=false
WEBVIEW_STAGE_DIR="$MAC_PKG_DIR/Sources/MatrixAgentMac/Resources/WebAssets"

if [[ "${1:-}" == "--install" ]]; then
  INSTALL_TO_APPLICATIONS=true
fi

# The WKWebView render bundle (Vite + React SPA) is served offline from
# Contents/Resources/WebAssets by LocalAssetSchemeHandler. Build it fresh
# unless callers opt out (MATRIX_SKIP_WEBVIEW_BUILD=1 reuses the staged copy).
if [[ "${MATRIX_SKIP_WEBVIEW_BUILD:-0}" != "1" || ! -f "$WEBVIEW_STAGE_DIR/index.html" ]]; then
  "$ROOT_DIR/infra/scripts/build-webview-bundle.sh"
fi
if [[ ! -f "$WEBVIEW_STAGE_DIR/index.html" ]]; then
  echo "Error: WKWebView render bundle missing — run infra/scripts/build-webview-bundle.sh" >&2
  exit 1
fi

echo "==> [1/4] Building $EXECUTABLE_NAME (Release, Swift 6)..."
swift build -c release --package-path "$MAC_PKG_DIR"

BIN_PATH="$MAC_PKG_DIR/.build/release/$EXECUTABLE_NAME"
if [[ ! -f "$BIN_PATH" ]]; then
  echo "Error: compiled binary not found at $BIN_PATH" >&2
  exit 1
fi

echo "==> [2/4] Assembling $APP_NAME bundle..."
rm -rf "$APP_BUNDLE"
mkdir -p "$APP_BUNDLE/Contents/MacOS" "$APP_BUNDLE/Contents/Resources"
cp "$BIN_PATH" "$APP_BUNDLE/Contents/MacOS/$EXECUTABLE_NAME"
chmod +x "$APP_BUNDLE/Contents/MacOS/$EXECUTABLE_NAME"

# Offline WKWebView render bundle (app://local scheme root).
rm -rf "$APP_BUNDLE/Contents/Resources/WebAssets"
cp -R "$WEBVIEW_STAGE_DIR" "$APP_BUNDLE/Contents/Resources/WebAssets"

cat > "$APP_BUNDLE/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>Matrix Agent</string>
  <key>CFBundleExecutable</key>
  <string>MatrixAgentMac</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.matrix-agent.macos</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Matrix Agent</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>15.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSMicrophoneUsageDescription</key>
  <string>用于语音输入：将你的口述实时转为文字填入输入框</string>
  <key>NSSpeechRecognitionUsageDescription</key>
  <string>用于语音输入：将你的语音识别为中文文字并发送到当前会话</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
PLIST

echo "==> [3/4] Installing Matrix AppIcon.icns..."
# Committed vector-derived asset (apple-stack/macOS-App/Assets/AppIcon.icns)
# replaces the previous inline Swift/CoreGraphics drawing step, so packaging
# no longer compiles a throwaway icon renderer on every run.
ICON_SOURCE="$MAC_PKG_DIR/Assets/AppIcon.icns"
if [[ ! -f "$ICON_SOURCE" ]]; then
  echo "Error: missing app icon asset at $ICON_SOURCE" >&2
  exit 1
fi
cp "$ICON_SOURCE" "$APP_BUNDLE/Contents/Resources/AppIcon.icns"

echo "==> [4/4] Ad-hoc signing $APP_NAME..."
codesign --force --deep --sign - "$APP_BUNDLE" >/dev/null 2>&1 || true

echo "✓ Packaged macOS app: $APP_BUNDLE"

if [[ "$INSTALL_TO_APPLICATIONS" == "true" ]]; then
  rm -rf "/Applications/$APP_NAME"
  cp -R "$APP_BUNDLE" "/Applications/$APP_NAME"
  echo "✓ Installed to /Applications/$APP_NAME"
fi
