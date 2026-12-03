/**
 * Durable record of a CLEAN import (MigrationImportRun), written by the importer INSIDE the import transaction immediately before COMMIT.
 * The signed attestation endpoint (GET /api/integration/v1/migrations/attestation) serves it; NoraMedi verifies its cutover evidence against it.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { readEntity, type Bundle, type BundleEntity } from './bundle.js';
import { idsSha256 } from './digest.js';
import type { Queryable, Rec } from './pgutil.js';
import type { ReconcileReport } from './reconciler.js';
import type { TargetInfo } from './target.js';

/** Probe tables (NoraStock table name -> bundle entity). Keep in sync with MIGRATION_PROBE_TABLES in @norastock/contracts. */
export const PROBE_TABLE_ENTITIES: ReadonlyArray<readonly [string, BundleEntity]> = [
  ['InventoryItem', 'items'],
  ['InventoryTransaction', 'transactions'],
  ['InventoryBatch', 'batches'],
  ['InventoryLocation', 'locations'],
  ['InventoryCustodyRecord', 'custodyRecords'],
  ['InventoryCountSession', 'countSessions'],
  ['Supplier', 'suppliers'],
  ['PurchaseInvoice', 'purchaseInvoices'],
];

export type ClinicRunEntry = { externalSiteId: string; siteId: string; tables: Record<string, { rows: number; idsSha256: string }> };

/** Per-clinic row count + id digest of the probe tables, computed from the BUNDLE rows whose clinicId is that clinic. */
export async function computeClinicTables(bundle: Bundle, siteIdByClinic: ReadonlyMap<string, string>, extra: Partial<Record<string, readonly Rec[]>> = {}): Promise<ClinicRunEntry[]> {
  const clinicIds = bundle.manifest.clinicIds;
  const idsByClinic = new Map<string, Map<string, string[]>>(clinicIds.map((c) => [c, new Map(PROBE_TABLE_ENTITIES.map(([table]) => [table, [] as string[]]))]));
  for (const [table, entity] of PROBE_TABLE_ENTITIES) {
    for await (const row of readEntity(bundle, entity)) {
      const tables = idsByClinic.get(String(row.clinicId));
      if (tables) tables.get(table)!.push(String(row.id));
    }
    // supplemental rows of a corroborated-gap baseline count as baseline rows of their clinic
    for (const row of extra[entity] ?? []) idsByClinic.get(String(row.clinicId))?.get(table)!.push(String(row.id));
  }
  return clinicIds.map((externalSiteId) => ({
    externalSiteId,
    siteId: siteIdByClinic.get(externalSiteId)!,
    tables: Object.fromEntries(PROBE_TABLE_ENTITIES.map(([table]) => {
      const ids = idsByClinic.get(externalSiteId)!.get(table)!;
      return [table, { rows: ids.length, idsSha256: idsSha256(ids) }];
    })),
  }));
}

/** Latest applied NoraStock migration name: `_prisma_migrations` when present, else the newest directory of prisma/migrations (psql-applied targets). */
export async function latestAppliedMigration(db: Queryable): Promise<string> {
  const has = (await db.query(`SELECT to_regclass('public."_prisma_migrations"') AS t`)).rows[0]?.t;
  if (has) {
    const row = (await db.query('SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name DESC LIMIT 1')).rows[0];
    if (row?.migration_name) return String(row.migration_name);
  }
  const dir = path.resolve(import.meta.dirname, '../../../prisma/migrations');
  if (existsSync(dir)) {
    const names = readdirSync(dir).filter((n) => /^\d{14}_/.test(n)).sort();
    if (names.length > 0) return names[names.length - 1]!;
  }
  return 'unknown';
}

/**
 * Insert the run (idempotent on (integrationId, manifestSha256)). Returns the run id when a NEW row was written, null when the bundle
 * already has its run. Call only for a clean apply (no problems, reconcile ok), inside the open import transaction.
 */
export async function recordImportRun(db: Queryable, bundle: Bundle, target: TargetInfo, reconcile: ReconcileReport): Promise<string | null> {
  const m = bundle.manifest;
  const clinics = await computeClinicTables(bundle, target.siteIdByClinic);
  const targetSchemaMigration = await latestAppliedMigration(db);
  const res = await db.query(
    `INSERT INTO "MigrationImportRun"
       ("id", "integrationId", "tenantLinkId", "organizationId", "externalOrganizationId", "manifestSha256", "formatVersion", "exporterVersion",
        "exportedAt", "sourceSnapshot", "sourceDatabaseNameSha256", "targetSchemaMigration", "reconcileMode", "reconcileChecks", "clinics", "status")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb, 'COMPLETED')
     ON CONFLICT ("integrationId", "manifestSha256") DO NOTHING
     RETURNING "id"`,
    [
      randomUUID(), target.integrationId, target.tenantLinkId, target.organizationId, m.organizationId, bundle.manifestSha256, m.formatVersion,
      String(m.exporter?.version ?? 'unknown').slice(0, 200), m.exportedAt, m.source?.snapshot ?? null,
      m.source?.databaseNameSha256 ?? null, targetSchemaMigration, reconcile.mode, reconcile.checks.length, JSON.stringify(clinics),
    ],
  );
  return res.rows[0] ? String(res.rows[0].id) : null;
}

export const REVOKE_REASONS = ['DATA_ERROR', 'RE_MIGRATION_REQUIRED', 'OPERATOR_REQUEST', 'SUPERSEDED'] as const;
export type RevokeReason = (typeof REVOKE_REASONS)[number];

export class RevokeError extends Error {}

/** Mark a run REVOKED (idempotent: an already revoked run keeps its first reason and writes no second audit row). Closed reason codes only. */
export async function revokeImportRun(db: Queryable & { query: Queryable['query'] }, runId: string, reason: string): Promise<{ changed: boolean; status: string; revokedReason: string | null }> {
  if (!(REVOKE_REASONS as readonly string[]).includes(reason)) throw new RevokeError(`--reason must be one of ${REVOKE_REASONS.join(', ')}`);
  await db.query('BEGIN');
  try {
    const run = (await db.query(
      'SELECT "id", "integrationId", "organizationId", "manifestSha256", "status", "revokedReason" FROM "MigrationImportRun" WHERE "id" = $1 FOR UPDATE',
      [runId],
    )).rows[0];
    if (!run) throw new RevokeError(`no MigrationImportRun ${runId}`);
    if (run.status === 'REVOKED') {
      await db.query('ROLLBACK');
      return { changed: false, status: 'REVOKED', revokedReason: run.revokedReason ?? null };
    }
    await db.query(`UPDATE "MigrationImportRun" SET "status" = 'REVOKED', "revokedAt" = now(), "revokedReason" = $2 WHERE "id" = $1`, [runId, reason]);
    await db.query(
      `INSERT INTO "AuditLog" (id, "organizationId", "actorType", "integrationId", action, "entityType", "entityId", metadata)
       VALUES ($1, $2, 'SYSTEM', $3, 'migration.noramedi.run_revoked', 'MigrationImportRun', $4, $5::jsonb)`,
      [randomUUID(), run.organizationId, run.integrationId, runId, JSON.stringify({ reason, manifestSha256: run.manifestSha256 })],
    );
    await db.query('COMMIT');
    return { changed: true, status: 'REVOKED', revokedReason: reason };
  } catch (e) {
    try { await db.query('ROLLBACK'); } catch { /* already rolled back */ }
    throw e;
  }
}

/**
 * Revoke a re-baseline run (MigrationRebaselineRun): same closed reasons, same idempotence, same audit action as revokeImportRun
 * (migration.noramedi.run_revoked, entityType MigrationRebaselineRun).
 */
export async function revokeRebaselineRun(db: Queryable & { query: Queryable['query'] }, runId: string, reason: string): Promise<{ changed: boolean; status: string; revokedReason: string | null }> {
  if (!(REVOKE_REASONS as readonly string[]).includes(reason)) throw new RevokeError(`--reason must be one of ${REVOKE_REASONS.join(', ')}`);
  await db.query('BEGIN');
  try {
    const run = (await db.query(
      'SELECT "id", "integrationId", "organizationId", "baselineManifestSha256", "status", "revokedReason" FROM "MigrationRebaselineRun" WHERE "id" = $1 FOR UPDATE',
      [runId],
    )).rows[0];
    if (!run) throw new RevokeError(`no MigrationRebaselineRun ${runId}`);
    if (run.status === 'REVOKED') {
      await db.query('ROLLBACK');
      return { changed: false, status: 'REVOKED', revokedReason: run.revokedReason ?? null };
    }
    await db.query(`UPDATE "MigrationRebaselineRun" SET "status" = 'REVOKED', "revokedAt" = now(), "revokedReason" = $2 WHERE "id" = $1`, [runId, reason]);
    await db.query(
      `INSERT INTO "AuditLog" (id, "organizationId", "actorType", "integrationId", action, "entityType", "entityId", metadata)
       VALUES ($1, $2, 'SYSTEM', $3, 'migration.noramedi.run_revoked', 'MigrationRebaselineRun', $4, $5::jsonb)`,
      [randomUUID(), run.organizationId, run.integrationId, runId, JSON.stringify({ reason, kind: 'rebaseline', baselineManifestSha256: run.baselineManifestSha256 })],
    );
    await db.query('COMMIT');
    return { changed: true, status: 'REVOKED', revokedReason: reason };
  } catch (e) {
    try { await db.query('ROLLBACK'); } catch { /* already rolled back */ }
    throw e;
  }
}
