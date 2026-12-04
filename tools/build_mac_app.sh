#!/bin/bash
# 打包 macOS .app（不依赖网络：直接复用 node_modules/electron 里的 Electron.app）
set -euo pipefail
ROOT="/Users/zhj/Desktop/develop/temp_20261129_02"
APP_NAME="Enterprise-D Flight"
BUNDLE_ID="com.localtemp.enterprised"
OUT="$ROOT/dist"
STAGE="$OUT/_stage"
APP="$OUT/$APP_NAME.app"

rm -rf "$OUT"
mkdir -p "$STAGE"

# 1) 应用文件（不打 asar：协议处理器直接用真实文件路径）
cp "$ROOT/package.json" "$STAGE/"
cp -R "$ROOT/src" "$STAGE/src"
cp -R "$ROOT/assets" "$STAGE/assets"
mkdir -p "$STAGE/node_modules"
cp -R "$ROOT/node_modules/three" "$STAGE/node_modules/three"

# 2) 复用 Electron.app
cp -R "$ROOT/node_modules/electron/dist/Electron.app" "$APP"
rm -f "$APP/Contents/Resources/default_app.asar"
cp -R "$STAGE" "$APP/Contents/Resources/app"

# 3) Info.plist
PLIST="$APP/Contents/Info.plist"
PB=/usr/libexec/PlistBuddy
$PB -c "Set :CFBundleName $APP_NAME" "$PLIST" 2>/dev/null || $PB -c "Add :CFBundleName string $APP_NAME" "$PLIST"
$PB -c "Set :CFBundleDisplayName $APP_NAME" "$PLIST" 2>/dev/null || $PB -c "Add :CFBundleDisplayName string $APP_NAME" "$PLIST"
$PB -c "Set :CFBundleIdentifier $BUNDLE_ID" "$PLIST" 2>/dev/null || $PB -c "Add :CFBundleIdentifier string $BUNDLE_ID" "$PLIST"
$PB -c "Set :NSHighResolutionCapable true" "$PLIST" 2>/dev/null || $PB -c "Add :NSHighResolutionCapable bool true" "$PLIST"

# 4) arm64 必须重新签名（改动 Info.plist 后原签名失效）
codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || codesign --force --deep --sign - "$APP"

rm -rf "$STAGE"
echo "BUILT: $APP"
du -sh "$APP"
