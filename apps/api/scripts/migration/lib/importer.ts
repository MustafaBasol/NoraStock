/**
 * NoraMedi bundle -> NoraStock importer core. Everything happens in ONE transaction:
 *   - dry-run (default): runs every write + the reconciliation, then ROLLS BACK;
 *   - apply: commits only if there are no conflicts/failures AND the reconciliation is clean.
 * Triggers stay enabled (same-site / same-tenant guards fire; ledgers are append-only: inserts only).
 * Re-runs are idempotent: an existing id is skipped when its content matches, reported as a conflict when it
 * differs, and NEVER overwritten.
 */
import { createHash, randomUUID } from 'node:crypto';
import { loadBundle, readAll, readBatches, type Bundle } from './bundle.js';
import { ENTITY_DEFS, MappingError, diffFields, syntheticEmail, type Anomaly, type EntityDef, type TargetCtx } from './mapping.js';
import { chunk, newClient, type Queryable, type Rec } from './pgutil.js';
import { resolveTarget, lookupUserMap, TargetError, type TargetInfo } from './target.js';
import { runReconcile, type ReconcileReport } from './reconciler.js';
import { recordImportRun } from './importRun.js';

export interface ImportOptions {
  bundleDir: string;
  databaseUrl: string;
  issuer: string;
  apply: boolean;
  /** The target already took live writes: balances are not compared, only stable fields of mutable rows. */
  postLive?: boolean;
  /** Compare every column of mutable rows when deciding identical-vs-conflict (default: identity fields only). */
  strict?: boolean;
  recipesAsKits?: boolean;
  expectManifestSha256?: string;
  /**
   * FAILURE-DRILL HOOK (disposable databases only; the CLI refuses it with --allow-remote-target): abort with an error after this
   * many INSERT chunks, inside the open transaction, to prove an interrupted import leaves nothing behind.
   */
  injectFailureAfterChunks?: number;
}

export interface EntityStats {
  bundle: number;
  inserted: number;
  identical: number;
  conflicts: number;
  failed: number;
}

export interface ImportProblem {
  entity: string;
  id: string;
  kind: 'conflict' | 'failed' | 'mapping';
  message: string;
}

export interface ImportResult {
  ok: boolean;
  mode: 'dry-run' | 'apply';
  committed: boolean;
  organizationId: string;
  manifestSha256: string;
  entities: Record<string, EntityStats>;
  users: { bundle: number; created: number; adopted: number; existing: number; identitiesCreated: number; membershipsCreated: number };
  kits: { created: number; skipped: number } | null;
  problems: ImportProblem[];
  problemsTotal: number;
  anomalies: Anomaly[];
  anomaliesTotal: number;
  notes: string[];
  reconcile: ReconcileReport | null;
}

const MAX_PROBLEMS = 100;
const MAX_ANOMALIES = 200;

function deterministicUuid(ns: string): string {
  const h = createHash('sha256').update(ns).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function insertSql(table: string, columns: string[], rowCount: number): string {
  const cols = columns.map((c) => `"${c}"`).join(', ');
  const tuples: string[] = [];
  let p = 1;
  for (let r = 0; r < rowCount; r++) {
    tuples.push('(' + columns.map(() => `$${p++}`).join(', ') + ')');
  }
  return `INSERT INTO "${table}" (${cols}) VALUES ${tuples.join(', ')}`;
}

async function insertRows(db: Queryable, table: string, columns: string[], rows: Rec[]): Promise<{ inserted: number; failures: Array<{ id: string; message: string }> }> {
  if (rows.length === 0) return { inserted: 0, failures: [] };
  const flat = (rs: Rec[]) => rs.flatMap((r) => columns.map((c) => (r[c] === undefined ? null : r[c])));
  await db.query('SAVEPOINT imp_chunk');
  try {
    await db.query(insertSql(table, columns, rows.length), flat(rows));
    await db.query('RELEASE SAVEPOINT imp_chunk');
    return { inserted: rows.length, failures: [] };
  } catch {
    await db.query('ROLLBACK TO SAVEPOINT imp_chunk');
    await db.query('RELEASE SAVEPOINT imp_chunk');
  }
  // Locate the offending rows one by one so a dry-run reports every problem, not just the first.
  let inserted = 0;
  const failures: Array<{ id: string; message: string }> = [];
  for (const row of rows) {
    await db.query('SAVEPOINT imp_row');
    try {
      await db.query(insertSql(table, columns, 1), flat([row]));
      await db.query('RELEASE SAVEPOINT imp_row');
      inserted++;
    } catch (e) {
      await db.query('ROLLBACK TO SAVEPOINT imp_row');
      await db.query('RELEASE SAVEPOINT imp_row');
      failures.push({ id: String(row.id), message: (e as Error).message.split('\n')[0]! });
    }
  }
  return { inserted, failures };
}

class Collector {
  problems: ImportProblem[] = [];
  problemsTotal = 0;
  anomalies: Anomaly[] = [];
  anomaliesTotal = 0;
  addProblem(p: ImportProblem): void {
    this.problemsTotal++;
    if (this.problems.length < MAX_PROBLEMS) this.problems.push(p);
  }
  addAnomalies(list: Anomaly[]): void {
    for (const a of list) {
      this.anomaliesTotal++;
      if (this.anomalies.length < MAX_ANOMALIES) this.anomalies.push(a);
    }
  }
}

interface UserStats { bundle: number; created: number; adopted: number; existing: number; identitiesCreated: number; membershipsCreated: number }

async function importUsers(db: Queryable, bundle: Bundle, target: TargetInfo, col: Collector): Promise<{ map: Map<string, string>; stats: UserStats }> {
  const users = await readAll(bundle, 'users');
  const stats: UserStats = { bundle: users.length, created: 0, adopted: 0, existing: 0, identitiesCreated: 0, membershipsCreated: 0 };
  const map = new Map<string, string>();
  const existing = await lookupUserMap(db, target, users.map((u) => u.id));
  for (const u of users) {
    let userId: string;
    const ident = existing.get(u.id);
    if (ident) {
      if (ident.organizationId !== target.organizationId) {
        col.addProblem({ entity: 'users', id: u.id, kind: 'conflict', message: 'ExternalIdentity exists for another organization' });
        continue;
      }
      userId = ident.userId;
      stats.existing++;
    } else {
      const email = syntheticEmail(target.issuer, u.id, target.integrationId);
      const byEmail = (await db.query('SELECT id FROM "User" WHERE email = $1', [email])).rows[0];
      if (byEmail) {
        userId = byEmail.id;
        stats.adopted++;
      } else {
        const idTaken = (await db.query('SELECT 1 FROM "User" WHERE id = $1', [u.id])).rowCount;
        userId = idTaken ? randomUUID() : u.id;
        await db.query(
          'INSERT INTO "User" (id, email, "passwordHash", name, "updatedAt") VALUES ($1, $2, NULL, $3, now())',
          [userId, email, String(u.name ?? '').slice(0, 200) || 'Imported user'],
        );
        stats.created++;
      }
      await db.query(
        'INSERT INTO "ExternalIdentity" (id, "integrationId", "externalSubject", "userId", "organizationId") VALUES ($1, $2, $3, $4, $5)',
        [randomUUID(), target.integrationId, u.id, userId, target.organizationId],
      );
      stats.identitiesCreated++;
    }
    // Membership: VIEWER, allSites=false, no SiteAccess. Real roles arrive on first federated login. Never touched if present.
    const m = (await db.query('SELECT 1 FROM "Membership" WHERE "organizationId" = $1 AND "userId" = $2', [target.organizationId, userId])).rowCount;
    if (!m) {
      await db.query(
        `INSERT INTO "Membership" (id, "organizationId", "userId", role, "allSites", status, "updatedAt") VALUES ($1, $2, $3, 'VIEWER', false, 'ACTIVE', now())`,
        [randomUUID(), target.organizationId, userId],
      );
      stats.membershipsCreated++;
    }
    map.set(u.id, userId);
  }
  return { map, stats };
}

const chunkCounter = { n: 0 };

async function importEntity(db: Queryable, def: EntityDef, bundle: Bundle, ctx: TargetCtx, opts: ImportOptions, col: Collector): Promise<EntityStats> {
  const stats: EntityStats = { bundle: 0, inserted: 0, identical: 0, conflicts: 0, failed: 0 };
  const compareCols = def.ledger || opts.strict ? def.columns.filter((c) => c !== 'id') : def.stable;
  for await (const batch of readBatches(bundle, def.entity, 500)) {
    const mapped: Rec[] = [];
    for (const src of batch) {
      stats.bundle++;
      const an: Anomaly[] = [];
      try {
        mapped.push(def.map(src, ctx, an));
        col.addAnomalies(an);
      } catch (e) {
        if (!(e instanceof MappingError)) throw e;
        stats.failed++;
        col.addProblem({ entity: def.entity, id: String(src.id), kind: 'mapping', message: `${e.code}: ${e.message}` });
      }
    }
    if (mapped.length === 0) continue;
    const existing = new Map<string, Rec>();
    for (const part of chunk(mapped.map((m) => String(m.id)), 1000)) {
      const rows = (await db.query(`SELECT ${def.columns.map((c) => `"${c}"`).join(', ')} FROM "${def.table}" WHERE id = ANY($1)`, [part])).rows;
      for (const r of rows) existing.set(String(r.id), r);
    }
    const fresh: Rec[] = [];
    for (const m of mapped) {
      const ex = existing.get(String(m.id));
      if (!ex) {
        fresh.push(m);
        continue;
      }
      const diff = diffFields(m, ex, compareCols);
      if (diff.length === 0) stats.identical++;
      else {
        stats.conflicts++;
        col.addProblem({ entity: def.entity, id: String(m.id), kind: 'conflict', message: `existing row differs in ${diff.join(', ')} (never overwritten)` });
      }
    }
    for (const part of chunk(fresh, Math.max(1, Math.min(500, Math.floor(60000 / def.columns.length))))) {
      const res = await insertRows(db, def.table, def.columns, part);
      chunkCounter.n++;
      if (opts.injectFailureAfterChunks !== undefined && chunkCounter.n >= opts.injectFailureAfterChunks) {
        throw new Error(`INJECTED_FAILURE: aborted after ${chunkCounter.n} insert chunk(s) (failure drill; the transaction is rolled back)`);
      }
      stats.inserted += res.inserted;
      for (const f of res.failures) {
        stats.failed++;
        col.addProblem({ entity: def.entity, id: f.id, kind: 'failed', message: f.message });
      }
    }
  }
  return stats;
}

async function importKits(db: Queryable, bundle: Bundle, ctx: TargetCtx, itemIds: Set<string>): Promise<{ created: number; skipped: number }> {
  const recipes = await readAll(bundle, 'recipes');
  const groups = new Map<string, { clinicId: string; kind: string; ownerId: string; lines: Rec[] }>();
  for (const r of recipes) {
    if (r.isOptional || r.deductionTiming !== 'ON_TREATMENT_COMPLETED' || !(r.quantity > 0)) continue;
    if (!itemIds.has(r.inventoryItemId)) continue;
    const key = `${r.kind}:${r.ownerId}`;
    if (!groups.has(key)) groups.set(key, { clinicId: r.clinicId, kind: r.kind, ownerId: r.ownerId, lines: [] });
    groups.get(key)!.lines.push(r);
  }
  let created = 0;
  let skipped = 0;
  for (const [key, g] of groups) {
    const siteId = ctx.siteIdByClinic.get(g.clinicId)!;
    const externalKey = g.kind === 'service' ? g.ownerId : `package:${g.ownerId}`;
    const exists = (await db.query('SELECT 1 FROM "ConsumptionKit" WHERE "siteId" = $1 AND "externalKey" = $2', [siteId, externalKey])).rowCount;
    if (exists) {
      skipped++;
      continue;
    }
    const kitId = deterministicUuid(`kit|${siteId}|${key}`);
    await db.query(
      'INSERT INTO "ConsumptionKit" (id, "siteId", name, "externalKey", "isActive", "updatedAt") VALUES ($1, $2, $3, $4, true, now())',
      [kitId, siteId, `noramedi:${g.kind}:${g.ownerId}`, externalKey],
    );
    for (const l of g.lines) {
      await db.query('INSERT INTO "ConsumptionKitLine" (id, "kitId", "itemId", quantity) VALUES ($1, $2, $3, $4)', [deterministicUuid(`kitline|${kitId}|${l.inventoryItemId}`), kitId, l.inventoryItemId, l.quantity]);
    }
    created++;
  }
  return { created, skipped };
}

export async function runImport(opts: ImportOptions): Promise<ImportResult> {
  const bundle = await loadBundle(opts.bundleDir, { expectManifestSha256: opts.expectManifestSha256 });
  chunkCounter.n = 0;
  const col = new Collector();
  const notes: string[] = [];
  const client = newClient(opts.databaseUrl, 'norastock-migration-import');
  await client.connect();
  let committed = false;
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    // One importer per organization at a time.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`norastock-import:${bundle.manifest.organizationId}`]);

    const target = await resolveTarget(client, bundle, opts.issuer);

    const { map: userMap, stats: userStats } = await importUsers(client, bundle, target, col);
    const ctx: TargetCtx = { organizationId: target.organizationId, siteIdByClinic: target.siteIdByClinic, userIdBySource: userMap };

    const entities: Record<string, EntityStats> = {};
    for (const def of ENTITY_DEFS) {
      entities[def.entity] = await importEntity(client, def, bundle, ctx, opts, col);
    }
    if (entities.purchaseInvoices && bundle.manifest.rowCounts.purchaseInvoices) {
      notes.push('PurchaseInvoice.documentKey is not migrated (scanned documents live in NoraMedi object storage); the column is NULL in NoraStock.');
    }
    notes.push('Recipes (AppointmentTypeMaterial/TreatmentPackageMaterial) stay owned by NoraMedi; they are only exported for documentation' + (opts.recipesAsKits ? ' and seeded as ConsumptionKit rows (--recipes-as-kits).' : '.'));

    let kits: ImportResult['kits'] = null;
    if (opts.recipesAsKits) {
      const itemIds = new Set<string>((await readAll(bundle, 'items')).map((i) => i.id as string));
      kits = await importKits(client, bundle, ctx, itemIds);
    }

    const everythingPresent = col.problemsTotal === 0 && Object.values(entities).every((e) => e.inserted === 0 && e.failed === 0 && e.conflicts === 0) && userStats.created === 0 && userStats.identitiesCreated === 0;
    if (everythingPresent) notes.push('NO-OP: every bundle row is already present and identical in the target (this bundle was already imported); nothing was written.');

    const inserted = Object.values(entities).reduce((n, s) => n + s.inserted, 0) + userStats.created + userStats.identitiesCreated + userStats.membershipsCreated;

    // Reconciliation inside the transaction: what would be committed is exactly what is verified.
    let reconcile: ReconcileReport | null = null;
    if (col.problemsTotal === 0) {
      reconcile = await runReconcile(client, bundle, { issuer: opts.issuer, mode: opts.postLive ? 'post-live' : 'pre-live', strict: opts.strict });
    }
    const clean = col.problemsTotal === 0 && reconcile !== null && reconcile.ok;

    if (opts.apply && clean) {
      if (inserted > 0) {
        await client.query(
          `INSERT INTO "AuditLog" (id, "organizationId", "actorType", "integrationId", action, "entityType", "entityId", metadata)
           VALUES ($1, $2, 'SYSTEM', $3, 'migration.noramedi.import', 'Organization', $2, $4::jsonb)`,
          [randomUUID(), target.organizationId, target.integrationId, JSON.stringify({
            manifestSha256: bundle.manifestSha256,
            exportedAt: bundle.manifest.exportedAt,
            clinics: bundle.manifest.clinicIds.length,
            inserted: Object.fromEntries(Object.entries(entities).map(([k, v]) => [k, v.inserted])),
            users: userStats,
          })],
        );
      }
      // Durable, machine-verifiable evidence (contract 1.4.0): written ONLY for a clean apply, in the same transaction as the data. A clean
      // NO-OP re-import records the run when it is still absent (already-migrated organizations obtain one by re-running --apply).
      const runId = await recordImportRun(client, bundle, target, reconcile!);
      if (runId) {
        await client.query(
          `INSERT INTO "AuditLog" (id, "organizationId", "actorType", "integrationId", action, "entityType", "entityId", metadata)
           VALUES ($1, $2, 'SYSTEM', $3, 'migration.noramedi.run_recorded', 'MigrationImportRun', $4, $5::jsonb)`,
          [randomUUID(), target.organizationId, target.integrationId, runId, JSON.stringify({ manifestSha256: bundle.manifestSha256, reconcileMode: reconcile!.mode, noop: everythingPresent })],
        );
        notes.push(`MigrationImportRun ${runId} recorded (attestation endpoint: GET /api/integration/v1/migrations/attestation).`);
      }
      await client.query('COMMIT');
      committed = true;
    } else {
      await client.query('ROLLBACK');
    }

    return {
      ok: clean,
      mode: opts.apply ? 'apply' : 'dry-run',
      committed,
      organizationId: target.organizationId,
      manifestSha256: bundle.manifestSha256,
      entities,
      users: userStats,
      kits,
      problems: col.problems,
      problemsTotal: col.problemsTotal,
      anomalies: col.anomalies,
      anomaliesTotal: col.anomaliesTotal,
      notes,
      reconcile,
    };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* connection may be gone */ }
    if (e instanceof TargetError) {
      return {
        ok: false, mode: opts.apply ? 'apply' : 'dry-run', committed: false, organizationId: bundle.manifest.organizationId, manifestSha256: bundle.manifestSha256,
        entities: {}, users: { bundle: 0, created: 0, adopted: 0, existing: 0, identitiesCreated: 0, membershipsCreated: 0 }, kits: null,
        problems: e.problems.map((m) => ({ entity: 'target', id: '-', kind: 'failed' as const, message: m })), problemsTotal: e.problems.length,
        anomalies: [], anomaliesTotal: 0, notes: [e.message], reconcile: null,
      };
    }
    throw e;
  } finally {
    await client.end();
  }
}

export function formatImportSummary(r: ImportResult): string {
  const lines: string[] = [];
  lines.push(`NoraMedi -> NoraStock import: ${r.mode.toUpperCase()}${r.mode === 'dry-run' ? ' (rolled back, nothing written)' : r.committed ? ' (COMMITTED)' : ' (NOT committed)'}`);
  lines.push(`organization ${r.organizationId}  manifest ${r.manifestSha256.slice(0, 16)}...`);
  lines.push(`users: bundle ${r.users.bundle}, created ${r.users.created}, adopted ${r.users.adopted}, existing ${r.users.existing}, identities ${r.users.identitiesCreated}, memberships(VIEWER) ${r.users.membershipsCreated}`);
  lines.push('entity                 bundle  inserted identical conflicts  failed');
  for (const [name, s] of Object.entries(r.entities)) {
    lines.push(`${name.padEnd(22)} ${String(s.bundle).padStart(6)} ${String(s.inserted).padStart(9)} ${String(s.identical).padStart(9)} ${String(s.conflicts).padStart(9)} ${String(s.failed).padStart(7)}`);
  }
  if (r.kits) lines.push(`kits: created ${r.kits.created}, skipped ${r.kits.skipped}`);
  if (r.problemsTotal) {
    lines.push(`PROBLEMS (${r.problemsTotal}${r.problemsTotal > r.problems.length ? `, first ${r.problems.length} shown` : ''}):`);
    for (const p of r.problems) lines.push(`  [${p.kind}] ${p.entity} ${p.id}: ${p.message}`);
  }
  if (r.anomaliesTotal) lines.push(`mapping anomalies: ${r.anomaliesTotal} (e.g. ${r.anomalies.slice(0, 3).map((a) => `${a.code}:${a.id}`).join(', ')})`);
  for (const n of r.notes) lines.push(`note: ${n}`);
  lines.push(r.ok ? 'RESULT: OK' : 'RESULT: FAILED');
  return lines.join('\n');
}
