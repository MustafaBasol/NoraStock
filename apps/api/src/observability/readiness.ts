/**
 * Readiness = database reachable AND every migration bundled in this image has been applied.
 *
 * Compares the directory names under `prisma/migrations` (shipped in the image) with the finished rows of
 * `_prisma_migrations`. Policy (forward-only, expand/contract — see docs/operations/release-management.md):
 *  - a bundled migration that is not applied (or applied but not finished / rolled back)  -> NOT ready;
 *  - a migration applied in the database but unknown to this image (a newer release ran `migrate deploy`, then we were
 *    rolled back to an older image)                                                     -> still ready (reported as `ahead`).
 */
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type ReadinessDb = { $queryRawUnsafe<T = unknown>(query: string): Promise<T> };

export type ReadinessResult = {
  ready: boolean;
  reason?: 'database_unreachable' | 'migrations_table_missing' | 'migrations_pending' | 'migration_failed';
  bundled: number;
  applied: number;
  pending: string[];
  failed: string[];
  ahead: number;
};

export const DEFAULT_MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../prisma/migrations');

/** Migration directory names (sorted). `migration_lock.toml` and other files are ignored. */
export function listBundledMigrations(dir: string = DEFAULT_MIGRATIONS_DIR): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

type Row = { migration_name: string; finished_at: Date | null; rolled_back_at: Date | null };

export async function checkReadiness(db: ReadinessDb, bundled: string[]): Promise<ReadinessResult> {
  const base = { bundled: bundled.length, applied: 0, pending: [] as string[], failed: [] as string[], ahead: 0 };
  let rows: Row[];
  try {
    rows = await db.$queryRawUnsafe<Row[]>('SELECT migration_name, finished_at, rolled_back_at FROM "_prisma_migrations"');
  } catch (err) {
    // 42P01 = undefined_table: the database is reachable but `migrate deploy` never ran.
    const text = `${(err as { code?: string }).code ?? ''} ${(err as Error).message ?? ''} ${JSON.stringify((err as { meta?: unknown }).meta ?? '')}`;
    const missing = /42P01|_prisma_migrations.*does not exist|relation .* does not exist/i.test(text);
    return { ...base, ready: false, reason: missing ? 'migrations_table_missing' : 'database_unreachable', pending: missing ? bundled : [] };
  }
  const applied = new Set<string>();
  const failed: string[] = [];
  for (const r of rows) {
    if (r.finished_at && !r.rolled_back_at) applied.add(r.migration_name);
    else if (!r.finished_at && !r.rolled_back_at) failed.push(r.migration_name);
  }
  const pending = bundled.filter((m) => !applied.has(m));
  const known = new Set(bundled);
  const ahead = [...applied].filter((m) => !known.has(m)).length;
  const result = { ...base, applied: applied.size, pending, failed, ahead };
  if (failed.length > 0) return { ...result, ready: false, reason: 'migration_failed' };
  if (pending.length > 0) return { ...result, ready: false, reason: 'migrations_pending' };
  return { ...result, ready: true };
}
