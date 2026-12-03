#!/usr/bin/env bash
# NoraStock PRIVATE internal CA (openssl only). Issues the server certificate of the private mTLS proxy and the client certificate
# NoraMedi presents. Never prints key material. Default directory /etc/norastock/ca (root, 0700); override with NS_CA_DIR.
#
#   internal-ca.sh init                       root CA, ECDSA P-256, 10 years, key 0600 (refuses to overwrite)
#   internal-ca.sh issue-server <hostname>    leaf, SAN DNS:<hostname> (stock.noramedi.internal), serverAuth, 397 days
#   internal-ca.sh issue-client <name>        leaf, clientAuth, CN=<name> (production: noramedi-integration), 397 days
#   internal-ca.sh verify                     chain + purpose + SAN for everything issued; exit 1 if a cert expires in < 30 days
#
# Output: $NS_CA_DIR/ca.crt (public), ca.key (secret), issued/<name>/{cert.pem,key.pem}. Distribution (manual, see the runbook):
#   server: issued/<host>/cert.pem -> /etc/norastock/tls/server.crt, key.pem -> server.key (owner uid 101 = nginx-unprivileged, 0400),
#           ca.crt -> /etc/norastock/tls/ca.crt
#   client: ca.crt + issued/noramedi-integration/{cert.pem,key.pem} -> /etc/noramedi/norastock-tls/ (root:<noramedi run user> 0640)
#   Keep ca.key OFF the application hosts' runtime paths (the CA key is only needed when issuing); back it up offline.
# Rotation: re-run issue-server / issue-client (new key, new serial), distribute, `docker compose restart proxy` / restart NoraMedi (pm2 reload).
#   Leaf certs: rotate every <= 397 days (the weekly norastock-tls-verify timer warns 30 days before). Root CA (10 y): issue a NEW CA,
#   ship BOTH ca.crt files (concatenated) to proxy and NoraMedi, re-issue leaves from the new CA, then drop the old CA.
set -euo pipefail
export MSYS2_ARG_CONV_EXCL="/O=;/CN="   # Git Bash on Windows must not rewrite "/O=..." subjects as paths (no effect elsewhere)
umask 077

CA_DIR="${NS_CA_DIR:-/etc/norastock/ca}"
CA_KEY="$CA_DIR/ca.key"; CA_CRT="$CA_DIR/ca.crt"; ISSUED="$CA_DIR/issued"
WARN_DAYS=30
die() { echo "internal-ca: $*" >&2; exit 1; }
valid_name() { [[ "$1" =~ ^[A-Za-z0-9]([A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$ ]] || die "invalid name '$1'"; }
genkey() { openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1" 2>/dev/null; chmod 600 "$1"; }

cmd_init() {
  [ ! -e "$CA_KEY" ] || die "CA already exists in $CA_DIR (refusing to overwrite)"
  mkdir -p "$CA_DIR" "$ISSUED"; chmod 700 "$CA_DIR"
  genkey "$CA_KEY"
  openssl req -x509 -new -key "$CA_KEY" -sha256 -days 3650 -subj "/O=NoraStock/CN=NoraStock Internal CA" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -addext "subjectKeyIdentifier=hash" -out "$CA_CRT"
  chmod 644 "$CA_CRT"
  echo "CA created: $CA_CRT (valid 10 years); key stored 0600 in $CA_DIR"
}

issue() { # kind(server|client) name san-or-empty
  local kind="$1" name="$2" san="$3" dir="$ISSUED/$2" ext csr
  valid_name "$name"; [ -f "$CA_KEY" ] || die "no CA in $CA_DIR (run init)"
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

cmd_verify() {
  [ -f "$CA_CRT" ] || die "no CA certificate in $CA_DIR"
  local rc=0 d name purpose
  check_expiry() { # file label
    if ! openssl x509 -in "$1" -noout -checkend $((WARN_DAYS*86400)) >/dev/null; then
      echo "WARN  $2 expires in < $WARN_DAYS days (or is expired): $(openssl x509 -in "$1" -noout -enddate)"; rc=1
    else echo "ok    $2 valid > $WARN_DAYS days ($(openssl x509 -in "$1" -noout -enddate))"; fi
  }
  check_expiry "$CA_CRT" "root CA"
  for d in "$ISSUED"/*/; do
    [ -f "${d}cert.pem" ] || continue; name="$(basename "$d")"
    if openssl x509 -in "${d}cert.pem" -noout -ext extendedKeyUsage 2>/dev/null | grep -q "Server Authentication"; then purpose=sslserver; else purpose=sslclient; fi
    if openssl verify -CAfile "$CA_CRT" -purpose "$purpose" "${d}cert.pem" >/dev/null 2>&1; then echo "ok    $name chain + purpose ($purpose)"
    else echo "FAIL  $name does not verify against the CA for $purpose"; rc=1; fi
    if [ "$purpose" = sslserver ]; then
      openssl x509 -in "${d}cert.pem" -noout -ext subjectAltName 2>/dev/null | grep -q "DNS:" && echo "ok    $name SAN: $(openssl x509 -in "${d}cert.pem" -noout -ext subjectAltName | tail -n1 | sed 's/^ *//')" || { echo "FAIL  $name has no DNS SAN"; rc=1; }
    fi
    check_expiry "${d}cert.pem" "$name"
  done
  return $rc
}

case "${1:-}" in
  init) cmd_init ;;
  issue-server) [ -n "${2:-}" ] || die "usage: issue-server <hostname>"; valid_name "$2"; issue server "$2" "$2" ;;
  issue-client) [ -n "${2:-}" ] || die "usage: issue-client <name>"; issue client "$2" "" ;;
  verify) cmd_verify ;;
  *) echo "usage: $0 init | issue-server <hostname> | issue-client <name> | verify" >&2; exit 2 ;;
esac
