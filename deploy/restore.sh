#!/usr/bin/env bash
# Restore a custom-format dump into the (empty, freshly created) database of the staging stack.
# Stop api+worker first; start postgres alone; then run this; then `up -d` the rest. See docs/operations/backup-restore.md.
# usage: deploy/restore.sh <dump> [compose-project=nsstaging]
set -euo pipefail
cd "$(dirname "$0")/.."
DUMP="${1:?dump file}"; P="${2:-nsstaging}"; ENV_FILE="${ENV_FILE:-deploy/staging.env}"
set -a; . "$ENV_FILE"; set +a
docker compose -p "$P" --env-file "$ENV_FILE" -f deploy/compose.staging.yml exec -T postgres \
  pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --exit-on-error < "$DUMP"
echo "restored $DUMP"
