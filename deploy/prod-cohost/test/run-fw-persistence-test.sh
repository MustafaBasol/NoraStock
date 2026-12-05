#!/usr/bin/env bash
# Restart-persistence / fail-closed test for the NoraStock co-hosting firewall design. Touches NO host rule and starts NO docker daemon.
#   A. static assertions on the unit files and the compose file (bash only)
#   B. stack-watchdog.sh behaviour with stubbed systemctl/docker/egress-fw.sh (bash only, temp dir)
#   C. (needs docker + network access for apt) ONE throwaway `docker run --rm --cap-add NET_ADMIN ubuntu:24.04` container with its OWN network
#      namespace: shellcheck, systemd-analyze verify (as a file linter, systemd is NOT PID 1), and in-netns-fw-test.sh (rule level).
#      Skip C with NS_FWTEST_SKIP_CONTAINER=1.
# Prints PASS/FAIL, exit 1 on any FAIL. Results are recorded in firewall-restart-persistence-011.md (outside the repo).
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; PD="$(cd "$HERE/.." && pwd)"; SD="$PD/systemd"
FAILS=0; pass() { echo "PASS  $*"; }; fail() { echo "FAIL  $*"; FAILS=$((FAILS+1)); }
has() { grep -Eq -- "$2" "$1"; }        # has FILE REGEX
FWU="$SD/norastock-egress-fw.service"; STK="$SD/norastock-stack.service"; WD="$SD/norastock-stack-watchdog.service"; CMP="$PD/compose.prod-cohost.yml"

echo "== A. static: unit ordering / fail-closed wiring"
has "$FWU" '^Before=docker\.service' && pass "fw unit: Before=docker.service (rules exist before dockerd, no container can start unrestricted)" || fail "fw Before=docker"
has "$FWU" '^PartOf=docker\.service' && pass "fw unit: PartOf=docker.service (restart of docker re-runs the fw unit)" || fail "fw PartOf"
has "$FWU" '^WantedBy=.*docker\.service' && pass "fw unit: WantedBy=docker.service (start docker pulls the fw unit in)" || fail "fw WantedBy docker"
! has "$FWU" '^(Requires|Wants|BindsTo|After)=' && pass "fw unit: no Requires/Wants/BindsTo/After (no cycle with docker/network; a failing fw never blocks dockerd)" || fail "fw has hard deps"
! has "$FWU" '^ExecStop' && pass "fw unit: no ExecStop (stop/restart never lifts the rules)" || fail "fw ExecStop"
has "$FWU" '^ExecStart=.*egress-fw\.sh --apply$' && pass "fw unit: ExecStart --apply" || fail "fw ExecStart"
has "$STK" '^Requires=.*norastock-egress-fw\.service' && has "$STK" '^BindsTo=norastock-egress-fw\.service' && has "$STK" '^After=.*norastock-egress-fw\.service' && pass "stack unit: Requires + BindsTo + After fw unit" || fail "stack deps"
has "$STK" '^Requires=.*docker\.service' && pass "stack unit: Requires=docker.service (docker restart restarts the stack)" || fail "stack Requires docker"
pre="$(grep -n '^ExecStartPre=' "$STK" | head -1)"; up="$(grep -n '^ExecStart=.* up ' "$STK" | head -1 | cut -d: -f1)"
case "$pre" in *"egress-fw.sh --check") pass "stack unit: FIRST ExecStartPre is 'egress-fw.sh --check' (no compose up with an incomplete ruleset)" ;; *) fail "stack first ExecStartPre: $pre" ;; esac
[ "${pre%%:*}" -lt "$up" ] && pass "stack unit: check precedes compose up" || fail "check order"
! has "$WD" '^ExecCondition' && has "$WD" 'stack-watchdog\.sh' && pass "watchdog unit: no ExecCondition (the firewall safety net must also run while the fw unit is down)" || fail "watchdog ExecCondition"
has "$PD/stack-watchdog.sh" 'egress-fw\.sh|FW" --check' && has "$PD/stack-watchdog.sh" '"\$FW" --ensure' && pass "watchdog script asserts rules (--check) and repairs (--ensure)" || fail "watchdog assertion"
echo "== A. static: compose (read-only grep; compose.prod-cohost.yml is owned by another agent)"
n="$(grep -cE '^\s+restart:' "$CMP")"; bad="$(grep -E '^\s+restart:' "$CMP" | grep -vc 'restart: "no"')"
[ "$n" = 4 ] && [ "$bad" = 0 ] && pass "compose: 4 services, every restart: \"no\" (dockerd never starts them: a daemon restart/crash recovery cannot bypass the fw unit)" || fail "compose restart policy n=$n bad=$bad"
allp="$(awk '/^[[:space:]]+ports:/{f=1;next} f&&/^[[:space:]]+- /{print;next} f{f=0}' "$CMP")"
n_all="$(printf '%s\n' "$allp" | grep -c .)"; n_lo="$(printf '%s\n' "$allp" | grep -c '"127\.0\.0\.1:')"
[ "$n_all" = 1 ] && [ "$n_lo" = 1 ] && pass "compose: exactly one published port, bound to 127.0.0.1 explicitly (no 0.0.0.0, no [::])" || fail "compose ports all=$n_all loopback=$n_lo"
has "$CMP" 'external: true' && pass "compose: network external (docker/compose never creates a differently named bridge on recreate)" || fail "compose network"
echo "== A. ordering graph (After/Before/Requires/PartOf/BindsTo edges of the shipped units) has no cycle"
node - "$SD" <<'JS' && pass "no ordering cycle" || fail "ordering cycle"
const fs=require('fs'),p=require('path');const d=process.argv[2];const edges=[];// edge a->b : a must start before b
const add=(a,b)=>edges.push([a,b]);
for(const f of fs.readdirSync(d).filter(f=>/\.(service|timer)$/.test(f))){
  const t=fs.readFileSync(p.join(d,f),'utf8');
  for(const l of t.split('\n')){const m=/^(After|Before)=(.*)$/.exec(l.trim());if(!m)continue;
    for(const o of m[2].split(/\s+/).filter(Boolean)){ if(m[1]==='After')add(o,f);else add(f,o);} }}
// the PostgreSQL drop-in
const o=fs.readFileSync(p.join(d,'norastock-postgres.override.conf'),'utf8');
for(const l of o.split('\n')){const m=/^After=(.*)$/.exec(l.trim());if(m)for(const x of m[1].split(/\s+/).filter(Boolean))add(x,'postgresql@16-norastock.service');}
const g={};for(const[a,b]of edges){(g[a]=g[a]||[]).push(b);g[b]=g[b]||[];}
const st={};let cyc=null;const dfs=(n,path)=>{if(cyc)return;st[n]=1;for(const m of g[n]){if(st[m]===1){cyc=[...path,n,m];return}if(!st[m])dfs(m,[...path,n]);}st[n]=2};
for(const n of Object.keys(g))if(!st[n])dfs(n,[]);
if(cyc){console.error('cycle: '+cyc.join(' -> '));process.exit(1)}
JS

echo "== B. stack-watchdog.sh with stubs"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT; mkdir -p "$T/bin" "$T/root/deploy/prod-cohost"
cat >"$T/bin/systemctl" <<'S'
#!/bin/bash
# systemctl is-active --quiet UNIT : active iff file $T/active.UNIT exists
u="${@: -1}"; [ -e "$T/active.$u" ]
S
cat >"$T/bin/logger" <<'S'
#!/bin/bash
echo "$*" >>"$T/logger.out"
S
cat >"$T/bin/docker" <<'S'
#!/bin/bash
echo "docker $*" >>"$T/docker.calls"
case "$1" in
  info) [ -e "$T/docker.up" ] ;;
  ps) [ -e "$T/running" ] && cat "$T/running" ; true ;;
  stop) shift; rm -f "$T/running"; true ;;
  compose) case " $* " in
      *" stop"*) rm -f "$T/running"; echo "COMPOSE_STOP" >>"$T/actions" ;;
      *" ps --status running --services"*) [ -e "$T/svc" ] && cat "$T/svc"; true ;;
      *" up "*) echo "COMPOSE_UP $*" >>"$T/actions" ;;
    esac ;;
esac
S
cat >"$T/fw.sh" <<'S'
#!/bin/bash
echo "$1" >>"$T/fw.calls"
case "$1" in
  --check) [ "$(cat "$T/check_rc")" = 0 ] ;;
  --ensure) if [ "$(cat "$T/ensure_rc")" = 0 ]; then echo 0 >"$T/check_rc"; exit 0; else exit 1; fi ;;
esac
S
chmod +x "$T/bin/"* "$T/fw.sh"
wd() { # run the watchdog; args: scenario setup is done by the caller via files
  rm -f "$T/docker.calls" "$T/actions" "$T/fw.calls" "$T/logger.out" "$T/state"
  ( export T PATH="$T/bin:$PATH" NS_STACK_ROOT="$T/root" NS_FW_SCRIPT="$T/fw.sh" NS_WATCHDOG_STATE="$T/state"; bash "$PD/stack-watchdog.sh" >"$T/out" 2>&1 ); WRC=$?
}
reset() { rm -f "$T"/active.* "$T/running" "$T/svc" "$T/docker.up"; touch "$T/docker.up" "$T/active.norastock-egress-fw.service" "$T/active.norastock-stack.service"; echo 0 >"$T/check_rc"; echo 0 >"$T/ensure_rc"; printf 'api\nworker\nproxy\n' >"$T/svc"; }
reset; wd
[ "$WRC" = 0 ] && ! [ -e "$T/actions" ] && pass "B1 rules ok, all running: rc 0, no action" || fail "B1 rc=$WRC $(cat "$T/actions" 2>/dev/null)"
reset; printf 'api\nproxy\n' >"$T/svc"; wd
[ "$WRC" = 0 ] && grep -q 'COMPOSE_UP.*up -d --no-build --no-recreate --no-deps' "$T/actions" && grep -q worker "$T/actions" && ! grep -q migrate "$T/actions" && pass "B2 worker missing: recovered with --no-recreate --no-deps, migrate untouched" || fail "B2 rc=$WRC $(cat "$T/actions" 2>/dev/null)"
reset; rm -f "$T/active.norastock-egress-fw.service"; printf 'api\n' >"$T/svc"; wd
[ "$WRC" = 0 ] && ! [ -e "$T/actions" ] && grep -q 'firewall unit not active' "$T/out" && pass "B3 fw unit inactive but rules complete: no recovery started" || fail "B3 rc=$WRC"
reset; echo 1 >"$T/check_rc"; echo "c1" >"$T/running"; wd
[ "$WRC" = 0 ] && grep -q -- '--ensure' "$T/fw.calls" && ! [ -e "$T/actions" ] && grep -q 're-applied and verified' "$T/out" && pass "B4 rules missing, fw unit active: re-applied (--ensure), containers left running, rc 0" || fail "B4 rc=$WRC $(cat "$T/out")"
reset; echo 1 >"$T/check_rc"; echo 1 >"$T/ensure_rc"; echo "c1" >"$T/running"; wd
[ "$WRC" = 1 ] && grep -q COMPOSE_STOP "$T/actions" && [ ! -e "$T/running" ] && pass "B5 rules missing, re-apply fails: containers STOPPED (fail closed), rc 1" || fail "B5 rc=$WRC"
reset; rm -f "$T/active.norastock-egress-fw.service"; echo 1 >"$T/check_rc"; echo "c1" >"$T/running"; wd
[ "$WRC" = 1 ] && ! grep -q -- '--ensure' "$T/fw.calls" && grep -q COMPOSE_STOP "$T/actions" && pass "B6 rules missing AND fw unit down: no repair attempt, containers stopped, rc 1 (hand-started containers cannot run unrestricted)" || fail "B6 rc=$WRC"
reset; echo 1 >"$T/check_rc"; echo 1 >"$T/ensure_rc"; wd
[ "$WRC" = 1 ] && ! [ -e "$T/actions" ] && grep -q 'nothing to stop' "$T/out" && pass "B7 rules missing, nothing running: rc 1 (unit FAILED = visible), nothing stopped" || fail "B7 rc=$WRC"
reset; rm -f "$T/docker.up"; echo 1 >"$T/check_rc"; wd
[ "$WRC" = 0 ] && ! [ -e "$T/fw.calls" ] && grep -q 'docker not reachable' "$T/out" && pass "B8 docker daemon down (restart in progress): rc 0, no rule action" || fail "B8 rc=$WRC"
reset; printf 'api\n' >"$T/svc"; for i in 1 2 3 4 5; do date +%s; done >"$T/state"; ( export T PATH="$T/bin:$PATH" NS_STACK_ROOT="$T/root" NS_FW_SCRIPT="$T/fw.sh" NS_WATCHDOG_STATE="$T/state"; bash "$PD/stack-watchdog.sh" >"$T/out" 2>&1 ); WRC=$?
[ "$WRC" = 1 ] && grep -q 'restart-storm bound' "$T/out" && pass "B9 restart-storm bound still enforced" || fail "B9 rc=$WRC"

echo "== C. container (own netns): shellcheck + systemd-analyze verify + rule-level test"
if [ "${NS_FWTEST_SKIP_CONTAINER:-0}" = 1 ]; then echo "SKIP  C (NS_FWTEST_SKIP_CONTAINER=1)"
elif ! command -v docker >/dev/null 2>&1; then echo "SKIP  C (no docker CLI)"
else
  OUT="$T/c.out"
  ( cd "$PD" && tar -cf - egress-fw.sh lib-env.sh stack-watchdog.sh network-up.sh internal-ca.sh systemd test/in-netns-fw-test.sh ) \
  | MSYS_NO_PATHCONV=1 docker run --rm -i --cap-add NET_ADMIN ubuntu:24.04 bash -c '
      set -u; mkdir -p /pd && tar -C /pd -xf - && mv /pd/test/in-netns-fw-test.sh /pd/
      apt-get update -qq >/dev/null 2>&1; apt-get install -y -qq iptables iproute2 shellcheck systemd >/dev/null 2>&1 || { echo "FAIL  apt install"; exit 1; }
      echo "-- $(iptables --version)"
      shellcheck -x -S warning /pd/egress-fw.sh /pd/stack-watchdog.sh /pd/lib-env.sh /pd/network-up.sh /pd/in-netns-fw-test.sh && echo "PASS  shellcheck (severity warning) egress-fw.sh stack-watchdog.sh lib-env.sh network-up.sh in-netns-fw-test.sh" || echo "FAIL  shellcheck"
      # systemd-analyze verify = static unit linter; needs the referenced binaries and the other units to exist, so stub them (names/paths only).
      mkdir -p /opt/norastock/current/deploy/prod-cohost /etc/systemd/system/postgresql@16-norastock.service.d /usr/sbin
      for f in egress-fw.sh stack-watchdog.sh network-up.sh internal-ca.sh postgres-post-migrate.sql; do :>/opt/norastock/current/deploy/prod-cohost/$f; done
      chmod +x /opt/norastock/current/deploy/prod-cohost/*.sh
      cp /pd/systemd/*.service /pd/systemd/*.timer /pd/systemd/norastock.slice /etc/systemd/system/
      cp /pd/systemd/norastock-postgres.override.conf /etc/systemd/system/postgresql@16-norastock.service.d/override.conf
      printf "[Service]\nExecStart=/bin/true\n" >/etc/systemd/system/docker.service
      printf "[Service]\nExecStart=/bin/true\n" >/etc/systemd/system/postgresql@16-norastock.service
      [ -x /usr/bin/docker ] || printf "#!/bin/sh\n" >/usr/bin/docker; chmod +x /usr/bin/docker
      [ -x /usr/sbin/runuser ] || printf "#!/bin/sh\n" >/usr/sbin/runuser; chmod +x /usr/sbin/runuser; [ -x /usr/bin/psql ] || { printf "#!/bin/sh\n" >/usr/bin/psql; chmod +x /usr/bin/psql; }
      vout="$(cd /etc/systemd/system && systemd-analyze verify norastock-egress-fw.service norastock-network.service norastock-stack.service norastock-stack-watchdog.service norastock-stack-watchdog.timer norastock-tls-verify.service norastock-tls-verify.timer norastock.slice 2>&1)"; vrc=$?
      echo "$vout" | sed "s/^/   verify: /"
      [ "$vrc" = 0 ] && ! echo "$vout" | grep -Eqi "cycle|loop|ordering|dependency" && echo "PASS  systemd-analyze verify (rc 0, no cycle/ordering message)" || echo "FAIL  systemd-analyze verify rc=$vrc"
      bash /pd/in-netns-fw-test.sh
    ' 2>&1 | tee "$OUT"
  grep -q '^FAIL' "$OUT" && FAILS=$((FAILS+$(grep -c '^FAIL' "$OUT")))
  grep -q 'result: 0 failure' "$OUT" || { fail "C: in-netns rule test did not report 0 failures"; }
fi
echo "== result: $FAILS failure(s)"
exit $([ "$FAILS" -eq 0 ] && echo 0 || echo 1)
