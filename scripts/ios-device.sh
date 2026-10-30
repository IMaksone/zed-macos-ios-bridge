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
TEAM_CACHE=".team-id"

if [[ -n "${APPLE_TEAM_ID:-}" ]]; then
  TEAM="$APPLE_TEAM_ID"
elif [[ -f "$TEAM_CACHE" ]]; then
  TEAM=$(cat "$TEAM_CACHE")
else
  TEAM=$(security find-identity -v -p codesigning 2>/dev/null \
    | grep -m1 "Apple Development" \
    | sed -n 's/.*(\([A-Z0-9]\{10\}\)).*/\1/p')
fi
if [[ -z "${TEAM:-}" ]]; then
  echo "error: Apple Development identity not found." >&2
  echo "  Откройте ZedAgent.xcodeproj в Xcode один раз и войдите в Apple ID," >&2
  echo "  или задайте APPLE_TEAM_ID вручную." >&2
  exit 1
fi
echo "device: $UDID"
echo "team:   $TEAM"

echo "==> xcodegen"
xcodegen generate >/dev/null

echo "==> build (Debug, device)"
BUILD_LOG=$(xcodebuild \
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
  build 2>&1) || true
echo "$BUILD_LOG" | grep -E "(error:|BUILD)" || true
if ! echo "$BUILD_LOG" | grep -q "BUILD SUCCEEDED"; then
  echo "" >&2
  echo "error: build failed — stale app NOT installed." >&2
  if echo "$BUILD_LOG" | grep -q "No Account for Team"; then
    echo "Команда $TEAM не соответствует аккаунту в Xcode." >&2
    echo "Найдите свою команду: Xcode → Settings → Accounts → команда напротив Apple ID," >&2
    echo "запустите: APPLE_TEAM_ID=<команда> ./scripts/ios-device.sh" >&2
  fi
  exit 1
fi
echo "$TEAM" > "$TEAM_CACHE"   # remember the team that worked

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
