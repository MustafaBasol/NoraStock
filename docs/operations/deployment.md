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

## Release procedure (staging first, production only with explicit authorization)

1. CI green on the commit (`.github/workflows/ci.yml`: typecheck, unit, PostgreSQL suites, drift check, build, audit,
   container builds).
2. Build & tag images with the commit SHA (`norastock-api:<sha>`, `norastock-web:<sha>`).
3. Take a database backup (backup-restore.md).
4. `prisma migrate deploy` (one-off container: `docker run … norastock-api:<sha> ../../node_modules/.bin/prisma migrate deploy`).
   Migrations are forward-only and additive by policy; destructive changes ship as separate, gated migrations.
5. Roll api and worker (health: `GET /healthz` liveness, `GET /readyz` DB readiness).
6. Smoke: login, org context, item list, one stock movement on a staging tenant, `/metrics` shows `norastock_db_up 1`.

Rollback: redeploy the previous image tag. Because migrations are additive, the previous version runs against the
newer schema; if a migration itself must be undone, restore from the pre-release backup (data written after the
backup must be reconciled — see runbook).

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
| `NORASTOCK_JWT_SECRET` | ≥ 32 random chars; rotation invalidates access tokens (≤ 15 min) |
| `NORASTOCK_SECRETS_KEY` | 32-byte base64; encrypts webhook secrets at rest — rotation requires re-encryption (runbook) |
| `WEB_ORIGIN`, `PUBLIC_BASE_URL` | public https app URL (launch links, invitation links) |
| `CORS_EXTRA_ORIGINS` | normally empty (NoraMedi integration is server-to-server) |
| `ALLOW_SELF_SIGNUP` | `false` until commercial launch, if desired |
| `METRICS_TOKEN` | required in production; protects `/metrics` |
| `OUTBOUND_WEBHOOK_ALLOWED_PORTS`, `OUTBOUND_WEBHOOK_CONNECT_TIMEOUT_MS`, `OUTBOUND_WEBHOOK_TIMEOUT_MS`, `OUTBOUND_WEBHOOK_REGISTRATION_DNS_CHECK` | optional webhook egress tuning (defaults: 443 only, 5 s, 10 s, check on); `OUTBOUND_WEBHOOK_ALLOW_HTTP=true` is refused in production |
| `MAIL_PROVIDER=smtp` | required in production (`log`/`memory` are refused at startup); see [email.md](./email.md) |
| `MAIL_FROM` | real sender address on a domain with SPF/DKIM/DMARC; placeholder/`localhost`/`example.*` refused in production |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE` | provider endpoint; TLS is mandatory (`SMTP_SECURE=true` implicit TLS, else STARTTLS enforced) |
| `SMTP_USER`, `SMTP_PASSWORD` | provider credentials (set together; secret, never logged) |
| `SMTP_ALLOW_INSECURE` | local development only; production refuses `true` |
| `MAIL_RATE_PER_RECIPIENT_HOUR`, `MAIL_RATE_PER_IP_HOUR` | security-mail throttles (defaults 5 / 20) |
| `MAIL_MAX_ATTEMPTS`, `MAIL_RETENTION_DAYS` | outbox retry cap (8) and retention of sent/dead rows (14 days) |
| `REQUIRE_VERIFIED_EMAIL` | native users must verify their e-mail before inviting members (default `true` in production, `false` otherwise) |
| `TRUST_PROXY_HOPS` | number of reverse proxies in front of the API (default `1`; `0` = none). Must match the real chain: it determines `req.ip` for every limiter and audit row |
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
