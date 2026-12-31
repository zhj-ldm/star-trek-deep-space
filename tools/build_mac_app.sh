#!/bin/bash
# 打包 macOS .app（不依赖网络：直接复用 node_modules/electron 里的 Electron.app）
# 安装包里不带 ships；飞船包单独发布，放到用户数据目录的 ships/ 下。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="Star Trek Deep Space"
BUNDLE_ID="com.zhjldm.enterprisedflight"
VERSION="$(node -p "require('$ROOT/package.json').version")"
ARCH="$(uname -m)"
OUT="$ROOT/dist"
STAGE="$OUT/_stage"
APP="$OUT/$APP_NAME.app"
DMG="$OUT/Star-Trek-Deep-Space-${VERSION}-mac-${ARCH}.dmg"
ZIP="$OUT/Star-Trek-Deep-Space-${VERSION}-mac-${ARCH}.zip"

rm -rf "$OUT"
mkdir -p "$STAGE"

# 1) 应用文件（不打 asar：协议处理器直接用真实文件路径）
cp "$ROOT/package.json" "$STAGE/"
[ -f "$ROOT/LICENSE" ] && cp "$ROOT/LICENSE" "$STAGE/"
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

# 5) 发布资产：DMG 安装镜像 + ZIP 便携包
hdiutil create -volname "$APP_NAME" -srcfolder "$APP" -ov -format UDZO "$DMG" >/dev/null
ditto -c -k --sequesterRsrc --keepParent "$APP" "$ZIP"

rm -rf "$STAGE"
echo "BUILT: $APP"
echo "DMG:   $DMG"
echo "ZIP:   $ZIP"
du -sh "$APP" "$DMG" "$ZIP"
