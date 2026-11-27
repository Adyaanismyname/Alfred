#!/usr/bin/env bash
# Prepares an isolated `alfred_test` database (never your real one) on the dev Postgres and
# applies all migrations. Prints the env vars the DB-backed tests need.
#   docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d postgres redis
#   eval "$(./infrastructure/deployment/test-db.sh)" && pnpm test
set -euo pipefail
cd "$(dirname "$0")/../.."
set -a; . ./.env; set +a

psql_in() { docker compose exec -T postgres psql -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 "$@"; }
exists=$(psql_in -tAc "select 1 from pg_database where datname='alfred_test'" | tr -d '[:space:]')
[ "$exists" = "1" ] || psql_in -c 'create database alfred_test' >&2

url="postgresql://$POSTGRES_USER:$POSTGRES_PASSWORD@127.0.0.1:5433/alfred_test"
(cd packages/database && DATABASE_URL="$url" npx prisma migrate deploy >&2)

echo "export TEST_DATABASE_URL='$url'"
echo "export TEST_REDIS_URL='redis://:$REDIS_PASSWORD@127.0.0.1:6380/15'"
