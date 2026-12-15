#!/usr/bin/env bash
# Redeploy Legion Cloud + the simulated Bridge to the Azure VM.
# Usage (Git Bash, from app/):  bash deploy/azure.sh
# Builds production node_modules locally (the 1 GB VM runs out of memory
# building the @forge-ahead GitHub dependency), uploads code + deps, restarts.
# Data (/var/lib/legion: legion.db, bridge.config.json) is never touched.
# The server's SSH login comes from LEGION_DEPLOY_HOST (user@host) and
# LEGION_DEPLOY_KEY (private key path), in the environment or Codegeist/.env.
set -euo pipefail
ENV_FILE="$(cd "$(dirname "$0")/../.." && pwd)/.env"
read_env() { [ -f "$ENV_FILE" ] && grep -m1 "^$1=" "$ENV_FILE" | cut -d= -f2- | tr -d '\r"'"'"' ' || true; }
HOST="${LEGION_DEPLOY_HOST:-$(read_env LEGION_DEPLOY_HOST)}"
KEY="${LEGION_DEPLOY_KEY:-$(read_env LEGION_DEPLOY_KEY)}"
KEY="${KEY/#\~/$HOME}"
[ -n "$HOST" ] && [ -n "$KEY" ] || { echo "Set LEGION_DEPLOY_HOST and LEGION_DEPLOY_KEY (environment or $ENV_FILE)" >&2; exit 1; }
APP="$(cd "$(dirname "$0")/.." && pwd)"
BUNDLE="$(mktemp -d)"
trap 'rm -rf "$BUNDLE"' EXIT

cp -r "$APP"/package.json "$APP"/package-lock.json "$APP"/tsconfig.json "$APP"/PRIVACY.md "$APP"/TERMS.md "$APP"/cloud "$APP"/bridge "$APP"/protocol "$BUNDLE"/
rm -rf "$BUNDLE"/cloud/node_modules "$BUNDLE"/bridge/node_modules "$BUNDLE"/cloud/test
(cd "$BUNDLE" && npm ci --omit=dev --no-audit --no-fund >/dev/null)

tar -czf - -C "$BUNDLE" . | ssh -i "$KEY" "$HOST" '
  set -e
  rm -rf /opt/legion.next && mkdir /opt/legion.next && tar -xzf - -C /opt/legion.next
  rm -rf /opt/legion.prev && mv /opt/legion /opt/legion.prev && mv /opt/legion.next /opt/legion
  sudo systemctl restart legion-cloud legion-bridge-sim
  sleep 3
  systemctl is-active legion-cloud legion-bridge-sim
  journalctl -u legion-cloud -u legion-bridge-sim --no-pager -n 4 -o cat'
