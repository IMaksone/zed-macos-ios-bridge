#!/usr/bin/env bash
#
# Build, install and launch ZedAgent on a physical iPhone.
#
#   ./scripts/ios-device.sh [UDID]
#
# UDID default: 00008140-001104410293001C. Team auto-detected from the
# "Apple Development" identity in the keychain (override: APPLE_TEAM_ID).
# Requires: the Mac is trusted by the phone, Xcode account signed in
# (for -allowProvisioningUpdates), device connected.
#
set -euo pipefail
cd "$(dirname "$0")/../ios"

UDID="${1:-${IPHONE_UDID:-00008140-001104410293001C}}"
BUNDLE_ID="com.imaksone.ZedAgent"

if [[ -n "${APPLE_TEAM_ID:-}" ]]; then
  TEAM="$APPLE_TEAM_ID"
else
  TEAM=$(security find-identity -v -p codesigning 2>/dev/null \
    | grep -m1 "Apple Development" \
    | sed -n 's/.*(\([A-Z0-9]\{10\}\)).*/\1/p')
fi
if [[ -z "${TEAM:-}" ]]; then
  echo "error: Apple Development identity not found." >&2
  echo "  Откройте XedAgent.xcodeproj в Xcode один раз и войдите в Apple ID," >&2
  echo "  или задайте APPLE_TEAM_ID вручную." >&2
  exit 1
fi
echo "device: $UDID"
echo "team:   $TEAM"

echo "==> xcodegen"
xcodegen generate >/dev/null

echo "==> build (Debug, device)"
xcodebuild \
  -project ZedAgent.xcodeproj \
  -scheme ZedAgent \
  -configuration Debug \
  -destination "id=$UDID" \
  -allowProvisioningUpdates \
  DEVELOPMENT_TEAM="$TEAM" \
  CODE_SIGN_STYLE=Automatic \
  CODE_SIGN_IDENTITY="Apple Development" \
  CODE_SIGNING_ALLOWED=YES \
  CODE_SIGNING_REQUIRED=YES \
  build 2>&1 | grep -E "(error:|warning: .*signing|BUILD)" || true

APP=$(ls -dt ~/Library/Developer/Xcode/DerivedData/ZedAgent-*/Build/Products/Debug-iphoneos/ZedAgent.app 2>/dev/null | head -1)
if [[ -z "$APP" ]]; then
  echo "error: ZedAgent.app not found — see the build log above." >&2
  echo "" >&2
  echo "Если ошибка про аккаунт/профиль (No Account for Team / No profiles):" >&2
  echo "  1) Xcode → Settings → Accounts → «+» → Apple ID (Maksim Krol)" >&2
  echo "  2) повторите ./scripts/ios-device.sh — профиль создастся автоматически" >&2
  exit 1
fi

echo "==> install ($(basename "$APP"))"
xcrun devicectl device install app --device "$UDID" "$APP"

echo "==> launch"
xcrun devicectl device process launch --device "$UDID" "$BUNDLE_ID" || \
  echo "(автозапуск не сработал — откройте Zed Agent вручную на телефоне)"

echo ""
echo "Готово. Пейринг: ./scripts/setup.sh qr — наведите камеру iPhone на QR."
