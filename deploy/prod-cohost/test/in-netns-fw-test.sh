#!/usr/bin/env bash
# Rule-level persistence test for egress-fw.sh. Runs INSIDE a throwaway `docker run --rm --cap-add NET_ADMIN` container (its OWN network
# namespace: the host's / Docker Desktop's rules are never touched). No dockerd runs here: the docker side is EMULATED with the same iptables
# operations dockerd performs on start (create DOCKER-USER if missing, never flush it, append RETURN, ensure FORWARD -> DOCKER-USER, flush and
# rebuild its OWN chains). That emulation is an assumption documented in firewall-restart-persistence-011.md, not proof about dockerd.
# Driven by run-fw-persistence-test.sh (copies egress-fw.sh, lib-env.sh and this file to /pd). Prints PASS/FAIL per check, exit 1 on any FAIL.
set -uo pipefail
PD=/pd; FW="$PD/egress-fw.sh"; ENVF=/tmp/prod.env.test; FAILS=0
pass() { echo "PASS  $*"; }; fail() { echo "FAIL  $*"; FAILS=$((FAILS+1)); }
cat >"$ENVF" <<'ENV'
NS_BRIDGE=br-norastock
NS_NET_SUBNET=172.30.50.0/24
NS_DB_HOST=172.30.50.1
NS_DB_PORT=5433
NS_NORAMEDI_PUBLIC_IP=203.0.113.10
NS_SMTP_IPS=198.51.100.5
SMTP_PORT=587
NS_DNS_RESOLVERS=198.51.100.53
ENV
fw() { "$FW" --env-file "$ENVF" "$@"; }
snap() { { iptables-save | grep -E 'NORASTOCK|DOCKER-USER' | sed 's/\[[0-9]*:[0-9]*\]//' | sort; } ; }
reset_all() { iptables -F; iptables -X 2>/dev/null; iptables -P FORWARD ACCEPT; ip6tables -F; ip6tables -X 2>/dev/null; }

# ---- emulation of dockerd's firewall setup at (re)start (libnetwork bridge driver, iptables backend) ------------------------------------
docker_start() {
  iptables -S DOCKER-USER >/dev/null 2>&1 || iptables -N DOCKER-USER             # created only when missing, NEVER flushed
  for c in DOCKER DOCKER-FORWARD DOCKER-ISOLATION-STAGE-1; do iptables -N $c 2>/dev/null || iptables -F $c; done   # its own chains: flushed + rebuilt
  iptables -A DOCKER-FORWARD -o br-norastock -j ACCEPT                            # stand-in for the per-network accept rules
  iptables -C DOCKER-USER -j RETURN 2>/dev/null || iptables -A DOCKER-USER -j RETURN
  iptables -C FORWARD -j DOCKER-USER 2>/dev/null || iptables -I FORWARD 1 -j DOCKER-USER
  iptables -C FORWARD -j DOCKER-FORWARD 2>/dev/null || iptables -A FORWARD -j DOCKER-FORWARD
  ip6tables -S DOCKER-USER >/dev/null 2>&1 || ip6tables -N DOCKER-USER 2>/dev/null
  ip6tables -C DOCKER-USER -j RETURN 2>/dev/null || ip6tables -A DOCKER-USER -j RETURN
  ip6tables -C FORWARD -j DOCKER-USER 2>/dev/null || ip6tables -I FORWARD 1 -j DOCKER-USER
}
docker_stop() { :; }   # dockerd stop removes none of the above (bridge devices and filter rules stay in the kernel)
firstrules() { iptables -S "$1" | grep -v '^-[NP] ' | sed -n "1,${2}p"; }

echo "== 1. fw unit runs BEFORE docker: DOCKER-USER does not exist yet"
reset_all
fw --apply >/dev/null && pass "apply with no DOCKER-USER chain (creates it) rc 0" || fail "apply before docker"
iptables -S DOCKER-USER >/dev/null 2>&1 && pass "DOCKER-USER created by egress-fw.sh" || fail "DOCKER-USER not created"
fw --check >/dev/null 2>&1 && fail "--check passed although FORWARD has no jump to DOCKER-USER (docker not started)" || pass "--check FAILS before docker installed FORWARD -> DOCKER-USER (rules would be dead code)"
out="$(fw --check 2>&1)"; case "$out" in *"no jump to DOCKER-USER"*) pass "--check names the missing FORWARD jump" ;; *) fail "message" ;; esac

echo "== 2. dockerd starts (emulated): rules intact, check complete"
docker_start
fw --check >/dev/null 2>&1 && pass "--check rc 0 after docker start" || { fail "--check after docker start"; fw --check; }
firstrules DOCKER-USER 2 | sort | tr '\n' '|' | grep -q '^-A DOCKER-USER -i br-norastock -j NORASTOCK-EGRESS|-A DOCKER-USER -o br-norastock -j NORASTOCK-EGRESS-IN|$' && pass "DOCKER-USER: our two jumps are rules 1-2, docker's RETURN is last" || { fail "jump order"; iptables -S DOCKER-USER; }
[ "$(iptables -S DOCKER-USER | tail -n1)" = "-A DOCKER-USER -j RETURN" ] && pass "docker appended RETURN after our jumps" || fail "RETURN position"
firstrules INPUT 1 | grep -q -- '-i br-norastock -j NORASTOCK-INPUT' && pass "INPUT: NORASTOCK-INPUT jump is rule 1" || fail "INPUT jump"
ip6tables -C DOCKER-USER -i br-norastock -j DROP 2>/dev/null && pass "ip6tables DOCKER-USER -i br-norastock -j DROP present" || fail "ip6 rule"

echo "== 3. docker RESTART (emulated stop + start): ruleset byte-identical"
A="$(snap)"; docker_stop; docker_start; docker_stop; docker_start; B="$(snap)"
[ "$A" = "$B" ] && pass "iptables-save of NORASTOCK*/DOCKER-USER identical across two daemon restarts" || { fail "ruleset changed across docker restart"; diff <(echo "$A") <(echo "$B"); }
fw --check >/dev/null 2>&1 && pass "--check rc 0 after restarts" || fail "--check after restarts"

echo "== 4. unit re-run on docker restart (PartOf): apply is idempotent, no duplicate jumps, no gap"
A="$(snap)"; fw --apply >/dev/null && fw --apply >/dev/null; B="$(snap)"
[ "$A" = "$B" ] && pass "apply x2 over a live ruleset: identical (no duplicates)" || { fail "apply not idempotent"; diff <(echo "$A") <(echo "$B"); }

echo "== 5. third party flushes the jumps (ufw/netfilter reload, iptables -F)"
iptables -F DOCKER-USER; iptables -F INPUT
fw --check >/dev/null 2>&1 && fail "--check passed with flushed DOCKER-USER/INPUT" || pass "--check detects flushed jumps (rc 1)"
out="$(fw --check 2>&1)"; n_miss="$(printf '%s
' "$out" | grep -c 'jump missing')"
[ "$n_miss" = 3 ] && pass "all three jumps reported missing" || fail "missing count"
fw --ensure >/dev/null 2>&1 && pass "--ensure repairs (rc 0)" || fail "--ensure"
fw --check >/dev/null 2>&1 && pass "--check rc 0 after --ensure" || fail "check after ensure"
[ "$(iptables -S DOCKER-USER | grep -c NORASTOCK)" = 2 ] && pass "exactly two NORASTOCK jumps in DOCKER-USER" || fail "dup/missing jumps"

echo "== 6. a jump is shadowed (another tool inserts an ACCEPT in front)"
iptables -I INPUT 1 -i br-norastock -p tcp --dport 22 -j ACCEPT
fw --check >/dev/null 2>&1 && fail "--check passed with a shadowed INPUT jump" || pass "--check detects the shadowed INPUT jump"
out="$(fw --check 2>&1)"; case "$out" in *shadowed*) pass "message says shadowed" ;; *) fail "shadow message" ;; esac
fw --ensure >/dev/null 2>&1 && pass "--ensure re-orders (rc 0)" || fail "ensure reorder"
firstrules INPUT 1 | grep -q 'NORASTOCK-INPUT' && pass "NORASTOCK-INPUT is rule 1 again" || fail "INPUT order"
[ "$(iptables -S INPUT | grep -c NORASTOCK-INPUT)" = 1 ] && pass "no stale duplicate NORASTOCK-INPUT jump" || fail "stale dup"
iptables -S INPUT | grep -q -- '--dport 22 -j ACCEPT' && pass "the foreign rule is kept (only ours moved)" || fail "foreign rule lost"
iptables -D INPUT -i br-norastock -p tcp --dport 22 -j ACCEPT
iptables -I DOCKER-USER 1 -j ACCEPT
iptables -I DOCKER-USER 1 -j ACCEPT
fw --check >/dev/null 2>&1 && fail "--check passed with ACCEPT rules in front of the jumps" || pass "--check detects 2 foreign rules in front of DOCKER-USER jumps"
fw --ensure >/dev/null 2>&1 && fw --check >/dev/null 2>&1 && pass "--ensure restores order in DOCKER-USER" || fail "ensure DOCKER-USER order"
[ "$(iptables -S DOCKER-USER | grep -c NORASTOCK)" = 2 ] && pass "still exactly two jumps" || fail "dups in DOCKER-USER"
while iptables -D DOCKER-USER -j ACCEPT 2>/dev/null; do :; done

echo "== 7. a NORASTOCK chain is emptied / its DROP removed"
iptables -F NORASTOCK-EGRESS
fw --check >/dev/null 2>&1 && fail "--check passed with an emptied chain" || pass "--check detects emptied NORASTOCK-EGRESS"
fw --ensure >/dev/null 2>&1 && fw --check >/dev/null 2>&1 && pass "--ensure rebuilds the chain" || fail "chain rebuild"
iptables -D NORASTOCK-INPUT -j DROP
fw --check >/dev/null 2>&1 && fail "--check passed without final DROP" || pass "--check detects a chain without its final DROP"
fw --ensure >/dev/null 2>&1 && pass "--ensure restores the DROP" || fail "restore DROP"

echo "== 8. IPv6 rule lost"
ip6tables -F DOCKER-USER
fw --check >/dev/null 2>&1 && fail "--check passed without the ip6 DROP" || pass "--check detects the missing ip6 DROP"
fw --ensure >/dev/null 2>&1 && pass "--ensure restores the ip6 DROP" || fail "ip6 restore"

echo "== 9. iptables:false emulation (docker never installs FORWARD -> DOCKER-USER)"
iptables -D FORWARD -j DOCKER-USER
fw --check >/dev/null 2>&1 && fail "--check passed without FORWARD jump" || pass "--check fails: DOCKER-USER unreachable"
fw --ensure >/dev/null 2>&1 && fail "--ensure claimed success without FORWARD jump" || pass "--ensure FAILS (cannot fix docker's jump) -> callers fail closed"
iptables -I FORWARD 1 -j DOCKER-USER

echo "== 10. invalid config never changes anything"
A="$(snap)"; sed 's/^NS_NORAMEDI_PUBLIC_IP=.*/NS_NORAMEDI_PUBLIC_IP=bogus/' "$ENVF" >/tmp/bad.env
for m in --check --ensure --apply; do "$FW" --env-file /tmp/bad.env $m >/dev/null 2>&1; rc=$?; [ "$rc" = 2 ] && pass "$m with bogus IP rc 2" || fail "$m bogus rc=$rc"; done
B="$(snap)"; [ "$A" = "$B" ] && pass "ruleset unchanged after invalid-config runs" || fail "ruleset changed by invalid config"

echo "== 11. container recreation / network re-creation with the same bridge name keeps the rules"
# Rules match the bridge by NAME. Create/destroy a bridge of that name (what docker does on network re-creation).
ip link add br-norastock type bridge 2>/dev/null && { A="$(snap)"; ip link del br-norastock; ip link add br-norastock type bridge; B="$(snap)"; ip link del br-norastock
  [ "$A" = "$B" ] && pass "bridge br-norastock deleted + re-created: ruleset untouched (rules are name-based)" || fail "ruleset changed"; } || echo "SKIP  cannot create a bridge in this netns"

echo "== 12. --remove (manual) and removal twice"
A="$(snap)"; fw --remove >/dev/null && fw --remove >/dev/null && pass "--remove twice rc 0" || fail "remove"
[ "$(iptables -S | grep -c NORASTOCK)" = 0 ] && pass "no NORASTOCK rule left" || fail "leftovers"
fw --check >/dev/null 2>&1 && fail "--check passed after --remove" || pass "--check fails after --remove"

echo "== result: $FAILS failure(s)"
[ "$FAILS" -eq 0 ]; exit "$?"
