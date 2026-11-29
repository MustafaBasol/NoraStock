/**
 * DB test support. Requires DATABASE_URL pointing at a DISPOSABLE loopback
 * database (refuses anything else). Schema is applied with
 * `prisma migrate deploy` (see test/support/globalSetup or CI).
 */
import prisma from '../../src/db.js';

export function assertDisposableDatabase(): void {
  const url = process.env.DATABASE_URL ?? '';
  const ok = /@(127\.0\.0\.1|localhost|postgres)(:\d+)?\//.test(url) && /test/i.test(url);
  if (!ok) throw new Error('DB tests require a loopback DATABASE_URL whose database name contains "test"');
}

/** Truncate every application table (TRUNCATE bypasses append-only row triggers by design). */
export async function resetDatabase(): Promise<void> {
  assertDisposableDatabase();
  const rows = await prisma.$queryRaw<Array<{ tablename: string }>>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (rows.length === 0) return;
  const list = rows.map((r) => `"${r.tablename}"`).join(', ');
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
}

export { prisma };
