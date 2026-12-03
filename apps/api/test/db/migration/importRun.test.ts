/**
 * NORASTOCK-011 Part B.1: the importer records a durable MigrationImportRun (per-clinic row counts + id digests) INSIDE the import transaction,
 * only for a clean apply. Uses a hand-built synthetic bundle (no NoraMedi exporter needed).
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { runImport } from '../../../scripts/migration/lib/importer.js';
import { idsSha256 } from '../../../scripts/migration/lib/digest.js';
import { PROBE_TABLE_ENTITIES, revokeImportRun } from '../../../scripts/migration/lib/importRun.js';
import { newClient } from '../../../scripts/migration/lib/pgutil.js';
import { MIGRATION_PROBE_TABLES } from '@norastock/contracts';
import { API_ROOT, ISSUER, TARGET_URL, assertDisposable, connect, provisionTarget, resetTarget, runTsx } from './support.js';
import { buildSyntheticBundle, type SyntheticBundle } from './syntheticBundle.js';

const ORG = 'nm-org-1';
const CLINICS = [{ id: 'clinic-a', name: 'A' }, { id: 'clinic-b', name: 'B' }];
const REVOKE_CLI = path.join(API_ROOT, 'scripts/migration/revoke-run.ts');
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const tgt = async <T = Record<string, any>>(sql: string, params: unknown[] = []): Promise<T[]> => { // eslint-disable-line @typescript-eslint/no-explicit-any
  const c = await connect(TARGET_URL);
  try { return (await c.query(sql, params)).rows as T[]; } finally { await c.end(); }
};
let bundle: SyntheticBundle;
const bundles: SyntheticBundle[] = [];
const opts = (over: Partial<Parameters<typeof runImport>[0]> = {}) => ({ bundleDir: bundle.dir, databaseUrl: TARGET_URL, issuer: ISSUER, apply: true, ...over });

beforeEach(async () => {
  assertDisposable(TARGET_URL, 'DATABASE_URL (target)');
  await resetTarget();
  await provisionTarget({ externalOrganizationId: ORG, clinics: CLINICS });
  bundle = buildSyntheticBundle({ organizationId: ORG, clinicIds: CLINICS.map((c) => c.id) });
  bundles.push(bundle);
});
afterAll(() => bundles.forEach((b) => b.cleanup()));

describe('digest', () => {
  it('pins the shared digest (identical in NoraMedi)', () => {
    expect(idsSha256(['b', 'a', 'c'])).toBe('ea7fb08b7a2dc4619ffb7c7bb38d95a2047935fa165d71b12efd3852a2e6d0cc');
    expect(idsSha256(['a', 'b', 'c'])).toBe(sha('a\nb\nc'));
    expect(idsSha256([])).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    // JS string comparison (UTF-16 code units, case sensitive): 'B' < 'a'
    expect(idsSha256(['a', 'B'])).toBe(sha('B\na'));
  });
  it('probe tables stay in sync with the contract', () => {
    expect(PROBE_TABLE_ENTITIES.map(([t]) => t)).toEqual([...MIGRATION_PROBE_TABLES]);
  });
});

describe('importer records MigrationImportRun', () => {
  it('a clean --apply records exactly ONE run with correct per-clinic digests (recomputed independently)', async () => {
    const r = await runImport(opts());
    expect(r.ok).toBe(true);
    expect(r.committed).toBe(true);
    const runs = await tgt('SELECT * FROM "MigrationImportRun"');
    expect(runs).toHaveLength(1);
    const run = runs[0]!;
    const link = (await tgt('SELECT id, "organizationId", "integrationId" FROM "IntegrationTenantLink"'))[0]!;
    expect(run).toMatchObject({
      integrationId: link.integrationId, tenantLinkId: link.id, organizationId: link.organizationId, externalOrganizationId: ORG, manifestSha256: bundle.manifestSha256,
      formatVersion: 1, exporterVersion: '0.0.0-test', status: 'COMPLETED', revokedAt: null, revokedReason: null, reconcileMode: 'pre-live',
    });
    expect(run.sourceSnapshot).toMatch(/^snap-/);
    expect(run.sourceDatabaseNameSha256).toMatch(/^[0-9a-f]{64}$/);
    expect((run.exportedAt as Date).toISOString()).toBe('2026-12-01T10:00:00.000Z');
    expect(run.reconcileChecks).toBe(r.reconcile!.checks.length);
    expect(run.reconcileChecks).toBeGreaterThan(5);
    expect(run.targetSchemaMigration).toBe((await tgt(`SELECT migration_name FROM _prisma_migrations ORDER BY migration_name DESC LIMIT 1`))[0]!.migration_name);
    const siteIds = Object.fromEntries((await tgt('SELECT "externalSiteId", "siteId" FROM "IntegrationSiteLink"')).map((l) => [l.externalSiteId, l.siteId]));
    const clinics = run.clinics as Array<{ externalSiteId: string; siteId: string; tables: Record<string, { rows: number; idsSha256: string }> }>;
    expect(clinics.map((c) => c.externalSiteId)).toEqual(['clinic-a', 'clinic-b']);
    for (const c of clinics) {
      expect(c.siteId).toBe(siteIds[c.externalSiteId]);
      expect(Object.keys(c.tables).sort()).toEqual([...MIGRATION_PROBE_TABLES].sort());
      for (const table of MIGRATION_PROBE_TABLES) {
        const expected = bundle.ids[c.externalSiteId]![table]!;
        expect(c.tables[table]).toEqual({ rows: expected.length, idsSha256: sha([...expected].sort().join('\n')) });
        // and the digest equals what the migrated target rows hash to (independent of the bundle)
        const actual = (await tgt(`SELECT id FROM "${table}" WHERE "siteId" = $1`, [c.siteId])).map((x) => x.id as string);
        expect(c.tables[table]!.idsSha256).toBe(idsSha256(actual));
      }
      expect(c.tables.InventoryItem!.rows).toBe(2);
      expect(c.tables.InventoryTransaction).toEqual({ rows: 0, idsSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' });
    }
    expect((await tgt(`SELECT count(*)::int AS n FROM "AuditLog" WHERE action = 'migration.noramedi.run_recorded' AND "entityId" = $1`, [run.id]))[0]!.n).toBe(1);
  });

  it('records nothing for a dry-run, for a failed reconcile / conflicting data, and for a target error', async () => {
    const dry = await runImport(opts({ apply: false }));
    expect(dry.ok).toBe(true);
    expect(dry.committed).toBe(false);
    expect(await tgt('SELECT id FROM "MigrationImportRun"')).toHaveLength(0);

    // failed reconcile (pre-live): the target holds a row outside the bundle -> not clean, nothing committed, no run
    const link = (await tgt('SELECT l."siteId", s."organizationId" FROM "IntegrationSiteLink" l JOIN "Site" s ON s.id = l."siteId" LIMIT 1'))[0]!;
    await tgt(`INSERT INTO "InventoryItem" (id, "siteId", "organizationId", name, "updatedAt") VALUES ('stray-item-1', $1, $2, 'Stray', now())`, [link.siteId, link.organizationId]);
    const failed = await runImport(opts());
    expect(failed.reconcile!.ok).toBe(false);
    expect(failed.ok).toBe(false);
    expect(failed.committed).toBe(false);
    expect(await tgt('SELECT id FROM "MigrationImportRun"')).toHaveLength(0);
    await tgt(`DELETE FROM "InventoryItem" WHERE id = 'stray-item-1'`);

    // conflict: an existing item with the same id but different content (never overwritten) -> problems, nothing committed
    await runImport(opts());
    await tgt('DELETE FROM "MigrationImportRun"');
    await tgt(`UPDATE "InventoryItem" SET name = 'tampered' WHERE id = $1`, [bundle.ids['clinic-a']!.InventoryItem![0]]);
    const conflict = await runImport(opts());
    expect(conflict.ok).toBe(false);
    expect(conflict.committed).toBe(false);
    expect(await tgt('SELECT id FROM "MigrationImportRun"')).toHaveLength(0);

    // target error (unlinked clinic) -> nothing
    await resetTarget();
    await provisionTarget({ externalOrganizationId: ORG, clinics: CLINICS, linkClinics: ['clinic-a'] });
    const bad = await runImport(opts());
    expect(bad.ok).toBe(false);
    expect(bad.committed).toBe(false);
    expect(await tgt('SELECT id FROM "MigrationImportRun"')).toHaveLength(0);
    expect(await tgt('SELECT id FROM "InventoryItem"')).toHaveLength(0);
  });

  it('records nothing when the apply fails mid-transaction (rolled back together with the data)', async () => {
    await expect(runImport(opts({ injectFailureAfterChunks: 1 }))).rejects.toThrow(/INJECTED_FAILURE/);
    expect(await tgt('SELECT id FROM "MigrationImportRun"')).toHaveLength(0);
    expect(await tgt('SELECT id FROM "InventoryItem"')).toHaveLength(0);
  });

  it('a clean NO-OP re-import records the run once when absent (post-live recorded as such) and is idempotent', async () => {
    expect((await runImport(opts())).committed).toBe(true);
    // an organization migrated BEFORE this feature: the run row does not exist
    await tgt('DELETE FROM "MigrationImportRun"');
    const again = await runImport(opts({ postLive: true }));
    expect(again.ok).toBe(true);
    expect(again.notes.join(' ')).toMatch(/NO-OP/);
    const runs = await tgt('SELECT * FROM "MigrationImportRun"');
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ reconcileMode: 'post-live', status: 'COMPLETED' });
    // a third run changes nothing (ON CONFLICT DO NOTHING; no second audit row)
    await runImport(opts({ postLive: true }));
    expect(await tgt('SELECT id FROM "MigrationImportRun"')).toHaveLength(1);
    // one audit row for the first run, one for the re-recorded run; the idempotent third import adds none
    expect((await tgt(`SELECT count(*)::int AS n FROM "AuditLog" WHERE action = 'migration.noramedi.run_recorded'`))[0]!.n).toBe(2);
  });

  it('digests are computed per clinic from the bundle (a clinic with no rows of a table gets the empty digest)', async () => {
    const b = buildSyntheticBundle({ organizationId: ORG, clinicIds: ['clinic-a', 'clinic-b'], itemsPerClinic: 3 });
    bundles.push(b);
    const r = await runImport(opts({ bundleDir: b.dir }));
    expect(r.ok).toBe(true);
    const clinics = (await tgt('SELECT clinics FROM "MigrationImportRun"'))[0]!.clinics as Array<{ externalSiteId: string; tables: Record<string, { rows: number }> }>;
    expect(clinics.map((c) => c.tables.InventoryItem!.rows)).toEqual([3, 3]);
  });
});

describe('revoke-run', () => {
  async function recordedRun(): Promise<string> {
    expect((await runImport(opts())).committed).toBe(true);
    return (await tgt('SELECT id FROM "MigrationImportRun"'))[0]!.id as string;
  }
  const cliEnv = { NORASTOCK_IMPORT_DATABASE_URL: TARGET_URL };

  it('revokes (status, time, reason), writes one audit row, and is idempotent', async () => {
    const id = await recordedRun();
    const r1 = runTsx(REVOKE_CLI, ['--run', id, '--reason', 'DATA_ERROR'], cliEnv);
    expect(r1.status).toBe(0);
    expect(r1.stdout).toMatch(/REVOKED \(DATA_ERROR\)/);
    const row = (await tgt('SELECT status, "revokedAt", "revokedReason" FROM "MigrationImportRun" WHERE id = $1', [id]))[0]!;
    expect(row).toMatchObject({ status: 'REVOKED', revokedReason: 'DATA_ERROR' });
    expect(row.revokedAt).toBeInstanceOf(Date);
    const r2 = runTsx(REVOKE_CLI, ['--run', id, '--reason', 'OPERATOR_REQUEST'], cliEnv);
    expect(r2.status).toBe(0);
    expect(r2.stdout).toMatch(/already REVOKED/);
    expect((await tgt('SELECT "revokedReason" FROM "MigrationImportRun" WHERE id = $1', [id]))[0]!.revokedReason).toBe('DATA_ERROR');
    const audit = await tgt(`SELECT metadata, "integrationId", "organizationId" FROM "AuditLog" WHERE action = 'migration.noramedi.run_revoked' AND "entityId" = $1`, [id]);
    expect(audit).toHaveLength(1);
    expect(audit[0]!.metadata).toMatchObject({ reason: 'DATA_ERROR', manifestSha256: bundle.manifestSha256 });
  });

  it('refuses unknown reasons, unknown runs, a missing target URL and non-loopback targets', async () => {
    const id = await recordedRun();
    expect(runTsx(REVOKE_CLI, ['--run', id, '--reason', 'BECAUSE'], cliEnv).status).toBe(2);
    expect(runTsx(REVOKE_CLI, ['--run', '00000000-0000-0000-0000-000000000000', '--reason', 'DATA_ERROR'], cliEnv).status).toBe(2);
    expect(runTsx(REVOKE_CLI, ['--run', id], cliEnv).status).toBe(2);
    expect(runTsx(REVOKE_CLI, ['--run', id, '--reason', 'DATA_ERROR'], { NORASTOCK_IMPORT_DATABASE_URL: 'postgresql://u:p@db.example.com:5432/norastock', DATABASE_URL: undefined }).stderr).toMatch(/not loopback/);
    expect((await tgt('SELECT status FROM "MigrationImportRun" WHERE id = $1', [id]))[0]!.status).toBe('COMPLETED');
  });

  it('library: a rolled-back revoke leaves the run untouched; closed reason codes only', async () => {
    const id = await recordedRun();
    const c = newClient(TARGET_URL, 'test-revoke');
    await c.connect();
    try {
      await expect(revokeImportRun(c, id, 'nope')).rejects.toThrow(/--reason must be one of/);
      expect((await revokeImportRun(c, id, 'SUPERSEDED')).changed).toBe(true);
    } finally { await c.end(); }
    expect((await tgt('SELECT "revokedReason" FROM "MigrationImportRun" WHERE id = $1', [id]))[0]!.revokedReason).toBe('SUPERSEDED');
  });
});

