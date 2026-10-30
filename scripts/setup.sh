#!/usr/bin/env bash
#
# zed-opencode-remote setup (plan §12 / §9)
#
#   ./scripts/setup.sh              # install deps, build, create wrappers
#   ./scripts/setup.sh use-log      # stage 0: route Zed through the traffic logger
#   ./scripts/setup.sh use-proxy    # stage 1+: route Zed through the transparent proxy
#   ./scripts/setup.sh daemon       # run the dev daemon on the unix socket
#   ./scripts/setup.sh revert       # restore stock "opencode acp"
#   ./scripts/setup.sh status
#
set -euo pipefail
cd "$(dirname "$0")/.."

action="${1:-install}"

case "$action" in
  install)
    pnpm install
    pnpm build
    node scripts/zed-config.mjs wrappers
    mkdir -p "${ZOR_STATE_DIR:-$HOME/.zed-opencode-remote}/logs"
    echo ""
    echo "Done. Next steps:"
    echo "  ./scripts/setup.sh use-log    # stage 0: log real Zed traffic"
    echo "  ./scripts/setup.sh use-proxy  # stage 1+: transparent proxy"
    echo "  ./scripts/setup.sh status"
    ;;
  use-log)
    node scripts/zed-config.mjs set-log
    echo "Zed will now spawn acp-log instead of opencode (restart Zed agent panels)."
    echo "Logs: ${ZOR_LOG_DIR:-$HOME/.zed-opencode-remote/logs}"
    ;;
  use-proxy)
    node scripts/zed-config.mjs set-proxy
    echo "Zed will now spawn acp-proxy. Run './scripts/setup.sh daemon' in another terminal."
    ;;
  daemon)
    exec node packages/daemon/dist/src/main.js "${2:-}"
    ;;
  revert)
    node scripts/zed-config.mjs revert
    echo "Restored stock 'opencode acp'."
    ;;
  status)
    node scripts/zed-config.mjs status
    ;;
  *)
    echo "usage: $0 [install|use-log|use-proxy|daemon|revert|status]" >&2
    exit 2
    ;;
esac
