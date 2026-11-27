#!/usr/bin/env bash
# Restore a backup made by backup.sh. DESTRUCTIVE: replaces the current database contents.
#   ./infrastructure/deployment/restore.sh backups/alfred-<timestamp>.dump
set -euo pipefail
cd "$(dirname "$0")/../.."
set -a; . ./.env; set +a

file="${1:?usage: $0 <dump-file>}"
[ -f "$file" ] || { echo "no such file: $file" >&2; exit 1; }

read -r -p "This REPLACES database '${POSTGRES_DB}'. Type the database name to continue: " confirm
[ "$confirm" = "$POSTGRES_DB" ] || { echo "aborted."; exit 1; }

docker compose stop api
docker compose exec -T postgres pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists --no-owner < "$file"
docker compose up -d api
echo "Restore complete."
