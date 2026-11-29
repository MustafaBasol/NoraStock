/**
 * inventoryBatchTraceability.test.ts — US-05.1 lot/serial/expiry
 * traceability and recall.
 *
 * Run with: cd server && npx tsx src/tests/inventoryBatchTraceability.test.ts
 *
 * Three parts, mirroring the established pattern in
 * inventoryUnitClinicScope.test.ts (no live Postgres in this task's
 * environment):
 *  1. Direct unit tests against the PURE functions in
 *     services/inventory/batchService.ts.
 *  2. In-memory simulation of the DB-backed behaviors (duplicate-serial
 *     rejection, lot-vs-item stock consistency, recall lookup).
 *  3. Source regression — read the actual route files and assert the
 *     required gates/transaction/audit patterns are present.
 */
// Ported from NoraMedi server/src/tests/inventoryBatchTraceability.test.ts @35fe2b53 — tsx/node:assert script → vitest (every assertion kept; clinic/role names mapped).
import { test } from 'vitest';
const section = (_title: string): void => {};

/** NoraMedi tests addressed sources relative to server/src/tests; map to the NoraStock layout. */
function mapSrc(rel: string): string {
  return rel
    .replace(/^\.\.\/\.\.\/prisma\//, '../../../prisma/')
    .replace(/^\.\.\/utils\/inventoryPermissions\.ts$/, '../../../src/permissions/inventoryPermissions.ts')
    .replace(/^\.\.\/(services|routes)\//, '../../../src/$1/');
}

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  orderBatchesFefo,
  isExpired,
  isExpiringSoon,
  planFefoAllocation,
  weightedAverageCost,
  assertLotDataForTrackingType,
  assertBatchUsable,
  DEFAULT_EXPIRY_WARNING_DAYS,
  InsufficientBatchStockError,
  LotDataRequiredError,
  SerialDataRequiredError,
  SerializedQuantityInvalidError,
  ExpiredBatchUsageBlockedError,
} from '../../../src/services/inventory/batchService.js';
import { mayViewSubjectLinkage, type InventoryPermission } from '../../../src/permissions/inventoryPermissions.js';






function src(relPath: string) {
  return readFileSync(fileURLToPath(new URL(mapSrc(relPath), import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
}

function permSet(...permissions: InventoryPermission[]): ReadonlySet<InventoryPermission> {
  return new Set(permissions);
}

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-01-01T00:00:00.000Z');

// ═══════════════════════════════════════════════════════════════════════════
// Part 1 — pure batchService.ts unit tests
// ═══════════════════════════════════════════════════════════════════════════

section('── FEFO ordering ───────────────────────────────────────────────────');

test('three lots: soonest expiry sorts first', () => {
  const a = { id: 'a', expiryDate: new Date('2026-03-01'), receivedAt: new Date('2026-01-01'), quantity: 10 };
  const b = { id: 'b', expiryDate: new Date('2026-02-01'), receivedAt: new Date('2026-01-01'), quantity: 10 };
  const c = { id: 'c', expiryDate: new Date('2026-04-01'), receivedAt: new Date('2026-01-01'), quantity: 10 };
  const ordered = orderBatchesFefo([a, b, c]);
  assert.deepEqual(ordered.map((x) => x.id), ['b', 'a', 'c']);
});

test('a null-expiry batch sorts LAST, even behind a far-future dated batch', () => {
  const dated = { id: 'dated', expiryDate: new Date('2099-01-01'), receivedAt: new Date('2026-01-01'), quantity: 10 };
  const undated = { id: 'undated', expiryDate: null, receivedAt: new Date('2020-01-01'), quantity: 10 };
  const ordered = orderBatchesFefo([undated, dated]);
  assert.deepEqual(ordered.map((x) => x.id), ['dated', 'undated']);
});

test('two null-expiry batches tie-break on receivedAt ascending (oldest stock first)', () => {
  const older = { id: 'older', expiryDate: null, receivedAt: new Date('2025-01-01'), quantity: 10 };
  const newer = { id: 'newer', expiryDate: null, receivedAt: new Date('2025-06-01'), quantity: 10 };
  const ordered = orderBatchesFefo([newer, older]);
  assert.deepEqual(ordered.map((x) => x.id), ['older', 'newer']);
});

test('two same-expiry batches tie-break on receivedAt ascending', () => {
  const expiry = new Date('2026-06-01');
  const older = { id: 'older', expiryDate: expiry, receivedAt: new Date('2026-01-01'), quantity: 10 };
  const newer = { id: 'newer', expiryDate: expiry, receivedAt: new Date('2026-01-05'), quantity: 10 };
  const ordered = orderBatchesFefo([newer, older]);
  assert.deepEqual(ordered.map((x) => x.id), ['older', 'newer']);
});

test('orderBatchesFefo does not mutate the input array', () => {
  const a = { id: 'a', expiryDate: new Date('2026-03-01'), receivedAt: new Date(), quantity: 1 };
  const b = { id: 'b', expiryDate: new Date('2026-01-01'), receivedAt: new Date(), quantity: 1 };
  const input = [a, b];
  orderBatchesFefo(input);
  assert.deepEqual(input, [a, b], 'input array order must be untouched');
});

section('── Expiry evaluation ───────────────────────────────────────────────');

test('a null-expiry batch is never expired', () => {
  assert.equal(isExpired({ expiryDate: null }, NOW), false);
});

test('an expiryDate strictly before now is expired', () => {
  assert.equal(isExpired({ expiryDate: new Date(NOW.getTime() - DAY) }, NOW), true);
});

test('an expiryDate exactly equal to now is NOT expired (last valid instant)', () => {
  assert.equal(isExpired({ expiryDate: new Date(NOW.getTime()) }, NOW), false);
});

test('an expiryDate in the future is not expired', () => {
  assert.equal(isExpired({ expiryDate: new Date(NOW.getTime() + DAY) }, NOW), false);
});

test('a null-expiry batch is never "expiring soon"', () => {
  assert.equal(isExpiringSoon({ expiryDate: null }, 60, NOW), false);
});

test('an already-expired batch is not "expiring soon" (it belongs in the expired report)', () => {
  assert.equal(isExpiringSoon({ expiryDate: new Date(NOW.getTime() - DAY) }, 60, NOW), false);
});

test('boundary: exactly 60 days out is expiring soon (default threshold)', () => {
  const expiryDate = new Date(NOW.getTime() + 60 * DAY);
  assert.equal(isExpiringSoon({ expiryDate }, DEFAULT_EXPIRY_WARNING_DAYS, NOW), true);
});

test('boundary: 61 days out is NOT expiring soon at the 60-day threshold', () => {
  const expiryDate = new Date(NOW.getTime() + 61 * DAY);
  assert.equal(isExpiringSoon({ expiryDate }, DEFAULT_EXPIRY_WARNING_DAYS, NOW), false);
});

test('DEFAULT_EXPIRY_WARNING_DAYS is 60 per US-05.1 acceptance criteria', () => {
  assert.equal(DEFAULT_EXPIRY_WARNING_DAYS, 60);
});

section('── FEFO allocation ─────────────────────────────────────────────────');

test('allocation spanning two lots: soonest-expiring lot drawn first, remainder from the next', () => {
  const soon = { id: 'soon', expiryDate: new Date('2026-02-01'), receivedAt: new Date('2026-01-01'), quantity: 5 };
  const later = { id: 'later', expiryDate: new Date('2026-06-01'), receivedAt: new Date('2026-01-01'), quantity: 10 };
  const plan = planFefoAllocation([later, soon], 8, { now: NOW });
  assert.deepEqual(plan, [
    { batchId: 'soon', quantity: 5 },
    { batchId: 'later', quantity: 3 },
  ]);
});

test('allocation exactly draining one lot does not touch the next', () => {
  const soon = { id: 'soon', expiryDate: new Date('2026-02-01'), receivedAt: new Date('2026-01-01'), quantity: 5 };
  const later = { id: 'later', expiryDate: new Date('2026-06-01'), receivedAt: new Date('2026-01-01'), quantity: 10 };
  const plan = planFefoAllocation([soon, later], 5, { now: NOW });
  assert.deepEqual(plan, [{ batchId: 'soon', quantity: 5 }]);
});

test('insufficient stock throws InsufficientBatchStockError naming requested/available', () => {
  const batches = [{ id: 'a', expiryDate: null, receivedAt: new Date(), quantity: 3 }];
  assert.throws(
    () => planFefoAllocation(batches, 10),
    (err: unknown) => {
      assert.ok(err instanceof InsufficientBatchStockError);
      assert.equal((err as InsufficientBatchStockError).requested, 10);
      assert.equal((err as InsufficientBatchStockError).available, 3);
      assert.equal((err as InsufficientBatchStockError).code, 'INVENTORY_BATCH_INSUFFICIENT_STOCK');
      return true;
    },
  );
});

test('by default, an expired batch is excluded from allocation even if it would otherwise be drawn first', () => {
  const expired = { id: 'expired', expiryDate: new Date(NOW.getTime() - DAY), receivedAt: new Date('2025-01-01'), quantity: 5 };
  const valid = { id: 'valid', expiryDate: new Date(NOW.getTime() + 30 * DAY), receivedAt: new Date('2025-01-01'), quantity: 10 };
  const plan = planFefoAllocation([expired, valid], 8, { now: NOW });
  assert.deepEqual(plan, [{ batchId: 'valid', quantity: 8 }]);
});

test('an all-expired batch set throws insufficient stock by default (0 available) rather than silently drawing from it', () => {
  const expired = { id: 'expired', expiryDate: new Date(NOW.getTime() - DAY), receivedAt: new Date('2025-01-01'), quantity: 5 };
  assert.throws(() => planFefoAllocation([expired], 1, { now: NOW }), InsufficientBatchStockError);
});

test('allowExpired:true opts into drawing from an expired batch (authorized override path only)', () => {
  const expired = { id: 'expired', expiryDate: new Date(NOW.getTime() - DAY), receivedAt: new Date('2025-01-01'), quantity: 5 };
  const plan = planFefoAllocation([expired], 3, { now: NOW, allowExpired: true });
  assert.deepEqual(plan, [{ batchId: 'expired', quantity: 3 }]);
});

section('── weightedAverageCost ─────────────────────────────────────────────');

test('100 @ 10 + 100 @ 12 → 11', () => {
  const result = weightedAverageCost({ quantity: 100, unitCost: 10 }, { quantity: 100, unitCost: 12 });
  assert.equal(result, 11);
});

test('a brand-new item (no current cost basis) simply takes the incoming unit cost', () => {
  const result = weightedAverageCost({ quantity: 0, unitCost: null }, { quantity: 50, unitCost: 7.5 });
  assert.equal(result, 7.5);
});

test('weighted average with unequal quantities weights correctly (10@100 + 90@10 → 19)', () => {
  const result = weightedAverageCost({ quantity: 10, unitCost: 100 }, { quantity: 90, unitCost: 10 });
  assert.equal(result, 19);
});

section('── assertLotDataForTrackingType ────────────────────────────────────');

test('QUANTITY item requires neither lot nor serial data', () => {
  assert.doesNotThrow(() => assertLotDataForTrackingType({ trackingType: 'QUANTITY' }, {}));
});

test('LOT item missing both lotNo and expiryDate throws naming both as missing', () => {
  assert.throws(
    () => assertLotDataForTrackingType({ trackingType: 'LOT' }, {}),
    (err: unknown) => {
      assert.ok(err instanceof LotDataRequiredError);
      assert.deepEqual((err as LotDataRequiredError).missing.sort(), ['expiryDate', 'lotNo']);
      return true;
    },
  );
});

test('LOT item missing only expiryDate throws naming just expiryDate', () => {
  assert.throws(
    () => assertLotDataForTrackingType({ trackingType: 'LOT' }, { lotNo: 'L-1' }),
    (err: unknown) => {
      assert.deepEqual((err as LotDataRequiredError).missing, ['expiryDate']);
      return true;
    },
  );
});

test('LOT item with both lotNo and expiryDate passes', () => {
  assert.doesNotThrow(() => assertLotDataForTrackingType({ trackingType: 'LOT' }, { lotNo: 'L-1', expiryDate: new Date() }));
});

test('SERIALIZED item missing serialNo throws SerialDataRequiredError', () => {
  assert.throws(() => assertLotDataForTrackingType({ trackingType: 'SERIALIZED' }, { quantity: 1 }), SerialDataRequiredError);
});

test('SERIALIZED item with serialNo but quantity != 1 throws SerializedQuantityInvalidError', () => {
  assert.throws(
    () => assertLotDataForTrackingType({ trackingType: 'SERIALIZED' }, { serialNo: 'SN-1', quantity: 2 }),
    SerializedQuantityInvalidError,
  );
});

test('SERIALIZED item with serialNo and quantity 1 passes', () => {
  assert.doesNotThrow(() => assertLotDataForTrackingType({ trackingType: 'SERIALIZED' }, { serialNo: 'SN-1', quantity: 1 }));
});

section('── assertBatchUsable (shared expired-use guard) ────────────────────');

test('a non-expired batch is always usable, no permission needed', () => {
  const batch = { id: 'b1', expiryDate: new Date(NOW.getTime() + DAY) };
  const result = assertBatchUsable(batch, { permissions: permSet(), now: NOW });
  assert.deepEqual(result, { overridden: false });
});

test('an expired batch is BLOCKED without inventory.expiry.override, even when a reason is supplied', () => {
  const batch = { id: 'b1', expiryDate: new Date(NOW.getTime() - DAY) };
  assert.throws(
    () => assertBatchUsable(batch, { permissions: permSet(), overrideReason: 'clinically necessary', now: NOW }),
    ExpiredBatchUsageBlockedError,
  );
});

test('an expired batch is blocked with the override permission but NO reason', () => {
  const batch = { id: 'b1', expiryDate: new Date(NOW.getTime() - DAY) };
  assert.throws(
    () => assertBatchUsable(batch, { permissions: permSet('inventory.expiry.override'), now: NOW }),
    ExpiredBatchUsageBlockedError,
  );
});

test('an expired batch is blocked with the override permission and a BLANK/whitespace-only reason', () => {
  const batch = { id: 'b1', expiryDate: new Date(NOW.getTime() - DAY) };
  assert.throws(
    () => assertBatchUsable(batch, { permissions: permSet('inventory.expiry.override'), overrideReason: '   ', now: NOW }),
    ExpiredBatchUsageBlockedError,
  );
});

test('an expired batch IS usable with both the override permission AND a non-empty reason', () => {
  const batch = { id: 'b1', expiryDate: new Date(NOW.getTime() - DAY) };
  const result = assertBatchUsable(batch, {
    permissions: permSet('inventory.expiry.override'),
    overrideReason: 'authorized by site manager',
    now: NOW,
  });
  assert.deepEqual(result, { overridden: true });
});

test('the thrown error names the batch id, so the caller can report which parcel was blocked', () => {
  const batch = { id: 'batch-xyz', expiryDate: new Date(NOW.getTime() - DAY) };
  assert.throws(
    () => assertBatchUsable(batch, { permissions: permSet(), now: NOW }),
    (err: unknown) => {
      assert.ok(err instanceof ExpiredBatchUsageBlockedError);
      assert.equal((err as ExpiredBatchUsageBlockedError).batchId, 'batch-xyz');
      assert.equal((err as ExpiredBatchUsageBlockedError).code, 'INVENTORY_BATCH_EXPIRED');
      return true;
    },
  );
});

section('── consumeCustody wires assertBatchUsable in (source regression) ────');

// This module's own doc comment calls assertBatchUsable "THE single shared
// guard ... WS-C's custody CONSUME transition ... MUST call this before
// committing the draw". These assertions read the real
// services/inventory/custodyService.ts source and PROVE the wiring exists —
// they are falsifiable: delete the assertBatchUsable() call (or the catch
// that maps ExpiredBatchUsageBlockedError to INVENTORY_BATCH_EXPIRED) from
// consumeCustody and every one of these fails.
{
  const custodySrc = src('../services/inventory/custodyService.ts');
  const fnStart = custodySrc.indexOf('export async function consumeCustody');
  const fnEnd = custodySrc.indexOf('\n// ── LOSS', fnStart);
  const consumeBody = custodySrc.slice(fnStart, fnEnd > fnStart ? fnEnd : undefined);

  test('custodyService.ts imports assertBatchUsable/ExpiredBatchUsageBlockedError from batchService.ts, not a re-derived copy', () => {
    assert.match(
      custodySrc,
      /import \{[^}]*\bassertBatchUsable\b[^}]*\bExpiredBatchUsageBlockedError\b[^}]*\} from '\.\/batchService\.js';/,
    );
  });

  test('consumeCustody calls assertBatchUsable, passing the actor permission set and the overrideReason', () => {
    assert.match(consumeBody, /assertBatchUsable\(/);
    assert.match(consumeBody, /permissions:\s*args\.actorPermissions/);
    assert.match(consumeBody, /overrideReason:\s*args\.overrideReason/);
  });

  // EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 2) — consumeCustody now
  // routes the CONSUME transition through applyMovementOrSplit (shared with
  // transferCustody()/handoverToPractitioner()) instead of calling
  // applyTransition directly, so a partial-quantity consume can split the
  // record. The ordering guarantee this test protects is unchanged: the
  // expiry guard must still run before the draw is committed.
  test('consumeCustody runs the expiry guard BEFORE applyMovementOrSplit (the CONSUME transition/event), not after', () => {
    const guardIdx = consumeBody.indexOf('assertBatchUsable(');
    const applyIdx = consumeBody.indexOf('await applyMovementOrSplit(');
    assert.ok(guardIdx > -1 && applyIdx > -1, 'both calls must be present');
    assert.ok(guardIdx < applyIdx, 'assertBatchUsable must run before the draw is committed via applyMovementOrSplit');
  });

  test('a caught ExpiredBatchUsageBlockedError is mapped to a CustodyServiceError coded INVENTORY_BATCH_EXPIRED (403)', () => {
    assert.match(consumeBody, /err instanceof ExpiredBatchUsageBlockedError/);
    assert.match(consumeBody, /new CustodyServiceError\('INVENTORY_BATCH_EXPIRED',\s*err\.message,\s*403\)/);
  });

  test('a granted override is threaded into applyTransition\'s existing isOverride/overrideReason branch, not a second audit mechanism', () => {
    // Reuses applyTransition's ALREADY-tested writeAuditLogInTx branch (see
    // "Override auditing (source regression)" in inventoryCustodyFlow.test.ts)
    // instead of a parallel audit write — this assertion is what would fail
    // if a future edit invented a second, independent audit path instead.
    assert.match(consumeBody, /isOverride:\s*overridden\s*\?\s*true\s*:\s*undefined/);
    assert.match(consumeBody, /overrideReason:\s*overridden\s*\?\s*args\.overrideReason\s*:\s*undefined/);
  });

  test('QUANTITY-tracked / no-batch parcels skip the guard entirely (row.batchId gate) — behaviour for non-batch consumes is unchanged', () => {
    assert.match(consumeBody, /if\s*\(row\.batchId\)\s*\{/);
  });
}

test("POST /inventory/custody/consume reads overrideReason from the request body and forwards it to consumeCustody", () => {
  const routeSrc = src('../routes/inventoryCustody.ts');
  const routeStart = routeSrc.indexOf("router.post('/inventory/custody/consume'");
  const routeEnd = routeSrc.indexOf("router.post('/inventory/custody/loss'", routeStart);
  const routeBody = routeSrc.slice(routeStart, routeEnd);
  assert.match(routeBody, /overrideReason:\s*req\.body\?\.overrideReason\s*\?\s*String\(req\.body\.overrideReason\)\s*:\s*null/);
});

// ═══════════════════════════════════════════════════════════════════════════
// Part 2 — in-memory DB-backed behavior simulation
// ═══════════════════════════════════════════════════════════════════════════

section('── Duplicate serial number rejection (in-memory P2002 simulation) ──');

type MockBatch = { id: string; siteId: string; itemId: string; serialNo: string | null; quantity: number };
let mockBatches: MockBatch[] = [];
let nextBatchId = 1;

function resetBatchFixtures() {
  mockBatches = [];
  nextBatchId = 1;
}

// Mirrors the DB's @@unique([siteId, itemId, serialNo]) — Postgres treats
// NULLs as distinct, so only rows that actually carry a serial collide.
function simCreateBatch(siteId: string, itemId: string, serialNo: string | null, quantity = 1): MockBatch {
  if (serialNo !== null) {
    const collision = mockBatches.some((b) => b.siteId === siteId && b.itemId === itemId && b.serialNo === serialNo);
    if (collision) {
      const err: any = new Error('Unique constraint failed on the fields: (siteId,itemId,serialNo)');
      err.code = 'P2002';
      throw err;
    }
  }
  const batch: MockBatch = { id: `batch-${nextBatchId++}`, siteId, itemId, serialNo, quantity };
  mockBatches.push(batch);
  return batch;
}

test('a duplicate serial number for the same item (same site) is rejected', () => {
  resetBatchFixtures();
  simCreateBatch('site-A', 'item-1', 'SN-100');
  assert.throws(() => simCreateBatch('site-A', 'item-1', 'SN-100'), /P2002|Unique constraint/);
});

test('the SAME serial number is allowed for a DIFFERENT item in the same site', () => {
  resetBatchFixtures();
  const a = simCreateBatch('site-A', 'item-1', 'SN-100');
  const b = simCreateBatch('site-A', 'item-2', 'SN-100');
  assert.equal(a.serialNo, b.serialNo);
  assert.notEqual(a.itemId, b.itemId);
});

test('the SAME serial number is allowed for the SAME item in a DIFFERENT site (unique is per site+item)', () => {
  resetBatchFixtures();
  const a = simCreateBatch('site-A', 'item-1', 'SN-100');
  const b = simCreateBatch('site-B', 'item-1', 'SN-100');
  assert.equal(a.serialNo, b.serialNo);
  assert.notEqual(a.siteId, b.siteId);
});

test('multiple LOT batches with serialNo=null for the same item never collide (NULLs are distinct)', () => {
  resetBatchFixtures();
  assert.doesNotThrow(() => {
    simCreateBatch('site-A', 'item-1', null, 100);
    simCreateBatch('site-A', 'item-1', null, 50);
  });
  assert.equal(mockBatches.length, 2);
});

section('── Lot quantity vs. item total-stock consistency ──────────────────');

test('DoD: sum of batch quantities always equals the item total stock across receipts and consumptions', () => {
  resetBatchFixtures();
  let itemStock = 0;
  const item = 'item-implant';
  const site = 'site-A';

  function receive(qty: number, expiryDate: Date | null, receivedAt: Date) {
    const batch = { id: `batch-${nextBatchId++}`, siteId: site, itemId: item, serialNo: null, quantity: qty };
    (batch as any).expiryDate = expiryDate;
    (batch as any).receivedAt = receivedAt;
    mockBatches.push(batch as any);
    itemStock += qty;
  }

  function consume(qty: number) {
    const allocatable = mockBatches.filter((b) => b.itemId === item && b.quantity > 0) as any;
    const plan = planFefoAllocation(allocatable, qty, { now: NOW });
    for (const line of plan) {
      const batch = mockBatches.find((b) => b.id === line.batchId)!;
      batch.quantity -= line.quantity;
    }
    itemStock -= qty;
  }

  receive(100, new Date(NOW.getTime() + 10 * DAY), new Date('2026-01-01'));
  receive(50, new Date(NOW.getTime() + 40 * DAY), new Date('2026-01-02'));
  consume(120); // drains first lot (100) + 20 from the second
  receive(30, null, new Date('2026-01-03'));
  consume(10);

  const sumOfBatchQuantities = mockBatches.reduce((sum, b) => sum + b.quantity, 0);
  assert.equal(sumOfBatchQuantities, itemStock);
  assert.equal(itemStock, 100 + 50 - 120 + 30 - 10);
});

section('── Recall lookup: affected patients derivation ─────────────────────');

type MockCustodyEvent = {
  batchId: string;
  type: 'CONSUME' | 'RECEIVE' | 'RETURN' | 'RECALL';
  patientId: string | null;
  patientName: string | null;
  createdAt: Date;
};

function simRecallLookup(batchIds: string[], events: MockCustodyEvent[]) {
  return events
    .filter((e) => batchIds.includes(e.batchId) && e.type === 'CONSUME' && e.patientId)
    .map((e) => ({ patientId: e.patientId, patientName: e.patientName, applicationDate: e.createdAt, batchId: e.batchId }));
}

test('recall lookup returns the affected patients and their application dates', () => {
  const events: MockCustodyEvent[] = [
    { batchId: 'batch-1', type: 'CONSUME', patientId: 'patient-1', patientName: 'Ayşe Yılmaz', createdAt: new Date('2026-01-10') },
    { batchId: 'batch-1', type: 'CONSUME', patientId: 'patient-2', patientName: 'Mehmet Demir', createdAt: new Date('2026-01-12') },
    { batchId: 'batch-1', type: 'RECEIVE', patientId: null, patientName: null, createdAt: new Date('2026-01-01') },
    { batchId: 'batch-2', type: 'CONSUME', patientId: 'patient-3', patientName: 'Other Lot Patient', createdAt: new Date('2026-01-15') },
  ];
  const affected = simRecallLookup(['batch-1'], events);
  assert.equal(affected.length, 2, 'RECEIVE events and other lots must be excluded');
  assert.deepEqual(
    affected.map((a) => a.patientId).sort(),
    ['patient-1', 'patient-2'],
  );
  assert.deepEqual(affected.find((a) => a.patientId === 'patient-1')?.applicationDate, new Date('2026-01-10'));
});

test('recall lookup is refused for a warehouse role (mayViewSubjectLinkage gate)', () => {
  assert.equal(mayViewSubjectLinkage('WAREHOUSE_STAFF'), false);
  assert.equal(mayViewSubjectLinkage('WAREHOUSE_MANAGER'), false);
  assert.equal(mayViewSubjectLinkage('ASSISTANT'), false);
});

test('recall lookup is permitted for clinical/management roles', () => {
  for (const role of ['PRACTITIONER', 'SITE_MANAGER', 'OWNER', 'ORG_ADMIN'] as const) {
    assert.equal(mayViewSubjectLinkage(role), true, `${role} must be allowed to see recall patient linkage`);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Part 3 — source regression (real route files)
// ═══════════════════════════════════════════════════════════════════════════

section('── inventoryBatches.ts — permission gates (source regression) ──────');

const batchesSrc = src('../routes/inventoryBatches.ts');
const recallSrc = src('../routes/inventoryRecall.ts');

function routeBlock(fileSrc: string, startMarker: string, endMarker?: string) {
  const start = fileSrc.indexOf(startMarker);
  assert.ok(start >= 0, `marker not found: ${startMarker}`);
  const end = endMarker ? fileSrc.indexOf(endMarker, start + startMarker.length) : undefined;
  return end && end > start ? fileSrc.slice(start, end) : fileSrc.slice(start);
}

test("GET /inventory/items/:itemId/batches requires 'inventory.read'", () => {
  const block = routeBlock(batchesSrc, "'/inventory/items/:itemId/batches'", 'router.post(');
  assert.match(block, /requireInventoryProPermission\('inventory\.read'\)/);
});

test("POST /inventory/items/:itemId/batches requires 'inventory.receive'", () => {
  const block = routeBlock(batchesSrc, "router.post(\n  '/inventory/items/:itemId/batches'", "router.get(\n  '/inventory/batches/expiring'");
  assert.match(block, /requireInventoryProPermission\('inventory\.receive'\)/);
});

test("GET /inventory/batches/expiring requires 'inventory.expiry.read'", () => {
  const block = routeBlock(batchesSrc, "'/inventory/batches/expiring'", "'/inventory/batches/expired'");
  // ORG-ALL-CLINICS-001: the aggregate-read variant carries the SAME permission (and delegates to requireInventoryProPermission for any
  // non-aggregate request — pinned in inventoryRecordScopedGate.test.ts).
  assert.match(block, /requireProAggregateRead\('inventory\.expiry\.read'\)/);
});

test("GET /inventory/batches/expired requires 'inventory.expiry.read'", () => {
  const block = routeBlock(batchesSrc, "'/inventory/batches/expired'", "'/inventory/batches/:id/quarantine'");
  assert.match(block, /requireProAggregateRead\('inventory\.expiry\.read'\)/);
});

test("PATCH /inventory/batches/:id/quarantine requires 'inventory.product.manage'", () => {
  const block = routeBlock(batchesSrc, "'/inventory/batches/:id/quarantine'");
  assert.match(block, /requireInventoryProPermission\('inventory\.product\.manage'\)/);
});

// EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section E) — this endpoint used to be a
// bare status flip: optional reason, no AuditLog row, no transaction. Now
// matches POST /inventory/recall/register's own contract.
const quarantineBlock = routeBlock(batchesSrc, "router.patch(\n  '/inventory/batches/:id/quarantine'", 'export default router');

test('PATCH .../quarantine requires a non-empty reason (400 before any write)', () => {
  assert.match(quarantineBlock, /if \(!reason\)/);
  assert.match(quarantineBlock, /'INVENTORY_QUARANTINE_REASON_REQUIRED'/);
});

test('PATCH .../quarantine writes the status change and the AuditLog row in ONE transaction', () => {
  assert.match(quarantineBlock, /prisma\.\$transaction\(async \(tx\)/);
  assert.match(quarantineBlock, /tx\.inventoryBatch\.update\(/);
  assert.match(quarantineBlock, /writeAuditLogInTx\(tx,/);
  assert.match(quarantineBlock, /action:\s*'inventory_batch_quarantined'/);
  // The audit write must be INSIDE the transaction block, not after it.
  const txStart = quarantineBlock.indexOf('prisma.$transaction(async (tx)');
  const auditIdx = quarantineBlock.indexOf('writeAuditLogInTx(tx,');
  const txCallEnd = quarantineBlock.indexOf('});\n\n      res.json(updated);');
  assert.ok(txStart >= 0 && auditIdx > txStart && (txCallEnd === -1 || auditIdx < txCallEnd));
});

section('── inventoryBatches.ts — receive-batch invariants (source regression) ──');

const receiveBlock = routeBlock(batchesSrc, "router.post(\n  '/inventory/items/:itemId/batches'", "router.get(\n  '/inventory/batches/expiring'");

test('the receive route takes a FOR UPDATE lock before creating the batch', () => {
  assert.match(receiveBlock, /FOR UPDATE`/);
  const lockIdx = receiveBlock.indexOf('FOR UPDATE');
  const createIdx = receiveBlock.indexOf('inventoryBatch.create(');
  assert.ok(lockIdx >= 0 && createIdx > lockIdx, 'the lock must be taken before the batch is created');
});

test('the receive route calls assertLotDataForTrackingType before creating the batch', () => {
  const assertIdx = receiveBlock.indexOf('assertLotDataForTrackingType(');
  const createIdx = receiveBlock.indexOf('inventoryBatch.create(');
  assert.ok(assertIdx >= 0 && assertIdx < createIdx);
});

test('the receive route writes the InventoryBatch, the InventoryTransaction(type in, batchId), and the currentStock increment inside ONE prisma.$transaction', () => {
  assert.match(receiveBlock, /prisma\.\$transaction\(async \(tx\)/);
  assert.match(receiveBlock, /tx\.inventoryBatch\.create\(/);
  assert.match(receiveBlock, /tx\.inventoryTransaction\.create\(/);
  assert.match(receiveBlock, /type:\s*'in'/);
  assert.match(receiveBlock, /batchId:\s*batch\.id/);
  assert.match(receiveBlock, /currentStock:\s*\{\s*increment:\s*qty\s*\}/);
});

test('a P2002 on batch creation is translated to INVENTORY_BATCH_DUPLICATE_SERIAL (409), never left to leak as a raw 500', () => {
  assert.match(receiveBlock, /isPrismaKnownError\(err, 'P2002'\)/);
  assert.match(receiveBlock, /status\(409\)\.json\(\{[\s\S]{0,200}code:\s*'INVENTORY_BATCH_DUPLICATE_SERIAL'/);
  const p2002Idx = receiveBlock.indexOf("isPrismaKnownError(err, 'P2002')");
  const generic500Idx = receiveBlock.indexOf('Failed to receive batch');
  assert.ok(p2002Idx >= 0 && generic500Idx > p2002Idx, 'the specific P2002 branch must be checked before falling through to the generic 500');
});

section('── inventoryRecall.ts — permission gates and legal-safety pattern ───');

test("POST /inventory/recall/lookup requires 'inventory.read'", () => {
  const block = routeBlock(recallSrc, "'/inventory/recall/lookup'", "'/inventory/recall/register'");
  assert.match(block, /requireInventoryProPermission\('inventory\.read'\)/);
});

test('recall lookup explicitly checks mayViewSubjectLinkage and refuses with 403 before running any query', () => {
  const block = routeBlock(recallSrc, "'/inventory/recall/lookup'", "'/inventory/recall/register'");
  const gateIdx = block.indexOf('mayViewSubjectLinkage(role)');
  const queryIdx = block.indexOf('inventoryBatch.findMany(');
  assert.ok(gateIdx >= 0, 'expected an explicit mayViewSubjectLinkage(role) check');
  assert.ok(queryIdx > gateIdx, 'the patient-linkage gate must run before any batch/custody query');
  assert.match(block, /status\(403\)/);
});

test("POST /inventory/recall/register requires 'inventory.product.manage'", () => {
  const block = routeBlock(recallSrc, "'/inventory/recall/register'", "'/inventory/recall/:batchId/impact'");
  assert.match(block, /requireInventoryProPermission\('inventory\.product\.manage'\)/);
});

test('recall register sets recalledAt/recallReference/status=recalled, writes a RECALL custody event per active parcel, and an AuditLog row, in ONE transaction', () => {
  const block = routeBlock(recallSrc, "'/inventory/recall/register'", "'/inventory/recall/:batchId/impact'");
  assert.match(block, /prisma\.\$transaction\(async \(tx\)/);
  assert.match(block, /status:\s*'recalled'/);
  assert.match(block, /recalledAt/);
  assert.match(block, /recallReference/);
  assert.match(block, /type:\s*'RECALL'/);
  assert.match(block, /writeAuditLogInTx\(tx,/);
});

test("GET /inventory/recall/:batchId/impact requires 'inventory.report.read'", () => {
  const block = routeBlock(recallSrc, "'/inventory/recall/:batchId/impact'");
  assert.match(block, /requireInventoryProPermission\('inventory\.report\.read'\)/);
});

test('every inventoryBatches.ts / inventoryRecall.ts route reads its site from inventoryContext(req), never from a raw req.body/query.siteId', () => {
  for (const fileSrc of [batchesSrc, recallSrc]) {
    assert.match(fileSrc, /inventoryContext\(req\)/);
    assert.equal(/where:\s*\{[^}]*siteId:\s*req\.(body|query)\.siteId/.test(fileSrc), false);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// EPIC-05-INV-CUSTODY-UX-RBAC-001-R2 (Section E) — release-from-quarantine,
// and the R2 recall-downgrade guard on quarantine. Source regression, same
// technique as the quarantine block above (no live Postgres in this task's
// environment).
// ═══════════════════════════════════════════════════════════════════════════

section('── inventoryBatches.ts — R2: recalled batch cannot be re-quarantined ──');

test('PATCH .../quarantine refuses a batch whose current status is `recalled` (409, before any write)', () => {
  assert.match(quarantineBlock, /if \(batch\.status === 'recalled'\)/);
  assert.match(quarantineBlock, /'INVENTORY_BATCH_ALREADY_RECALLED'/);
  const guardIdx = quarantineBlock.indexOf("batch.status === 'recalled'");
  const updateIdx = quarantineBlock.indexOf('tx.inventoryBatch.update(');
  assert.ok(guardIdx >= 0 && updateIdx > guardIdx, 'the recalled-status guard must run before the status update');
});

test('PATCH .../quarantine still allows an `active` or already-`quarantined` batch (no status guard added for those)', () => {
  // The ONLY explicit status check added is against 'recalled' — an active or
  // already-quarantined batch must reach the update unconditionally, exactly
  // as R1 left it.
  const guardBlock = quarantineBlock.slice(
    quarantineBlock.indexOf("if (batch.status === 'recalled')"),
    quarantineBlock.indexOf('const result = await tx.inventoryBatch.update('),
  );
  assert.doesNotMatch(guardBlock, /status === 'active'/);
  assert.doesNotMatch(guardBlock, /status === 'quarantined'/);
});

section('── inventoryBatches.ts — R2: PATCH /inventory/batches/:id/release ────');

test("PATCH /inventory/batches/:id/release requires 'inventory.product.manage'", () => {
  const block = routeBlock(batchesSrc, "'/inventory/batches/:id/release'");
  assert.match(block, /requireInventoryProPermission\('inventory\.product\.manage'\)/);
});

const releaseBlock = routeBlock(batchesSrc, "router.patch(\n  '/inventory/batches/:id/release'", 'export default router');

test('PATCH .../release requires a non-empty reason (400 before any write)', () => {
  assert.match(releaseBlock, /if \(!reason\)/);
  assert.match(releaseBlock, /'INVENTORY_RELEASE_REASON_REQUIRED'/);
});

test('PATCH .../release ONLY accepts a currently-`quarantined` batch (409 INVENTORY_BATCH_NOT_QUARANTINED otherwise) — a `recalled` batch can never reach `active` through this route', () => {
  assert.match(releaseBlock, /if \(batch\.status !== 'quarantined'\)/);
  assert.match(releaseBlock, /'INVENTORY_BATCH_NOT_QUARANTINED'/);
  const guardIdx = releaseBlock.indexOf("batch.status !== 'quarantined'");
  const updateIdx = releaseBlock.indexOf('tx.inventoryBatch.update(');
  assert.ok(guardIdx >= 0 && updateIdx > guardIdx, 'the quarantined-only guard must run before the status update');
});

test('PATCH .../release flips status to `active` and writes the AuditLog row in ONE transaction — quantity is never touched', () => {
  assert.match(releaseBlock, /prisma\.\$transaction\(async \(tx\)/);
  assert.match(releaseBlock, /status:\s*'active'/);
  assert.match(releaseBlock, /writeAuditLogInTx\(tx,/);
  assert.match(releaseBlock, /action:\s*'inventory_batch_released'/);
  assert.doesNotMatch(releaseBlock, /quantity:/);
  const txStart = releaseBlock.indexOf('prisma.$transaction(async (tx)');
  const auditIdx = releaseBlock.indexOf('writeAuditLogInTx(tx,');
  assert.ok(txStart >= 0 && auditIdx > txStart, 'the audit write must be inside the transaction');
});

test('PATCH .../release never touches InventoryCustodyRecord/InventoryCustodyEvent (pure lifecycle-status flip)', () => {
  assert.doesNotMatch(releaseBlock, /inventoryCustodyRecord/);
  assert.doesNotMatch(releaseBlock, /inventoryCustodyEvent/);
});

