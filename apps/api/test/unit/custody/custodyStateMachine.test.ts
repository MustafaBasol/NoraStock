/**
 * inventoryCustodyStateMachine.test.ts — US-05.5 pure custody state-machine
 * tests.
 *
 * Run with: cd server && npx tsx src/tests/inventoryCustodyStateMachine.test.ts
 *
 * custodyStateMachine.ts imports nothing at runtime (only `import type`, which
 * TypeScript erases entirely) so — unlike almost every other service in this
 * codebase — it is safe to import directly here with zero DB/environment
 * setup. This file exercises evaluateTransition() and isTerminalLocation()
 * against every rule in EPIC05_IMPLEMENTATION_CONTRACT.md §2.3, plus full
 * end-to-end custody-chain sequences (both directions).
 *
 * KNOWN LIMITATION (documented per this workstream's own instructions): "the
 * same serialized parcel cannot be assigned to two users simultaneously" is
 * NOT something this pure module can prove by itself — see the "concurrent
 * assignment" section below, which demonstrates exactly why (two calls
 * against the same stale snapshot both return ok:true) and then verifies,
 * via source regression, that custodyService.ts closes that gap with a
 * FOR UPDATE lock taken before evaluateTransition() is ever called. That
 * lock's actual effect can only be proven against a live, concurrent
 * Postgres — not available in this task's environment (see
 * EPIC05_IMPLEMENTATION_CONTRACT.md §0) — so it is asserted here as a
 * documented gap, not claimed as verified.
 */
// Ported from NoraMedi server/src/tests/inventoryCustodyStateMachine.test.ts @35fe2b53 — tsx/node:assert script → vitest (every assertion kept; clinic/role names mapped).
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
  CUSTODY_LOCATIONS,
  CUSTODY_EVENT_TYPES,
  evaluateTransition,
  isTerminalLocation,
  type CustodyLocation,
  type TransitionRequest,
} from '../../../src/services/inventory/custodyStateMachine.js';
import type { InventoryPermission } from '../../../src/permissions/inventoryPermissions.js';






function src(relPath: string) {
  return readFileSync(fileURLToPath(new URL(mapSrc(relPath), import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
}

function perms(...list: InventoryPermission[]): ReadonlySet<InventoryPermission> {
  return new Set(list);
}

const NO_PERMS = perms();
const CONSUME_ONLY = perms('inventory.consume');
const ADJUST_ONLY = perms('inventory.adjust');
const ADJUST_AND_CONSUME = perms('inventory.adjust', 'inventory.consume');

function req(overrides: Partial<TransitionRequest> & Pick<TransitionRequest, 'eventType' | 'from' | 'to' | 'actorUserId'>): TransitionRequest {
  return { actorPermissions: NO_PERMS, ...overrides };
}

// ─── Enum sanity ─────────────────────────────────────────────────────────

section('── CUSTODY_LOCATIONS / CUSTODY_EVENT_TYPES sanity ─────────────────────');

test('CUSTODY_LOCATIONS contains exactly the 9 contract-specified locations', () => {
  assert.deepEqual(
    [...CUSTODY_LOCATIONS].sort(),
    ['CONSUMED', 'DAMAGED', 'EXPIRED', 'IN_TRANSIT', 'LOST', 'PRACTITIONER', 'RETURN_PENDING', 'STAFF', 'WAREHOUSE'].sort(),
  );
});

test('CUSTODY_EVENT_TYPES contains exactly the 11 contract-specified event types plus EPIC-05-INV-TRANSFER-001\'s LOCATION_TRANSFER', () => {
  assert.deepEqual(
    [...CUSTODY_EVENT_TYPES].sort(),
    ['ADJUSTMENT', 'COUNT', 'CONSUME', 'DAMAGED', 'EXPIRED', 'HANDOVER', 'LOCATION_TRANSFER', 'LOST', 'RECALL', 'RECEIVE', 'RETURN', 'TRANSFER'].sort(),
  );
});

test('isTerminalLocation is true for exactly CONSUMED/LOST/DAMAGED/EXPIRED', () => {
  const terminals = CUSTODY_LOCATIONS.filter(isTerminalLocation);
  assert.deepEqual([...terminals].sort(), ['CONSUMED', 'DAMAGED', 'EXPIRED', 'LOST'].sort());
});

// ─── Custodian shape rules ───────────────────────────────────────────────

section('── Custodian required / must-be-null by location ──────────────────────');

for (const location of ['STAFF', 'PRACTITIONER', 'IN_TRANSIT'] as CustodyLocation[]) {
  test(`${location} rejects a null custodianUserId (CUSTODIAN_REQUIRED)`, () => {
    const result = evaluateTransition(req({
      eventType: 'TRANSFER',
      from: { location: 'WAREHOUSE', custodianUserId: null },
      to: { location, custodianUserId: null },
      actorUserId: 'u1',
    }));
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 'CUSTODIAN_REQUIRED');
  });
}

for (const location of ['WAREHOUSE', 'RETURN_PENDING', 'CONSUMED', 'LOST', 'DAMAGED', 'EXPIRED'] as CustodyLocation[]) {
  test(`${location} rejects a non-null custodianUserId (CUSTODIAN_MUST_BE_NULL)`, () => {
    const result = evaluateTransition(req({
      eventType: location === 'CONSUMED' ? 'CONSUME' : 'TRANSFER',
      from: { location: 'STAFF', custodianUserId: 'u1' },
      to: { location, custodianUserId: 'u1' },
      actorUserId: 'u1',
      actorPermissions: CONSUME_ONLY,
    }));
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 'CUSTODIAN_MUST_BE_NULL');
  });
}

// ─── Holder check ────────────────────────────────────────────────────────

section('── A user cannot move a parcel they do not hold ───────────────────────');

test('TRANSFER out of STAFF by a non-holder is rejected (NOT_HOLDER)', () => {
  const result = evaluateTransition(req({
    eventType: 'TRANSFER',
    from: { location: 'STAFF', custodianUserId: 'holder' },
    to: { location: 'STAFF', custodianUserId: 'someone-else' },
    actorUserId: 'not-the-holder',
  }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'NOT_HOLDER');
});

test('TRANSFER out of WAREHOUSE (no individual custodian) is NOT holder-checked — any actor with the route permission may assign it', () => {
  const result = evaluateTransition(req({
    eventType: 'TRANSFER',
    from: { location: 'WAREHOUSE', custodianUserId: null },
    to: { location: 'STAFF', custodianUserId: 'staff-1' },
    actorUserId: 'warehouse-manager',
  }));
  assert.equal(result.ok, true);
});

test('HANDOVER out of PRACTITIONER by a non-holder is rejected (NOT_HOLDER)', () => {
  const result = evaluateTransition(req({
    eventType: 'HANDOVER',
    from: { location: 'PRACTITIONER', custodianUserId: 'dentist-1' },
    to: { location: 'IN_TRANSIT', custodianUserId: 'dentist-2' },
    actorUserId: 'someone-else',
  }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'NOT_HOLDER');
});

test('RETURN out of PRACTITIONER by a non-holder is rejected (NOT_HOLDER)', () => {
  const result = evaluateTransition(req({
    eventType: 'RETURN',
    from: { location: 'PRACTITIONER', custodianUserId: 'dentist-1' },
    to: { location: 'RETURN_PENDING', custodianUserId: null },
    actorUserId: 'someone-else',
  }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'NOT_HOLDER');
});

test('RETURN out of RETURN_PENDING (no individual custodian) is NOT holder-checked — the warehouse-receive leg', () => {
  const result = evaluateTransition(req({
    eventType: 'RETURN',
    from: { location: 'RETURN_PENDING', custodianUserId: null },
    to: { location: 'WAREHOUSE', custodianUserId: null },
    actorUserId: 'warehouse-staff-1',
  }));
  assert.equal(result.ok, true);
});

test('a user cannot consume a parcel held by someone else (NOT_HOLDER)', () => {
  const result = evaluateTransition(req({
    eventType: 'CONSUME',
    from: { location: 'PRACTITIONER', custodianUserId: 'dentist-1' },
    to: { location: 'CONSUMED', custodianUserId: null },
    actorUserId: 'dentist-2',
    actorPermissions: CONSUME_ONLY,
  }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'NOT_HOLDER');
});

test('a holder with inventory.adjust may bypass NOT_HOLDER only when isOverride:true carries a reason', () => {
  const result = evaluateTransition(req({
    eventType: 'TRANSFER',
    from: { location: 'STAFF', custodianUserId: 'holder' },
    to: { location: 'STAFF', custodianUserId: 'someone-else' },
    actorUserId: 'manager-1',
    actorPermissions: ADJUST_ONLY,
    isOverride: true,
    overrideReason: 'Holder unreachable, manager reassigning',
  }));
  assert.equal(result.ok, true);
});

test('isOverride:true WITHOUT inventory.adjust does not bypass NOT_HOLDER', () => {
  const result = evaluateTransition(req({
    eventType: 'TRANSFER',
    from: { location: 'STAFF', custodianUserId: 'holder' },
    to: { location: 'STAFF', custodianUserId: 'someone-else' },
    actorUserId: 'not-the-holder',
    isOverride: true,
    overrideReason: 'I want to anyway',
  }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'NOT_HOLDER');
});

// ─── CONSUME permission ──────────────────────────────────────────────────

section('── CONSUME requires inventory.consume; a warehouse role can never consume ──');

test('the holder consuming without inventory.consume is rejected (CONSUME_REQUIRES_PERMISSION)', () => {
  const result = evaluateTransition(req({
    eventType: 'CONSUME',
    from: { location: 'PRACTITIONER', custodianUserId: 'holder' },
    to: { location: 'CONSUMED', custodianUserId: null },
    actorUserId: 'holder',
    actorPermissions: NO_PERMS,
  }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'CONSUME_REQUIRES_PERMISSION');
});

test('a WAREHOUSE_STAFF-shaped permission set (no inventory.consume) attempting CONSUME is rejected', () => {
  const warehouseStaffPerms = perms(
    'inventory.read', 'inventory.scan', 'inventory.receive', 'inventory.transfer.create',
    'inventory.transfer.receive', 'inventory.return.receive', 'inventory.count',
    'inventory.location.read', 'inventory.expiry.read', 'inventory.movement.read', 'inventory.loss.write',
  );
  const result = evaluateTransition(req({
    eventType: 'CONSUME',
    from: { location: 'STAFF', custodianUserId: 'wh-staff-1' },
    to: { location: 'CONSUMED', custodianUserId: null },
    actorUserId: 'wh-staff-1',
    actorPermissions: warehouseStaffPerms,
  }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'CONSUME_REQUIRES_PERMISSION');
});

test('the holder consuming WITH inventory.consume succeeds', () => {
  const result = evaluateTransition(req({
    eventType: 'CONSUME',
    from: { location: 'PRACTITIONER', custodianUserId: 'holder' },
    to: { location: 'CONSUMED', custodianUserId: null },
    actorUserId: 'holder',
    actorPermissions: CONSUME_ONLY,
  }));
  assert.equal(result.ok, true);
});

// ─── Terminal-location lock ──────────────────────────────────────────────

section('── No transition out of a terminal location except a manager ADJUSTMENT override ──');

for (const terminal of ['LOST', 'DAMAGED', 'EXPIRED'] as CustodyLocation[]) {
  test(`a plain (non-override) transition out of ${terminal} is rejected (TERMINAL_LOCATION_LOCKED)`, () => {
    const result = evaluateTransition(req({
      eventType: 'ADJUSTMENT',
      from: { location: terminal, custodianUserId: null },
      to: { location: 'WAREHOUSE', custodianUserId: null },
      actorUserId: 'manager-1',
      actorPermissions: ADJUST_ONLY,
    }));
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 'TERMINAL_LOCATION_LOCKED');
  });

  test(`a manager ADJUSTMENT override with a reason and inventory.adjust CAN leave ${terminal}`, () => {
    const result = evaluateTransition(req({
      eventType: 'ADJUSTMENT',
      from: { location: terminal, custodianUserId: null },
      to: { location: 'WAREHOUSE', custodianUserId: null },
      actorUserId: 'manager-1',
      actorPermissions: ADJUST_ONLY,
      isOverride: true,
      overrideReason: 'Found item, correcting a mistaken loss report',
    }));
    assert.equal(result.ok, true);
  });

  test(`a non-ADJUSTMENT event type cannot leave ${terminal} even with isOverride:true (only ADJUSTMENT qualifies)`, () => {
    const result = evaluateTransition(req({
      eventType: 'TRANSFER',
      from: { location: terminal, custodianUserId: null },
      to: { location: 'STAFF', custodianUserId: 'u1' },
      actorUserId: 'manager-1',
      actorPermissions: ADJUST_ONLY,
      isOverride: true,
      overrideReason: 'reason given',
    }));
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 'TERMINAL_LOCATION_LOCKED');
  });

  test(`an ADJUSTMENT override out of ${terminal} without inventory.adjust is rejected`, () => {
    const result = evaluateTransition(req({
      eventType: 'ADJUSTMENT',
      from: { location: terminal, custodianUserId: null },
      to: { location: 'WAREHOUSE', custodianUserId: null },
      actorUserId: 'staff-1',
      actorPermissions: NO_PERMS,
      isOverride: true,
      overrideReason: 'reason given',
    }));
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 'OVERRIDE_REQUIRES_ADJUST_PERMISSION');
  });
}

test('a CONSUMED serialized unit can never return to WAREHOUSE, even via a manager ADJUSTMENT override', () => {
  const result = evaluateTransition(req({
    eventType: 'ADJUSTMENT',
    from: { location: 'CONSUMED', custodianUserId: null },
    to: { location: 'WAREHOUSE', custodianUserId: null },
    actorUserId: 'manager-1',
    actorPermissions: ADJUST_ONLY,
    isOverride: true,
    overrideReason: 'Trying to undo a consumption',
  }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'CONSUMED_CANNOT_RETURN_TO_WAREHOUSE');
});

test('CONSUMED CAN move to another terminal-ish adjustment target other than WAREHOUSE, via override (the hard block is WAREHOUSE-specific)', () => {
  // Documents the boundary precisely: the absolute rule is "never back into
  // circulating stock", not "CONSUMED is fully immutable". A correction that
  // does not re-enter WAREHOUSE (e.g. re-flagging as DAMAGED after the fact)
  // still goes through the ordinary manager-override path.
  const result = evaluateTransition(req({
    eventType: 'ADJUSTMENT',
    from: { location: 'CONSUMED', custodianUserId: null },
    to: { location: 'DAMAGED', custodianUserId: null },
    actorUserId: 'manager-1',
    actorPermissions: ADJUST_ONLY,
    isOverride: true,
    overrideReason: 'Reclassifying a consumption record',
  }));
  assert.equal(result.ok, true);
});

// ─── Override reason required ────────────────────────────────────────────

section('── An override without a reason is rejected ────────────────────────────');

test('isOverride:true with no overrideReason is rejected (OVERRIDE_REASON_REQUIRED)', () => {
  const result = evaluateTransition(req({
    eventType: 'TRANSFER',
    from: { location: 'STAFF', custodianUserId: 'holder' },
    to: { location: 'STAFF', custodianUserId: 'someone-else' },
    actorUserId: 'manager-1',
    actorPermissions: ADJUST_ONLY,
    isOverride: true,
  }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'OVERRIDE_REASON_REQUIRED');
});

test('isOverride:true with an empty/whitespace overrideReason is rejected', () => {
  const result = evaluateTransition(req({
    eventType: 'TRANSFER',
    from: { location: 'STAFF', custodianUserId: 'holder' },
    to: { location: 'STAFF', custodianUserId: 'someone-else' },
    actorUserId: 'manager-1',
    actorPermissions: ADJUST_ONLY,
    isOverride: true,
    overrideReason: '   ',
  }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'OVERRIDE_REASON_REQUIRED');
});

test('this check fires before every other rule, even for an otherwise-fully-valid transition', () => {
  const result = evaluateTransition(req({
    eventType: 'TRANSFER',
    from: { location: 'WAREHOUSE', custodianUserId: null },
    to: { location: 'STAFF', custodianUserId: 'staff-1' },
    actorUserId: 'warehouse-manager',
    isOverride: true,
    overrideReason: undefined,
  }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'OVERRIDE_REASON_REQUIRED');
});

// ─── Full happy-path sequences ───────────────────────────────────────────

section('── Full happy path: WAREHOUSE -> STAFF -> PRACTITIONER -> CONSUMED ────');

test('the complete forward custody chain is legal at every hop', () => {
  // 1. Warehouse assigns to staff (TRANSFER).
  const step1 = evaluateTransition(req({
    eventType: 'TRANSFER',
    from: { location: 'WAREHOUSE', custodianUserId: null },
    to: { location: 'STAFF', custodianUserId: 'staff-1' },
    actorUserId: 'warehouse-manager',
  }));
  assert.equal(step1.ok, true, 'warehouse -> staff transfer');

  // 2. Staff initiates a handover to the practitioner: IN_TRANSIT with the
  //    RECIPIENT already recorded as custodian (see custodyService.ts's
  //    handoverToPractitioner header for why).
  const step2 = evaluateTransition(req({
    eventType: 'HANDOVER',
    from: { location: 'STAFF', custodianUserId: 'staff-1' },
    to: { location: 'IN_TRANSIT', custodianUserId: 'dentist-1' },
    actorUserId: 'staff-1',
  }));
  assert.equal(step2.ok, true, 'staff -> in-transit handover');

  // 3. The practitioner accepts.
  const step3 = evaluateTransition(req({
    eventType: 'HANDOVER',
    from: { location: 'IN_TRANSIT', custodianUserId: 'dentist-1' },
    to: { location: 'PRACTITIONER', custodianUserId: 'dentist-1' },
    actorUserId: 'dentist-1',
  }));
  assert.equal(step3.ok, true, 'in-transit -> practitioner accept');

  // 4. The practitioner consumes it against a patient/procedure.
  const step4 = evaluateTransition(req({
    eventType: 'CONSUME',
    from: { location: 'PRACTITIONER', custodianUserId: 'dentist-1' },
    to: { location: 'CONSUMED', custodianUserId: null },
    actorUserId: 'dentist-1',
    actorPermissions: CONSUME_ONLY,
  }));
  assert.equal(step4.ok, true, 'practitioner -> consumed');
});

section('── EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section C) — HANDOVER must originate from a custodied location ──');

test('SEC (H3 follow-up): a HANDOVER out of RETURN_PENDING is rejected, also to oneself (the warehouse receipt leg cannot be skipped)', () => {
  for (const target of ['assistant-1', 'dentist-1']) {
    const result = evaluateTransition(req({
      eventType: 'HANDOVER',
      from: { location: 'RETURN_PENDING', custodianUserId: null },
      to: { location: 'IN_TRANSIT', custodianUserId: target },
      actorUserId: 'assistant-1',
    }));
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 'HANDOVER_REQUIRES_CUSTODIED_SOURCE');
  }
});

test('SEC (H3 follow-up): a RETURN of un-held WAREHOUSE stock is rejected; only an inventory.adjust override may do it', () => {
  const plain = evaluateTransition(req({
    eventType: 'RETURN',
    from: { location: 'WAREHOUSE', custodianUserId: null },
    to: { location: 'RETURN_PENDING', custodianUserId: null },
    actorUserId: 'dentist-1',
  }));
  assert.equal(plain.ok, false);
  if (!plain.ok) assert.equal(plain.code, 'RETURN_REQUIRES_HELD_SOURCE');
  const override = evaluateTransition(req({
    eventType: 'RETURN',
    from: { location: 'WAREHOUSE', custodianUserId: null },
    to: { location: 'RETURN_PENDING', custodianUserId: null },
    actorUserId: 'manager-1',
    actorPermissions: new Set(['inventory.adjust']),
    isOverride: true,
    overrideReason: 'physical return correction',
  }));
  assert.equal(override.ok, true);
  const held = evaluateTransition(req({
    eventType: 'RETURN',
    from: { location: 'PRACTITIONER', custodianUserId: 'dentist-1' },
    to: { location: 'RETURN_PENDING', custodianUserId: null },
    actorUserId: 'dentist-1',
  }));
  assert.equal(held.ok, true);
  const receipt = evaluateTransition(req({
    eventType: 'RETURN',
    from: { location: 'RETURN_PENDING', custodianUserId: null },
    to: { location: 'WAREHOUSE', custodianUserId: null },
    actorUserId: 'warehouse-1',
  }));
  assert.equal(receipt.ok, true);
});

test('a HANDOVER straight off WAREHOUSE is rejected (HANDOVER_REQUIRES_CUSTODIED_SOURCE) — moving stock out of the warehouse is TRANSFER\'s job', () => {
  const result = evaluateTransition(req({
    eventType: 'HANDOVER',
    from: { location: 'WAREHOUSE', custodianUserId: null },
    to: { location: 'IN_TRANSIT', custodianUserId: 'dentist-1' },
    actorUserId: 'assistant-1',
    // ASSISTANT holds inventory.handover.create — without this guard, the
    // NOT_HOLDER check is a no-op for a custodian-less WAREHOUSE row, so
    // nothing else in evaluateTransition would refuse this.
  }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'HANDOVER_REQUIRES_CUSTODIED_SOURCE');
});

for (const location of ['STAFF', 'PRACTITIONER', 'IN_TRANSIT'] as CustodyLocation[]) {
  test(`a HANDOVER from ${location} (a custodied location) is unaffected by the WAREHOUSE-origin guard`, () => {
    const result = evaluateTransition(req({
      eventType: 'HANDOVER',
      from: { location, custodianUserId: 'holder-1' },
      to: { location: 'IN_TRANSIT', custodianUserId: 'target-1' },
      actorUserId: 'holder-1',
    }));
    assert.notEqual((result as any).code, 'HANDOVER_REQUIRES_CUSTODIED_SOURCE');
  });
}

test('a TRANSFER straight off WAREHOUSE is UNAFFECTED by this guard (it is HANDOVER-specific, not location-specific)', () => {
  const result = evaluateTransition(req({
    eventType: 'TRANSFER',
    from: { location: 'WAREHOUSE', custodianUserId: null },
    to: { location: 'STAFF', custodianUserId: 'staff-1' },
    actorUserId: 'warehouse-manager',
  }));
  assert.equal(result.ok, true, 'TRANSFER is exactly how stock is meant to leave the warehouse');
});

section('── Warehouse issue is a custody transfer, never consumption ────────────');

test('the WAREHOUSE -> STAFF transfer event type is TRANSFER, not CONSUME, and needs no inventory.consume', () => {
  const result = evaluateTransition(req({
    eventType: 'TRANSFER',
    from: { location: 'WAREHOUSE', custodianUserId: null },
    to: { location: 'STAFF', custodianUserId: 'staff-1' },
    actorUserId: 'warehouse-staff-1',
    actorPermissions: NO_PERMS, // deliberately no inventory.consume — must not be required
  }));
  assert.equal(result.ok, true);
});

section('── Return variant: WAREHOUSE -> STAFF -> PRACTITIONER -> STAFF(-equivalent) -> WAREHOUSE ──');

test('the complete return chain is legal at every hop, and never touches CONSUMED', () => {
  const forward1 = evaluateTransition(req({
    eventType: 'TRANSFER',
    from: { location: 'WAREHOUSE', custodianUserId: null },
    to: { location: 'STAFF', custodianUserId: 'staff-1' },
    actorUserId: 'warehouse-manager',
  }));
  assert.equal(forward1.ok, true);

  const forward2 = evaluateTransition(req({
    eventType: 'HANDOVER',
    from: { location: 'STAFF', custodianUserId: 'staff-1' },
    to: { location: 'IN_TRANSIT', custodianUserId: 'dentist-1' },
    actorUserId: 'staff-1',
  }));
  assert.equal(forward2.ok, true);

  const forward3 = evaluateTransition(req({
    eventType: 'HANDOVER',
    from: { location: 'IN_TRANSIT', custodianUserId: 'dentist-1' },
    to: { location: 'PRACTITIONER', custodianUserId: 'dentist-1' },
    actorUserId: 'dentist-1',
  }));
  assert.equal(forward3.ok, true);

  // Practitioner did not use it — returns it. Per custodyStateMachine.ts's
  // header (decision 3), the "…-> STAFF -> WAREHOUSE" leg of the physical
  // narrative is represented by RETURN_PENDING, which — like WAREHOUSE — has
  // no individual custodian (it belongs to the org's return pipeline, not to
  // one named person) rather than a second STAFF-location hop.
  const back1 = evaluateTransition(req({
    eventType: 'RETURN',
    from: { location: 'PRACTITIONER', custodianUserId: 'dentist-1' },
    to: { location: 'RETURN_PENDING', custodianUserId: null },
    actorUserId: 'dentist-1',
  }));
  assert.equal(back1.ok, true, 'practitioner -> return_pending');

  const back2 = evaluateTransition(req({
    eventType: 'RETURN',
    from: { location: 'RETURN_PENDING', custodianUserId: null },
    to: { location: 'WAREHOUSE', custodianUserId: null },
    actorUserId: 'warehouse-staff-1',
  }));
  assert.equal(back2.ok, true, 'return_pending -> warehouse');
});

// ─── Sequential multi-parcel transitions ────────────────────────────────

section('── Sequential multi-parcel transfer (scan, scan, scan, then one action) ──');

test('evaluateTransition is independently correct across a batch of parcels in one logical request', () => {
  const parcels = ['parcel-1', 'parcel-2', 'parcel-3'];
  const outcomes = parcels.map((id) =>
    evaluateTransition(req({
      eventType: 'TRANSFER',
      from: { location: 'WAREHOUSE', custodianUserId: null },
      to: { location: 'STAFF', custodianUserId: 'staff-1' },
      actorUserId: 'warehouse-manager',
    })),
  );
  assert.ok(outcomes.every((o) => o.ok === true), 'every parcel in the batch transfers independently');
});

test('one already-claimed parcel in a batch does not block the others (mixed batch)', () => {
  const results = [
    evaluateTransition(req({
      eventType: 'TRANSFER',
      from: { location: 'WAREHOUSE', custodianUserId: null },
      to: { location: 'STAFF', custodianUserId: 'staff-1' },
      actorUserId: 'warehouse-manager',
    })),
    evaluateTransition(req({
      // this one is already held by someone else
      eventType: 'TRANSFER',
      from: { location: 'STAFF', custodianUserId: 'other-staff' },
      to: { location: 'STAFF', custodianUserId: 'staff-1' },
      actorUserId: 'warehouse-manager',
    })),
  ];
  assert.equal(results[0].ok, true);
  assert.equal(results[1].ok, false);
});

// ─── Concurrent-assignment limitation (documented, not provable here) ──────

section('── Same-parcel double-assignment: pure-module limitation, closed by the DB lock ──');

test('two calls evaluated against the SAME stale from-snapshot both return ok:true — this is exactly why the lock exists', () => {
  const staleSnapshot = { location: 'WAREHOUSE' as CustodyLocation, custodianUserId: null };
  const callA = evaluateTransition(req({
    eventType: 'TRANSFER',
    from: staleSnapshot,
    to: { location: 'STAFF', custodianUserId: 'staff-A' },
    actorUserId: 'warehouse-manager',
  }));
  const callB = evaluateTransition(req({
    eventType: 'TRANSFER',
    from: staleSnapshot,
    to: { location: 'STAFF', custodianUserId: 'staff-B' },
    actorUserId: 'warehouse-manager',
  }));
  assert.equal(callA.ok, true);
  assert.equal(callB.ok, true);
  // Both succeeding against the identical stale snapshot is the precise
  // failure mode a FOR UPDATE lock on InventoryCustodyRecord prevents: in
  // the real service, the second caller's transaction blocks until the
  // first commits, then re-reads the row (now location=STAFF,
  // custodianUserId=staff-A) and evaluateTransition() correctly rejects it.
  // Not provable without a live, concurrent Postgres — see this file's header.
});

test('custodyService.ts takes the FOR UPDATE lock on InventoryCustodyRecord before calling evaluateTransition (source regression)', () => {
  const serviceSrc = src('../services/inventory/custodyService.ts');
  const lockIdx = serviceSrc.indexOf('FOR UPDATE');
  const evalIdx = serviceSrc.indexOf('evaluateTransition(');
  assert.ok(lockIdx >= 0, 'expected a FOR UPDATE lock in custodyService.ts');
  assert.ok(evalIdx >= 0, 'expected an evaluateTransition( call in custodyService.ts');
  assert.ok(lockIdx < evalIdx, 'the FOR UPDATE lock must be taken before evaluateTransition is ever called');
  assert.match(
    serviceSrc,
    /Prisma\.sql`SELECT id FROM "InventoryCustodyRecord" WHERE id = \$\{id\} AND "siteId" = \$\{siteId\} FOR UPDATE`/,
  );
});

