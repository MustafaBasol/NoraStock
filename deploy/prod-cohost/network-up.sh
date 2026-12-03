#!/usr/bin/env bash
# Creates the dedicated docker network (idempotent). Used by norastock-network.service. Values come from the shared parser (lib-env.sh).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
export NS_ENV_FILE="${NS_ENV_FILE:-/etc/norastock/prod.env}"
# shellcheck source=lib-env.sh
. "$HERE/lib-env.sh"
NAME="$(ns_getv NS_NETWORK_NAME norastock_nsnet)"; SUBNET="$(ns_getv NS_NET_SUBNET)"; GW="$(ns_getv NS_NET_GATEWAY)"; BR="$(ns_getv NS_BRIDGE br-norastock)"
ns_is_cidr "$SUBNET" || { echo "invalid NS_NET_SUBNET '$SUBNET'" >&2; exit 2; }
ns_is_ipv4 "$GW" || { echo "invalid NS_NET_GATEWAY '$GW'" >&2; exit 2; }
ns_is_bridge "$BR" || { echo "invalid NS_BRIDGE '$BR'" >&2; exit 2; }
[[ "$NAME" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$ ]] || { echo "invalid NS_NETWORK_NAME" >&2; exit 2; }
if [ "${1:-}" = "--dry-run" ]; then
  echo "docker network create --driver bridge --subnet $SUBNET --gateway $GW -o com.docker.network.bridge.name=$BR $NAME"; exit 0
fi
docker network inspect "$NAME" >/dev/null 2>&1 || docker network create --driver bridge --subnet "$SUBNET" --gateway "$GW" -o "com.docker.network.bridge.name=$BR" "$NAME" >/dev/null
