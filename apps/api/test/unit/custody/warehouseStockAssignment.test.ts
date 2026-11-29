/**
 * inventoryWarehouseStockAssignment.test.ts — EPIC-05-CUSTODY-QUANTITY-001,
 * the quantity-stock -> custody bridge, DECISION-LOGIC half.
 *
 * Run with: cd server && npx tsx src/tests/inventoryWarehouseStockAssignment.test.ts
 *
 * WHAT THIS FILE PROVES
 * ---------------------
 * Two things, neither of which needs a database:
 *
 *   A. `computeUnmaterializedWarehouseStock` — the pure derivation the whole
 *      bridge rests on. It decides how much stock may be materialized into
 *      custody, so every off-by-one here is a double-assignment in
 *      production.
 *
 *   B. SOURCE INVARIANTS of custodyService.ts's own bridge implementation
 *      that a DB test cannot observe by construction: that the write path
 *      takes the InventoryItem FOR UPDATE lock BEFORE it reads anything the
 *      eligibility decision depends on, that it never touches
 *      `currentStock`, that it goes through `applyTransition` rather than
 *      writing the custody row's location itself, and that the new routes
 *      are gated on the same permission the existing transfer route uses.
 *      These are read off the real source, the same technique
 *      inventoryRouteMountOrder.test.ts uses.
 *
 * The DB-backed proof (real Postgres, real route chain, real concurrency)
 * lives in dbVerification/inventoryStockAssignmentDb.test.ts.
 *
 * NOTE ON CRLF: the source files use CRLF line endings, so every source read
 * below is normalized before any line- or window-based reasoning. Matching on
 * raw `\n` would produce one giant "line" and make the assertions vacuous.
 */
// Ported from NoraMedi server/src/tests/inventoryWarehouseStockAssignment.test.ts @35fe2b53 — tsx/node:assert script → vitest (every assertion kept; clinic/role names mapped).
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
import { computeUnmaterializedWarehouseStock } from '../../../src/services/inventory/stockAvailability.js';






function readSource(relative: string): string {
  return readFileSync(fileURLToPath(new URL(mapSrc(relative), import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
}

async function main() {
  console.log('inventoryWarehouseStockAssignment — EPIC-05-CUSTODY-QUANTITY-001');

  // ── A. The pure derivation ───────────────────────────────────────────────
  section('A. computeUnmaterializedWarehouseStock');

  test('THE PRODUCTION CASE: 120 in stock, zero custody records => all 120 assignable', () => {
    assert.equal(
      computeUnmaterializedWarehouseStock({
        currentStock: 120,
        heldOutsideWarehouse: 0,
        warehouseCustodyQuantity: 0,
      }),
      120,
    );
  });

  test('after 10 are assigned to staff, exactly 110 remain assignable', () => {
    // The assigned 10 now live in a STAFF custody record, so they are counted
    // in heldOutsideWarehouse — not in warehouseCustodyQuantity.
    assert.equal(
      computeUnmaterializedWarehouseStock({
        currentStock: 120,
        heldOutsideWarehouse: 10,
        warehouseCustodyQuantity: 0,
      }),
      110,
    );
  });

  test('stock fully backed by WAREHOUSE custody records is NOT assignable through this bridge', () => {
    // A purchase-invoice receipt writes both the stock increment AND the
    // WAREHOUSE custody record. Materializing again would duplicate it — the
    // record-based transferCustody path owns this stock.
    assert.equal(
      computeUnmaterializedWarehouseStock({
        currentStock: 120,
        heldOutsideWarehouse: 0,
        warehouseCustodyQuantity: 120,
      }),
      0,
    );
  });

  test('a MIXED item offers only the part no custody record covers', () => {
    assert.equal(
      computeUnmaterializedWarehouseStock({
        currentStock: 120,
        heldOutsideWarehouse: 15,
        warehouseCustodyQuantity: 25,
      }),
      80,
    );
  });

  test('NO DOUBLE-SPEND: the two sources sum to at most currentStock', () => {
    // The invariant that makes "record path OR bridge path, never both" safe.
    for (const [held, warehouse] of [[0, 0], [10, 0], [0, 40], [15, 25], [60, 60]]) {
      const bridge = computeUnmaterializedWarehouseStock({
        currentStock: 120,
        heldOutsideWarehouse: held,
        warehouseCustodyQuantity: warehouse,
      });
      assert.ok(
        bridge + held + warehouse <= 120,
        `bridge(${bridge}) + held(${held}) + warehouse(${warehouse}) exceeds currentStock`,
      );
    }
  });

  test('CLAMPED AT ZERO: custody exceeding currentStock offers nothing, never a negative', () => {
    // Reachable through ordinary use: treatmentStockDeduction.ts and
    // routes/inventory.ts 'out'/'adjustment' decrement currentStock without
    // touching custody records, so `sum(custody) <= currentStock` is NOT an
    // enforced invariant. Received 120 into custody, then consumed 20 through
    // a treatment => currentStock 100 against 120 units of custody.
    assert.equal(
      computeUnmaterializedWarehouseStock({
        currentStock: 100,
        heldOutsideWarehouse: 0,
        warehouseCustodyQuantity: 120,
      }),
      0,
    );
    assert.equal(
      computeUnmaterializedWarehouseStock({
        currentStock: 0,
        heldOutsideWarehouse: 5,
        warehouseCustodyQuantity: 0,
      }),
      0,
    );
  });

  test('zero stock offers nothing', () => {
    assert.equal(
      computeUnmaterializedWarehouseStock({
        currentStock: 0,
        heldOutsideWarehouse: 0,
        warehouseCustodyQuantity: 0,
      }),
      0,
    );
  });

  test('fractional stock (a base-unit conversion remainder) is preserved, not rounded', () => {
    const result = computeUnmaterializedWarehouseStock({
      currentStock: 12.5,
      heldOutsideWarehouse: 2.5,
      warehouseCustodyQuantity: 0,
    });
    assert.ok(Math.abs(result - 10) < 1e-9, `expected ~10, got ${result}`);
  });

  // ── B. Service source invariants ─────────────────────────────────────────
  section('B. custodyService.ts — assignWarehouseStockToStaff invariants');

  const serviceSrc = readSource('../services/inventory/custodyService.ts');
  const fnStart = serviceSrc.indexOf('export async function assignWarehouseStockToStaff');
  assert.ok(fnStart >= 0, 'assignWarehouseStockToStaff is not exported from custodyService.ts');
  // Bounded by the next top-level export so nothing from a neighbouring
  // function can satisfy an assertion below by accident.
  const fnEndMarker = serviceSrc.indexOf('\nexport ', fnStart + 10);
  const fnBody = serviceSrc.slice(fnStart, fnEndMarker > 0 ? fnEndMarker : serviceSrc.length);

  test('the transaction takes the InventoryItem FOR UPDATE lock', () => {
    assert.match(
      fnBody,
      /SELECT id FROM "InventoryItem" WHERE id = \$\{itemId\} AND "siteId" = \$\{siteId\} FOR UPDATE/,
    );
  });

  test('CONCURRENCY: the lock is taken BEFORE currentStock and the custody aggregate are read', () => {
    const lockIdx = fnBody.indexOf('FOR UPDATE');
    const stockReadIdx = fnBody.indexOf('tx.inventoryItem.findUniqueOrThrow');
    const aggregateIdx = fnBody.indexOf('readCustodyQuantities(tx');
    assert.ok(lockIdx >= 0 && stockReadIdx >= 0 && aggregateIdx >= 0, 'expected reads are missing');
    assert.ok(lockIdx < stockReadIdx, 'currentStock is read before the row lock — the race is open');
    assert.ok(lockIdx < aggregateIdx, 'the custody aggregate is read before the row lock — the race is open');
  });

  test('the eligibility decision uses the shared pure derivation, not an inline formula', () => {
    assert.match(fnBody, /computeUnmaterializedWarehouseStock\(\{/);
    assert.match(fnBody, /if \(quantity > eligible\)/);
    assert.match(fnBody, /INSUFFICIENT_WAREHOUSE_STOCK/);
  });

  test('STOCK INVARIANT: the bridge never writes currentStock, an InventoryTransaction, or a batch quantity', () => {
    assert.ok(!/currentStock:\s*\{/.test(fnBody), 'the bridge must never mutate currentStock');
    assert.ok(!fnBody.includes('inventoryTransaction.create'), 'the bridge must never write an InventoryTransaction');
    assert.ok(!fnBody.includes('inventoryBatch.update'), 'the bridge must never mutate a batch quantity');
  });

  test('the STATE MACHINE is not bypassed — the move goes through applyTransition', () => {
    assert.match(fnBody, /applyTransition\(\s*\n?\s*tx,/);
    assert.match(fnBody, /'TRANSFER',/);
    assert.match(fnBody, /\{ location: 'STAFF', custodianUserId: toCustodianUserId \}/);
    // applyTransition is what calls evaluateTransition + assertCustodianInSite;
    // the bridge must never write the record's location itself.
    assert.ok(
      !/inventoryCustodyRecord\.update\(/.test(fnBody),
      'the bridge must not write the custody record location directly',
    );
  });

  test('the WAREHOUSE record is created through the shared receiveIntoWarehouseInTx writer', () => {
    assert.match(fnBody, /receiveIntoWarehouseInTx\(tx, \{/);
    assert.ok(
      !/inventoryCustodyRecord\.create\(/.test(fnBody),
      'the bridge must not hand-write a custody record — it must reuse the RECEIVE writer',
    );
  });

  // DELIBERATELY REPLACED in EPIC-05-TRACE-UNIT-001, and left STRONGER.
  //
  // The pre-existing assertion pinned "LOT/SERIALIZED are refused outright"
  // (`item.trackingType !== 'QUANTITY'` -> STOCK_ASSIGNMENT_REQUIRES_QUANTITY_TRACKING).
  // The REASON for that refusal was never "lots may not be assigned" — it was
  // "an anonymous currentStock remainder cannot be attributed to a lot without
  // INVENTING one", and inventing a lot is what this suite existed to prevent.
  //
  // That property is unchanged and is what the replacement asserts: the lot is
  // still never inferred. It is now SUPPLIED by the caller (`batchId`), which
  // is the one way to assign lot stock without guessing — so the refusal moved
  // from "LOT is refused" to "LOT without a named batch is refused", and a
  // QUANTITY item that is handed a batchId is refused too (it has no lots, so
  // naming one can only be a client error). SERIALIZED additionally may never
  // produce a custody record of quantity != 1.
  test('a lot is never INFERRED: LOT/SERIALIZED must name their batch, QUANTITY must not', () => {
    assert.match(fnBody, /STOCK_ASSIGNMENT_REQUIRES_BATCH/);
    assert.match(fnBody, /STOCK_ASSIGNMENT_BATCH_NOT_APPLICABLE/);
    assert.match(fnBody, /item\.trackingType !== 'QUANTITY' && requestedBatchId === null/);
    assert.match(fnBody, /item\.trackingType === 'QUANTITY' && requestedBatchId !== null/);
    // The named batch is resolved by id AND siteId AND itemId together —
    // a batch from another site, or from another item, is not found.
    assert.match(fnBody, /where: \{ id: requestedBatchId, siteId, itemId \}/);
    // The lot identity is carried ONTO the materialized parcel, not dropped.
    assert.match(fnBody, /batchId: requestedBatchId,/);
    assert.ok(
      !/STOCK_ASSIGNMENT_REQUIRES_QUANTITY_TRACKING/.test(fnBody),
      'the blanket LOT/SERIALIZED refusal must be gone, not merely unreachable',
    );
  });

  test('SERIALIZED can never be materialized into a custody record of quantity != 1', () => {
    assert.match(fnBody, /SERIALIZED_BATCH_NOT_A_SINGLE_UNIT/);
    assert.match(fnBody, /batchEligible !== 1/);
    assert.match(fnBody, /quantity !== 1/);
    assert.match(fnBody, /SERIALIZED_CUSTODY_NOT_SPLITTABLE/);
  });

  test('the expired-lot refusal reuses the ONE canonical guard, never a second expiry rule', () => {
    assert.match(fnBody, /assertBatchUsable\(batch, \{/);
    assert.match(fnBody, /permissions: args\.actorPermissions/);
    // And a non-active (quarantined/recalled/depleted) batch is refused too.
    assert.match(fnBody, /batch\.status !== 'active'/);
    assert.match(fnBody, /BATCH_NOT_ASSIGNABLE/);
    assert.ok(
      !/expiryDate.*getTime\(\)/.test(fnBody),
      'the assignment path must not re-derive its own expiry comparison',
    );
  });

  test('a replay must match the lot too, not just item/quantity/recipient', () => {
    assert.match(fnBody, /existing\.batchId !== requestedBatchId/);
  });

  test('IDEMPOTENCY: the parcel qrCode is derived from requestId and the unique collision is answered as a replay', () => {
    assert.match(fnBody, /const qrCode = requestId \? `\$\{STOCK_ASSIGNMENT_QR_PREFIX\}\$\{requestId\}` : generateParcelQrCode\(\);/);
    assert.match(fnBody, /err\.code === 'P2002'/);
    assert.match(fnBody, /replayed: true/);
    // A requestId reused across DIFFERENT items must not silently replay
    // someone else's assignment.
    assert.match(fnBody, /existing\.itemId !== itemId/);
    assert.match(fnBody, /ASSIGNMENT_REQUEST_ID_CONFLICT/);
  });

  test('a replay never re-notifies the recipient', () => {
    const notifyIdx = fnBody.indexOf('notifyCustodyAssignment({');
    const txEndIdx = fnBody.indexOf('throw err;');
    assert.ok(notifyIdx >= 0 && txEndIdx >= 0, 'expected structure is missing');
    assert.ok(
      notifyIdx > txEndIdx,
      'the notification must live after the transaction/replay handling, so a replay returns before reaching it',
    );
  });

  // DELIBERATELY UPDATED in EPIC-05-TRACE-UNIT-001 (identifier convergence).
  //
  // What this test protects has NOT changed: a client-supplied `requestId`
  // must never be craftable into a code that some OTHER writer could also
  // mint. That is why `SA-` is server-owned and derived, and it still is.
  //
  // What changed is the other side of the comparison. purchasing.ts used to
  // mint its own `PI-<uuid>`; it now calls the canonical generateParcelQrCode()
  // like every other NEW parcel. `PI-` was never an idempotency namespace — it
  // only made provenance readable off the printed code, and provenance is
  // carried authoritatively by the RECEIVE event's `purchase_invoice:<id>`
  // reason (asserted below). Existing `PI-` codes are never rewritten and keep
  // resolving; only newly minted codes converge.
  test('the SA- idempotency namespace stays server-owned and distinct from the canonical generator', () => {
    assert.match(serviceSrc, /const STOCK_ASSIGNMENT_QR_PREFIX = 'SA-';/);
    const resolverSrc = readSource('../services/inventory/scanResolver.ts');
    assert.match(resolverSrc, /return `NM-\$\{crypto\.randomUUID\(\)\}`;/);

    const purchasingSrc = readSource('../services/inventory/purchasing.ts');
    // CONVERGED: purchasing mints no namespace of its own any more.
    assert.match(purchasingSrc, /qrCode: generateParcelQrCode\(\),/);
    assert.ok(
      !/`PI-\$\{/.test(purchasingSrc),
      'purchasing.ts must no longer mint its own qrCode namespace for NEW parcels',
    );
    // ...and the provenance the prefix used to carry is still recorded, on
    // the RECEIVE event where it is queryable rather than in a printed string.
    assert.match(purchasingSrc, /reason: `purchase_invoice:\$\{args\.invoiceId\}`/);
  });

  test('a client-supplied requestId is shape-restricted before it reaches the qrCode', () => {
    assert.match(serviceSrc, /const REQUEST_ID_PATTERN = \/\^\[A-Za-z0-9_-\]\{8,64\}\$\/;/);
    assert.match(fnBody, /!REQUEST_ID_PATTERN\.test\(requestId\)/);
  });

  // ── C. Route gating ──────────────────────────────────────────────────────
  section('C. routes/inventoryCustody.ts — permission parity');

  const routesSrc = readSource('../routes/inventoryCustody.ts');

  test('both new routes are gated on inventory.transfer.create — the SAME verb /transfer uses', () => {
    const transferGate = routesSrc.match(
      /router\.post\(\s*'\/inventory\/custody\/transfer',\s*requireInventoryProPermission\('([^']+)'\)/,
    );
    assert.ok(transferGate, 'the pre-existing /transfer gate could not be read');
    assert.equal(transferGate![1], 'inventory.transfer.create');

    // Both new routes must keep this file's SINGLE-LINE
    // `router.<verb>('<path>', requireInventoryProPermission('<perm>'), …` shape:
    // inventoryCustodyFlow.test.ts's "no bare router.post" guard and its
    // per-route gate table both read only the line following the marker, so a
    // multi-line signature reads there as an unguarded route even with the
    // middleware present. Asserting the shape here keeps that guard strict.
    const readGate = routesSrc.match(
      /router\.get\('\/inventory\/custody\/assignable-stock\/:itemId', requireInventoryProPermission\('([^']+)'\)/,
    );
    assert.ok(readGate, 'the assignable-stock read route is not behind a single-line requireInventoryProPermission');
    assert.equal(readGate![1], 'inventory.transfer.create');

    const writeGate = routesSrc.match(
      /router\.post\('\/inventory\/custody\/assign-from-stock', requireInventoryProPermission\('([^']+)'\)/,
    );
    assert.ok(writeGate, 'the assign-from-stock route is not behind a single-line requireInventoryProPermission');
    assert.equal(writeGate![1], 'inventory.transfer.create');
  });

  test('TENANT SCOPE: both routes derive siteId from inventoryContext(req), never from the body', () => {
    const readStart = routesSrc.indexOf("router.get('/inventory/custody/assignable-stock/:itemId'");
    const readBody = routesSrc.slice(readStart, routesSrc.indexOf("// ── GET /api/inventory/custody/:id", readStart));
    assert.match(readBody, /const \{ siteId \} = inventoryContext\(req\);/);
    assert.ok(!/req\.body/.test(readBody), 'a GET route must not read siteId (or anything) from the body');

    const writeStart = routesSrc.indexOf("router.post('/inventory/custody/assign-from-stock'");
    const writeBody = routesSrc.slice(writeStart, routesSrc.indexOf('// ── POST /api/inventory/custody/handover', writeStart));
    // actorContext(req) is the ONLY source of siteId/organizationId/actor —
    // the body may name an item, a quantity and a recipient, never a tenant.
    assert.match(writeBody, /\.\.\.actorContext\(req\),/);
    assert.ok(!/siteId:\s*req\.body/.test(writeBody), 'siteId must never come from the request body');
    assert.ok(!/organizationId:\s*req\.body/.test(writeBody), 'organizationId must never come from the request body');
  });

  test('an absent/malformed quantity is judged by the service, never defaulted by the route', () => {
    const writeStart = routesSrc.indexOf("router.post('/inventory/custody/assign-from-stock'");
    const writeBody = routesSrc.slice(writeStart, routesSrc.indexOf('// ── POST /api/inventory/custody/handover', writeStart));
    assert.match(writeBody, /const quantity = quantizeInput\(req\.body\?\.quantity\);/);
    assert.ok(!/quantity\s*\|\|\s*/.test(writeBody), 'quantity must not be defaulted with ||');
    assert.ok(!/quantity\s*\?\?\s*/.test(writeBody), 'quantity must not be defaulted with ??');
  });

  test('both new routes are listed in inventoryCustodyFlow.test.ts\'s own gate table (the guards cannot drift apart)', () => {
    const flowSrc = readSource('../../unit/custody/custodyFlow.test.ts');
    assert.match(
      flowSrc,
      /\["router\.get\('\/inventory\/custody\/assignable-stock\/:itemId',", 'inventory\.transfer\.create'\]/,
    );
    assert.match(
      flowSrc,
      /\["router\.post\('\/inventory\/custody\/assign-from-stock',", 'inventory\.transfer\.create'\]/,
    );
  });

  // Rewritten in EPIC-05-TRACE-UNIT-001 to assert the PROPERTY rather than a
  // count. The original pinned "exactly 2 occurrences", which meant every
  // future route that correctly translates CustodyServiceError broke it — a
  // guard that fails on compliance rather than on regression. The property it
  // was actually protecting is "no route that calls a custody service may let
  // a typed refusal fall through to a bare 500", so that is what is checked:
  // every handler naming a custody-service entry point must also name the
  // translation, and the translation shape itself is still pinned.
  test('typed CustodyServiceError codes reach the client instead of a bare 500', () => {
    const CUSTODY_SERVICE_ROUTES = [
      "router.get('/inventory/custody/assignable-stock/:itemId'",
      "router.post('/inventory/custody/assign-from-stock'",
      "router.post('/inventory/custody/labels'",
    ];
    for (const marker of CUSTODY_SERVICE_ROUTES) {
      const start = routesSrc.indexOf(marker);
      assert.ok(start >= 0, `route not found: ${marker}`);
      const end = routesSrc.indexOf('\n});', start);
      const handler = routesSrc.slice(start, end);
      assert.match(
        handler,
        /err instanceof CustodyServiceError/,
        `${marker} must translate CustodyServiceError instead of falling through to a 500`,
      );
    }
    assert.match(routesSrc, /res\.status\(err\.statusCode\)\.json\(\{ error: err\.message, code: err\.code \}\)/);
  });

  // ── D. The route the gap came from is untouched ──────────────────────────
  section('D. no regression in the paths that created the gap');

  const inventoryRoutesSrc = readSource('../routes/inventory.ts');

  test('manual stock-in/out still writes NO custody record — EPIC-05-CUSTODY-QUANTITY-002 taught OUT to READ outstanding custody as a ceiling, but never to WRITE one', () => {
    // EPIC-05-CUSTODY-QUANTITY-002 (2026-08-31): the OUT branch now reads
    // readCustodyQuantities(tx, ...) to bound the movement by outstanding
    // custody (see stockAvailability.ts / the DB suite's section H), so a
    // blanket "no mention of custody at all" ban is no longer the right
    // guard. What must still hold — and is asserted explicitly below — is
    // that this route never WRITES/materializes a custody record;
    // materialization stays exclusively assign-from-stock's job.
    // EPIC-05-TRACE-UNIT-001-R6: the ceiling is now applied through
    // custodyService.readManualOutUnlabeledCapacityInTx — the SAME
    // readCustodyQuantities + computeUnmaterializedWarehouseStock derivation,
    // still read inside the route's transaction after the item lock, now
    // bounding the movement's explicit UNLABELED part (labeled units leave
    // only as exact, operator-named identities through applyTransition —
    // never a custody row written by this route).
    const txStart = inventoryRoutesSrc.indexOf("router.post('/inventory/:id/transactions'");
    const txBody = inventoryRoutesSrc.slice(txStart, inventoryRoutesSrc.indexOf("router.get('/inventory/:id/transactions'"));
    assert.ok(
      /readManualOutUnlabeledCapacityInTx\(tx, \{/.test(txBody),
      'expected the EPIC-05-CUSTODY-QUANTITY-002 read-only outstanding-custody ceiling check to be present',
    );
    const custodySvcSrc = readSource('../services/inventory/custodyService.ts');
    const capacityFn = custodySvcSrc.slice(custodySvcSrc.indexOf('export async function readManualOutUnlabeledCapacityInTx'));
    assert.match(capacityFn, /readCustodyQuantities\(tx, siteId, itemId\)/);
    assert.match(capacityFn, /computeUnmaterializedWarehouseStock\(\{/);
    assert.ok(
      !/custodyRecord\.(create|update|updateMany|createMany|delete|upsert)\(/i.test(txBody),
      'the stock-transaction route must still never WRITE a custody record — materialization stays exclusively assign-from-stock\'s job',
    );
  });

  test('purchasing still writes its WAREHOUSE custody record, now through the shared writer', () => {
    const purchasingSrc = readSource('../services/inventory/purchasing.ts');
    assert.match(purchasingSrc, /receiveIntoWarehouseInTx\(tx, \{/);
    assert.match(purchasingSrc, /reason: `purchase_invoice:\$\{args\.invoiceId\}`/);
    // Still inside the caller's own transaction — never its own.
    assert.ok(
      !/receiveIntoWarehouse\(/.test(purchasingSrc.replace(/receiveIntoWarehouseInTx\(/g, '')),
      'purchasing must call the tx-scoped writer, never the self-transacting wrapper',
    );
  });

}

main();
