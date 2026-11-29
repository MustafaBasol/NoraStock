// Ported from NoraMedi server/src/tests/inventoryImportTenantScope.test.ts @35fe2b53 — tsx+node:assert script converted to vitest (assertions unchanged).
/**
 * inventoryImportTenantScope.test.ts — EPIC-05-IMP-001 tenant isolation,
 * permission-gate and side-effect-free-preview regression tests, extended by
 * EPIC-05-GS1-UDI-002 to cover the parcel (InventoryBatch) half of the
 * snapshot the validator now reads.
 *
 * Run with: cd server && npx tsx src/tests/inventoryImportTenantScope.test.ts
 *
 * Two parts, mirroring the established pattern in
 * inventoryUnitClinicScope.test.ts:
 *  1. In-memory simulation of the clinic-scoped snapshot queries, proving a
 *     clinic never sees another clinic's items OR batches. This is the actual
 *     security property. GS1-UDI-002 raises the stakes: a GTIN is a GLOBALLY
 *     standard product code, so "clinic A and clinic B stock the same product"
 *     is now the NORMAL case rather than a coincidence — and the matcher must
 *     still resolve each clinic to its OWN product master.
 *  2. Source regression checks — read the actual route/service files and
 *     assert the required gates are present.
 *
 * The end-to-end proof against a real database (403s that are inert, clinic B
 * importing the same GTIN without touching clinic A) lives in
 * dbVerification/inventoryImportTraceabilityDb.test.ts. This suite is the
 * DB-free half that runs on every PR.
 */

import assert from 'node:assert/strict';
import { test, section, src } from './_harness.js';
import {
  validateInventoryImportRows,
  collectImportMatchCandidateItemIds,
  type ExistingInventoryItemForImport,
  type ExistingInventoryBatchForImport,
} from '../../../src/services/inventory/inventoryImport.js';
import { gtinCheckDigit } from '../../../src/services/inventory/gs1.js';





const withCheck = (body: string) => body + String(gtinCheckDigit(body));
const GTIN_SHARED = withCheck('0763003174329');

// ─── Part 1: clinic-scoped snapshot (in-memory) ─────────────────────────────

type Item = ExistingInventoryItemForImport & { clinicId: string };
type Batch = ExistingInventoryBatchForImport & { clinicId: string };

let mockItems: Item[] = [];
let mockBatches: Batch[] = [];

function resetFixtures() {
  mockItems = [];
  mockBatches = [];
}

/** Mirrors the `inventoryItem.findMany({ where: { clinicId } })` in loadImportSnapshot(). */
function dbLoadExistingItems(clinicId: string): ExistingInventoryItemForImport[] {
  return mockItems
    .filter((i) => i.clinicId === clinicId)
    .map((i) => ({ id: i.id, name: i.name, barcode: i.barcode, gtin: i.gtin, trackingType: i.trackingType }));
}

/**
 * Mirrors the `inventoryBatch.findMany({ where: { clinicId, itemId: { in } } })`
 * in loadImportSnapshot() — BOTH predicates, because the `in` list alone is not
 * the tenancy boundary (it is derived from workbook data) and the `clinicId`
 * alone would load a clinic's entire batch history.
 */
function dbLoadExistingBatches(clinicId: string, itemIds: string[]): ExistingInventoryBatchForImport[] {
  const allowed = new Set(itemIds);
  return mockBatches
    .filter((b) => b.clinicId === clinicId && allowed.has(b.itemId))
    .map((b) => ({
      itemId: b.itemId,
      lotNo: b.lotNo,
      serialNo: b.serialNo,
      manufactureDate: b.manufactureDate,
      expiryDate: b.expiryDate,
    }));
}

section('── Clinic-scoped duplicate check (cross-tenant isolation) ───────');

await test('clinic A cannot see clinic B\'s item — same barcode imports cleanly into a different clinic', () => {
  resetFixtures();
  mockItems.push({
    clinicId: 'clinic-b',
    id: 'b-1',
    barcode: 'BC-SHARED',
    name: 'Item in B',
    gtin: null,
    trackingType: 'QUANTITY',
  });

  const existingForA = dbLoadExistingItems('clinic-a');
  assert.deepEqual(existingForA, [], 'clinic A must load zero items belonging to clinic B');

  const results = validateInventoryImportRows(
    [{ name: 'Item in A', category: 'consumable', unit: 'piece', barcode: 'BC-SHARED' }],
    existingForA,
  );
  assert.equal(results[0].status, 'valid', 'clinic B\'s barcode must not block clinic A\'s import');
});

await test('clinic A cannot see clinic B\'s item by name either', () => {
  resetFixtures();
  mockItems.push({
    clinicId: 'clinic-b',
    id: 'b-1',
    barcode: null,
    name: 'Şırınga 5ml',
    gtin: null,
    trackingType: 'QUANTITY',
  });

  const existingForA = dbLoadExistingItems('clinic-a');
  const results = validateInventoryImportRows(
    [{ name: 'Şırınga 5ml', category: 'consumable', unit: 'piece' }],
    existingForA,
  );
  assert.equal(results[0].status, 'valid', 'clinic B\'s item name must not block clinic A\'s import');
});

await test('within the SAME clinic, the existing barcode is correctly seen and blocks the import', () => {
  resetFixtures();
  mockItems.push({
    clinicId: 'clinic-a',
    id: 'a-1',
    barcode: 'BC-SHARED',
    name: 'Item in A (already exists)',
    gtin: null,
    trackingType: 'QUANTITY',
  });

  const existingForA = dbLoadExistingItems('clinic-a');
  const results = validateInventoryImportRows(
    [{ name: 'New name, same barcode', category: 'consumable', unit: 'piece', barcode: 'BC-SHARED' }],
    existingForA,
  );
  assert.equal(results[0].status, 'invalid', 'a same-clinic barcode collision must still be rejected');
});

await test('a GTIN mapped in clinic B does NOT match a clinic-A row — each clinic owns its own catalog', () => {
  resetFixtures();
  mockItems.push({
    clinicId: 'clinic-b',
    id: 'b-implant',
    barcode: null,
    name: 'Bio Implant X',
    gtin: GTIN_SHARED,
    trackingType: 'LOT',
  });

  const existingForA = dbLoadExistingItems('clinic-a');
  const results = validateInventoryImportRows(
    [
      {
        name: 'Bio Implant X',
        category: 'implant',
        unit: 'piece',
        trackingType: 'LOT',
        openingStock: '10',
        gtin: GTIN_SHARED,
        lotNumber: 'LOT-A',
        expiryDate: '2028-10-31',
      },
    ],
    existingForA,
  );
  assert.equal(results[0].status, 'valid');
  assert.ok(results[0].status === 'valid');
  assert.equal(
    results[0].data.action,
    'CREATE_PRODUCT_AND_BATCH',
    'clinic A must create its OWN product for a GTIN clinic B happens to stock',
  );
  assert.equal(results[0].data.product, null, 'no foreign product reference may appear');
  assert.ok(
    !JSON.stringify(results[0]).includes('b-implant'),
    'clinic B\'s item id must not appear anywhere in clinic A\'s validation result',
  );
});

await test('a PARCEL recorded in clinic B does not suppress the same lot in clinic A', () => {
  resetFixtures();
  mockItems.push(
    { clinicId: 'clinic-a', id: 'a-implant', barcode: null, name: 'Bio Implant X', gtin: GTIN_SHARED, trackingType: 'LOT' },
    { clinicId: 'clinic-b', id: 'b-implant', barcode: null, name: 'Bio Implant X', gtin: GTIN_SHARED, trackingType: 'LOT' },
  );
  // Clinic B has already received LOT-A. Clinic A has not.
  mockBatches.push({
    clinicId: 'clinic-b',
    itemId: 'b-implant',
    lotNo: 'LOT-A',
    serialNo: null,
    manufactureDate: null,
    expiryDate: new Date(Date.UTC(2028, 9, 31)),
  });

  const itemsForA = dbLoadExistingItems('clinic-a');
  const rows = [
    {
      name: 'Bio Implant X',
      category: 'implant',
      unit: 'piece',
      trackingType: 'LOT',
      openingStock: '10',
      gtin: GTIN_SHARED,
      lotNumber: 'LOT-A',
      expiryDate: '2028-10-31',
    },
  ];
  const candidateIds = collectImportMatchCandidateItemIds(rows, itemsForA);
  assert.deepEqual(candidateIds, ['a-implant'], 'only clinic A\'s own item may be a candidate');

  const batchesForA = dbLoadExistingBatches('clinic-a', candidateIds);
  assert.deepEqual(batchesForA, [], 'clinic B\'s parcel must be invisible to clinic A');

  const results = validateInventoryImportRows(rows, itemsForA, batchesForA);
  assert.ok(results[0].status === 'valid');
  assert.equal(
    results[0].data.action,
    'ADD_BATCH_TO_EXISTING_PRODUCT',
    'clinic A must receive its own LOT-A, not be told it is a duplicate of clinic B\'s',
  );
});

await test('a SERIAL recorded in clinic B does not block the same serial in clinic A', () => {
  resetFixtures();
  mockItems.push(
    { clinicId: 'clinic-a', id: 'a-motor', barcode: null, name: 'Motor', gtin: null, trackingType: 'SERIALIZED' },
    { clinicId: 'clinic-b', id: 'b-motor', barcode: null, name: 'Motor', gtin: null, trackingType: 'SERIALIZED' },
  );
  mockBatches.push({
    clinicId: 'clinic-b',
    itemId: 'b-motor',
    lotNo: null,
    serialNo: 'SN-1',
    manufactureDate: null,
    expiryDate: null,
  });

  const itemsForA = dbLoadExistingItems('clinic-a');
  const rows = [
    {
      name: 'Motor',
      category: 'equipment',
      unit: 'piece',
      trackingType: 'SERIALIZED',
      openingStock: '1',
      serialNumber: 'SN-1',
    },
  ];
  const candidateIds = collectImportMatchCandidateItemIds(rows, itemsForA);
  const batchesForA = dbLoadExistingBatches('clinic-a', candidateIds);
  const results = validateInventoryImportRows(rows, itemsForA, batchesForA);
  assert.ok(results[0].status === 'valid');
  assert.equal(results[0].data.action, 'ADD_SERIALIZED_UNIT_TO_EXISTING_PRODUCT');
});

// ─── Part 2: source regression ───────────────────────────────────────────────

section('── Source regression: permission gate, tenant scope, atomicity ─');

const routeSrc = src('../routes/inventoryImport.ts');
const serviceSrc = src('../services/inventory/inventoryImport.ts');
const indexSrc = src('../routes/index.ts');

await test('every route is gated with requireInventoryProPermission(\'inventory.product.manage\')', () => {
  for (const routePath of ['/inventory/import/template', '/inventory/import/preview', '/inventory/import/confirm']) {
    const routeDecl = new RegExp(
      `router\\.(get|post)\\(\\s*'${routePath.replace(/\//g, '\\/')}',\\s*\\n\\s*requireInventoryProPermission\\('inventory\\.product\\.manage'\\)`,
    );
    assert.ok(routeDecl.test(routeSrc), `${routePath} is not gated with requireInventoryProPermission('inventory.product.manage')`);
  }
});

await test('the route file never reads req.query.siteId or req.body.siteId directly — only inventoryContext(req)', () => {
  assert.ok(!/req\.query\.siteId/.test(routeSrc), 'must not read siteId from req.query directly');
  assert.ok(!/req\.body\.siteId/.test(routeSrc), 'must not read siteId from req.body directly');
  assert.ok(/inventoryContext\(req\)/.test(routeSrc), 'must resolve the clinic via inventoryContext(req)');
});

await test('BOTH snapshot queries are clinic-pinned — the parcel query too', () => {
  const snapshotFn = routeSrc.match(/async function loadImportSnapshot[\s\S]*?\n\}/);
  assert.ok(snapshotFn, 'could not isolate loadImportSnapshot');
  const block = snapshotFn![0];

  const findManyCalls = block.match(/\.findMany\(\{[\s\S]*?\n\s*\}\)/g) ?? [];
  assert.equal(findManyCalls.length, 2, `expected exactly two snapshot queries, found ${findManyCalls.length}`);
  for (const call of findManyCalls) {
    assert.ok(
      /where:\s*\{\s*siteId[,\s}]/.test(call),
      `a snapshot query is not pinned to siteId as the FIRST where predicate:\n${call}`,
    );
  }
  assert.ok(
    /itemId:\s*\{\s*in:\s*candidateItemIds\s*\}/.test(block),
    'the parcel query must additionally be narrowed to the workbook\'s candidate item ids',
  );
});

await test('the preview route performs no Prisma writes (create/update/delete/upsert)', () => {
  const previewBlockMatch = routeSrc.match(
    /router\.post\(\s*'\/inventory\/import\/preview'[\s\S]*?(?=router\.post\(\s*'\/inventory\/import\/confirm')/,
  );
  assert.ok(previewBlockMatch, 'could not isolate the preview route block');
  const previewBlock = previewBlockMatch![0];
  assert.ok(!/\.(create|update|delete|upsert|createMany|updateMany|deleteMany)\(/.test(previewBlock),
    'preview route must be side-effect free — found a Prisma write call');
});

/** The one transaction every row's writes must live inside. */
function executorTransactionBlock(): string {
  const match = serviceSrc.match(
    /export async function executeInventoryImportRow[\s\S]*?return prisma\.\$transaction\(async \(tx\) => \{([\s\S]*?)\n  \}\);/,
  );
  assert.ok(match, 'could not isolate executeInventoryImportRow\'s prisma.$transaction block');
  return match![1];
}

await test('product + batch + ledger + stock increment all run inside ONE prisma.$transaction', () => {
  const block = executorTransactionBlock();
  assert.ok(/tx\.inventoryItem\.create/.test(block), 'item create must run inside the transaction');
  assert.ok(/tx\.inventoryBatch\.create/.test(block), 'batch create must run inside the same transaction');
  assert.ok(/tx\.inventoryTransaction\.create/.test(block), 'ledger create must run inside the same transaction');
  assert.ok(/tx\.inventoryItem\.updateMany/.test(block), 'the stock increment must run inside the same transaction');

  // Nothing may reach the top-level client from inside the transaction: a
  // `prisma.` call there escapes the rollback that makes the row atomic.
  assert.ok(
    !/\bprisma\.\w+\.(create|update|updateMany|delete|deleteMany|upsert)\(/.test(block),
    'no write may bypass the transaction client',
  );
});

await test('the existing-product stock increment is a CONDITIONAL update (compare-and-swap), not a blind one', () => {
  const block = executorTransactionBlock();
  const updateCall = block.match(/tx\.inventoryItem\.updateMany\(\{[\s\S]*?\}\);/);
  assert.ok(updateCall, 'could not isolate the stock-increment update');
  assert.ok(
    /where:\s*\{\s*id:\s*itemId,\s*siteId,\s*trackingType:\s*data\.trackingType\s*\}/.test(updateCall![0]),
    'the increment must be guarded by siteId AND the tracking type validation saw',
  );
  assert.ok(/applied\.count !== 1/.test(block), 'a guard that never checks its own count is not a guard');
});

await test('every batch write goes through the shared assertLotDataForTrackingType gate', () => {
  const block = executorTransactionBlock();
  const assertIdx = block.indexOf('assertLotDataForTrackingType(');
  const createIdx = block.indexOf('tx.inventoryBatch.create');
  assert.ok(assertIdx >= 0, 'the executor must call the shared receipt-time gate');
  assert.ok(assertIdx < createIdx, 'the gate must run BEFORE the batch is created');
});

await test('the opening-stock transaction carries the typed INVENTORY_IMPORT reference', () => {
  assert.ok(/referenceType:\s*INVENTORY_IMPORT_REFERENCE_TYPE/.test(serviceSrc));
  assert.ok(/INVENTORY_IMPORT_REFERENCE_TYPE = 'INVENTORY_IMPORT'/.test(serviceSrc));
});

await test('the summary audit write (writeAuditLog) is never called inside a $transaction callback', () => {
  assert.ok(!/writeAuditLog\(/.test(executorTransactionBlock()), 'the out-of-tx writeAuditLog must run outside the transaction');
  assert.ok(/logInventoryImportActivity/.test(routeSrc), 'the route must log a summary audit entry after the loop');
});

await test('the workbook never controls tenant identity — no siteId column in the parsed row shape or the template', () => {
  const rawRowInterface = serviceSrc.match(/interface RawInventoryImportRow \{[\s\S]*?\n\}/);
  const rowDataInterface = serviceSrc.match(/interface InventoryImportRowData \{[\s\S]*?\n\}/);
  assert.ok(rawRowInterface && rowDataInterface, 'could not isolate the row-shape interfaces');
  assert.ok(!/siteId/.test(rawRowInterface![0]), 'RawInventoryImportRow must not carry a siteId field');
  assert.ok(!/siteId/.test(rowDataInterface![0]), 'InventoryImportRowData must not carry a siteId field');

  const templateFn = serviceSrc.match(/export async function buildInventoryImportTemplate[\s\S]*?\n\}/);
  assert.ok(templateFn, 'could not isolate buildInventoryImportTemplate');
  assert.ok(!/siteId/.test(templateFn![0]), 'the generated template must not declare a siteId column');
});

await test('the matcher is PURE — it can neither widen a query nor read a clinic', () => {
  const matcher = serviceSrc.match(/function resolveProductMatch\([\s\S]*?\n\}/);
  assert.ok(matcher, 'could not isolate resolveProductMatch');
  assert.ok(!/prisma|siteId|await /.test(matcher![0]),
    'product matching must operate only on the already-clinic-scoped candidate list');
});

await test('all three tracking types now reach the importer (the QUANTITY-only refusal is gone)', () => {
  assert.ok(
    !/trackingTypeRaw !== 'QUANTITY'/.test(serviceSrc),
    'the v1 "only QUANTITY is supported" refusal must no longer be present',
  );
  assert.ok(/parseInventoryTrackingType\(trackingTypeRaw\)/.test(serviceSrc),
    'the importer must use the canonical tracking-type parser');
});

await test('the importer reuses the canonical contracts rather than re-implementing them', () => {
  for (const symbol of [
    'normalizeProductIdentityInput',
    'normalizeTraceabilityInput',
    'assertLotDataForTrackingType',
    'planSerializedUnits',
    'parseInventoryTrackingType',
  ]) {
    assert.ok(new RegExp(`\\b${symbol}\\b`).test(serviceSrc), `the importer must reuse ${symbol}`);
  }
  // No second GTIN or date parser may grow here.
  assert.ok(!/gtinCheckDigit|padStart\(14/.test(serviceSrc), 'GTIN canonicalization must stay in gs1.ts');
});

await test('inventoryImportRoutes is mounted before inventoryRoutes (avoids /inventory/:id shadowing, matches sibling EPIC-05 routers)', () => {
  const lines = indexSrc.split('\n');
  const mountLine = (router: string) => lines.findIndex((l) => l.trim().startsWith(`['${router}',`));
  const importAt = mountLine('inventoryImport');
  const inventoryAt = mountLine('inventory');
  assert.ok(importAt >= 0, 'inventoryImportRoutes is not mounted');
  assert.ok(inventoryAt >= 0, 'inventoryRoutes is not mounted');
  assert.ok(importAt < inventoryAt, 'inventoryImportRoutes must be mounted before inventoryRoutes');
});

await test('routes/inventory.ts (the legacy ungated CRUD) is NOT reused for import — a separate entitlement-gated file exists', () => {
  const legacySrc = src('../routes/inventory.ts');
  assert.ok(!/import\/(template|preview|confirm)/.test(legacySrc), 'the legacy route file must not declare import endpoints');
});

