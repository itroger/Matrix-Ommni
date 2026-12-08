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

echo "==> [3/4] Generating Matrix AppIcon.icns..."
ICON_TMP="$(mktemp -d)"
trap 'rm -rf "$ICON_TMP"' EXIT
ICONSET_DIR="$ICON_TMP/AppIcon.iconset"
mkdir -p "$ICONSET_DIR"

swift -e '
import AppKit

let size: CGFloat = 1024
let image = NSImage(size: NSSize(width: size, height: size))
image.lockFocus()
let ctx = NSGraphicsContext.current!.cgContext

// Warm Obsidian rounded app icon background
let bgRect = CGRect(x: 44, y: 44, width: size - 88, height: size - 88)
let bgPath = CGPath(roundedRect: bgRect, cornerWidth: 210, cornerHeight: 210, transform: nil)
ctx.setFillColor(CGColor(red: 0.102, green: 0.098, blue: 0.086, alpha: 1.0))
ctx.addPath(bgPath)
ctx.fillPath()

// Subtle warm border
ctx.setStrokeColor(CGColor(red: 0.29, green: 0.27, blue: 0.235, alpha: 0.8))
ctx.setLineWidth(6)
ctx.addPath(bgPath)
ctx.strokePath()

// Flip to top-left coordinates for Matrix 120x120 geometry
ctx.translateBy(x: 112, y: size - 112)
let s: CGFloat = 800.0 / 120.0
ctx.scaleBy(x: s, y: -s)

let ink = CGColor(red: 0.925, green: 0.906, blue: 0.875, alpha: 1.0)
let accent = CGColor(red: 0.851, green: 0.467, blue: 0.341, alpha: 1.0)

ctx.setFillColor(ink)
// Left bracket
ctx.addPath(CGPath(roundedRect: CGRect(x: 18, y: 20, width: 12, height: 80), cornerWidth: 4, cornerHeight: 4, transform: nil))
ctx.fillPath()
ctx.fill(CGRect(x: 24, y: 20, width: 18, height: 12))
ctx.fill(CGRect(x: 24, y: 88, width: 18, height: 12))

// Right bracket
ctx.addPath(CGPath(roundedRect: CGRect(x: 90, y: 20, width: 12, height: 80), cornerWidth: 4, cornerHeight: 4, transform: nil))
ctx.fillPath()
ctx.fill(CGRect(x: 78, y: 20, width: 18, height: 12))
ctx.fill(CGRect(x: 78, y: 88, width: 18, height: 12))

// 2x2 Matrix blocks
ctx.addPath(CGPath(roundedRect: CGRect(x: 42, y: 42, width: 15, height: 15), cornerWidth: 3, cornerHeight: 3, transform: nil))
ctx.addPath(CGPath(roundedRect: CGRect(x: 42, y: 63, width: 15, height: 15), cornerWidth: 3, cornerHeight: 3, transform: nil))
ctx.addPath(CGPath(roundedRect: CGRect(x: 63, y: 63, width: 15, height: 15), cornerWidth: 3, cornerHeight: 3, transform: nil))
ctx.fillPath()

// Top-right Terracotta accent block
ctx.setFillColor(accent)
ctx.addPath(CGPath(roundedRect: CGRect(x: 63, y: 42, width: 15, height: 15), cornerWidth: 3, cornerHeight: 3, transform: nil))
ctx.fillPath()

image.unlockFocus()
if let tiff = image.tiffRepresentation,
   let rep = NSBitmapImageRep(data: tiff),
   let png = rep.representation(using: .png, properties: [:]) {
  try png.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
}
' "$ICON_TMP/base.png"

for sz in 16 32 128 256 512; do
  sips -z "$sz" "$sz" "$ICON_TMP/base.png" --out "$ICONSET_DIR/icon_${sz}x${sz}.png" >/dev/null
  double=$((sz * 2))
  sips -z "$double" "$double" "$ICON_TMP/base.png" --out "$ICONSET_DIR/icon_${sz}x${sz}@2x.png" >/dev/null
done

iconutil -c icns "$ICONSET_DIR" -o "$APP_BUNDLE/Contents/Resources/AppIcon.icns"

echo "==> [4/4] Ad-hoc signing $APP_NAME..."
codesign --force --deep --sign - "$APP_BUNDLE" >/dev/null 2>&1 || true

echo "✓ Packaged macOS app: $APP_BUNDLE"

if [[ "$INSTALL_TO_APPLICATIONS" == "true" ]]; then
  rm -rf "/Applications/$APP_NAME"
  cp -R "$APP_BUNDLE" "/Applications/$APP_NAME"
  echo "✓ Installed to /Applications/$APP_NAME"
fi
