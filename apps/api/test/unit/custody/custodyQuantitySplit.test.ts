/**
 * inventoryCustodyQuantitySplit.test.ts — EPIC-05-UX-CONV-001 (custody-chain
 * operational-flow correction), Part A: partial-quantity custody transfer.
 * Extended for the production follow-up's GAP 1 (partial-quantity HANDOVER —
 * same split mechanics, `eventType: 'HANDOVER'` instead of `'TRANSFER'`).
 *
 * Run with: cd server && npx tsx src/tests/inventoryCustodyQuantitySplit.test.ts
 *
 * Same technique as inventoryCustodyFlow.test.ts (custodyService.ts imports a
 * live PrismaClient at module scope, so it cannot be imported directly here):
 *   1. Re-implements applyMovementOrSplit()'s persistence-layer logic against
 *      a plain in-memory fixture, calling the REAL, pure evaluateTransition()
 *      for every legality decision.
 *   2. Reads the real custodyService.ts / inventoryCustody.ts source via
 *      readFileSync for source-regression assertions that the SIMULATED
 *      behavior actually matches what is implemented (stock invariants, QR
 *      generation, event-reason correlation convention, route body parsing).
 */
// Ported from NoraMedi server/src/tests/inventoryCustodyQuantitySplit.test.ts @35fe2b53 — tsx/node:assert script → vitest (every assertion kept; clinic/role names mapped).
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
} from '../../../src/services/inventory/custodyStateMachine.js';
import type { InventoryPermission } from '../../../src/permissions/inventoryPermissions.js';






function src(relPath: string) {
  return readFileSync(fileURLToPath(new URL(mapSrc(relPath), import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
}

// ─── In-memory fixture mirroring custodyService.ts#applyMovementOrSplit ────

type TrackingType = 'QUANTITY' | 'LOT' | 'SERIALIZED';
type FakeItem = { id: string; siteId: string; trackingType: TrackingType; currentStock: number };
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
};
type FakeEvent = {
  id: string;
  custodyRecordId: string;
  type: string;
  fromLocation: string;
  toLocation: string;
  fromCustodianUserId: string | null;
  toCustodianUserId: string | null;
  quantity: number;
  reason: string | null;
  patientId?: string | null;
};
type FakeUser = { id: string; siteId: string; organizationId: string; isActive: boolean; canAccessAllClinics: boolean };
type FakeUserClinic = { userId: string; siteId: string; isActive: boolean };
type FakeAuditLog = { entityId: string; action: string; description: string | null; metadata: Record<string, unknown> };

let items: FakeItem[] = [];
let records: FakeRecord[] = [];
let events: FakeEvent[] = [];
let users: FakeUser[] = [];
let userClinics: FakeUserClinic[] = [];
let auditLogs: FakeAuditLog[] = [];
let qrCounter = 0;
/** Set by a test to make the Nth writeAuditLogInTx call across the whole
 * fixture (1-indexed) throw, mirroring writeAuditLogInTx's own
 * non-swallowing contract (the real function does not catch — a failed
 * insert propagates to the surrounding prisma.$transaction and rolls
 * everything back with it). 0 means "never fail". */
let failAuditWriteAtCall = 0;
let auditWriteCallCount = 0;

function resetFixtures() {
  items = [];
  records = [];
  events = [];
  users = [];
  userClinics = [];
  auditLogs = [];
  qrCounter = 0;
  failAuditWriteAtCall = 0;
  auditWriteCallCount = 0;
}

function simWriteAuditLogInTx(entry: FakeAuditLog): void {
  auditWriteCallCount += 1;
  if (failAuditWriteAtCall > 0 && auditWriteCallCount === failAuditWriteAtCall) {
    throw new Error('simulated AuditLog write failure');
  }
  auditLogs.push(entry);
}

function generateParcelQrCode(): string {
  qrCounter += 1;
  return `NM-split-${qrCounter}`;
}

type ActorCtx = { siteId: string; organizationId: string; actorUserId: string; actorPermissions: ReadonlySet<InventoryPermission> };

class FakeServiceError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function simAssertCustodianInClinic(targetUserId: string, siteId: string, organizationId: string): void {
  const denied = () => new FakeServiceError('INVENTORY_CUSTODIAN_NOT_IN_CLINIC', 'Target user is not an active member of this site');
  const user = users.find((u) => u.id === targetUserId);
  if (!user || !user.isActive || user.organizationId !== organizationId) throw denied();
  if (user.canAccessAllClinics) return;
  if (user.siteId === siteId) return;
  const link = userClinics.find((uc) => uc.userId === targetUserId && uc.siteId === siteId);
  if (!link || !link.isActive) throw denied();
}

/** Mirrors custodyService.ts#applyMovementOrSplit exactly, for every
 * `eventType` it now supports ('TRANSFER', 'HANDOVER', or 'CONSUME' —
 * EPIC-05-PROD-REMEDIATION-BATCH-001, Finding 2). `reason`/`patientId` mirror
 * the real function's opts: on a full move they land on the single event
 * (exactly like applyTransition already does); on a split they land ONLY on
 * the destination event — the source event is bookkeeping for custody that
 * is still held and was never consumed, and must never carry clinical
 * linkage. */
function simMovementOrSplit(
  ctx: ActorCtx,
  custodyRecordId: string,
  to: { location: CustodyLocation; custodianUserId: string | null },
  requestedQuantity: number | undefined,
  opts: {
    isOverride?: boolean;
    overrideReason?: string | null;
    eventType?: 'TRANSFER' | 'HANDOVER' | 'CONSUME';
    reason?: string | null;
    patientId?: string | null;
  } = {},
): { record: FakeRecord; event: FakeEvent; sourceRecord?: FakeRecord } {
  const eventType = opts.eventType ?? 'TRANSFER';
  const row = records.find((r) => r.id === custodyRecordId && r.siteId === ctx.siteId);
  if (!row) throw new FakeServiceError('CUSTODY_RECORD_NOT_FOUND', 'Custody record not found in this site');

  const qty = requestedQuantity ?? row.quantity;
  if (!(typeof qty === 'number' && Number.isFinite(qty)) || qty <= 0) {
    throw new FakeServiceError('INVALID_TRANSFER_QUANTITY', 'Transfer quantity must be a number greater than zero');
  }
  if (qty > row.quantity) {
    throw new FakeServiceError('INVALID_TRANSFER_QUANTITY', 'Transfer quantity exceeds the available custody quantity');
  }

  if (to.custodianUserId && to.custodianUserId !== ctx.actorUserId) {
    simAssertCustodianInClinic(to.custodianUserId, ctx.siteId, ctx.organizationId);
  }

  if (qty === row.quantity) {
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
    const fromLocation = row.location;
    const fromCustodianUserId = row.custodianUserId;
    row.location = to.location;
    row.custodianUserId = to.custodianUserId;
    row.isActive = !isTerminalLocation(to.location);
    const event: FakeEvent = {
      id: `evt-${events.length + 1}`,
      custodyRecordId: row.id,
      type: eventType,
      fromLocation,
      toLocation: to.location,
      fromCustodianUserId,
      toCustodianUserId: to.custodianUserId,
      quantity: qty,
      reason: opts.reason ?? null,
      patientId: opts.patientId ?? null,
    };
    events.push(event);
    return { record: row, event };
  }

  const item = items.find((i) => i.id === row.itemId);
  if (!item) throw new FakeServiceError('ITEM_NOT_FOUND', 'Inventory item not found');
  if (item.trackingType === 'SERIALIZED') {
    throw new FakeServiceError('SERIALIZED_CUSTODY_NOT_SPLITTABLE', 'A serialized unit cannot be partially transferred');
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

  const prevQuantity = row.quantity;
  row.quantity -= qty;

  const destination: FakeRecord = {
    id: `rec-${records.length + 1}`,
    siteId: ctx.siteId,
    itemId: row.itemId,
    batchId: row.batchId,
    qrCode: generateParcelQrCode(),
    location: to.location,
    custodianUserId: to.custodianUserId,
    quantity: qty,
    isActive: true,
  };
  records.push(destination);

  const sourceEvent: FakeEvent = {
    id: `evt-${events.length + 1}`,
    custodyRecordId: row.id,
    type: eventType,
    fromLocation: row.location,
    toLocation: row.location,
    fromCustodianUserId: row.custodianUserId,
    toCustodianUserId: row.custodianUserId,
    quantity: qty,
    reason: `SPLIT_SOURCE:${destination.id}`,
  };
  events.push(sourceEvent);
  const destEvent: FakeEvent = {
    id: `evt-${events.length + 1}`,
    custodyRecordId: destination.id,
    type: eventType,
    fromLocation: row.location,
    toLocation: to.location,
    fromCustodianUserId: row.custodianUserId,
    toCustodianUserId: to.custodianUserId,
    quantity: qty,
    reason: opts.reason ?? `SPLIT_DEST:${row.id}`,
    patientId: opts.patientId ?? null,
  };
  events.push(destEvent);

  // Mirrors custodyService.ts's applyMovementOrSplit: BOTH override events
  // above get their OWN AuditLog row, keyed to their own custody record —
  // never just the destination's (PR #561 controller-review fix). Both
  // writes go through simWriteAuditLogInTx, which mirrors the real
  // writeAuditLogInTx's non-swallowing contract: if either throws, this
  // whole call rolls back every mutation it made, including any partial
  // audit row already written for this call.
  if (opts.isOverride === true) {
    const auditLogsLengthBefore = auditLogs.length;
    try {
      simWriteAuditLogInTx({
        entityId: row.id,
        action: 'inventory_custody_override',
        description: opts.overrideReason ?? null,
        metadata: {
          role: 'source',
          custodyEventId: sourceEvent.id,
          counterpartCustodyRecordId: destination.id,
          counterpartCustodyEventId: destEvent.id,
        },
      });
      simWriteAuditLogInTx({
        entityId: destination.id,
        action: 'inventory_custody_override',
        description: opts.overrideReason ?? null,
        metadata: {
          role: 'destination',
          custodyEventId: destEvent.id,
          sourceCustodyRecordId: row.id,
          counterpartCustodyRecordId: row.id,
          counterpartCustodyEventId: sourceEvent.id,
        },
      });
    } catch (err) {
      row.quantity = prevQuantity;
      records.splice(records.indexOf(destination), 1);
      events.splice(events.indexOf(sourceEvent), 1);
      events.splice(events.indexOf(destEvent), 1);
      auditLogs.length = auditLogsLengthBefore;
      throw err;
    }
  }

  return { record: destination, event: destEvent, sourceRecord: row };
}

/** Back-compat alias — every pre-existing TRANSFER-only test call below reads
 * unchanged. */
function simTransferOrSplit(
  ctx: ActorCtx,
  custodyRecordId: string,
  to: { location: CustodyLocation; custodianUserId: string | null },
  requestedQuantity: number | undefined,
  opts: { isOverride?: boolean; overrideReason?: string | null } = {},
) {
  return simMovementOrSplit(ctx, custodyRecordId, to, requestedQuantity, { ...opts, eventType: 'TRANSFER' });
}

/** Consume-specific alias (EPIC-05-PROD-REMEDIATION-BATCH-001, Finding 2) —
 * always targets CONSUMED/null, and forwards reason/patientId. */
function simConsumeOrSplit(
  ctx: ActorCtx,
  custodyRecordId: string,
  requestedQuantity: number | undefined,
  opts: { reason?: string | null; patientId?: string | null } = {},
) {
  return simMovementOrSplit(ctx, custodyRecordId, { location: 'CONSUMED', custodianUserId: null }, requestedQuantity, { ...opts, eventType: 'CONSUME' });
}

const custodySrc = src('../services/inventory/custodyService.ts');
const routeSrc = src('../routes/inventoryCustody.ts');

// ═══════════════════════════════════════════════════════════════════════

section('── Full quantity == source quantity: normal full transfer, no remainder record ──');

test('requesting the exact full quantity moves the whole record and creates no remainder', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 400 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'WAREHOUSE', custodianUserId: null, quantity: 400, isActive: true });
  users.push({ id: 'staff-A', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });

  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };
  const result = simTransferOrSplit(ctx, 'rec-src', { location: 'STAFF', custodianUserId: 'staff-A' }, 400);

  assert.equal(records.length, 1, 'no new record was created for a full-quantity request');
  assert.equal(result.record.id, 'rec-src');
  assert.equal(result.record.location, 'STAFF');
  assert.equal(result.record.quantity, 400);
  assert.equal(result.sourceRecord, undefined, 'a full transfer carries no sourceRecord — nothing was split');
});

test('omitting the quantity entirely defaults to the full row quantity (backward compatible with the pre-split contract)', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 10 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'WAREHOUSE', custodianUserId: null, quantity: 10, isActive: true });
  users.push({ id: 'staff-A', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });

  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };
  const result = simTransferOrSplit(ctx, 'rec-src', { location: 'STAFF', custodianUserId: 'staff-A' }, undefined);
  assert.equal(records.length, 1);
  assert.equal(result.record.quantity, 10);
});

section('── Partial quantity split (QUANTITY tracking) ──────────────────────────');

test('QUANTITY source 400, transfer 100: source becomes 300, destination is 100 at the target, total preserved', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 400 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'WAREHOUSE', custodianUserId: null, quantity: 400, isActive: true });
  users.push({ id: 'staff-A', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });

  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };
  const result = simTransferOrSplit(ctx, 'rec-src', { location: 'STAFF', custodianUserId: 'staff-A' }, 100);

  const source = records.find((r) => r.id === 'rec-src')!;
  assert.equal(source.quantity, 300, 'source remains at 300');
  assert.equal(source.location, 'WAREHOUSE', 'source never moved');
  assert.equal(result.record.quantity, 100, 'destination carries the moved 100');
  assert.equal(result.record.location, 'STAFF');
  assert.equal(result.record.custodianUserId, 'staff-A');
  assert.notEqual(result.record.id, 'rec-src', 'destination is a NEW record, not the source');
  assert.equal(result.record.qrCode !== source.qrCode, true, 'destination has its own, distinct QR');

  const total = records.filter((r) => r.itemId === 'item-1').reduce((sum, r) => sum + r.quantity, 0);
  assert.equal(total, 400, 'total active custody quantity across both records is preserved');
});

test('quantity <= 0 is rejected (both 0 and negative)', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 10 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'WAREHOUSE', custodianUserId: null, quantity: 10, isActive: true });
  users.push({ id: 'staff-A', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };

  for (const bad of [0, -1, -100]) {
    assert.throws(
      () => simTransferOrSplit(ctx, 'rec-src', { location: 'STAFF', custodianUserId: 'staff-A' }, bad),
      (err: any) => err.code === 'INVALID_TRANSFER_QUANTITY',
    );
  }
  assert.equal(records[0].quantity, 10, 'a rejected request never mutates the source');
});

test('quantity greater than the source quantity is rejected', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 10 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'WAREHOUSE', custodianUserId: null, quantity: 10, isActive: true });
  users.push({ id: 'staff-A', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };

  assert.throws(
    () => simTransferOrSplit(ctx, 'rec-src', { location: 'STAFF', custodianUserId: 'staff-A' }, 11),
    (err: any) => err.code === 'INVALID_TRANSFER_QUANTITY',
  );
  assert.equal(records.length, 1, 'no destination record was created');
  assert.equal(records[0].quantity, 10, 'source is untouched');
});

section('── Tracking-type rules ──────────────────────────────────────────────────');

test('SERIALIZED partial transfer is rejected — a physical unit cannot be split', () => {
  resetFixtures();
  items.push({ id: 'item-serial', siteId: 'site-A', trackingType: 'SERIALIZED', currentStock: 1 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-serial', batchId: 'batch-1', qrCode: 'NM-src', location: 'WAREHOUSE', custodianUserId: null, quantity: 1, isActive: true });
  users.push({ id: 'staff-A', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };

  // A SERIALIZED record's quantity is always 1, so the only way to even reach
  // the split branch (requested < available) is a malformed sub-1 request —
  // still must be refused as unsplittable, not treated as a partial.
  assert.throws(
    () => simTransferOrSplit(ctx, 'rec-src', { location: 'STAFF', custodianUserId: 'staff-A' }, 0.5),
    (err: any) => err.code === 'SERIALIZED_CUSTODY_NOT_SPLITTABLE',
  );
  assert.equal(records.length, 1, 'no destination record was created for a serialized item');
});

test('SERIALIZED full-quantity (1 of 1) transfer still succeeds — only partial is forbidden', () => {
  resetFixtures();
  items.push({ id: 'item-serial', siteId: 'site-A', trackingType: 'SERIALIZED', currentStock: 1 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-serial', batchId: 'batch-1', qrCode: 'NM-src', location: 'WAREHOUSE', custodianUserId: null, quantity: 1, isActive: true });
  users.push({ id: 'staff-A', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };

  const result = simTransferOrSplit(ctx, 'rec-src', { location: 'STAFF', custodianUserId: 'staff-A' }, 1);
  assert.equal(result.record.id, 'rec-src');
  assert.equal(result.record.location, 'STAFF');
});

test('LOT-tracked partial transfer is allowed — a batch-linked custody record can represent part of one lot', () => {
  resetFixtures();
  items.push({ id: 'item-lot', siteId: 'site-A', trackingType: 'LOT', currentStock: 50 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-lot', batchId: 'batch-lot-1', qrCode: 'NM-src', location: 'WAREHOUSE', custodianUserId: null, quantity: 50, isActive: true });
  users.push({ id: 'staff-A', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };

  const result = simTransferOrSplit(ctx, 'rec-src', { location: 'STAFF', custodianUserId: 'staff-A' }, 20);
  assert.equal(records.find((r) => r.id === 'rec-src')!.quantity, 30);
  assert.equal(result.record.quantity, 20);
  assert.equal(result.record.batchId, 'batch-lot-1', 'the destination keeps the SAME lot batchId as the source');
});

section('── Holder authorization still applies to the FULL row, quantity-independent ──');

test('a non-holder cannot partially transfer a STAFF-held record they do not hold (NOT_HOLDER, quantity-independent)', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 100 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'STAFF', custodianUserId: 'staff-holder', quantity: 100, isActive: true });
  users.push({ id: 'staff-target', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const impostorCtx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'staff-impostor', actorPermissions: new Set() };

  assert.throws(
    () => simTransferOrSplit(impostorCtx, 'rec-src', { location: 'STAFF', custodianUserId: 'staff-target' }, 10),
    (err: any) => err.code === 'NOT_HOLDER',
  );
  assert.equal(records[0].quantity, 100, 'a rejected split never mutates the source quantity');
});

test('the current STAFF holder CAN partially transfer their own held record to another eligible staff member', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 100 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'STAFF', custodianUserId: 'staff-holder', quantity: 100, isActive: true });
  users.push({ id: 'staff-target', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const holderCtx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'staff-holder', actorPermissions: new Set() };

  const result = simTransferOrSplit(holderCtx, 'rec-src', { location: 'STAFF', custodianUserId: 'staff-target' }, 40);
  assert.equal(records.find((r) => r.id === 'rec-src')!.quantity, 60);
  assert.equal(records.find((r) => r.id === 'rec-src')!.custodianUserId, 'staff-holder', 'the holder keeps custody of the remainder');
  assert.equal(result.record.custodianUserId, 'staff-target');
  assert.equal(result.record.quantity, 40);
});

section('── Cross-tenant target guard still applies to a split destination ──────');

test('a split transfer to a cross-site user is rejected, and the source quantity is left unchanged', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 100 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'WAREHOUSE', custodianUserId: null, quantity: 100, isActive: true });
  users.push({ id: 'user-site-B', siteId: 'site-B', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };

  assert.throws(
    () => simTransferOrSplit(ctx, 'rec-src', { location: 'STAFF', custodianUserId: 'user-site-B' }, 25),
    (err: any) => err.code === 'INVENTORY_CUSTODIAN_NOT_IN_CLINIC',
  );
  assert.equal(records.length, 1, 'no destination record was created for a rejected target');
  assert.equal(records[0].quantity, 100, 'source quantity is unchanged on failure');
});

section('── History / traceability ───────────────────────────────────────────────');

test('a split writes two correlated events — one on each record — with the moved quantity, never silently', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 100 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'WAREHOUSE', custodianUserId: null, quantity: 100, isActive: true });
  users.push({ id: 'staff-A', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };

  const result = simTransferOrSplit(ctx, 'rec-src', { location: 'STAFF', custodianUserId: 'staff-A' }, 30);

  const sourceEvents = events.filter((e) => e.custodyRecordId === 'rec-src');
  const destEvents = events.filter((e) => e.custodyRecordId === result.record.id);
  assert.equal(sourceEvents.length, 1);
  assert.equal(destEvents.length, 1);
  assert.equal(sourceEvents[0].quantity, 30, 'the source event records only the quantity that LEFT it, not the remainder');
  assert.equal(sourceEvents[0].fromLocation, sourceEvents[0].toLocation, 'the source itself never moved location');
  assert.equal(destEvents[0].quantity, 30);
  assert.equal(destEvents[0].toLocation, 'STAFF');
  assert.ok(sourceEvents[0].reason?.includes(result.record.id), 'the source event correlates to the destination record id');
  assert.ok(destEvents[0].reason?.includes('rec-src'), 'the destination event correlates back to the source record id');
});

section('── PR #561 controller-review fix: an override split writes AuditLog coverage for BOTH events ──');

test('a non-override split writes zero AuditLog rows (unchanged behavior)', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 100 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'WAREHOUSE', custodianUserId: null, quantity: 100, isActive: true });
  users.push({ id: 'staff-A', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };

  simTransferOrSplit(ctx, 'rec-src', { location: 'STAFF', custodianUserId: 'staff-A' }, 30);
  assert.equal(auditLogs.length, 0);
});

test('an override TRANSFER split writes TWO AuditLog rows — one for the source record, one for the destination — never just one', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 100 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'STAFF', custodianUserId: 'staff-holder', quantity: 100, isActive: true });
  users.push({ id: 'staff-target', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  // A manager overriding a holder they are NOT — the actual bypass this
  // isOverride path exists for (NOT_HOLDER, bypassed via inventory.adjust).
  const managerCtx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set(['inventory.adjust'] as InventoryPermission[]) };

  const result = simTransferOrSplit(managerCtx, 'rec-src', { location: 'STAFF', custodianUserId: 'staff-target' }, 30, {
    isOverride: true,
    overrideReason: 'Holder unreachable, manager reassigning under audit',
  });

  assert.equal(auditLogs.length, 2, 'exactly one AuditLog row per override event — never a single row for the pair');
  const sourceAudit = auditLogs.find((a) => a.entityId === 'rec-src');
  const destAudit = auditLogs.find((a) => a.entityId === result.record.id);
  assert.ok(sourceAudit, 'the SOURCE custody record must have its own AuditLog row');
  assert.ok(destAudit, 'the DESTINATION custody record must have its own AuditLog row');
  assert.equal(sourceAudit!.metadata.role, 'source');
  assert.equal(destAudit!.metadata.role, 'destination');
  assert.equal(sourceAudit!.metadata.counterpartCustodyRecordId, result.record.id, 'the source audit identifies the destination record');
  assert.equal(destAudit!.metadata.counterpartCustodyRecordId, 'rec-src', 'the destination audit identifies the source record');
  const sourceEventForAudit = events.find((e) => e.custodyRecordId === 'rec-src');
  const destEventForAudit = events.find((e) => e.custodyRecordId === result.record.id);
  assert.equal(sourceAudit!.metadata.custodyEventId, sourceEventForAudit!.id, 'the source audit identifies the SOURCE custody event');
  assert.equal(destAudit!.metadata.custodyEventId, destEventForAudit!.id, 'the destination audit identifies the DESTINATION custody event');
});

test('a simulated failure on the SECOND override audit write rolls back the entire split: source quantity, destination record, both events, and the first (already-written) audit row', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 100 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'STAFF', custodianUserId: 'staff-holder', quantity: 100, isActive: true });
  users.push({ id: 'staff-target', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const managerCtx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set(['inventory.adjust'] as InventoryPermission[]) };

  // Let the FIRST audit write (source) succeed, then fail on the SECOND
  // (destination) — the harder case, since it proves an already-"written"
  // audit row is undone too, not just the mutations that preceded it.
  failAuditWriteAtCall = 2;

  assert.throws(
    () => simTransferOrSplit(managerCtx, 'rec-src', { location: 'STAFF', custodianUserId: 'staff-target' }, 30, {
      isOverride: true,
      overrideReason: 'Holder unreachable, manager reassigning under audit',
    }),
    /simulated AuditLog write failure/,
  );

  assert.equal(records.length, 1, 'no destination record may survive a rolled-back split');
  assert.equal(records[0].quantity, 100, 'source quantity reduction must be rolled back');
  assert.equal(events.length, 0, 'neither SPLIT_SOURCE nor SPLIT_DEST event may survive a rolled-back split');
  assert.equal(auditLogs.length, 0, 'the first (already-written) audit row must be rolled back along with everything else');
});

section('── GAP 1 (production follow-up): partial-quantity HANDOVER — same split mechanics, eventType HANDOVER ──');

test('QUANTITY source 100 held by STAFF, handover 20 to a practitioner: source stays at STAFF with 80, destination is 20 at IN_TRANSIT for the practitioner', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 100 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'STAFF', custodianUserId: 'staff-holder', quantity: 100, isActive: true });
  users.push({ id: 'dentist-A', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'staff-holder', actorPermissions: new Set() };

  const result = simMovementOrSplit(ctx, 'rec-src', { location: 'IN_TRANSIT', custodianUserId: 'dentist-A' }, 20, { eventType: 'HANDOVER' });

  const source = records.find((r) => r.id === 'rec-src')!;
  assert.equal(source.quantity, 80, 'source (still held by the staff member) is reduced to 80');
  assert.equal(source.location, 'STAFF', 'source never moved — it was never fully handed over');
  assert.equal(source.custodianUserId, 'staff-holder');
  assert.equal(result.record.quantity, 20, 'destination carries the moved 20');
  assert.equal(result.record.location, 'IN_TRANSIT');
  assert.equal(result.record.custodianUserId, 'dentist-A');
  assert.notEqual(result.record.id, 'rec-src', 'destination is a NEW record, not the source');
  assert.equal(result.event.type, 'HANDOVER', 'the destination event is a HANDOVER, not a TRANSFER');

  const total = records.filter((r) => r.itemId === 'item-1').reduce((sum, r) => sum + r.quantity, 0);
  assert.equal(total, 100, 'total active custody quantity across both records is preserved (canonical stock is untouched by either)');
});

test('LOT-tracked partial handover is allowed, keeps the same batchId on the destination', () => {
  resetFixtures();
  items.push({ id: 'item-lot', siteId: 'site-A', trackingType: 'LOT', currentStock: 50 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-lot', batchId: 'batch-lot-1', qrCode: 'NM-src', location: 'STAFF', custodianUserId: 'staff-holder', quantity: 50, isActive: true });
  users.push({ id: 'dentist-A', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'staff-holder', actorPermissions: new Set() };

  const result = simMovementOrSplit(ctx, 'rec-src', { location: 'IN_TRANSIT', custodianUserId: 'dentist-A' }, 15, { eventType: 'HANDOVER' });
  assert.equal(records.find((r) => r.id === 'rec-src')!.quantity, 35);
  assert.equal(result.record.quantity, 15);
  assert.equal(result.record.batchId, 'batch-lot-1');
});

test('SERIALIZED partial handover is rejected — a physical unit cannot be split, even for a handover', () => {
  resetFixtures();
  items.push({ id: 'item-serial', siteId: 'site-A', trackingType: 'SERIALIZED', currentStock: 1 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-serial', batchId: 'batch-1', qrCode: 'NM-src', location: 'STAFF', custodianUserId: 'staff-holder', quantity: 1, isActive: true });
  users.push({ id: 'dentist-A', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'staff-holder', actorPermissions: new Set() };

  assert.throws(
    () => simMovementOrSplit(ctx, 'rec-src', { location: 'IN_TRANSIT', custodianUserId: 'dentist-A' }, 0.5, { eventType: 'HANDOVER' }),
    (err: any) => err.code === 'SERIALIZED_CUSTODY_NOT_SPLITTABLE',
  );
  assert.equal(records.length, 1, 'no destination record was created for a serialized item');
});

test('SERIALIZED full-quantity (1 of 1) handover still succeeds — only partial is forbidden', () => {
  resetFixtures();
  items.push({ id: 'item-serial', siteId: 'site-A', trackingType: 'SERIALIZED', currentStock: 1 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-serial', batchId: 'batch-1', qrCode: 'NM-src', location: 'STAFF', custodianUserId: 'staff-holder', quantity: 1, isActive: true });
  users.push({ id: 'dentist-A', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'staff-holder', actorPermissions: new Set() };

  const result = simMovementOrSplit(ctx, 'rec-src', { location: 'IN_TRANSIT', custodianUserId: 'dentist-A' }, 1, { eventType: 'HANDOVER' });
  assert.equal(result.record.id, 'rec-src');
  assert.equal(result.record.location, 'IN_TRANSIT');
});

for (const [label, badValue] of [
  ['zero', 0],
  ['negative', -1],
  ['non-numeric', 'not-a-number'],
  ['Infinity', Infinity],
] as const) {
  test(`HANDOVER: an explicit "${label}" quantity is REJECTED, never silently treated as a full handover`, () => {
    resetFixtures();
    items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 10 });
    records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'STAFF', custodianUserId: 'staff-holder', quantity: 10, isActive: true });
    users.push({ id: 'dentist-A', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
    const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'staff-holder', actorPermissions: new Set() };

    const quantities = simParseQuantities({ 'rec-src': badValue as any });
    assert.throws(
      () => simMovementOrSplit(ctx, 'rec-src', { location: 'IN_TRANSIT', custodianUserId: 'dentist-A' }, quantities?.['rec-src'], { eventType: 'HANDOVER' }),
      (err: any) => err.code === 'INVALID_TRANSFER_QUANTITY',
      `an explicit "${label}" quantity must be rejected, not silently treated as full-handover`,
    );
    assert.equal(records.length, 1, 'no destination record was created for a rejected request');
    assert.equal(records[0].quantity, 10, 'source is untouched');
    assert.equal(events.length, 0, 'no event was written for a rejected request');
  });
}

test('HANDOVER: quantity greater than the source quantity is rejected', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 10 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'STAFF', custodianUserId: 'staff-holder', quantity: 10, isActive: true });
  users.push({ id: 'dentist-A', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'staff-holder', actorPermissions: new Set() };

  assert.throws(
    () => simMovementOrSplit(ctx, 'rec-src', { location: 'IN_TRANSIT', custodianUserId: 'dentist-A' }, 11, { eventType: 'HANDOVER' }),
    (err: any) => err.code === 'INVALID_TRANSFER_QUANTITY',
  );
  assert.equal(records.length, 1);
  assert.equal(records[0].quantity, 10);
});

test('HANDOVER: a non-holder cannot partially hand over a STAFF-held record they do not hold (NOT_HOLDER, quantity-independent)', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 100 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'STAFF', custodianUserId: 'staff-holder', quantity: 100, isActive: true });
  users.push({ id: 'dentist-A', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const impostorCtx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'staff-impostor', actorPermissions: new Set() };

  assert.throws(
    () => simMovementOrSplit(impostorCtx, 'rec-src', { location: 'IN_TRANSIT', custodianUserId: 'dentist-A' }, 10, { eventType: 'HANDOVER' }),
    (err: any) => err.code === 'NOT_HOLDER',
  );
  assert.equal(records[0].quantity, 100, 'a rejected split never mutates the source quantity');
});

test('HANDOVER: a split writes two correlated HANDOVER events — one on each record', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 100 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'STAFF', custodianUserId: 'staff-holder', quantity: 100, isActive: true });
  users.push({ id: 'dentist-A', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'staff-holder', actorPermissions: new Set() };

  const result = simMovementOrSplit(ctx, 'rec-src', { location: 'IN_TRANSIT', custodianUserId: 'dentist-A' }, 30, { eventType: 'HANDOVER' });

  const sourceEvents = events.filter((e) => e.custodyRecordId === 'rec-src');
  const destEvents = events.filter((e) => e.custodyRecordId === result.record.id);
  assert.equal(sourceEvents.length, 1);
  assert.equal(destEvents.length, 1);
  assert.equal(sourceEvents[0].type, 'HANDOVER');
  assert.equal(destEvents[0].type, 'HANDOVER');
  assert.equal(sourceEvents[0].fromLocation, sourceEvents[0].toLocation, 'the source itself never moved location');
  assert.ok(sourceEvents[0].reason?.includes(result.record.id));
  assert.ok(destEvents[0].reason?.includes('rec-src'));
});

section('── CONSUME with optional partial quantity (EPIC-05-PROD-REMEDIATION-BATCH-001, Finding 2) ──');

test('CONSUME full quantity (no quantities entry) moves the whole record to CONSUMED, byte-identical to the pre-Finding-2 behavior', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 10 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'STAFF', custodianUserId: 'dentist-A', quantity: 10, isActive: true });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'dentist-A', actorPermissions: new Set(['inventory.consume'] as InventoryPermission[]) };

  const result = simConsumeOrSplit(ctx, 'rec-src', undefined, { patientId: 'patient-1', reason: 'used on patient' });

  assert.equal(records.length, 1, 'no destination record for a full consume');
  assert.equal(result.record.id, 'rec-src');
  assert.equal(result.record.location, 'CONSUMED');
  assert.equal(result.record.quantity, 10, 'the row\'s own quantity field is untouched by a full move');
  assert.equal(result.event.patientId, 'patient-1');
  assert.equal(result.event.reason, 'used on patient');
});

test('CONSUME partial quantity: held 10, consume 4 — remainder (6) stays STAFF-held, only the consumed 4 becomes a new CONSUMED record', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 10 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'STAFF', custodianUserId: 'dentist-A', quantity: 10, isActive: true });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'dentist-A', actorPermissions: new Set(['inventory.consume'] as InventoryPermission[]) };

  const result = simConsumeOrSplit(ctx, 'rec-src', 4, { patientId: 'patient-1' });

  const remainder = records.find((r) => r.id === 'rec-src')!;
  assert.equal(remainder.quantity, 6, 'remainder stays at 6');
  assert.equal(remainder.location, 'STAFF', 'the remainder is still held — it was never consumed');
  assert.equal(remainder.custodianUserId, 'dentist-A');
  assert.notEqual(result.record.id, 'rec-src', 'the consumed portion is a NEW record');
  assert.equal(result.record.quantity, 4, 'the consumed record carries exactly the requested quantity — THIS is what stock must decrement by, never the original held quantity');
  assert.equal(result.record.location, 'CONSUMED');
  assert.equal(result.record.custodianUserId, null, 'a CONSUMED record has no custodian');
});

test('CONSUME split: patientId/reason land ONLY on the destination (consumed) event, never on the source (still-held) event', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 10 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'STAFF', custodianUserId: 'dentist-A', quantity: 10, isActive: true });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'dentist-A', actorPermissions: new Set(['inventory.consume'] as InventoryPermission[]) };

  const result = simConsumeOrSplit(ctx, 'rec-src', 4, { patientId: 'patient-1', reason: 'cleaning kit' });

  const sourceEvents = events.filter((e) => e.custodyRecordId === 'rec-src');
  const destEvents = events.filter((e) => e.custodyRecordId === result.record.id);
  assert.equal(sourceEvents.length, 1);
  assert.equal(destEvents.length, 1);
  assert.equal(sourceEvents[0].patientId ?? null, null, 'the still-held remainder was never consumed — it must carry no patient linkage');
  assert.equal(destEvents[0].patientId, 'patient-1', 'the consumed portion carries the clinical linkage');
  assert.equal(destEvents[0].reason, 'cleaning kit', 'an explicit caller reason must survive a split, not be silently replaced by the SPLIT_DEST bookkeeping marker');
});

test('CONSUME over-consume (requested > held) is rejected, same INVALID_TRANSFER_QUANTITY as transfer/handover', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 10 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'STAFF', custodianUserId: 'dentist-A', quantity: 10, isActive: true });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'dentist-A', actorPermissions: new Set(['inventory.consume'] as InventoryPermission[]) };

  assert.throws(
    () => simConsumeOrSplit(ctx, 'rec-src', 11),
    (err: any) => err.code === 'INVALID_TRANSFER_QUANTITY',
  );
  assert.equal(records[0].quantity, 10, 'a rejected over-consume never mutates the held record');
});

test('CONSUME cannot partially consume a SERIALIZED unit — quantity is always exactly 1', () => {
  resetFixtures();
  items.push({ id: 'item-serial', siteId: 'site-A', trackingType: 'SERIALIZED', currentStock: 1 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-serial', batchId: 'batch-1', qrCode: 'NM-src', location: 'PRACTITIONER', custodianUserId: 'dentist-A', quantity: 1, isActive: true });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'dentist-A', actorPermissions: new Set(['inventory.consume'] as InventoryPermission[]) };

  assert.throws(
    () => simConsumeOrSplit(ctx, 'rec-src', 0.5),
    (err: any) => err.code === 'SERIALIZED_CUSTODY_NOT_SPLITTABLE',
  );
});

section('── Source regression: the real implementation matches this simulation ──');

test('applyMovementOrSplit exists and is used by transferCustody instead of the plain applyTransition call', () => {
  assert.ok(custodySrc.includes('async function applyMovementOrSplit('), 'applyMovementOrSplit is missing');
  assert.match(
    custodySrc,
    /applyMovementOrSplit\(tx, args, id, 'TRANSFER', \{ location: 'STAFF', custodianUserId: args\.toCustodianUserId \}, args\.quantities\?\.\[id\]/,
    'transferCustody must call applyMovementOrSplit with \'TRANSFER\' and the per-id requested quantity',
  );
});

test('handoverToPractitioner uses the same applyMovementOrSplit with eventType HANDOVER and its own per-id requested quantity', () => {
  assert.match(
    custodySrc,
    /applyMovementOrSplit\(\s*tx,\s*args,\s*id,\s*'HANDOVER',\s*\{ location: 'IN_TRANSIT', custodianUserId: args\.toPractitionerUserId \},\s*args\.quantities\?\.\[id\]/,
    'handoverToPractitioner must call applyMovementOrSplit with \'HANDOVER\' and the per-id requested quantity',
  );
});

test('a full-quantity request (qty === row.quantity) delegates to the pre-existing applyTransition with the caller\'s own eventType — no behavior fork for the common case', () => {
  const idx = custodySrc.indexOf('async function applyMovementOrSplit(');
  const body = custodySrc.slice(idx, custodySrc.indexOf('\n// ── RECEIVE', idx));
  assert.match(body, /if \(qty === row\.quantity\) \{[\s\S]{0,200}?applyTransition\(tx, ctx, custodyRecordId, eventType, to, opts\)/);
});

test('the split branch never touches InventoryItem.currentStock, InventoryBatch.quantity, or writes an InventoryTransaction', () => {
  const idx = custodySrc.indexOf('async function applyMovementOrSplit(');
  const body = custodySrc.slice(idx, custodySrc.indexOf('\n// ── RECEIVE', idx));
  for (const forbidden of ['inventoryItem.update', 'inventoryBatch.update', 'inventoryTransaction.create']) {
    assert.ok(!body.includes(forbidden), `applyMovementOrSplit must not call ${forbidden}`);
  }
});

test('a split destination gets a NEW QR via the canonical generateParcelQrCode() helper — never the source QR duplicated', () => {
  const idx = custodySrc.indexOf('async function applyMovementOrSplit(');
  const body = custodySrc.slice(idx, custodySrc.indexOf('\n// ── RECEIVE', idx));
  assert.match(body, /qrCode:\s*generateParcelQrCode\(\)/);
  assert.ok(!body.includes('qrCode: row.qrCode'), 'must not copy the source record\'s own QR onto the destination');
});

test('SERIALIZED items are checked against the item\'s trackingType before any split write occurs', () => {
  const idx = custodySrc.indexOf('async function applyMovementOrSplit(');
  const body = custodySrc.slice(idx, custodySrc.indexOf('\n// ── RECEIVE', idx));
  const trackingCheckIdx = body.indexOf("trackingType === 'SERIALIZED'");
  const createIdx = body.indexOf('inventoryCustodyRecord.create');
  assert.ok(trackingCheckIdx >= 0 && createIdx >= 0 && trackingCheckIdx < createIdx, 'the SERIALIZED guard must run before the destination record is created');
});

test('PR #561 controller-review fix: applyMovementOrSplit writes AuditLog coverage for BOTH override events, not just the destination', () => {
  const idx = custodySrc.indexOf('async function applyMovementOrSplit(');
  const body = custodySrc.slice(idx, custodySrc.indexOf('\n// ── RECEIVE', idx));

  const writeCalls = body.match(/writeAuditLogInTx\(tx,/g) ?? [];
  assert.equal(writeCalls.length, 2, 'applyMovementOrSplit must call writeAuditLogInTx exactly twice — once per override event');

  assert.match(body, /entityId:\s*row\.id,/, 'one AuditLog row must be keyed to the SOURCE custody record (row.id)');
  assert.match(body, /entityId:\s*destination\.id,/, 'one AuditLog row must be keyed to the DESTINATION custody record');

  // Both writes must sit inside the SAME `if (opts.isOverride === true) { ... }`
  // block — not two separate, independently-gated conditionals — so a
  // failure on either one rolls back the exact same transaction.
  const overrideBlockIdx = body.indexOf('if (opts.isOverride === true) {');
  assert.ok(overrideBlockIdx >= 0, 'must be gated on opts.isOverride === true');
  const secondIfIdx = body.indexOf('if (opts.isOverride === true) {', overrideBlockIdx + 1);
  assert.equal(secondIfIdx, -1, 'both AuditLog writes must live inside a SINGLE isOverride guard, not two separate ones');
});

test('notifyAssignedCustodian is notified with the DESTINATION record id for a split, via record.id not custodyRecordId', () => {
  assert.match(custodySrc, /\.map\(\(r\) => r\.record\.id\)/, 'the succeeded-id list must be derived from each result\'s own record.id');
});

test('handoverToPractitioner sets pendingAcceptanceForUserId on result.record.id — the destination split record on a partial handover, the transitioned row itself on a full one', () => {
  const idx = custodySrc.indexOf('export async function handoverToPractitioner(');
  const body = custodySrc.slice(idx, custodySrc.indexOf('\nexport async function acceptHandover(', idx));
  assert.match(
    body,
    /tx\.inventoryCustodyRecord\.update\(\{\s*where:\s*\{\s*id:\s*result\.record\.id\s*\},\s*data:\s*\{\s*pendingAcceptanceForUserId:\s*args\.toPractitionerUserId\s*\}/,
    'the pendingAcceptanceForUserId follow-up must target result.record.id, not the original custodyRecordId',
  );
});

section('── Route body parsing ───────────────────────────────────────────────────');

test('POST /inventory/custody/transfer parses an optional quantities map and passes it through to transferCustody', () => {
  assert.ok(routeSrc.includes('function parseQuantities('), 'parseQuantities helper is missing');
  assert.match(routeSrc, /quantities:\s*parseQuantities\(req\.body\)/);
});

test('POST /inventory/custody/handover ALSO parses the optional quantities map and passes it through to handoverToPractitioner (GAP 1)', () => {
  const idx = routeSrc.indexOf("router.post('/inventory/custody/handover'");
  const body = routeSrc.slice(idx, routeSrc.indexOf("router.post('/inventory/custody/accept'", idx));
  assert.match(body, /quantities:\s*parseQuantities\(req\.body\)/, 'the handover route must forward an optional quantities map, same as the transfer route');
});

section('── Controller-review fix: an explicit invalid quantity must never silently degrade into a full transfer ──');

/**
 * Mirrors the REAL parseQuantities() in routes/inventoryCustody.ts. It must
 * preserve every EXPLICITLY PRESENT key verbatim (coerced to Number, which
 * yields NaN for garbage) — the bug this fixes was the route dropping an
 * invalid key, which made an explicit invalid request indistinguishable from
 * "no quantity supplied" and silently fell back to a FULL transfer.
 */
function simParseQuantities(raw: Record<string, unknown> | undefined): Record<string, number> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = {};
  for (const [id, value] of Object.entries(raw)) {
    out[id] = typeof value === 'number' ? value : Number(value);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

test('parseQuantities no longer drops non-finite/non-positive entries — the pre-fix filter is gone', () => {
  const idx = routeSrc.indexOf('function parseQuantities(');
  const body = routeSrc.slice(idx, routeSrc.indexOf('\n\n', idx));
  assert.ok(
    !/Number\.isFinite\(num\)\s*&&\s*num\s*>\s*0/.test(body),
    'the old filter that dropped invalid entries (silently degrading them into a full transfer) must be gone',
  );
});

test('simParseQuantities (mirroring the real one) preserves an explicit 0/negative/non-numeric/Infinity key rather than omitting it', () => {
  for (const bad of [0, -1, 'not-a-number', Infinity, -Infinity, NaN]) {
    const parsed = simParseQuantities({ 'rec-src': bad as any });
    assert.ok(parsed && 'rec-src' in parsed, `an explicit key with value ${String(bad)} must survive parsing, not be dropped`);
  }
});

test('an absent key is still the only thing that means "no quantity supplied" (undefined for that id)', () => {
  const parsed = simParseQuantities({ 'some-other-id': 5 });
  assert.equal(parsed!['rec-src'], undefined);
});

for (const [label, badValue] of [
  ['zero', 0],
  ['negative', -1],
  ['non-numeric', 'not-a-number'],
  ['Infinity', Infinity],
] as const) {
  test(`round trip: an explicit "${label}" quantity is REJECTED by the service, never silently treated as a full transfer`, () => {
    resetFixtures();
    items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 10 });
    records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'WAREHOUSE', custodianUserId: null, quantity: 10, isActive: true });
    users.push({ id: 'staff-A', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
    const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };

    const quantities = simParseQuantities({ 'rec-src': badValue as any });
    assert.throws(
      () => simTransferOrSplit(ctx, 'rec-src', { location: 'STAFF', custodianUserId: 'staff-A' }, quantities?.['rec-src']),
      (err: any) => err.code === 'INVALID_TRANSFER_QUANTITY',
      `an explicit "${label}" quantity must be rejected, not silently treated as full-transfer`,
    );
    assert.equal(records.length, 1, 'no destination record was created for a rejected request');
    assert.equal(records[0].quantity, 10, 'source is untouched');
    assert.equal(events.length, 0, 'no event was written for a rejected request');
  });
}

test('an absent quantities entry for the transferred id still defaults to the full row quantity (unchanged intentional behavior)', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 10 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'WAREHOUSE', custodianUserId: null, quantity: 10, isActive: true });
  users.push({ id: 'staff-A', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };

  const quantities = simParseQuantities({ 'some-other-id': 5 });
  const result = simTransferOrSplit(ctx, 'rec-src', { location: 'STAFF', custodianUserId: 'staff-A' }, quantities?.['rec-src']);
  assert.equal(result.record.id, 'rec-src');
  assert.equal(result.record.quantity, 10);
});

test('an explicit quantity exactly equal to the source quantity is still a valid full transfer', () => {
  resetFixtures();
  items.push({ id: 'item-1', siteId: 'site-A', trackingType: 'QUANTITY', currentStock: 10 });
  records.push({ id: 'rec-src', siteId: 'site-A', itemId: 'item-1', batchId: null, qrCode: 'NM-src', location: 'WAREHOUSE', custodianUserId: null, quantity: 10, isActive: true });
  users.push({ id: 'staff-A', siteId: 'site-A', organizationId: 'org-1', isActive: true, canAccessAllClinics: false });
  const ctx: ActorCtx = { siteId: 'site-A', organizationId: 'org-1', actorUserId: 'wh-mgr', actorPermissions: new Set() };

  const quantities = simParseQuantities({ 'rec-src': 10 });
  const result = simTransferOrSplit(ctx, 'rec-src', { location: 'STAFF', custodianUserId: 'staff-A' }, quantities?.['rec-src']);
  assert.equal(result.record.id, 'rec-src');
  assert.equal(result.record.quantity, 10);
});

section('── Source regression: consumeCustody partial quantity (Finding 2) ──────────');

test('consumeCustody calls applyMovementOrSplit (not the plain applyTransition) with CONSUME and its own per-id requested quantity', () => {
  assert.match(
    custodySrc,
    /applyMovementOrSplit\(tx, args, id, 'CONSUME', \{ location: 'CONSUMED', custodianUserId: null \}, args\.quantities\?\.\[id\]/,
    'consumeCustody must call applyMovementOrSplit with \'CONSUME\' and the per-id requested quantity',
  );
});

test('consumeCustody derives the decremented quantity from result.record.quantity, never result.before.quantity', () => {
  const idx = custodySrc.indexOf('export async function consumeCustody(');
  const body = custodySrc.slice(idx, custodySrc.indexOf('\n// ── LOSS', idx));
  assert.match(body, /const qty = result\.record\.quantity;/, 'a partial consume must decrement stock by the SPLIT-OFF quantity, not the original held quantity');
  assert.ok(!body.includes('const qty = result.before.quantity;'), 'the pre-Finding-2 full-quantity-only computation must not remain');
});

test('applyMovementOrSplit\'s opts type accepts reason + the opaque LinkageField columns (subjectRef/external*), not just isOverride/overrideReason', () => {
  assert.match(
    custodySrc,
    /opts: Pick<\s*ApplyTransitionOpts,\s*'isOverride' \| 'overrideReason' \| 'reason' \| LinkageField\s*>,/,
  );
});

test('the split destination event propagates the opaque linkage (subjectRef/external*) — the source (still-held) event never does', () => {
  const idx = custodySrc.indexOf('async function applyMovementOrSplit(');
  const body = custodySrc.slice(idx, custodySrc.indexOf('\n// ── RECEIVE', idx));
  const sourceEventIdx = body.indexOf('reason: `SPLIT_SOURCE:');
  const destEventIdx = body.indexOf('reason: opts.reason ?? `SPLIT_DEST:');
  assert.ok(sourceEventIdx >= 0, 'source event reason marker must still exist');
  assert.ok(destEventIdx >= 0, 'destination event must allow an explicit reason to override the SPLIT_DEST marker');
  assert.ok(destEventIdx > sourceEventIdx, 'destination event must be the create call AFTER the source event');
  const sourceEventBlock = body.slice(sourceEventIdx, destEventIdx);
  for (const field of ['subjectRef:', 'externalSource:', 'externalRefType:', 'externalRefId:', 'externalGroupRef:', 'externalVisitRef:', '...linkageData(']) {
    assert.ok(!sourceEventBlock.includes(field), `the SOURCE event create call must not set ${field} — it documents custody that was never consumed`);
  }
  const destEventBlock = body.slice(destEventIdx, destEventIdx + 500);
  for (const field of ['...linkageData(opts)']) {
    assert.ok(destEventBlock.includes(field), `the DESTINATION event create call must set ${field}`);
  }
});

test('the consume route (/inventory/custody/consume) parses an optional quantities map with the same parseQuantities() helper as /transfer and /handover', () => {
  const idx = routeSrc.indexOf("router.post('/inventory/custody/consume'");
  const body = routeSrc.slice(idx, routeSrc.indexOf("\n});", idx));
  assert.match(body, /quantities:\s*parseQuantities\(req\.body\)/);
});

