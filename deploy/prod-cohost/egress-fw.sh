#!/usr/bin/env bash
# NoraStock egress firewall for the dedicated compose bridge. Parameters come from /etc/norastock/prod.env via the shared parser lib-env.sh.
#
#   egress-fw.sh --dry-run [--env-file F]   print what would be done, change nothing (needs no root, no iptables)
#   egress-fw.sh --apply   [--env-file F]   build all chains in ONE iptables-restore transaction, then insert the jumps last; idempotent
#   egress-fw.sh --check   [--env-file F]   READ-ONLY assertion of the live kernel ruleset (root, no change): rc 0 = complete, rc 1 = something
#                                           is missing/shadowed (each problem printed on stderr). Used by norastock-stack.service (ExecStartPre,
#                                           refuses to start containers) and by stack-watchdog.sh (periodic assertion).
#   egress-fw.sh --ensure  [--env-file F]   --check; when it fails, re-apply (idempotent) and --check again. rc 0 only if the rules are complete.
#   egress-fw.sh --remove  [--env-file F]   MANUAL operator command only (runbook). Never called by a unit: stopping/restarting a unit or docker
#                                           must NOT lift the restrictions while containers keep running (fail closed).
#
# Persistence model (docker restart / container recreation): every rule lives in the KERNEL ruleset and matches the bridge by NAME, never by
# container or network id, so it survives dockerd restarts, `compose up --force-recreate` and network re-creation with the same bridge name.
# dockerd flushes/rebuilds only ITS OWN chains and keeps an existing DOCKER-USER (see firewall-restart-persistence-011.md). What the kernel does
# not protect against is a third party that flushes or re-orders the ruleset (ufw/netfilter-persistent reload, `iptables -F`, firewalld reload,
# a nftables flush): --check/--ensure detect that, and the units/watchdog fail closed on it.
#
# Fail-closed apply: nothing is hooked until the chains are complete (a failed iptables-restore changes nothing); if hooking fails, the jumps
# added by THIS run are removed again and the script exits non-zero (the stack unit Requires/BindsTo this unit, so it then does not start).
#
# Two chains, because Docker traffic takes two paths:
#   NORASTOCK-EGRESS / -EGRESS-IN (jumped from DOCKER-USER, FORWARD path): traffic leaving / entering the bridge.
#   NORASTOCK-INPUT               (jumped from INPUT):                      containers talking to the HOST itself (PostgreSQL on the gateway,
#                                                                           the host's own public IP = NoraMedi hairpin, every other host service).
# Allowed runtime destinations: PostgreSQL (NS_DB_HOST:NS_DB_PORT), NoraMedi webhook endpoint (NS_NORAMEDI_PUBLIC_IP:443),
# SMTP provider (NS_SMTP_IPS : 587/465/SMTP_PORT), DNS (NS_DNS_RESOLVERS:53). Everything else: LOG + DROP.
# Inbound to the bridge (FORWARD): established + intra-bridge only. There is deliberately NO "dport 8443" accept: the proxy is reached through the
# host loopback publish (locally generated traffic, not FORWARD); an accept without interface/source would let packets routed straight to
# 172.30.50.x:8443 from the public interface pre-empt Docker's own direct-routing drop.
set -Eeuo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
MODE=""; export NS_ENV_FILE=/etc/norastock/prod.env
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run|--apply|--remove|--check|--ensure) MODE="$1" ;;
    --env-file) NS_ENV_FILE="${2:?--env-file needs a path}"; shift ;;
    *) echo "usage: $0 --dry-run|--apply|--check|--ensure|--remove [--env-file FILE]" >&2; exit 2 ;;
  esac
  shift
done
[ -n "$MODE" ] || { echo "usage: $0 --dry-run|--apply|--check|--ensure|--remove [--env-file FILE]" >&2; exit 2; }
[ -r "$NS_ENV_FILE" ] || { echo "cannot read $NS_ENV_FILE" >&2; exit 2; }
# shellcheck source=lib-env.sh
. "$HERE/lib-env.sh"

BR="$(ns_getv NS_BRIDGE br-norastock)"
SUBNET="$(ns_getv NS_NET_SUBNET 172.30.50.0/24)"
DBH="$(ns_getv NS_DB_HOST 172.30.50.1)"; DBP="$(ns_getv NS_DB_PORT 5433)"
NMIP="$(ns_getv NS_NORAMEDI_PUBLIC_IP)"
SMTP_IPS="$(ns_getv NS_SMTP_IPS)"; SMTP_PORT="$(ns_getv SMTP_PORT 587)"
DNS_IPS="$(ns_getv NS_DNS_RESOLVERS)"

bad() { echo "invalid or missing $1 ('$2'): $3 (in $NS_ENV_FILE)" >&2; exit 2; }
ns_is_bridge "$BR" || bad NS_BRIDGE "$BR" "must match ^[a-z0-9-]{1,15}\$ (no '+' wildcard)"
if [ "$MODE" != "--remove" ]; then
  ns_is_cidr "$SUBNET" || bad NS_NET_SUBNET "$SUBNET" "CIDR expected"
  ns_is_ipv4 "$DBH" || bad NS_DB_HOST "$DBH" "exact IPv4 (no CIDR)"
  ns_is_ipv4 "$NMIP" || bad NS_NORAMEDI_PUBLIC_IP "$NMIP" "exact IPv4 (no CIDR)"
  [[ "$DBP" =~ ^[0-9]+$ ]] && [ "$DBP" -ge 1 ] && [ "$DBP" -le 65535 ] || bad NS_DB_PORT "$DBP" "port number"
  [[ "$SMTP_PORT" =~ ^[0-9]+$ ]] && [ "$SMTP_PORT" -ge 1 ] && [ "$SMTP_PORT" -le 65535 ] || bad SMTP_PORT "$SMTP_PORT" "port number"
  [ -n "$SMTP_IPS" ] || bad NS_SMTP_IPS "" "comma-separated exact IPv4 list"
  [ -n "$DNS_IPS" ] || bad NS_DNS_RESOLVERS "" "comma-separated exact IPv4 list"
  IFS=',' read -r -a SMTP_ARR <<<"$SMTP_IPS"; for i in "${SMTP_ARR[@]}"; do ns_is_ipv4 "$i" || bad NS_SMTP_IPS "$i" "exact IPv4 (no CIDR, no spaces)"; done
  IFS=',' read -r -a DNS_ARR <<<"$DNS_IPS"; for i in "${DNS_ARR[@]}"; do ns_is_ipv4 "$i" || bad NS_DNS_RESOLVERS "$i" "exact IPv4 (no CIDR, no spaces)"; done
fi

# Ports: SMTP submission 587 / SMTPS 465 are both allowed to the listed IPs (the configured SMTP_PORT is added when different).
SMTP_PORTS="587,465"; case ",$SMTP_PORTS," in *",$SMTP_PORT,"*) ;; *) SMTP_PORTS="$SMTP_PORTS,$SMTP_PORT" ;; esac

# -w 5: wait for the xtables lock instead of failing when dockerd (or another tool) is changing rules at the same moment.
IPT="iptables -w 5"; IP6T="ip6tables -w 5"
if [ "$MODE" = "--dry-run" ]; then IPT=iptables; IP6T=ip6tables; fi
if [ "$MODE" != "--dry-run" ]; then
  [ "$(id -u)" -eq 0 ] || { echo "must run as root" >&2; exit 1; }
  command -v iptables >/dev/null && command -v iptables-restore >/dev/null || { echo "iptables/iptables-restore not found" >&2; exit 1; }
fi
run() { if [ "$MODE" = "--dry-run" ]; then printf "%q " "$@"; echo; else "$@"; fi; }

HOOKS=( "DOCKER-USER -i $BR -j NORASTOCK-EGRESS" "DOCKER-USER -o $BR -j NORASTOCK-EGRESS-IN" "INPUT -i $BR -j NORASTOCK-INPUT" )

unhook_all() { # remove every copy of our jumps
  local h
  for h in "${HOOKS[@]}"; do
    # shellcheck disable=SC2086
    if [ "$MODE" = "--dry-run" ]; then echo "while $IPT -C $h 2>/dev/null; do $IPT -D $h; done"
    else while $IPT -C $h 2>/dev/null; do $IPT -D $h; done; fi
  done
}

if [ "$MODE" = "--remove" ]; then
  unhook_all
  for c in NORASTOCK-EGRESS NORASTOCK-EGRESS-IN NORASTOCK-INPUT; do $IPT -F $c 2>/dev/null || true; $IPT -X $c 2>/dev/null || true; done
  if command -v ip6tables >/dev/null; then while $IP6T -C DOCKER-USER -i "$BR" -j DROP 2>/dev/null; do $IP6T -D DOCKER-USER -i "$BR" -j DROP; done; fi
  echo "norastock firewall chains, jumps and the ip6 rule removed (manual removal)"; exit 0
fi

# ---- the complete chain set as ONE iptables-restore --noflush transaction (declaring a chain resets only that chain) ----------------------
RESTORE="$(
  echo "*filter"
  echo ":NORASTOCK-EGRESS - [0:0]"; echo ":NORASTOCK-EGRESS-IN - [0:0]"; echo ":NORASTOCK-INPUT - [0:0]"
  # FORWARD path, from the bridge outwards
  echo "-A NORASTOCK-EGRESS -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT"
  echo "-A NORASTOCK-EGRESS -o $BR -j ACCEPT"
  echo "-A NORASTOCK-EGRESS -d $DBH/32 -p tcp --dport $DBP -j ACCEPT"
  echo "-A NORASTOCK-EGRESS -d $NMIP/32 -p tcp --dport 443 -j ACCEPT"
  for ip in "${SMTP_ARR[@]}"; do echo "-A NORASTOCK-EGRESS -d $ip/32 -p tcp -m multiport --dports $SMTP_PORTS -j ACCEPT"; done
  for ip in "${DNS_ARR[@]}"; do echo "-A NORASTOCK-EGRESS -d $ip/32 -p udp --dport 53 -j ACCEPT"; echo "-A NORASTOCK-EGRESS -d $ip/32 -p tcp --dport 53 -j ACCEPT"; done
  echo '-A NORASTOCK-EGRESS -m limit --limit 5/min --limit-burst 10 -j LOG --log-prefix "NORASTOCK-EGRESS-DROP " --log-level 4'
  echo "-A NORASTOCK-EGRESS -j DROP"
  # FORWARD path, towards the bridge: established + intra-bridge only (no port accept, see header)
  echo "-A NORASTOCK-EGRESS-IN -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT"
  echo "-A NORASTOCK-EGRESS-IN -i $BR -j ACCEPT"
  echo '-A NORASTOCK-EGRESS-IN -m limit --limit 5/min --limit-burst 10 -j LOG --log-prefix "NORASTOCK-IN-DROP " --log-level 4'
  echo "-A NORASTOCK-EGRESS-IN -j DROP"
  # INPUT path: containers talking to the host itself
  echo "-A NORASTOCK-INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT"
  echo "-A NORASTOCK-INPUT -d $DBH/32 -p tcp --dport $DBP -j ACCEPT"
  echo "-A NORASTOCK-INPUT -d $NMIP/32 -p tcp --dport 443 -j ACCEPT"
  echo '-A NORASTOCK-INPUT -m limit --limit 5/min --limit-burst 10 -j LOG --log-prefix "NORASTOCK-INPUT-DROP " --log-level 4'
  echo "-A NORASTOCK-INPUT -j DROP"
  echo "COMMIT"
)"

# ---- helpers shared by --check and --apply -------------------------------------------------------------------------------------------
# rule_nums CHAIN WANTED_LINE: 1-based rule numbers (rule order; the -N/-P header line of `-S` excluded) of the rules equal to WANTED_LINE.
rule_nums() { $IPT -S "$1" 2>/dev/null | awk -v want="$2" '/^-[NP] /{next} {n++; if ($0==want) print n}' || true; }
# A jump only counts when nothing can pre-empt it: DOCKER-USER holds our two jumps in its first two rules, INPUT holds ours first
# (iptables -C finds a rule at ANY position, a rule shadowed by e.g. a ufw ACCEPT inserted before it would still be "present").
hook_top() { case "${1%% *}" in DOCKER-USER) echo 2 ;; *) echo 1 ;; esac; }

check_rules() { # prints every problem on stderr; rc 0 only when the live ruleset is complete
  local bad=0 c h first last
  for c in NORASTOCK-EGRESS NORASTOCK-EGRESS-IN NORASTOCK-INPUT; do
    last="$($IPT -S "$c" 2>/dev/null | grep -v '^-N ' | tail -n1 || true)"
    if [ "$last" != "-A $c -j DROP" ]; then echo "check: chain $c missing, emptied or not terminated by DROP" >&2; bad=1; fi
  done
  for h in "${HOOKS[@]}"; do
    first="$(rule_nums "${h%% *}" "-A $h" | sed -n 1p)"
    if [ -z "$first" ]; then echo "check: jump missing: -A $h" >&2; bad=1
    elif [ "$first" -gt "$(hook_top "$h")" ]; then echo "check: jump shadowed (rule $first, must be within the first $(hook_top "$h")): -A $h" >&2; bad=1; fi
  done
  # Without FORWARD -> DOCKER-USER (dockerd installs it; absent with "iptables": false or while docker is not running) the DOCKER-USER rules are dead code.
  $IPT -C FORWARD -j DOCKER-USER 2>/dev/null || { echo "check: FORWARD has no jump to DOCKER-USER (docker not running, or iptables:false)" >&2; bad=1; }
  # IPv6 (the bridge has no v6 by design): when a v6 DOCKER-USER chain exists, the DROP for the bridge must be in it.
  if command -v ip6tables >/dev/null && $IP6T -S DOCKER-USER >/dev/null 2>&1; then
    $IP6T -C DOCKER-USER -i "$BR" -j DROP 2>/dev/null || { echo "check: ip6tables DOCKER-USER: DROP for $BR missing" >&2; bad=1; }
  fi
  return "$bad"
}

# hook_one "CHAIN SPEC...": exactly one copy within the first N rules. A missing/shadowed jump is INSERTED first and only then are stale
# copies deleted, so there is never an instant without the jump.
hook_one() {
  local h="$1" chain="${1%% *}" spec="${1#* }" top n nums first
  top="$(hook_top "$h")"
  nums="$(rule_nums "$chain" "-A $h")"; first="$(printf '%s\n' "$nums" | sed -n 1p)"
  if [ -z "$first" ] || [ "$first" -gt "$top" ]; then
    # shellcheck disable=SC2086
    $IPT -I "$chain" 1 $spec; ADDED+=("$h")
    nums="$(rule_nums "$chain" "-A $h")"
  fi
  for n in $(printf '%s\n' "$nums" | sed 1d | sort -rn); do $IPT -D "$chain" "$n"; done
}

if [ "$MODE" = "--check" ]; then
  if check_rules; then echo "norastock firewall complete (bridge $BR)"; exit 0; fi
  exit 1
fi
if [ "$MODE" = "--ensure" ]; then
  if check_rules 2>/dev/null; then echo "norastock firewall complete (bridge $BR)"; exit 0; fi
  echo "egress-fw: ruleset incomplete, re-applying:" >&2; check_rules || true
fi

ADDED=()
on_err() { # fail closed: drop only the jumps added by this run, report failure
  local h rc=$?
  echo "egress-fw: apply FAILED (rc=$rc); removing the jumps added by this run" >&2
  for h in "${ADDED[@]:-}"; do [ -n "$h" ] || continue; local p="${h%% *}" r="${h#* }"; $IPT -D "$p" $r 2>/dev/null || true; done
  exit 1
}

if [ "$MODE" = "--dry-run" ]; then
  echo "# 1) chains, one atomic transaction:"; echo "iptables-restore --noflush <<'EOF'"; echo "$RESTORE"; echo "EOF"
  echo "iptables -S DOCKER-USER >/dev/null 2>&1 || iptables -N DOCKER-USER"
  echo "# 2) jumps inserted LAST (when missing OR shadowed = not within the first N rules: inserted at position 1 FIRST, stale copies deleted afterwards; DOCKER-USER is created first when docker has not started yet):"
  for h in "${HOOKS[@]}"; do echo "$IPT -C $h 2>/dev/null || $IPT -I ${h%% *} 1 ${h#* }"; done
  echo "# 3) IPv6: nothing may leave over v6 from the bridge (only if ip6tables + DOCKER-USER exist):"
  echo "ip6tables -C DOCKER-USER -i $BR -j DROP 2>/dev/null || ip6tables -I DOCKER-USER 1 -i $BR -j DROP"
  exit 0
fi

# The unit runs BEFORE docker.service (F1): create DOCKER-USER if docker has not yet; dockerd keeps and uses an existing DOCKER-USER chain.
$IPT -S DOCKER-USER >/dev/null 2>&1 || $IPT -N DOCKER-USER 2>/dev/null || $IPT -S DOCKER-USER >/dev/null   # (tolerates a concurrent dockerd creating it)
printf '%s\n' "$RESTORE" | iptables-restore --noflush -w 5     # failure here changes nothing and aborts (set -e)
trap on_err ERR
for h in "${HOOKS[@]}"; do hook_one "$h"; done
if command -v ip6tables >/dev/null; then $IP6T -S DOCKER-USER >/dev/null 2>&1 || $IP6T -N DOCKER-USER 2>/dev/null || true; fi
if command -v ip6tables >/dev/null && $IP6T -S DOCKER-USER >/dev/null 2>&1; then
  $IP6T -C DOCKER-USER -i "$BR" -j DROP 2>/dev/null || $IP6T -I DOCKER-USER 1 -i "$BR" -j DROP
fi
trap - ERR
if [ "$MODE" = "--ensure" ]; then
  # FORWARD -> DOCKER-USER is docker's to install; if it is absent now the rules cannot take effect: report failure (fail closed).
  check_rules || { echo "egress-fw: rules applied but the ruleset is still incomplete" >&2; exit 1; }
fi
echo "norastock firewall applied for bridge $BR"
