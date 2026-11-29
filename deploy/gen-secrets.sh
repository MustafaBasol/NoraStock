#!/usr/bin/env bash
# Generates deploy/staging.env from the template with fresh random secrets (local rehearsal / first staging setup).
# Never overwrites an existing file. The output is gitignored; keep it in a secret store for real staging.
set -euo pipefail
cd "$(dirname "$0")"
OUT="${1:-staging.env}"
[ -e "$OUT" ] && { echo "refusing to overwrite $OUT" >&2; exit 1; }
: "${PUBLIC_BASE_URL:=https://stock.staging.example.com}"
: "${ADMIN_EMAIL:=admin@example.org}"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-$(openssl rand -base64 18 | tr -d '/+=' )Aa1!}"
sed \
  -e "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$(openssl rand -hex 24)|" \
  -e "s|^NORASTOCK_JWT_SECRET=.*|NORASTOCK_JWT_SECRET=$(openssl rand -base64 48 | tr -d '\n')|" \
  -e "s|^NORASTOCK_SECRETS_KEY=.*|NORASTOCK_SECRETS_KEY=$(openssl rand -base64 32 | tr -d '\n')|" \
  -e "s|^METRICS_TOKEN=.*|METRICS_TOKEN=$(openssl rand -hex 24)|" \
  -e "s|^PUBLIC_BASE_URL=.*|PUBLIC_BASE_URL=${PUBLIC_BASE_URL}|" \
  -e "s|^MAIL_FROM=.*|MAIL_FROM=\"NoraStock <no-reply@mail.$(echo ${PUBLIC_BASE_URL#https://} | cut -d: -f1)>\"|" \
  -e "s|^SMTP_HOST=.*|SMTP_HOST=${SMTP_HOST:-mailpit}|" \
  -e "s|^SMTP_PORT=.*|SMTP_PORT=${SMTP_PORT:-1025}|" \
  -e "s|^BOOTSTRAP_ADMIN_EMAIL=.*|BOOTSTRAP_ADMIN_EMAIL=${ADMIN_EMAIL}|" \
  -e "s|^BOOTSTRAP_ADMIN_PASSWORD=.*|BOOTSTRAP_ADMIN_PASSWORD=${ADMIN_PASSWORD}|" \
  -e "s|^BOOTSTRAP_ORGANIZATION_NAME=.*|BOOTSTRAP_ORGANIZATION_NAME=\"Staging Organization\"|" \
  staging.env.example > "$OUT"
chmod 600 "$OUT"
# NOTE: SMTP_HOST defaults to the rehearsal Mailpit overlay (deploy/compose.mailpit.yml); set SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASSWORD for a real provider.
echo "wrote deploy/$OUT (mode 600). Review PUBLIC_BASE_URL / ports before use."
