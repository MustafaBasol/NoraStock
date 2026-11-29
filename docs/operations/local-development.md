# Local development

Requirements: Node 22+, PostgreSQL 16 (local or `docker compose up postgres`), npm 10.

```bash
git clone https://github.com/MustafaBasol/NoraStock.git && cd NoraStock
npm ci
cp .env.example apps/api/.env          # adjust DATABASE_URL if needed; NODE_ENV must be set (development)
```

Database (local PostgreSQL):

```bash
sudo -u postgres psql -c "CREATE ROLE norastock LOGIN PASSWORD 'norastock_local' CREATEDB;"
sudo -u postgres createdb -O norastock norastock_dev
```

or with Docker: `docker compose up -d postgres` and set `DATABASE_URL=postgresql://norastock:norastock_local@127.0.0.1:5433/norastock_dev`.

```bash
cd apps/api
../../node_modules/.bin/prisma migrate deploy
npm run db:seed                         # demo tenants & users (refuses production, unset NODE_ENV and non-local databases: prisma/seedGuard.ts)
npm run dev                             # API on :4100
npm run dev:worker                      # outbox dispatcher / scheduled jobs (separate terminal)
```

```bash
cd apps/web && npm run dev              # http://localhost:5174 (proxies /api → :4100)
```

Demo logins (password `DEMO_PASSWORD`, default `NoraStock-Demo-2026`): see `apps/api/prisma/seed.ts` header.

## Tests

```bash
cd apps/api && ../../node_modules/.bin/vitest run --project unit --maxWorkers=2
sudo -u postgres createdb -O norastock norastock_test
DATABASE_URL=postgresql://norastock:norastock_local@127.0.0.1:5432/norastock_test ../../node_modules/.bin/prisma migrate deploy
DATABASE_URL=postgresql://norastock:norastock_local@127.0.0.1:5432/norastock_test ../../node_modules/.bin/vitest run --project db --maxWorkers=1
cd ../web && ../../node_modules/.bin/vitest run --maxWorkers=2 && ../../node_modules/.bin/vite build
```

DB tests refuse any non-loopback database or a database name without `test`.

## Full stack in containers

```bash
docker compose up --build              # web http://localhost:8080, api :4100
docker compose run --rm migrate         # re-apply migrations
docker compose exec api npm run db:seed
```

The root `docker-compose.yml` is the **development/demo** stack (development secrets, demo seed allowed, plain HTTP).
The production-like stack (TLS, production config validation, no demo data, resource limits) is
`deploy/compose.staging.yml` - see `deployment.md` and `staging-rehearsal-2026-11.md`.
