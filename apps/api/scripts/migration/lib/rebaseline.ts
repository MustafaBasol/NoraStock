/**
 * Verified re-baseline of an organization whose NoraMedi data is already in NoraStock but has NO MigrationImportRun (SPEC-011-REBASELINE §2).
 *
 * The tool writes NOTHING to any business table. Its only writes are one MigrationRebaselineRun and one AuditLog row
 * (migration.noramedi.rebaseline_recorded), in a separate transaction under the importer's advisory lock, and only after the verification
 * (ONE `REPEATABLE READ, READ ONLY` transaction) passed and the state it verified is proven unchanged.
 *
 * Trust anchors: A1 = the AuditLog row of the ORIGINAL import (written by the importer inside the import transaction),
 *                A2 = NoraStock's own imported rows (createdAt <= original import time),
 *                A3 = the reconstructed HISTORICAL baseline bundle (manifest.baseline, produced from a backup/PITR restore),
 *                A4 = NoraMedi's frozen legacy rows (verified on the NoraMedi side at record time).
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { BundleError, loadBundle, readAll, readBatches, readEntity, readGapRows, type Bundle } from './bundle.js';
import { gapRowsCanonicalSha256, idsSha256 } from './digest.js';
import { computeClinicTables, PROBE_TABLE_ENTITIES } from './importRun.js';
import { ENTITY_DEFS, MappingError, diffFields, sameQty, type EntityDef, type TargetCtx } from './mapping.js';
import { newClient, type Queryable, type Rec } from './pgutil.js';
import { scanBundlePrivacy, type SensitiveValues } from './privacy.js';
import { Provenance, kindOf, type Audit } from './rebaselineProvenance.js';
import {
  AUDIT_ACTION_IMPORT, AUDIT_ACTION_REBASELINE, ENTITY_COLUMN_SPECS, EVIDENCE_CLASSES, GAP_ALLOWED_TABLES, GAP_LEDGER_IMMUTABILITY, GAP_MAX_INTERVAL_MS, GAP_MAX_ROWS_PER_ORG, NON_PROBE_ENTITIES, OPERATOR_REF_RE, REASONS_AFTER_REVOKED_RUN, REBASELINE_CODES,
  REBASELINE_REASONS, REBASELINE_VERIFIER_VERSION, VERIFICATION_FAILED_CODES, WRITE_PATHS, TERMINAL_CUSTODY_LOCATIONS, custodyEventEffects, signedDeltaOfPlainMovement, type EvidenceClass, type ImportedEntity, type RebaselineReason,
} from './rebaselineSpec.js';
import { lookupUserMap, resolveTarget, TargetError, type TargetInfo } from './target.js';

export interface RebaselineOptions {
  bundleDir: string;
  databaseUrl: string;
  issuer: string;
  reason: string;
  operatorRef: string;
  apply: boolean;
  /** Known sensitive values for the privacy scan (shape/structure detectors always run). */
  sensitiveValues?: SensitiveValues;
  expectManifestSha256?: string;
  /** TEST HOOK (never exposed by the CLI): runs after the verification transaction ended and before the apply transaction starts. */
  hooks?: { afterVerify?: () => Promise<void> };
}

export interface FindingDetail {
  entity?: string;
  id?: string;
  field?: string;
  path?: string;
  count?: number;
}

export interface RebaselineResult {
  ok: boolean;
  mode: 'dry-run' | 'apply';
  /** null when ok; otherwise one of REBASELINE_CODES (REBASELINE_UNAUDITED_WRITE_PATH is reported as `REBASELINE_UNAUDITED_WRITE_PATH:<path>`). */
  code: string | null;
  detail: FindingDetail | null;
  exitCode: 0 | 1 | 2;
  runId: string | null;
  /** apply only: false when the identical verified state already had its run (idempotent re-run). */
  recorded: boolean;
  organizationId: string | null;
  verifierVersion: string;
  fingerprintSha256: string | null;
  original: { manifestSha256: string; importedAt: string; importAuditIds: string[] } | null;
  baseline: { manifestSha256: string; asOf: string; sourceEvidenceSha256: string } | null;
  /** Evidence class of the baseline (kept distinct from ORIGINAL_IMPORT everywhere); null until the manifest was read. */
  evidenceClass: EvidenceClass | null;
  gap: { table: string; rows: number; rowIdsSha256: string; rowsCanonicalSha256: string; intervalStart: string; intervalEnd: string } | null;
  counters: { nativeRows: Record<string, number>; explainedChanges: Record<string, number>; baselineRows: Record<string, number> } | null;
}

class Refusal extends Error {
  constructor(public readonly code: string, public readonly detail: FindingDetail | null = null) {
    super(code);
  }
}

const money = (a: number, b: number): boolean => Math.abs(a - b) < 0.005;
const ts = (v: unknown): number => Date.parse(String(v));
const tableOf = (e: ImportedEntity): string => ENTITY_COLUMN_SPECS[e].table;
const defOf = (e: ImportedEntity): EntityDef => ENTITY_DEFS.find((d) => d.entity === e)!;
const ENTITIES = ENTITY_DEFS.map((d) => d.entity as ImportedEntity);
const PROBE_ORDER = PROBE_TABLE_ENTITIES.map(([, e]) => e as ImportedEntity);
const DIGEST_ORDER: ImportedEntity[] = [...PROBE_ORDER, ...NON_PROBE_ENTITIES];

export function exitCodeFor(code: string | null): 0 | 1 | 2 {
  if (code === null) return 0;
  const base = code.split(':')[0]!;
  return VERIFICATION_FAILED_CODES.has(base) ? 2 : 1;
}

function emptyResult(opts: RebaselineOptions): RebaselineResult {
  return { ok: false, mode: opts.apply ? 'apply' : 'dry-run', code: null, detail: null, exitCode: 1, runId: null, recorded: false, organizationId: null, verifierVersion: REBASELINE_VERIFIER_VERSION, fingerprintSha256: null, original: null, baseline: null, evidenceClass: null, gap: null, counters: null };
}

/** Argument validation shared by the CLI and the library (closed reason, operator token). */
export function validateRebaselineArgs(reason: string | undefined, operatorRef: string | undefined): void {
  if (!reason || !(REBASELINE_REASONS as readonly string[]).includes(reason)) throw new Refusal(REBASELINE_CODES.USAGE, { field: 'reason' });
  if (!operatorRef || !OPERATOR_REF_RE.test(operatorRef)) throw new Refusal(REBASELINE_CODES.USAGE, { field: 'operator' });
}

interface Verified {
  bundle: Bundle;
  target: TargetInfo;
  originalAudits: Audit[];
  original: { manifestSha256: string; exportedAt: string; importedAt: string };
  clinics: Awaited<ReturnType<typeof computeClinicTables>>;
  current: { fingerprintSha256: string; sites: Array<{ externalSiteId: string; siteId: string; rows: Record<string, number>; nativeRows: Record<string, number>; explainedChanges: number }>; explainedChangesByAction: Record<string, number>; explainedBreakdown: { audit: number; ledgerReplay: number; selfHeal: number } };
  nativeRows: Record<string, number>;
  baselineRows: Record<string, number>;
  watermark: Watermark;
  baseline: BaselineInfo;
}

interface Watermark {
  /** pg_current_snapshot() of the verification transaction (recorded as evidence, NOT compared: it differs by construction). */
  snapshot: string;
  auditCount: number;
  auditMaxCreatedAt: string | null;
  ledgerCounts: Record<string, number>;
}

export async function runRebaseline(opts: RebaselineOptions): Promise<RebaselineResult> {
  const res = emptyResult(opts);
  const fail = (e: Refusal): RebaselineResult => {
    const code = e.code === REBASELINE_CODES.UNAUDITED_WRITE_PATH && e.detail?.path ? `${e.code}:${e.detail.path}` : e.code;
    return { ...res, ok: false, code, detail: e.detail, exitCode: exitCodeFor(code) };
  };
  try {
    validateRebaselineArgs(opts.reason, opts.operatorRef);
    let bundle: Bundle;
    try {
      bundle = await loadBundle(opts.bundleDir, { expectManifestSha256: opts.expectManifestSha256 });
    } catch (e) {
      if (e instanceof BundleError) throw new Refusal(e.problems.some((x) => x.startsWith('BUNDLE_CHECKSUM_MISMATCH')) ? REBASELINE_CODES.BUNDLE_CHECKSUM_MISMATCH : REBASELINE_CODES.BUNDLE_INVALID, { count: e.problems.length });
      throw e;
    }
    const privacy = await scanBundlePrivacy(bundle.dir, opts.sensitiveValues ?? {}, {});
    if (!privacy.ok) throw new Refusal(REBASELINE_CODES.BUNDLE_INVALID, { field: 'privacy', count: privacy.findingsTotal });
    const baseline = baselineOf(bundle);
    res.baseline = { manifestSha256: bundle.manifestSha256, asOf: baseline.asOf, sourceEvidenceSha256: baseline.sourceEvidenceSha256 };
    res.evidenceClass = baseline.evidenceClass;
    res.gap = baseline.gap ? { table: baseline.gap.table, rows: baseline.gap.rows, rowIdsSha256: baseline.gap.rowIdsSha256, rowsCanonicalSha256: baseline.gap.rowsCanonicalSha256, intervalStart: baseline.gap.intervalStart, intervalEnd: baseline.gap.intervalEnd } : null;
    const gapRows = baseline.gap ? await readGapRows(bundle) : [];
    staticGapChecks(baseline, gapRows);

    const client = newClient(opts.databaseUrl, 'norastock-migration-rebaseline');
    await client.connect();
    let lockHeld: string | null = null;
    try {
      // ── verification: ONE REPEATABLE READ, READ ONLY transaction ─────────────────────────────────────────────
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query("SET LOCAL TIME ZONE 'UTC'");
      let v: Verified;
      try {
        v = await verify(client, bundle, baseline, gapRows, opts);
      } finally {
        await client.query('ROLLBACK'); // read only: nothing to commit
      }
      res.organizationId = v.target.organizationId;
      res.fingerprintSha256 = v.current.fingerprintSha256;
      res.original = { manifestSha256: v.original.manifestSha256, importedAt: v.original.importedAt, importAuditIds: v.originalAudits.map((a) => a.id) };
      res.counters = { nativeRows: v.nativeRows, explainedChanges: v.current.explainedChangesByAction, baselineRows: v.baselineRows };

      if (!opts.apply) return { ...res, ok: true, code: null, exitCode: 0 };

      if (opts.hooks?.afterVerify) await opts.hooks.afterVerify();

      // ── apply: separate transaction under the IMPORTER's per-organization lock ───────────────────────────────
      // A SESSION advisory lock on the same key space as the importer's pg_advisory_xact_lock(hashtext('norastock-import:<org>')) is taken
      // BEFORE the REPEATABLE READ snapshot, so the re-read sees everything a concurrent importer committed (an xact lock taken as the
      // first statement of a REPEATABLE READ transaction would be acquired against an already fixed snapshot).
      lockHeld = `norastock-import:${bundle.manifest.organizationId}`;
      await client.query('SELECT pg_advisory_lock(hashtext($1))', [lockHeld]);
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      try {
        await client.query("SET LOCAL TIME ZONE 'UTC'");
        // the bundle files must still be the ones that were verified
        const manifestNow = createHash('sha256').update(readFileSync(path.join(bundle.dir, 'manifest.json'), 'utf8')).digest('hex');
        if (manifestNow !== bundle.manifestSha256) throw new Refusal(REBASELINE_CODES.BUNDLE_INVALID, { field: 'manifest' });
        const fingerprintNow = await computeFingerprint(client, v.target.siteIds);
        const watermarkNow = await readWatermark(client, v.target);
        if (fingerprintNow !== v.current.fingerprintSha256 || !sameWatermark(watermarkNow, v.watermark)) throw new Refusal(REBASELINE_CODES.CONCURRENT_MUTATION);
        const out = await recordRun(client, opts, v);
        await client.query('COMMIT');
        return { ...res, ok: true, code: null, exitCode: 0, runId: out.runId, recorded: out.recorded };
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch { /* connection may be gone */ }
        throw e;
      }
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch { /* no open transaction */ }
      throw e;
    } finally {
      if (lockHeld) { try { await client.query('SELECT pg_advisory_unlock(hashtext($1))', [lockHeld]); } catch { /* session ends anyway */ } }
      await client.end();
    }
  } catch (e) {
    if (e instanceof Refusal) return fail(e);
    throw e;
  }
}

interface BaselineInfo {
  asOf: string;
  sourceKind: string;
  sourceEvidenceSha256: string;
  evidenceClass: EvidenceClass;
  gap: { table: string; rows: number; rowIds: string[]; rowIdsSha256: string; rowsCanonicalSha256: string; intervalStart: string; intervalEnd: string } | null;
}

const isoOk = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(Date.parse(v)).toISOString() === v;
const hex64 = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);

/** manifest.baseline: sourceKind HISTORICAL_BACKUP, a closed evidenceClass, and a gap that is null for HISTORICAL_BACKUP and present for the corroborated-gap class (anything else: BUNDLE_NOT_BASELINE). */
function baselineOf(bundle: Bundle): BaselineInfo {
  const b = (bundle.manifest as unknown as { baseline?: Record<string, unknown> }).baseline;
  const bad = (): never => { throw new Refusal(REBASELINE_CODES.BUNDLE_NOT_BASELINE); };
  if (!b || b.sourceKind !== 'HISTORICAL_BACKUP' || !hex64(b.sourceEvidenceSha256) || !isoOk(b.asOf)) return bad();
  if (typeof b.evidenceClass !== 'string' || !(EVIDENCE_CLASSES as readonly string[]).includes(b.evidenceClass)) return bad();
  const evidenceClass = b.evidenceClass as EvidenceClass;
  const base = { asOf: b.asOf, sourceKind: 'HISTORICAL_BACKUP', sourceEvidenceSha256: b.sourceEvidenceSha256, evidenceClass };
  if (evidenceClass === 'HISTORICAL_BACKUP') {
    if (b.gap !== null && b.gap !== undefined) return bad();
    return { ...base, gap: null };
  }
  const g = b.gap as Record<string, unknown> | null | undefined;
  if (!g || typeof g !== 'object' || typeof g.table !== 'string' || !Number.isInteger(g.rows) || (g.rows as number) < 1 || !Array.isArray(g.rowIds) || !(g.rowIds as unknown[]).every((x) => typeof x === 'string')
    || !hex64(g.rowIdsSha256) || !hex64(g.rowsCanonicalSha256) || !isoOk(g.intervalStart) || !isoOk(g.intervalEnd)) return bad();
  return { ...base, gap: { table: g.table, rows: g.rows as number, rowIds: [...(g.rowIds as string[])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), rowIdsSha256: g.rowIdsSha256, rowsCanonicalSha256: g.rowsCanonicalSha256, intervalStart: g.intervalStart, intervalEnd: g.intervalEnd } };
}

/** Gap bounds that need no database (hard constants, never configurable): table, size, interval length. */
function staticGapChecks(b: BaselineInfo, rows: Rec[]): void {
  const g = b.gap;
  if (!g) return;
  if (!GAP_ALLOWED_TABLES.includes(g.table)) throw new Refusal(REBASELINE_CODES.GAP_TABLE_NOT_ALLOWED, { entity: g.table });
  if (g.rows > GAP_MAX_ROWS_PER_ORG || rows.length > GAP_MAX_ROWS_PER_ORG || g.rowIds.length > GAP_MAX_ROWS_PER_ORG) throw new Refusal(REBASELINE_CODES.GAP_TOO_LARGE, { count: Math.max(g.rows, rows.length, g.rowIds.length) });
  const span = Date.parse(g.intervalEnd) - Date.parse(g.intervalStart);
  if (span > GAP_MAX_INTERVAL_MS) throw new Refusal(REBASELINE_CODES.GAP_INTERVAL_TOO_LONG);
  if (span <= 0 || g.intervalStart !== b.asOf) throw new Refusal(REBASELINE_CODES.GAP_INTERVAL_END_MISMATCH);
}

// ───────────────────────────── verification (steps 1-9) ─────────────────────────────

async function verify(db: Queryable, bundle: Bundle, baseline: BaselineInfo, gapSource: Rec[], opts: RebaselineOptions): Promise<Verified> {
  const m = bundle.manifest;
  // 1. target
  let target: TargetInfo;
  try {
    target = await resolveTarget(db, bundle, opts.issuer);
  } catch (e) {
    if (e instanceof TargetError) throw new Refusal(REBASELINE_CODES.TARGET_NOT_READY, { count: e.problems.length });
    throw e;
  }

  // 2. A1 anchor
  const a1 = (await db.query(
    `SELECT id, "createdAt", metadata FROM "AuditLog" WHERE action = $1 AND "organizationId" = $2 AND "integrationId" = $3 ORDER BY "createdAt", id`,
    [AUDIT_ACTION_IMPORT, target.organizationId, target.integrationId],
  )).rows as Rec[];
  const originalRow = a1.find((r) => Number(r.metadata?.clinics) >= m.clinicIds.length && /^[0-9a-f]{64}$/.test(String(r.metadata?.manifestSha256)) && Number.isFinite(Date.parse(String(r.metadata?.exportedAt))));
  if (!originalRow) throw new Refusal(REBASELINE_CODES.NO_ORIGINAL_IMPORT);
  const importedAt = String(originalRow.createdAt);
  if (Date.parse(baseline.asOf) > Date.parse(importedAt)) throw new Refusal(REBASELINE_CODES.BASELINE_AFTER_IMPORT);
  const originalAudits: Audit[] = a1.map((r) => ({ id: String(r.id), action: AUDIT_ACTION_IMPORT, entityType: null, entityId: null, siteId: null, createdAt: String(r.createdAt), metadata: r.metadata ?? {} }));
  const original = { manifestSha256: String(originalRow.metadata.manifestSha256), exportedAt: new Date(String(originalRow.metadata.exportedAt)).toISOString(), importedAt };

  // 3. run status
  const runs = (await db.query(
    `SELECT id, status, "importedAt", clinics FROM "MigrationImportRun" WHERE "integrationId" = $1 AND "externalOrganizationId" = $2 ORDER BY "importedAt", id`,
    [target.integrationId, m.organizationId],
  )).rows as Rec[];
  const covers = (r: Rec): boolean => (Array.isArray(r.clinics) ? (r.clinics as Rec[]) : []).some((c) => m.clinicIds.includes(String(c.externalSiteId)));
  const coveringRuns = runs.filter(covers);
  const completedLive = coveringRuns.filter((r) => r.status === 'COMPLETED' && !coveringRuns.some((o) => o.status === 'COMPLETED' && Date.parse(String(o.importedAt)) > Date.parse(String(r.importedAt))));
  if (completedLive.length > 0) throw new Refusal(REBASELINE_CODES.NOT_NEEDED);
  if (coveringRuns.some((r) => r.status === 'REVOKED') && !(REASONS_AFTER_REVOKED_RUN as readonly string[]).includes(opts.reason)) throw new Refusal(REBASELINE_CODES.REASON_NOT_ALLOWED, { field: 'reason' });

  const userRows = await readAll(bundle, 'users');
  const known = await lookupUserMap(db, target, userRows.map((u: Rec) => String(u.id)));
  const userIdBySource = new Map<string, string>();
  for (const [src, k] of known) if (k.organizationId === target.organizationId) userIdBySource.set(src, k.userId);
  const ctx: TargetCtx = { organizationId: target.organizationId, siteIdByClinic: target.siteIdByClinic, userIdBySource };

  // 3b. corroborated gap (evidence class HISTORICAL_BACKUP_CORROBORATED_GAP): every supplemental row is cross-checked against NoraStock's own copy of the original import
  const gapRows = baseline.gap ? await verifyGap(db, bundle, baseline, gapSource, target, original, ctx) : [];

  // 4. baseline vs A1 (counts)
  const inserted = new Map<string, number>();
  for (const r of a1) for (const [k, n] of Object.entries((r.metadata?.inserted ?? {}) as Record<string, unknown>)) inserted.set(k, (inserted.get(k) ?? 0) + (Number(n) || 0));
  for (const def of ENTITY_DEFS) {
    if ((m.rowCounts[def.entity] ?? 0) + (def.entity === 'transactions' ? gapRows.length : 0) !== (inserted.get(def.entity) ?? 0)) throw new Refusal(REBASELINE_CODES.BASELINE_COUNT_MISMATCH, { entity: def.table });
  }

  // baseline rows, mapped to NoraStock shape (the importer's own mapping); gap rows join the historical transactions (union)
  const baselineRows = {} as Record<ImportedEntity, Rec[]>;
  const baselineIds = {} as Record<ImportedEntity, Set<string>>;
  for (const def of ENTITY_DEFS) {
    const rows: Rec[] = [];
    for await (const batch of readBatches(bundle, def.entity, 1000)) {
      for (const src of batch) {
        try {
          rows.push(def.map(src, ctx, []));
        } catch (e) {
          if (!(e instanceof MappingError)) throw e;
          throw new Refusal(REBASELINE_CODES.BUNDLE_UNMAPPABLE, { entity: def.table, id: String(src.id) });
        }
      }
    }
    if (def.entity === 'transactions') rows.push(...gapRows);
    baselineRows[def.entity as ImportedEntity] = rows;
    baselineIds[def.entity as ImportedEntity] = new Set(rows.map((r) => String(r.id)));
  }

  // current state of the organization's sites
  const db_ = {} as Record<ImportedEntity, Map<string, Rec>>;
  for (const def of ENTITY_DEFS) {
    const rows = (await db.query(`SELECT ${def.columns.map((c) => `"${c}"`).join(', ')} FROM "${def.table}" WHERE "siteId" = ANY($1)`, [target.siteIds])).rows;
    db_[def.entity as ImportedEntity] = new Map(rows.map((r) => [String(r.id), r]));
  }

  // 5. baseline vs A2 (digests), diagnosed: missing / extra / both
  for (const entity of DIGEST_ORDER) {
    for (const [clinic, siteId] of target.siteIdByClinic) {
      const bundleSet = new Set(baselineRows[entity].filter((r) => r.siteId === siteId).map((r) => String(r.id)));
      const a2 = new Set([...db_[entity].values()].filter((r) => r.siteId === siteId && Date.parse(String(r.createdAt)) <= Date.parse(importedAt)).map((r) => String(r.id)));
      if (idsSha256(bundleSet) === idsSha256(a2) && bundleSet.size === a2.size) continue;
      const missing = [...bundleSet].filter((id) => !a2.has(id)).sort();
      const extra = [...a2].filter((id) => !bundleSet.has(id)).sort();
      const d = (id?: string): FindingDetail => ({ entity: tableOf(entity), ...(id ? { id } : {}), field: clinic });
      if (missing.length > 0 && extra.length > 0) throw new Refusal(REBASELINE_CODES.BASELINE_DIGEST_MISMATCH, d());
      if (missing.length > 0) throw new Refusal(REBASELINE_CODES.MISSING_LEGACY_ROW, d(missing[0]));
      throw new Refusal(REBASELINE_CODES.UNAUTHORIZED_ROW, d(extra[0]));
    }
  }

  // audit evidence (same organization, after the original import) + provenance
  const actions = [...new Set([...WRITE_PATHS.flatMap((p) => p.auditActions), 'inventory_import'])];
  const orgUserIds = new Set((await db.query('SELECT "userId" FROM "Membership" WHERE "organizationId" = $1', [target.organizationId])).rows.map((r) => String(r.userId)));
  const audits: Audit[] = (await db.query(
    `SELECT id, action, "entityType", "entityId", "siteId", "createdAt", metadata FROM "AuditLog"
      WHERE "organizationId" = $1 AND "createdAt" > $2::timestamp AND action = ANY($3) ORDER BY "createdAt", id`,
    [target.organizationId, importedAt, actions],
  )).rows.map((r) => ({ id: String(r.id), action: String(r.action), entityType: r.entityType ?? null, entityId: r.entityId ?? null, siteId: r.siteId ?? null, createdAt: String(r.createdAt), metadata: r.metadata ?? {} }));
  const prov = new Provenance({ audits, db: db_, baselineIds, orgUserIds, integrationId: target.integrationId, importedAt });

  // 6. imported-row integrity
  const gapItems = new Set(gapRows.map((t) => String(t.itemId)));
  const gapBatches = new Set(gapRows.filter((t) => t.batchId).map((t) => String(t.batchId)));
  const explainedByAction = new Map<string, number>();
  const explainedBySite = new Map<string, number>();
  const breakdown = { audit: 0, ledgerReplay: 0, selfHeal: 0 };
  const hasLedgerTx = (itemId: string): boolean => prov.nativeTransactionsOfItem(itemId).some((t) => { const x = prov.explanationOf('transactions', String(t.id)); return x !== null && kindOf(x) === 'ledgerReplay'; });
  const countExplained = (path: string, siteId: string, itemId?: string): void => {
    if (path === 'custody_events' || path === 'gap_replay' || (path === 'stock_movement' && itemId && hasLedgerTx(itemId))) breakdown.ledgerReplay++; else breakdown.audit++;
    explainedByAction.set(path, (explainedByAction.get(path) ?? 0) + 1);
    explainedBySite.set(siteId, (explainedBySite.get(siteId) ?? 0) + 1);
  };
  for (const def of ENTITY_DEFS) {
    const entity = def.entity as ImportedEntity;
    const spec = ENTITY_COLUMN_SPECS[entity];
    for (const mapped of baselineRows[entity]) {
      const cur = db_[entity].get(String(mapped.id));
      if (!cur) throw new Refusal(REBASELINE_CODES.MISSING_LEGACY_ROW, { entity: spec.table, id: String(mapped.id) });
      const immutableDiff = diffFields(mapped, cur, [...spec.immutable]);
      if (immutableDiff.length > 0) throw new Refusal(REBASELINE_CODES.IMMUTABLE_CHANGED, { entity: spec.table, id: String(mapped.id), field: immutableDiff[0]! });
      const mutableDiff = diffFields(mapped, cur, [...spec.mutable]);
      const nonUpdatedAt = mutableDiff.filter((f) => f !== 'updatedAt');
      for (const field of nonUpdatedAt) {
        // a stock / batch quantity that moved because of a corroborated gap row is explained by the gap replay (the ledger closure then checks it EXACTLY)
        const gapMoved = (entity === 'items' && field === 'currentStock' && gapItems.has(String(cur.id))) || (entity === 'batches' && field === 'quantity' && gapBatches.has(String(cur.id)));
        const path = gapMoved ? 'gap_replay' : prov.changeExplanation(entity, cur, field);
        if (!path) throw new Refusal(REBASELINE_CODES.UNEXPLAINED_CHANGE, { entity: spec.table, id: String(mapped.id), field });
        countExplained(path, String(cur.siteId), entity === 'items' ? String(cur.id) : undefined);
      }
      if (mutableDiff.includes('updatedAt')) {
        if (nonUpdatedAt.length === 0 && !prov.updatedAtExplained(entity, cur)) throw new Refusal(REBASELINE_CODES.UNEXPLAINED_CHANGE, { entity: spec.table, id: String(mapped.id), field: 'updatedAt' });
        if (nonUpdatedAt.length === 0) countExplained('audited_touch', String(cur.siteId));
      }
    }
  }

  // 7. native extras
  const nativeBySite = new Map<string, Record<string, number>>();
  for (const def of ENTITY_DEFS) {
    const entity = def.entity as ImportedEntity;
    for (const id of prov.nativeIds[entity]) {
      const row = db_[entity].get(id)!;
      if (Date.parse(String(row.createdAt)) <= Date.parse(importedAt)) throw new Refusal(REBASELINE_CODES.UNAUTHORIZED_ROW, { entity: tableOf(entity), id });
      if (!prov.explanationOf(entity, id)) {
        const p = prov.unauditedPathOf(entity, row);
        if (p) throw new Refusal(REBASELINE_CODES.UNAUDITED_WRITE_PATH, { entity: tableOf(entity), id, path: p });
        throw new Refusal(REBASELINE_CODES.UNEXPLAINED_EXTRA, { entity: tableOf(entity), id });
      }
      const kind = kindOf(prov.explanationOf(entity, id)!);
      breakdown[kind]++;
      const s = nativeBySite.get(String(row.siteId)) ?? {};
      s[tableOf(entity)] = (s[tableOf(entity)] ?? 0) + 1;
      nativeBySite.set(String(row.siteId), s);
    }
  }

  // 8. ledger closure
  ledgerClosure(prov, db_, baselineRows, audits, gapRows);
  custodyRecordReplay(prov, db_, baselineRows);

  // 9. fingerprint + watermark
  const fingerprintSha256 = await computeFingerprint(db, target.siteIds);
  const watermark = await readWatermark(db, target);

  const clinics = await computeClinicTables(bundle, target.siteIdByClinic, { transactions: gapSource });
  const nativeRows: Record<string, number> = {};
  for (const e of ENTITIES) nativeRows[tableOf(e)] = prov.nativeIds[e].length;
  const baselineCount: Record<string, number> = {};
  for (const e of ENTITIES) baselineCount[tableOf(e)] = baselineRows[e].length;
  const sites = [...target.siteIdByClinic].map(([externalSiteId, siteId]) => {
    const rows: Record<string, number> = {};
    for (const [table, entity] of PROBE_TABLE_ENTITIES) rows[table] = [...db_[entity as ImportedEntity].values()].filter((r) => r.siteId === siteId).length;
    const native: Record<string, number> = {};
    for (const e of ENTITIES) native[tableOf(e)] = nativeBySite.get(siteId)?.[tableOf(e)] ?? 0;
    return { externalSiteId, siteId, rows, nativeRows: native, explainedChanges: explainedBySite.get(siteId) ?? 0 };
  });
  return {
    bundle, target, originalAudits, original, clinics, nativeRows, baselineRows: baselineCount, watermark, baseline,
    current: { fingerprintSha256, sites, explainedChangesByAction: Object.fromEntries([...explainedByAction].sort(([a], [b]) => (a < b ? -1 : 1))), explainedBreakdown: breakdown },
  };
}

/**
 * Corroborated-gap checks (SPEC-011-CORROBORATED-GAP 4.2); the first failing check aborts. Returns the gap rows mapped to NoraStock shape.
 * The digest alone is NOT accepted as integrity proof: every immutable field of every gap row is compared with NoraStock's own copy of the
 * original import (a row of this organization's mapped sites with createdAt <= originalImportedAt).
 */
async function verifyGap(db: Queryable, bundle: Bundle, baseline: BaselineInfo, src: Rec[], target: TargetInfo, original: { exportedAt: string; importedAt: string }, ctx: TargetCtx): Promise<Rec[]> {
  const g = baseline.gap!;
  const imm = (await db.query(
    `SELECT (SELECT t.tgenabled::text FROM pg_trigger t WHERE t.tgname = $1 AND t.tgrelid = to_regclass(format('%I', $2::text)) AND NOT t.tgisinternal) AS enabled,
            (SELECT m.finished_at FROM "_prisma_migrations" m WHERE m.migration_name = $3 AND m.finished_at IS NOT NULL AND m.rolled_back_at IS NULL ORDER BY m.finished_at LIMIT 1) AS applied_at`,
    [GAP_LEDGER_IMMUTABILITY.trigger, GAP_LEDGER_IMMUTABILITY.table, GAP_LEDGER_IMMUTABILITY.migration],
  )).rows[0] as { enabled: string | null; applied_at: Date | null } | undefined;
  // 'O' (origin) / 'A' (always) = enabled; 'D' disabled, 'R' replica-only, null = missing. Applied after the original import = no guarantee for the imported copy.
  if (!imm || (imm.enabled !== 'O' && imm.enabled !== 'A') || !imm.applied_at || new Date(imm.applied_at).getTime() >= Date.parse(original.importedAt)) {
    throw new Refusal(REBASELINE_CODES.GAP_LEDGER_NOT_IMMUTABLE, { entity: GAP_LEDGER_IMMUTABILITY.table });
  }
  if (g.intervalEnd !== original.exportedAt || g.intervalStart !== baseline.asOf) throw new Refusal(REBASELINE_CODES.GAP_INTERVAL_END_MISMATCH);
  const start = Date.parse(g.intervalStart);
  const end = Date.parse(g.intervalEnd);
  for (const r of src) {
    const at = Date.parse(String(r.createdAt));
    if (!Number.isFinite(at) || at <= start || at > end) throw new Refusal(REBASELINE_CODES.GAP_ROW_OUT_OF_INTERVAL, { entity: 'InventoryTransaction', id: String(r.id) });
  }
  const seen = new Set<string>();
  for (const r of src) {
    if (seen.has(String(r.id))) throw new Refusal(REBASELINE_CODES.GAP_DUPLICATE, { entity: 'InventoryTransaction', id: String(r.id) });
    seen.add(String(r.id));
  }
  for await (const h of readEntity(bundle, 'transactions')) if (seen.has(String(h.id))) throw new Refusal(REBASELINE_CODES.GAP_DUPLICATE, { entity: 'InventoryTransaction', id: String(h.id) });
  const ids = src.map((r) => String(r.id));
  if (src.length !== g.rows || ids.length !== g.rowIds.length || idsSha256(ids) !== g.rowIdsSha256 || idsSha256(g.rowIds) !== g.rowIdsSha256 || gapRowsCanonicalSha256(src) !== g.rowsCanonicalSha256) throw new Refusal(REBASELINE_CODES.GAP_DIGEST_MISMATCH);
  const def = defOf('transactions');
  const mapped: Rec[] = [];
  for (const r of src) {
    try { mapped.push(def.map(r, ctx, [])); } catch (e) {
      if (!(e instanceof MappingError)) throw e;
      throw new Refusal(REBASELINE_CODES.BUNDLE_UNMAPPABLE, { entity: 'InventoryTransaction', id: String(r.id) });
    }
  }
  const cols = def.columns.map((c) => `"${c}"`).join(', ');
  const ns = new Map((await db.query(
    `SELECT ${cols} FROM "InventoryTransaction" WHERE id = ANY($1) AND "siteId" = ANY($2) AND "createdAt" <= $3::timestamp`,
    [ids, target.siteIds, original.importedAt],
  )).rows.map((r: Rec) => [String(r.id), r]));
  const immutable = [...ENTITY_COLUMN_SPECS.transactions.immutable];
  for (const m of [...mapped].sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1))) {
    const cur = ns.get(String(m.id));
    if (!cur) throw new Refusal(REBASELINE_CODES.GAP_NOT_IMPORTED, { entity: 'InventoryTransaction', id: String(m.id) });
    const diff = diffFields(m, cur, immutable);
    if (diff.length > 0) throw new Refusal(REBASELINE_CODES.GAP_ROW_MISMATCH, { entity: 'InventoryTransaction', id: String(m.id), field: diff[0]! });
  }
  return mapped;
}

/** Step 8: stock (per item / per batch), custody (per item, batch, location label) and financial (invoice totals, supplier ledger) closure. */
function ledgerClosure(prov: Provenance, db: Record<ImportedEntity, Map<string, Rec>>, baseline: Record<ImportedEntity, Rec[]>, audits: Audit[], gapRows: Rec[]): void {
  const mismatch = (entity: ImportedEntity, id: string, field: string): never => { throw new Refusal(REBASELINE_CODES.LEDGER_MISMATCH, { entity: tableOf(entity), id, field }); };
  // stock
  const itemDelta = new Map<string, number>();
  const batchDelta = new Map<string, number>();
  for (const id of prov.nativeIds.transactions) {
    const t = db.transactions.get(id)!;
    const d = prov.txDelta(t);
    if (!d) throw new Refusal(REBASELINE_CODES.UNEXPLAINED_EXTRA, { entity: 'InventoryTransaction', id });
    itemDelta.set(String(t.itemId), (itemDelta.get(String(t.itemId)) ?? 0) + d.item);
    if (t.batchId && d.batch !== null) batchDelta.set(String(t.batchId), (batchDelta.get(String(t.batchId)) ?? 0) + d.batch);
    const ex = prov.explanationOf('transactions', id);
    if (!t.batchId && ex?.path === 'manual_stock_movement') {
      // a SERIALIZED manual stock-out retires N serial batches through ONE ledger row without a batch
      for (const eid of (Array.isArray(ex.audit?.metadata?.custodyEventIds) ? ex.audit!.metadata.custodyEventIds : []) as string[]) {
        const ev = db.custodyEvents.get(String(eid));
        if (ev?.batchId) batchDelta.set(String(ev.batchId), (batchDelta.get(String(ev.batchId)) ?? 0) - Number(ev.quantity));
      }
    }
  }
  const baseItem = new Map(baseline.items.map((r) => [String(r.id), Number(r.currentStock)]));
  const baseBatch = new Map(baseline.batches.map((r) => [String(r.id), Number(r.quantity)]));
  // corroborated gap: the baseline mutable state is the historical snapshot PLUS the replayed deltas of the gap rows ((createdAt, id) order, same delta function as native ledger rows)
  for (const t of [...gapRows].sort((a, b) => (Date.parse(String(a.createdAt)) - Date.parse(String(b.createdAt))) || (String(a.id) < String(b.id) ? -1 : 1))) {
    const d = signedDeltaOfPlainMovement(String(t.type), Number(t.quantity), t.quantityInBaseUnit == null ? null : Number(t.quantityInBaseUnit));
    if (d === null) mismatch('transactions', String(t.id), 'type'); // an adjustment carries no signed delta and has no audit row in the gap
    if (!baseItem.has(String(t.itemId)) || (t.batchId && !baseBatch.has(String(t.batchId)))) throw new Refusal(REBASELINE_CODES.GAP_ROW_MISMATCH, { entity: 'InventoryTransaction', id: String(t.id), field: t.batchId && baseItem.has(String(t.itemId)) ? 'batchId' : 'itemId' });
    baseItem.set(String(t.itemId), baseItem.get(String(t.itemId))! + d!);
    if (t.batchId) baseBatch.set(String(t.batchId), baseBatch.get(String(t.batchId))! + d!);
  }
  for (const [id, row] of db.items) {
    const expected = (baseItem.get(id) ?? 0) + (itemDelta.get(id) ?? 0);
    if (!sameQty(expected, Number(row.currentStock))) mismatch('items', id, 'currentStock');
  }
  for (const [id, row] of db.batches) {
    const expected = (baseBatch.get(id) ?? 0) + (batchDelta.get(id) ?? 0);
    if (!sameQty(expected, Number(row.quantity))) mismatch('batches', id, 'quantity');
  }
  // custody
  const key = (r: Rec, loc: string): string => `${r.itemId}\u0000${r.batchId ?? ''}\u0000${loc}`;
  const expectedCustody = new Map<string, number>();
  for (const r of baseline.custodyRecords) expectedCustody.set(key(r, String(r.location)), (expectedCustody.get(key(r, String(r.location))) ?? 0) + Number(r.quantity));
  for (const id of prov.nativeIds.custodyEvents) {
    const e = db.custodyEvents.get(id)!;
    const fx = custodyEventEffects({ type: String(e.type), fromLocation: e.fromLocation ?? null, toLocation: e.toLocation ?? null, quantity: Number(e.quantity), reason: e.reason ?? null });
    if (!fx) throw new Refusal(REBASELINE_CODES.UNEXPLAINED_EXTRA, { entity: 'InventoryCustodyEvent', id });
    for (const f of fx) expectedCustody.set(key(e, f.location), (expectedCustody.get(key(e, f.location)) ?? 0) + f.qty);
  }
  const currentCustody = new Map<string, number>();
  for (const r of db.custodyRecords.values()) currentCustody.set(key(r, String(r.location)), (currentCustody.get(key(r, String(r.location))) ?? 0) + Number(r.quantity));
  for (const k of new Set([...expectedCustody.keys(), ...currentCustody.keys()])) {
    if (!sameQty(expectedCustody.get(k) ?? 0, currentCustody.get(k) ?? 0)) mismatch('custodyRecords', k.split('\u0000')[0]!, 'quantity');
  }
  // financial: invoice totals (baseline total unless an audited create/update says otherwise)
  const lastTotal = new Map<string, number>();
  for (const a of audits) {
    if ((a.action === 'purchase_invoice.create' || a.action === 'purchase_invoice.update') && a.entityId) {
      const n = Number(a.metadata?.total);
      if (Number.isFinite(n)) lastTotal.set(a.entityId, n);
    }
  }
  const baseTotal = new Map(baseline.purchaseInvoices.map((r) => [String(r.id), Number(r.total)]));
  for (const [id, row] of db.purchaseInvoices) {
    const expected = lastTotal.get(id) ?? baseTotal.get(id);
    if (expected === undefined || !money(expected, Number(row.total))) mismatch('purchaseInvoices', id, 'total');
  }
  // supplier ledger: native postings tie to the audited invoice total; per-supplier balance = baseline + native = current
  for (const id of prov.nativeIds.supplierTransactions) {
    const r = db.supplierTransactions.get(id)!;
    const ex = prov.explanationOf('supplierTransactions', id);
    const total = Number(ex?.audit?.metadata?.total);
    if (!Number.isFinite(total) || !money(total, Number(r.amount))) mismatch('supplierTransactions', id, 'amount');
  }
  const signed = (r: Rec): number => (r.type === 'debit' ? Number(r.amount) : r.type === 'credit' ? -Number(r.amount) : 0);
  const expectedBal = new Map<string, number>();
  for (const r of baseline.supplierTransactions) expectedBal.set(String(r.supplierId), (expectedBal.get(String(r.supplierId)) ?? 0) + signed(r));
  for (const id of prov.nativeIds.supplierTransactions) { const r = db.supplierTransactions.get(id)!; expectedBal.set(String(r.supplierId), (expectedBal.get(String(r.supplierId)) ?? 0) + signed(r)); }
  const currentBal = new Map<string, number>();
  for (const r of db.supplierTransactions.values()) currentBal.set(String(r.supplierId), (currentBal.get(String(r.supplierId)) ?? 0) + signed(r));
  for (const sid of new Set([...expectedBal.keys(), ...currentBal.keys()])) {
    if (!money(expectedBal.get(sid) ?? 0, currentBal.get(sid) ?? 0)) mismatch('suppliers', sid, 'balance');
  }
}

// ───────────────────────────── fingerprint, watermark, record ─────────────────────────────

/** sha256 over every row of the organization's sites in the 13 imported tables (full row as jsonb text), ORDER BY id. Deterministic; reads only. */
export async function computeFingerprint(db: Queryable, siteIds: readonly string[]): Promise<string> {
  const h = createHash('sha256');
  h.update(`sites\n${[...siteIds].sort().join(',')}\n`);
  for (const def of ENTITY_DEFS) {
    h.update(`table ${def.table}\n`);
    const rows = (await db.query(`SELECT id, to_jsonb(t)::text AS j FROM "${def.table}" t WHERE "siteId" = ANY($1) ORDER BY id COLLATE "C"`, [siteIds])).rows;
    for (const r of rows) h.update(`${r.id}\t${r.j}\n`);
    h.update(`rows ${rows.length}\n`);
  }
  return h.digest('hex');
}

const LEDGER_TABLES = ['InventoryTransaction', 'InventoryCustodyEvent', 'SupplierTransaction', 'InventoryCountLine', 'PurchaseInvoiceItem'] as const;

async function readWatermark(db: Queryable, target: TargetInfo): Promise<Watermark> {
  const a = (await db.query(`SELECT pg_current_snapshot()::text AS snap, (SELECT count(*)::int FROM "AuditLog" WHERE "organizationId" = $1) AS n, (SELECT max("createdAt") FROM "AuditLog" WHERE "organizationId" = $1) AS m`, [target.organizationId])).rows[0]!;
  const ledgerCounts: Record<string, number> = {};
  for (const t of LEDGER_TABLES) ledgerCounts[t] = (await db.query(`SELECT count(*)::int AS n FROM "${t}" WHERE "siteId" = ANY($1)`, [target.siteIds])).rows[0]!.n as number;
  return { snapshot: String(a.snap), auditCount: Number(a.n), auditMaxCreatedAt: a.m ? String(a.m) : null, ledgerCounts };
}

function sameWatermark(a: Watermark, b: Watermark): boolean {
  return a.auditCount === b.auditCount && a.auditMaxCreatedAt === b.auditMaxCreatedAt && JSON.stringify(a.ledgerCounts) === JSON.stringify(b.ledgerCounts);
}

async function recordRun(db: Queryable, opts: RebaselineOptions, v: Verified): Promise<{ runId: string; recorded: boolean }> {
  const m = v.bundle.manifest;
  const b = baselineOf(v.bundle);
  const runId = randomUUID();
  const current = { fingerprintSha256: v.current.fingerprintSha256, sites: v.current.sites, explainedChangesByAction: v.current.explainedChangesByAction, explainedBreakdown: v.current.explainedBreakdown, watermark: { auditCount: v.watermark.auditCount, auditMaxCreatedAt: v.watermark.auditMaxCreatedAt, ledgerCounts: v.watermark.ledgerCounts, snapshot: v.watermark.snapshot } };
  const ins = await db.query(
    `INSERT INTO "MigrationRebaselineRun"
       ("id", "integrationId", "tenantLinkId", "organizationId", "externalOrganizationId", "reason", "operatorRef", "verifierVersion",
        "originalManifestSha256", "originalExportedAt", "originalImportedAt", "originalImportAuditIds",
        "baselineManifestSha256", "baselineExporterVersion", "baselineSourceKind", "baselineSourceEvidenceSha256", "baselineAsOf",
        "clinics", "current", "currentFingerprintSha256", "evidenceClass", "gap", "status")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamp,$11::timestamp,$12::jsonb,$13,$14,$15,$16,$17::timestamp,$18::jsonb,$19::jsonb,$20,$21,$22::jsonb,'COMPLETED')
     ON CONFLICT ("integrationId", "organizationId", "baselineManifestSha256", "currentFingerprintSha256") DO NOTHING
     RETURNING "id"`,
    [
      runId, v.target.integrationId, v.target.tenantLinkId, v.target.organizationId, m.organizationId, opts.reason as RebaselineReason, opts.operatorRef, REBASELINE_VERIFIER_VERSION,
      v.original.manifestSha256, v.original.exportedAt, v.original.importedAt, JSON.stringify(v.originalAudits.map((a) => a.id)),
      v.bundle.manifestSha256, String(m.exporter?.version ?? 'unknown').slice(0, 200), b.sourceKind, b.sourceEvidenceSha256, b.asOf,
      JSON.stringify(v.clinics), JSON.stringify(current), v.current.fingerprintSha256,
      b.evidenceClass, b.gap ? JSON.stringify(b.gap) : null,
    ],
  );
  if (!ins.rows[0]) {
    const existing = (await db.query(
      `SELECT id, status FROM "MigrationRebaselineRun" WHERE "integrationId" = $1 AND "organizationId" = $2 AND "baselineManifestSha256" = $3 AND "currentFingerprintSha256" = $4`,
      [v.target.integrationId, v.target.organizationId, v.bundle.manifestSha256, v.current.fingerprintSha256],
    )).rows[0]!;
    if (existing.status !== 'COMPLETED') throw new Refusal(REBASELINE_CODES.RUN_REVOKED);
    return { runId: String(existing.id), recorded: false };
  }
  await db.query(
    `INSERT INTO "AuditLog" (id, "organizationId", "actorType", "integrationId", action, "entityType", "entityId", metadata)
     VALUES ($1, $2, 'SYSTEM', $3, $4, 'MigrationRebaselineRun', $5, $6::jsonb)`,
    [randomUUID(), v.target.organizationId, v.target.integrationId, AUDIT_ACTION_REBASELINE, runId, JSON.stringify({
      reason: opts.reason, operatorRef: opts.operatorRef, verifierVersion: REBASELINE_VERIFIER_VERSION, baselineManifestSha256: v.bundle.manifestSha256,
      originalManifestSha256: v.original.manifestSha256, evidenceClass: b.evidenceClass, gap: b.gap ? { rows: b.gap.rows, rowIdsSha256: b.gap.rowIdsSha256, rowsCanonicalSha256: b.gap.rowsCanonicalSha256 } : null, fingerprintSha256: v.current.fingerprintSha256, nativeRows: v.nativeRows, explainedChanges: v.current.explainedChangesByAction,
    })],
  );
  return { runId, recorded: true };
}


/**
 * Ledger condition 6 for custody records: replay the NATIVE custody events (createdAt, id order) on top of the baseline record and require the
 * current record to equal the result for location, custodian, quantity and isActive (lastEventAt within 5 s of the last event: the service stamps
 * it with a separate clock read). Records with materialization / cancellation (ADJUSTMENT) events are covered by their audit rows and by the
 * per-label closure; a partial LOCATION_TRANSFER pair or a RECEIVE on an imported record only replays the fields that are deterministic.
 */
function custodyRecordReplay(prov: Provenance, db: Record<ImportedEntity, Map<string, Rec>>, baseline: Record<ImportedEntity, Rec[]>): void {
  const base = new Map(baseline.custodyRecords.map((r) => [String(r.id), r]));
  const byRecord = new Map<string, Rec[]>();
  for (const id of prov.nativeIds.custodyEvents) {
    const e = db.custodyEvents.get(id)!;
    const k = String(e.custodyRecordId);
    (byRecord.get(k) ?? byRecord.set(k, []).get(k)!).push(e);
  }
  const terminal = (l: unknown): boolean => TERMINAL_CUSTODY_LOCATIONS.includes(String(l));
  for (const [rid, events] of byRecord) {
    if (events.some((e) => e.type === 'ADJUSTMENT')) continue;
    const cur = db.custodyRecords.get(rid);
    if (!cur) throw new Refusal(REBASELINE_CODES.LEDGER_MISMATCH, { entity: 'InventoryCustodyRecord', id: rid, field: 'row' });
    events.sort((a, b) => (Date.parse(String(a.createdAt)) - Date.parse(String(b.createdAt))) || (String(a.id) < String(b.id) ? -1 : 1));
    const b0 = base.get(rid);
    let st = b0 ? { location: String(b0.location), custodianUserId: (b0.custodianUserId ?? null) as string | null, quantity: Number(b0.quantity), isActive: b0.isActive === true, last: Date.parse(String(b0.lastEventAt)) } : null;
    let qtyReplayable = true;
    for (const e of events) {
      const reason = typeof e.reason === 'string' ? e.reason : '';
      const at = Date.parse(String(e.createdAt));
      if (e.type === 'LOCATION_TRANSFER') { qtyReplayable = false; if (st) st.last = at; continue; }
      if (e.type === 'RECALL') continue; // routes/inventoryRecall.ts writes the event only: the record (lastEventAt included) is never updated
      if (reason.startsWith('SPLIT_SOURCE:')) { if (st) { st.quantity -= Number(e.quantity); st.last = at; } continue; }
      if (reason.startsWith('SPLIT_DEST:') || (e.type === 'RECEIVE' && !st)) {
        st = { location: String(e.toLocation), custodianUserId: (e.toCustodianUserId ?? null) as string | null, quantity: Number(e.quantity), isActive: !terminal(e.toLocation), last: at };
        continue;
      }
      if (e.type === 'RECEIVE') { qtyReplayable = false; if (st) st.last = at; continue; }
      if (!st) { qtyReplayable = false; st = { location: String(e.toLocation), custodianUserId: (e.toCustodianUserId ?? null) as string | null, quantity: Number(cur.quantity), isActive: !terminal(e.toLocation), last: at }; continue; }
      st.location = String(e.toLocation);
      st.custodianUserId = (e.toCustodianUserId ?? null) as string | null;
      st.isActive = !terminal(e.toLocation);
      st.last = at;
    }
    if (!st) continue;
    const bad = (field: string): never => { throw new Refusal(REBASELINE_CODES.LEDGER_MISMATCH, { entity: 'InventoryCustodyRecord', id: rid, field }); };
    if (cur.location !== st.location) bad('location');
    if ((cur.custodianUserId ?? null) !== st.custodianUserId) bad('custodianUserId');
    if (cur.isActive !== st.isActive) bad('isActive');
    if (qtyReplayable && !sameQty(Number(cur.quantity), st.quantity)) bad('quantity');
    if (Math.abs(Date.parse(String(cur.lastEventAt)) - st.last) > 5000) bad('lastEventAt');
  }
}
