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

Never copy NoraMedi production configuration into NoraStock.
