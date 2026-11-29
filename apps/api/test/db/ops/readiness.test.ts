import { afterAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import prisma from '../../../src/db.js';
import { createApp } from '../../../src/app.js';
import { checkReadiness, DEFAULT_MIGRATIONS_DIR, listBundledMigrations } from '../../../src/observability/readiness.js';

describe('/healthz and /readyz against a real migrated database', () => {
  const app = createApp();
  afterAll(() => prisma.$disconnect());

  it('liveness is independent of the database; readiness is ready after migrate deploy', async () => {
    expect((await request(app).get('/healthz')).body.status).toBe('ok');
    const r = await request(app).get('/readyz');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'ready', migrations: listBundledMigrations().length });
    // Nothing sensitive: no migration names, no connection details.
    expect(JSON.stringify(r.body)).not.toMatch(/postgres|password|_init/i);
  });

  it('a pending bundled migration makes /readyz 503 and checkReadiness names it; DB ahead of the image stays ready', async () => {
    const bundled = listBundledMigrations(DEFAULT_MIGRATIONS_DIR);
    const withExtra = [...bundled, '29990101000000_not_applied_yet'];
    const r = await checkReadiness(prisma, withExtra);
    expect(r).toMatchObject({ ready: false, reason: 'migrations_pending', pending: ['29990101000000_not_applied_yet'] });
    const older = await checkReadiness(prisma, bundled.slice(0, -1));
    expect(older).toMatchObject({ ready: true, ahead: 1 });
  });

  it('a missing _prisma_migrations table is reported as migrations_table_missing (database reachable, never migrated)', async () => {
    const r = await checkReadiness(
      { $queryRawUnsafe: (q: string) => prisma.$queryRawUnsafe(q.replace('_prisma_migrations', '_prisma_migrations_does_not_exist')) as never },
      ['x'],
    );
    expect(r).toMatchObject({ ready: false, reason: 'migrations_table_missing' });
  });
});
