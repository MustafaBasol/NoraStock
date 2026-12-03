#!/usr/bin/env bash
# NoraStock egress firewall for the dedicated compose bridge. Parameters come from /etc/norastock/prod.env (NS_* keys only are read).
#
#   egress-fw.sh --dry-run [--env-file F]   print the commands, change nothing (needs no root, no iptables)
#   egress-fw.sh --apply   [--env-file F]   (re)build the chains; idempotent
#   egress-fw.sh --remove  [--env-file F]   remove the jumps and chains
#
# Two chains, because Docker traffic takes two paths:
#   NORASTOCK-EGRESS (jumped from DOCKER-USER, FORWARD path): traffic leaving the bridge towards the internet / other hosts.
#   NORASTOCK-INPUT  (jumped from INPUT):                      traffic from containers to the HOST itself (PostgreSQL on the gateway,
#                                                              the host's own public IP = NoraMedi hairpin, every other host service).
# Allowed runtime destinations: PostgreSQL (NS_DB_HOST:NS_DB_PORT), NoraMedi webhook endpoint (NS_NORAMEDI_PUBLIC_IP:443),
# SMTP provider (NS_SMTP_IPS : SMTP_PORT, 587/465), DNS (NS_DNS_RESOLVERS:53). Everything else: LOG + DROP.
# Inbound to the bridge: established + the proxy port 8443 only (Docker's own rules additionally restrict to published ports).
set -euo pipefail

MODE=""; ENV_FILE=/etc/norastock/prod.env
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run|--apply|--remove) MODE="$1" ;;
    --env-file) ENV_FILE="${2:?--env-file needs a path}"; shift ;;
    *) echo "usage: $0 --dry-run|--apply|--remove [--env-file FILE]" >&2; exit 2 ;;
  esac
  shift
done
[ -n "$MODE" ] || { echo "usage: $0 --dry-run|--apply|--remove [--env-file FILE]" >&2; exit 2; }
[ -r "$ENV_FILE" ] || { echo "cannot read $ENV_FILE" >&2; exit 2; }

# Read one key without sourcing the file (it also holds secrets; nothing but NS_*/SMTP_PORT is ever read or printed).
getv() { local v; v="$(grep -E "^$1=" "$ENV_FILE" | tail -n1 | cut -d= -f2- | sed -e 's/[[:space:]]*#.*$//' -e 's/^"//' -e 's/"$//')"; printf '%s' "${v:-${2:-}}"; }

BR="$(getv NS_BRIDGE br-norastock)"
SUBNET="$(getv NS_NET_SUBNET 172.30.50.0/24)"
DBH="$(getv NS_DB_HOST 172.30.50.1)"; DBP="$(getv NS_DB_PORT 5433)"
NMIP="$(getv NS_NORAMEDI_PUBLIC_IP)"
SMTP_IPS="$(getv NS_SMTP_IPS)"; SMTP_PORT="$(getv SMTP_PORT 587)"
DNS_IPS="$(getv NS_DNS_RESOLVERS)"

ipv4() { [[ "$1" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}(/[0-9]{1,2})?$ ]]; }
need_ip() { ipv4 "$2" || { echo "invalid or missing $1 ('$2'): set it in $ENV_FILE" >&2; exit 2; }; }
need_ip NS_NET_SUBNET "$SUBNET"; need_ip NS_DB_HOST "$DBH"
[[ "$DBP" =~ ^[0-9]+$ ]] || { echo "invalid NS_DB_PORT" >&2; exit 2; }
[[ "$SMTP_PORT" =~ ^[0-9]+$ ]] || { echo "invalid SMTP_PORT" >&2; exit 2; }
if [ "$MODE" != "--remove" ]; then
  need_ip NS_NORAMEDI_PUBLIC_IP "$NMIP"
  [ -n "$SMTP_IPS" ] || { echo "NS_SMTP_IPS is empty" >&2; exit 2; }
  [ -n "$DNS_IPS" ] || { echo "NS_DNS_RESOLVERS is empty" >&2; exit 2; }
  IFS=',' read -r -a SMTP_ARR <<<"$SMTP_IPS"; for i in "${SMTP_ARR[@]}"; do need_ip NS_SMTP_IPS "$i"; done
  IFS=',' read -r -a DNS_ARR <<<"$DNS_IPS"; for i in "${DNS_ARR[@]}"; do need_ip NS_DNS_RESOLVERS "$i"; done
fi

# Ports: SMTP submission 587 / SMTPS 465 are both allowed to the listed IPs (the configured SMTP_PORT is added when different).
SMTP_PORTS="587,465"; case ",$SMTP_PORTS," in *",$SMTP_PORT,"*) ;; *) SMTP_PORTS="$SMTP_PORTS,$SMTP_PORT" ;; esac

run() { if [ "$MODE" = "--dry-run" ]; then printf "%q " "$@"; echo; else "$@"; fi; }
quiet() { if [ "$MODE" = "--dry-run" ]; then printf "%q " "$@"; echo; else "$@" >/dev/null 2>&1 || true; fi; }
IPT=iptables
if [ "$MODE" != "--dry-run" ]; then
  [ "$(id -u)" -eq 0 ] || { echo "must run as root" >&2; exit 1; }
  command -v iptables >/dev/null || { echo "iptables not found" >&2; exit 1; }
fi

# --- teardown of previous state (idempotency): remove the jumps (all copies), flush and delete our chains -----------------------
unhook() { # table-chain, args...
  local parent="$1"; shift
  if [ "$MODE" = "--dry-run" ]; then printf '%s\n' "while $IPT -C $parent $* 2>/dev/null; do $IPT -D $parent $*; done"
  else while $IPT -C "$parent" "$@" 2>/dev/null; do $IPT -D "$parent" "$@"; done; fi
}
unhook DOCKER-USER -i "$BR" -j NORASTOCK-EGRESS
unhook DOCKER-USER -o "$BR" -j NORASTOCK-EGRESS-IN
unhook INPUT -i "$BR" -j NORASTOCK-INPUT
for c in NORASTOCK-EGRESS NORASTOCK-EGRESS-IN NORASTOCK-INPUT; do quiet $IPT -F $c; quiet $IPT -X $c; done
if [ "$MODE" = "--remove" ]; then [ "$MODE" = "--dry-run" ] || echo "norastock firewall chains removed"; exit 0; fi

for c in NORASTOCK-EGRESS NORASTOCK-EGRESS-IN NORASTOCK-INPUT; do run $IPT -N $c; done
LOGRATE=(-m limit --limit 5/min --limit-burst 10)

# --- FORWARD path, from the bridge outwards ---------------------------------------------------------------------------------------
run $IPT -A NORASTOCK-EGRESS -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
run $IPT -A NORASTOCK-EGRESS -o "$BR" -j ACCEPT                                              # api <-> proxy <-> worker (same bridge)
run $IPT -A NORASTOCK-EGRESS -d "$DBH" -p tcp --dport "$DBP" -j ACCEPT                         # PostgreSQL (also if it moves off-host)
run $IPT -A NORASTOCK-EGRESS -d "$NMIP" -p tcp --dport 443 -j ACCEPT                           # NoraMedi webhook endpoint
for ip in "${SMTP_ARR[@]}"; do run $IPT -A NORASTOCK-EGRESS -d "$ip" -p tcp -m multiport --dports "$SMTP_PORTS" -j ACCEPT; done
for ip in "${DNS_ARR[@]}"; do
  run $IPT -A NORASTOCK-EGRESS -d "$ip" -p udp --dport 53 -j ACCEPT
  run $IPT -A NORASTOCK-EGRESS -d "$ip" -p tcp --dport 53 -j ACCEPT
done
run $IPT -A NORASTOCK-EGRESS "${LOGRATE[@]}" -j LOG --log-prefix "NORASTOCK-EGRESS-DROP " --log-level 4
run $IPT -A NORASTOCK-EGRESS -j DROP
# --- FORWARD path, towards the bridge: established + the proxy port only ------------------------------------------------------------
run $IPT -A NORASTOCK-EGRESS-IN -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
run $IPT -A NORASTOCK-EGRESS-IN -i "$BR" -j ACCEPT                                          # intra-bridge
run $IPT -A NORASTOCK-EGRESS-IN -p tcp --dport 8443 -j ACCEPT                               # post-DNAT port of the published proxy
run $IPT -A NORASTOCK-EGRESS-IN "${LOGRATE[@]}" -j LOG --log-prefix "NORASTOCK-IN-DROP " --log-level 4
run $IPT -A NORASTOCK-EGRESS-IN -j DROP
# --- INPUT path: containers talking to the host itself -----------------------------------------------------------------------------
run $IPT -A NORASTOCK-INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
run $IPT -A NORASTOCK-INPUT -d "$DBH" -p tcp --dport "$DBP" -j ACCEPT                          # PostgreSQL on the gateway
run $IPT -A NORASTOCK-INPUT -d "$NMIP" -p tcp --dport 443 -j ACCEPT                            # hairpin to the host's own public IP (NoraMedi)
run $IPT -A NORASTOCK-INPUT "${LOGRATE[@]}" -j LOG --log-prefix "NORASTOCK-INPUT-DROP " --log-level 4
run $IPT -A NORASTOCK-INPUT -j DROP

# --- hooks (inserted at the top of DOCKER-USER / INPUT, scoped to the bridge interface only) -----------------------------------------
run $IPT -I DOCKER-USER 1 -o "$BR" -j NORASTOCK-EGRESS-IN
run $IPT -I DOCKER-USER 1 -i "$BR" -j NORASTOCK-EGRESS
run $IPT -I INPUT 1 -i "$BR" -j NORASTOCK-INPUT
# IPv6: the network has no IPv6; make sure nothing can leave over v6 from the bridge (best effort, only if ip6tables + DOCKER-USER exist).
if [ "$MODE" = "--dry-run" ]; then
  echo "ip6tables -C DOCKER-USER -i $BR -j DROP 2>/dev/null || ip6tables -I DOCKER-USER 1 -i $BR -j DROP   # only if ip6tables and the chain exist"
elif command -v ip6tables >/dev/null && ip6tables -S DOCKER-USER >/dev/null 2>&1; then
  ip6tables -C DOCKER-USER -i "$BR" -j DROP 2>/dev/null || ip6tables -I DOCKER-USER 1 -i "$BR" -j DROP
fi
[ "$MODE" = "--dry-run" ] || echo "norastock firewall applied for bridge $BR"
