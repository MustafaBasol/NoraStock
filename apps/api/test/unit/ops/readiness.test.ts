import { describe, expect, it } from 'vitest';
import { checkReadiness, DEFAULT_MIGRATIONS_DIR, listBundledMigrations } from '../../../src/observability/readiness.js';

const done = (name: string) => ({ migration_name: name, finished_at: new Date(), rolled_back_at: null });
const dbWith = (rows: unknown[] | Error) => ({
  $queryRawUnsafe: async () => {
    if (rows instanceof Error) throw rows;
    return rows as never;
  },
});

describe('readiness (database + migrations applied)', () => {
  const bundled = ['001_a', '002_b', '003_c'];

  it('ready when every bundled migration is applied', async () => {
    const r = await checkReadiness(dbWith(bundled.map(done)), bundled);
    expect(r).toMatchObject({ ready: true, applied: 3, pending: [], ahead: 0 });
  });

  it('not ready while a bundled migration is pending', async () => {
    const r = await checkReadiness(dbWith(['001_a', '002_b'].map(done)), bundled);
    expect(r).toMatchObject({ ready: false, reason: 'migrations_pending', pending: ['003_c'] });
  });

  it('not ready when a migration started but never finished (failed)', async () => {
    const r = await checkReadiness(dbWith([done('001_a'), done('002_b'), { migration_name: '003_c', finished_at: null, rolled_back_at: null }]), bundled);
    expect(r).toMatchObject({ ready: false, reason: 'migration_failed', failed: ['003_c'] });
  });

  it('a rolled-back migration counts as pending', async () => {
    const r = await checkReadiness(dbWith([done('001_a'), done('002_b'), { migration_name: '003_c', finished_at: new Date(), rolled_back_at: new Date() }]), bundled);
    expect(r).toMatchObject({ ready: false, reason: 'migrations_pending', pending: ['003_c'] });
  });

  it('rollback compatibility: a database AHEAD of the image (newer release migrated) is still ready', async () => {
    const r = await checkReadiness(dbWith([...bundled, '004_newer'].map(done)), bundled);
    expect(r).toMatchObject({ ready: true, ahead: 1, pending: [] });
  });

  it('missing _prisma_migrations table -> migrations_table_missing; other errors -> database_unreachable', async () => {
    const missing = await checkReadiness(dbWith(Object.assign(new Error('relation "_prisma_migrations" does not exist'), { code: '42P01' })), bundled);
    expect(missing).toMatchObject({ ready: false, reason: 'migrations_table_missing' });
    const down = await checkReadiness(dbWith(new Error('connect ECONNREFUSED 127.0.0.1:5432')), bundled);
    expect(down).toMatchObject({ ready: false, reason: 'database_unreachable' });
  });

  it('the bundled list is read from the real prisma/migrations directory (names only, sorted, no lock file)', () => {
    const names = listBundledMigrations(DEFAULT_MIGRATIONS_DIR);
    expect(names.length).toBeGreaterThan(0);
    expect(names).toEqual([...names].sort());
    expect(names.every((n) => /^\d{14}_[a-z0-9_]+$/.test(n))).toBe(true);
  });
});
