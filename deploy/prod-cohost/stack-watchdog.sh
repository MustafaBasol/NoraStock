#!/usr/bin/env bash
# Crash recovery + firewall assertion for the NoraStock containers (api, worker, proxy), run by norastock-stack-watchdog.service every 60 s.
#
# 1. SAFETY NET (always, whatever the unit states): the live kernel ruleset must be complete (egress-fw.sh --check). If it is not:
#      - firewall unit active  -> re-apply once (egress-fw.sh --ensure, idempotent) and log it loudly; ok again -> continue,
#      - otherwise / re-apply failed -> STOP every running norastock container (fail closed) and exit 1 (unit FAILED, visible to the probe).
#    Containers must never keep running while their egress restrictions are gone, whoever started them.
# 2. RECOVERY (only while norastock-egress-fw.service AND norastock-stack.service are active; defence in depth, never starts anything otherwise):
#    start missing api/worker/proxy with `up -d --no-build --no-recreate --no-deps` (NEVER `migrate`, never recreates). Restart-storm bound: at most
#    NS_WATCHDOG_MAX_RECOVERIES (default 5) recoveries per NS_WATCHDOG_WINDOW seconds (default 900); beyond that exit 1 and do nothing until the
#    window slides. Every action is logged (journal, tag norastock-watchdog).
set -Eeuo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="${NS_STACK_ROOT:-$(cd "$HERE/../.." && pwd)}"
ENVF="${NS_ENV_FILE:-/etc/norastock/prod.env}"
FW="${NS_FW_SCRIPT:-$HERE/egress-fw.sh}"          # override only for tests
STATE="${NS_WATCHDOG_STATE:-/run/norastock-watchdog/recoveries}"
MAX="${NS_WATCHDOG_MAX_RECOVERIES:-5}"; WINDOW="${NS_WATCHDOG_WINDOW:-900}"
PROJECT="${COMPOSE_PROJECT_NAME:-norastock}"
log() { logger -t norastock-watchdog -p daemon.notice -- "$*" 2>/dev/null || true; echo "$*"; }
DC=(docker compose --env-file "$ENVF" -f "$ROOT/deploy/prod-cohost/compose.prod-cohost.yml")
cd "$ROOT"

# dockerd restarting / not reachable: nothing can be running unmanaged, nothing to assert (the rules are checked again on the next tick).
docker info >/dev/null 2>&1 || { echo "watchdog: docker not reachable: doing nothing"; exit 0; }

running_ids() { docker ps -q --filter "label=com.docker.compose.project=$PROJECT" --filter status=running 2>/dev/null || true; }

# ---- 1. firewall safety net ----------------------------------------------------------------------------------------------------------
if ! "$FW" --check >/dev/null 2>&1; then
  details="$("$FW" --check 2>&1 || true)"
  log "watchdog: FIREWALL RULES INCOMPLETE: $(printf '%s' "$details" | tr '\n' ';')"
  repaired=0
  if systemctl is-active --quiet norastock-egress-fw.service; then
    if "$FW" --ensure >/dev/null 2>&1; then repaired=1; log "watchdog: firewall rules re-applied and verified"; fi
  fi
  if [ "$repaired" -ne 1 ]; then
    ids="$(running_ids)"
    if [ -n "$ids" ]; then
      log "watchdog: rules still incomplete (or firewall unit not active): STOPPING norastock containers (fail closed)"
      "${DC[@]}" stop >/dev/null 2>&1 || true
      # belt and braces: anything of the project still running (e.g. started outside compose) is stopped directly
      still="$(running_ids)"; [ -z "$still" ] || docker stop $still >/dev/null 2>&1 || true
    else
      log "watchdog: rules incomplete, no norastock container running: nothing to stop"
    fi
    exit 1
  fi
fi

# ---- 2. crash recovery -----------------------------------------------------------------------------------------------------------------
systemctl is-active --quiet norastock-egress-fw.service || { echo "watchdog: firewall unit not active: doing nothing"; exit 0; }
systemctl is-active --quiet norastock-stack.service || { echo "watchdog: stack unit not active: doing nothing"; exit 0; }
running="$("${DC[@]}" ps --status running --services 2>/dev/null | sort | tr '\n' ' ')"
missing=""; for s in api worker proxy; do case " $running" in *" $s "*) ;; *) missing="$missing $s" ;; esac; done
[ -n "$missing" ] || exit 0
mkdir -p "$(dirname "$STATE")"; now="$(date +%s)"; touch "$STATE"
recent="$(awk -v n="$now" -v w="$WINDOW" '$1>=n-w' "$STATE")"
count="$(printf '%s' "$recent" | grep -c . || true)"
if [ "$count" -ge "$MAX" ]; then
  log "watchdog: restart-storm bound reached ($count recoveries in ${WINDOW}s); NOT restarting:$missing"; exit 1
fi
{ [ -z "$recent" ] || printf '%s\n' "$recent"; echo "$now"; } >"$STATE.tmp" && mv "$STATE.tmp" "$STATE"
log "watchdog: recovering missing services:$missing (recovery $((count+1))/$MAX in ${WINDOW}s)"
# api+worker first (waits for api health), proxy afterwards: nginx resolves the api upstream at start. --no-deps: migrate is never touched.
for s in $missing; do [ "$s" = proxy ] || echo "$s"; done | xargs -r "${DC[@]}" up -d --no-build --no-recreate --no-deps --wait --wait-timeout 120
case "$missing" in *proxy*) "${DC[@]}" up -d --no-build --no-recreate --no-deps --wait --wait-timeout 120 proxy ;; esac
log "watchdog: recovery finished"
