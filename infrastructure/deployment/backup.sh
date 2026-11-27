#!/usr/bin/env bash
# Logical backup of PostgreSQL (the source of truth) into ./backups, keeping the newest N.
#   ./infrastructure/deployment/backup.sh [keep=14]
# Run it from cron (see docs/DEPLOYMENT.md). Redis holds only queues; it is rebuilt from Postgres.
set -euo pipefail
cd "$(dirname "$0")/../.."
set -a; . ./.env; set +a

keep="${1:-14}"
mkdir -p backups
out="backups/alfred-$(date -u +%Y%m%dT%H%M%SZ).dump"
docker compose exec -T postgres pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc > "$out.partial"
mv "$out.partial" "$out"
chmod 600 "$out"
ls -1t backups/alfred-*.dump | tail -n +$((keep + 1)) | xargs -r rm -f
echo "Backup written: $out"
