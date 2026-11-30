// Ported from NoraMedi server/src/services/inventory/custodyStateMachine.ts @35fe2b53 — verbatim logic; role/permission import paths + isCustodiedLocation export.
/**
 * custodyStateMachine.ts — US-05.5 QR custody chain, pure decision logic.
 *
 * WAREHOUSE -> STAFF -> PRACTITIONER -> CONSUMED, or the return variant
 * … -> PRACTITIONER -> STAFF -> WAREHOUSE. Stock leaving the warehouse is a
 * CUSTODY TRANSFER, not consumption — only a CONSUME event may ever decrement
 * stock (custodyService.ts enforces that pairing).
 *
 * Pure — no Prisma import, no I/O — so every rule below is exhaustively
 * unit-testable without a database. custodyService.ts is the only caller
 * that may hold this decision against a real row, and it must do so only
 * after taking the row's FOR UPDATE lock (see that file's header): the
 * "same serialized parcel is never held by two people at once" guarantee is
 * NOT something this pure function can provide by itself — two concurrent
 * calls evaluating against the same stale snapshot would both see `ok: true`.
 * The lock is what serializes them onto one winner.
 *
 * ── Design decisions this file makes beyond the contract's literal text ──
 *
 * 1. Holder-check scope ("for HANDOVER, RETURN, CONSUME and TRANSFER out of
 *    a custodied location"). Read literally, "out of a custodied location"
 *    could apply to TRANSFER only, or to all four types. This file applies
 *    it uniformly to all four: the holder check fires only when `from` is
 *    itself an individually-held location (STAFF/PRACTITIONER/IN_TRANSIT).
 *    That is what makes `returnCustody()`'s second leg — a warehouse actor
 *    accepting a parcel out of RETURN_PENDING, which has no individual
 *    custodian — work as an ordinary, non-override operation, while still
 *    requiring RETURN's *first* leg (PRACTITIONER/STAFF -> RETURN_PENDING)
 *    to be initiated by the actual current holder. Symmetrically, a
 *    HANDOVER's accept leg (IN_TRANSIT -> PRACTITIONER) is modeled with
 *    IN_TRANSIT.custodianUserId already set to the *intended recipient*, so
 *    "the acceptor must be the IN_TRANSIT custodian" falls out of the same
 *    single rule rather than needing a special case.
 * 2. Terminal-location lock vs. the CONSUMED -> WAREHOUSE rule. The contract
 *    states both "no transition out of a terminal location except a manager
 *    ADJUSTMENT with an override reason" AND, separately, "a consumed
 *    serialized unit can never return to WAREHOUSE". This file treats the
 *    second as an absolute rule that even an ADJUSTMENT override cannot
 *    cross — a used medical consumable must never re-enter circulating
 *    stock, full stop. Every other terminal-location exit (LOST -> WAREHOUSE
 *    after a found item, a miscategorized DAMAGED, etc.) remains reachable
 *    through the manager-override path.
 * 3. Custodian-required locations are exactly STAFF/PRACTITIONER/IN_TRANSIT,
 *    per the contract's literal list. WAREHOUSE and the four terminal
 *    locations require a null custodian, also per the contract. RETURN_PENDING
 *    is not in either list; this file places it with WAREHOUSE — it
 *    represents "handed back into the org's return pipeline", not a specific
 *    person's custody, matching how returnCustody()'s warehouse-facing leg
 *    has no individual actor to hold it.
 */

import type { InventoryPermission } from '../../utils/inventoryPermissions.js';

export const CUSTODY_LOCATIONS = [
  'WAREHOUSE',
  'STAFF',
  'PRACTITIONER',
  'IN_TRANSIT',
  'CONSUMED',
  'RETURN_PENDING',
  'LOST',
  'DAMAGED',
  'EXPIRED',
] as const;
export type CustodyLocation = (typeof CUSTODY_LOCATIONS)[number];

export const CUSTODY_EVENT_TYPES = [
  'RECEIVE',
  'TRANSFER',
  'HANDOVER',
  'RETURN',
  'CONSUME',
  'ADJUSTMENT',
  'EXPIRED',
  'DAMAGED',
  'LOST',
  'RECALL',
  'COUNT',
  // EPIC-05-INV-TRANSFER-001 — a physical InventoryLocation -> InventoryLocation
  // move within WAREHOUSE custody. Distinct from `TRANSFER` (which always
  // moves stock OUT of the warehouse to a person) so the two concepts never
  // collide in history: a LOCATION_TRANSFER event's `fromLocation`/
  // `toLocation` are BOTH `WAREHOUSE` (the logical custody state never
  // changes), and it is the only event type that populates
  // `fromPhysicalLocationId`/`toPhysicalLocationId`.
  'LOCATION_TRANSFER',
] as const;
export type CustodyEventType = (typeof CUSTODY_EVENT_TYPES)[number];

export type TransitionRequest = {
  eventType: CustodyEventType;
  from: { location: CustodyLocation; custodianUserId: string | null };
  to: { location: CustodyLocation; custodianUserId: string | null };
  actorUserId: string;
  actorPermissions: ReadonlySet<InventoryPermission>;
  isOverride?: boolean;
  overrideReason?: string | null;
};

export type CustodyTransitionErrorCode =
  | 'OVERRIDE_REASON_REQUIRED'
  | 'OVERRIDE_REQUIRES_ADJUST_PERMISSION'
  | 'CUSTODIAN_REQUIRED'
  | 'CUSTODIAN_MUST_BE_NULL'
  | 'TERMINAL_LOCATION_LOCKED'
  | 'CONSUMED_CANNOT_RETURN_TO_WAREHOUSE'
  | 'NOT_HOLDER'
  | 'CONSUME_REQUIRES_PERMISSION'
  | 'HANDOVER_REQUIRES_CUSTODIED_SOURCE'
  | 'RETURN_REQUIRES_HELD_SOURCE';

export type TransitionResult =
  | { ok: true }
  | { ok: false; code: CustodyTransitionErrorCode; message: string };

const TERMINAL_LOCATIONS: ReadonlySet<CustodyLocation> = new Set([
  'CONSUMED',
  'LOST',
  'DAMAGED',
  'EXPIRED',
]);

export function isTerminalLocation(location: CustodyLocation): boolean {
  return TERMINAL_LOCATIONS.has(location);
}

/** Locations held by one specific person, per the contract's literal list. */
const CUSTODIED_LOCATIONS: ReadonlySet<CustodyLocation> = new Set([
  'STAFF',
  'PRACTITIONER',
  'IN_TRANSIT',
]);

function isCustodied(location: CustodyLocation): boolean {
  return CUSTODIED_LOCATIONS.has(location);
}

/** NoraStock addition: exported so consumeCustody can apply the "consume only from your own custody" rule. */
export function isCustodiedLocation(location: CustodyLocation): boolean {
  return isCustodied(location);
}

/** Event types for which "you must currently hold the parcel" applies. */
const HOLDER_CHECK_EVENT_TYPES: ReadonlySet<CustodyEventType> = new Set([
  'HANDOVER',
  'RETURN',
  'CONSUME',
  'TRANSFER',
]);

function fail(code: CustodyTransitionErrorCode, message: string): TransitionResult {
  return { ok: false, code, message };
}

export function evaluateTransition(req: TransitionRequest): TransitionResult {
  const { eventType, from, to, actorUserId, actorPermissions, isOverride, overrideReason } = req;

  // ── Override shape: isOverride:true always needs a non-empty reason,
  // independent of whether the transition would otherwise have required it.
  if (isOverride && (!overrideReason || overrideReason.trim().length === 0)) {
    return fail('OVERRIDE_REASON_REQUIRED', 'An override requires a non-empty overrideReason.');
  }

  // ── Custodian shape for the destination.
  if (isCustodied(to.location) && !to.custodianUserId) {
    return fail('CUSTODIAN_REQUIRED', `${to.location} requires a non-null custodianUserId.`);
  }
  if (!isCustodied(to.location) && to.custodianUserId != null) {
    return fail('CUSTODIAN_MUST_BE_NULL', `${to.location} must not carry a custodianUserId.`);
  }

  // ── Terminal-location lock.
  if (isTerminalLocation(from.location)) {
    // Absolute: even a manager override may never move a consumed
    // serialized unit back into circulating warehouse stock.
    if (from.location === 'CONSUMED' && to.location === 'WAREHOUSE') {
      return fail(
        'CONSUMED_CANNOT_RETURN_TO_WAREHOUSE',
        'A consumed serialized unit can never return to WAREHOUSE.',
      );
    }

    const isManagerAdjustmentOverride = eventType === 'ADJUSTMENT' && isOverride === true;
    if (!isManagerAdjustmentOverride) {
      return fail(
        'TERMINAL_LOCATION_LOCKED',
        `No transition out of ${from.location} is allowed except a manager ADJUSTMENT carrying an override reason.`,
      );
    }
    if (!actorPermissions.has('inventory.adjust')) {
      return fail(
        'OVERRIDE_REQUIRES_ADJUST_PERMISSION',
        'Only a holder of inventory.adjust may override a terminal-location transition.',
      );
    }
  }

  // ── Holder check: the actor must currently hold the parcel, unless they
  // hold inventory.adjust and have flagged this as an override.
  if (HOLDER_CHECK_EVENT_TYPES.has(eventType) && isCustodied(from.location)) {
    if (from.custodianUserId !== actorUserId) {
      const canOverride = isOverride === true && actorPermissions.has('inventory.adjust');
      if (!canOverride) {
        return fail('NOT_HOLDER', 'You do not hold this item.');
      }
    }
  }

  // ── EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section C) — HANDOVER always models
  // "I currently hold this, I am passing it to someone else": WAREHOUSE has
  // no individual custodian (isCustodied(WAREHOUSE) is false), so the holder
  // check above is a no-op for a WAREHOUSE-origin row and any actor who holds
  // `inventory.handover.create` (this includes ASSISTANT, the courier role)
  // could otherwise initiate a HANDOVER straight off warehouse stock they
  // never held. Moving stock OUT of WAREHOUSE is TRANSFER's job (see
  // inventoryPermissions.ts's WAREHOUSE_STAFF doc-comment: the documented
  // chain is WAREHOUSE -[TRANSFER]-> STAFF -[HANDOVER]-> PRACTITIONER), so
  // this is an absolute rule, not gated on role/override — no accepted
  // workflow ever originates a HANDOVER from WAREHOUSE.
  // SEC (H3 follow-up, NoraMedi hotfix parity): the same holds for every other NON-custodied source, RETURN_PENDING included: a
  // pending return has no individual custodian, so a `handover.create` holder could otherwise hand a parcel awaiting warehouse
  // receipt to anyone (even to themselves, then accept it), skipping the receipt leg. Terminal locations are locked above, so the
  // effective rule is: HANDOVER only from STAFF / PRACTITIONER / IN_TRANSIT.
  if (eventType === 'HANDOVER' && !isCustodied(from.location)) {
    return fail(
      'HANDOVER_REQUIRES_CUSTODIED_SOURCE',
      'A handover must originate from a custodied location (STAFF/PRACTITIONER/IN_TRANSIT); use a transfer to move stock out of the warehouse.',
    );
  }

  // ── SEC (H3 follow-up): RETURN starts from a held parcel (STAFF / PRACTITIONER / IN_TRANSIT, holder-checked above) or is the
  // warehouse receipt leg out of RETURN_PENDING; un-held WAREHOUSE stock is returned only as an inventory.adjust override.
  if (eventType === 'RETURN' && !isCustodied(from.location) && from.location !== 'RETURN_PENDING') {
    const canOverride = isOverride === true && actorPermissions.has('inventory.adjust');
    if (!canOverride) {
      return fail(
        'RETURN_REQUIRES_HELD_SOURCE',
        'A return must start from a parcel you hold (STAFF/PRACTITIONER/IN_TRANSIT); warehouse stock is not returned.',
      );
    }
  }

  // ── CONSUME requires inventory.consume — a warehouse role never holds it.
  if (eventType === 'CONSUME' && !actorPermissions.has('inventory.consume')) {
    return fail('CONSUME_REQUIRES_PERMISSION', 'This role cannot consume inventory.');
  }

  return { ok: true };
}
