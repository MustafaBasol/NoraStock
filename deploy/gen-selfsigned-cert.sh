#!/usr/bin/env bash
# REHEARSAL ONLY: self-signed certificate for the TLS proxy. Real staging/production must use a CA-issued certificate
# (Let's Encrypt / organisation CA) as fullchain.pem + privkey.pem in TLS_CERT_DIR.
set -euo pipefail
cd "$(dirname "$0")"
HOST="${1:?usage: gen-selfsigned-cert.sh <hostname>}"
CERT_DIR="${CERT_DIR:-certs}"; mkdir -p "$CERT_DIR"

if [ ! -e $CERT_DIR/fullchain.pem ]; then
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 30 \
  -keyout $CERT_DIR/privkey.pem -out $CERT_DIR/fullchain.pem \
  -subj "/CN=${HOST}" -addext "subjectAltName=DNS:${HOST}" 2>/dev/null
chmod 644 $CERT_DIR/fullchain.pem $CERT_DIR/privkey.pem  # read by the unprivileged nginx uid inside the container
fi
# Rehearsal SMTP certificate for the private Mailpit service (SAN = the service name "mailpit"); only api/worker trust it.
if [ ! -e $CERT_DIR/mailpit.pem ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 30 -keyout $CERT_DIR/mailpit.key -out $CERT_DIR/mailpit.pem \
    -subj "/CN=mailpit" -addext "subjectAltName=DNS:mailpit" 2>/dev/null
  chmod 644 $CERT_DIR/mailpit.pem $CERT_DIR/mailpit.key
fi
echo "wrote deploy/$CERT_DIR/{fullchain,privkey,mailpit}.pem for ${HOST} (valid 30 days, self-signed)"
