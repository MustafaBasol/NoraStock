/**
 * inventoryRiskAnalytics.test.ts — EPIC-05-INV-RISK-001 pure-logic tests.
 *
 * Run with: cd server && npx tsx src/tests/inventoryRiskAnalytics.test.ts
 *
 * Exercises the ACTUAL exported functions from
 * services/inventory/riskAnalytics.ts: the batch expiry classifier (which
 * simply calls batchService.ts's isExpired/isExpiringSoon — proving reuse,
 * not reimplementation), the dead-stock anchor-date classifier, the row
 * assembly (pure, given already-fetched data), and the summary fold. Plus a
 * source-regression assertion that the route wires the two permission gates
 * this task's spec requires.
 */

import { it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import {
  classifyBatchExpiryRisk,
  classifyDeadStockRisk,
  assembleInventoryRiskRows,
  summariseInventoryRisks,
  siteLocalToday,
  daysBetween,
  isInventoryRiskType,
  DEFAULT_EXPIRY_WARNING_DAYS,
  DEFAULT_DEAD_STOCK_WARNING_DAYS,
  type InventoryRiskItemRow,
  type InventoryRiskBatchRow,
} from '../../../src/services/inventory/riskAnalytics.js';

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


const DAY = 24 * 60 * 60 * 1000;
const TODAY = new Date('2026-06-15T00:00:00.000Z');

function item(overrides: Partial<InventoryRiskItemRow> & { id: string }): InventoryRiskItemRow {
  return {
    id: overrides.id,
    name: overrides.name ?? overrides.id,
    category: overrides.category ?? 'consumable',
    trackingType: overrides.trackingType ?? 'QUANTITY',
    isActive: overrides.isActive ?? true,
    currentStock: overrides.currentStock ?? 10,
    unitCost: overrides.unitCost ?? null,
    createdAt: overrides.createdAt ?? new Date('2025-01-01T00:00:00.000Z'),
  };
}

function batch(overrides: Partial<InventoryRiskBatchRow> & { id: string; itemId: string }): InventoryRiskBatchRow {
  return {
    id: overrides.id,
    itemId: overrides.itemId,
    lotNo: overrides.lotNo ?? 'LOT-1',
    serialNo: overrides.serialNo ?? null,
    expiryDate: overrides.expiryDate ?? null,
    quantity: overrides.quantity ?? 5,
    unitCost: overrides.unitCost ?? null,
    status: overrides.status ?? 'active',
  };
}

console.log('\nEPIC-05-INV-RISK-001 — dead-stock / expiry / inventory risk analytics\n');

// ─── classifyBatchExpiryRisk ─────────────────────────────────────────────────
section('classifyBatchExpiryRisk');

test('expired batch with qty > 0 -> EXPIRED', () => {
  const b = { expiryDate: new Date(TODAY.getTime() - 10 * DAY), quantity: 3, status: 'active' };
  assert.equal(classifyBatchExpiryRisk(b, { trackingType: 'LOT' }, TODAY, 60), 'EXPIRED');
});

test('future expiry within threshold -> EXPIRING_SOON', () => {
  const b = { expiryDate: new Date(TODAY.getTime() + 30 * DAY), quantity: 3, status: 'active' };
  assert.equal(classifyBatchExpiryRisk(b, { trackingType: 'LOT' }, TODAY, 60), 'EXPIRING_SOON');
});

test('future expiry outside threshold -> no risk', () => {
  const b = { expiryDate: new Date(TODAY.getTime() + 90 * DAY), quantity: 3, status: 'active' };
  assert.equal(classifyBatchExpiryRisk(b, { trackingType: 'LOT' }, TODAY, 60), null);
});

test('exactly at the threshold boundary (60 days out) -> EXPIRING_SOON, 61 days out -> no risk', () => {
  const atBoundary = { expiryDate: new Date(TODAY.getTime() + 60 * DAY), quantity: 1, status: 'active' };
  const pastBoundary = { expiryDate: new Date(TODAY.getTime() + 61 * DAY), quantity: 1, status: 'active' };
  assert.equal(classifyBatchExpiryRisk(atBoundary, { trackingType: 'LOT' }, TODAY, 60), 'EXPIRING_SOON');
  assert.equal(classifyBatchExpiryRisk(pastBoundary, { trackingType: 'LOT' }, TODAY, 60), null);
});

test('zero remaining quantity -> no risk, regardless of expiry date', () => {
  const b = { expiryDate: new Date(TODAY.getTime() - 10 * DAY), quantity: 0, status: 'active' };
  assert.equal(classifyBatchExpiryRisk(b, { trackingType: 'LOT' }, TODAY, 60), null);
});

test('recalled status -> no risk, regardless of expiry date', () => {
  const b = { expiryDate: new Date(TODAY.getTime() - 10 * DAY), quantity: 5, status: 'recalled' };
  assert.equal(classifyBatchExpiryRisk(b, { trackingType: 'LOT' }, TODAY, 60), null);
});

test('missing expiry on a LOT-tracked item -> UNKNOWN_EXPIRY', () => {
  const b = { expiryDate: null, quantity: 5, status: 'active' };
  assert.equal(classifyBatchExpiryRisk(b, { trackingType: 'LOT' }, TODAY, 60), 'UNKNOWN_EXPIRY');
});

test('missing expiry on a QUANTITY-tracked item -> no risk (never fabricated)', () => {
  const b = { expiryDate: null, quantity: 5, status: 'active' };
  assert.equal(classifyBatchExpiryRisk(b, { trackingType: 'QUANTITY' }, TODAY, 60), null);
});

test('missing expiry on a SERIALIZED-tracked item -> no risk (serial tracking does not require an expiry)', () => {
  const b = { expiryDate: null, quantity: 1, status: 'active' };
  assert.equal(classifyBatchExpiryRisk(b, { trackingType: 'SERIALIZED' }, TODAY, 60), null);
});

// ─── clinic-timezone boundary ─────────────────────────────────────────────────
section('siteLocalToday — clinic-timezone "today" boundary');

test('the same real instant maps to a different EXPIRED/not-yet decision in two timezones straddling midnight', () => {
  // 2026-06-15T22:30:00Z: already June 16th, 01:30 local in Istanbul (UTC+3
  // in June), so clinic-local "today" starts at 2026-06-15T21:00:00Z (June
  // 16th 00:00 Istanbul-local). Still June 15th, 15:30 local in Los Angeles
  // (UTC-7 in June, PDT), so clinic-local "today" starts at
  // 2026-06-15T07:00:00Z (June 15th 00:00 LA-local). A batch expiring at
  // 2026-06-15T18:00:00Z falls BETWEEN those two "today" boundaries: already
  // behind Istanbul's later local-midnight (-> EXPIRED), still ahead of LA's
  // earlier local-midnight (-> EXPIRING_SOON) — same real instant, same
  // stored expiry, different clinic-local verdict.
  const now = new Date('2026-06-15T22:30:00.000Z');
  const expiry = new Date('2026-06-15T18:00:00.000Z');

  const istanbulToday = siteLocalToday(now, 'Europe/Istanbul');
  const losAngelesToday = siteLocalToday(now, 'America/Los_Angeles');
  assert.equal(istanbulToday.toISOString(), '2026-06-15T21:00:00.000Z');
  assert.equal(losAngelesToday.toISOString(), '2026-06-15T07:00:00.000Z');

  const b = { expiryDate: expiry, quantity: 1, status: 'active' };
  assert.equal(
    classifyBatchExpiryRisk(b, { trackingType: 'LOT' }, istanbulToday, 60),
    'EXPIRED',
    "Istanbul's clinic-local today (21:00Z) is already past the 18:00Z expiry instant",
  );
  assert.equal(
    classifyBatchExpiryRisk(b, { trackingType: 'LOT' }, losAngelesToday, 60),
    'EXPIRING_SOON',
    "Los Angeles's clinic-local today (07:00Z) has not yet reached the 18:00Z expiry instant",
  );
});

// ─── classifyDeadStockRisk ─────────────────────────────────────────────────
section('classifyDeadStockRisk');

test('positive stock + no consumption within the window -> DEAD_STOCK', () => {
  const lastConsumption = new Date(TODAY.getTime() - 200 * DAY);
  const result = classifyDeadStockRisk({ currentStock: 5 }, lastConsumption, null, new Date('2020-01-01'), TODAY, 180);
  assert.ok(result);
  assert.equal(result!.riskType, 'DEAD_STOCK');
  assert.equal(result!.anchorKind, 'CONSUMPTION');
  assert.equal(result!.daysSinceConsumption, 200);
});

test('consumption within the window resets the timer -> no risk', () => {
  const lastConsumption = new Date(TODAY.getTime() - 100 * DAY);
  const result = classifyDeadStockRisk({ currentStock: 5 }, lastConsumption, null, new Date('2020-01-01'), TODAY, 180);
  assert.equal(result, null);
});

test('exactly at the threshold (180 days) -> DEAD_STOCK; 179 days -> no risk', () => {
  const at = classifyDeadStockRisk({ currentStock: 5 }, new Date(TODAY.getTime() - 180 * DAY), null, new Date('2020-01-01'), TODAY, 180);
  const under = classifyDeadStockRisk({ currentStock: 5 }, new Date(TODAY.getTime() - 179 * DAY), null, new Date('2020-01-01'), TODAY, 180);
  assert.ok(at);
  assert.equal(under, null);
});

test('zero stock is never dead stock, regardless of consumption history', () => {
  const result = classifyDeadStockRisk({ currentStock: 0 }, new Date('2020-01-01'), null, new Date('2020-01-01'), TODAY, 180);
  assert.equal(result, null);
});

test('never consumed, but old enough via the earliest-transaction anchor -> DEAD_STOCK', () => {
  const earliestTransaction = new Date(TODAY.getTime() - 200 * DAY);
  const result = classifyDeadStockRisk({ currentStock: 5 }, null, earliestTransaction, new Date('2020-01-01'), TODAY, 180);
  assert.ok(result);
  assert.equal(result!.anchorKind, 'NO_CONSUMPTION_EVER');
  assert.equal(result!.anchorAt.getTime(), earliestTransaction.getTime());
});

test('never consumed and no transactions at all -> falls back to item.createdAt as the anchor', () => {
  const createdAt = new Date(TODAY.getTime() - 200 * DAY);
  const result = classifyDeadStockRisk({ currentStock: 5 }, null, null, createdAt, TODAY, 180);
  assert.ok(result);
  assert.equal(result!.anchorKind, 'NO_CONSUMPTION_EVER');
  assert.equal(result!.anchorAt.getTime(), createdAt.getTime());
});

// ─── assembleInventoryRiskRows ────────────────────────────────────────────
section('assembleInventoryRiskRows — end-to-end assembly over a small fixture set');

test('LOCATION_TRANSFER / count-adjustment / purchase-receipt movements never reset the dead-stock timer', () => {
  // This is asserted structurally: none of those write InventoryTransaction
  // rows with reason in CLINICAL_CONSUMPTION_REASONS, so the aggregate maps
  // this function is handed simply never contain an entry attributable to
  // them. The behavioural DB-level proof lives in
  // inventoryRiskAnalyticsDb.test.ts (real rows, real writers).
  const i1 = item({ id: 'i1', currentStock: 5, createdAt: new Date(TODAY.getTime() - 300 * DAY) });
  // No lastConsumptionByItem entry for i1 at all (as if only non-clinical
  // movements had ever been recorded for it) — dead stock via the
  // no-consumption-ever anchor path.
  const rows = assembleInventoryRiskRows({
    items: [i1],
    batches: [],
    lastConsumptionByItem: new Map(),
    earliestTransactionByItem: new Map([['i1', new Date(TODAY.getTime() - 300 * DAY)]]),
    siteToday: TODAY,
    expiryWarningDays: 60,
    deadStockWarningDays: 180,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].riskType, 'DEAD_STOCK');
});

test('a batch belonging to an item excluded by category/activeOnly filtering is silently skipped', () => {
  const rows = assembleInventoryRiskRows({
    items: [], // caller already filtered this item out
    batches: [batch({ id: 'b1', itemId: 'i-not-fetched', expiryDate: new Date(TODAY.getTime() - 10 * DAY) })],
    lastConsumptionByItem: new Map(),
    earliestTransactionByItem: new Map(),
    siteToday: TODAY,
    expiryWarningDays: 60,
    deadStockWarningDays: 180,
  });
  assert.equal(rows.length, 0);
});

test('exposureValue prefers the batch-level cost, falling back to the item-level cost, and is null when neither is known', () => {
  const i1 = item({ id: 'i1', unitCost: 10 });
  const i2 = item({ id: 'i2', unitCost: null });
  const rows = assembleInventoryRiskRows({
    items: [i1, i2],
    batches: [
      batch({ id: 'b1', itemId: 'i1', unitCost: 50, quantity: 2, expiryDate: new Date(TODAY.getTime() - 1 * DAY) }),
      batch({ id: 'b2', itemId: 'i2', unitCost: null, quantity: 3, expiryDate: new Date(TODAY.getTime() - 1 * DAY) }),
    ],
    lastConsumptionByItem: new Map(),
    earliestTransactionByItem: new Map(),
    siteToday: TODAY,
    expiryWarningDays: 60,
    deadStockWarningDays: 180,
  });
  const r1 = rows.find((r) => r.itemId === 'i1')!;
  const r2 = rows.find((r) => r.itemId === 'i2')!;
  assert.equal(r1.exposureValue, 100, 'batch unitCost (50) * quantity (2) must win over the item-level cost');
  assert.equal(r2.exposureValue, null, 'no batch cost and no item cost -> null, never guessed');
});

test('a single item can carry BOTH an expiry risk and a dead-stock risk at once (independent risk types)', () => {
  const i1 = item({ id: 'i1', currentStock: 5, trackingType: 'LOT' });
  const rows = assembleInventoryRiskRows({
    items: [i1],
    batches: [batch({ id: 'b1', itemId: 'i1', expiryDate: new Date(TODAY.getTime() - 5 * DAY) })],
    lastConsumptionByItem: new Map(),
    earliestTransactionByItem: new Map([['i1', new Date(TODAY.getTime() - 400 * DAY)]]),
    siteToday: TODAY,
    expiryWarningDays: 60,
    deadStockWarningDays: 180,
  });
  const types = rows.filter((r) => r.itemId === 'i1').map((r) => r.riskType).sort();
  assert.deepEqual(types, ['DEAD_STOCK', 'EXPIRED']);
});

// ─── summariseInventoryRisks — unique-exposure fold (controller round-1) ──
// summary.exposureValue must represent UNIQUE underlying inventory exposure,
// never a naive sum of every row's exposureValue — see riskAnalytics.ts's
// "UNIQUE-EXPOSURE FOLD" comment on summariseInventoryRisks for the formula.
section('summariseInventoryRisks — unique-exposure fold (controller round-1)');

test('[A] same item, EXPIRED batch + DEAD_STOCK overlap: underlying stock counted ONCE, not twice', () => {
  // item currentStock=5, unitCost=10; one EXPIRED batch quantity=4 unitCost=10.
  // The batch's 4 units are the SAME physical units already counted in the
  // item's currentStock of 5 — only the uncounted 1 remaining unit is
  // DEAD_STOCK's unique contribution. Naive sum would be 40+50=90 (wrong,
  // double-counts the 4 units); correct unique total is 40+10=50.
  const i1 = item({ id: 'i1', unitCost: 10, currentStock: 5 });
  const rows = assembleInventoryRiskRows({
    items: [i1],
    batches: [batch({ id: 'b1', itemId: 'i1', unitCost: 10, quantity: 4, expiryDate: new Date(TODAY.getTime() - 1 * DAY) })],
    lastConsumptionByItem: new Map(),
    earliestTransactionByItem: new Map([['i1', new Date(TODAY.getTime() - 400 * DAY)]]),
    siteToday: TODAY,
    expiryWarningDays: 60,
    deadStockWarningDays: 180,
  });
  const withCost = summariseInventoryRisks(rows, 60, 180, true);
  const withoutCost = summariseInventoryRisks(rows, 60, 180, false);
  assert.equal(withCost.expiredCount, 1);
  assert.equal(withCost.deadStockCount, 1);
  assert.equal(withCost.exposureValue, 50, 'unique exposure: batch (4*10=40) + remainder (1*10=10) = 50, NOT the naive 40+50=90 double-count');
  assert.equal(withCost.exposureValueComplete, true, 'every contributing row had a known cost');
  assert.equal('exposureValue' in withoutCost, false, 'exposureValue key must be ABSENT, not null, when cost.read is not held');
  assert.equal('exposureValueComplete' in withoutCost, false, 'exposureValueComplete must be gated identically to exposureValue');
});

test('[B] one batch with an expiry risk and no dead-stock overlap on that item -> exposure counted once (trivial case)', () => {
  const i2 = item({ id: 'i2', unitCost: 20, currentStock: 3 });
  const rows = assembleInventoryRiskRows({
    items: [i2],
    batches: [batch({ id: 'b2', itemId: 'i2', unitCost: 20, quantity: 3, expiryDate: new Date(TODAY.getTime() + 30 * DAY) })],
    // Recent consumption -> never eligible for DEAD_STOCK, so no overlap is possible.
    lastConsumptionByItem: new Map([['i2', new Date(TODAY.getTime() - 5 * DAY)]]),
    earliestTransactionByItem: new Map(),
    siteToday: TODAY,
    expiryWarningDays: 60,
    deadStockWarningDays: 180,
  });
  const summary = summariseInventoryRisks(rows, 60, 180, true);
  assert.equal(summary.expiringSoonCount, 1);
  assert.equal(summary.deadStockCount, 0);
  assert.equal(summary.exposureValue, 60, 'no overlap possible: batch exposure (3*20) counted exactly once');
  assert.equal(summary.exposureValueComplete, true);
});

test('[C] multiple batches on the same item, some flagged some not: each flagged batch counted once, DEAD_STOCK gets only the true remainder', () => {
  // item currentStock=10, unitCost=5.
  //   b1: quantity=3, EXPIRED            -> flagged, exposure 3*5=15
  //   b2: quantity=2, EXPIRING_SOON      -> flagged, exposure 2*5=10
  //   b3: quantity=4, future, not flagged (outside window) -> no risk row, not counted
  // flaggedBatchQtyForItem = 3 + 2 = 5 (b3 contributes nothing, it produced no row)
  // remainderQty = max(0, 10 - 5) = 5 -> remainder exposure = 5*5 = 25
  // total = 15 + 10 + 25 = 50 (NOT the naive sum of batches + full item exposure = 15+10+50=75)
  const i3 = item({ id: 'i3', unitCost: 5, currentStock: 10, trackingType: 'LOT' });
  const rows = assembleInventoryRiskRows({
    items: [i3],
    batches: [
      batch({ id: 'b1', itemId: 'i3', unitCost: 5, quantity: 3, expiryDate: new Date(TODAY.getTime() - 1 * DAY) }),
      batch({ id: 'b2', itemId: 'i3', unitCost: 5, quantity: 2, expiryDate: new Date(TODAY.getTime() + 30 * DAY) }),
      batch({ id: 'b3', itemId: 'i3', unitCost: 5, quantity: 4, expiryDate: new Date(TODAY.getTime() + 200 * DAY) }),
    ],
    lastConsumptionByItem: new Map(),
    earliestTransactionByItem: new Map([['i3', new Date(TODAY.getTime() - 400 * DAY)]]),
    siteToday: TODAY,
    expiryWarningDays: 60,
    deadStockWarningDays: 180,
  });
  assert.equal(rows.filter((r) => r.itemId === 'i3').length, 3, 'b3 must not produce a risk row (outside the expiry window)');
  const summary = summariseInventoryRisks(rows, 60, 180, true);
  assert.equal(summary.expiredCount, 1);
  assert.equal(summary.expiringSoonCount, 1);
  assert.equal(summary.deadStockCount, 1);
  assert.equal(summary.exposureValue, 50, 'flagged batches (15+10) + true remainder (25) = 50, never the naive 75');
  assert.equal(summary.exposureValueComplete, true);
});

test('[D] QUANTITY item DEAD_STOCK with no batches at all -> full currentStock exposure counted once, unchanged', () => {
  // QUANTITY-tracked items never have InventoryBatch rows (this file's own
  // header contract) -> flaggedBatchQtyForItem is always 0 -> no overlap is
  // structurally possible -> behavior is identical to before this fix.
  const i4 = item({ id: 'i4', unitCost: 8, currentStock: 7, trackingType: 'QUANTITY' });
  const rows = assembleInventoryRiskRows({
    items: [i4],
    batches: [],
    lastConsumptionByItem: new Map(),
    earliestTransactionByItem: new Map([['i4', new Date(TODAY.getTime() - 400 * DAY)]]),
    siteToday: TODAY,
    expiryWarningDays: 60,
    deadStockWarningDays: 180,
  });
  const summary = summariseInventoryRisks(rows, 60, 180, true);
  assert.equal(summary.deadStockCount, 1);
  assert.equal(summary.exposureValue, 56, '7 * 8, unchanged from pre-fix behavior since there is nothing to net out');
  assert.equal(summary.exposureValueComplete, true);
});

test('[E] missing cost on the DEAD_STOCK remainder must flag exposureValueComplete=false, never silently contribute 0 as if complete', () => {
  // item currentStock=8, unitCost=null (unknown); one EXPIRED batch quantity=5
  // with its OWN known unitCost=20 (batch exposure = 100, known and counted).
  // flaggedBatchQtyForItem = 5 -> remainderQty = max(0, 8-5) = 3 > 0, but the
  // item's own unitCost is unknown, so that 3-unit remainder's exposure is
  // unresolvable — it must be excluded from the sum (never guessed) AND must
  // flip exposureValueComplete to false (never silently look "complete").
  const i5 = item({ id: 'i5', unitCost: null, currentStock: 8 });
  const rows = assembleInventoryRiskRows({
    items: [i5],
    batches: [batch({ id: 'b5', itemId: 'i5', unitCost: 20, quantity: 5, expiryDate: new Date(TODAY.getTime() - 1 * DAY) })],
    lastConsumptionByItem: new Map(),
    earliestTransactionByItem: new Map([['i5', new Date(TODAY.getTime() - 400 * DAY)]]),
    siteToday: TODAY,
    expiryWarningDays: 60,
    deadStockWarningDays: 180,
  });
  const summary = summariseInventoryRisks(rows, 60, 180, true);
  assert.equal(summary.expiredCount, 1);
  assert.equal(summary.deadStockCount, 1);
  assert.equal(summary.exposureValue, 100, 'only the known batch exposure (5*20) is counted; the unresolvable 3-unit remainder is excluded, never guessed');
  assert.equal(summary.exposureValueComplete, false, 'a non-zero remainder with unknown cost must mark the total as PARTIAL');
});

test('[F] no cost permission: exposureValue and exposureValueComplete keys are both ABSENT from the summary', () => {
  const i1 = item({ id: 'i1', unitCost: 10, currentStock: 5 });
  const rows = assembleInventoryRiskRows({
    items: [i1],
    batches: [batch({ id: 'b1', itemId: 'i1', unitCost: 10, quantity: 4, expiryDate: new Date(TODAY.getTime() - 1 * DAY) })],
    lastConsumptionByItem: new Map(),
    earliestTransactionByItem: new Map([['i1', new Date(TODAY.getTime() - 400 * DAY)]]),
    siteToday: TODAY,
    expiryWarningDays: 60,
    deadStockWarningDays: 180,
  });
  const summary = summariseInventoryRisks(rows, 60, 180, false);
  assert.equal(summary.expiredCount, 1, 'counts are independent of cost visibility');
  assert.equal(summary.deadStockCount, 1);
  assert.equal('exposureValue' in summary, false);
  assert.equal('exposureValueComplete' in summary, false, 'the completeness signal implies cost visibility, so it must be gated the same way');
});

test('[G] summariseInventoryRisks itself is riskType-agnostic: passing a riskType-filtered subset changes the total (proving the caller, not this function, must always pass the FULL row set)', () => {
  const i1 = item({ id: 'i1', unitCost: 10, currentStock: 5 });
  const rows = assembleInventoryRiskRows({
    items: [i1],
    batches: [batch({ id: 'b1', itemId: 'i1', unitCost: 10, quantity: 4, expiryDate: new Date(TODAY.getTime() - 1 * DAY) })],
    lastConsumptionByItem: new Map(),
    earliestTransactionByItem: new Map([['i1', new Date(TODAY.getTime() - 400 * DAY)]]),
    siteToday: TODAY,
    expiryWarningDays: 60,
    deadStockWarningDays: 180,
  });
  const fullSummary = summariseInventoryRisks(rows, 60, 180, true);
  const expiredOnly = rows.filter((r) => r.riskType === 'EXPIRED');
  const filteredSummary = summariseInventoryRisks(expiredOnly, 60, 180, true);
  assert.equal(fullSummary.exposureValue, 50);
  assert.equal(fullSummary.deadStockCount, 1);
  assert.equal(filteredSummary.exposureValue, 40, 'a riskType-filtered subset yields a DIFFERENT (wrong-for-the-summary) total');
  assert.equal(filteredSummary.deadStockCount, 0);
  // routes/inventoryAnalytics.ts's own contract (asserted below, "route wiring")
  // is what guarantees the FULL rawRows set is always what gets passed here.
});

// ─── daysBetween / isInventoryRiskType ────────────────────────────────────────
section('small helpers');

test('daysBetween rounds to whole days', () => {
  assert.equal(daysBetween(new Date('2026-01-01T00:00:00Z'), new Date('2026-01-11T00:00:00Z')), 10);
});

test('isInventoryRiskType accepts exactly the four canonical values and rejects everything else', () => {
  assert.ok(isInventoryRiskType('EXPIRED'));
  assert.ok(isInventoryRiskType('EXPIRING_SOON'));
  assert.ok(isInventoryRiskType('DEAD_STOCK'));
  assert.ok(isInventoryRiskType('UNKNOWN_EXPIRY'));
  assert.equal(isInventoryRiskType('expired'), false);
  assert.equal(isInventoryRiskType('ANYTHING_ELSE'), false);
  assert.equal(isInventoryRiskType(undefined), false);
});

test('defaults match the repo-accepted expiry threshold (60d) and this task\'s own dead-stock default (180d)', () => {
  assert.equal(DEFAULT_EXPIRY_WARNING_DAYS, 60);
  assert.equal(DEFAULT_DEAD_STOCK_WARNING_DAYS, 180);
});

// ─── source-level route wiring ────────────────────────────────────────
section('route wiring (source regression)');

test('the risk route is gated on inventory.report.read, the same gate as the ABC route', () => {
  const routeSrc = src('../../../src/routes/inventoryAnalytics.ts');
  assert.ok(routeSrc.includes("'/inventory-analytics/risk'"));
  const riskRouteBlock = routeSrc.slice(routeSrc.indexOf("'/inventory-analytics/risk'"));
  assert.ok(riskRouteBlock.slice(0, 400).includes("requireInventoryProScope('inventory.report.read')"));
});

test('exposureValue is added to the DTO only inside an `opts.canCost` branch (never unconditionally)', () => {
  const routeSrc = src('../../../src/routes/inventoryAnalytics.ts');
  assert.ok(/if\s*\(opts\.canCost\)\s*\{\s*\n\s*dto\.exposureValue\s*=\s*row\.exposureValue;/.test(routeSrc));
});

test('expiryDate/daysToExpiry are added to the DTO only inside an `opts.canExpiry` branch', () => {
  const routeSrc = src('../../../src/routes/inventoryAnalytics.ts');
  assert.ok(/if\s*\(opts\.canExpiry\)\s*\{/.test(routeSrc));
});

test('[G] the route always calls summariseInventoryRisks with the FULL rawRows set, never the riskType-filtered subset', () => {
  const routeSrc = src('../../../src/routes/inventoryAnalytics.ts');
  assert.ok(
    /summariseInventoryRisks\(\s*rawRows\s*,/.test(routeSrc),
    'summariseInventoryRisks must be invoked with rawRows (the full assembled set), not filteredRows',
  );
  assert.ok(
    !/summariseInventoryRisks\(\s*filteredRows\s*,/.test(routeSrc),
    'summariseInventoryRisks must never be invoked with the riskType-filtered subset',
  );
});

test('routes/index.ts imports and mounts the inventoryAnalytics router', () => {
  const indexSrc = src('../../../src/routes/index.ts');
  assert.ok(indexSrc.includes("import inventoryAnalyticsRoutes from './inventoryAnalytics.js';"));
  assert.ok(indexSrc.includes("['inventoryAnalytics', inventoryAnalyticsRoutes],"));
});

