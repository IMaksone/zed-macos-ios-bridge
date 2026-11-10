#!/usr/bin/env bash
#
# zed-opencode-remote setup (plan §12 / §9)
#
#   ./scripts/setup.sh install          # deps + build + bundles + wrappers
#   ./scripts/setup.sh use-log          # stage 0: route Zed through the traffic logger
#   ./scripts/setup.sh use-proxy        # stage 1+: route Zed through the transparent proxy
#   ./scripts/setup.sh daemon           # run the daemon in the foreground
#   ./scripts/setup.sh daemon-install   # install as a launchd agent (starts at login)
#   ./scripts/setup.sh daemon-uninstall # remove the launchd agent
#   ./scripts/setup.sh qr               # print the iPhone pairing QR
#   ./scripts/setup.sh revert           # restore stock "opencode acp"
#   ./scripts/setup.sh status
#
set -euo pipefail
cd "$(dirname "$0")/.."

STATE_DIR="${ZOR_STATE_DIR:-$HOME/.zed-opencode-remote}"
LABEL="com.imaksone.zed-opencode-remote"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DAEMON_BUNDLE="$(pwd)/bundles/daemon.js"

action="${1:-install}"

write_plist() {
  mkdir -p "$(dirname "$PLIST")"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(command -v node)</string>
    <string>$DAEMON_BUNDLE</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$STATE_DIR/daemon.log</string>
  <key>StandardErrorPath</key><string>$STATE_DIR/daemon.log</string>
</dict>
</plist>
EOF
}

case "$action" in
  install)
    pnpm install
    pnpm bundle
    node scripts/zed-config.mjs wrappers
    mkdir -p "$STATE_DIR/logs"
    echo ""
    echo "Done. Next steps:"
    echo "  ./scripts/setup.sh use-proxy       # route Zed through acp-proxy"
    echo "  ./scripts/setup.sh daemon-install  # daemon as a login agent"
    echo "  ./scripts/setup.sh qr              # pair the iPhone"
    ;;
  use-log)
    node scripts/zed-config.mjs set-log
    echo "Zed will now spawn acp-log instead of opencode (restart Zed agent panels)."
    echo "Logs: ${ZOR_LOG_DIR:-$STATE_DIR/logs}"
    ;;
  use-proxy)
    node scripts/zed-config.mjs set-proxy
    echo "Zed will now spawn acp-proxy. Start the daemon: './scripts/setup.sh daemon-install' (or 'daemon')."
    ;;
  daemon)
    exec node "$DAEMON_BUNDLE" "${2:-}"
    ;;
  daemon-install)
    if [ ! -f "$DAEMON_BUNDLE" ]; then echo "bundles missing — run ./scripts/setup.sh install first" >&2; exit 1; fi
    # stop a manually started daemon if any
    pkill -f "bundles/daemon.js" 2>/dev/null || true
    pkill -f "daemon/dist/src/main.js" 2>/dev/null || true
    sleep 0.5
    write_plist
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$PLIST"
    sleep 1
    echo "launchd agent installed ($LABEL)."
    launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | grep -E "state|pid" | head -3 || true
    echo "Log: $STATE_DIR/daemon.log"
    echo ""
    echo "Для доступа через интернет (Tailscale): httpHost в $STATE_DIR/config.json → tailnet-IP (tailscale ip -4),"
    echo "tlsCert/tlsKey из 'tailscale cert <mac>.<tailnet>.ts.net', затем:"
    echo "launchctl kickstart -k gui/$(id -u)/$LABEL && ./scripts/setup.sh qr --host=https://<mac>.<tailnet>.ts.net:8787"
    ;;
  daemon-uninstall)
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    echo "launchd agent removed."
    ;;
  qr)
    shift
    exec node scripts/pair-qr.mjs "$@"
    ;;
  rotate-token)
    exec node scripts/rotate-token.mjs
    ;;
  revert)
    node scripts/zed-config.mjs revert
    echo "Restored stock 'opencode acp'."
    ;;
  status)
    node scripts/zed-config.mjs status
    if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
      echo "daemon: launchd agent running"
    else
      echo "daemon: not running under launchd"
    fi
    ;;
  *)
    echo "usage: $0 [install|use-log|use-proxy|daemon|daemon-install|daemon-uninstall|qr|rotate-token|revert|status]" >&2
    exit 2
    ;;
esac
