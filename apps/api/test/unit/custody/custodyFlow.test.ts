/**
 * inventoryCustodyFlow.test.ts — US-05.5 custody DB-layer and scan-resolver
 * flow tests.
 *
 * Run with: cd server && npx tsx src/tests/inventoryCustodyFlow.test.ts
 *
 * Per EPIC05_IMPLEMENTATION_CONTRACT.md §0, no live Postgres is available in
 * this task's environment, and custodyService.ts / scanResolver.ts both
 * import ../../db.js (a real PrismaClient) at module scope, so — mirroring
 * the established pattern in inventoryUnitClinicScope.test.ts — this file
 * does NOT import those two files' runtime code. Instead it:
 *   1. Re-implements their persistence-layer logic against a plain in-memory
 *      fixture, calling the REAL (pure, directly-importable) evaluateTransition
 *      from custodyStateMachine.ts for every decision, so the actual
 *      authorization/state logic under test is the real one, not a second
 *      copy of it.
 *   2. Reads the real route/service files' source via readFileSync for
 *      regression assertions (append-only history, FOR UPDATE lock ordering,
 *      permission gates, privacy projection) — the same technique
 *      inventoryUnitClinicScope.test.ts uses for inventory.ts/inventoryUnits.ts.
 *
 * DB-backed tests still owed before merge (documented, not executed here):
 *   - A live-Postgres concurrent-transfer race: two simultaneous
 *     transferCustody() calls for the same custody record id, asserting the
 *     FOR UPDATE lock serializes them so exactly one wins.
 *   - A live run of consumeCustody() against a real InventoryItem/
 *     InventoryBatch row pair, verifying the guarded updateMany actually
 *     prevents a negative balance under concurrent consumption.
 */
// Ported from NoraMedi server/src/tests/inventoryCustodyFlow.test.ts @35fe2b53 — tsx/node:assert script → vitest (every assertion kept; clinic/role names mapped).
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
  evaluateTransition,
  isTerminalLocation,
  type CustodyLocation,
  type CustodyEventType,
} from '../../../src/services/inventory/custodyStateMachine.js';
import { assertBatchUsable, ExpiredBatchUsageBlockedError } from '../../../src/services/inventory/batchService.js';
import type { InventoryPermission } from '../../../src/permissions/inventoryPermissions.js';






function src(relPath: string) {
  return readFileSync(fileURLToPath(new URL(mapSrc(relPath), import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
}

// ─── In-memory fixture mirroring custodyService.ts ─────────────────────────

type FakeRecord = {
  id: string;
  siteId: string;
  itemId: string;
  batchId: string | null;
  qrCode: string;
  location: CustodyLocation;
  custodianUserId: string | null;
  quantity: number;
  isActive: boolean;
  pendingAcceptanceForUserId: string | null;
};
type FakeEvent = {
  id: string;
  siteId: string;
  custodyRecordId: string;
  type: CustodyEventType;
  fromLocation: string | null;
  toLocation: string;
  quantity: number;
  actorUserId: string;
  isOverride: boolean;
  overrideReason: string | null;
  patientId: string | null;
  treatmentCaseId: string | null;
};
type FakeItem = { id: string; siteId: string; currentStock: number; consumptionUnitId: string | null };
type FakeBatch = { id: string; siteId: string; quantity: number; expiryDate: Date | null };
type FakeTransaction = { itemId: string; type: string; quantity: number; reason: string | null; batchId: string | null };
type FakeAuditLog = { entityId: string; action: string; reason: string | null };
type FakeUser = { id: string; siteId: string; organizationId: string; isActive: boolean; canAccessAllClinics: boolean };
type FakeUserClinic = { userId: string; siteId: string; isActive: boolean };

let records: FakeRecord[] = [];
let events: FakeEvent[] = [];
let items: FakeItem[] = [];
let batches: FakeBatch[] = [];
let transactions: FakeTransaction[] = [];
let auditLogs: FakeAuditLog[] = [];
let users: FakeUser[] = [];
let userClinics: FakeUserClinic[] = [];
let idCounter = 0;

function resetFixtures() {
  records = [];
  events = [];
  items = [];
  batches = [];
  transactions = [];
  auditLogs = [];
  users = [];
  userClinics = [];
  idCounter = 0;
}

type ActorCtx = { siteId: string; organizationId: string; actorUserId: string; actorPermissions: ReadonlySet<InventoryPermission> };

class FakeServiceError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Mirrors custodyService.ts's assertCustodianInSite: active, same
 * organization, and either canAccessAllClinics, their own default site, or
 * an active UserClinic row for (userId, siteId). */
function simAssertCustodianInClinic(targetUserId: string, siteId: string, organizationId: string): void {
  const denied = () => new FakeServiceError('INVENTORY_CUSTODIAN_NOT_IN_CLINIC', 'Target user is not an active member of this site');
  const user = users.find((u) => u.id === targetUserId);
  if (!user || !user.isActive || user.organizationId !== organizationId) throw denied();
  if (user.canAccessAllClinics) return;
  if (user.siteId === siteId) return;
  const link = userClinics.find((uc) => uc.userId === targetUserId && uc.siteId === siteId);
  if (!link || !link.isActive) throw denied();
}

/** Mirrors custodyService.ts's lockCustodyRecord + applyTransition. In this
 * fixture "the lock" is just synchronous JS execution — there is no
 * concurrency to race, which is exactly the limitation documented in
 * inventoryCustodyStateMachine.test.ts. */
function simApplyTransition(
  ctx: ActorCtx,
  custodyRecordId: string,
  eventType: CustodyEventType,
  to: { location: CustodyLocation; custodianUserId: string | null },
  opts: {
    isOverride?: boolean;
    overrideReason?: string | null;
    reason?: string | null;
    patientId?: string | null;
    treatmentCaseId?: string | null;
    precondition?: (row: FakeRecord) => void;
  } = {},
): { record: FakeRecord; event: FakeEvent; before: FakeRecord } {
  const row = records.find((r) => r.id === custodyRecordId && r.siteId === ctx.siteId);
  if (!row) throw new FakeServiceError('CUSTODY_RECORD_NOT_FOUND', 'Custody record not found in this site');
  opts.precondition?.(row);

  // Mirrors custodyService.ts's cross-tenant guard: runs after the (fixture)
  // lock, before evaluateTransition, skipped when no new custodian is being
  // assigned or when it's the acting user themselves (acceptHandover).
  if (to.custodianUserId && to.custodianUserId !== ctx.actorUserId) {
    simAssertCustodianInClinic(to.custodianUserId, ctx.siteId, ctx.organizationId);
  }

  const decision = evaluateTransition({
    eventType,
    from: { location: row.location, custodianUserId: row.custodianUserId },
    to,
    actorUserId: ctx.actorUserId,
    actorPermissions: ctx.actorPermissions,
    isOverride: opts.isOverride,
    overrideReason: opts.overrideReason,
  });
  if (!decision.ok) throw new FakeServiceError(decision.code, decision.message);

  const before = { ...row };
  row.location = to.location;
  row.custodianUserId = to.custodianUserId;
  row.isActive = !isTerminalLocation(to.location);
  row.pendingAcceptanceForUserId = null;

  const event: FakeEvent = {
    id: `evt-${++idCounter}`,
    siteId: ctx.siteId,
    custodyRecordId: row.id,
    type: eventType,
    fromLocation: before.location,
    toLocation: to.location,
    quantity: before.quantity,
    actorUserId: ctx.actorUserId,
    isOverride: opts.isOverride === true,
    overrideReason: opts.overrideReason ?? null,
    patientId: opts.patientId ?? null,
    treatmentCaseId: opts.treatmentCaseId ?? null,
  };
  events.push(event); // append-only — this fixture never mutates/removes an existing event

  if (opts.isOverride) {
    auditLogs.push({ entityId: row.id, action: 'inventory_custody_override', reason: opts.overrideReason ?? null });
  }

  return { record: row, event, before };
}

function runBatch<T>(ids: string[], fn: (id: string) => T): Array<{ custodyRecordId: string } & ({ ok: true } & T | { ok: false; code: string; message: string })> {
  const out: any[] = [];
  for (const id of ids) {
    try {
      out.push({ custodyRecordId: id, ok: true, ...fn(id) });
    } catch (err) {
      if (err instanceof FakeServiceError) out.push({ custodyRecordId: id, ok: false, code: err.code, message: err.message });
      else throw err;
    }
  }
  return out;
}

function simTransfer(ctx: ActorCtx, ids: string[], toCustodianUserId: string, opts: { isOverride?: boolean; overrideReason?: string | null } = {}) {
  return runBatch(ids, (id) => simApplyTransition(ctx, id, 'TRANSFER', { location: 'STAFF', custodianUserId: toCustodianUserId }, opts));
}
function simHandover(ctx: ActorCtx, ids: string[], toPractitionerUserId: string) {
  return runBatch(ids, (id) => {
    const result = simApplyTransition(ctx, id, 'HANDOVER', { location: 'IN_TRANSIT', custodianUserId: toPractitionerUserId });
    result.record.pendingAcceptanceForUserId = toPractitionerUserId;
    return result;
  });
}
function simAcceptHandover(ctx: ActorCtx, ids: string[]) {
  return runBatch(ids, (id) => simApplyTransition(ctx, id, 'HANDOVER', { location: 'PRACTITIONER', custodianUserId: ctx.actorUserId }));
}
function simReturn(ctx: ActorCtx, ids: string[]) {
  return runBatch(ids, (id) => {
    const row = records.find((r) => r.id === id && r.siteId === ctx.siteId);
    if (!row) throw new FakeServiceError('CUSTODY_RECORD_NOT_FOUND', 'not found');
    const to: { location: CustodyLocation; custodianUserId: string | null } =
      row.location === 'RETURN_PENDING' ? { location: 'WAREHOUSE', custodianUserId: null } : { location: 'RETURN_PENDING', custodianUserId: null };
    return simApplyTransition(ctx, id, 'RETURN', to);
  });
}
function simConsume(
  ctx: ActorCtx,
  ids: string[],
  input: { reason?: string | null; patientId?: string | null; treatmentCaseId?: string | null; overrideReason?: string | null } = {},
) {
  return runBatch(ids, (id) => {
    // Mirrors custodyService.ts's consumeCustody: the expired-batch guard
    // runs BEFORE the CONSUME transition is committed, calling the REAL
    // (pure, directly-importable) assertBatchUsable — not a re-derived
    // copy — exactly like this file's header describes for evaluateTransition.
    const row = records.find((r) => r.id === id && r.siteId === ctx.siteId);
    if (!row) throw new FakeServiceError('CUSTODY_RECORD_NOT_FOUND', 'not found');
    let overridden = false;
    if (row.batchId) {
      const batch = batches.find((b) => b.id === row.batchId);
      if (!batch) throw new FakeServiceError('BATCH_NOT_FOUND', 'batch not found');
      try {
        overridden = assertBatchUsable(batch, {
          permissions: ctx.actorPermissions,
          overrideReason: input.overrideReason,
        }).overridden;
      } catch (err) {
        if (err instanceof ExpiredBatchUsageBlockedError) {
          throw new FakeServiceError('INVENTORY_BATCH_EXPIRED', err.message);
        }
        throw err;
      }
    }

    const result = simApplyTransition(ctx, id, 'CONSUME', { location: 'CONSUMED', custodianUserId: null }, {
      reason: input.reason,
      patientId: input.patientId,
      treatmentCaseId: input.treatmentCaseId,
      isOverride: overridden ? true : undefined,
      overrideReason: overridden ? input.overrideReason : undefined,
    });
    const qty = result.before.quantity;
    const item = items.find((i) => i.id === result.before.itemId && i.siteId === ctx.siteId);
    if (!item || item.currentStock < qty) throw new FakeServiceError('INSUFFICIENT_CUSTODY_QUANTITY', 'insufficient stock');
    item.currentStock -= qty;
    if (result.before.batchId) {
      const batch = batches.find((b) => b.id === result.before.batchId);
      if (!batch || batch.quantity < qty) throw new FakeServiceError('INSUFFICIENT_CUSTODY_QUANTITY', 'insufficient batch quantity');
      batch.quantity -= qty;
    }
    transactions.push({
      itemId: result.before.itemId,
      type: 'out',
      quantity: qty,
      reason: input.treatmentCaseId ? 'treatment_use' : 'usage',
      batchId: result.before.batchId,
    });
    return { record: result.record, event: result.event };
  });
}

// ─── resolveScan mirror (scanResolver.ts) ──────────────────────────────────

function simResolveScan(siteId: string, code: string) {
  const custody = records.find((r) => r.siteId === siteId && r.qrCode === code);
  if (custody) return { kind: 'custody_qr', custodyRecordId: custody.id };
  return { kind: 'not_found' as const };
}

// ═══════════════════════════════════════════════════════════════════════

section('── Full happy path end-to-end: warehouse -> staff -> practitioner -> consumed ──');

test('the full forward chain moves the parcel through every location and only decrements stock at CONSUME', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', currentStock: 10, consumptionUnitId: null });
  records.push({
    id: 'parcel-1', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-1',
    location: 'WAREHOUSE', custodianUserId: null, quantity: 1, isActive: true, pendingAcceptanceForUserId: null,
  });

  const warehouseCtx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set(['inventory.transfer.create'] as InventoryPermission[]) };
  const staffCtx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'staff-1', actorPermissions: new Set(['inventory.handover.create'] as InventoryPermission[]) };
  const dentistCtx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'dentist-1', actorPermissions: new Set(['inventory.handover.receive', 'inventory.consume'] as InventoryPermission[]) };
  // Both custody targets must be registered, same site, for the new
  // cross-tenant custodian guard to let this legitimate chain through.
  users.push({ id: 'staff-1', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  users.push({ id: 'dentist-1', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });

  const t1 = simTransfer(warehouseCtx, ['parcel-1'], 'staff-1');
  assert.equal(t1[0].ok, true);
  assert.equal(records[0].location, 'STAFF');
  assert.equal(items[0].currentStock, 10, 'stock unchanged after warehouse -> staff transfer');

  const t2 = simHandover(staffCtx, ['parcel-1'], 'dentist-1');
  assert.equal(t2[0].ok, true);
  assert.equal(records[0].location, 'IN_TRANSIT');
  assert.equal(items[0].currentStock, 10, 'stock unchanged after handover initiation');

  const t3 = simAcceptHandover(dentistCtx, ['parcel-1']);
  assert.equal(t3[0].ok, true);
  assert.equal(records[0].location, 'PRACTITIONER');
  assert.equal(items[0].currentStock, 10, 'stock unchanged after handover acceptance');

  const t4 = simConsume(dentistCtx, ['parcel-1'], { treatmentCaseId: 'case-1' });
  assert.equal(t4[0].ok, true);
  assert.equal(records[0].location, 'CONSUMED');
  assert.equal(items[0].currentStock, 9, 'stock decrements by exactly the consumed quantity');
  assert.equal(transactions.length, 1);
  assert.equal(transactions[0].type, 'out');
  assert.equal(transactions[0].reason, 'treatment_use');
});

section('── Return variant: warehouse -> staff -> practitioner -> staff -> warehouse ────');

test('the full return chain moves the parcel back to WAREHOUSE without ever reaching CONSUMED, and stock never moves', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', currentStock: 5, consumptionUnitId: null });
  records.push({
    id: 'parcel-1', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-2',
    location: 'WAREHOUSE', custodianUserId: null, quantity: 1, isActive: true, pendingAcceptanceForUserId: null,
  });

  const warehouseCtx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };
  const staffCtx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'staff-1', actorPermissions: new Set() };
  const dentistCtx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'dentist-1', actorPermissions: new Set(['inventory.return.create'] as InventoryPermission[]) };
  const warehouseReceiveCtx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-staff-1', actorPermissions: new Set() };
  // Both custody TARGETS must be registered, same site, for the
  // cross-tenant custodian guard to let this legitimate chain through — see
  // the identical seeding one test above ("Full happy path"). Missing here
  // before EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section C): every transfer/
  // handover below was silently failing INVENTORY_CUSTODIAN_NOT_IN_CLINIC,
  // and the test only APPEARED to pass because the pre-Section-C state
  // machine let simAcceptHandover's WAREHOUSE-origin HANDOVER through as a
  // no-op holder check (isCustodied(WAREHOUSE) is false) — landing on
  // PRACTITIONER by coincidence, never by actually exercising the chain. The
  // new HANDOVER_REQUIRES_CUSTODIED_SOURCE guard closes exactly that
  // loophole, which is what turned this pre-existing fixture gap into a
  // visible failure.
  users.push({ id: 'staff-1', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  users.push({ id: 'dentist-1', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });

  simTransfer(warehouseCtx, ['parcel-1'], 'staff-1');
  simHandover(staffCtx, ['parcel-1'], 'dentist-1');
  simAcceptHandover(dentistCtx, ['parcel-1']);
  assert.equal(records[0].location, 'PRACTITIONER');

  const r1 = simReturn(dentistCtx, ['parcel-1']);
  assert.equal(r1[0].ok, true);
  assert.equal(records[0].location, 'RETURN_PENDING');

  const r2 = simReturn(warehouseReceiveCtx, ['parcel-1']);
  assert.equal(r2[0].ok, true);
  assert.equal(records[0].location, 'WAREHOUSE');
  assert.equal(records[0].custodianUserId, null);

  assert.equal(events.some((e) => e.type === 'CONSUME'), false, 'a returned parcel must never pass through CONSUME');
  assert.equal(items[0].currentStock, 5, 'stock never moves on a return — it was never consumed');
});

section('── Warehouse issue creates a custody transfer, not consumption ──────────');

test('a TRANSFER event never appears alongside a stock-changing InventoryTransaction', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', currentStock: 20, consumptionUnitId: null });
  records.push({
    id: 'parcel-1', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-3',
    location: 'WAREHOUSE', custodianUserId: null, quantity: 3, isActive: true, pendingAcceptanceForUserId: null,
  });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };
  simTransfer(ctx, ['parcel-1'], 'staff-1');
  assert.equal(transactions.length, 0, 'no InventoryTransaction row is ever written for a TRANSFER');
  assert.equal(items[0].currentStock, 20);
});

section('── Holder-only mutation enforcement ────────────────────────────────────');

test('a user cannot transfer a parcel they do not hold', () => {
  resetFixtures();
  records.push({
    id: 'parcel-1', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-4',
    location: 'STAFF', custodianUserId: 'staff-A', quantity: 1, isActive: true, pendingAcceptanceForUserId: null,
  });
  // Target is a legitimate same-site user — isolates NOT_HOLDER from the
  // separate cross-tenant custodian guard (tested on its own below).
  users.push({ id: 'staff-C', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const impostorCtx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'staff-B', actorPermissions: new Set() };
  const result = simTransfer(impostorCtx, ['parcel-1'], 'staff-C');
  assert.equal(result[0].ok, false);
  if (!result[0].ok) assert.equal(result[0].code, 'NOT_HOLDER');
});

test('a user cannot hand over a parcel they do not hold', () => {
  resetFixtures();
  records.push({
    id: 'parcel-1', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-5',
    location: 'STAFF', custodianUserId: 'staff-A', quantity: 1, isActive: true, pendingAcceptanceForUserId: null,
  });
  users.push({ id: 'dentist-1', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const impostorCtx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'staff-B', actorPermissions: new Set() };
  const result = simHandover(impostorCtx, ['parcel-1'], 'dentist-1');
  assert.equal(result[0].ok, false);
  if (!result[0].ok) assert.equal(result[0].code, 'NOT_HOLDER');
});

test('a user cannot return a parcel they do not hold', () => {
  resetFixtures();
  records.push({
    id: 'parcel-1', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-6',
    location: 'PRACTITIONER', custodianUserId: 'dentist-A', quantity: 1, isActive: true, pendingAcceptanceForUserId: null,
  });
  const impostorCtx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'dentist-B', actorPermissions: new Set(['inventory.return.create'] as InventoryPermission[]) };
  const result = simReturn(impostorCtx, ['parcel-1']);
  assert.equal(result[0].ok, false);
  if (!result[0].ok) assert.equal(result[0].code, 'NOT_HOLDER');
});

test('a user cannot consume a parcel held by someone else', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', currentStock: 5, consumptionUnitId: null });
  records.push({
    id: 'parcel-1', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-7',
    location: 'PRACTITIONER', custodianUserId: 'dentist-A', quantity: 1, isActive: true, pendingAcceptanceForUserId: null,
  });
  const impostorCtx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'dentist-B', actorPermissions: new Set(['inventory.consume'] as InventoryPermission[]) };
  const result = simConsume(impostorCtx, ['parcel-1']);
  assert.equal(result[0].ok, false);
  if (!result[0].ok) assert.equal(result[0].code, 'NOT_HOLDER');
  assert.equal(items[0].currentStock, 5, 'stock must not move on a rejected consume attempt');
});

section('── Cross-tenant custody guard: cannot assign a parcel to another site\'s user ──');

test('the pure state machine ALONE would allow a cross-site assignment — it has no notion of tenants', () => {
  // Isolates exactly what the service-level guard adds: evaluateTransition()
  // only ever sees location/custodianUserId/permissions, never a site or
  // organization id, so a target user from a completely different tenant
  // looks identical to a legitimate one at this layer. This is the "if the
  // guard were removed" control case for the tests below.
  const result = evaluateTransition({
    eventType: 'TRANSFER',
    from: { location: 'WAREHOUSE', custodianUserId: null },
    to: { location: 'STAFF', custodianUserId: 'user-from-site-B' },
    actorUserId: 'wh-mgr-site-A',
    actorPermissions: new Set(),
  });
  assert.equal(result.ok, true, 'the pure module has no way to reject this — proving the guard must live in the DB layer');
});

test('transferCustody to a user who belongs to a DIFFERENT site is rejected (INVENTORY_CUSTODIAN_NOT_IN_CLINIC)', () => {
  resetFixtures();
  records.push({
    id: 'parcel-1', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-xtenant-1',
    location: 'WAREHOUSE', custodianUserId: null, quantity: 1, isActive: true, pendingAcceptanceForUserId: null,
  });
  // A real, active, same-organization user — just assigned to site-B, not site-A.
  users.push({ id: 'user-site-B', siteId: 'site-B', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });

  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };
  const result = simTransfer(ctx, ['parcel-1'], 'user-site-B');
  assert.equal(result[0].ok, false);
  if (!result[0].ok) assert.equal(result[0].code, 'INVENTORY_CUSTODIAN_NOT_IN_CLINIC');
  assert.equal(records[0].location, 'WAREHOUSE', 'the parcel must not move when the target is rejected');
  assert.equal(records[0].custodianUserId, null);
});

test('handoverToPractitioner to a user who belongs to a DIFFERENT site is rejected', () => {
  resetFixtures();
  records.push({
    id: 'parcel-1', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-xtenant-2',
    location: 'STAFF', custodianUserId: 'staff-1', quantity: 1, isActive: true, pendingAcceptanceForUserId: null,
  });
  users.push({ id: 'dentist-site-B', siteId: 'site-B', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });

  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'staff-1', actorPermissions: new Set() };
  const result = simHandover(ctx, ['parcel-1'], 'dentist-site-B');
  assert.equal(result[0].ok, false);
  if (!result[0].ok) assert.equal(result[0].code, 'INVENTORY_CUSTODIAN_NOT_IN_CLINIC');
  assert.equal(records[0].location, 'STAFF', 'the parcel must not move into IN_TRANSIT toward a cross-site recipient');
});

test('a cross-site user is rejected even from another ORGANIZATION entirely (not just a sibling site)', () => {
  resetFixtures();
  records.push({
    id: 'parcel-1', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-xtenant-3',
    location: 'WAREHOUSE', custodianUserId: null, quantity: 1, isActive: true, pendingAcceptanceForUserId: null,
  });
  users.push({ id: 'user-other-org', siteId: 'site-Z', organizationId: 'org-2', isActive: true, canAccessAllClinics: false });

  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };
  const result = simTransfer(ctx, ['parcel-1'], 'user-other-org');
  assert.equal(result[0].ok, false);
  if (!result[0].ok) assert.equal(result[0].code, 'INVENTORY_CUSTODIAN_NOT_IN_CLINIC');
});

test('transferCustody to a user with no active UserClinic row for this site is rejected, even same-organization', () => {
  resetFixtures();
  records.push({
    id: 'parcel-1', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-xtenant-4',
    location: 'WAREHOUSE', custodianUserId: null, quantity: 1, isActive: true, pendingAcceptanceForUserId: null,
  });
  // Same org, own default site is site-B, and their explicit UserClinic
  // grant for site-A is present but INACTIVE (e.g. revoked).
  users.push({ id: 'revoked-user', siteId: 'site-B', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  userClinics.push({ userId: 'revoked-user', siteId: 'site-A', isActive: false });

  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };
  const result = simTransfer(ctx, ['parcel-1'], 'revoked-user');
  assert.equal(result[0].ok, false);
  if (!result[0].ok) assert.equal(result[0].code, 'INVENTORY_CUSTODIAN_NOT_IN_CLINIC');
});

test('a valid same-site user (own default site) still succeeds — no regression', () => {
  resetFixtures();
  records.push({
    id: 'parcel-1', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-xtenant-5',
    location: 'WAREHOUSE', custodianUserId: null, quantity: 1, isActive: true, pendingAcceptanceForUserId: null,
  });
  users.push({ id: 'staff-own-site', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });

  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };
  const result = simTransfer(ctx, ['parcel-1'], 'staff-own-site');
  assert.equal(result[0].ok, true);
  assert.equal(records[0].location, 'STAFF');
  assert.equal(records[0].custodianUserId, 'staff-own-site');
});

test('a valid target via an active UserClinic grant (not their default site) still succeeds — no regression', () => {
  resetFixtures();
  records.push({
    id: 'parcel-1', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-xtenant-6',
    location: 'WAREHOUSE', custodianUserId: null, quantity: 1, isActive: true, pendingAcceptanceForUserId: null,
  });
  // Default site is site-B, but holds an active UserClinic grant for site-A.
  users.push({ id: 'multi-site-user', siteId: 'site-B', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  userClinics.push({ userId: 'multi-site-user', siteId: 'site-A', isActive: true });

  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };
  const result = simTransfer(ctx, ['parcel-1'], 'multi-site-user');
  assert.equal(result[0].ok, true);
});

test('an inactive (deactivated) target user is rejected regardless of their site assignment', () => {
  resetFixtures();
  records.push({
    id: 'parcel-1', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-xtenant-7',
    location: 'WAREHOUSE', custodianUserId: null, quantity: 1, isActive: true, pendingAcceptanceForUserId: null,
  });
  users.push({ id: 'deactivated-user', siteId: 'site-A', organizationId: 'org-1', isActive: false, canAccessAllClinics: false });

  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };
  const result = simTransfer(ctx, ['parcel-1'], 'deactivated-user');
  assert.equal(result[0].ok, false);
  if (!result[0].ok) assert.equal(result[0].code, 'INVENTORY_CUSTODIAN_NOT_IN_CLINIC');
});

test('a mixed batch transfer: one valid same-site target parcel succeeds while a cross-site one fails independently', () => {
  resetFixtures();
  records.push({
    id: 'parcel-1', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-xtenant-8',
    location: 'WAREHOUSE', custodianUserId: null, quantity: 1, isActive: true, pendingAcceptanceForUserId: null,
  });
  users.push({ id: 'staff-own-site', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  users.push({ id: 'user-site-B', siteId: 'site-B', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });

  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };
  const validTarget = simTransfer(ctx, ['parcel-1'], 'staff-own-site');
  assert.equal(validTarget[0].ok, true);

  // reset just the record's location for a clean second call
  records[0].location = 'WAREHOUSE';
  records[0].custodianUserId = null;
  const crossClinicTarget = simTransfer(ctx, ['parcel-1'], 'user-site-B');
  assert.equal(crossClinicTarget[0].ok, false);
  if (!crossClinicTarget[0].ok) assert.equal(crossClinicTarget[0].code, 'INVENTORY_CUSTODIAN_NOT_IN_CLINIC');
});

test('custodyService.ts checks the target custodian\'s site access AFTER the FOR UPDATE lock, before evaluateTransition (source regression)', () => {
  const serviceSrc = src('../services/inventory/custodyService.ts');
  const lockIdx = serviceSrc.indexOf('FOR UPDATE');
  const guardIdx = serviceSrc.indexOf('await assertCustodianInSite(tx,');
  const evalIdx = serviceSrc.indexOf('const decision = evaluateTransition({');
  assert.ok(lockIdx >= 0 && guardIdx >= 0 && evalIdx >= 0);
  assert.ok(lockIdx < guardIdx, 'the cross-tenant guard must run after the FOR UPDATE lock');
  assert.ok(guardIdx < evalIdx, 'the cross-tenant guard must run before evaluateTransition (fail closed before deciding the transition)');
});

test('assertCustodianInSite reads the target user fresh from `tx` (the transaction client), not from a request-scoped cache (source regression)', () => {
  const serviceSrc = src('../services/inventory/custodyService.ts');
  const fnStart = serviceSrc.indexOf('async function assertCustodianInSite');
  const fnEnd = serviceSrc.indexOf('\n}', fnStart);
  const body = serviceSrc.slice(fnStart, fnEnd);
  assert.match(body, /tx\.user\.findUnique\(/);
  // NoraStock: membership is read from Membership/SiteAccess on `tx` (NoraMedi read UserClinic).
  assert.match(body, /tx\.membership\.findUnique\(/);
  assert.match(body, /organizationId_userId:\s*\{\s*organizationId,\s*userId:\s*targetUserId\s*\}/, 'must use the same Membership compound key as tenancy/context.ts');
});

section('── CONSUMED serialized unit can never return to WAREHOUSE (service-level) ──');

test('once CONSUMED, no service-level call can move the parcel back to WAREHOUSE', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', currentStock: 1, consumptionUnitId: null });
  records.push({
    id: 'parcel-1', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-8',
    location: 'CONSUMED', custodianUserId: null, quantity: 1, isActive: false, pendingAcceptanceForUserId: null,
  });
  const managerCtx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'mgr-1', actorPermissions: new Set(['inventory.adjust'] as InventoryPermission[]) };
  const result = runBatch(['parcel-1'], (id) =>
    simApplyTransition(managerCtx, id, 'ADJUSTMENT', { location: 'WAREHOUSE', custodianUserId: null }, {
      isOverride: true,
      overrideReason: 'Trying to reverse a consumption',
    }),
  );
  assert.equal(result[0].ok, false);
  if (!result[0].ok) assert.equal(result[0].code, 'CONSUMED_CANNOT_RETURN_TO_WAREHOUSE');
});

section('── Warehouse role attempting CONSUME is rejected ──────────────────────');

test('a WAREHOUSE_STAFF actor holding the parcel still cannot consume it (no inventory.consume)', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', currentStock: 5, consumptionUnitId: null });
  records.push({
    id: 'parcel-1', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-9',
    location: 'STAFF', custodianUserId: 'wh-staff-1', quantity: 1, isActive: true, pendingAcceptanceForUserId: null,
  });
  const warehouseStaffPerms = new Set<InventoryPermission>([
    'inventory.read', 'inventory.scan', 'inventory.receive', 'inventory.transfer.create',
    'inventory.transfer.receive', 'inventory.return.receive', 'inventory.count',
    'inventory.location.read', 'inventory.expiry.read', 'inventory.movement.read', 'inventory.loss.write',
  ]);
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-staff-1', actorPermissions: warehouseStaffPerms };
  const result = simConsume(ctx, ['parcel-1']);
  assert.equal(result[0].ok, false);
  if (!result[0].ok) assert.equal(result[0].code, 'CONSUME_REQUIRES_PERMISSION');
  assert.equal(items[0].currentStock, 5);
});

section('── Sequential multi-parcel scan+transfer in one request ───────────────');

test('transferring an array of scanned parcel ids in one call moves every one of them and reports per-parcel results', () => {
  resetFixtures();
  for (const n of [1, 2, 3, 4]) {
    records.push({
      id: `parcel-${n}`, siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: `NM-batch-${n}`,
      location: 'WAREHOUSE', custodianUserId: null, quantity: 1, isActive: true, pendingAcceptanceForUserId: null,
    });
  }
  users.push({ id: 'staff-1', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };
  const results = simTransfer(ctx, ['parcel-1', 'parcel-2', 'parcel-3', 'parcel-4'], 'staff-1');
  assert.equal(results.length, 4);
  assert.ok(results.every((r) => r.ok === true));
  assert.ok(records.every((r) => r.location === 'STAFF' && r.custodianUserId === 'staff-1'));
});

test('a mixed batch (one already-held parcel) reports per-parcel success/failure instead of failing the whole request', () => {
  resetFixtures();
  records.push({
    id: 'parcel-1', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-mix-1',
    location: 'WAREHOUSE', custodianUserId: null, quantity: 1, isActive: true, pendingAcceptanceForUserId: null,
  });
  records.push({
    id: 'parcel-2', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-mix-2',
    location: 'STAFF', custodianUserId: 'someone-else', quantity: 1, isActive: true, pendingAcceptanceForUserId: null,
  });
  users.push({ id: 'staff-1', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };
  const results = simTransfer(ctx, ['parcel-1', 'parcel-2'], 'staff-1');
  assert.equal(results[0].ok, true);
  assert.equal(results[1].ok, false);
  if (!results[1].ok) assert.equal(results[1].code, 'NOT_HOLDER');
  assert.equal(records.find((r) => r.id === 'parcel-1')!.location, 'STAFF', 'the valid parcel still transfers');
});

section('── Cross-site scan resolves to not_found ─────────────────────────────');

test('a NoraMedi QR code that belongs to another site never resolves, even though it exists in the DB', () => {
  resetFixtures();
  records.push({
    id: 'parcel-1', siteId: 'site-B', itemId: 'item-1', batchId: null, qrCode: 'NM-shared-code',
    location: 'WAREHOUSE', custodianUserId: null, quantity: 1, isActive: true, pendingAcceptanceForUserId: null,
  });
  const result = simResolveScan('site-A', 'NM-shared-code');
  assert.deepEqual(result, { kind: 'not_found' });
});

test('the same code resolves correctly when queried from its own site', () => {
  resetFixtures();
  records.push({
    id: 'parcel-1', siteId: 'site-B', itemId: 'item-1', batchId: null, qrCode: 'NM-shared-code',
    location: 'WAREHOUSE', custodianUserId: null, quantity: 1, isActive: true, pendingAcceptanceForUserId: null,
  });
  const result = simResolveScan('site-B', 'NM-shared-code');
  assert.deepEqual(result, { kind: 'custody_qr', custodyRecordId: 'parcel-1' });
});

test('scanResolver.ts scopes every lookup (custody QR, batch serial, batch barcode, item barcode) by siteId (source regression)', () => {
  const resolverSrc = src('../services/inventory/scanResolver.ts');
  const findCalls = [...resolverSrc.matchAll(/prisma\.(inventoryCustodyRecord|inventoryBatch|inventoryItem)\.find\w+\(\{([\s\S]{0,200}?)\}\)/g)];
  assert.ok(findCalls.length >= 4, `expected at least 4 scoped lookups in resolveScan, found ${findCalls.length}`);
  for (const match of findCalls) {
    assert.match(match[2], /siteId/, `lookup on ${match[1]} must be scoped by siteId: ${match[2].slice(0, 80)}`);
  }
});

section('── GS1 parsing falls back to a literal match, never rejects outright ───');

test('scanResolver.ts falls back to a literal candidate when GS1 parsing yields nothing (source regression)', () => {
  const resolverSrc = src('../services/inventory/scanResolver.ts');
  assert.match(resolverSrc, /uniqueNonEmpty\(\[gs1\?\.\w+,\s*code\]\)/, 'the literal `code` must always be a fallback candidate alongside any GS1 field');
  assert.match(resolverSrc, /return null;/, 'parseGs1 must be able to return null (not throw) when the string is not GS1');
});

section('── Expired-batch consume guard (real assertBatchUsable + evaluateTransition) ──');

function pushExpiryFixture(opts: { expiryDate: Date | null; permissions: InventoryPermission[] }) {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', currentStock: 5, consumptionUnitId: null });
  batches.push({ id: 'batch-1', siteId: 'site-A', quantity: 5, expiryDate: opts.expiryDate });
  records.push({
    id: 'parcel-1', siteId: 'site-A', itemId: 'item-1', batchId: 'batch-1', qrCode: 'NM-EXP-1',
    location: 'WAREHOUSE', custodianUserId: null, quantity: 5, isActive: true, pendingAcceptanceForUserId: null,
  });
  return { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'dentist-1', actorPermissions: new Set(opts.permissions) } as ActorCtx;
}

const EXPIRED = new Date(Date.now() - 24 * 60 * 60 * 1000);
const NOT_EXPIRED = new Date(Date.now() + 24 * 60 * 60 * 1000);

// Falsifiable control: this is exactly the shape production defect #1 had —
// remove the assertBatchUsable() wiring from simConsume (or from the real
// consumeCustody) and this assertion fails, because the expired batch would
// consume cleanly with ok:true instead of being refused.
test('a PRACTITIONER (inventory.consume only, no inventory.expiry.override) consuming an EXPIRED batch is refused, stock untouched', () => {
  const ctx = pushExpiryFixture({ expiryDate: EXPIRED, permissions: ['inventory.consume'] });
  const result = simConsume(ctx, ['parcel-1']);
  assert.equal(result[0].ok, false);
  assert.equal((result[0] as any).code, 'INVENTORY_BATCH_EXPIRED');
  assert.equal(items[0].currentStock, 5, 'a refused consume must not decrement item stock');
  assert.equal(batches[0].quantity, 5, 'a refused consume must not decrement batch quantity');
  assert.equal(records[0].location, 'WAREHOUSE', 'a refused consume must not move the parcel to CONSUMED');
  assert.equal(auditLogs.length, 0);
});

test('a holder of inventory.expiry.override consuming an EXPIRED batch WITHOUT a reason is still refused', () => {
  const ctx = pushExpiryFixture({ expiryDate: EXPIRED, permissions: ['inventory.consume', 'inventory.expiry.override'] });
  const result = simConsume(ctx, ['parcel-1']);
  assert.equal(result[0].ok, false);
  assert.equal((result[0] as any).code, 'INVENTORY_BATCH_EXPIRED');
  assert.equal(items[0].currentStock, 5);
});

test('a holder of inventory.expiry.override consuming an EXPIRED batch WITH a blank/whitespace reason is still refused', () => {
  const ctx = pushExpiryFixture({ expiryDate: EXPIRED, permissions: ['inventory.consume', 'inventory.expiry.override'] });
  const result = simConsume(ctx, ['parcel-1'], { overrideReason: '   ' });
  assert.equal(result[0].ok, false);
  assert.equal((result[0] as any).code, 'INVENTORY_BATCH_EXPIRED');
});

test('a holder of inventory.expiry.override consuming an EXPIRED batch WITH a real reason succeeds and writes an audit row', () => {
  const ctx = pushExpiryFixture({ expiryDate: EXPIRED, permissions: ['inventory.consume', 'inventory.expiry.override'] });
  const result = simConsume(ctx, ['parcel-1'], { overrideReason: 'Clinically necessary, patient consented' });
  assert.equal(result[0].ok, true);
  assert.equal(items[0].currentStock, 0, 'an authorized override still actually draws the stock');
  assert.equal(batches[0].quantity, 0);
  assert.equal(records[0].location, 'CONSUMED');
  assert.equal(auditLogs.length, 1, 'the override must write exactly one AuditLog row');
  assert.equal(auditLogs[0].entityId, 'parcel-1');
  assert.equal(auditLogs[0].action, 'inventory_custody_override');
  assert.equal(auditLogs[0].reason, 'Clinically necessary, patient consented');
});

// Control (requirement #4): a NON-expired batch consumes exactly as before —
// no permission, no reason, no audit row — proving this is not a blanket
// block on all batch-tracked consumption.
test('control: a NON-expired batch consumes normally for a plain inventory.consume holder, no override needed', () => {
  const ctx = pushExpiryFixture({ expiryDate: NOT_EXPIRED, permissions: ['inventory.consume'] });
  const result = simConsume(ctx, ['parcel-1']);
  assert.equal(result[0].ok, true);
  assert.equal(items[0].currentStock, 0);
  assert.equal(batches[0].quantity, 0);
  assert.equal(auditLogs.length, 0, 'a non-expired consume must not write an override audit row');
});

// Control (requirement #4): a parcel with NO batch at all (QUANTITY-tracked
// item) is entirely unaffected by the guard.
test('control: a parcel with no batchId (QUANTITY-tracked item) is never subject to the expiry guard', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', currentStock: 5, consumptionUnitId: null });
  records.push({
    id: 'parcel-1', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-EXP-2',
    location: 'WAREHOUSE', custodianUserId: null, quantity: 5, isActive: true, pendingAcceptanceForUserId: null,
  });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'dentist-1', actorPermissions: new Set(['inventory.consume']) };
  const result = simConsume(ctx, ['parcel-1']);
  assert.equal(result[0].ok, true);
  assert.equal(items[0].currentStock, 0);
});

section('── Every custody mutation writes an event; the history is append-only ──');

test('custodyService.ts never calls update or delete on inventoryCustodyEvent anywhere (source regression)', () => {
  const serviceSrc = src('../services/inventory/custodyService.ts');
  assert.equal(/tx\.inventoryCustodyEvent\.update\w*\(/.test(serviceSrc), false, 'no update on inventoryCustodyEvent is allowed');
  assert.equal(/tx\.inventoryCustodyEvent\.delete\w*\(/.test(serviceSrc), false, 'no delete on inventoryCustodyEvent is allowed');
  assert.equal(/prisma\.inventoryCustodyEvent\.update\w*\(/.test(serviceSrc), false);
  assert.equal(/prisma\.inventoryCustodyEvent\.delete\w*\(/.test(serviceSrc), false);
  const createCount = (serviceSrc.match(/inventoryCustodyEvent\.create\(/g) ?? []).length;
  assert.ok(createCount >= 1, 'expected at least one inventoryCustodyEvent.create call');
});

test('every write path in custodyService.ts (applyTransition) both updates the projection and creates an event inside the same transaction', () => {
  const serviceSrc = src('../services/inventory/custodyService.ts');
  const fnStart = serviceSrc.indexOf('async function applyTransition');
  const fnEnd = serviceSrc.indexOf('\n// ── RECEIVE', fnStart);
  const body = serviceSrc.slice(fnStart, fnEnd > fnStart ? fnEnd : undefined);
  assert.match(body, /tx\.inventoryCustodyRecord\.update\(/);
  assert.match(body, /tx\.inventoryCustodyEvent\.create\(/);
});

section('── Override auditing (source regression) ───────────────────────────────');

test('applyTransition writes an AuditLog row via writeAuditLogInTx whenever isOverride is true, in the same transaction', () => {
  const serviceSrc = src('../services/inventory/custodyService.ts');
  assert.match(serviceSrc, /import \{ writeAuditLogInTx \} from '\.\/custodyAudit\.js';/);
  assert.match(serviceSrc, /if \(opts\.isOverride === true\) \{\s*\n\s*await writeAuditLogInTx\(tx,/);
});

section('── CONSUME writes InventoryItem/InventoryBatch decrement + InventoryTransaction (source regression) ──');

test('consumeCustody decrements InventoryItem.currentStock with a guarded updateMany (currentStock >= qty)', () => {
  const serviceSrc = src('../services/inventory/custodyService.ts');
  const fnStart = serviceSrc.indexOf('export async function consumeCustody');
  const fnEnd = serviceSrc.indexOf('\n// ── LOSS', fnStart);
  const body = serviceSrc.slice(fnStart, fnEnd);
  assert.match(body, /currentStock:\s*\{\s*gte:\s*sumExact\(\[qty,\s*reservedNow\],\s*SCALE\.quantity\)\s*\}/);
  assert.match(body, /tx\.inventoryTransaction\.create\(/);
  assert.match(body, /type:\s*'out'/);
});

test('EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section E) — consumeCustody refuses a non-active (quarantined/recalled) batch, with no override', () => {
  const serviceSrc = src('../services/inventory/custodyService.ts');
  const fnStart = serviceSrc.indexOf('export async function consumeCustody');
  const fnEnd = serviceSrc.indexOf('\n// ── LOSS', fnStart);
  const body = serviceSrc.slice(fnStart, fnEnd);
  // The batch is fetched WITH its status (not just expiryDate/unitCost) and
  // refused before assertBatchUsable ever runs, so an in-flight parcel
  // already checked out of a lot that was quarantined/recalled AFTER the
  // draw cannot be consumed either — this is the gap assignFromStock's own
  // (pre-existing) `batch.status !== 'active'` guard did not close, because
  // that guard only stops a NEW draw, not an existing one.
  assert.match(body, /select:\s*\{\s*id:\s*true,\s*status:\s*true,\s*expiryDate:\s*true,\s*unitCost:\s*true\s*\}/);
  assert.match(body, /batch\.status !== 'active'/);
  assert.match(body, /'BATCH_NOT_ASSIGNABLE'/);
  const statusCheckIdx = body.indexOf("batch.status !== 'active'");
  const assertUsableIdx = body.indexOf('assertBatchUsable(batch');
  assert.ok(statusCheckIdx >= 0 && assertUsableIdx > statusCheckIdx, 'the status refusal must run BEFORE the expiry check, and with no override path');
});

test('SEC (staging) — TRANSFER/HANDOVER refuse a non-active batch (full move AND split); RETURN is never guarded', () => {
  const serviceSrc = src('../services/inventory/custodyService.ts');
  const helperStart = serviceSrc.indexOf('async function assertBatchAllowsOnwardMovement');
  const helperEnd = serviceSrc.indexOf('type ApplyTransitionOpts', helperStart);
  const helper = serviceSrc.slice(helperStart, helperEnd);
  assert.match(helper, /eventType !== 'TRANSFER' && eventType !== 'HANDOVER'\) return/);
  assert.match(helper, /batch\.status !== 'active'/);
  assert.match(helper, /'BATCH_NOT_ASSIGNABLE'/);
  assert.match(helper, /cannot be transferred into custody/);
  // Wired into BOTH the full-move core and the partial-split path, before the state-machine decision.
  const core = serviceSrc.slice(serviceSrc.indexOf('async function applyTransition('), serviceSrc.indexOf('async function applyMovementOrSplit('));
  assert.match(core, /assertBatchAllowsOnwardMovement\(tx, ctx\.siteId, row, eventType\)/);
  assert.ok(core.indexOf('assertBatchAllowsOnwardMovement') < core.indexOf('evaluateTransition('));
  const splitStart = serviceSrc.indexOf('async function applyMovementOrSplit(');
  const splitFn = serviceSrc.slice(splitStart, serviceSrc.indexOf('\n}\n', splitStart));
  assert.match(splitFn, /assertBatchAllowsOnwardMovement\(tx, ctx\.siteId, row, eventType\)/);
  assert.ok(splitFn.indexOf('assertBatchAllowsOnwardMovement') < splitFn.indexOf('evaluateTransition('));
  // returnCustody calls applyTransition with 'RETURN', which the helper ignores.
  const retStart = serviceSrc.indexOf('export async function returnCustody');
  assert.doesNotMatch(serviceSrc.slice(retStart, retStart + 2500), /assertBatchAllowsOnwardMovement/);
});

test('the CONSUME InventoryTransaction carries referenceType/referenceId pointing back at the custody event that caused it', () => {
  const serviceSrc = src('../services/inventory/custodyService.ts');
  const fnStart = serviceSrc.indexOf('export async function consumeCustody');
  const fnEnd = serviceSrc.indexOf('\n// ── LOSS', fnStart);
  const body = serviceSrc.slice(fnStart, fnEnd);
  assert.match(body, /referenceType:\s*'CUSTODY_EVENT'/);
  assert.match(body, /referenceId:\s*result\.event\.id/);
});

section('── Route permission gates (source regression) ──────────────────────────');

const custodyRouteSrc = src('../routes/inventoryCustody.ts');
const scanRouteSrc = src('../routes/inventoryScan.ts');

const expectedGates: Array<[string, string]> = [
  ["router.get('/inventory/custody',", 'inventory.location.read'],
  ["router.get('/inventory/custody/mine',", 'inventory.assigned.read'],
  ["router.get('/inventory/custody/:id',", 'inventory.location.read'],
  ["router.post('/inventory/custody/transfer',", 'inventory.transfer.create'],
  ["router.post('/inventory/custody/handover',", 'inventory.handover.create'],
  ["router.post('/inventory/custody/accept',", 'inventory.handover.receive'],
  ["router.post('/inventory/custody/return',", 'inventory.return.create'],
  ["router.post('/inventory/custody/return/receive',", 'inventory.return.receive'],
  ["router.post('/inventory/custody/consume',", 'inventory.consume'],
  ["router.post('/inventory/custody/loss',", 'inventory.loss.write'],
  ["router.post('/inventory/custody/loss/approve',", 'inventory.loss.approve'],
  // EPIC-05-CUSTODY-QUANTITY-001 — the quantity-stock -> custody bridge.
  // BOTH reuse `inventory.transfer.create`, the permission POST
  // /inventory/custody/transfer above already uses: the bridge is the same
  // business verb ("assign warehouse stock to a staff member") reached from a
  // different starting point, so it mints no permission of its own. The READ
  // route is deliberately gated on the WRITE permission rather than the
  // broader `inventory.location.read` — it exists only to decide what the
  // assignment UI may offer, making it strictly narrower than an existing
  // read, never wider.
  ["router.get('/inventory/custody/assignable-stock/:itemId',", 'inventory.transfer.create'],
  ["router.post('/inventory/custody/assign-from-stock',", 'inventory.transfer.create'],
  // EPIC-05-TRACE-UNIT-001 — printable parcel labels. Gated on
  // `inventory.location.read`, the SAME permission GET /inventory/custody (the
  // warehouse parcel list) already uses, and the narrowest existing one that
  // means "may see this site's physical tracked parcels". A label discloses
  // strictly LESS than that list already does — product name, lot, serial,
  // expiry, quantity and the parcel's own code; no custodian, no location, no
  // history, no cost. It is a POST only because the selection is a list of ids
  // (the same reason /scan/batch-resolve is), and it writes nothing to
  // inventory: no stock, no transaction, no batch, no custody record, no
  // custody event, no new identifier.
  ["router.post('/inventory/custody/labels',", 'inventory.location.read'],
  // EPIC-05-TRACE-UNIT-001-R1 — "which parcels did THIS approved purchase
  // invoice materialize", so the operator can print that delivery's labels
  // from the invoice instead of hunting them out of the whole board. Gated on
  // the SAME `inventory.location.read` as the parcel list and the label route
  // it feeds: the response is a strict SUBSET of what GET /inventory/custody
  // already returns for the same rows (no custodian, no history), so it can
  // disclose nothing a holder of this permission could not already read. No
  // permission was minted and none was widened.
  ["router.get('/inventory/custody/by-purchase-invoice/:invoiceId',", 'inventory.location.read'],
];

for (const [marker, permission] of expectedGates) {
  test(`${marker} is gated by requireInventoryProPermission('${permission}')`, () => {
    const idx = custodyRouteSrc.indexOf(marker);
    assert.ok(idx >= 0, `route not found: ${marker}`);
    const line = custodyRouteSrc.slice(idx, custodyRouteSrc.indexOf('\n', idx));
    assert.match(line, new RegExp(`requireInventoryProPermission\\('${permission.replace('.', '\\.')}'\\)`));
  });
}

test('every mutating custody route is wrapped in requireInventoryProPermission (no bare router.post)', () => {
  const postLines = custodyRouteSrc.split('\n').filter((l) => l.trim().startsWith('router.post('));
  for (const line of postLines) {
    assert.match(line, /requireInventoryProPermission\(/, `unguarded POST route: ${line.trim()}`);
  }
});

test('the /mine route is registered before the /:id route (Express route-order regression)', () => {
  const mineIdx = custodyRouteSrc.indexOf("'/inventory/custody/mine'");
  const idIdx = custodyRouteSrc.indexOf("'/inventory/custody/:id'");
  assert.ok(mineIdx >= 0 && idIdx >= 0);
  assert.ok(mineIdx < idIdx, '/mine must be registered before /:id or Express would match "mine" as the :id param');
});

for (const [marker, permission] of [
  ["router.post('/inventory/scan/resolve',", 'inventory.scan'],
  ["router.post('/inventory/scan/batch-resolve',", 'inventory.scan'],
] as Array<[string, string]>) {
  test(`${marker} is gated by requireInventoryProPermission('${permission}')`, () => {
    const idx = scanRouteSrc.indexOf(marker);
    assert.ok(idx >= 0, `route not found: ${marker}`);
    const line = scanRouteSrc.slice(idx, scanRouteSrc.indexOf('\n', idx));
    assert.match(line, new RegExp(`requireInventoryProPermission\\('${permission.replace('.', '\\.')}'\\)`));
  });
}

test('batch-resolve never fails the whole request over one bad code (source regression: no per-code throw inside the loop)', () => {
  const resolverSrc = src('../services/inventory/scanResolver.ts');
  const fnStart = resolverSrc.indexOf('export async function resolveScanBatch');
  const body = resolverSrc.slice(fnStart);
  assert.match(body, /for \(const code of codes\)/);
  assert.equal(/try\s*\{[\s\S]*catch/.test(body), false, 'resolveScanBatch should not need its own try/catch — resolveScan() itself never throws for a miss, it returns not_found');
});

section('── Privacy: patient linkage is never selected for warehouse/assistant roles (source regression) ──');

test('locateParcel only spreads patient/appointment/treatment fields into the event select when includeSubjectLinkage is true', () => {
  const serviceSrc = src('../services/inventory/custodyService.ts');
  const fnStart = serviceSrc.indexOf('export async function locateParcel');
  const body = serviceSrc.slice(fnStart);
  assert.match(body, /\.\.\.\(args\.includeSubjectLinkage/, 'patient fields must be conditionally spread into the select, not always selected then filtered');
  assert.match(body, /subjectRef:\s*true/);
});

test('the GET /inventory/custody/:id route derives includeSubjectLinkage from mayViewSubjectLinkage(role), not from the caller-supplied query', () => {
  const idx = custodyRouteSrc.indexOf("router.get('/inventory/custody/:id'");
  const block = custodyRouteSrc.slice(idx, custodyRouteSrc.indexOf('});', idx));
  assert.match(block, /mayViewSubjectLinkage\(role\)/);
  assert.equal(/includeSubjectLinkage:\s*req\.(query|body)/.test(block), false, 'includeSubjectLinkage must never come from client input');
});

test('mayViewSubjectLinkage excludes exactly WAREHOUSE_STAFF, WAREHOUSE_MANAGER, and ASSISTANT (source regression on inventoryPermissions.ts)', () => {
  const permsSrc = src('../utils/inventoryPermissions.ts');
  const fnStart = permsSrc.indexOf('export function mayViewSubjectLinkage');
  const body = permsSrc.slice(fnStart, permsSrc.indexOf('\n}', fnStart));
  for (const excluded of ['WAREHOUSE_STAFF', 'WAREHOUSE_MANAGER', 'ASSISTANT']) {
    assert.ok(body.includes(excluded), `mayViewSubjectLinkage must exclude ${excluded}`);
  }
});

section('── GET /inventory/custody/assigned-to-me/:id — ownership-scoped, not permission-gated (PR #555 review) ──');

const assignedToMeMarker = "router.get('/inventory/custody/assigned-to-me/:id'";

test('the route exists and is registered before the catch-all /:id route (Express route-order regression)', () => {
  const assignedIdx = custodyRouteSrc.indexOf(assignedToMeMarker);
  const idIdx = custodyRouteSrc.indexOf("router.get('/inventory/custody/:id'");
  assert.ok(assignedIdx >= 0, 'assigned-to-me/:id route not found');
  assert.ok(idIdx >= 0);
  assert.ok(assignedIdx < idIdx, 'assigned-to-me/:id should be registered before the generic /:id route');
});

test('unlike every other custody GET route, it is deliberately NOT wrapped in requireInventoryProPermission — access is proven by ownership, not a role', () => {
  const idx = custodyRouteSrc.indexOf(assignedToMeMarker);
  const line = custodyRouteSrc.slice(idx, custodyRouteSrc.indexOf('\n', idx));
  assert.equal(/requireInventoryProPermission\(/.test(line), false, 'this route must not require any inventory.* permission');
});

test('the handler authorizes by ownership: it queries with the CALLER as recipientUserId, never a client-supplied id', () => {
  const idx = custodyRouteSrc.indexOf(assignedToMeMarker);
  const block = custodyRouteSrc.slice(idx, custodyRouteSrc.indexOf('\n});', idx));
  assert.match(block, /getAssignedCustodyRecordForRecipient\(/);
  assert.match(block, /recipientUserId:\s*req\.user!\.id/);
  assert.equal(/recipientUserId:\s*req\.(query|body)/.test(block), false, 'recipientUserId must never come from client input');
});

test('the handler still re-verifies tenant + module entitlement for the RECORD\'s own site via checkInventoryAccessForSite, with ZERO required permissions', () => {
  const idx = custodyRouteSrc.indexOf(assignedToMeMarker);
  const block = custodyRouteSrc.slice(idx, custodyRouteSrc.indexOf('\n});', idx));
  assert.match(block, /checkInventoryAccessForSite\(req,\s*record\.siteId,\s*\[\],\s*'inventory\.pro'\)/, 'must call with no extra permission arguments — a role/permission check here would reintroduce the exact bug this route exists to fix');
});

test('a missing/foreign record returns the same generic 404 body as the existing /:id route — an invisible row is indistinguishable from a missing one', () => {
  const idx = custodyRouteSrc.indexOf(assignedToMeMarker);
  const block = custodyRouteSrc.slice(idx, custodyRouteSrc.indexOf('\n});', idx));
  assert.match(block, /if \(!record\) return res\.status\(404\)\.json\(\{ error: 'Custody record not found'(?:, code: 'CUSTODY_RECORD_NOT_FOUND')? \}\);/);
});

test('an unauthenticated caller is rejected before any query runs', () => {
  const idx = custodyRouteSrc.indexOf(assignedToMeMarker);
  const block = custodyRouteSrc.slice(idx, idx + 300);
  assert.match(block, /if \(!req\.user\) return res\.status\(401\)/);
});

function getAssignedCustodyRecordForRecipientBody(serviceSrc: string): string {
  const fnStart = serviceSrc.indexOf('export async function getAssignedCustodyRecordForRecipient');
  assert.ok(fnStart >= 0, 'getAssignedCustodyRecordForRecipient not found');
  const nextExport = serviceSrc.indexOf('\nexport ', fnStart + 1);
  return serviceSrc.slice(fnStart, nextExport === -1 ? serviceSrc.length : nextExport);
}

test('getAssignedCustodyRecordForRecipient scopes the query by id AND custodianUserId in the SAME where clause (ownership proven by the query itself)', () => {
  const body = getAssignedCustodyRecordForRecipientBody(src('../services/inventory/custodyService.ts'));
  assert.match(body, /where:\s*\{\s*id:\s*args\.custodyRecordId,\s*custodianUserId:\s*args\.recipientUserId\s*\}/);
});

test('getAssignedCustodyRecordForRecipient\'s projection carries no patient linkage, no cost field, no other custodian/history data — minimum necessary only', () => {
  const body = getAssignedCustodyRecordForRecipientBody(src('../services/inventory/custodyService.ts'));
  for (const forbidden of ['patientId', 'patient:', 'unitCost', 'appointmentId', 'treatmentCaseId', 'custodian:', 'pendingAcceptanceFor', 'qrCode', 'isActive']) {
    assert.ok(!body.includes(forbidden), `projection leaks "${forbidden}"`);
  }
  assert.match(body, /select:\s*\{/, 'must use an explicit select, never a full-row include');
});

section('── EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section D) — TRANSFER-specific target refusals (source regression) ──');

// getEffectiveRoleForClinic/hasInventoryPermission themselves are already
// covered by utils/roles.ts's own tests and inventoryPermissionMatrix.test.ts
// — this section only proves the NEW glue in custodyService.ts (which self
// and role check runs, and only for TRANSFER, never HANDOVER) is actually
// wired, since custodyService.ts cannot be imported here (it pulls in the
// real db.js — see this file's own header) for a full execution test.

test('assertCustodianInSite accepts rejectHandoverReceiverRole and throws INVENTORY_TRANSFER_TARGET_NOT_ELIGIBLE when the target holds inventory.handover.receive', () => {
  const serviceSrc = src('../services/inventory/custodyService.ts');
  const fnStart = serviceSrc.indexOf('async function assertCustodianInSite');
  const fnEnd = serviceSrc.indexOf('\ntype ApplyTransitionOpts', fnStart);
  const body = serviceSrc.slice(fnStart, fnEnd);
  assert.match(body, /opts\.rejectHandoverReceiverRole/);
  assert.match(body, /hasInventoryPermission\(effectiveRole, 'inventory\.handover\.receive'\)/);
  assert.match(body, /'INVENTORY_TRANSFER_TARGET_NOT_ELIGIBLE'/);
});

test('both applyTransition and applyMovementOrSplit pass rejectHandoverReceiverRole ONLY for eventType TRANSFER', () => {
  const serviceSrc = src('../services/inventory/custodyService.ts');
  const matches = [...serviceSrc.matchAll(/rejectHandoverReceiverRole:\s*eventType === 'TRANSFER',/g)];
  assert.equal(matches.length, 2, 'expected exactly two call sites (full-move applyTransition + split-path applyMovementOrSplit) to pass this option');
});

test('both applyTransition and applyMovementOrSplit refuse a TRANSFER naming the record\'s own current holder as the target (INVENTORY_CANNOT_TRANSFER_TO_SELF)', () => {
  const serviceSrc = src('../services/inventory/custodyService.ts');
  const matches = [...serviceSrc.matchAll(/eventType === 'TRANSFER' && to\.custodianUserId && to\.custodianUserId === row\.custodianUserId\)/g)];
  assert.equal(matches.length, 2, 'expected exactly two self-transfer guards, one per call site');
  const codeMatches = [...serviceSrc.matchAll(/'INVENTORY_CANNOT_TRANSFER_TO_SELF'/g)];
  // Once in the CustodyServiceErrorCode union declaration, twice at the two throw sites.
  assert.equal(codeMatches.length, 3);
});

section('── EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section C) — HANDOVER target must hold inventory.handover.receive (source regression) ──');

// Complements the TRANSFER-side exclusion above: assertCustodianInSite's
// `requireHandoverReceiverRole` option is the write-path enforcement mirror
// of GET /users/handover-targets' own filter (routes/users.ts) — a
// hand-crafted POST /inventory/custody/handover naming an ineligible
// recipient (e.g. FRONT_DESK, or a second WAREHOUSE_STAFF) is refused
// regardless of what the frontend picker offered.

test('both applyTransition and applyMovementOrSplit pass requireHandoverReceiverRole ONLY for eventType HANDOVER', () => {
  const serviceSrc = src('../services/inventory/custodyService.ts');
  const matches = [...serviceSrc.matchAll(/requireHandoverReceiverRole:\s*eventType === 'HANDOVER',/g)];
  assert.equal(matches.length, 2, 'expected exactly two call sites (full-move applyTransition + split-path applyMovementOrSplit) to pass this option');
});

test('assertCustodianInSite throws INVENTORY_HANDOVER_TARGET_NOT_ELIGIBLE when requireHandoverReceiverRole is set and the target lacks inventory.handover.receive', () => {
  const serviceSrc = src('../services/inventory/custodyService.ts');
  const fnStart = serviceSrc.indexOf('async function assertCustodianInSite');
  const fnEnd = serviceSrc.indexOf('\ntype ApplyTransitionOpts', fnStart);
  const body = serviceSrc.slice(fnStart, fnEnd);
  assert.match(body, /opts\.requireHandoverReceiverRole && !isHandoverEligible/);
  assert.match(body, /'INVENTORY_HANDOVER_TARGET_NOT_ELIGIBLE'/);
});

test('the TRANSFER-reject and HANDOVER-require role checks share one effectiveRole/isHandoverEligible computation (not two independent, possibly-diverging lookups)', () => {
  const serviceSrc = src('../services/inventory/custodyService.ts');
  const fnStart = serviceSrc.indexOf('async function assertCustodianInSite');
  const fnEnd = serviceSrc.indexOf('\ntype ApplyTransitionOpts', fnStart);
  const body = serviceSrc.slice(fnStart, fnEnd);
  assert.match(body, /if \(opts\.rejectHandoverReceiverRole \|\| opts\.requireHandoverReceiverRole\)/);
  assert.equal([...body.matchAll(/hasInventoryPermission\(effectiveRole, 'inventory\.handover\.receive'\)/g)].length, 1, 'exactly one role resolution shared by both checks');
});

section('── HANDOVER_REQUIRES_CUSTODIED_SOURCE (Section C state-machine guard) is wired, not merely declared ──');

test('CustodyTransitionErrorCode / evaluateTransition source actually rejects a WAREHOUSE-origin HANDOVER (covered end-to-end by inventoryCustodyStateMachine.test.ts; this only pins the source shape)', () => {
  const stateMachineSrc = src('../services/inventory/custodyStateMachine.ts');
  assert.match(stateMachineSrc, /'HANDOVER_REQUIRES_CUSTODIED_SOURCE'/);
  assert.match(stateMachineSrc, /eventType === 'HANDOVER' && !isCustodied\(from\.location\)/);
});

section('── EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 3) — no live write path can land a non-eligible holder at PRACTITIONER ──');

/**
 * Production report: Custody Board's "Hekimde" (PRACTITIONER) filter
 * returned a WAREHOUSE_MANAGER and excluded a real dentist. "Hekimde" is a
 * location filter (CustodyLocation.PRACTITIONER), not a role re-derivation —
 * so the durable fix is proving no CURRENT write path can ever set
 * location='PRACTITIONER' for a holder who lacks inventory.handover.receive,
 * regardless of whether the specific production record was created before
 * this guard existed (stale data) or some other historical cause. This
 * section enumerates EVERY site in custodyService.ts that writes
 * `location: 'PRACTITIONER'` and pins that each one is independently
 * role-gated, so a future refactor that quietly drops either gate fails a
 * test here rather than silently reopening this exact bug.
 */
test('custodyService.ts writes location: \'PRACTITIONER\' in exactly ONE place: acceptHandover — no other function may materialize this location', () => {
  const serviceSrc = src('../services/inventory/custodyService.ts');
  const occurrences = [...serviceSrc.matchAll(/location:\s*'PRACTITIONER'/g)];
  assert.equal(occurrences.length, 1, 'exactly one write site — if this grows, every new one must be added to this test and independently role-gated');
  const idx = occurrences[0].index!;
  const fnStart = serviceSrc.lastIndexOf('export async function acceptHandover(', idx);
  assert.ok(fnStart >= 0 && fnStart < idx, 'the single PRACTITIONER write must be inside acceptHandover');
});

test('acceptHandover sets the ACCEPTING ACTOR as custodian (self-accept) — the recipient never accepts on someone else\'s behalf', () => {
  const serviceSrc = src('../services/inventory/custodyService.ts');
  const fnStart = serviceSrc.indexOf('export async function acceptHandover(');
  const fnEnd = serviceSrc.indexOf('\n// ── RETURN', fnStart);
  const body = serviceSrc.slice(fnStart, fnEnd);
  assert.match(body, /applyTransition\(tx, args, id, 'HANDOVER', \{ location: 'PRACTITIONER', custodianUserId: args\.actorUserId \}[,)]/);
  assert.match(body, /pendingAcceptanceForUserId !== args\.actorUserId/, 'only the intended recipient of an IN_TRANSIT parcel may accept');
});

test('Layer 1 (initiate): handoverToPractitioner/applyMovementOrSplit require the TARGET to hold inventory.handover.receive BEFORE the parcel ever reaches IN_TRANSIT (pendingAcceptanceForUserId), which is acceptHandover\'s only precondition', () => {
  const serviceSrc = src('../services/inventory/custodyService.ts');
  const fnStart = serviceSrc.indexOf('async function applyMovementOrSplit(');
  const fnEnd = serviceSrc.indexOf('\n// ── RECEIVE', fnStart);
  const body = serviceSrc.slice(fnStart, fnEnd);
  assert.match(body, /requireHandoverReceiverRole:\s*eventType === 'HANDOVER'/, 'the full-move path (delegated to applyTransition via opts) and the split path must both require the eligibility check for HANDOVER');
});

test('Layer 2 (accept): POST /inventory/custody/accept is gated by requireInventoryProPermission(\'inventory.handover.receive\') on the ACCEPTING request\'s own, freshly-resolved role — a second, independent re-check at the moment PRACTITIONER is actually written, not just at initiation', () => {
  const routeSrc = src('../routes/inventoryCustody.ts');
  const idx = routeSrc.indexOf("router.post('/inventory/custody/accept'");
  assert.ok(idx >= 0, 'the accept route must exist');
  const line = routeSrc.slice(idx, routeSrc.indexOf('\n', idx));
  assert.match(line, /requireInventoryProPermission\('inventory\.handover\.receive'\)/);
});

test('PRACTITIONER and ASSISTANT are the only roles holding inventory.handover.receive today — WAREHOUSE_MANAGER/WAREHOUSE_STAFF (the production report\'s misclassified holder) do not, so neither layer above can ever admit them', () => {
  const permsSrc = src('../utils/inventoryPermissions.ts');
  const permissionBlock = (constName: string) => {
    const start = permsSrc.indexOf(`const ${constName} = set(`);
    assert.ok(start >= 0, `${constName} must be declared`);
    const end = permsSrc.indexOf(');', start);
    return permsSrc.slice(start, end);
  };
  assert.ok(permissionBlock('PRACTITIONER_PERMISSIONS').includes("'inventory.handover.receive'"), 'PRACTITIONER must hold inventory.handover.receive');
  assert.ok(permissionBlock('ASSISTANT_PERMISSIONS').includes("'inventory.handover.receive'"), 'ASSISTANT must hold inventory.handover.receive');
  assert.ok(!permissionBlock('WAREHOUSE_STAFF_PERMISSIONS').includes("'inventory.handover.receive'"), 'WAREHOUSE_STAFF must NOT hold inventory.handover.receive');
  // WAREHOUSE_MANAGER_PERMISSIONS spreads ...WAREHOUSE_STAFF_PERMISSIONS and adds management-only
  // verbs — checking its own declared block (not the spread) proves it adds no handover.receive itself.
  assert.ok(!permissionBlock('WAREHOUSE_MANAGER_PERMISSIONS').includes("'inventory.handover.receive'"), 'WAREHOUSE_MANAGER must NOT itself add inventory.handover.receive');
});

