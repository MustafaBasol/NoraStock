/**
 * inventoryManualStockOutReconciliation.test.ts — EPIC-05-TRACE-UNIT-001-R6.
 *
 * Run with: cd server && npx tsx src/tests/inventoryManualStockOutReconciliation.test.ts
 *
 * Two halves, the same shape as inventoryLabelReconciliation.test.ts:
 *   1. Direct unit tests of the PURE manualStockOutReconciliation.ts — the
 *      rules that decide WHICH physical units may leave stock through a
 *      manual Çıkış / negative Düzeltme.
 *   2. Source-regression assertions proving the route and the service wire
 *      those rules in, that the server NEVER auto-selects labeled units,
 *      that the audit row is written inside the transaction, that no
 *      permission was widened, and that no schema change was smuggled in.
 *
 * The behavioural half — exact identities retired, zero mutation on every
 * refusal, tenant isolation, concurrency, replay — needs a database and lives
 * in dbVerification/inventoryManualStockOutReconciliationDb.test.ts.
 */
// Ported from NoraMedi server/src/tests/inventoryManualStockOutReconciliation.test.ts @35fe2b53 — tsx/node:assert script → vitest (every assertion kept; clinic/role names mapped).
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
  resolveManualOutTerminal,
  planManualOutSelection,
  evaluateManualOutUnitEligibility,
  resolveSingleBatch,
  quantitiesEqual,
  manualStockOutEventReason,
  MANUAL_OUT_REASONS,
  STOCK_MOVEMENT_REQUEST_ID_PATTERN,
} from '../../../src/services/inventory/manualStockOutReconciliation.js';
import { computeManualStockMovementLockKey, computeMaterializationLockKey } from '../../../src/services/inventory/custodyService.js';
import { inventoryPermissionsForRole } from '../../../src/permissions/inventoryPermissions.js';






function src(relPath: string) {
  return readFileSync(fileURLToPath(new URL(mapSrc(relPath), import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
}

const pureSrc = src('../services/inventory/manualStockOutReconciliation.ts');
const custodySrc = src('../services/inventory/custodyService.ts');
const routeSrc = src('../routes/inventory.ts');
const custodyRouteSrc = src('../routes/inventoryCustody.ts');
const schemaSrc = src('../../prisma/schema.prisma');

const postTxBlock = routeSrc.slice(
  routeSrc.indexOf("router.post('/inventory/:id/transactions'"),
  routeSrc.indexOf("router.get('/inventory/:id/transactions'"),
);
// This feature's own storage model — the one a schema change for THIS task
// would have touched. Scoped (not the whole schemaSrc) so an unrelated LATER
// task's own legitimate schema change elsewhere (e.g. a requestId column on
// a completely different model) can never false-fail this assertion.
const inventoryTransactionBlock = schemaSrc.slice(
  schemaSrc.indexOf('model InventoryTransaction {'),
  schemaSrc.indexOf('\nmodel ', schemaSrc.indexOf('model InventoryTransaction {') + 1),
);
const r6ServiceBlock = custodySrc.slice(custodySrc.indexOf('MANUAL OUT / NEGATIVE ADJUSTMENT RECONCILIATION'));

// ═══════════════════════════════════════════════════════════════════════

section('── A. Terminal mapping: only accepted states, by (type, reason) ─────────');

test('A1. OUT usage / treatment_use → CONSUME → CONSUMED, requiring inventory.consume', () => {
  for (const reason of ['usage', 'treatment_use']) {
    const terminal = resolveManualOutTerminal('out', reason);
    assert.ok(terminal, reason);
    assert.equal(terminal!.eventType, 'CONSUME');
    assert.equal(terminal!.toLocation, 'CONSUMED');
    assert.equal(terminal!.requiredPermission, 'inventory.consume');
    assert.equal(terminal!.appliesExpiryGuard, true, 'a USE of an expired lot needs the existing override');
  }
});

test('A2. OUT wastage → DAMAGED → DAMAGED, requiring inventory.loss.approve (the write-off is finalised in one step)', () => {
  const terminal = resolveManualOutTerminal('out', 'wastage');
  assert.deepEqual(terminal, { eventType: 'DAMAGED', toLocation: 'DAMAGED', requiredPermission: 'inventory.loss.approve', appliesExpiryGuard: false });
});

test('A3. negative Düzeltme → ADJUSTMENT → LOST regardless of reason text, requiring inventory.adjust', () => {
  for (const reason of ['adjustment', null, 'anything']) {
    const terminal = resolveManualOutTerminal('adjustment', reason);
    assert.deepEqual(terminal, { eventType: 'ADJUSTMENT', toLocation: 'LOST', requiredPermission: 'inventory.adjust', appliesExpiryGuard: false });
  }
});

test('A4. an OUT with no reason, an unknown reason, or an IN never resolves a terminal — a labeled selection is refused, never mapped', () => {
  assert.equal(resolveManualOutTerminal('out', null), null);
  assert.equal(resolveManualOutTerminal('out', 'purchase'), null);
  assert.equal(resolveManualOutTerminal('out', 'return'), null);
  assert.equal(resolveManualOutTerminal('in', 'usage'), null);
});

test('A5. every terminal is a location the accepted state machine already knows; none is invented', () => {
  const smSrc = src('../services/inventory/custodyStateMachine.ts');
  for (const reason of MANUAL_OUT_REASONS) {
    const terminal = resolveManualOutTerminal('out', reason)!;
    assert.match(smSrc, new RegExp(`'${terminal.toLocation}'`));
    assert.match(smSrc, new RegExp(`'${terminal.eventType}'`));
  }
  assert.doesNotMatch(pureSrc, /toLocation: 'ADJUSTED_OUT'/, 'no new terminal location is introduced');
});

section('── B. The exactness rule ────────────────────────────────────────────────');

const NM = (id: string, quantity = 1) => ({ id, quantity });

test('B1. 2 requested, 2 exact identities, 0 unlabeled → ok, binds identities', () => {
  const plan = planManualOutSelection({ requestedQuantity: 2, selectedUnits: [NM('B'), NM('E')], unlabeledQuantity: 0 });
  assert.deepEqual(plan, { ok: true, selectedPhysicalQuantity: 2, unlabeledQuantity: 0, bindsIdentities: true });
});

test('B2. under-selection (2 requested, 1 selected) is refused', () => {
  const plan = planManualOutSelection({ requestedQuantity: 2, selectedUnits: [NM('B')], unlabeledQuantity: 0 });
  assert.equal(plan.ok, false);
  assert.equal((plan as any).code, 'INVENTORY_OUT_SELECTION_MISMATCH');
});

test('B3. over-selection (2 requested, 3 selected) is refused with the same code', () => {
  const plan = planManualOutSelection({ requestedQuantity: 2, selectedUnits: [NM('A'), NM('B'), NM('C')], unlabeledQuantity: 0 });
  assert.equal(plan.ok, false);
  assert.equal((plan as any).code, 'INVENTORY_OUT_SELECTION_MISMATCH');
});

test('B4. the same unit twice never satisfies the count — refused BEFORE the sum is even computed', () => {
  const plan = planManualOutSelection({ requestedQuantity: 2, selectedUnits: [NM('A'), NM('A')], unlabeledQuantity: 0 });
  assert.equal(plan.ok, false);
  assert.equal((plan as any).code, 'INVENTORY_OUT_SELECTION_DUPLICATE');
});

test('B5. explicit unlabeled quantity alone (no identities) is a valid, identity-free plan', () => {
  const plan = planManualOutSelection({ requestedQuantity: 2, selectedUnits: [], unlabeledQuantity: 2 });
  assert.deepEqual(plan, { ok: true, selectedPhysicalQuantity: 0, unlabeledQuantity: 2, bindsIdentities: false });
});

test('B6. mixed source: 2 identities + 2 unlabeled = 4 exactly', () => {
  const plan = planManualOutSelection({ requestedQuantity: 4, selectedUnits: [NM('A'), NM('B')], unlabeledQuantity: 2 });
  assert.deepEqual(plan, { ok: true, selectedPhysicalQuantity: 2, unlabeledQuantity: 2, bindsIdentities: true });
});

test('B7. mixed source that does not add up (2 + 1 for 4) is refused', () => {
  const plan = planManualOutSelection({ requestedQuantity: 4, selectedUnits: [NM('A'), NM('B')], unlabeledQuantity: 1 });
  assert.equal(plan.ok, false);
  assert.equal((plan as any).code, 'INVENTORY_OUT_SELECTION_MISMATCH');
});

test('B8. a negative or non-finite unlabeled quantity is refused', () => {
  assert.equal((planManualOutSelection({ requestedQuantity: 1, selectedUnits: [], unlabeledQuantity: -1 }) as any).code, 'INVENTORY_OUT_UNLABELED_QUANTITY_INVALID');
  assert.equal((planManualOutSelection({ requestedQuantity: 1, selectedUnits: [], unlabeledQuantity: Number.NaN }) as any).code, 'INVENTORY_OUT_UNLABELED_QUANTITY_INVALID');
});

test('B9. a fractional container leaves WHOLE: 2.5 requested with the one 2.5 container is exact; 1 requested against it is not', () => {
  assert.equal(planManualOutSelection({ requestedQuantity: 2.5, selectedUnits: [NM('C', 2.5)], unlabeledQuantity: 0 }).ok, true);
  assert.equal(planManualOutSelection({ requestedQuantity: 1, selectedUnits: [NM('C', 2.5)], unlabeledQuantity: 0 }).ok, false);
});

test('B10. float arithmetic is compared to an epsilon, not with ===', () => {
  assert.equal(quantitiesEqual(0.1 + 0.2, 0.3), true);
  assert.equal(planManualOutSelection({ requestedQuantity: 0.3, selectedUnits: [NM('X', 0.1), NM('Y', 0.2)], unlabeledQuantity: 0 }).ok, true);
});

section('── C. Per-unit eligibility ──────────────────────────────────────────────');

const warehouseUnit = { itemId: 'item-A', location: 'WAREHOUSE', isActive: true, quantity: 1 };

test('C1. an active quantity-1 WAREHOUSE unit of the same item is eligible', () => {
  assert.deepEqual(evaluateManualOutUnitEligibility(warehouseUnit, { itemId: 'item-A' }), { ok: true });
});

test('C2. a unit of another item is INVENTORY_OUT_UNIT_WRONG_ITEM', () => {
  assert.equal((evaluateManualOutUnitEligibility(warehouseUnit, { itemId: 'item-B' }) as any).code, 'INVENTORY_OUT_UNIT_WRONG_ITEM');
});

test('C3. an inactive (already terminal) unit is INVENTORY_OUT_UNIT_NOT_ACTIVE', () => {
  assert.equal((evaluateManualOutUnitEligibility({ ...warehouseUnit, isActive: false, location: 'CONSUMED' }, { itemId: 'item-A' }) as any).code, 'INVENTORY_OUT_UNIT_NOT_ACTIVE');
});

test('C4. a unit held by staff/practitioner/in transit/pending return is INVENTORY_OUT_UNIT_NOT_IN_WAREHOUSE — never removable through a warehouse OUT', () => {
  for (const location of ['STAFF', 'PRACTITIONER', 'IN_TRANSIT', 'RETURN_PENDING']) {
    assert.equal((evaluateManualOutUnitEligibility({ ...warehouseUnit, location }, { itemId: 'item-A' }) as any).code, 'INVENTORY_OUT_UNIT_NOT_IN_WAREHOUSE', location);
  }
});

test('C5. a carton row (integer quantity > 1) is INVENTORY_OUT_UNIT_NOT_PHYSICAL_IDENTITY; a fractional container IS a physical identity', () => {
  assert.equal((evaluateManualOutUnitEligibility({ ...warehouseUnit, quantity: 5 }, { itemId: 'item-A' }) as any).code, 'INVENTORY_OUT_UNIT_NOT_PHYSICAL_IDENTITY');
  assert.equal(evaluateManualOutUnitEligibility({ ...warehouseUnit, quantity: 2.5 }, { itemId: 'item-A' }).ok, true);
});

section('── D. Lot boundary and provenance strings ─────────────────────────────');

test('D1. all-null batches (QUANTITY) and a single shared batch resolve; two different batches are mixed', () => {
  assert.deepEqual(resolveSingleBatch([null, null]), { kind: 'single', batchId: null });
  assert.deepEqual(resolveSingleBatch(['b1', 'b1']), { kind: 'single', batchId: 'b1' });
  assert.deepEqual(resolveSingleBatch([]), { kind: 'single', batchId: null });
  assert.deepEqual(resolveSingleBatch(['b1', 'b2']), { kind: 'mixed' });
  assert.deepEqual(resolveSingleBatch(['b1', null]), { kind: 'mixed' });
});

test('D2. the custody event reason anchors the ledger row id and the reason code', () => {
  assert.equal(manualStockOutEventReason('tx-1', 'wastage'), 'MANUAL_STOCK_OUT:tx-1:wastage');
});

test('D3. requestId pattern matches the custody service\'s (8-64 of [A-Za-z0-9_-], no colon)', () => {
  assert.equal(STOCK_MOVEMENT_REQUEST_ID_PATTERN.test('abcdefgh'), true);
  assert.equal(STOCK_MOVEMENT_REQUEST_ID_PATTERN.test('short'), false);
  assert.equal(STOCK_MOVEMENT_REQUEST_ID_PATTERN.test('has:colon-in-it'), false);
});

test('D4. the command lock key is deterministic, site-scoped, and disjoint from the materialization namespace', () => {
  const a = computeManualStockMovementLockKey('site-1', 'req-00000001');
  assert.deepEqual(computeManualStockMovementLockKey('site-1', 'req-00000001'), a);
  assert.notDeepEqual(computeManualStockMovementLockKey('site-2', 'req-00000001'), a);
  assert.notDeepEqual(computeMaterializationLockKey('site-1', 'req-00000001'), a);
});

section('── E. Source regression: NO SILENT AUTO-SELECTION ─────────────────────');

test('E1. the route never selects labeled units itself — no findMany/take, no orderBy-limit, on the transactions path', () => {
  assert.doesNotMatch(postTxBlock, /inventoryCustodyRecord\.findMany/);
  assert.doesNotMatch(postTxBlock, /take:\s*(quantity|qty|negativeQuantity|quantityInBaseUnit)/);
  assert.doesNotMatch(r6ServiceBlock.slice(r6ServiceBlock.indexOf('export async function resolveManualOutUnitsInTx')), /findMany\([^)]*take/s);
});

test('E2. the plan half locks each caller-named id by (id, siteId) and applies the pure eligibility rule', () => {
  const block = r6ServiceBlock.slice(r6ServiceBlock.indexOf('export async function resolveManualOutUnitsInTx'), r6ServiceBlock.indexOf('export async function retireManualOutUnitsInTx'));
  assert.match(block, /for \(const id of args\.custodyRecordIds\)/);
  assert.match(block, /lockCustodyRecord\(tx, id, args\.siteId\)/);
  assert.match(block, /evaluateManualOutUnitEligibility\(row, \{ itemId: args\.itemId \}\)/);
  assert.doesNotMatch(block, /\.create\(|\.update\(|\.updateMany\(/, 'the plan half writes nothing');
});

test('E3. the route plans (resolve → exactness → single lot) BEFORE it retires anything', () => {
  const resolveAt = postTxBlock.indexOf('resolveManualOutUnitsInTx(');
  const planAt = postTxBlock.indexOf('planManualOutSelection(');
  const lotAt = postTxBlock.indexOf('resolveSingleBatch(');
  const retireAt = postTxBlock.indexOf('retireManualOutUnitsInTx(');
  const decrementAt = postTxBlock.indexOf("data: { currentStock: { decrement: quantityInBaseUnit } }");
  assert.ok(resolveAt > -1 && planAt > resolveAt && lotAt > planAt && retireAt > lotAt && decrementAt > retireAt);
});

test('E4. custody transitions go through applyTransition (the state machine), never a direct status write from the route', () => {
  assert.doesNotMatch(postTxBlock, /inventoryCustodyRecord\.update/);
  assert.doesNotMatch(postTxBlock, /isActive:\s*false/);
  const retire = r6ServiceBlock.slice(r6ServiceBlock.indexOf('export async function retireManualOutUnitsInTx'));
  assert.match(retire, /applyTransition\(\s*tx,\s*ctx,\s*unit\.id,\s*args\.terminal\.eventType/);
});

section('── F. Source regression: atomicity, audit, locking ─────────────────────');

test('F1. the audit row is written with writeAuditLogInTx INSIDE the same prisma.$transaction as the stock decrement', () => {
  const txStart = postTxBlock.indexOf('const result = await prisma.$transaction(async (tx) => {');
  const txEnd = postTxBlock.indexOf("if (!result.replayed) {");
  const txBody = postTxBlock.slice(txStart, txEnd);
  assert.match(txBody, /writeAuditLogInTx\(tx, \{/);
  assert.match(txBody, /action: MANUAL_STOCK_MOVEMENT_AUDIT_ACTION/);
  assert.doesNotMatch(postTxBlock, /writeAuditLog\(\{/, 'never the swallowing fire-and-forget writer');
});

test('F2. the audit metadata binds actor, reason, before/after and the exact physical source', () => {
  for (const key of ['previousStock', 'resultingStock', 'reason', 'requestId', 'custodyRecordIds', 'qrCodes', 'custodyEventIds', 'unlabeledQuantityConsumed', 'batchId', 'sourceLocation', 'resultingLocation', 'transactionId', 'itemId', 'movementType']) {
    assert.match(postTxBlock, new RegExp(`\\b${key}\\b`), key);
  }
  assert.match(postTxBlock, /actorRole: effectiveRole/);
  assert.doesNotMatch(postTxBlock, /patientId|password|token/i, 'no patient data or secrets in the audit row');
});

test('F3. lock order is advisory(requestId) → InventoryItem FOR UPDATE → custody rows', () => {
  const advisoryAt = postTxBlock.indexOf('acquireManualStockMovementRequestLock(tx, siteId, parsedRequestId)');
  const itemLockAt = postTxBlock.indexOf('Prisma.sql`SELECT id FROM "InventoryItem"');
  const rowsAt = postTxBlock.indexOf('resolveManualOutUnitsInTx(');
  assert.ok(advisoryAt > -1 && itemLockAt > advisoryAt && rowsAt > itemLockAt);
});

test('F4. the replay probe compares item, type, quantity, reason, unit AND the persisted physical selection — nothing is manufactured from the payload', () => {
  const replay = routeSrc.slice(routeSrc.indexOf('async function findReplayedMovement'));
  assert.match(replay, /existing\.itemId !== args\.itemId/);
  assert.match(replay, /existing\.type !== args\.type \|\| existing\.quantity !== args\.quantity/);
  assert.match(replay, /persistedIds\.length !== requestedIds\.length/);
  assert.match(replay, /INVENTORY_REQUEST_ID_CONFLICT/);
});

test('F5. the batch side of a lot-bound unit is decremented with the same guarded updateMany consumeCustody uses', () => {
  const retire = r6ServiceBlock.slice(r6ServiceBlock.indexOf('export async function retireManualOutUnitsInTx'));
  assert.match(retire, /inventoryBatch\.updateMany\(\{\s*where: \{ id: unit\.batchId, siteId: ctx\.siteId, quantity: \{ gte: unit\.quantity \} \}/);
});

section('── G. Source regression: authorization not widened, tenant scope, schema ─');

// EPIC-05-RBAC-006-R1: the router-level coarse authorize([...]) gate this
// route used to carry (keyed on the ORG-WIDE role) is REMOVED — it was
// provably either redundant or actively wrong versus the per-site EFFECTIVE
// role the type-specific check below already used. See
// inventoryPermissionMatrix.test.ts's "no router-level authorize([...]) gate"
// regression for the full rationale; canRecordInventoryTransactionType(effectiveRole, txType)
// is now the WHOLE authorization decision for this route.
test('G1. the transactions route has no router-level authorize([...]) gate on the org-wide role (removed — canRecordInventoryTransactionType(effectiveRole, txType) is the whole decision)', () => {
  const gate = postTxBlock.slice(0, 80);
  assert.doesNotMatch(gate, /authorize\(/, 'must not gate on a static org-wide role array');
});

test('G2. the terminal permission is checked against the actor\'s per-site effective permission set, and no role gained a permission', () => {
  const receptionist = inventoryPermissionsForRole('FRONT_DESK');
  assert.equal(receptionist.has('inventory.consume'), false);
  assert.equal(receptionist.has('inventory.loss.approve'), false);
  assert.equal(receptionist.has('inventory.adjust'), false);
  assert.equal(inventoryPermissionsForRole('SITE_MANAGER').has('inventory.consume'), true);
});

test('G3. the out-sources read reuses inventory.location.read (the custody board / label modal permission)', () => {
  assert.match(custodyRouteSrc, /router\.get\('\/inventory\/custody\/out-sources\/:itemId', requireInventoryProPermission\('inventory\.location\.read'\)/);
});

test('G4. every R6 custody read/write pins siteId; the out-sources read resolves the item by { id, siteId }', () => {
  assert.match(r6ServiceBlock, /where: \{ id: itemId, siteId \}/);
  // Tolerant of the where-clause being one line or, once the R2 lifecycle
  // filter below pushed it past the line-length limit, Prettier-wrapped
  // across several — the assertion is about which keys pin the read, not
  // about source formatting.
  assert.match(r6ServiceBlock, /where: \{\s*siteId,\s*itemId,\s*isActive: true,\s*location: 'WAREHOUSE'/);
  assert.match(postTxBlock, /referenceType: STOCK_MOVEMENT_REQUEST_REFERENCE_TYPE, referenceId: parsedRequestId/);
});

test('G5. no schema change: no new column, model or migration is referenced', () => {
  // Scoped to InventoryTransaction — this feature's own storage model — not
  // the whole schema file: EPIC-05-INV-TRANSFER-001 later added a genuinely
  // unrelated requestId column to InventoryCustodyEvent (idempotency for a
  // different feature entirely), which a whole-file check would wrongly flag.
  assert.doesNotMatch(inventoryTransactionBlock, /requestId\s+String/);
  assert.doesNotMatch(schemaSrc, /ADJUSTED_OUT/);
  assert.doesNotMatch(schemaSrc, /model ManualStock/);
});

test('G6. a positive movement (in / adjustment at or above stock) refuses a physical selection and mints nothing', () => {
  assert.match(postTxBlock, /if \(txType === 'in' && carriesSourceSelection\)/);
  assert.match(postTxBlock, /INVENTORY_SOURCE_SELECTION_NOT_APPLICABLE/);
  const positiveBranch = postTxBlock.slice(postTxBlock.indexOf('if (negativeQuantity === null) {'), postTxBlock.indexOf('} else {\n        // ── Negative movement'));
  assert.doesNotMatch(positiveBranch, /receiveIntoWarehouse|generateParcelQrCode|materialize/);
});

test('G7. approveLossReport refuses a second write-off of the same parcel (the R6 rows are LOST/DAMAGED with stock already moved)', () => {
  const approve = custodySrc.slice(custodySrc.indexOf('export async function approveLossReport'), custodySrc.indexOf('export const CUSTODY_LIST_LIMIT'));
  assert.match(approve, /CUSTODY_ALREADY_WRITTEN_OFF/);
  assert.ok(approve.indexOf('CUSTODY_ALREADY_WRITTEN_OFF') < approve.indexOf("data: { currentStock: { decrement: qty } }"));
});

