#!/usr/bin/env bash
# NoraStock PRIVATE internal CA (openssl only). Issues the server certificate of the private mTLS proxy and the client certificate
# NoraMedi presents. Never prints key material.
#
# SIGNING (init / issue-*) needs an EXPLICIT CA directory (F4): --ca-dir DIR or NS_CA_DIR. There is NO default, and a directory under
# /opt/norastock or /etc/norastock (= the app host runtime paths) is refused: ca.key lives on an OFFLINE / off-host machine (operator
# workstation or an encrypted removable medium), never on the application host. Only ca.crt and the issued leaf certs travel to the host.
#
#   internal-ca.sh init           --ca-dir D                root CA, ECDSA P-256, 10 years, key 0600 (refuses to overwrite)
#   internal-ca.sh issue-server   --ca-dir D <hostname>     leaf, SAN DNS:<hostname> (stock.noramedi.internal), serverAuth, 397 days
#   internal-ca.sh issue-client   --ca-dir D <name>         leaf, clientAuth, CN=<name> (production: noramedi-integration), 397 days
#   internal-ca.sh verify [--ca-bundle F] [--server-cert F] [--client-cert F] [--client-ca F] [--ca-dir D]
#       checks the DEPLOYED material (F3): server cert, client cert and the CA bundle: chain to the bundle, purpose, SAN, expiry
#       (WARN + exit 1 when < 30 days, FAIL + exit 1 when expired / missing / not chaining). Defaults = the paths the runbook installs to:
#         --ca-bundle   $NS_TLS_DIR/ca.crt                    (default /etc/norastock/tls/ca.crt, the proxy's trust anchor + server chain)
#         --server-cert $NS_TLS_DIR/server.crt                (default /etc/norastock/tls/server.crt)
#         --client-cert $NS_CLIENT_TLS_DIR/cert.pem           (default /etc/noramedi/norastock-tls/cert.pem)
#         --client-ca   $NS_CLIENT_TLS_DIR/ca.crt             (default /etc/noramedi/norastock-tls/ca.crt; checked when present, the client's trust anchor)
#       With --ca-dir/NS_CA_DIR set and present (offline use), issued/*/cert.pem are checked as well. verify needs no ca.key and never reads keys.
#
# Output (signing machine): $CA_DIR/ca.crt (public), ca.key (secret), issued/<name>/{cert.pem,key.pem}. Distribution (manual, see the runbook):
#   server: issued/<host>/cert.pem -> /etc/norastock/tls/server.crt, key.pem -> server.key (owner uid 101 = nginx-unprivileged, 0400),
#           ca.crt -> /etc/norastock/tls/ca.crt
#   client: ca.crt + issued/noramedi-integration/{cert.pem,key.pem} -> /etc/noramedi/norastock-tls/ (root:<noramedi run user> 0640)
# Rotation: re-run issue-server / issue-client (new key, new serial) on the signing machine, distribute, then reload the proxy
#   (`docker compose -p norastock --env-file /etc/norastock/prod.env -f deploy/prod-cohost/compose.prod-cohost.yml exec -T proxy nginx -s reload`)
#   and restart NoraMedi (pm2 reload). Leaf certs: every <= 397 days (the weekly norastock-tls-verify timer warns 30 days before).
#   Root CA (10 y): `init` a NEW CA in a SECOND --ca-dir, ship BOTH ca.crt files (concatenated) to proxy and NoraMedi, re-issue leaves from the
#   new CA, reload, then drop the old CA from the bundles.
set -euo pipefail
export MSYS2_ARG_CONV_EXCL="/O=;/CN="   # Git Bash on Windows must not rewrite "/O=..." subjects as paths (no effect elsewhere)
umask 077

WARN_DAYS=30
die() { echo "internal-ca: $*" >&2; exit 1; }
valid_name() { [[ "$1" =~ ^[A-Za-z0-9]([A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$ ]] || die "invalid name '$1'"; }
genkey() { openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1" 2>/dev/null; chmod 600 "$1"; }

CMD="${1:-}"; [ $# -gt 0 ] && shift
CA_DIR="${NS_CA_DIR:-}"; ARG=""
TLS_DIR="${NS_TLS_DIR:-/etc/norastock/tls}"; CTLS_DIR="${NS_CLIENT_TLS_DIR:-/etc/noramedi/norastock-tls}"
V_BUNDLE=""; V_SERVER=""; V_CLIENT=""; V_CLIENT_CA=""
while [ $# -gt 0 ]; do
  case "$1" in
    --ca-dir) CA_DIR="${2:?--ca-dir needs a directory}"; shift ;;
    --ca-bundle) V_BUNDLE="${2:?}"; shift ;;
    --server-cert) V_SERVER="${2:?}"; shift ;;
    --client-cert) V_CLIENT="${2:?}"; shift ;;
    --client-ca) V_CLIENT_CA="${2:?}"; shift ;;
    --*) die "unknown option $1" ;;
    *) [ -z "$ARG" ] || die "unexpected argument $1"; ARG="$1" ;;
  esac
  shift
done
V_BUNDLE="${V_BUNDLE:-$TLS_DIR/ca.crt}"; V_SERVER="${V_SERVER:-$TLS_DIR/server.crt}"
V_CLIENT="${V_CLIENT:-$CTLS_DIR/cert.pem}"; V_CLIENT_CA="${V_CLIENT_CA:-$CTLS_DIR/ca.crt}"

refuse_runtime_path() { # signing only: the CA key must not live on the app host runtime paths
  local p; p="$(realpath -m "$1" 2>/dev/null || echo "$1")"
  case "$p" in
    /opt/norastock|/opt/norastock/*|/etc/norastock|/etc/norastock/*) die "refusing CA directory '$1': under the application host runtime path (/opt/norastock, /etc/norastock). Keep ca.key off-host/offline and pass --ca-dir (or NS_CA_DIR) of the signing machine." ;;
  esac
}
need_signing_dir() {
  [ -n "$CA_DIR" ] || die "signing needs an explicit CA directory: --ca-dir DIR or NS_CA_DIR (no default; the CA key must live off the application host)"
  refuse_runtime_path "$CA_DIR"
  CA_KEY="$CA_DIR/ca.key"; CA_CRT="$CA_DIR/ca.crt"; ISSUED="$CA_DIR/issued"
}

cmd_init() {
  need_signing_dir
  [ ! -e "$CA_KEY" ] || die "CA already exists in $CA_DIR (refusing to overwrite)"
  mkdir -p "$CA_DIR" "$ISSUED"; chmod 700 "$CA_DIR"
  genkey "$CA_KEY"
  openssl req -x509 -new -key "$CA_KEY" -sha256 -days 3650 -subj "/O=NoraStock/CN=NoraStock Internal CA" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -addext "subjectKeyIdentifier=hash" -out "$CA_CRT"
  chmod 644 "$CA_CRT"
  echo "CA created: $CA_CRT (valid 10 years); key stored 0600 in $CA_DIR (back it up OFFLINE; never copy it to the application host)"
}

issue() { # kind(server|client) name san-or-empty
  local kind="$1" name="$2" san="$3" dir ext csr
  need_signing_dir; valid_name "$name"; [ -f "$CA_KEY" ] || die "no CA in $CA_DIR (run init)"
  dir="$ISSUED/$name"
  mkdir -p "$dir"; chmod 700 "$dir"
  genkey "$dir/key.pem"
  csr="$(mktemp)"; ext="$(mktemp)"; trap 'rm -f "$csr" "$ext"' RETURN
  openssl req -new -key "$dir/key.pem" -subj "/O=NoraStock/CN=$name" -out "$csr"
  if [ "$kind" = server ]; then
    printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:%s\n' "$san" >"$ext"
  else
    printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n' >"$ext"
  fi
  openssl x509 -req -in "$csr" -CA "$CA_CRT" -CAkey "$CA_KEY" -CAcreateserial -CAserial "$CA_DIR/ca.srl" \
    -days 397 -sha256 -extfile "$ext" -out "$dir/cert.pem" 2>/dev/null
  chmod 644 "$dir/cert.pem"
  echo "issued $kind certificate '$name' (397 days): $dir/cert.pem (key $dir/key.pem, 0600)"
}

RC=0
check_expiry() { # file label  (expired => FAIL, < WARN_DAYS => WARN, both rc=1)
  if ! openssl x509 -in "$1" -noout -checkend 0 >/dev/null; then
    echo "FAIL  $2 is EXPIRED: $(openssl x509 -in "$1" -noout -enddate)"; RC=1
  elif ! openssl x509 -in "$1" -noout -checkend $((WARN_DAYS*86400)) >/dev/null; then
    echo "WARN  $2 expires in < $WARN_DAYS days: $(openssl x509 -in "$1" -noout -enddate)"; RC=1
  else echo "ok    $2 valid > $WARN_DAYS days ($(openssl x509 -in "$1" -noout -enddate))"; fi
}
check_leaf() { # cert-file label bundle purpose(server|client|auto)
  local f="$1" label="$2" bundle="$3" purpose="$4"
  if [ ! -r "$f" ]; then echo "FAIL  $label: cannot read $f"; RC=1; return; fi
  openssl x509 -in "$f" -noout >/dev/null 2>&1 || { echo "FAIL  $label: $f is not a certificate"; RC=1; return; }
  if [ "$purpose" = auto ]; then
    if openssl x509 -in "$f" -noout -ext extendedKeyUsage 2>/dev/null | grep -q "Server Authentication"; then purpose=server; else purpose=client; fi
  fi
  local p=sslclient; [ "$purpose" = server ] && p=sslserver
  if openssl verify -CAfile "$bundle" -purpose "$p" "$f" >/dev/null 2>&1; then echo "ok    $label chain to $(basename "$bundle") + purpose ($p)"
  else echo "FAIL  $label does not chain to $bundle for $p (wrong CA, expired, or wrong purpose)"; RC=1; fi
  if [ "$purpose" = server ]; then
    if openssl x509 -in "$f" -noout -ext subjectAltName 2>/dev/null | grep -q "DNS:"; then echo "ok    $label SAN: $(openssl x509 -in "$f" -noout -ext subjectAltName | tail -n1 | sed 's/^ *//')"
    else echo "FAIL  $label has no DNS SAN"; RC=1; fi
  fi
  check_expiry "$f" "$label"
}

cmd_verify() {
  local d
  if [ -r "$V_BUNDLE" ]; then
    check_expiry "$V_BUNDLE" "CA bundle $V_BUNDLE (first cert)"
    check_leaf "$V_SERVER" "deployed server cert $V_SERVER" "$V_BUNDLE" server
    check_leaf "$V_CLIENT" "deployed client cert $V_CLIENT" "$V_BUNDLE" client
  else echo "FAIL  cannot read the deployed CA bundle $V_BUNDLE"; RC=1; fi
  if [ -r "$V_CLIENT_CA" ]; then
    check_expiry "$V_CLIENT_CA" "client-side CA $V_CLIENT_CA (first cert)"
    [ -r "$V_SERVER" ] && check_leaf "$V_SERVER" "deployed server cert vs client-side CA" "$V_CLIENT_CA" server
  fi
  if [ -n "$CA_DIR" ] && [ -f "$CA_DIR/ca.crt" ]; then
    check_expiry "$CA_DIR/ca.crt" "root CA ($CA_DIR)"
    for d in "$CA_DIR"/issued/*/; do
      [ -f "${d}cert.pem" ] || continue; check_leaf "${d}cert.pem" "issued/$(basename "$d")" "$CA_DIR/ca.crt" auto
    done
  fi
  return $RC
}

case "$CMD" in
  init) cmd_init ;;
  issue-server) [ -n "$ARG" ] || die "usage: issue-server --ca-dir D <hostname>"; valid_name "$ARG"; issue server "$ARG" "$ARG" ;;
  issue-client) [ -n "$ARG" ] || die "usage: issue-client --ca-dir D <name>"; issue client "$ARG" "" ;;
  verify) cmd_verify ;;
  *) echo "usage: $0 init|issue-server <hostname>|issue-client <name> (all need --ca-dir D or NS_CA_DIR, off the app host) | verify [--ca-bundle F --server-cert F --client-cert F --client-ca F]" >&2; exit 2 ;;
esac
