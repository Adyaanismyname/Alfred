#!/usr/bin/env bash
# PLAIN-VPS ONLY (docker-compose.standalone.yml with nginx). If you use Dokploy, do not use this: Dokploy
# pulls from GitHub and deploys for you.
#
# Deploy a git ref on the VPS. Run from the repository checkout (the GitHub workflow does this over SSH).
#
#   ./infrastructure/deployment/deploy.sh [ref]       deploy ref (default: origin/main)
#   ./infrastructure/deployment/deploy.sh --check     preflight only, change nothing
#   ./infrastructure/deployment/deploy.sh --rollback  redeploy the previously deployed commit
#
# Order: preflight -> backup database -> fetch + fast-forward -> rebuild/recreate -> wait for health.
# Database migrations are forward-only and run in the `migrate` container before the API starts;
# a rollback redeploys old code but does NOT undo migrations (restore a backup if you need that).
set -euo pipefail
cd "$(dirname "$0")/../.."
DC="docker compose -f docker-compose.yml -f docker-compose.standalone.yml"

mode="deploy"; ref="origin/main"
case "${1:-}" in
  --check) mode="check" ;;
  --rollback) mode="rollback" ;;
  "") ;;
  -*) echo "unknown option $1" >&2; exit 2 ;;
  *) ref="$1" ;;
esac

die() { echo "deploy: $*" >&2; exit 1; }
say() { echo "==> $*"; }

# ---------------------------------------------------------------- preflight
say "preflight"
command -v docker >/dev/null || die "docker is not installed"
docker compose version >/dev/null 2>&1 || die "docker compose v2 is required"
command -v git >/dev/null || die "git is not installed"
[ -f .env ] || die ".env is missing. Run ./infrastructure/deployment/init-env.sh <your-domain>"
if grep -q "CHANGE_ME" .env; then die ".env still contains CHANGE_ME placeholders"; fi
set -a; . ./.env; set +a
for v in ALFRED_DOMAIN POSTGRES_PASSWORD REDIS_PASSWORD API_OWNER_TOKEN MCP_AUTH_TOKEN APPROVAL_SIGNING_SECRET; do
  [ -n "${!v:-}" ] || die "$v is empty in .env"
done
[ "$(stat -c '%a' .env 2>/dev/null || stat -f '%Lp' .env)" = "600" ] || echo "warning: .env should be mode 600" >&2
$DC config --quiet || die "docker-compose.yml does not validate with this .env"
if [ -z "${GROQ_API_KEY:-}" ] || [ -z "${GROQ_MODEL_FAST:-}" ]; then
  echo "warning: GROQ_* is not configured; the agent-worker will refuse to start (the API will still queue runs)." >&2
fi
if [ ! -e "infrastructure/nginx/certs/live/${ALFRED_DOMAIN}/fullchain.pem" ]; then
  die "no TLS certificate for ${ALFRED_DOMAIN}. Run ./infrastructure/deployment/issue-cert.sh ${ALFRED_DOMAIN} <email> first"
fi
[ "$mode" = "check" ] && { say "preflight OK"; exit 0; }

# ---------------------------------------------------------------- code
before="$(git rev-parse HEAD)"
if [ "$mode" = "rollback" ]; then
  [ -f .deploy-previous ] || die "no previous deployment recorded (.deploy-previous)"
  target="$(cat .deploy-previous)"
  say "rolling back to $target"
  git checkout --quiet "$target"
else
  say "fetching $ref"
  git fetch --quiet --tags origin
  # Prefer the remote branch (a local "main" on the VPS may be stale), then a tag or commit SHA.
  if target="$(git rev-parse --verify --quiet "origin/${ref#origin/}^{commit}")"; then
    # Branch deploys must be a fast-forward of what is already checked out (no history rewrites).
    git merge-base --is-ancestor "$before" "$target" || die "$ref is not a fast-forward of the current checkout ($before)"
  else
    target="$(git rev-parse --verify --quiet "${ref}^{commit}")" || die "unknown ref: $ref"
  fi
  git checkout --quiet "$target"
fi
say "now at $(git rev-parse --short HEAD): $(git log -1 --format=%s)"

# ---------------------------------------------------------------- backup, then deploy
if $DC ps --status running --services 2>/dev/null | grep -qx postgres; then
  say "backing up the database before changing anything"
  ./infrastructure/deployment/backup.sh >/dev/null || die "backup failed; aborting before touching the running stack"
else
  say "postgres is not running (first deploy?): skipping backup"
fi

say "building and starting"
$DC up -d --build --remove-orphans

# ---------------------------------------------------------------- wait for health
say "waiting for services to become healthy"
deadline=$((SECONDS + 240))
while :; do
  # '|' separated so an empty Health field cannot shift the columns. The one-shot `migrate` job is expected to exit.
  bad="$($DC ps -a --format '{{.Service}}|{{.State}}|{{.Health}}' | awk -F'|' '$1!="migrate" && !($2=="running" && $3=="healthy") {print $1}')"
  [ -z "$bad" ] && break
  if [ $SECONDS -ge $deadline ]; then
    echo "not healthy: ${bad:-}" >&2
    docker compose ps >&2
    $DC logs --tail 40 ${bad:-} >&2 || true
    echo "deploy: FAILED. Previous commit was $before. Run: $0 --rollback" >&2
    [ "$mode" = "deploy" ] && echo "$before" > .deploy-previous
    exit 1
  fi
  sleep 5
done

[ "$mode" = "deploy" ] && echo "$before" > .deploy-previous
$DC ps --format 'table {{.Service}}\t{{.Status}}'
say "deployed $(git rev-parse --short HEAD)"
