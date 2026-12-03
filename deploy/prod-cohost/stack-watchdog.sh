#!/usr/bin/env bash
# Crash recovery for the NoraStock containers (api, worker, proxy), run by norastock-stack-watchdog.service every 60 s.
# The unit's ExecCondition guarantees norastock-egress-fw.service AND norastock-stack.service are active; this script re-checks both (defence
# in depth) and NEVER runs `migrate` (--no-deps) and never creates/recreates anything beyond starting missing containers (--no-recreate).
# Restart-storm bound: at most NS_WATCHDOG_MAX_RECOVERIES (default 5) recoveries per NS_WATCHDOG_WINDOW seconds (default 900); beyond that the
# script exits 1 (unit FAILED, visible to the probe) and does nothing until the window slides. Every recovery is logged (journal, tag norastock-watchdog).
set -Eeuo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="${NS_STACK_ROOT:-$(cd "$HERE/../.." && pwd)}"
ENVF="${NS_ENV_FILE:-/etc/norastock/prod.env}"
STATE="${NS_WATCHDOG_STATE:-/run/norastock-watchdog/recoveries}"
MAX="${NS_WATCHDOG_MAX_RECOVERIES:-5}"; WINDOW="${NS_WATCHDOG_WINDOW:-900}"
log() { logger -t norastock-watchdog -p daemon.notice -- "$*" 2>/dev/null || true; echo "$*"; }
systemctl is-active --quiet norastock-egress-fw.service || { echo "watchdog: firewall unit not active: doing nothing"; exit 0; }
systemctl is-active --quiet norastock-stack.service || { echo "watchdog: stack unit not active: doing nothing"; exit 0; }
DC=(docker compose --env-file "$ENVF" -f "$ROOT/deploy/prod-cohost/compose.prod-cohost.yml")
cd "$ROOT"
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
