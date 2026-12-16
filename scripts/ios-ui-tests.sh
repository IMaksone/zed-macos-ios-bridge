#!/usr/bin/env bash
# Build ZedAgent and run its UI tests on an iOS Simulator against the mock daemon
# (ios/UITests/mock-daemon.mjs). Same script locally and in GitHub Actions:
#
#   ./scripts/ios-ui-tests.sh
#
# Env:
#   DERIVED_DATA  build cache location     (default: ios/DerivedData, gitignored)
#   RESULTS_DIR   .xcresult bundle to write (default: ios/TestResults.xcresult)
#   UITEST_PORT   mock daemon port         (default: 8799)
#   UITEST_ONLY   run one test: ZedAgentUITests/ZedAgentUITests/<testName>
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
DERIVED_DATA=${DERIVED_DATA:-$ROOT/ios/DerivedData}
RESULTS=${RESULTS_DIR:-$ROOT/ios/TestResults.xcresult}
MOCK_PORT=${UITEST_PORT:-8799}
MOCK_URL="http://127.0.0.1:$MOCK_PORT"
PROJECT="$ROOT/ios/ZedAgent.xcodeproj"

echo "xcodebuild: $(xcodebuild -version | tr '\n' ' ')"

# --- mock daemon -------------------------------------------------------------
MOCK_PID=""
if curl -sf "$MOCK_URL/health" >/dev/null 2>&1; then
  echo "mock daemon already listening on :$MOCK_PORT"
else
  # Started from a subshell so the shell does not report the kill as a job signal.
  MOCK_PID=$(node "$ROOT/ios/UITests/mock-daemon.mjs" >"$ROOT/ios/mock-daemon.log" 2>&1 & echo $!)
  for _ in $(seq 1 50); do
    curl -sf "$MOCK_URL/health" >/dev/null 2>&1 && break
    sleep 0.2
  done
  if ! curl -sf "$MOCK_URL/health" >/dev/null 2>&1; then
    echo "mock daemon failed to start, see ios/mock-daemon.log" >&2
    exit 1
  fi
  echo "mock daemon started (pid $MOCK_PID)"
fi

# --- simulator ---------------------------------------------------------------
UDID=$(node "$ROOT/ios/UITests/pick-simulator.mjs")
BOOTED=""
if xcrun simctl list devices | grep -F "$UDID" | grep -q Booted; then
  echo "simulator $UDID already booted"
else
  BOOTED=1
  xcrun simctl boot "$UDID"
  xcrun simctl bootstatus "$UDID" -b >/dev/null
  echo "simulator $UDID booted"
fi

cleanup() {
  status=$?
  if [ -n "$MOCK_PID" ]; then kill "$MOCK_PID" 2>/dev/null || true; fi
  # Only a simulator we booted ourselves is shut down.
  if [ -n "$BOOTED" ]; then xcrun simctl shutdown "$UDID" >/dev/null 2>&1 || true; fi
  exit "$status"
}
trap cleanup EXIT

# --- build -------------------------------------------------------------------
# A concrete simulator destination builds only its architecture (arm64 or x86_64).
xcodebuild build-for-testing \
  -project "$PROJECT" -scheme ZedAgent \
  -destination "platform=iOS Simulator,id=$UDID" \
  -derivedDataPath "$DERIVED_DATA" \
  CODE_SIGNING_ALLOWED=NO -quiet

# --- test --------------------------------------------------------------------
rm -rf "$RESULTS"
# UITEST_ONLY=ZedAgentUITests/ZedAgentUITests/testChatSendStreamsAgentReply narrows the run
# (target/class/test — a bare class/test id silently selects nothing).
ONLY=()
if [ -n "${UITEST_ONLY:-}" ]; then ONLY=(-only-testing:"$UITEST_ONLY"); fi
# A flaky UI test gets one retry instead of failing the whole run.
# Extra diagnostics collection is off: the xcresult already has screenshots,
# and on failure it can hang for minutes.
set +e
xcodebuild test-without-building \
  -project "$PROJECT" -scheme ZedAgent \
  -destination "platform=iOS Simulator,id=$UDID" \
  -derivedDataPath "$DERIVED_DATA" \
  -resultBundlePath "$RESULTS" \
  -retry-tests-on-failure -test-iterations 2 \
  -collect-test-diagnostics never \
  ${ONLY[@]+"${ONLY[@]}"} 2>&1 | tee "$ROOT/ios/ui-tests.log"
status=${PIPESTATUS[0]}
set -e

# xcodebuild reports success when the selection matches no tests.
if ! grep -qE 'Executed [1-9][0-9]* tests?' "$ROOT/ios/ui-tests.log"; then
  echo "no tests were executed — check UITEST_ONLY / the scheme" >&2
  status=1
fi

echo
if [ "$status" -eq 0 ]; then
  echo "UI tests passed"
else
  echo "UI tests FAILED — results: $RESULTS" >&2
fi
exit "$status"
