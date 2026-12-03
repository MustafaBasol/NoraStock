/**
 * Hand-built, SYNTHETIC NoraMedi bundle (format v1) for importer tests that must not depend on the NoraMedi exporter. Small but complete:
 * per clinic 2 items, 1 location, 1 supplier; every other entity is an empty (valid) file. Passes loadBundle and the whole reconciliation.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BUNDLE_ENTITIES } from '../../../scripts/migration/lib/bundle.js';

const sha256 = (b: string | Buffer): string => createHash('sha256').update(b).digest('hex');
const AT = '2026-12-01T10:00:00.000Z';

export interface SyntheticBundle {
  dir: string;
  manifestSha256: string;
  /** clinic -> probe table -> ids present in the bundle. */
  ids: Record<string, Record<string, string[]>>;
  cleanup(): void;
}

export function buildSyntheticBundle(opts: { organizationId: string; clinicIds: string[]; itemsPerClinic?: number; exportedAt?: string; snapshot?: string | null; tag?: string }): SyntheticBundle {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ns-synth-bundle-'));
  const dir = path.join(root, 'bundle');
  mkdirSync(dir);
  const tag = opts.tag ?? randomUUID().slice(0, 8);
  const exportedAt = opts.exportedAt ?? AT;
  const rows: Record<string, Array<Record<string, unknown>>> = Object.fromEntries(BUNDLE_ENTITIES.map((e) => [e, []]));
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
      const currentStock = 10 + i;
      stockSum += currentStock;
      rows.items!.push({
        id, clinicId, name: `Item ${i}`, category: 'consumable', unit: 'piece', currentStock, minimumStock: 0, maximumStock: null, unitCost: 1.5, supplier: null, barcode: null, gtin: null,
        productIdScheme: null, productIdValue: null, notes: null, isActive: true, createdAt: exportedAt, updatedAt: exportedAt, purchaseUnitId: null, consumptionUnitId: null, conversionFactor: null, trackingType: 'QUANTITY',
      });
      ids[clinicId]!.InventoryItem!.push(id);
      perItem[id] = { clinicId, currentStock, batchQuantitySum: 0, custodyQuantityByLocation: {} };
    }
    perSite[clinicId] = { itemCount: opts.itemsPerClinic ?? 2, currentStockSum: stockSum, batchQuantitySum: 0, custodyQuantityByLocation: {}, transactionCount: 0, transactionQuantityByType: {} };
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
