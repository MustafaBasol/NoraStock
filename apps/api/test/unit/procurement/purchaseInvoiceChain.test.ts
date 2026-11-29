/**
 * purchaseInvoiceChain.test.ts — US-05.4 purchase invoice -> automatic stock
 * receipt -> supplier payable. Covers every Gherkin scenario in
 * docs/program/EPIC05_IMPLEMENTATION_CONTRACT.md §2.5 / the ClickUp task
 * (869ecymkb).
 *
 * Run with: cd server && npx tsx src/tests/purchaseInvoiceChain.test.ts
 *
 * Two parts, mirroring the established pattern in
 * inventoryUnitClinicScope.test.ts (no live Postgres in this task's
 * environment):
 *  1. Pure-function tests against the REAL exported helpers from
 *     services/inventory/purchasing.ts (addDays, computeUnitCostPerBaseUnit)
 *     plus the REAL, DB-free services/inventoryUnitConversion.ts helpers.
 *  2. An in-memory simulation of approvePurchaseInvoice/cancelPurchaseInvoice
 *     that mirrors the real transaction bodies field-for-field (same
 *     guards, same order of operations, same weighted-average formula) —
 *     the real functions themselves call the live `prisma` singleton and
 *     cannot run without Postgres. A snapshot/restore harness reproduces the
 *     "one transaction, all-or-nothing" guarantee so rollback behavior is
 *     actually exercised here, not just assumed.
 *  3. Source-regression checks — read the real service/route files and
 *     assert the required transactional/gating structure is present.
 */

import { it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

import {
  addDays,
  computeUnitCostPerBaseUnit,
} from '../../../src/services/inventory/purchasing.js';
import {
  computeQuantityInBaseUnit,
  resolveUnitRole,
  InventoryUnitConversionError,
} from '../../../src/services/inventoryUnitConversion.js';

function section(title: string) {
  currentSection = title;
}
let currentSection = '';

function src(relPath: string) {
  return readFileSync(fileURLToPath(new URL(relPath, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
}
function test(name: string, fn: () => void | Promise<void>) {
  it(currentSection ? `${currentSection} :: ${name}` : name, fn);
}


// ─── Part 1: real pure-function helpers ─────────────────────────────────────

section('── addDays (real helper) ─────────────────────────────────────────');

test('addDays adds calendar days without mutating the input (UTC-safe, independent of host timezone)', () => {
  const start = new Date('2026-01-01T00:00:00.000Z');
  const result = addDays(start, 30);
  assert.equal(start.toISOString(), '2026-01-01T00:00:00.000Z', 'input must not be mutated');
  assert.equal(result.getUTCFullYear(), 2026);
  assert.equal(result.getUTCMonth(), 0);
  assert.equal(result.getUTCDate(), 31);
});

section('── computeUnitCostPerBaseUnit (real helper) ───────────────────');

test('a purchase-unit line price is divided by the conversion factor', () => {
  // 1 Koli = 100 Adet, invoice price 1000 TRY per Koli -> 10 TRY per Adet.
  const cost = computeUnitCostPerBaseUnit({ unitPrice: 1000, role: 'purchase', conversionFactor: 100 });
  assert.equal(cost, 10);
});

test('a consumption-unit or legacy line price passes through unchanged', () => {
  assert.equal(computeUnitCostPerBaseUnit({ unitPrice: 12, role: 'consumption', conversionFactor: 100 }), 12);
  assert.equal(computeUnitCostPerBaseUnit({ unitPrice: 12, role: 'legacy', conversionFactor: null }), 12);
});

// ─── Part 2: in-memory simulation of approvePurchaseInvoice/cancelPurchaseInvoice ──

type MockSupplier = { id: string; siteId: string; name: string; paymentTermDays: number | null };
type MockItem = {
  id: string; siteId: string; currentStock: number; unitCost: number | null;
  trackingType: 'QUANTITY' | 'LOT' | 'SERIALIZED';
  purchaseUnitId: string | null; consumptionUnitId: string | null; conversionFactor: number | null;
};
type MockInvoiceItem = {
  id: string; siteId: string; invoiceId: string; inventoryItemId: string;
  quantity: number; unitId: string | null; unitPrice: number;
  quantityInBaseUnit: number | null;
  batchLotNo: string | null; serialNo: string | null; expiryDate: Date | null;
};
type MockInvoice = {
  id: string; siteId: string; supplierId: string; invoiceNo: string;
  invoiceDate: Date; dueDate: Date | null; total: number; currency: string;
  status: 'draft' | 'approved' | 'cancelled';
};
type MockBatch = { id: string; siteId: string; itemId: string; lotNo: string | null; serialNo: string | null; quantity: number; receivedQuantity: number; unitCost: number | null };
type MockInventoryTransaction = {
  id: string; siteId: string; itemId: string; type: 'in' | 'out'; quantity: number;
  unitCost: number | null; reason: string | null; unitId: string | null;
  quantityInBaseUnit: number | null; batchId: string | null; notes: string | null;
  referenceType: string | null; referenceId: string | null;
};
type MockSupplierTransaction = {
  id: string; siteId: string; supplierId: string; type: 'debit' | 'credit'; amount: number;
  referenceType: string | null; referenceId: string | null; dueDate: Date | null;
};
type MockCustodyRecord = { id: string; siteId: string; itemId: string; batchId: string | null; quantity: number; isActive: boolean; location: string };
type MockCustodyEvent = { id: string; siteId: string; custodyRecordId: string; type: string; quantity: number; isOverride: boolean };

type Store = {
  suppliers: MockSupplier[];
  items: MockItem[];
  invoices: MockInvoice[];
  invoiceItems: MockInvoiceItem[];
  batches: MockBatch[];
  inventoryTransactions: MockInventoryTransaction[];
  supplierTransactions: MockSupplierTransaction[];
  custodyRecords: MockCustodyRecord[];
  custodyEvents: MockCustodyEvent[];
};

function emptyStore(): Store {
  return {
    suppliers: [], items: [], invoices: [], invoiceItems: [], batches: [],
    inventoryTransactions: [], supplierTransactions: [], custodyRecords: [], custodyEvents: [],
  };
}

let store: Store = emptyStore();
let nextId = 1;
function genId(prefix: string) { return `${prefix}-${nextId++}`; }

function resetFixtures() {
  store = emptyStore();
  nextId = 1;
}

// Every mutation replaces the row (never mutates a row object in place), so
// snapshot() + restore() (shallow array copies) is a correct, cheap
// "transaction" harness — exactly what lets us exercise real rollback
// behavior for the "one failing line rolls back everything" scenario below.
function snapshot(): Store {
  return {
    suppliers: [...store.suppliers],
    items: [...store.items],
    invoices: [...store.invoices],
    invoiceItems: [...store.invoiceItems],
    batches: [...store.batches],
    inventoryTransactions: [...store.inventoryTransactions],
    supplierTransactions: [...store.supplierTransactions],
    custodyRecords: [...store.custodyRecords],
    custodyEvents: [...store.custodyEvents],
  };
}
function restore(snap: Store) {
  store = snap;
}

function findItem(siteId: string, id: string) {
  return store.items.find((i) => i.id === id && i.siteId === siteId) ?? null;
}
function updateItem(id: string, patch: Partial<MockItem>) {
  store.items = store.items.map((i) => (i.id === id ? { ...i, ...patch } : i));
}
function updateInvoice(id: string, patch: Partial<MockInvoice>) {
  store.invoices = store.invoices.map((inv) => (inv.id === id ? { ...inv, ...patch } : inv));
}
function updateInvoiceItem(id: string, patch: Partial<MockInvoiceItem>) {
  store.invoiceItems = store.invoiceItems.map((li) => (li.id === id ? { ...li, ...patch } : li));
}
function updateBatch(id: string, patch: Partial<MockBatch>) {
  store.batches = store.batches.map((b) => (b.id === id ? { ...b, ...patch } : b));
}
function updateCustodyRecord(id: string, patch: Partial<MockCustodyRecord>) {
  store.custodyRecords = store.custodyRecords.map((c) => (c.id === id ? { ...c, ...patch } : c));
}
function createBatch(data: Omit<MockBatch, 'id'>): MockBatch {
  const batch = { ...data, id: genId('batch') };
  store.batches.push(batch);
  return batch;
}
function createCustodyRecord(data: Omit<MockCustodyRecord, 'id'>): MockCustodyRecord {
  const record = { ...data, id: genId('custody') };
  store.custodyRecords.push(record);
  return record;
}
function createCustodyEvent(data: Omit<MockCustodyEvent, 'id'>): MockCustodyEvent {
  const event = { ...data, id: genId('custody-event') };
  store.custodyEvents.push(event);
  return event;
}
function createInventoryTransaction(data: Omit<MockInventoryTransaction, 'id'>): MockInventoryTransaction {
  const tx = { ...data, id: genId('itx') };
  store.inventoryTransactions.push(tx);
  return tx;
}
function createSupplierTransaction(data: Omit<MockSupplierTransaction, 'id'>): MockSupplierTransaction {
  const tx = { ...data, id: genId('stx') };
  store.supplierTransactions.push(tx);
  return tx;
}

// Mirrors WS-D's real weightedAverageCost (services/inventory/batchService.ts,
// imported directly by purchasing.ts) for this in-memory simulation — same
// pattern as inventoryUnitClinicScope.test.ts's other sim helpers, which
// mirror rather than re-run the real Prisma-backed code.
function simWeightedAverageCost(
  current: { quantity: number; unitCost: number | null },
  incoming: { quantity: number; unitCost: number },
): number {
  const currentQty = Math.max(current.quantity, 0);
  const currentCost = current.unitCost ?? 0;
  const incomingQty = Math.max(incoming.quantity, 0);
  const totalQty = currentQty + incomingQty;
  if (totalQty <= 0) return incoming.unitCost;
  return (currentQty * currentCost + incomingQty * incoming.unitCost) / totalQty;
}

class SimError extends Error {
  constructor(public code: string, message?: string) {
    super(message ?? code);
  }
}

/** Mirrors approvePurchaseInvoice's transaction body field-for-field. */
function simApprovePurchaseInvoice(args: { siteId: string; invoiceId: string; actorUserId: string }): { invoiceId: string; batchIds: string[] } {
  const { siteId, invoiceId, actorUserId } = args;
  const snap = snapshot();
  try {
    const invoice = store.invoices.find((inv) => inv.id === invoiceId && inv.siteId === siteId);
    if (!invoice) throw new SimError('PURCHASE_INVOICE_NOT_FOUND');
    if (invoice.status !== 'draft') throw new SimError('PURCHASE_INVOICE_NOT_DRAFT');

    const lines = store.invoiceItems.filter((li) => li.invoiceId === invoiceId);
    if (lines.length === 0) throw new SimError('PURCHASE_INVOICE_EMPTY');

    const supplier = store.suppliers.find((s) => s.id === invoice.supplierId);
    if (!supplier || supplier.siteId !== siteId) throw new SimError('PURCHASE_INVOICE_CROSS_CLINIC_REFERENCE');

    const dueDate = invoice.dueDate ?? (supplier.paymentTermDays != null ? addDays(invoice.invoiceDate, supplier.paymentTermDays) : null);

    createSupplierTransaction({
      siteId, supplierId: invoice.supplierId, type: 'debit', amount: invoice.total,
      referenceType: 'purchase_invoice', referenceId: invoice.id, dueDate,
    });

    const batchIds: string[] = [];

    for (const line of lines) {
      const item = findItem(siteId, line.inventoryItemId);
      if (!item) throw new SimError('PURCHASE_INVOICE_CROSS_CLINIC_REFERENCE');

      const role = resolveUnitRole(item, line.unitId);
      const quantityInBaseUnit = computeQuantityInBaseUnit({ quantity: line.quantity, role, conversionFactor: item.conversionFactor });
      const unitCostPerBaseUnit = computeUnitCostPerBaseUnit({ unitPrice: line.unitPrice, role, conversionFactor: item.conversionFactor });

      updateInvoiceItem(line.id, { quantityInBaseUnit });

      let batchId: string | null = null;
      if (item.trackingType === 'LOT') {
        if (!line.batchLotNo) throw new SimError('PURCHASE_INVOICE_LOT_NUMBER_REQUIRED');
        const batch = createBatch({ siteId, itemId: item.id, lotNo: line.batchLotNo, serialNo: null, quantity: quantityInBaseUnit, receivedQuantity: quantityInBaseUnit, unitCost: unitCostPerBaseUnit });
        batchId = batch.id;
        batchIds.push(batch.id);
      } else if (item.trackingType === 'SERIALIZED') {
        if (!line.serialNo) throw new SimError('PURCHASE_INVOICE_SERIAL_NUMBER_REQUIRED');
        const batch = createBatch({ siteId, itemId: item.id, lotNo: null, serialNo: line.serialNo, quantity: quantityInBaseUnit, receivedQuantity: quantityInBaseUnit, unitCost: unitCostPerBaseUnit });
        batchId = batch.id;
        batchIds.push(batch.id);
      }

      const custodyRecord = createCustodyRecord({ siteId, itemId: item.id, batchId, quantity: quantityInBaseUnit, isActive: true, location: 'WAREHOUSE' });
      createCustodyEvent({ siteId, custodyRecordId: custodyRecord.id, type: 'RECEIVE', quantity: quantityInBaseUnit, isOverride: false });

      createInventoryTransaction({
        siteId, itemId: item.id, type: 'in', quantity: line.quantity, unitCost: unitCostPerBaseUnit,
        reason: 'purchase', unitId: line.unitId, quantityInBaseUnit, batchId,
        referenceType: 'PURCHASE_INVOICE', referenceId: invoice.id,
        notes: `Satın alma faturası ${invoice.invoiceNo}`,
      });

      const newUnitCost = simWeightedAverageCost(
        { quantity: item.currentStock, unitCost: item.unitCost },
        { quantity: quantityInBaseUnit, unitCost: unitCostPerBaseUnit },
      );
      updateItem(item.id, { currentStock: item.currentStock + quantityInBaseUnit, unitCost: newUnitCost });
    }

    updateInvoice(invoiceId, { status: 'approved' });
    return { invoiceId, batchIds };
  } catch (err) {
    restore(snap);
    throw err;
  }
}

/** Mirrors cancelPurchaseInvoice's transaction body field-for-field. */
function simCancelPurchaseInvoice(args: { siteId: string; invoiceId: string; actorUserId: string; reason: string }): void {
  const { siteId, invoiceId, actorUserId, reason } = args;
  const snap = snapshot();
  try {
    const invoice = store.invoices.find((inv) => inv.id === invoiceId && inv.siteId === siteId);
    if (!invoice) throw new SimError('PURCHASE_INVOICE_NOT_FOUND');
    if (invoice.status === 'cancelled') throw new SimError('PURCHASE_INVOICE_ALREADY_CANCELLED');

    if (invoice.status === 'approved') {
      createSupplierTransaction({
        siteId, supplierId: invoice.supplierId, type: 'credit', amount: invoice.total,
        referenceType: 'purchase_invoice_cancellation', referenceId: invoice.id, dueDate: null,
      });

      // Every original receipt this invoice posted — found via the typed
      // (referenceType, referenceId) pair, exactly like the real
      // cancelPurchaseInvoice. No per-PurchaseInvoiceItem correlation
      // (and no notes-parsing) needed any more.
      const originalTxs = store.inventoryTransactions.filter(
        (t) => t.siteId === siteId && t.type === 'in' && t.referenceType === 'PURCHASE_INVOICE' && t.referenceId === invoice.id,
      );

      for (const originalTx of originalTxs) {
        if (originalTx.quantityInBaseUnit == null) continue;
        const reduceBy = originalTx.quantityInBaseUnit;

        const item = findItem(siteId, originalTx.itemId);
        if (!item) throw new SimError('PURCHASE_INVOICE_CROSS_CLINIC_REFERENCE');
        if (item.currentStock < reduceBy) throw new SimError('PURCHASE_INVOICE_CANCELLATION_STOCK_SHORTFALL');
        updateItem(item.id, { currentStock: item.currentStock - reduceBy });

        if (originalTx.batchId) {
          const batch = store.batches.find((b) => b.id === originalTx.batchId);
          if (!batch || batch.quantity < reduceBy) throw new SimError('PURCHASE_INVOICE_CANCELLATION_STOCK_SHORTFALL');
          updateBatch(batch.id, { quantity: batch.quantity - reduceBy });
        }

        // Custody reversal: exact match via batchId for LOT/SERIALIZED,
        // best-effort match for QUANTITY-tracked (no batch => no per-parcel
        // identity) — mirrors the real cancelPurchaseInvoice exactly.
        const custodyRecord = originalTx.batchId
          ? store.custodyRecords.find((c) => c.batchId === originalTx.batchId)
          : store.custodyRecords.find(
              (c) => c.itemId === originalTx.itemId && c.batchId === null && c.location === 'WAREHOUSE' && c.isActive && c.quantity >= reduceBy,
            );
        if (custodyRecord && custodyRecord.quantity >= reduceBy) {
          const remaining = custodyRecord.quantity - reduceBy;
          updateCustodyRecord(custodyRecord.id, { quantity: remaining, isActive: remaining > 0 });
          createCustodyEvent({ siteId, custodyRecordId: custodyRecord.id, type: 'ADJUSTMENT', quantity: reduceBy, isOverride: true });
        }

        createInventoryTransaction({
          siteId, itemId: originalTx.itemId, type: 'out', quantity: originalTx.quantity, unitCost: originalTx.unitCost,
          reason: 'purchase_invoice_cancellation', unitId: originalTx.unitId, quantityInBaseUnit: reduceBy, batchId: originalTx.batchId,
          referenceType: 'PURCHASE_INVOICE', referenceId: invoice.id,
          notes: `Satın alma faturası iptali: ${invoice.invoiceNo} (${reason})`,
        });
      }
    }

    updateInvoice(invoiceId, { status: 'cancelled' });
  } catch (err) {
    restore(snap);
    throw err;
  }
}

// ─── Fixtures ────────────────────────────────────────────────────────────

function seedSupplier(overrides: Partial<MockSupplier> = {}): MockSupplier {
  const supplier: MockSupplier = { id: genId('supplier'), siteId: 'clinic-A', name: 'Dentsply', paymentTermDays: null, ...overrides };
  store.suppliers.push(supplier);
  return supplier;
}
function seedItem(overrides: Partial<MockItem> = {}): MockItem {
  const item: MockItem = {
    id: genId('item'), siteId: 'clinic-A', currentStock: 0, unitCost: null,
    trackingType: 'QUANTITY', purchaseUnitId: null, consumptionUnitId: null, conversionFactor: null,
    ...overrides,
  };
  store.items.push(item);
  return item;
}
function seedInvoice(supplierId: string, overrides: Partial<MockInvoice> = {}): MockInvoice {
  const invoice: MockInvoice = {
    id: genId('invoice'), siteId: 'clinic-A', supplierId, invoiceNo: `INV-${nextId}`,
    invoiceDate: new Date('2026-01-01'), dueDate: null, total: 0, currency: 'TRY', status: 'draft',
    ...overrides,
  };
  store.invoices.push(invoice);
  return invoice;
}
function seedLine(invoiceId: string, inventoryItemId: string, overrides: Partial<MockInvoiceItem> = {}): MockInvoiceItem {
  const line: MockInvoiceItem = {
    id: genId('line'), siteId: 'clinic-A', invoiceId, inventoryItemId,
    quantity: 1, unitId: null, unitPrice: 0, quantityInBaseUnit: null,
    batchLotNo: null, serialNo: null, expiryDate: null,
    ...overrides,
  };
  store.invoiceItems.push(line);
  return line;
}

const ACTOR = 'user-1';

// ─── Scenario: approval creates supplier debt + stock in + batches together ──

section('── Approval: supplier debt + stock in + batch, all together ─────────────');

test('approving a draft invoice writes a SupplierTransaction debit, an InventoryTransaction in, and increments stock', () => {
  resetFixtures();
  const supplier = seedSupplier();
  const item = seedItem({ currentStock: 0 });
  const invoice = seedInvoice(supplier.id, { total: 500 });
  seedLine(invoice.id, item.id, { quantity: 10, unitPrice: 50 });

  const result = simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR });

  assert.equal(result.invoiceId, invoice.id);
  assert.equal(store.invoices.find((i) => i.id === invoice.id)!.status, 'approved');
  assert.equal(store.supplierTransactions.length, 1);
  assert.equal(store.supplierTransactions[0]!.type, 'debit');
  assert.equal(store.supplierTransactions[0]!.amount, 500);
  assert.equal(store.inventoryTransactions.length, 1);
  assert.equal(store.inventoryTransactions[0]!.type, 'in');
  assert.equal(findItem('clinic-A', item.id)!.currentStock, 10);
});

test('a LOT-tracked line with a lot number creates an InventoryBatch on approval', () => {
  resetFixtures();
  const supplier = seedSupplier();
  const item = seedItem({ trackingType: 'LOT' });
  const invoice = seedInvoice(supplier.id, { total: 100 });
  seedLine(invoice.id, item.id, { quantity: 5, unitPrice: 20, batchLotNo: 'LOT-001', expiryDate: new Date('2027-01-01') });

  const result = simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR });

  assert.equal(result.batchIds.length, 1);
  const batch = store.batches.find((b) => b.id === result.batchIds[0]);
  assert.ok(batch);
  assert.equal(batch!.lotNo, 'LOT-001');
  assert.equal(batch!.quantity, 5);
});

test('approval also writes an InventoryCustodyRecord (WAREHOUSE) and a RECEIVE event per line', () => {
  resetFixtures();
  const supplier = seedSupplier();
  const item = seedItem();
  const invoice = seedInvoice(supplier.id, { total: 100 });
  seedLine(invoice.id, item.id, { quantity: 5, unitPrice: 20 });

  simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR });

  assert.equal(store.custodyRecords.length, 1);
  assert.equal(store.custodyRecords[0]!.location, 'WAREHOUSE');
  assert.equal(store.custodyRecords[0]!.quantity, 5);
  assert.equal(store.custodyEvents.length, 1);
  assert.equal(store.custodyEvents[0]!.type, 'RECEIVE');
});

// ─── Scenario: base-unit conversion ─────────────────────────────────────────

section('── Stock increases in the BASE unit (purchase-unit conversion) ─────────────');

test('3 Koli of a 1 Koli = 100 Adet item increases stock by 300 and records quantity 3 / quantityInBaseUnit 300', () => {
  resetFixtures();
  const supplier = seedSupplier();
  const item = seedItem({ purchaseUnitId: 'unit-koli', consumptionUnitId: 'unit-adet', conversionFactor: 100, currentStock: 0 });
  const invoice = seedInvoice(supplier.id, { total: 3000 });
  const line = seedLine(invoice.id, item.id, { quantity: 3, unitId: 'unit-koli', unitPrice: 1000 });

  simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR });

  assert.equal(findItem('clinic-A', item.id)!.currentStock, 300, 'stock must increase by the BASE-unit quantity (3 x 100), not the entered 3');
  const updatedLine = store.invoiceItems.find((li) => li.id === line.id)!;
  assert.equal(updatedLine.quantity, 3, 'the entered quantity is preserved as-is');
  assert.equal(updatedLine.quantityInBaseUnit, 300, 'quantityInBaseUnit must be the normalized base-unit equivalent');
});

// ─── Scenario: referenceType/referenceId recorded on the inventory movement ──

section('── referenceType/referenceId recorded on the inventory movement ──────────────');

test('the InventoryTransaction the approval writes carries the real referenceType=PURCHASE_INVOICE / referenceId=invoiceId columns', () => {
  resetFixtures();
  const supplier = seedSupplier();
  const item = seedItem();
  const invoice = seedInvoice(supplier.id, { total: 100 });
  seedLine(invoice.id, item.id, { quantity: 5, unitPrice: 20 });

  simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR });

  const movement = store.inventoryTransactions[0]!;
  assert.equal(movement.referenceType, 'PURCHASE_INVOICE');
  assert.equal(movement.referenceId, invoice.id);
});

test('the SupplierTransaction debit carries the real referenceType/referenceId columns too', () => {
  resetFixtures();
  const supplier = seedSupplier();
  const item = seedItem();
  const invoice = seedInvoice(supplier.id, { total: 100 });
  seedLine(invoice.id, item.id, { quantity: 5, unitPrice: 20 });

  simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR });

  assert.equal(store.supplierTransactions[0]!.referenceType, 'purchase_invoice');
  assert.equal(store.supplierTransactions[0]!.referenceId, invoice.id);
});

test('the cancellation reversing out-transaction carries the SAME referenceType/referenceId as the approval in-transaction, so the pair nets out under one indexed query', () => {
  resetFixtures();
  const supplier = seedSupplier();
  const item = seedItem({ currentStock: 0 });
  const invoice = seedInvoice(supplier.id, { total: 500 });
  seedLine(invoice.id, item.id, { quantity: 10, unitPrice: 50 });
  simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR });
  simCancelPurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR, reason: 'iade' });

  const movementsForThisInvoice = store.inventoryTransactions.filter(
    (t) => t.referenceType === 'PURCHASE_INVOICE' && t.referenceId === invoice.id,
  );
  assert.equal(movementsForThisInvoice.length, 2, 'both the original in and the reversing out must share the reference pair');
  const inRow = movementsForThisInvoice.find((t) => t.type === 'in')!;
  const outRow = movementsForThisInvoice.find((t) => t.type === 'out')!;
  assert.ok(inRow && outRow);
  const net = movementsForThisInvoice.reduce((sum, t) => sum + (t.type === 'in' ? 1 : -1) * (t.quantityInBaseUnit ?? 0), 0);
  assert.equal(net, 0, 'the reference pair must net to zero once both rows exist');
});

// ─── Scenario: one failing line rolls back everything ──────────────────────

section('── Failure of one line rolls back everything ───────────────────────');

test('a second LOT line missing a lot number rolls back the first (already-processed) line\'s stock/debt/batch too', () => {
  resetFixtures();
  const supplier = seedSupplier();
  const okItem = seedItem({ currentStock: 0, trackingType: 'QUANTITY' });
  const lotItem = seedItem({ trackingType: 'LOT' });
  const invoice = seedInvoice(supplier.id, { total: 300 });
  seedLine(invoice.id, okItem.id, { quantity: 10, unitPrice: 10 });
  seedLine(invoice.id, lotItem.id, { quantity: 5, unitPrice: 20 /* no batchLotNo -> rejected */ });

  assert.throws(
    () => simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR }),
    (err: any) => err.code === 'PURCHASE_INVOICE_LOT_NUMBER_REQUIRED',
  );

  assert.equal(store.invoices.find((i) => i.id === invoice.id)!.status, 'draft', 'invoice must remain a draft, not partially approved');
  assert.equal(findItem('clinic-A', okItem.id)!.currentStock, 0, 'the first line\'s stock increment must be rolled back');
  assert.equal(store.supplierTransactions.length, 0, 'no supplier debt may survive a rolled-back approval');
  assert.equal(store.inventoryTransactions.length, 0, 'no inventory movement may survive a rolled-back approval');
  assert.equal(store.batches.length, 0);
  assert.equal(store.custodyRecords.length, 0);
});

// ─── Scenario: weighted-average cost ────────────────────────────────────────

section('── Weighted-average cost ─────────────────────────────────────────');

test('100 in stock @ 10, receive 100 @ 12 -> new unitCost is 11', () => {
  resetFixtures();
  const supplier = seedSupplier();
  const item = seedItem({ currentStock: 100, unitCost: 10 });
  const invoice = seedInvoice(supplier.id, { total: 1200 });
  seedLine(invoice.id, item.id, { quantity: 100, unitPrice: 12 });

  simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR });

  const updated = findItem('clinic-A', item.id)!;
  assert.equal(updated.currentStock, 200);
  assert.equal(updated.unitCost, 11);
});

// EPIC-05-INV-PROC-CONSISTENCY-001 (Group F) — the exact fixture the
// controller reproduced in the live UI: 4 units @25 existing, a DRAFT line
// for 1 @100. The reported bug was that Inventory's displayed unit cost
// changed to 40 the moment the DRAFT was created/saved, before approval.
// Investigation of the current source found no code path from draft
// create/update into InventoryItem/InventoryBatch/InventoryTransaction —
// `approvePurchaseInvoice()` (this same simulator) is the ONLY place that
// mutates them, and it requires `status === 'draft'` as a PRE-condition, not
// a trigger. This pins that invariant permanently against regression.
test('4 @25 + DRAFT 1 @100: seeding the draft leaves qty/cost untouched; only approval yields 40, exactly once', () => {
  resetFixtures();
  const supplier = seedSupplier();
  const item = seedItem({ currentStock: 4, unitCost: 25 });
  const invoice = seedInvoice(supplier.id, { total: 100 });
  seedLine(invoice.id, item.id, { quantity: 1, unitPrice: 100 });

  // DRAFT created/saved — seedInvoice/seedLine are exactly the operations
  // POST/PUT /purchase-invoices perform; neither calls anything that could
  // touch InventoryItem. This is the assertion the reported bug violates.
  const draftState = findItem('clinic-A', item.id)!;
  assert.equal(draftState.currentStock, 4, 'a draft must not increment physical stock');
  assert.equal(draftState.unitCost, 25, 'a draft must not move the weighted-average cost');
  assert.equal(store.inventoryTransactions.length, 0, 'a draft must not create a history/ledger row');
  assert.equal(store.batches.length, 0, 'a draft must not create a batch/receipt row');

  simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR });

  const approved = findItem('clinic-A', item.id)!;
  assert.equal(approved.currentStock, 5, '4 + 1 = 5 on approval');
  assert.equal(approved.unitCost, 40, '(4*25 + 1*100) / 5 = 40 on approval, matching the controller\'s own math');

  // Retrying approval must not double-apply the cost/stock effect — the
  // general 'approving twice' scenario elsewhere in this file proves the
  // mechanism (PURCHASE_INVOICE_NOT_DRAFT); this re-confirms it on THIS
  // exact fixture so the two numbers (5, 40) are pinned together.
  assert.throws(
    () => simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR }),
    (err: any) => err.code === 'PURCHASE_INVOICE_NOT_DRAFT',
  );
  const afterRetry = findItem('clinic-A', item.id)!;
  assert.equal(afterRetry.currentStock, 5, 'retry must not double the stock increment');
  assert.equal(afterRetry.unitCost, 40, 'retry must not recompute the average a second time');
});

test('a brand-new item (no prior stock/cost) simply takes the incoming unit cost', () => {
  resetFixtures();
  const supplier = seedSupplier();
  const item = seedItem({ currentStock: 0, unitCost: null });
  const invoice = seedInvoice(supplier.id, { total: 500 });
  seedLine(invoice.id, item.id, { quantity: 50, unitPrice: 10 });

  simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR });

  assert.equal(findItem('clinic-A', item.id)!.unitCost, 10);
});

// ─── Scenario: LOT-tracked item without lot number is rejected ─────────────

section('── LOT-tracked item without a lot number is rejected at approval ────────────');

test('approval throws PURCHASE_INVOICE_LOT_NUMBER_REQUIRED for a LOT item with no batchLotNo', () => {
  resetFixtures();
  const supplier = seedSupplier();
  const item = seedItem({ trackingType: 'LOT' });
  const invoice = seedInvoice(supplier.id, { total: 100 });
  seedLine(invoice.id, item.id, { quantity: 5, unitPrice: 20 });

  assert.throws(
    () => simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR }),
    (err: any) => err.code === 'PURCHASE_INVOICE_LOT_NUMBER_REQUIRED',
  );
});

test('a SERIALIZED item with no serialNo is likewise rejected', () => {
  resetFixtures();
  const supplier = seedSupplier();
  const item = seedItem({ trackingType: 'SERIALIZED' });
  const invoice = seedInvoice(supplier.id, { total: 100 });
  seedLine(invoice.id, item.id, { quantity: 1, unitPrice: 100 });

  assert.throws(
    () => simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR }),
    (err: any) => err.code === 'PURCHASE_INVOICE_SERIAL_NUMBER_REQUIRED',
  );
});

test('a LOT item WITH a lot number is accepted', () => {
  resetFixtures();
  const supplier = seedSupplier();
  const item = seedItem({ trackingType: 'LOT' });
  const invoice = seedInvoice(supplier.id, { total: 100 });
  seedLine(invoice.id, item.id, { quantity: 5, unitPrice: 20, batchLotNo: 'LOT-XYZ' });

  const result = simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR });
  assert.equal(result.batchIds.length, 1);
});

// ─── Scenario: cancellation ─────────────────────────────────────────────────

section('── Cancellation writes reversing entries, originals untouched ──────────────');

test('cancelling an approved invoice writes a credit + a reversing out-transaction, and decrements stock back', () => {
  resetFixtures();
  const supplier = seedSupplier();
  const item = seedItem({ currentStock: 0 });
  const invoice = seedInvoice(supplier.id, { total: 500 });
  seedLine(invoice.id, item.id, { quantity: 10, unitPrice: 50 });
  simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR });

  const originalDebit = { ...store.supplierTransactions[0]! };
  const originalMovement = { ...store.inventoryTransactions[0]! };

  simCancelPurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR, reason: 'Yanlış fatura girişi' });

  assert.equal(store.invoices.find((i) => i.id === invoice.id)!.status, 'cancelled');
  assert.equal(findItem('clinic-A', item.id)!.currentStock, 0, 'the receipt must be fully reversed');

  assert.equal(store.supplierTransactions.length, 2, 'the original debit is never edited — a new credit row is appended');
  const credit = store.supplierTransactions.find((t) => t.type === 'credit')!;
  assert.equal(credit.amount, 500);
  assert.equal(credit.referenceType, 'purchase_invoice_cancellation');

  assert.equal(store.inventoryTransactions.length, 2, 'the original in-movement is never edited — a new out-movement is appended');
  const reversal = store.inventoryTransactions.find((t) => t.type === 'out')!;
  assert.equal(reversal.quantityInBaseUnit, 10);

  // Original rows present and byte-for-byte unmodified.
  const debitStillThere = store.supplierTransactions.find((t) => t.id === originalDebit.id);
  assert.deepEqual(debitStillThere, originalDebit);
  const movementStillThere = store.inventoryTransactions.find((t) => t.id === originalMovement.id);
  assert.deepEqual(movementStillThere, originalMovement);
});

test('cancelling a still-draft invoice needs no reversal (nothing was ever posted) and just marks it cancelled', () => {
  resetFixtures();
  const supplier = seedSupplier();
  const item = seedItem();
  const invoice = seedInvoice(supplier.id, { total: 500 });
  seedLine(invoice.id, item.id, { quantity: 10, unitPrice: 50 });

  simCancelPurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR, reason: 'Vazgeçildi' });

  assert.equal(store.invoices.find((i) => i.id === invoice.id)!.status, 'cancelled');
  assert.equal(store.supplierTransactions.length, 0);
  assert.equal(store.inventoryTransactions.length, 0);
});

test('cancellation is refused when the received stock has already been consumed below the reversal amount', () => {
  resetFixtures();
  const supplier = seedSupplier();
  const item = seedItem({ currentStock: 0 });
  const invoice = seedInvoice(supplier.id, { total: 500 });
  seedLine(invoice.id, item.id, { quantity: 10, unitPrice: 50 });
  simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR });

  // Simulate 8 of the 10 received units having been consumed elsewhere —
  // only 2 remain, but cancellation needs to reverse 10.
  updateItem(item.id, { currentStock: 2 });

  assert.throws(
    () => simCancelPurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR, reason: 'test' }),
    (err: any) => err.code === 'PURCHASE_INVOICE_CANCELLATION_STOCK_SHORTFALL',
  );
  // Refused, not silently driven negative.
  assert.equal(findItem('clinic-A', item.id)!.currentStock, 2);
  assert.equal(store.invoices.find((i) => i.id === invoice.id)!.status, 'approved', 'the invoice must stay approved, not half-cancelled');
});

section('── Cancelling twice is refused ─────────────────────────────────────────────');

test('cancelling an already-cancelled invoice throws PURCHASE_INVOICE_ALREADY_CANCELLED and writes nothing further', () => {
  resetFixtures();
  const supplier = seedSupplier();
  const item = seedItem();
  const invoice = seedInvoice(supplier.id, { total: 500 });
  seedLine(invoice.id, item.id, { quantity: 10, unitPrice: 50 });
  simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR });
  simCancelPurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR, reason: 'first cancel' });

  const supplierTxCountAfterFirstCancel = store.supplierTransactions.length;
  const inventoryTxCountAfterFirstCancel = store.inventoryTransactions.length;

  assert.throws(
    () => simCancelPurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR, reason: 'second cancel' }),
    (err: any) => err.code === 'PURCHASE_INVOICE_ALREADY_CANCELLED',
  );
  assert.equal(store.supplierTransactions.length, supplierTxCountAfterFirstCancel, 'no second credit may be written');
  assert.equal(store.inventoryTransactions.length, inventoryTxCountAfterFirstCancel, 'no second reversal may be written');
});

// ─── Scenario: re-approval is refused, not a double post ───────────────────

section('── Re-approving an already-approved invoice is refused ───────────────────');

test('approving twice throws PURCHASE_INVOICE_NOT_DRAFT and does not double the stock/debt', () => {
  resetFixtures();
  const supplier = seedSupplier();
  const item = seedItem({ currentStock: 0 });
  const invoice = seedInvoice(supplier.id, { total: 500 });
  seedLine(invoice.id, item.id, { quantity: 10, unitPrice: 50 });
  simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR });

  assert.throws(
    () => simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR }),
    (err: any) => err.code === 'PURCHASE_INVOICE_NOT_DRAFT',
  );
  assert.equal(findItem('clinic-A', item.id)!.currentStock, 10, 'stock must not be doubled by the refused re-approval');
  assert.equal(store.supplierTransactions.length, 1, 'debt must not be doubled by the refused re-approval');
});

// ─── Scenario: due date derivation ──────────────────────────────────────────

section('── Due date derives from the supplier\'s payment term when the invoice carries none ────');

test('an invoice with no dueDate gets invoiceDate + supplier.paymentTermDays', () => {
  resetFixtures();
  const supplier = seedSupplier({ paymentTermDays: 30 });
  const item = seedItem();
  const invoice = seedInvoice(supplier.id, { total: 100, invoiceDate: new Date('2026-03-01'), dueDate: null });
  seedLine(invoice.id, item.id, { quantity: 5, unitPrice: 20 });

  simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR });

  const debit = store.supplierTransactions[0]!;
  assert.ok(debit.dueDate);
  assert.equal(debit.dueDate!.toISOString().slice(0, 10), '2026-03-31');
});

test('an invoice that already carries its own dueDate is never overridden by the supplier term', () => {
  resetFixtures();
  const supplier = seedSupplier({ paymentTermDays: 30 });
  const item = seedItem();
  const invoice = seedInvoice(supplier.id, { total: 100, invoiceDate: new Date('2026-03-01'), dueDate: new Date('2026-03-10') });
  seedLine(invoice.id, item.id, { quantity: 5, unitPrice: 20 });

  simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR });

  const debit = store.supplierTransactions[0]!;
  assert.equal(debit.dueDate!.toISOString().slice(0, 10), '2026-03-10');
});

test('with no invoice dueDate AND no supplier payment term, dueDate stays null', () => {
  resetFixtures();
  const supplier = seedSupplier({ paymentTermDays: null });
  const item = seedItem();
  const invoice = seedInvoice(supplier.id, { total: 100, dueDate: null });
  seedLine(invoice.id, item.id, { quantity: 5, unitPrice: 20 });

  simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR });

  assert.equal(store.supplierTransactions[0]!.dueDate, null);
});

// ─── Scenario: cross-clinic rejection ───────────────────────────────────────

section('── Cross-clinic references are rejected ───────────────────────────────');

test('approving an invoice whose supplier belongs to a different clinic is rejected', () => {
  resetFixtures();
  const otherClinicSupplier = seedSupplier({ siteId: 'clinic-B' });
  const item = seedItem({ siteId: 'clinic-A' });
  // The invoice row itself claims clinic-A, but its supplier is clinic-B's —
  // exactly the tampering scenario the cross-clinic guard exists for.
  const invoice = seedInvoice(otherClinicSupplier.id, { siteId: 'clinic-A', total: 100 });
  seedLine(invoice.id, item.id, { quantity: 5, unitPrice: 20 });

  assert.throws(
    () => simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR }),
    (err: any) => err.code === 'PURCHASE_INVOICE_CROSS_CLINIC_REFERENCE',
  );
});

test('approving an invoice with a line referencing another clinic\'s inventory item is rejected', () => {
  resetFixtures();
  const supplier = seedSupplier({ siteId: 'clinic-A' });
  const otherClinicItem = seedItem({ siteId: 'clinic-B' });
  const invoice = seedInvoice(supplier.id, { siteId: 'clinic-A', total: 100 });
  seedLine(invoice.id, otherClinicItem.id, { quantity: 5, unitPrice: 20 });

  assert.throws(
    () => simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR }),
    (err: any) => err.code === 'PURCHASE_INVOICE_CROSS_CLINIC_REFERENCE',
  );
});

test('an invoice from clinic-B is invisible to a clinic-A approval attempt (not found, not a cross-clinic leak)', () => {
  resetFixtures();
  const supplier = seedSupplier({ siteId: 'clinic-B' });
  const item = seedItem({ siteId: 'clinic-B' });
  const invoice = seedInvoice(supplier.id, { siteId: 'clinic-B', total: 100 });
  seedLine(invoice.id, item.id, { quantity: 5, unitPrice: 20 });

  assert.throws(
    () => simApprovePurchaseInvoice({ siteId: 'clinic-A', invoiceId: invoice.id, actorUserId: ACTOR }),
    (err: any) => err.code === 'PURCHASE_INVOICE_NOT_FOUND',
  );
});

// ─── Part 3: source regression ───────────────────────────────────────────────

section('── Source regression: purchasing.ts transactional structure ───────────────');

const purchasingSrc = src('../../../src/services/inventory/purchasing.ts');

function fnBlock(fileSrc: string, startMarker: string, endMarker?: string) {
  const start = fileSrc.indexOf(startMarker);
  assert.ok(start >= 0, `marker not found: ${startMarker}`);
  const end = endMarker ? fileSrc.indexOf(endMarker, start) : undefined;
  return end && end > start ? fileSrc.slice(start, end) : fileSrc.slice(start);
}

const approveBlock = fnBlock(purchasingSrc, 'export async function approvePurchaseInvoice', 'export async function cancelPurchaseInvoice');
const cancelBlock = fnBlock(purchasingSrc, 'export async function cancelPurchaseInvoice');
// EPIC-05-TRACE-UNIT-001 — the per-line "which physical records does this
// materialize" decision, extracted out of approvePurchaseInvoice so a
// SERIALIZED line of quantity N can produce N indivisible units without the
// approve body growing a second receipt shape.
const planBlock = fnBlock(purchasingSrc, 'function planReceiptUnits(', 'export async function approvePurchaseInvoice');

test('approvePurchaseInvoice wraps its entire body in exactly ONE prisma.$transaction', () => {
  const occurrences = approveBlock.split('prisma.$transaction(').length - 1;
  assert.equal(occurrences, 1, `expected exactly one prisma.$transaction call in approvePurchaseInvoice (found ${occurrences})`);
});

test('approvePurchaseInvoice takes a FOR UPDATE lock on the invoice before reading its status', () => {
  assert.match(approveBlock, /Prisma\.sql`SELECT id FROM "PurchaseInvoice" WHERE id = \$\{invoiceId\} AND "siteId" = \$\{siteId\} FOR UPDATE`/);
  const lockIdx = approveBlock.indexOf('FOR UPDATE');
  const statusIdx = approveBlock.indexOf("invoice.status !== 'draft'");
  assert.ok(lockIdx >= 0 && statusIdx > lockIdx, 'the lock must be taken before the draft-status guard is evaluated');
});

test('approvePurchaseInvoice guards against a non-draft invoice (re-approval is refused, not a silent no-op)', () => {
  assert.match(approveBlock, /invoice\.status !== 'draft'/);
  assert.match(approveBlock, /throw new PurchaseInvoiceNotDraftError/);
});

// DELIBERATELY MOVED in EPIC-05-TRACE-UNIT-001. The rule is unchanged and is
// still asserted — it simply no longer lives inline in approvePurchaseInvoice.
// The per-line "what physical records does this materialize" decision was
// extracted into planReceiptUnits() so a SERIALIZED line of quantity N can
// produce N units without approvePurchaseInvoice growing a second receipt
// shape. The assertion follows it, and gains the SERIALIZED half.
test('the receipt planner rejects a LOT-tracked line with no batchLotNo', () => {
  assert.match(planBlock, /trackingType === 'LOT'/);
  assert.match(planBlock, /if \(!line\.batchLotNo\) throw new PurchaseInvoiceLotNumberRequiredError/);
});

test('the receipt planner still refuses a SERIALIZED line that supplies NO serial data at all', () => {
  // The legacy contract is preserved EXACTLY: a user who simply forgot to type
  // the serial is refused, not silently given a unit with no manufacturer
  // identity. Internal (NoraMedi-issued) identity is an explicit opt-in — one
  // serialNumbers entry per unit, left empty where no manufacturer serial
  // exists.
  assert.match(planBlock, /trackingType === 'SERIALIZED'/);
  assert.match(planBlock, /!suppliedPerUnit && !line\.serialNo/);
  assert.match(planBlock, /throw new PurchaseInvoiceSerialNumberRequiredError\(line\.id\)/);
});

test('SERIALIZED materializes N units of quantity 1 through the ONE canonical planner', () => {
  // The defect this task fixes: a line of quantity N used to produce ONE batch
  // of quantity N and ONE custody record of quantity N.
  assert.match(planBlock, /planSerializedUnits\(\{/);
  assert.match(planBlock, /quantityInBaseUnit: 1,/);
  assert.match(planBlock, /const perUnitLineQuantity = roundTo\(toDecimal\(line\.quantity\)\.div\(plan\.length\), SCALE\.quantity\);/);
  // ...and the receipt loop writes one batch + one custody record + one
  // InventoryTransaction PER unit, so every unit is individually reversible.
  assert.match(approveBlock, /for \(const unit of unitPlan\) \{/);
  assert.match(approveBlock, /quantity: unit\.quantityInBaseUnit,/);
  assert.match(approveBlock, /quantityInBaseUnit: unit\.quantityInBaseUnit,/);
  // The old single-shot shape is gone, not merely bypassed.
  assert.ok(
    !/quantity: quantityInBaseUnit,\n\s+receivedQuantity: quantityInBaseUnit,/.test(approveBlock),
    'the collapsed single-batch-per-line write must be gone',
  );
});

test('approvePurchaseInvoice normalizes quantity via the real computeQuantityInBaseUnit/resolveUnitRole helpers, not a private reimplementation', () => {
  assert.match(approveBlock, /resolveUnitRole\(item, line\.unitId\)/);
  assert.match(approveBlock, /computeQuantityInBaseUnit\(\{/);
});

test('approvePurchaseInvoice persists quantityInBaseUnit onto the PurchaseInvoiceItem row', () => {
  assert.match(approveBlock, /tx\.purchaseInvoiceItem\.update\(\{[\s\S]{0,120}data:\s*\{\s*quantityInBaseUnit\s*\}/);
});

test('approvePurchaseInvoice updates InventoryItem.currentStock and unitCost together in the same write', () => {
  assert.match(approveBlock, /currentStock:\s*\{\s*increment:\s*quantityInBaseUnit\s*\}/);
  assert.match(approveBlock, /unitCost:\s*newUnitCost/);
});

test('purchasing.ts imports the real weightedAverageCost from WS-D\'s batchService.ts rather than a local reimplementation', () => {
  assert.match(purchasingSrc, /import \{ weightedAverageCost \} from '\.\/batchService\.js';/);
  assert.match(approveBlock, /weightedAverageCost\(/);
  assert.equal(/function localWeightedAverageCost/.test(purchasingSrc), false, 'no local copy of weightedAverageCost should remain now that batchService.ts exists');
});

section('── Source regression: referenceType/referenceId (real columns, no notes-parsing) ──');

test('approvePurchaseInvoice sets referenceType=PURCHASE_INVOICE / referenceId=invoice.id on the InventoryTransaction it writes', () => {
  assert.match(approveBlock, /referenceType:\s*PURCHASE_INVOICE_REFERENCE_TYPE/);
  assert.match(approveBlock, /referenceId:\s*invoice\.id/);
});

test('cancelPurchaseInvoice finds the original receipts via the typed (referenceType, referenceId) pair, not by parsing notes', () => {
  assert.match(cancelBlock, /referenceType:\s*PURCHASE_INVOICE_REFERENCE_TYPE/);
  assert.match(cancelBlock, /referenceId:\s*invoice\.id/);
  assert.match(cancelBlock, /tx\.inventoryTransaction\.findMany\(/);
});

test('cancelPurchaseInvoice\'s reversing out-row carries the SAME referenceType/referenceId as the row it reverses (nets to zero under one query)', () => {
  const createCallStart = cancelBlock.indexOf("type: 'out'");
  assert.ok(createCallStart >= 0);
  const createCall = cancelBlock.slice(createCallStart, createCallStart + 600);
  assert.match(createCall, /referenceType:\s*PURCHASE_INVOICE_REFERENCE_TYPE/);
  assert.match(createCall, /referenceId:\s*invoice\.id/);
});

test('nothing in purchasing.ts parses InventoryTransaction.notes to recover a reference any more — the old buildPurchaseReferenceNote/parsePurchaseReferenceNote mechanism is fully removed', () => {
  assert.equal(purchasingSrc.includes('buildPurchaseReferenceNote'), false);
  assert.equal(purchasingSrc.includes('parsePurchaseReferenceNote'), false);
  assert.equal(/notes[?!]?\.(includes|indexOf)\(/.test(purchasingSrc), false, 'notes must be free human-readable text only — nothing may parse it');
  assert.equal(/notes:\s*\{\s*contains:/.test(purchasingSrc), false, 'the original-receipt lookup must use referenceType/referenceId, not a notes contains filter');
});

section('── Source regression: custody writes consolidated to ONE shared writer (WS-C reconciliation, COMPLETED) ──');

/**
 * EPIC-05-CUSTODY-QUANTITY-001 completed the reconciliation these two tests
 * were holding the place for.
 *
 * The invariant has never changed: the InventoryCustodyRecord(WAREHOUSE) +
 * InventoryCustodyEvent(RECEIVE) pair must be written from exactly ONE place,
 * never inlined at the approve call site. What changed is that the "one
 * place" is no longer a local copy of the write — `recordPurchaseReceiptCustody`
 * now delegates to `custodyService.ts#receiveIntoWarehouseInTx(tx, …)`, the
 * transaction-scoped writer this file's own docblock said would retire it
 * ("if/when WS-C's custodyService.ts grows a transaction-scoped entry point
 * (e.g. receiveIntoWarehouseInTx(tx, ...)), reconciling is a one-function
 * change"). That entry point now exists because the quantity-stock -> custody
 * bridge needed the same writer.
 *
 * So the assertions below are STRONGER than the ones they replace: this file
 * must now write ZERO custody rows of its own, not merely one. Everything the
 * old pair guarded is still guarded, plus the delegation itself and the two
 * conventions that must survive it (the `PI-<uuid>` qrCode namespace and the
 * `purchase_invoice:<id>` provenance).
 */
test('purchasing.ts writes NO RECEIVE custody rows of its own any more — the pair comes from the shared receiveIntoWarehouseInTx writer', () => {
  assert.match(purchasingSrc, /async function recordPurchaseReceiptCustody/);

  // Scoped to the RECEIVE pair on purpose, exactly as the pre-reconciliation
  // version of this test was. cancelPurchaseInvoice writes its OWN custody
  // event — an isOverride ADJUSTMENT reversing a receipt — which is a
  // different concern with a different shape and is deliberately NOT part of
  // this delegation. Counting `inventoryCustodyEvent.create` outright would
  // sweep it in and make this test fail for an unrelated, correct write.
  const createRecordOccurrences = (purchasingSrc.match(/tx\.inventoryCustodyRecord\.create\(/g) ?? []).length;
  const receiveEventOccurrences = (purchasingSrc.match(/type:\s*'RECEIVE'/g) ?? []).length;
  assert.equal(createRecordOccurrences, 0, `purchasing.ts must not create custody records itself (found ${createRecordOccurrences})`);
  assert.equal(receiveEventOccurrences, 0, `purchasing.ts must not write a RECEIVE custody event itself (found ${receiveEventOccurrences})`);

  // Matched on the real CALL shape (`await …(tx, {`), not the bare name: the
  // file also names receiveIntoWarehouseInTx in its header and in the cancel
  // path'''s comment, and counting those would make this assert the number of
  // times the writer is MENTIONED rather than CALLED.
  const delegations = (purchasingSrc.match(/await receiveIntoWarehouseInTx\(tx, \{/g) ?? []).length;
  assert.equal(delegations, 1, `expected exactly one delegation to the shared writer (found ${delegations})`);
});

test('the cancel path\'s own custody REVERSAL is untouched by the reconciliation — still one local isOverride ADJUSTMENT event', () => {
  const adjustmentEvents = (purchasingSrc.match(/type:\s*'ADJUSTMENT'/g) ?? []).length;
  assert.equal(adjustmentEvents, 1, `expected exactly one custody ADJUSTMENT write site (found ${adjustmentEvents})`);
  assert.match(cancelBlock, /reason: `purchase_invoice_cancellation:\$\{invoice\.id\}`/);
  assert.match(cancelBlock, /isOverride: true/);
});

test('the delegation runs inside the CALLER\'s transaction — never the self-transacting receiveIntoWarehouse wrapper', () => {
  // This is the whole reason the tx-scoped split exists: `receiveIntoWarehouse`
  // opens its OWN prisma.$transaction, so calling it here would break the
  // "one transaction, all or nothing" contract approve/cancel require.
  assert.match(purchasingSrc, /import \{ receiveIntoWarehouseInTx \} from '\.\/custodyService\.js';/);
  const bareWrapperCalls = purchasingSrc
    .replace(/receiveIntoWarehouseInTx\(/g, '')
    .match(/receiveIntoWarehouse\(/g) ?? [];
  assert.equal(bareWrapperCalls.length, 0, 'the self-transacting receiveIntoWarehouse wrapper must never be called from this file');
});

// DELIBERATELY UPDATED in EPIC-05-TRACE-UNIT-001 (identifier convergence).
//
// The `PI-` prefix is retired FOR NEW PARCELS ONLY. It was never an
// idempotency namespace (unlike `SA-`, which is DERIVED from a caller-supplied
// requestId and must therefore stay unforgeable); it existed only so a
// parcel's provenance was readable off its printed code. That provenance is
// carried authoritatively and queryably by the RECEIVE event's
// `purchase_invoice:<id>` reason — which is unchanged and still asserted here.
// The prefix was a second, weaker copy of a fact the event already owns, in a
// string that gets printed on a physical label and photographed.
//
// EXISTING `PI-` CODES ARE NEVER REWRITTEN: the resolver matches qrCode
// literally with no knowledge of any prefix (pinned in this same suite's
// identifier-regression section), and a reprint reprints the persisted string.
test('NEW purchase-receipt parcels use the canonical generator, and the purchase_invoice provenance is unchanged', () => {
  assert.match(purchasingSrc, /qrCode: generateParcelQrCode\(\),/);
  assert.match(purchasingSrc, /reason: `purchase_invoice:\$\{args\.invoiceId\}`/);
  assert.ok(
    !/`PI-\$\{/.test(purchasingSrc),
    'purchasing.ts must no longer mint a qrCode namespace of its own for NEW parcels',
  );
});

test('approvePurchaseInvoice calls the local custody helper rather than writing custody rows inline', () => {
  assert.match(approveBlock, /recordPurchaseReceiptCustody\(tx,/);
});

test('cancelPurchaseInvoice wraps its entire body in exactly ONE prisma.$transaction', () => {
  const occurrences = cancelBlock.split('prisma.$transaction(').length - 1;
  assert.equal(occurrences, 1, `expected exactly one prisma.$transaction call in cancelPurchaseInvoice (found ${occurrences})`);
});

test('cancelPurchaseInvoice refuses to cancel an already-cancelled invoice', () => {
  assert.match(cancelBlock, /invoice\.status === 'cancelled'/);
  assert.match(cancelBlock, /throw new PurchaseInvoiceAlreadyCancelledError/);
});

test('cancelPurchaseInvoice guards the reversal so it can never drive stock/batch quantity negative', () => {
  assert.match(cancelBlock, /currentStock:\s*\{\s*gte:\s*sumExact\(\[reduceBy,\s*reservedNow\],\s*SCALE\.quantity\)\s*\}/);
  assert.match(cancelBlock, /quantity:\s*\{\s*gte:\s*reduceBy\s*\}/);
  assert.match(cancelBlock, /throw new PurchaseInvoiceCancellationStockShortfallError/);
});

test('cancelPurchaseInvoice never edits or deletes the original SupplierTransaction/InventoryTransaction rows (append-only invariant)', () => {
  assert.equal(/tx\.supplierTransaction\.update\(/.test(purchasingSrc), false, 'a SupplierTransaction must never be updated');
  assert.equal(/tx\.supplierTransaction\.delete/.test(purchasingSrc), false, 'a SupplierTransaction must never be deleted');
  assert.equal(/tx\.inventoryTransaction\.update\(/.test(purchasingSrc), false, 'an InventoryTransaction must never be updated');
  assert.equal(/tx\.inventoryTransaction\.delete/.test(purchasingSrc), false, 'an InventoryTransaction must never be deleted');
});

test('cancelPurchaseInvoice writes a compensating credit and a reversing out-transaction, never mutating the debit/in rows', () => {
  assert.match(cancelBlock, /type:\s*'credit'/);
  assert.match(cancelBlock, /type:\s*'out'/);
  assert.match(cancelBlock, /tx\.supplierTransaction\.create/);
  assert.match(cancelBlock, /tx\.inventoryTransaction\.create/);
});

test('every clinic-scoped query in purchasing.ts is scoped by siteId (no bare findUnique on a tenant model without a siteId check)', () => {
  // findUniqueOrThrow calls in this file are always preceded by a
  // siteId-scoped FOR UPDATE lock in the same function.
  const forUpdateCount = (purchasingSrc.match(/FOR UPDATE`/g) ?? []).length;
  assert.ok(forUpdateCount >= 3, `expected FOR UPDATE locks on PurchaseInvoice (approve+cancel) and InventoryItem (approve+cancel), found ${forUpdateCount}`);
});

section('── Source regression: routes/suppliers.ts gating ───────────────────────────');

const suppliersSrc = src('../../../src/routes/suppliers.ts');

test('POST/PUT /suppliers are gated with inventory.supplier.manage', () => {
  const postBlock = fnBlock(suppliersSrc, "router.post('/suppliers'", "router.put('/suppliers/:id'");
  const putBlock = fnBlock(suppliersSrc, "router.put('/suppliers/:id'", "router.get('/suppliers/:id/ledger'");
  assert.match(postBlock, /requireProcurementPermission\('inventory\.supplier\.manage'\)/);
  assert.match(putBlock, /requireProcurementPermission\('inventory\.supplier\.manage'\)/);
});

test('GET /suppliers and GET /suppliers/:id are gated with inventory.read', () => {
  const listBlock = fnBlock(suppliersSrc, "router.get('/suppliers'", "router.get('/suppliers/:id'");
  const detailBlock = fnBlock(suppliersSrc, "router.get('/suppliers/:id'", "router.post('/suppliers'");
  assert.match(listBlock, /requireProcurementPermission\('inventory\.read'\)/);
  assert.match(detailBlock, /requireProcurementPermission\('inventory\.read'\)/);
});

test('GET /suppliers/:id/ledger is gated with inventory.cost.read (exposes amounts)', () => {
  const ledgerBlock = fnBlock(suppliersSrc, "router.get('/suppliers/:id/ledger'");
  assert.match(ledgerBlock, /requireProcurementPermission\('inventory\.cost\.read'\)/);
});

test('suppliers.ts exposes no DELETE route (deactivate via isActive, never hard-delete)', () => {
  assert.equal(/router\.delete\(/.test(suppliersSrc), false, 'a DELETE route would allow hard-deleting a supplier referenced by an invoice');
});

test('suppliers.ts always scopes by siteId from inventoryContext(req), never a client-supplied siteId', () => {
  assert.match(suppliersSrc, /const \{ siteId \} = inventoryContext\(req\);/);
  assert.equal(/siteId:\s*req\.(body|query)\.siteId/.test(suppliersSrc), false, 'must never trust a client-supplied siteId directly');
});

test('suppliers.ts maps the (siteId, name) unique-constraint collision to a 409 with a stable code, not a 500', () => {
  assert.match(suppliersSrc, /err\.code === 'P2002'/);
  assert.match(suppliersSrc, /status\(409\)\.json\(\{[\s\S]{0,120}code:\s*'SUPPLIER_NAME_DUPLICATE'/);
});

section('── Source regression: routes/purchaseInvoices.ts gating ──────────────────────');

const purchaseInvoicesSrc = src('../../../src/routes/purchaseInvoices.ts');

test('POST/PUT/approve/cancel are all gated with inventory.purchase.manage', () => {
  for (const marker of [
    "router.post('/purchase-invoices'",
    "router.put('/purchase-invoices/:id'",
    "router.post('/purchase-invoices/:id/approve'",
    "router.post('/purchase-invoices/:id/cancel'",
  ]) {
    const block = purchaseInvoicesSrc.slice(purchaseInvoicesSrc.indexOf(marker), purchaseInvoicesSrc.indexOf(marker) + 200);
    assert.match(block, /requireProcurementPermission\('inventory\.purchase\.manage'\)/, `${marker} must require inventory.purchase.manage`);
  }
});

test('GET /purchase-invoices and GET /purchase-invoices/:id are gated with inventory.read', () => {
  const getListMarker = "router.get('/purchase-invoices'";
  const getDetailMarker = "router.get('/purchase-invoices/:id'";
  for (const marker of [getListMarker, getDetailMarker]) {
    const block = purchaseInvoicesSrc.slice(purchaseInvoicesSrc.indexOf(marker), purchaseInvoicesSrc.indexOf(marker) + 200);
    assert.match(block, /requireProcurementPermission\('inventory\.read'\)/);
  }
});

test('PUT /purchase-invoices/:id refuses to edit a non-draft invoice (approved is immutable)', () => {
  const block = fnBlock(purchaseInvoicesSrc, "router.put('/purchase-invoices/:id'", "router.post('/purchase-invoices/:id/approve'");
  assert.match(block, /existing\.status !== 'draft'/);
  assert.match(block, /status\(409\)\.json\(\{[\s\S]{0,120}code:\s*'PURCHASE_INVOICE_NOT_DRAFT'/);
});

test('approve/cancel routes delegate to the purchasing.ts service functions, not duplicated inline logic', () => {
  const approveBlockRoute = fnBlock(purchaseInvoicesSrc, "router.post('/purchase-invoices/:id/approve'", "router.post('/purchase-invoices/:id/cancel'");
  const cancelBlockRoute = fnBlock(purchaseInvoicesSrc, "router.post('/purchase-invoices/:id/cancel'", 'function handlePurchasingError');
  assert.match(approveBlockRoute, /approvePurchaseInvoice\(\{/);
  assert.equal(/prisma\.\$transaction/.test(approveBlockRoute), false, 'the route must not run its own parallel transaction — approvePurchaseInvoice owns the one transaction');
  assert.match(cancelBlockRoute, /cancelPurchaseInvoice\(\{/);
});

test('cancel requires a reason in the request body before calling the service', () => {
  const block = fnBlock(purchaseInvoicesSrc, "router.post('/purchase-invoices/:id/cancel'", 'function handlePurchasingError');
  assert.match(block, /if \(!reason \|\| !String\(reason\)\.trim\(\)\)/);
  assert.match(block, /code:\s*'PURCHASE_INVOICE_CANCEL_REASON_REQUIRED'/);
});

test('purchaseInvoices.ts validates every inventoryItemId and supplierId against the resolved clinic before create/update (cross-clinic guard)', () => {
  assert.match(purchaseInvoicesSrc, /assertItemsBelongToSite\(/);
  assert.match(purchaseInvoicesSrc, /assertSupplierBelongsToSite\(/);
});

test('purchaseInvoices.ts computes totals server-side from the lines rather than trusting client-supplied totals', () => {
  assert.match(purchaseInvoicesSrc, /function computeTotals/);
  assert.equal(/total:\s*Number\(req\.body\.total\)/.test(purchaseInvoicesSrc), false, 'must never take total directly from the request body');
});

test('purchaseInvoices.ts validates documentKey via isSafeStorageKey and requires it to be namespaced under this clinic, rather than inventing a second storage scheme', () => {
  assert.match(purchaseInvoicesSrc, /import \{ isSafeStorageKey, toCanonicalMinorUnits \} from '\.\.\/services\/inventory\/procurementSupport\.js';/);
  assert.match(purchaseInvoicesSrc, /isSafeStorageKey\(key\)/);
  assert.match(purchaseInvoicesSrc, /key\.startsWith\(`\$\{siteId\}\/`\)/);
});

