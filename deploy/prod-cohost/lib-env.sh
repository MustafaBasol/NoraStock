#!/usr/bin/env bash
# Shared prod.env reader for every NoraStock host script (egress-fw.sh, network-up.sh, harness). ONE parser so that all readers agree.
# Source it:   . lib-env.sh ; NS_ENV_FILE=/etc/norastock/prod.env ; ns_getv NS_BRIDGE br-norastock
# Reads a single KEY without sourcing the file (it also holds secrets). Strips a trailing "  # comment" (defensive: the example has none),
# surrounding quotes and trailing whitespace. systemd EnvironmentFile= is deliberately NOT used for these values (it keeps trailing comments).
NS_ENV_FILE="${NS_ENV_FILE:-/etc/norastock/prod.env}"
ns_getv() { # KEY [default]
  local v
  v="$(grep -E "^$1=" "$NS_ENV_FILE" | tail -n1 | cut -d= -f2- | sed -e 's/[[:space:]]\{1,\}#.*$//' -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//')"
  printf '%s' "${v:-${2:-}}"
}
# Exact dotted-quad IPv4 (each octet 0-255), no CIDR.
ns_is_ipv4() {
  local IFS=. o; local -a a; read -r -a a <<<"$1"
  [ "${#a[@]}" -eq 4 ] || return 1
  [[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
  for o in "${a[@]}"; do [ "$o" -le 255 ] || return 1; done
}
ns_is_cidr() { local ip mask; [[ "$1" =~ ^([0-9.]+)/([0-9]{1,2})$ ]] || return 1; ip="${BASH_REMATCH[1]}"; mask="${BASH_REMATCH[2]}"; ns_is_ipv4 "$ip" && [ "$mask" -le 32 ]; }
ns_is_bridge() { [[ "$1" =~ ^[a-z0-9-]{1,15}$ ]]; }
