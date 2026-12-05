# Deployment

NoraStock is one image (`docker/Dockerfile.api`) run as **api** and **worker**, plus a static web image
(`docker/Dockerfile.web`, nginx, proxies `/api` to the api). State lives only in PostgreSQL.

## Phase 1 — shared infrastructure, isolated application

Allowed to share a host / Postgres *server* with NoraMedi, but never a database, role or credential:

- dedicated database `norastock` and role `norastock_app` (owner of the schema; no access to NoraMedi databases),
  separate `norastock_migrator` role if desired for DDL;
- its own secrets (`NORASTOCK_JWT_SECRET`, `NORASTOCK_SECRETS_KEY`, `METRICS_TOKEN`), its own TLS hostname
  (e.g. `stock.<domain>`), its own release tags and deploy pipeline.

## Phase 2 — independent infrastructure

Move the database with `pg_dump`/`pg_restore` (see backup-restore.md), repoint `DATABASE_URL`, switch DNS. No code
change is required; integrations only know `NORASTOCK_BASE_URL`.

## Artifacts

| Artifact | Path | Notes |
|---|---|---|
| API + worker image | `docker/Dockerfile.api` | multi-stage (`npm ci --omit=dev` from the lockfile, Prisma client generated at build), `node:22-alpine`, `NODE_ENV=production`, runs as uid 1000 (`node`), no secrets baked in, `HEALTHCHECK` = `/healthz`; api = default CMD, worker = `tsx src/worker.ts`, migrate = `prisma migrate deploy`, bootstrap = `scripts/bootstrap/createPlatformAdmin.ts` |
| Web image | `docker/Dockerfile.web`, `docker/nginx.conf` | vite build served by `nginx-unprivileged` (uid 101, port 8080); proxies `/api`, `/healthz`, `/readyz`; `/metrics` -> 404; CSP/security headers; SPA fallback |
| Staging stack | `deploy/compose.staging.yml`, `deploy/proxy/nginx.conf` | postgres (volume), one-shot `migrate`, api, worker, web, TLS proxy, on-demand `bootstrap`; resource limits; read-only root, `cap_drop: ALL`, `no-new-privileges`, log rotation |
| Env template | `deploy/staging.env.example` (+ `deploy/gen-secrets.sh`) | every variable; secrets generated per environment, never committed |
| Rehearsal mail overlay | `deploy/compose.mailpit.yml` | rehearsal/CI only: private Mailpit with STARTTLS + rehearsal CA mounted into api/worker (`NODE_EXTRA_CA_CERTS`); real staging uses a real SMTP provider, no extra CA |
| Smoke / backup | `deploy/smoke.sh`, `deploy/backup.sh`, `deploy/restore.sh` | used by the rehearsal and by CI |

Only the TLS proxy publishes a port (the port-80 listener redirects to `https://<host>` on the default port 443; with a non-standard HTTPS port, as in the local rehearsal, the redirect target omits the port). Probes: api `/readyz` (DB + migrations applied), worker heartbeat file, web `/nginx-health`,
proxy `/proxy-health`. `.dockerignore` keeps tests, docs, git data and env files out of the build context.

## Exact deployment commands (for later approval; NOT executed against any shared environment)

Prerequisites on the host: Docker Engine 24+ with the compose plugin, DNS `A` record for the staging hostname, a CA-issued
certificate (`fullchain.pem`, `privkey.pem`) for it, the git tag to release.

```bash
# 0. one-time host preparation
git clone https://github.com/MustafaBasol/norastock.git && cd norastock && git checkout vX.Y.Z
cp deploy/staging.env.example deploy/staging.env && chmod 600 deploy/staging.env
#    fill: NORASTOCK_IMAGE_TAG=vX.Y.Z, PUBLIC_BASE_URL=https://stock.<staging-domain>, PROXY_BIND=0.0.0.0,
#    PROXY_HTTPS_PORT=443, PROXY_HTTP_PORT=80, TLS_CERT_DIR=/etc/norastock/tls, secrets (./deploy/gen-secrets.sh
#    can generate a complete file instead: PUBLIC_BASE_URL=https://stock.<domain> ./deploy/gen-secrets.sh), BOOTSTRAP_*.
export C="docker compose -p norastock --env-file deploy/staging.env -f deploy/compose.staging.yml"

# 1. build immutable images (or pull them from the approved registry) and record their digests
GIT_SHA=$(git rev-parse HEAD) $C build            # tags norastock-api:vX.Y.Z, norastock-web:vX.Y.Z

# 2. database first: start postgres alone, take a backup if this is an upgrade
$C up -d postgres && ENV_FILE=deploy/staging.env ./deploy/backup.sh norastock    # upgrade only

# 3. roll out (migrate job runs and must succeed before api/worker start; --wait blocks until healthy)
$C up -d --no-build --wait --wait-timeout 300

# 4. first install only: create the first platform admin + organization (explicit input, no demo data)
$C --profile tools run --rm bootstrap

# 5. verify
set -a; . deploy/staging.env; set +a
BASE_URL=https://stock.<domain> ADMIN_EMAIL="$BOOTSTRAP_ADMIN_EMAIL" ADMIN_PASSWORD="$BOOTSTRAP_ADMIN_PASSWORD" \
  EXPECT_VERSION=vX.Y.Z COMPOSE_CMD="$C" ./deploy/smoke.sh

# rollback to the previous image tag (expand-only migrations, see release-management.md)
NORASTOCK_IMAGE_TAG=vX.Y.W $C up -d --no-build --wait
# contract migration involved: stop api/worker/web/proxy, restore the pre-release backup (backup-restore.md), start old tag
```

After step 4 clear `BOOTSTRAP_ADMIN_PASSWORD` from `staging.env`, sign in, and create a second platform admin.

### TLS in staging

The rehearsal uses `deploy/gen-selfsigned-cert.sh` (30-day self-signed, trusted only via `--cacert`). Real staging needs:
a certificate from a public CA or the organisation CA matching `PUBLIC_BASE_URL`'s host (full chain), renewal automation
(certbot/acme.sh writing into `TLS_CERT_DIR` + `docker compose exec proxy nginx -s reload`), TLS >= 1.2 (configured), HSTS
(configured), ports 80/443 open to the internet only on the proxy. Alternatively replace the `proxy` service with
Caddy (`reverse_proxy web:8080`, automatic ACME) - the application only requires that the proxy sets
`X-Forwarded-For`/`X-Forwarded-Proto` and that `TRUST_PROXY_HOPS` matches the number of proxies (compose: 2).

## Resource requirements (small staging: a few tenants, tens of users, < 200k stock movements)

Compose limits (enforced) and measured idle/post-smoke figures (load figures are estimates until real traffic exists) from the rehearsal (`docker stats`, see
`staging-rehearsal-2026-11.md`):

| Service | CPU limit | RAM limit | Typical RAM | Disk |
|---|---|---|---|---|
| postgres 16 | 1.0 | 768 MB | ~55 MB idle, up to ~250 MB under load (shared_buffers 128 MB) | data volume: starts ~49 MB (WAL); plan 10 GB, grows with ledger + audit log (append-only) |
| api | 1.0 | 512 MB (heap cap 384 MB) | ~140 MB measured after smoke | none (read-only root) |
| worker | 0.5 | 384 MB (heap cap 256 MB) | ~97 MB measured | none |
| web (nginx) | 0.25 | 64 MB | ~6 MB measured | image 77 MB |
| proxy (nginx) | 0.25 | 64 MB | ~8 MB measured | image 74 MB |
| mailpit (rehearsal/CI only) | 0.25 | 128 MB | ~22 MB measured | - |
| migrate (one-shot) | 1.0 | 512 MB | exits after seconds | - |

Host sizing: **2 vCPU, 4 GB RAM, 40 GB SSD** is comfortable for small staging (limits sum to ~3 vCPU / 2.3 GB at the
ceiling, ~0.5 GB typical; leave headroom for the OS, `docker build`, and backups). Disk budget: ~1.5 GB images (api 823 MB + web 77 MB +
postgres 420 MB + proxy 74 MB, more while old tags are kept for rollback), 10 GB database, 5 GB backups (30 daily dumps compress
well), logs capped at 5 x 10 MB per container. Production-like load: start at 2 vCPU / 8 GB with a managed PostgreSQL
instead and revisit with real metrics (`norastock_http_request_duration_seconds`, DB connections).

## Release procedure (summary)

See release-management.md for the checklist; staging first, production only with explicit authorization. Order: CI green ->
tagged immutable images -> backup -> `migrate` job -> roll api/worker -> `deploy/smoke.sh`. Rollback = previous image tag
(expand/contract rules).

## Demo data is impossible in production

`npm run db:seed` (demo tenants, shared demo password) refuses to run when `NODE_ENV=production`, when `NODE_ENV` is not
explicitly `development`/`test`, and against any non-local database unless `ALLOW_DEMO_SEED_NON_LOCAL=true` **and** an
explicit `DEMO_PASSWORD` is set (staging only). There is no production bootstrap mode and no default password in
production: the first production account is created through sign-up. Guard: `apps/api/prisma/seedGuard.ts` (unit tested).

## Required production configuration

| Variable | Notes |
|---|---|
| `NODE_ENV=production` | required (no default); refuses development secrets, a missing `METRICS_TOKEN`, and http/localhost origins |
| `DATABASE_URL` | dedicated NoraStock database |
| `NORASTOCK_JWT_SECRET` | ≥ 32 random chars; zero-downtime rotation via `NORASTOCK_JWT_SECRET_PREVIOUS` (runbook) |
| `NORASTOCK_SECRETS_KEY` | 32-byte base64; encrypts webhook secrets at rest — rotation requires re-encryption (runbook) |
| `WEB_ORIGIN`, `PUBLIC_BASE_URL` | public https app URL (launch links, invitation links) |
| `CORS_EXTRA_ORIGINS` | normally empty (NoraMedi integration is server-to-server) |
| `ALLOW_SELF_SIGNUP` | `false` until commercial launch, if desired |
| `METRICS_TOKEN` | required in production; protects `/metrics` (never exposed by the web/TLS proxies) |
| `NORASTOCK_JWT_SECRET_PREVIOUS` | optional, verify-only, only during a JWT rotation window |
| `BUILD_VERSION` | set by the image; reported by `/healthz` / `/readyz` |
| `POSTGRES_*`, `NORASTOCK_IMAGE_TAG`, `PROXY_*`, `TLS_CERT_DIR`, `BOOTSTRAP_*` | compose-level variables, see `deploy/staging.env.example` |

| `OUTBOUND_WEBHOOK_ALLOWED_PORTS`, `OUTBOUND_WEBHOOK_CONNECT_TIMEOUT_MS`, `OUTBOUND_WEBHOOK_TIMEOUT_MS`, `OUTBOUND_WEBHOOK_REGISTRATION_DNS_CHECK` | optional webhook egress tuning (defaults: 443 only, 5 s, 10 s, check on); `OUTBOUND_WEBHOOK_ALLOW_HTTP=true` is refused in production |
| `MAIL_PROVIDER=smtp` | required in production (`log`/`memory` are refused at startup); see [email.md](./email.md) |
| `MAIL_FROM` | real sender address on a domain with SPF/DKIM/DMARC; placeholder/`localhost`/`example.*` refused in production |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE` | provider endpoint; TLS is mandatory (`SMTP_SECURE=true` implicit TLS, else STARTTLS enforced) |
| `SMTP_USER`, `SMTP_PASSWORD` | provider credentials (set together; secret, never logged) |
| `SMTP_ALLOW_INSECURE` | local development only; production refuses `true` |
| `MAIL_RATE_PER_RECIPIENT_HOUR`, `MAIL_RATE_PER_IP_HOUR` | security-mail throttles (defaults 5 / 20) |
| `MAIL_MAX_ATTEMPTS`, `MAIL_RETENTION_DAYS` | outbox retry cap (8) and retention of sent/dead rows (14 days) |
| `REQUIRE_VERIFIED_EMAIL` | native users must verify their e-mail before inviting members (default `true` in production, `false` otherwise) |
| `TRUST_PROXY_HOPS` | number of reverse proxies in front of the API (default `1`; `0` = none; the compose stack uses 2: TLS proxy + web nginx). Must match the real chain: it determines `req.ip` for every limiter and audit row |
| `INVITATION_RATE_PER_ORG_HOUR` / `INVITATION_RATE_PER_INVITER_HOUR` | invitation caps (default 50 / 20 per hour) |
| `INTEGRATION_RATE_PER_IP_MINUTE` | rejected-assertion budget per client IP on the unauthenticated integration endpoints (default 60/min) |

### Outbound webhook egress (defence in depth)

The application refuses non-public webhook destinations (see `docs/security/review-2026-11.md`), but the worker/api
containers should ALSO be restricted at the network level, because an application filter is one layer only:

- Apply a container network policy / security group / host firewall to the `worker` (and `api`) workload that denies egress to
  RFC 1918, 100.64.0.0/10, 169.254.0.0/16 (cloud metadata, also block it at the hypervisor with IMDSv2 hop-limit 1 where available),
  127.0.0.0/8, link-local and ULA IPv6 ranges, and the database/admin networks except the explicit PostgreSQL target.
- Allow outbound 443 (plus any ports listed in `OUTBOUND_WEBHOOK_ALLOWED_PORTS`) to the internet; prefer an egress proxy/allowlist of known integration hosts.
- `OUTBOUND_WEBHOOK_ALLOW_HTTP` and `OUTBOUND_WEBHOOK_ALLOW_LOOPBACK_FOR_LOCAL_E2E` must stay unset/`false` in production (startup refuses `true`). The loopback switch exists only for local/CI end-to-end tests with a receiver on 127.0.0.1 (any port); it never opens RFC 1918, link-local/metadata, CGNAT or ULA ranges. There is no setting that permits other private destinations.
- Alert on `webhook_ssrf_blocked` log entries and on outbox rows with `lastError LIKE 'ssrf_blocked:%'`.

Never copy NoraMedi production configuration into NoraStock.

## Production co-hosting profile (NORASTOCK-011; prepared, not executed)

The production profile differs from the staging stack above: NoraStock runs on the existing NoraMedi VPS, **private-only** (no public hostname, no public port, no web/frontend service, no public TLS certificate).
Files: `deploy/prod-cohost/*`; design, evidence and gates: `docs/operations/production-cohosting-feasibility-tr.md` (Turkish). The "public https app URL" and `stock.<domain>` wording earlier in this document applies to staging only.

- Own PostgreSQL cluster (`16/norastock`, port 5433) with its own pgBackRest stanza; services api, worker, private mTLS proxy, one-shot migrate; internal CA; NoraMedi reaches `https://stock.noramedi.internal:18443` (`/etc/hosts` pin + CA SAN); browsers never call NoraStock.
- Approved initial sizing (measured on 200 clinics in staging; thousands of clinics is extrapolation only, not demonstrated): existing 8 GB VPS conditionally acceptable, no RAM upgrade now;
  `NORASTOCK_SYNC_CONCURRENCY=2` (not 8, set on NoraMedi); `NS_API_DB_POOL=10` / `NS_WORKER_DB_POOL=4` (`DB_POOL_MAX`); PostgreSQL `max_connections=30`, `shared_buffers=128MB`, `work_mem=4MB`;
  all of it inside `norastock.slice` (MemoryMax 2000M, swap 0). The "2 vCPU / 8 GB, managed PostgreSQL" remark under "Resource requirements" is a generic starting point, superseded by this profile for production.
- Cold-start sync and one-shot imports must also fit those limits: `docker run --cgroup-parent norastock.slice --memory <n> ...` (section 12.5 of the co-hosting document).
- Release order (staging-proven): NoraStock deploy -> import / re-baseline per organization -> NoraMedi integration release -> cutover evidence record -> `verify --all` -> consolidated NoraMedi release -> browser acceptance;
  backup before each mutating step. Commands and gates: `docs/migration/cutover-runbook.md` section 18, `docs/migration/rebaseline.md` section 8.
- Production start is blocked until NORASTOCK-012 (service-session cleanup and audit retention; implemented locally, see `norastock-012-lifecycle.md`; needs hosted CI, deployment, and the owner retention decisions; audit deletion stays `dry-run` in production until an explicit approved `OPERATIONAL_AUDIT_RETENTION_DAYS`) is done and the open infrastructure gates (real reboot rehearsal G8, firewall on the real host, certificate rotation) are closed.
  Every production step requires separate explicit owner authorization.

Pre-deploy READ-ONLY gate on the host:
```bash
docker info | grep -E 'Cgroup (Driver|Version)'                       # systemd / 2
systemctl show norastock.slice -p MemoryMax -p MemoryHigh -p MemorySwapMax
free -m; df -h /; docker ps --format '{{.Names}} {{.Status}}'
```
