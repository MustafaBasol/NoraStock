#!/usr/bin/env bash
# NoraStock smoke test against a running stack (local rehearsal, staging, or the CI compose job).
# Exercises: liveness, readiness, login, create item, stock in/out, list, metrics (token / no token), SPA index via TLS.
#
# Required env:
#   BASE_URL            e.g. https://stock.rehearsal.test:4460
#   ADMIN_EMAIL, ADMIN_PASSWORD   bootstrap platform admin (owner of an organization)
#   METRICS_TOKEN
# Optional env:
#   CACERT              CA / self-signed cert (PEM) to trust; omit for publicly trusted certs
#   RESOLVE             curl --resolve value host:port:ip (when the hostname is not in DNS), e.g. stock.rehearsal.test:4460:127.0.0.1
#   EXPECT_VERSION      if set, /readyz .version must equal it (verifies the intended image tag is serving)
#   METRICS_VIA_NETWORK 'docker-exec': "docker compose ... exec api" is used for the private /metrics check (default);
#                       the public proxy must answer 404 for /metrics either way.
#   SKIP_MAIL_CHECK     set to skip the Mailpit e-mail check (releases that predate the e-mail infrastructure)
#   COMPOSE_CMD         compose invocation used for the private metrics check (e.g. "docker compose -p nsstaging --env-file ... -f ...")
set -uo pipefail
: "${BASE_URL:?}" "${ADMIN_EMAIL:?}" "${ADMIN_PASSWORD:?}" "${METRICS_TOKEN:?}"
CURL=(curl -sS --max-time 20)
[ -n "${CACERT:-}" ] && CURL+=(--cacert "$CACERT")
[ -n "${RESOLVE:-}" ] && CURL+=(--resolve "$RESOLVE")
FAILS=0; N=0
ok()   { N=$((N+1)); printf 'ok   %02d %s\n' "$N" "$1"; }
fail() { N=$((N+1)); FAILS=$((FAILS+1)); printf 'FAIL %02d %s\n' "$N" "$1" >&2; }
check() { # check <description> <expected-status> <actual-status>
  if [ "$2" = "$3" ]; then ok "$1 (HTTP $3)"; else fail "$1: expected HTTP $2, got $3"; fi
}
status() { "${CURL[@]}" -o /dev/null -w '%{http_code}' "$@"; }
SUFFIX="$(date +%s)-$RANDOM"

# 1. liveness / readiness through the TLS proxy
check "GET /healthz" 200 "$(status "$BASE_URL/healthz")"
READY="$("${CURL[@]}" -w '\n%{http_code}' "$BASE_URL/readyz")"; RCODE="${READY##*$'\n'}"; RBODY="${READY%$'\n'*}"
check "GET /readyz" 200 "$RCODE"
if [ -n "${EXPECT_VERSION:-}" ]; then
  [ "$(echo "$RBODY" | jq -r .version)" = "$EXPECT_VERSION" ] && ok "readyz version == $EXPECT_VERSION" || fail "readyz version is $(echo "$RBODY" | jq -r .version), expected $EXPECT_VERSION"
fi

# 2. SPA index over TLS + security headers
INDEX_HDR="$("${CURL[@]}" -D - -o /tmp/smoke-index.$$ "$BASE_URL/")"
echo "$INDEX_HDR" | head -1 | grep -q ' 200' && grep -qi '<div id="root">' /tmp/smoke-index.$$ && ok "SPA index served over TLS" || fail "SPA index not served"
rm -f /tmp/smoke-index.$$
echo "$INDEX_HDR" | grep -qi '^content-security-policy:' && ok "CSP header present" || fail "CSP header missing"
echo "$INDEX_HDR" | grep -qi '^strict-transport-security:' && ok "HSTS header present" || fail "HSTS header missing"

# 3. login (platform admin / organization owner)
LOGIN="$("${CURL[@]}" -X POST -H 'content-type: application/json' -d "$(jq -n --arg e "$ADMIN_EMAIL" --arg p "$ADMIN_PASSWORD" '{email:$e,password:$p}')" -w '\n%{http_code}' "$BASE_URL/api/v1/auth/login")"
LCODE="${LOGIN##*$'\n'}"; LBODY="${LOGIN%$'\n'*}"
check "POST /auth/login" 200 "$LCODE"
TOKEN="$(echo "$LBODY" | jq -r '.accessToken // empty')"
[ -n "$TOKEN" ] || { fail "no access token; aborting authenticated checks"; echo "SMOKE FAILED ($FAILS failure(s))" >&2; exit 1; }
BAD="$(status -X POST -H 'content-type: application/json' -d "$(jq -n --arg e "$ADMIN_EMAIL" '{email:$e,password:"definitely-wrong"}')" "$BASE_URL/api/v1/auth/login")"
check "login with a wrong password is rejected" 401 "$BAD"
A=(-H "authorization: Bearer $TOKEN")
ME="$("${CURL[@]}" "${A[@]}" "$BASE_URL/api/v1/auth/me")"
ORG="$(echo "$ME" | jq -r '.memberships[0].organizationId // empty')"
[ -n "$ORG" ] && ok "auth/me returns an organization membership" || { fail "bootstrap admin has no organization (set BOOTSTRAP_ORGANIZATION_NAME)"; exit 1; }
H=(-H "x-organization-id: $ORG" -H 'content-type: application/json')

# 4. create item, stock in / out, list
ITEM="$("${CURL[@]}" "${A[@]}" "${H[@]}" -X POST -d "$(jq -n --arg n "Smoke item $SUFFIX" '{name:$n,category:"Smoke",unit:"piece",currentStock:0,minimumStock:1}')" -w '\n%{http_code}' "$BASE_URL/api/v1/inventory")"
ICODE="${ITEM##*$'\n'}"; IBODY="${ITEM%$'\n'*}"
check "POST /inventory (create item)" 201 "$ICODE"
ID="$(echo "$IBODY" | jq -r '.id // .item.id // empty')"
[ -n "$ID" ] || { fail "could not read the created item id"; echo "$IBODY" | head -c 400 >&2; echo >&2; echo "SMOKE FAILED ($FAILS failure(s))" >&2; exit 1; }
check "stock IN 10" 201 "$(status "${A[@]}" "${H[@]}" -X POST -d '{"type":"in","quantity":10,"unitCost":2.5,"reason":"smoke-receive"}' "$BASE_URL/api/v1/inventory/$ID/transactions")"
check "stock OUT 4" 201 "$(status "${A[@]}" "${H[@]}" -X POST -d '{"type":"out","quantity":4,"reason":"smoke-consume"}' "$BASE_URL/api/v1/inventory/$ID/transactions")"
CUR="$("${CURL[@]}" "${A[@]}" "${H[@]}" "$BASE_URL/api/v1/inventory/$ID" | jq -r '.currentStock // .item.currentStock // empty')"
[ "$CUR" = "6" ] && ok "item currentStock == 6 after in 10 / out 4" || fail "currentStock is '$CUR', expected 6"
LIST="$("${CURL[@]}" "${A[@]}" "${H[@]}" "$BASE_URL/api/v1/inventory")"
echo "$LIST" | jq -e --arg id "$ID" '[ (if type=="array" then . else (.items // .data // []) end)[] | select(.id==$id) ] | length==1' >/dev/null && ok "item appears in GET /inventory" || fail "item missing from the list"
OVER="$(status "${A[@]}" "${H[@]}" -X POST -d '{"type":"out","quantity":1000,"reason":"smoke-overdraw"}' "$BASE_URL/api/v1/inventory/$ID/transactions")"
case "$OVER" in 4??) ok "OUT beyond stock is refused (HTTP $OVER)";; *) fail "overdraw returned HTTP $OVER, expected 4xx";; esac

# 5. unauthenticated access is refused
check "inventory without a token" 401 "$(status "$BASE_URL/api/v1/inventory")"

# 5b. e-mail: an invitation to a unique address must arrive at the (private, rehearsal) Mailpit through the outbox + worker + SMTP
# STARTTLS path. Only runs when COMPOSE_CMD includes the mailpit overlay. Subjects/counts only - never tokens or links.
if [ -z "${SKIP_MAIL_CHECK:-}" ] && [ -n "${COMPOSE_CMD:-}" ] && [ -n "$($COMPOSE_CMD ps -q mailpit 2>/dev/null)" ]; then
  RCPT="smoke-$SUFFIX@mail-check.test"
  mailcount() { $COMPOSE_CMD exec -T api node -e 'fetch("http://mailpit:8025/api/v1/search?query="+encodeURIComponent("to:"+process.argv[1])).then(r=>r.json()).then(j=>console.log(j.messages_count+"|"+((j.messages||[])[0]||{}).Subject)).catch(()=>console.log("err|"))' "$RCPT" 2>/dev/null | tail -1; }
  check "POST /organizations/:id/invitations (queues an e-mail)" 201 "$(status "${A[@]}" -H 'content-type: application/json' -X POST -d "$(jq -n --arg e "$RCPT" '{email:$e,role:"VIEWER",allSites:true}')" "$BASE_URL/api/v1/organizations/$ORG/invitations")"
  GOT=""; for _ in $(seq 1 30); do GOT="$(mailcount)"; [ "${GOT%%|*}" = "1" ] && break; sleep 1; done
  [ "${GOT%%|*}" = "1" ] && ok "invitation e-mail delivered to Mailpit over STARTTLS (subject: ${GOT#*|})" || fail "invitation e-mail did not arrive within 30 s (got '$GOT')"
fi

# 6. metrics: never public; token required on the private path
check "GET /metrics via the public TLS proxy (no token)" 404 "$(status "$BASE_URL/metrics")"
check "GET /metrics via the public TLS proxy (even with the token)" 404 "$(status -H "authorization: Bearer $METRICS_TOKEN" "$BASE_URL/metrics")"
if [ -n "${COMPOSE_CMD:-}" ]; then
  PROBE='const t=process.env.METRICS_TOKEN;const g=(h)=>fetch("http://127.0.0.1:4100/metrics",{headers:h}).then(r=>r.status===200?r.text().then(b=>r.status+":"+(b.includes("norastock_db_up 1")?"db_up":"nodb")):r.status+":");Promise.all([g({}),g({authorization:"Bearer "+t}),g({authorization:"Bearer wrong-token-value-0000"})]).then(a=>console.log(a.join(" ")))'
  OUT="$($COMPOSE_CMD exec -T api node -e "$PROBE" 2>&1 | tail -1)"
  [ "$OUT" = "401: 200:db_up 401:" ] && ok "private /metrics: 401 without token, 401 wrong token, 200 + norastock_db_up 1 with token" || fail "private /metrics probe returned '$OUT'"
fi

if [ "$FAILS" -ne 0 ]; then echo "SMOKE FAILED: $FAILS of $N checks failed" >&2; exit 1; fi
echo "SMOKE PASSED: $N checks"
