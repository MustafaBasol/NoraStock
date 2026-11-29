# Staging rehearsal - 2026-11-29 (local, production-like; re-run after merging main 8a88d12: e-mail, SSRF, security review 2)

Purpose: prove the real deployment artifacts (`docker/Dockerfile.api`, `docker/Dockerfile.web`, `deploy/compose.staging.yml`,
`deploy/proxy/nginx.conf`, `deploy/*.sh`) work together before any shared staging exists. Nothing was pushed to a registry and no
shared or remote system was contacted. Executed on one 4-CPU / 15 GB Linux sandbox host with Docker 29.9 / Compose 5.7,
compose project `nsstaging`, host ports 4460 (HTTPS) and 4461 (HTTP). Raw driver log: the commands below are exactly what
the driver script ran (variables `C` and the smoke environment are defined at the top of "Setup").

## Setup

```bash
# secrets and certificate: generated locally, gitignored (deploy/staging.env, deploy/certs/)
PUBLIC_BASE_URL=https://stock.rehearsal.test:4460 ADMIN_EMAIL=admin@example.org ./deploy/gen-secrets.sh
sed -i 's/^PROXY_HTTPS_PORT=.*/PROXY_HTTPS_PORT=4460/; s/^PROXY_HTTP_PORT=.*/PROXY_HTTP_PORT=4461/' deploy/staging.env
./deploy/gen-selfsigned-cert.sh stock.rehearsal.test
C="docker compose -p nsstaging --env-file deploy/staging.env -f deploy/compose.staging.yml -f deploy/compose.mailpit.yml"   # overlay = rehearsal Mailpit
# smoke environment (hostname is not in DNS: curl --resolve; self-signed cert trusted via --cacert)
export BASE_URL=https://stock.rehearsal.test:4460 CACERT=deploy/certs/fullchain.pem RESOLVE=stock.rehearsal.test:4460:127.0.0.1
export ADMIN_EMAIL=... ADMIN_PASSWORD=... METRICS_TOKEN=...     # from deploy/staging.env (BOOTSTRAP_*, METRICS_TOKEN)
```

Sandbox-only note (not part of the artifacts): the sandbox has no direct internet from build containers, so the builds ran with
`docker build --network host --build-arg HTTPS_PROXY=...` against local base-image tags that had the sandbox proxy CA added. The
Dockerfiles themselves are unmodified and use only public registries (npm, Docker Hub).

## 0. Build (two releases for the rollback rehearsal)

| Release | Content |
|---|---|
| `rehearsal-1` ("previous") | `git archive 556f780`: the staging branch before the merge of main - 9 migrations, no e-mail infrastructure |
| `rehearsal-2` ("current") | HEAD of `ns/staging` = main 8a88d12 + staging work - 14 migrations (5 more), production requires SMTP/TLS |

```bash
docker build -f <prev>/docker/Dockerfile.api --build-arg BUILD_VERSION=rehearsal-1 --build-arg GIT_SHA=prev -t norastock-api:rehearsal-1 <prev>
docker build -f docker/Dockerfile.api --build-arg BUILD_VERSION=rehearsal-2 --build-arg GIT_SHA=$(git rev-parse --short HEAD) -t norastock-api:rehearsal-2 .
docker build -f docker/Dockerfile.web --build-arg BUILD_VERSION=rehearsal-2 --build-arg GIT_SHA=... -t norastock-web:rehearsal-2 .
docker build -f <prev>/docker/Dockerfile.web ... -t norastock-web:rehearsal-1 <prev>
```

Timings: cold build of all three images ~75 s (npm ci dominates; `--mount=type=cache` for `/root/.npm`), warm rebuild 6-15 s.

Image sizes (uncompressed, `docker image inspect`):

| Image | Size | Notes |
|---|---|---|
| `norastock-api` | 823 MB (180 MB compressed) | `node:22-alpine` base 239 MB + production `node_modules` 440 MB (of which `@prisma/*` 173 MB and `prisma` CLI 43 MB are needed for `migrate deploy`; exceljs 23 MB, effect 35 MB) + app 4 MB |
| `norastock-web` | 77 MB (22 MB compressed) | `nginx-unprivileged:1.27-alpine` 74 MB + SPA bundle ~3 MB |
| `postgres:16-alpine` | 420 MB | |
| `nginx-unprivileged:1.27-alpine` (TLS proxy) | 74 MB | |

Possible size follow-ups (not done, would be a separate change): a dedicated slim `migrate` image or `prisma` CLI pruning; compiling
with `tsc` and dropping `tsx`/esbuild at runtime.

Runtime properties verified in the running stack: api/worker run as `uid=1000(node)`, `NODE_ENV=production`; web/proxy as
`uid=101(nginx)`; root filesystems read-only with `/tmp` tmpfs; `cap_drop: ALL`; only the proxy publishes ports
(`127.0.0.1:4460->8443`, `127.0.0.1:4461->8081`); postgres/api/web/worker expose nothing to the host.

## 1. First deploy of the previous release (`rehearsal-1`)

```bash
export NORASTOCK_IMAGE_TAG=rehearsal-1
$C up -d --no-build --wait --wait-timeout 180            # 31 s: postgres healthy -> migrate (9 migrations) -> api/worker healthy -> web -> proxy
$C --profile tools run --rm bootstrap                    # first platform admin + organization from explicit env input (no demo data), 5 s
SKIP_MAIL_CHECK=1 EXPECT_VERSION=rehearsal-1 COMPOSE_CMD="$C" ./deploy/smoke.sh      # SMOKE PASSED: 19 checks (2 s; SKIP_MAIL_CHECK=1 because the previous release predates e-mail)
$C --profile tools run --rm bootstrap                    # idempotent: "user ... already exists; nothing changed."
```

`deploy/smoke.sh` checks (all through the TLS proxy unless noted): `/healthz`, `/readyz`, readyz `version` equals the expected tag,
SPA index served over TLS, CSP + HSTS headers, login, wrong password rejected (401), `auth/me` membership, create item (201),
stock IN 10 / OUT 4 (201), `currentStock == 6`, item in list, OUT beyond stock refused (400, no negative stock), no token -> 401,
`/metrics` via the proxy -> 404 (without and with the token), and (inside the private network via `compose exec api`) `/metrics`
401 without token, 401 with a wrong token, 200 containing `norastock_db_up 1` with the token. With the Mailpit overlay up the smoke
has 21 checks: it additionally creates an invitation to a unique address (201) and polls Mailpit's HTTP API from inside the network
until the message arrived (subject only is printed, never tokens/links).

## 1b. E-mail path (production configuration, rehearsal SMTP)

Production refuses to start unless `MAIL_PROVIDER=smtp`, `SMTP_HOST`, a real `MAIL_FROM` and TLS are configured, so the rehearsal
runs the real production config against a private **Mailpit v1.34.0** (`deploy/compose.mailpit.yml`, overlay used only by the
rehearsal and CI): STARTTLS is enforced by Mailpit (`--smtp-require-starttls`) and by the app (`requireTLS`, certificate verified,
`SMTP_ALLOW_INSECURE` stays unset/refused). Mailpit's certificate (SAN `mailpit`, generated by `gen-selfsigned-cert.sh`) is
trusted in **api and worker only** via `NODE_EXTRA_CA_CERTS=/etc/norastock/rehearsal-ca/mailpit.pem` (read-only mount); verified:
web/proxy/postgres have no such variable and Mailpit publishes no port. Real staging uses a real SMTP provider with a publicly
trusted certificate, no extra CA, no Mailpit overlay, and real `MAIL_FROM` (SPF/DKIM/DMARC) - see `email.md`.
Result: in every smoke the invitation e-mail arrived over STARTTLS (subject `You have been invited to "Staging Organization"`).

## 2. Deploy of the current release (`rehearsal-2`) incl. "API refuses to be ready with pending migrations"

```bash
export NORASTOCK_IMAGE_TAG=rehearsal-2
$C up -d --no-build --no-deps api      # deliberately skip the migrate job
#   api /readyz   -> 503 {"status":"unavailable","reason":"migrations_pending","pendingMigrations":5}
#   via proxy     -> HTTP 503;  container health: starting (never healthy)
$C up -d --no-build --wait --wait-timeout 180      # 13 s: migrate job applies the 5 new migrations, then api/worker/web recreated
./deploy/smoke.sh                                  # SMOKE PASSED: 21 checks
```

`docker stats --no-stream` after the smoke: worker 104 MiB (limit 384), web 5 MiB (64), api 144 MiB (512), proxy 6 MiB (64),
postgres 77 MiB (768), mailpit 22 MiB (128, rehearsal only); CPU < 3 % each at idle (api briefly 17 % right after the smoke). PostgreSQL data directory 49 MB on a fresh database (mostly WAL segments).

**Upgrade note found by the rehearsal:** users created by the previous release (here the bootstrap admin) have no verified e-mail, and
`REQUIRE_VERIFIED_EMAIL` defaults to `true` in production, so they cannot invite members until verified. The rehearsal marks the admin verified with
one SQL statement before the first smoke on the new release (step 1f); a real upgrade should verify the e-mail through the new verification flow
(or the same one-off statement). `createPlatformAdmin` now creates the admin with a verified e-mail for fresh installs.

## 3-4. Backup, destroy the DB volume, restore, smoke again

```bash
./deploy/backup.sh                       # backups/norastock-<ts>.dump, 156 KB, custom format, 1 s
$C down && docker volume rm nsstaging_pgdata            # disaster: whole stack and database volume gone
$C up -d --no-build --wait --wait-timeout 120 postgres  # 6 s, empty database
./deploy/restore.sh backups/norastock-<ts>.dump         # pg_restore --no-owner --exit-on-error, <1 s
$C up -d --no-build --wait --wait-timeout 180           # 26 s; migrate job: "14 migrations found ... No pending migrations to apply."
./deploy/smoke.sh                                       # SMOKE PASSED: 21 checks (login with the restored admin works; invitation mail delivered again)
```

Total stack outage from `down` to a passing smoke: ~40 s on a tiny database (restore time scales with data size).

## 5. Failure recovery

| Scenario | Command | Result |
|---|---|---|
| API process crash | `docker exec nsstaging-api-1 sh -c 'kill -9 $(pidof node)'` | proxy answers 502 for ~1-3 s; Docker (`restart: unless-stopped`) restarts the container (RestartCount 1); `/readyz` 200 again after **4-5 s** |
| Worker process crash | same for `nsstaging-worker-1` | restarted (RestartCount 1); healthcheck (heartbeat file) healthy again within one interval |
| Database down | `docker stop nsstaging-postgres-1` | `/healthz` stays **200** (liveness), `/readyz` **503 `database_unreachable`**; after `docker start` readiness returns without restarting the API (pool reconnects) |
| Rolling restart (single replica) | `$C up -d --no-build --no-deps --force-recreate --wait api`, polling `/healthz` every 0.5 s | `200 502 x9 200 ...`: **~2.5-5 s of 502** (varies run to run) because there is one API replica. Zero-downtime needs two api replicas behind the proxy (future work; the API is stateless, the in-memory login rate limiter is per replica) |

Note: a plain `docker kill` is treated by Docker as an operator stop and is *not* restarted under `unless-stopped`; real crashes
(non-zero exit, OOM kill) are. The rehearsal therefore kills the node process inside the container.

## 6. Rollback rehearsal

```bash
export NORASTOCK_IMAGE_TAG=rehearsal-1                  # previous image tag against the database already migrated by rehearsal-2
$C up -d --no-build --wait --wait-timeout 180           # 15 s; migrate job: "9 migrations found ... No pending migrations to apply."
curl --cacert ... $BASE_URL/readyz                      # {"status":"ready","version":"rehearsal-1","migrations":14}   (DB is five migrations ahead of the image)
SKIP_MAIL_CHECK=1 EXPECT_VERSION=rehearsal-1 ./deploy/smoke.sh            # SMOKE PASSED: 19 checks (old release, DB five migrations ahead)
export NORASTOCK_IMAGE_TAG=rehearsal-2; $C up -d --no-build --wait   # roll forward again, smoke passed
```

Why this works and when it does not (policy in `release-management.md`):

* Migrations are **forward-only** and follow **expand/contract**. Release N only *expands* (new nullable columns, tables, indexes,
  appended enum values), so release N-1 keeps working on N's schema; rollback = redeploy the previous image tag, no database
  action. `prisma migrate deploy` of the old image sees a database ahead of it and applies nothing; `/readyz` accepts a database
  *ahead of* the image but refuses one *behind* it (pending/failed migrations).
* A **contract** migration (drop/rename/NOT NULL on existing structures) is a one-way door: the old image may not run against it.
  It ships alone, only after the previous release has proven itself, with a verified backup and explicit approval; its rollback
  is restore-from-backup (data written afterwards must be reconciled).
* Never edit an applied migration; never run `migrate reset`/`db push` against staging.

## 7. Negative / hardening checks

* `/metrics` through the TLS proxy: HTTP 404 with and without the token (metrics are reachable only on the private network).
* Production config validation: a production container without secrets prints `Refusing to start in production with development secrets`
  and exits (also: missing `METRICS_TOKEN`, http/localhost origins - covered by unit tests).
* HTTP :4461 answers `308` to `https://<host>/` (default port; with the rehearsal's non-standard port the redirect omits the port).
* Issues found and fixed during the rehearsal (each re-run from scratch): empty-string variables passed by compose (`SMTP_USER: ""`, ...) are now treated as unset by `loadConfig` (any variable, with a test); a previous-release image built from the merged tree minus one migration is not a valid "previous release" (login 500 - new code needs the new column), so the previous release is now a real earlier commit; empty `NORASTOCK_JWT_SECRET_PREVIOUS` (compose passes unset variables as empty strings)
  made the API refuse to boot -> config treats `''` as unset; `backup.sh` aborted because `pg_restore --list | head` raised SIGPIPE;
  `smoke.sh` list check assumed an object response; the staging env template had unquoted values with spaces (breaks `. staging.env`).

## 8. CI `containers` job replica (project `nsci`, ports 4476/4477, tag `ci`)

The steps of the new CI job were replayed locally against the already built images (tagged `ci`): non-root/production assertions OK;
`gen-secrets.sh` + `gen-selfsigned-cert.sh` (certs in a separate directory via `CERT_DIR`); `up -d --no-build --wait --wait-timeout 240` (30 s);
`--profile tools run --rm bootstrap` (6 s); `smoke.sh` with `EXPECT_VERSION=ci` and the Mailpit overlay: **SMOKE PASSED: 21 checks**; `down -v`.
(A first attempt failed only because the driver shell had exported the main stack's `PROXY_*` ports, which override `--env-file`; the replica was re-run in a clean environment.)
What was not run locally: the GitHub-hosted buildx/GHA-cache steps.

## Cleanup

`docker compose -p nsstaging down -v` (containers, network and the `nsstaging_pgdata` volume removed); images `norastock-api:rehearsal-{1,2}`
and `norastock-web:rehearsal-{1,2}` kept. `deploy/staging.env`, `deploy/certs/` and `backups/` are gitignored and contain only
rehearsal-local secrets.

## Not covered / follow-ups

* Not run: multi-replica API, real certificate issuance/renewal, an external scraper hitting `/metrics`, a real SMTP provider (Mailpit only), load testing, PITR/WAL archiving.
* The CI job `containers` (see `.github/workflows/ci.yml`) repeats build -> up -> bootstrap -> smoke on a GitHub runner; its first
  hosted run is the validation of that job (not executed here).
