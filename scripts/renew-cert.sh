#!/usr/bin/env bash
#
# Renew the tailscale HTTPS certificate (plan §7.5). 'tailscale cert' issues a
# new cert only when the current one is close to expiry — safe to run often.
# Run it weekly via launchd or cron; the daemon restart picks up the new cert.
#
#   ZOR_TS_HOSTNAME=<mac>.<tailnet>.ts.net ./scripts/renew-cert.sh
#
set -euo pipefail

STATE_DIR="${ZOR_STATE_DIR:-$HOME/.zed-opencode-remote}"
CERT_DIR="$STATE_DIR/certs"
LABEL="com.imaksone.zed-opencode-remote"
HOST="${ZOR_TS_HOSTNAME:?задайте ZOR_TS_HOSTNAME=<mac>.<tailnet>.ts.net}"

mkdir -p "$CERT_DIR"
cd "$CERT_DIR"

echo "[renew-cert] issuing/renewing certificate for $HOST"
tailscale cert "$HOST"
chmod 600 "$HOST.key"

# The daemon (launchd context) may fail with ENOENT on files written directly
# by the tailscale binary (provenance xattr quirk): re-create plain copies.
cat "$HOST.key" > "$CERT_DIR/key.pem"
cat "$HOST.crt" > "$CERT_DIR/cert.pem"
chmod 600 "$CERT_DIR/key.pem"

echo "[renew-cert] restarting the daemon"
launchctl kickstart -k "gui/$(id -u)/$LABEL"

echo "[renew-cert] done: $CERT_DIR/$HOST.{crt,key}"
