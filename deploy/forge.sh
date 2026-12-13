#!/usr/bin/env bash
# Runs the Forge CLI with FORGE_API_TOKEN and FORGE_EMAIL read from Codegeist/.env.
# Neither value is ever printed. Usage (Git Bash, from app/forge/):
#   bash ../deploy/forge.sh deploy -e development --non-interactive
ENV_FILE="$(cd "$(dirname "$0")/../.." && pwd)/.env"
read_env() { grep -m1 "^$1=" "$ENV_FILE" | cut -d= -f2- | tr -d '\r"'"'"' '; }
export FORGE_API_TOKEN="$(read_env FORGE_API_TOKEN)"
export FORGE_EMAIL="$(read_env FORGE_EMAIL)"
[ -n "$FORGE_API_TOKEN" ] && [ -n "$FORGE_EMAIL" ] || { echo "Missing FORGE_API_TOKEN or FORGE_EMAIL in $ENV_FILE" >&2; exit 1; }
exec forge "$@"
