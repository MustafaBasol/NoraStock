/**
 * inventoryLabelReconciliation.test.ts — EPIC-05-TRACE-UNIT-001-R5.
 *
 * Run with: cd server && npx tsx src/tests/inventoryLabelReconciliation.test.ts
 *
 * Two halves, the same shape as its neighbour inventoryStockAvailability.ts:
 *   1. Direct unit tests of the PURE labelReconciliation.ts — the arithmetic
 *      that decides how many stickers an operator is offered.
 *   2. Source-regression assertions proving the service and the routes wire
 *      that arithmetic in, that authorization was not widened, that the read
 *      is SOURCE-AGNOSTIC, and that no schema change was smuggled in.
 *
 * The behavioural half — that the invariant holds against real rows, that a
 * purchase receipt is not double-counted, that the item lock bounds two
 * concurrent first prints — needs a database and lives in
 * dbVerification/inventoryLabelReconciliationDb.test.ts.
 */
// Ported from NoraMedi server/src/tests/inventoryLabelReconciliation.test.ts @35fe2b53 — tsx/node:assert script → vitest (every assertion kept; clinic/role names mapped).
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
  computeWarehouseLabelState,
  planWarehouseLabelPrint,
  isAggregateQuantity,
  isPhysicalIdentityQuantity,
} from '../../../src/services/inventory/labelReconciliation.js';






function src(relPath: string) {
  return readFileSync(fileURLToPath(new URL(mapSrc(relPath), import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
}

const reconSrc = src('../services/inventory/labelReconciliation.ts');
const custodySrc = src('../services/inventory/custodyService.ts');
const routeSrc = src('../routes/inventoryCustody.ts');
const schemaSrc = src('../../prisma/schema.prisma');

/** A group's four inputs, with the boring ones defaulted. */
function state(over: Partial<Parameters<typeof computeWarehouseLabelState>[0]> = {}) {
  return computeWarehouseLabelState({
    ownedQuantity: 0,
    heldOutsideWarehouse: 0,
    labeledWarehouseQuantity: 0,
    labeledWarehouseIdentityCount: 0,
    aggregateWarehouseQuantity: 0,
    ...over,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
section('A. The two predicates — one rule, and its exact negation');

test('A1. an integer quantity above one is an AGGREGATE, and nothing else is', () => {
  for (const q of [2, 3, 30, 240]) {
    assert.equal(isAggregateQuantity(q), true, `${q} is a whole number of boxes under one code`);
  }
  for (const q of [0, 1, 0.5, 2.5, 1.0001]) {
    assert.equal(isAggregateQuantity(q), false, `${q} is not a splittable whole number of boxes`);
  }
});

test('A2. "is a physical identity" is the EXACT negation — no quantity falls in neither or both', () => {
  // The read model counts a row as labeled iff the print path would NOT split
  // it. If these two ever disagreed, the modal would offer a sticker count the
  // print path then refused to produce.
  for (const q of [0, 0.5, 1, 1.5, 2, 2.5, 3, 240, 241]) {
    assert.notEqual(
      isAggregateQuantity(q),
      isPhysicalIdentityQuantity(q),
      `${q} must fall on exactly one side`,
    );
  }
});

test('A3. a FRACTIONAL parcel is one container, not two units and a half', () => {
  // R4 settled this and R5 does not reopen it: 2.5 kg of alginate is one
  // physical thing you can put one sticker on.
  assert.equal(isPhysicalIdentityQuantity(2.5), true);
  assert.equal(isAggregateQuantity(2.5), false);
});

// ─────────────────────────────────────────────────────────────────────────────
section('B. THE INVARIANT — warehouse = labeled + unlabeled');

test('B1. the frozen product example: 10 on the shelf, nothing labeled', () => {
  const s = state({ ownedQuantity: 10 });
  assert.equal(s.warehousePhysicalQuantity, 10);
  assert.equal(s.labeledQuantity, 0);
  assert.equal(s.unlabeledQuantity, 10);
  assert.equal(s.unbackedQuantity, 10, 'stock with no custody row at all');
  assert.equal(s.aggregateQuantity, 0);
  assert.equal(s.reconciled, true);
});

test('B2. PRODUCTION ACCEPTANCE 2 — ten labeled, five arrive: 15 / 10 / 5', () => {
  // The case that makes "labeled" mean per-unit identities rather than "has a
  // custody row". If `labeled` meant the latter this would read 15/15/0 and
  // the five new boxes could never be offered a sticker.
  const s = state({
    ownedQuantity: 15,
    labeledWarehouseQuantity: 10,
    labeledWarehouseIdentityCount: 10,
  });
  assert.equal(s.warehousePhysicalQuantity, 15);
  assert.equal(s.labeledQuantity, 10);
  assert.equal(s.unlabeledQuantity, 5);
  assert.equal(s.warehousePhysicalQuantity, s.labeledQuantity + s.unlabeledQuantity);
  assert.equal(s.reconciled, true);
});

test('B3. a receipt parcel is UNLABELED-as-aggregate and leaves NOTHING unbacked', () => {
  // THE NO-DOUBLE-COUNT PROOF, in one line of arithmetic: the receipt's own
  // custody quantity is on the subtracted side, so it contributes zero to the
  // remainder that reconciliation would create rows for.
  const s = state({ ownedQuantity: 5, aggregateWarehouseQuantity: 5 });
  assert.equal(s.unlabeledQuantity, 5, 'five boxes still need stickers');
  assert.equal(s.aggregateQuantity, 5);
  assert.equal(s.unbackedQuantity, 0, 'but NONE of them needs a new custody record invented');
  assert.equal(s.reconciled, true);
});

test('B4. held-elsewhere quantity leaves the warehouse question entirely', () => {
  // 15 owned, one out with a practitioner: the warehouse modal must neither
  // count it as labeled-here nor offer it a new sticker.
  const s = state({
    ownedQuantity: 15,
    heldOutsideWarehouse: 1,
    labeledWarehouseQuantity: 14,
    labeledWarehouseIdentityCount: 14,
  });
  assert.equal(s.warehousePhysicalQuantity, 14);
  assert.equal(s.unlabeledQuantity, 0);
  assert.equal(s.reconciled, true);
});

test('B5. the two unlabeled shapes ADD — an aggregate carton plus unbacked remainder', () => {
  const s = state({ ownedQuantity: 12, aggregateWarehouseQuantity: 5 });
  assert.equal(s.aggregateQuantity, 5);
  assert.equal(s.unbackedQuantity, 7);
  assert.equal(s.unlabeledQuantity, 12);
});

// ─────────────────────────────────────────────────────────────────────────────
section('C. DRIFT is reported, never papered over');

test('C1. custody beyond the shelf clamps the remainder at zero and reports NOT reconciled', () => {
  // Reachable through ordinary use: treatment material deduction and an
  // absolute 'adjustment' both move currentStock without touching custody.
  // Ten labeled boxes against four units of stock is a real state.
  const s = state({
    ownedQuantity: 4,
    labeledWarehouseQuantity: 10,
    labeledWarehouseIdentityCount: 10,
  });
  assert.equal(s.warehousePhysicalQuantity, 4);
  assert.equal(s.unbackedQuantity, 0, 'there is nothing left to label, not a negative amount to invent');
  assert.equal(s.unlabeledQuantity, 0);
  assert.equal(s.reconciled, false, 'the caller must be able to SAY the numbers do not add up');
});

test('C2. a negative shelf is not a shelf', () => {
  const s = state({ ownedQuantity: 3, heldOutsideWarehouse: 10 });
  assert.equal(s.warehousePhysicalQuantity, 0, 'clamped — an over-held item holds nothing, not minus seven');
});

// ─────────────────────────────────────────────────────────────────────────────
section('D. The three actions, planned before anything is written');

test('D1. NEW creates the missing identities and reprints nothing', () => {
  const s = state({
    ownedQuantity: 15,
    labeledWarehouseQuantity: 10,
    labeledWarehouseIdentityCount: 10,
  });
  const plan = planWarehouseLabelPrint(s, 'NEW');
  assert.deepEqual(plan, { createCount: 5, reprintCount: 0, labelCount: 5 });
});

test('D2. EXISTING creates NOTHING — this is what makes a reprint a reprint', () => {
  const s = state({
    ownedQuantity: 15,
    labeledWarehouseQuantity: 10,
    labeledWarehouseIdentityCount: 10,
  });
  const plan = planWarehouseLabelPrint(s, 'EXISTING');
  assert.equal(plan.createCount, 0, 'a reprint may never mint an identity');
  assert.deepEqual(plan, { createCount: 0, reprintCount: 10, labelCount: 10 });
});

test('D3. ALL creates exactly what NEW would, and prints both halves', () => {
  const s = state({
    ownedQuantity: 15,
    labeledWarehouseQuantity: 10,
    labeledWarehouseIdentityCount: 10,
  });
  const all = planWarehouseLabelPrint(s, 'ALL');
  const fresh = planWarehouseLabelPrint(s, 'NEW');
  assert.equal(all.createCount, fresh.createCount, '"print everything" is not a way to remint the existing ten');
  assert.deepEqual(all, { createCount: 5, reprintCount: 10, labelCount: 15 });
});

test('D4. reprint counts IDENTITIES, not quantity — a 2.5 kg container is ONE sticker', () => {
  // The conflation this guards against would make a reprint of that container
  // ask for 2.5 labels and a cap check believe a sheet is bigger than it is.
  const s = state({
    ownedQuantity: 2.5,
    labeledWarehouseQuantity: 2.5,
    labeledWarehouseIdentityCount: 1,
  });
  assert.equal(planWarehouseLabelPrint(s, 'EXISTING').labelCount, 1);
});

test('D5. a FRACTIONAL unbacked remainder mints ONE identity, never 2.5 of one', () => {
  const s = state({ ownedQuantity: 2.5 });
  assert.equal(s.unbackedQuantity, 2.5);
  assert.equal(planWarehouseLabelPrint(s, 'NEW').createCount, 1);
});

test('D6. an integer aggregate PLUS a fractional remainder is counted per shape, not on the sum', () => {
  // The dangerous direction: 5 + 2.5 sums to a non-integer 7.5, and applying
  // the fractional rule to the SUM would plan ONE label while the write path
  // went on to create six — under-reporting the count the cap and the
  // permission check are both decided against.
  const s = state({ ownedQuantity: 7.5, aggregateWarehouseQuantity: 5 });
  assert.equal(s.aggregateQuantity, 5);
  assert.equal(s.unbackedQuantity, 2.5);
  assert.equal(s.unlabeledQuantity, 7.5);
  assert.equal(planWarehouseLabelPrint(s, 'NEW').createCount, 6, 'five from the carton, one for the container');
});

test('D7. nothing to do is nothing to do — every mode plans zero labels on an empty group', () => {
  const s = state({});
  for (const mode of ['NEW', 'EXISTING', 'ALL'] as const) {
    assert.equal(planWarehouseLabelPrint(s, mode).labelCount, 0);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
section('E. SOURCE-AGNOSTIC — how stock arrived must not reach the label decision');

test('E1. the pure model has no I/O and no acquisition concept at all', () => {
  assert.ok(!reconSrc.includes("from '"), 'labelReconciliation.ts must import nothing — it is pure arithmetic');
  for (const forbidden of ['prisma', 'invoice', 'purchase', 'import', 'transaction', 'reason']) {
    assert.ok(
      !new RegExp(`\\b${forbidden}\\b`, 'i').test(reconSrc.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')),
      `the pure model must not mention ${forbidden} in code — labeling is source-agnostic`,
    );
  }
});

test('E2. the group read decides on PHYSICAL STATE, never on how the stock arrived', () => {
  const readFn = custodySrc.slice(
    custodySrc.indexOf('export async function listWarehouseLabelGroups'),
    custodySrc.indexOf('function sumQuantity('),
  );
  assert.ok(readFn.length > 0, 'could not isolate the group read');
  for (const forbidden of [
    'purchaseInvoice',
    'PURCHASE_RECEIPT_REASON_PREFIX',
    'INVENTORY_IMPORT_REFERENCE_TYPE',
    'referenceType',
    'inventoryTransaction',
  ]) {
    assert.ok(
      !readFn.includes(forbidden),
      `the group read must not branch on ${forbidden} — an opening stock and an invoice must reach the same answer`,
    );
  }
});

test('E3. the unbacked remainder REUSES the existing bridge rather than respelling it', () => {
  // Two formulas for "how much stock has no custody" would let the assignment
  // path and the label path fight over the same boxes.
  assert.match(custodySrc, /computeUnmaterializedWarehouseStock\(\{/);
  assert.match(reconSrc, /const remainder = warehousePhysicalQuantity - labeledQuantity - aggregateQuantity;/);
});

// ─────────────────────────────────────────────────────────────────────────────
section('F. The write path — locks, cap and permission, all BEFORE any write');

const printFn = custodySrc.slice(
  custodySrc.indexOf('export async function printWarehouseLabelGroup'),
  custodySrc.indexOf('// ── AGGREGATED CUSTODY BOARD'),
);

test('F1. the print takes BOTH locks, in the one order that cannot cycle', () => {
  assert.ok(printFn.length > 0, 'could not isolate the group print');
  const advisoryIdx = printFn.indexOf('acquireMaterializationRequestLock');
  const itemLockIdx = printFn.indexOf('FROM "InventoryItem"');
  assert.ok(advisoryIdx > 0 && itemLockIdx > advisoryIdx, 'advisory command lock first, then the item row lock');
  assert.match(printFn, /FOR UPDATE/);
  // The item lock is the SAME one the stock-movement route and the assignment
  // path take, which is what serializes this against a concurrent stock-in.
  assert.match(printFn, /SELECT id FROM "InventoryItem" WHERE id = \$\{args\.itemId\} AND "siteId" = \$\{siteId\} FOR UPDATE/);
});

test('F2. the state is re-derived under the lock, never trusted from the request', () => {
  const readIdx = printFn.indexOf('const rows = await readGroupCustodyRows(tx');
  const lockIdx = printFn.indexOf('FOR UPDATE');
  assert.ok(readIdx > lockIdx && lockIdx > 0, 'the group state must be read AFTER the lock is taken');
  // The body may name the item and the batch; it may never supply a count.
  assert.ok(!printFn.includes('args.quantity'), 'no quantity may be read from the caller');
  assert.ok(!printFn.includes('args.custodyRecordIds'), 'no record ids may be read from the caller');
});

test('F3. the cap and the permission are decided BEFORE the apply step', () => {
  const planIdx = printFn.indexOf('const plan = planWarehouseLabelPrint(state, mode);');
  const capIdx = printFn.indexOf('MAX_LABELS_PER_REQUEST');
  const permIdx = printFn.indexOf('CUSTODY_UNIT_MATERIALIZATION_FORBIDDEN');
  const applyIdx = printFn.indexOf('// ── APPLY.');
  assert.ok(planIdx > 0 && applyIdx > 0, 'plan and apply must both be identifiable');
  assert.ok(capIdx > planIdx && capIdx < applyIdx, 'the cap is checked between planning and applying');
  assert.ok(permIdx > planIdx && permIdx < applyIdx, 'the permission is checked before anything is written');
});

test('F4. stock is READ as the denominator and NEVER written', () => {
  // `currentStock` is legitimately READ here — it is the owned-quantity
  // denominator the whole model is measured against — so the assertion has to
  // be about WRITES, not about the identifier appearing. Forbidding the
  // substring would be a tripwire that passes only while the code is wrong in
  // a different way.
  assert.ok(
    /select: \{[^}]*currentStock: true/.test(printFn),
    'sanity: the path must READ currentStock, or it is measuring nothing',
  );
  for (const write of [
    'inventoryItem.update',
    'inventoryItem.updateMany',
    'inventoryTransaction.create',
    'inventoryBatch.update',
    'increment:',
    'decrement:',
  ]) {
    assert.ok(
      !printFn.includes(write),
      `the label path must never write stock (${write}) — labeling is not acquisition and not consumption`,
    );
  }
  // And no `data:` payload anywhere on this path may carry a stock column.
  for (const payload of [...printFn.matchAll(/data: \{([\s\S]{0,400}?)\}/g)].map((m) => m[1])) {
    assert.ok(
      !/currentStock|quantityInBaseUnit/.test(payload),
      'no write payload on the label path may carry a stock column',
    );
  }
});

test('F5. EXISTING is structurally incapable of creating anything', () => {
  // `createCount` is 0 for EXISTING by the pure plan, and the apply step is
  // guarded on it, so the reprint's zero-write guarantee is not a convention.
  assert.match(reconSrc, /const createCount = mode === 'EXISTING' \? 0 : mintable;/);
  assert.match(printFn, /if \(plan\.createCount > 0\) \{/);
});

// ─────────────────────────────────────────────────────────────────────────────
section('G. AUTHORIZATION was not widened, and TENANT scope is pinned');

test('G1. the three new routes reuse EXISTING inventory read permissions', () => {
  for (const route of [
    "router.get('/inventory/custody/summary'",
    "router.get('/inventory/custody/label-groups'",
    "router.post('/inventory/custody/labels/group'",
  ]) {
    const idx = routeSrc.indexOf(route);
    assert.ok(idx > 0, `${route} must be registered`);
    const decl = routeSrc.slice(idx, idx + 260);
    assert.match(
      decl,
      /requireInventoryProPermission\('inventory\.location\.read'\)/,
      `${route} must reuse the existing board/label read permission`,
    );
  }
});

test('G2. no NEW permission string was invented anywhere in R5', () => {
  const r5 = custodySrc.slice(custodySrc.indexOf('// ══ EPIC-05-TRACE-UNIT-001-R5'));
  const permissions = [...r5.matchAll(/'(inventory\.[a-z.]+)'/g)].map((m) => m[1]);
  for (const permission of new Set(permissions)) {
    assert.ok(
      ['inventory.transfer.create', 'inventory.location.read'].includes(permission),
      `R5 must not introduce ${permission}`,
    );
  }
});

test('G3. the create half is still gated on the NARROWER transfer.create, read from the ACTOR', () => {
  assert.match(printFn, /args\.actorPermissions\.has\('inventory\.transfer\.create'\)/);
  assert.ok(
    !printFn.includes('req.body') && !printFn.includes('body.'),
    'the permission decision must never read the request body',
  );
});

test('G4. every R5 query pins siteId — no aggregate may span two clinics', () => {
  const r5 = custodySrc.slice(custodySrc.indexOf('// ══ EPIC-05-TRACE-UNIT-001-R5'));
  // Every `where:` opened in the R5 block names siteId, either directly or
  // by spreading the one `where` object that does.
  const wheres = [...r5.matchAll(/where: \{([^}]*)\}/g)].map((m) => m[1]);
  assert.ok(wheres.length > 5, 'sanity: the R5 block must contain several queries');
  for (const where of wheres) {
    assert.ok(
      /siteId|\.\.\.where|id: \{ in:/.test(where),
      `an R5 query is missing its site scope: where: {${where}}`,
    );
  }
  // And the site comes from the authenticated context, never a body field.
  const routeBlock = routeSrc.slice(routeSrc.indexOf("router.post('/inventory/custody/labels/group'"));
  assert.match(routeBlock.slice(0, 400), /const \{ siteId \} = inventoryContext\(req\)/);
  assert.ok(!routeBlock.slice(0, 900).includes('body.siteId'), 'siteId must never be read from the body');
});

// ─────────────────────────────────────────────────────────────────────────────
section('H. NO SCHEMA CHANGE — the model is derivable from what already exists');

test('H1. R5 added no column, no table and no migration', () => {
  // The whole design rests on labeled/unlabeled being a SUBTRACTION over rows
  // that already exist. If that had failed, the brief required stopping and
  // reporting rather than adding a column.
  for (const invented of [
    'labeledQuantity',
    'isLabeled',
    'labelState',
    'unlabeledQuantity',
    'warehousePhysicalQuantity',
  ]) {
    assert.ok(
      !schemaSrc.includes(invented),
      `${invented} must not exist in the schema — R5 derives it, it does not store it`,
    );
  }
});

test('H2. the derivation reads only pre-existing columns', () => {
  // quantity / isActive / location / batchId on the custody row, currentStock
  // on the item, quantity on the batch. All of them predate R5.
  assert.match(custodySrc, /select: \{ id: true, qrCode: true, quantity: true, location: true \}/);
});

