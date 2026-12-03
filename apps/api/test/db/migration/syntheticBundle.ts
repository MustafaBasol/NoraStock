/**
 * Hand-built, SYNTHETIC NoraMedi bundle (format v1) for importer tests that must not depend on the NoraMedi exporter. Small but complete:
 * per clinic 2 items, 1 location, 1 supplier; every other entity is an empty (valid) file. Passes loadBundle and the whole reconciliation.
 */
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BUNDLE_ENTITIES, GAP_FILE } from '../../../scripts/migration/lib/bundle.js';
import { gapRowsCanonicalSha256, idsSha256 } from '../../../scripts/migration/lib/digest.js';

const sha256 = (b: string | Buffer): string => createHash('sha256').update(b).digest('hex');
const AT = '2026-12-01T10:00:00.000Z';

export interface SyntheticBundle {
  dir: string;
  manifestSha256: string;
  /** clinic -> probe table -> ids present in the bundle. */
  ids: Record<string, Record<string, string[]>>;
  cleanup(): void;
}

export interface SyntheticTx { id: string; clinicId: string; itemId: string; type: 'in' | 'out'; quantity: number; unitCost?: number | null; reason?: string | null; createdAt: string; performedById: string }

export function buildSyntheticBundle(opts: { organizationId: string; clinicIds: string[]; itemsPerClinic?: number; exportedAt?: string; snapshot?: string | null; tag?: string; users?: string[]; transactions?: SyntheticTx[]; itemStock?: (clinicId: string, index: number) => number }): SyntheticBundle {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ns-synth-bundle-'));
  const dir = path.join(root, 'bundle');
  mkdirSync(dir);
  const tag = opts.tag ?? randomUUID().slice(0, 8);
  const exportedAt = opts.exportedAt ?? AT;
  const rows: Record<string, Array<Record<string, unknown>>> = Object.fromEntries(BUNDLE_ENTITIES.map((e) => [e, []]));
  for (const u of opts.users ?? []) rows.users!.push({ id: u, name: `User ${u}` });
  const ids: SyntheticBundle['ids'] = {};
  const perItem: Record<string, { clinicId: string; currentStock: number; batchQuantitySum: number; custodyQuantityByLocation: Record<string, number> }> = {};
  const perSite: Record<string, unknown> = {};
  for (const clinicId of opts.clinicIds) {
    rows.clinics!.push({ id: clinicId, name: `Clinic ${clinicId}` });
    ids[clinicId] = { InventoryItem: [], InventoryLocation: [], Supplier: [], InventoryTransaction: [], InventoryBatch: [], InventoryCustodyRecord: [], InventoryCountSession: [], PurchaseInvoice: [] };
    const loc = `loc-${tag}-${clinicId}`;
    rows.locations!.push({ id: loc, clinicId, name: `Depo ${clinicId} ${tag}`, normalizedName: `depo ${clinicId} ${tag}`, isActive: true, isDefault: false, createdAt: exportedAt, updatedAt: exportedAt });
    ids[clinicId]!.InventoryLocation!.push(loc);
    const sup = `sup-${tag}-${clinicId}`;
    rows.suppliers!.push({ id: sup, clinicId, name: `Supplier ${clinicId} ${tag}`, taxNumber: null, taxOffice: null, contactName: null, phone: null, email: null, address: null, paymentTermDays: null, notes: null, isActive: true, createdAt: exportedAt, updatedAt: exportedAt });
    ids[clinicId]!.Supplier!.push(sup);
    let stockSum = 0;
    for (let i = 0; i < (opts.itemsPerClinic ?? 2); i++) {
      const id = `item-${tag}-${clinicId}-${i}`;
      const currentStock = opts.itemStock ? opts.itemStock(clinicId, i) : 10 + i;
      stockSum += currentStock;
      rows.items!.push({
        id, clinicId, name: `Item ${i}`, category: 'consumable', unit: 'piece', currentStock, minimumStock: 0, maximumStock: null, unitCost: 1.5, supplier: null, barcode: null, gtin: null,
        productIdScheme: null, productIdValue: null, notes: null, isActive: true, createdAt: exportedAt, updatedAt: exportedAt, purchaseUnitId: null, consumptionUnitId: null, conversionFactor: null, trackingType: 'QUANTITY',
      });
      ids[clinicId]!.InventoryItem!.push(id);
      perItem[id] = { clinicId, currentStock, batchQuantitySum: 0, custodyQuantityByLocation: {} };
    }
    const txs = (opts.transactions ?? []).filter((t) => t.clinicId === clinicId);
    const byType: Record<string, number> = {};
    for (const t of txs) {
      rows.transactions!.push({
        id: t.id, clinicId, itemId: t.itemId, type: t.type, quantity: t.quantity, unitCost: t.unitCost ?? null, reason: t.reason ?? null, performedById: t.performedById, notes: null, createdAt: t.createdAt,
        unitId: null, quantityInBaseUnit: null, batchId: null, locationId: null, referenceType: null, referenceId: null, idempotencyKey: null,
      });
      ids[clinicId]!.InventoryTransaction!.push(t.id);
      byType[t.type] = (byType[t.type] ?? 0) + t.quantity;
    }
    perSite[clinicId] = { itemCount: opts.itemsPerClinic ?? 2, currentStockSum: stockSum, batchQuantitySum: 0, custodyQuantityByLocation: {}, transactionCount: txs.length, transactionQuantityByType: byType };
  }
  const files: Record<string, { file: string; rows: number; bytes: number; sha256: string }> = {};
  const rowCounts: Record<string, number> = {};
  for (const e of BUNDLE_ENTITIES) {
    const body = rows[e]!.map((r) => JSON.stringify(r) + '\n').join('');
    writeFileSync(path.join(dir, `${e}.ndjson`), body);
    files[e] = { file: `${e}.ndjson`, rows: rows[e]!.length, bytes: Buffer.byteLength(body), sha256: sha256(body) };
    rowCounts[e] = rows[e]!.length;
  }
  const manifest = {
    format: 'norastock-migration-bundle',
    formatVersion: 1,
    exporter: { name: 'synthetic-test-exporter', version: '0.0.0-test' },
    source: { system: 'noramedi', databaseNameSha256: sha256(`db-${tag}`), serverVersion: '16', snapshot: opts.snapshot === undefined ? `snap-${tag}` : opts.snapshot },
    exportedAt,
    organizationId: opts.organizationId,
    clinicIds: opts.clinicIds,
    clinics: opts.clinicIds.map((id) => ({ id, name: `Clinic ${id}` })),
    privacy: { subjectRefScheme: 'nm1', subjectRefKeyCheck: 'x', rawPatientIdsExported: 0, distinctSubjects: 0 },
    files,
    rowCounts,
    reconciliation: { perSite, perItem },
    warnings: [],
  };
  const raw = JSON.stringify(manifest, null, 2) + '\n';
  writeFileSync(path.join(dir, 'manifest.json'), raw);
  return { dir, manifestSha256: sha256(raw), ids, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

export const GAP_AS_OF = '2026-12-01T09:00:00.000Z';
export const GAP_EXPORTED_AT = '2026-12-01T09:40:00.000Z';
export const GAP_USER = 'nm-user-1';
export const GAP_TAG = 'gap001';

/** The world of a corroborated-gap scenario: ONE historical transaction (h1, before the backup) and two ledger rows of the gap interval (g1 in 5, g2 out 2 of item 0 of the first clinic). */
export function gapTransactions(clinicId: string, tag: string = GAP_TAG): { h1: SyntheticTx; g1: SyntheticTx; g2: SyntheticTx } {
  const item = `item-${tag}-${clinicId}-0`;
  const base = { clinicId, itemId: item, performedById: GAP_USER };
  return {
    h1: { ...base, id: `tx-h1-${tag}`, type: 'in', quantity: 3, unitCost: 1.5, createdAt: '2026-12-01T08:30:00.000Z' },
    g1: { ...base, id: `tx-g1-${tag}`, type: 'in', quantity: 5, unitCost: 1.5, createdAt: '2026-12-01T09:10:00.000Z' },
    g2: { ...base, id: `tx-g2-${tag}`, type: 'out', quantity: 2, unitCost: 320, createdAt: '2026-12-01T09:20:00.000Z' },
  };
}

/** The ORIGINAL bundle (what the original import loaded): historical + gap rows, item 0 stock = 10 + 5 - 2. */
export function buildGapOriginal(opts: { organizationId: string; clinicIds: string[]; tag?: string }): SyntheticBundle {
  const tag = opts.tag ?? GAP_TAG;
  const t = gapTransactions(opts.clinicIds[0]!, tag);
  return buildSyntheticBundle({ organizationId: opts.organizationId, clinicIds: opts.clinicIds, tag, exportedAt: GAP_EXPORTED_AT, users: [GAP_USER], transactions: [t.h1, t.g1, t.g2], itemStock: (c, i) => (c === opts.clinicIds[0] && i === 0 ? 13 : 10 + i) });
}

export interface GapBaselineOver {
  asOf?: string;
  /** mutate the gap rows (source format) BEFORE the digests are computed */
  mutateRows?: (rows: Array<Record<string, unknown>>) => Array<Record<string, unknown>>;
  /** overrides applied to manifest.baseline.gap AFTER the digests were computed (to forge a digest / the interval) */
  gap?: Record<string, unknown>;
  evidenceClass?: string;
  noGap?: boolean;
  /** extra historical transactions (e.g. an id the gap repeats) */
  historical?: SyntheticTx[];
}

/**
 * Derives the reconstructed baseline bundle of the gap scenario: historical data only (item 0 stock 10, transactions = h1), the gap rows in
 * gap.InventoryTransaction.jsonl, manifest.baseline with evidenceClass + gap, SHA256SUMS written last (like the NoraMedi exporter).
 */
export function deriveGapBaseline(opts: { organizationId: string; clinicIds: string[]; tag?: string }, over: GapBaselineOver = {}): { dir: string; cleanup(): void } {
  const tag = opts.tag ?? GAP_TAG;
  const t = gapTransactions(opts.clinicIds[0]!, tag);
  const hist = buildSyntheticBundle({ organizationId: opts.organizationId, clinicIds: opts.clinicIds, tag, exportedAt: GAP_EXPORTED_AT, users: [GAP_USER], transactions: [t.h1, ...(over.historical ?? [])] });
  const root = mkdtempSync(path.join(os.tmpdir(), 'ns-gap-baseline-'));
  const dir = path.join(root, 'bundle');
  mkdirSync(dir);
  for (const f of readdirSync(hist.dir)) copyFileSync(path.join(hist.dir, f), path.join(dir, f));
  hist.cleanup();
  const asOf = over.asOf ?? GAP_AS_OF;
  const m = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const gapRows0 = [t.g1, t.g2].map((x) => ({
    id: x.id, clinicId: x.clinicId, itemId: x.itemId, type: x.type, quantity: x.quantity, unitCost: x.unitCost ?? null, reason: x.reason ?? null, performedById: x.performedById, notes: null, createdAt: x.createdAt,
    unitId: null, quantityInBaseUnit: null, batchId: null, locationId: null, referenceType: null, referenceId: null, idempotencyKey: null,
  })) as Array<Record<string, unknown>>;
  const rows = over.mutateRows ? over.mutateRows(gapRows0) : gapRows0;
  const ids = rows.map((r) => String(r.id));
  m.baseline = { asOf, sourceKind: 'HISTORICAL_BACKUP', sourceEvidenceSha256: 'e'.repeat(64), evidenceClass: over.evidenceClass ?? 'HISTORICAL_BACKUP_CORROBORATED_GAP' };
  if (over.noGap) m.baseline.gap = null;
  else {
    m.baseline.gap = {
      table: 'InventoryTransaction', rows: rows.length, rowIds: [...ids].sort(), rowIdsSha256: idsSha256(ids), rowsCanonicalSha256: gapRowsCanonicalSha256(rows),
      intervalStart: asOf, intervalEnd: GAP_EXPORTED_AT, liveSnapshotAt: '2026-12-03T00:00:00.000Z', ...(over.gap ?? {}),
    };
    writeFileSync(path.join(dir, GAP_FILE), rows.map((r) => JSON.stringify(r) + '\n').join(''));
  }
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2) + '\n');
  const sums = readdirSync(dir).filter((n) => n !== 'SHA256SUMS').sort().map((n) => `${sha256(readFileSync(path.join(dir, n)))}  ${n}`);
  writeFileSync(path.join(dir, 'SHA256SUMS'), sums.join('\n') + '\n');
  return { dir, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
