#!/usr/bin/env bash
# Isolated LOCAL validation of the private-only production profile (compose.prod-cohost.yml). Touches no remote host and no firewall.
# Needs: docker, openssl, node; images nginxinc/nginx-unprivileged:1.27-alpine, postgres:16-alpine and the api image
#   docker build -f docker/Dockerfile.api -t norastock-api:cohost-test .
# A throwaway postgres container stands in for the host cluster (own network, fake generated secrets in a temp dir OUTSIDE the repo).
# Everything is torn down on exit (containers, volumes, network, temp dir). Prints PASS/FAIL per check; exit 1 on any FAIL.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; PD="$(cd "$HERE/.." && pwd)"
TAG="${NS_TEST_IMAGE_TAG:-cohost-test}"; PROJ=nscohosttest; NET=nstest-cohost-net; BR=brnstest
PORT=18443; PG=nstest-cohost-pg
TMP="$(mktemp -d)"; FAILS=0
w() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi; }
pass() { echo "PASS  $*"; }; fail() { echo "FAIL  $*"; FAILS=$((FAILS+1)); }
DC() { docker compose -p "$PROJ" --env-file "$(w "$TMP/test.env")" -f "$(w "$PD/compose.prod-cohost.yml")" "$@"; }
probe() { MSYS2_ARG_CONV_EXCL="*" node "$(w "$HERE/tls-probe.mjs")" "$@"; }
cleanup() {
  DC down -v --remove-orphans >/dev/null 2>&1; docker rm -f "$PG" >/dev/null 2>&1; docker network rm "$NET" >/dev/null 2>&1
  rm -rf "$TMP"; echo "teardown done"
}
trap cleanup EXIT

echo "== 0. preflight"
docker image inspect "norastock-api:$TAG" >/dev/null 2>&1 || { echo "build the api image first (see header)"; exit 2; }
if netstat -ano 2>/dev/null | grep -q ":$PORT "; then echo "port $PORT already in use on this host"; exit 2; fi

echo "== 1. certificates (internal-ca.sh) in a temp dir"
export NS_CA_DIR="$TMP/ca"; "$PD/internal-ca.sh" init >/dev/null && "$PD/internal-ca.sh" issue-server stock.noramedi.internal >/dev/null && "$PD/internal-ca.sh" issue-client noramedi-integration >/dev/null
"$PD/internal-ca.sh" verify >/dev/null && pass "internal-ca.sh verify (chain, purpose, SAN, expiry)" || fail "internal-ca.sh verify"
mkdir -p "$TMP/tls"
cp "$TMP/ca/issued/stock.noramedi.internal/cert.pem" "$TMP/tls/server.crt"; cp "$TMP/ca/issued/stock.noramedi.internal/key.pem" "$TMP/tls/server.key"; cp "$TMP/ca/ca.crt" "$TMP/tls/ca.crt"
chmod 644 "$TMP/tls/"*   # test only; production: key owned by uid 101, 0400
CA="$(w "$TMP/ca/ca.crt")"; CC="$(w "$TMP/ca/issued/noramedi-integration/cert.pem")"; CK="$(w "$TMP/ca/issued/noramedi-integration/key.pem")"
SC="$(w "$TMP/ca/issued/stock.noramedi.internal/cert.pem")"; SK="$(w "$TMP/ca/issued/stock.noramedi.internal/key.pem")"
export NS_CA_DIR="$TMP/ca2"; "$PD/internal-ca.sh" init >/dev/null && "$PD/internal-ca.sh" issue-client rogue >/dev/null
CA2="$(w "$TMP/ca2/ca.crt")"; RC="$(w "$TMP/ca2/issued/rogue/cert.pem")"; RK="$(w "$TMP/ca2/issued/rogue/key.pem")"; unset NS_CA_DIR

echo "== 2. throwaway PostgreSQL on a private network (stands in for the host cluster)"
sec() { openssl rand -hex 24; }
APPPW="$(sec)"; MIGPW="$(sec)"
docker network create --driver bridge --subnet 172.31.77.0/24 --gateway 172.31.77.1 -o com.docker.network.bridge.name=$BR "$NET" >/dev/null
docker run -d --name "$PG" --network "$NET" --ip 172.31.77.2 -e POSTGRES_PASSWORD="$(sec)" postgres:16-alpine >/dev/null
for i in $(seq 1 40); do docker exec "$PG" pg_isready -U postgres >/dev/null 2>&1 && break; sleep 1; done
docker exec -i "$PG" psql -U postgres -v ON_ERROR_STOP=1 -v app_pw="$APPPW" -v mig_pw="$MIGPW" >/dev/null < "$PD/postgres-roles.sql.example" && pass "role/database script (postgres-roles.sql.example) applies" || fail "postgres-roles.sql.example"

echo "== 3. env + compose config"
cat > "$TMP/test.env" <<ENV
NORASTOCK_IMAGE_TAG=$TAG
PUBLIC_BASE_URL=https://stock.noramedi.internal
NS_NETWORK_NAME=$NET
NS_DB_HOST=172.31.77.2
NS_DB_PORT=5432
NS_DB_NAME=norastock
NS_DB_USER=norastock_app
NS_DB_PASSWORD=$APPPW
NS_MIGRATOR_USER=norastock_migrator
NS_MIGRATOR_PASSWORD=$MIGPW
NS_API_DB_POOL=10
NS_WORKER_DB_POOL=4
NS_PROXY_PORT=$PORT
NS_TLS_DIR=$(w "$TMP/tls")
NORASTOCK_JWT_SECRET=$(sec)$(sec)
NORASTOCK_SECRETS_KEY=$(sec)$(sec)
METRICS_TOKEN=$(sec)
MAIL_PROVIDER=smtp
MAIL_FROM="NoraStock <no-reply@noramedi.internal>"
SMTP_HOST=smtp.provider.invalid
SMTP_PORT=587
ENV
DC config >/dev/null && pass "docker compose config" || fail "docker compose config"
SVC="$(DC config --services | sort | tr '\n' ' ')"; [ "$SVC" = "api migrate proxy worker " ] && pass "services = $SVC(no web, no postgres)" || fail "services: $SVC"

echo "== 4. up (migrate -> api, worker -> proxy)"
DC up -d --no-build --wait --wait-timeout 240 2>&1 | tail -n 12
DC ps --format '{{.Service}} {{.State}} {{.Health}}' | sort
for s in api worker proxy; do [ "$(DC ps --format '{{.Service}} {{.Health}}' | grep "^$s " | awk '{print $2}')" = healthy ] && pass "$s healthy" || fail "$s not healthy"; done
[ "$(docker inspect "$(DC ps -aq migrate)" --format '{{.State.ExitCode}}')" = 0 ] && pass "migrate exited 0" || fail "migrate exit code"

echo "== 5. mTLS checks (client = node https, SNI/identity stock.noramedi.internal -> 127.0.0.1:$PORT)"
r="$(probe --ca "$CA" --cert "$CC" --key "$CK" --path /readyz)"; echo "  (a) $r"; case "$r" in status=200*) pass "(a) valid client cert -> /readyz 200";; *) fail "(a) $r";; esac
r="$(probe --ca "$CA" --path /readyz)"; echo "  (b) no client cert: $r"; case "$r" in status=2*) fail "(b) served without a client cert";; *) pass "(b) no client cert refused ($r)";; esac
r="$(probe --ca "$CA2" --cert "$CC" --key "$CK" --path /readyz)"; echo "  (c) wrong CA: $r"; case "$r" in error=*) pass "(c) wrong CA -> verification failure ($r)";; *) fail "(c) $r";; esac
r="$(probe --ca "$CA" --cert "$RC" --key "$RK" --path /readyz)"; echo "  (c2) client cert from another CA: $r"; case "$r" in status=2*) fail "(c2) foreign client cert accepted";; *) pass "(c2) client cert from a foreign CA refused ($r)";; esac
r="$(probe --ca "$CA" --cert "$SC" --key "$SK" --path /readyz)"; echo "  (c3) server-auth-only cert as client cert: $r"; case "$r" in status=2*) fail "(c3) serverAuth cert accepted as client";; *) pass "(c3) serverAuth-only cert refused as client ($r)";; esac
for p in / /metrics /index.html /api/v1/auth/me /api/v1/auth/login /api/v1/invitations/x /api/v1/organizations /launch; do
  r="$(probe --ca "$CA" --cert "$CC" --key "$CK" --path "$p")"; case "$r" in status=404*) pass "(d) GET $p -> 404";; *) fail "(d) GET $p -> $r";; esac
done
r="$(probe --ca "$CA" --cert "$CC" --key "$CK" --path /api/integration/v1/token --method POST --body "{\"assertion\":\"eyJhbGciOiJFUzI1NiJ9.e30.c2ln\"}")"; echo "  (f) $r"; case "$r" in status=401*) pass "(f) integration token endpoint without a valid assertion -> 401";; *) fail "(f) $r";; esac
r="$(probe --ca "$CA" --cert "$CC" --key "$CK" --path /api/v1/inventory/items)"; echo "  (f2) $r"; case "$r" in status=401*) pass "(f2) routed BFF path without a Bearer -> 401";; *) fail "(f2) $r";; esac
r="$(probe --ca "$CA" --cert "$CC" --key "$CK" --path /api/v1/inventory-analytics/abc)"; case "$r" in status=401*) pass "(f3) /api/v1/inventory-analytics routed -> 401";; *) fail "(f3) $r";; esac

echo "== 6. published ports"
PUB="$(docker port "${PROJ}-proxy-1" 2>&1)"; echo "  docker port: $PUB"
[ "$PUB" = "8443/tcp -> 127.0.0.1:$PORT" ] && pass "(e) only 127.0.0.1:$PORT -> 8443 published (no [::], no 0.0.0.0)" || fail "(e) docker port: $PUB"
LST="$(netstat -ano 2>/dev/null | grep ":$PORT " | grep LISTENING)"; echo "$LST" | sed 's/^/  netstat: /'
if [ -n "$LST" ] && ! echo "$LST" | awk '{print $2}' | grep -qE '^(0\.0\.0\.0|\[::\]|\[::1\])'; then pass "(e) host listener bound to 127.0.0.1 only"; else fail "(e) host listener"; fi
for c in api worker proxy; do n="${PROJ}-$c-1"; docker inspect "$n" --format "{{.Name}} ro={{.HostConfig.ReadonlyRootfs}} capdrop={{.HostConfig.CapDrop}} mem={{.HostConfig.Memory}} restart={{.HostConfig.RestartPolicy.Name}}:{{.HostConfig.RestartPolicy.MaximumRetryCount}} cgroupParent={{.HostConfig.CgroupParent}}"; done

echo "== 7. pool sizing (DB_POOL_MAX honoured, connection_limit unused)"
sleep 3
docker exec "$PG" psql -U postgres -d norastock -At -c "select application_name, count(*) from pg_stat_activity where datname='norastock' group by 1 order by 1" | sed 's/^/  /'
MAXC="$(docker exec "$PG" psql -U postgres -d norastock -At -c "select max(c) from (select count(*) c from pg_stat_activity where application_name='norastock-api') t")"
[ "${MAXC:-0}" -le 10 ] && pass "api connections ($MAXC) <= DB_POOL_MAX 10" || fail "api connections $MAXC"

echo "== result: $FAILS failure(s)"
exit $([ "$FAILS" -eq 0 ] && echo 0 || echo 1)
