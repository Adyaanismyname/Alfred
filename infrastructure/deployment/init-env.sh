#!/usr/bin/env bash
# Generates configuration with freshly generated secrets from .env.example.
#
#   ./infrastructure/deployment/init-env.sh --stdout        print it (paste into Dokploy -> Environment)
#   ./infrastructure/deployment/init-env.sh <hostname>      write ./.env (mode 600) for a plain VPS; refuses to overwrite
#
# --stdout writes nothing to disk, so the secrets exist only in your terminal and then in Dokploy.
set -euo pipefail
cd "$(dirname "$0")/../.."

mode="file"; domain=""
case "${1:-}" in
  --stdout) mode="stdout" ;;
  "") echo "usage: $0 --stdout | <alfred-hostname>" >&2; exit 1 ;;
  *) domain="$1" ;;
esac

gen() { openssl rand -hex 24; }
render() {
  sed \
    -e "s|^ALFRED_DOMAIN=.*|ALFRED_DOMAIN=${domain:-unused-with-dokploy}|" \
    -e "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$(gen)|" \
    -e "s|^REDIS_PASSWORD=.*|REDIS_PASSWORD=$(gen)|" \
    -e "s|^API_OWNER_TOKEN=.*|API_OWNER_TOKEN=$(gen)|" \
    -e "s|^MCP_AUTH_TOKEN=.*|MCP_AUTH_TOKEN=$(gen)|" \
    -e "s|^APPROVAL_SIGNING_SECRET=.*|APPROVAL_SIGNING_SECRET=$(gen)|" \
    -e "s|^CLI_RUNNER_TOKEN=.*|CLI_RUNNER_TOKEN=$(gen)|" \
    -e "s|^CODING_RUNNER_TOKEN=.*|CODING_RUNNER_TOKEN=$(gen)|" \
    .env.example
}

if [ "$mode" = "stdout" ]; then
  render
  exit 0
fi

[ -e .env ] && { echo ".env already exists; refusing to overwrite." >&2; exit 1; }
umask 077
render > .env
echo "Wrote .env (mode 600). Your API owner token is stored in .env as API_OWNER_TOKEN."
