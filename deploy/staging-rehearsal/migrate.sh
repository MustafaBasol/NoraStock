#!/usr/bin/env bash
# NORASTOCK-STAGING-006 staging cutover rehearsal driver (synthetic data). Runs the REAL tools of both repositories, phase by phase,
# over an organization list. Never prints a secret. Every phase writes per-org JSON under migration/reports/<org>/.
#   migrate.sh <phase> <org-list-file>
# phases: export | scan | nsprovision | dryrun | apply | reconcile | export2 | activate | sync | status
#
# NORASTOCK-011 fix (SPEC-011-REBASELINE section 5): the original driver ran `rm -rf /migration/<root>/<org>` before every export, which destroyed
# the very bundle an earlier apply/reconcile report referenced (evidence loss). Now:
#   * export / export2 NEVER delete anything. They write to the run-specific directory <root>/<org>/<exportRunId>/ through the exporter's
#     --out-root (immutable: the exporter refuses an existing run directory) and record the new directory in reports/<org>/<root>.path.
#   * every later phase resolves its bundle from that pointer (exactly the bundle that was exported), or, when no pointer exists, the
#     lexicographically latest run directory of the organization (run ids start with a UTC timestamp); a missing referenced bundle REFUSES
#     the organization (never a silent fallback to another bundle).
#   * a bundle that a report references is never deleted (retention: docs/migration/rebaseline.md).
set -euo pipefail
PH=${1:?phase}; LIST=${2:?org list file}
NM=${NM:-/srv/noramedi-staging}; NSB=${NSB:-/srv/norastock-staging}; M=$NSB/migration
mkdir -p $M/bundles $M/bundles2 $M/reports; chmod 1777 $M/bundles $M/bundles2 $M/reports
while read -r o; do [ -n "$o" ] && mkdir -p $M/reports/$o && chmod 1777 $M/reports/$o; done < "$LIST"
cp "$LIST" $M/orgs.list; chmod 644 $M/orgs.list
RO_PW=$(cat $NM/env/norastock/export-ro.password); SUBJ=$(cat $NM/env/norastock/subject-ref.key)
RO_URL="postgresql://norastock_export_ro:${RO_PW}@postgres:5432/noramedi_staging"
export STG_RELEASE=$(readlink -f $NM/current) STG_SHA=$(basename "$(readlink -f $NM/current)") NS_TAG=$(cat $NSB/current-sha)
NMRUN="docker compose -f $NM/compose.yaml --env-file $NM/env/compose.env --profile tools run --rm --no-deps -v $M:/migration"
NSRUN="docker compose -f $NSB/compose.yaml --profile tools run --rm --no-deps"
NS_DB_URL=$(sed -n 's/^DATABASE_URL=//p' $NSB/env/norastock.env)
# Container-side helper: resolve <root> <org> -> bundle directory relative to /migration (pointer first, else latest run directory).
# Fails (non-zero) when nothing resolves or the resolved bundle has no manifest.json.
RESOLVE='resolve() { local root=$1 o=$2 p=""; if [ -f /migration/reports/$o/$root.path ]; then p=$(cat /migration/reports/$o/$root.path); else p=$(ls -1d /migration/$root/$o/*/ 2>/dev/null | sort | tail -n 1 | sed "s#^/migration/##; s#/\$##"); fi; [ -n "$p" ] && [ -f /migration/$p/manifest.json ] || return 1; echo "$p"; };'
case $PH in
export|export2)
  OUT=bundles; [ $PH = export2 ] && OUT=bundles2
  $NMRUN -e NORAMEDI_EXPORT_DATABASE_URL="$RO_URL" -e NORASTOCK_SUBJECT_REF_KEY="$SUBJ" tools "$RESOLVE cd /app && while read -r o; do [ -z \"\$o\" ] && continue; \
    before=\$(ls -1 /migration/$OUT/\$o 2>/dev/null | sort); \
    if server/node_modules/.bin/tsx scripts/norastock-export/export.ts --organization-id \$o --out-root /migration/$OUT --i-understand-this-is-read-only > /migration/reports/\$o/$PH.log 2>&1; then \
      new=\$(ls -1 /migration/$OUT/\$o 2>/dev/null | sort | grep -vxF \"\$before\"); \
      if [ \$(printf '%s\n' \"\$new\" | grep -c .) = 1 ] && [ -f /migration/$OUT/\$o/\$new/manifest.json ]; then echo \"$OUT/\$o/\$new\" > /migration/reports/\$o/$OUT.path; echo \"$PH OK \$o \$new\"; else echo \"$PH FAIL \$o (no unique new run directory)\"; fi; \
    else echo \"$PH FAIL \$o\"; tail -3 /migration/reports/\$o/$PH.log; fi; done < /migration/orgs.list" ;;
scan)
  $NSRUN -e NORAMEDI_SCAN_SOURCE_DATABASE_URL="$RO_URL" -e NORASTOCK_SUBJECT_REF_KEY="$SUBJ" tools "$RESOLVE cd /app/apps/api && while read -r o; do [ -z \"\$o\" ] && continue; \
    B=\$(resolve bundles \$o) || { echo \"scan REFUSED \$o (referenced bundle missing)\"; continue; }; \
    if ../../node_modules/.bin/tsx scripts/migration/privacy-scan.ts --bundle /migration/\$B --source-from-database --json-out /migration/reports/\$o/privacy.json > /migration/reports/\$o/privacy.log 2>&1; then echo \"scan CLEAN \$o\"; else echo \"scan FAIL \$o\"; tail -3 /migration/reports/\$o/privacy.log; fi; done < /migration/orgs.list" ;;
nsprovision)
  $NMRUN -e NORASTOCK_INTEGRATION_ENABLED=true \
    tools "cd /app/server && while read -r o; do [ -z \"\$o\" ] && continue; node --import tsx staging-tools/norastockProvisionOrg.ts --org \$o 2>&1 | tail -1; done < /migration/orgs.list" ;;
dryrun|apply)
  EXTRA=""; [ $PH = apply ] && EXTRA="--apply --confirm-database norastock"
  $NSRUN -e NORASTOCK_IMPORT_DATABASE_URL="$NS_DB_URL" tools "$RESOLVE cd /app/apps/api && while read -r o; do [ -z \"\$o\" ] && continue; \
    B=\$(resolve bundles \$o) || { echo \"$PH REFUSED \$o (referenced bundle missing)\"; continue; }; \
    SHA=\$(node -e \"process.stdout.write(require('crypto').createHash('sha256').update(require('fs').readFileSync('/migration/'+process.argv[1]+'/manifest.json','utf8')).digest('hex'))\" \$B); \
    if ../../node_modules/.bin/tsx scripts/migration/import.ts --bundle /migration/\$B --integration-issuer noramedi-staging --expect-manifest-sha256 \$SHA --allow-remote-target $EXTRA --json-out /migration/reports/\$o/$PH.json > /migration/reports/\$o/$PH.log 2>&1; then echo \"$PH OK \$o \$SHA\"; else echo \"$PH FAIL \$o\"; tail -4 /migration/reports/\$o/$PH.log; fi; done < /migration/orgs.list" ;;
reconcile)
  $NSRUN -e NORASTOCK_IMPORT_DATABASE_URL="$NS_DB_URL" tools "$RESOLVE cd /app/apps/api && while read -r o; do [ -z \"\$o\" ] && continue; \
    B=\$(resolve bundles \$o) || { echo \"reconcile REFUSED \$o (referenced bundle missing)\"; continue; }; \
    ../../node_modules/.bin/tsx scripts/migration/reconcile.ts --bundle /migration/\$B --integration-issuer noramedi-staging --allow-remote-target --json-out /migration/reports/\$o/reconcile.json > /migration/reports/\$o/reconcile.log 2>&1; rc=\$?; echo \"reconcile rc=\$rc \$o\"; [ \$rc = 0 ] || tail -4 /migration/reports/\$o/reconcile.log; done < /migration/orgs.list" ;;
activate)
  EDGE=$(sed -n 's/^user=//p' $NM/env/owner-access.txt):$(sed -n 's/^password=//p' $NM/env/owner-access.txt)
  PW=$(sed -n 's/^STG_SEED_PASSWORD=//p' $NM/env/app.env); B=https://staging.noramedi.com; J=$(mktemp -d); trap 'rm -rf $J' EXIT
  while read -r o; do [ -z "$o" ] && continue
    EMAIL=$(docker exec noramedi-staging-postgres-1 psql -U stg_owner -d noramedi_staging -At -c "select email from \"User\" where \"organizationId\"='$o' and role='OWNER' and \"isActive\" order by \"createdAt\" limit 1")
    # honour the login rate limiter: pace every login and back off on 429 (never hammer; a still-throttled org is reported, not skipped)
    for try in 1 2 3 4 5 6; do rm -f $J/c; l=$(curl -s -u "$EDGE" -m 20 -c $J/c -o /dev/null -w '%{http_code}' -H "Origin: $B" -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"$PW\"}" $B/api/auth/login); [ "$l" = 429 ] || break; sleep $((30*try)); done; sleep ${ACTIVATE_PACE_SECONDS:-4}
    CSRF=$(curl -s -u "$EDGE" -m 20 -b $J/c -c $J/c -H "Origin: $B" $B/api/auth/csrf | jq -r .csrfToken)
    t0=$(date +%s%3N); r=$(curl -s -u "$EDGE" -m 60 -b $J/c -o $M/reports/$o/activate.json -w '%{http_code}' -X POST -H "Origin: $B" -H "X-CSRF-Token: $CSRF" -H 'Content-Type: application/json' -d '{}' $B/api/norastock/provision); t1=$(date +%s%3N)
    echo "activate $o login=$l provision=$r $((t1-t0))ms $(head -c 200 $M/reports/$o/activate.json)"
  done < "$LIST" ;;
sync)
  $NMRUN -e NORASTOCK_INTEGRATION_ENABLED=true ${NORASTOCK_POST_CUTOVER:+-e NORASTOCK_POST_CUTOVER} \
    tools "cd /app/server && node --import tsx src/scripts/norastockProjectionSync.ts ${3:-} 2>&1 | tail -15" ;;
status)
  docker exec noramedi-staging-postgres-1 psql -U stg_owner -d noramedi_staging -At -F' ' -c "select status, count(*) from \"NorastockClinicLink\" group by 1"
  docker exec noramedi-staging-postgres-1 psql -U stg_owner -d noramedi_staging -At -F' ' -c "select completeness, count(*), count(\"vemProjectionInitializedAt\") from \"NorastockSyncCursor\" group by 1" ;;
*) echo "unknown phase"; exit 2 ;;
esac
