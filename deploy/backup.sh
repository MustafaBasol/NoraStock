#!/usr/bin/env bash
# Logical backup (pg_dump custom format) of the running staging stack -> ./backups/norastock-<UTC timestamp>.dump
# usage: deploy/backup.sh [compose-project=nsstaging]  (env: ENV_FILE=deploy/staging.env)
set -euo pipefail
cd "$(dirname "$0")/.."
P="${1:-nsstaging}"; ENV_FILE="${ENV_FILE:-deploy/staging.env}"
set -a; . "$ENV_FILE"; set +a
mkdir -p backups
OUT="backups/norastock-$(date -u +%Y%m%dT%H%M%SZ).dump"
docker compose -p "$P" --env-file "$ENV_FILE" -f deploy/compose.staging.yml exec -T postgres \
  pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom --no-owner > "$OUT"
docker compose -p "$P" --env-file "$ENV_FILE" -f deploy/compose.staging.yml exec -T postgres pg_restore --list < "$OUT" > /dev/null   # fails (set -e) if the dump is unreadable
chmod 600 "$OUT"; echo "$OUT ($(du -h "$OUT" | cut -f1))"
