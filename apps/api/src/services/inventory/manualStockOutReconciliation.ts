// Ported from NoraMedi server/src/services/inventory/manualStockOutReconciliation.ts @35fe2b53 — clinicId→siteId; permission import path.
/**
 * manualStockOutReconciliation.ts — EPIC-05-TRACE-UNIT-001-R6.
 *
 * PURE module — no Prisma import, no I/O — the same shape as its neighbours
 * labelReconciliation.ts, stockAvailability.ts and custodyStateMachine.ts,
 * and for the same reason: every rule that decides WHICH physical units may
 * leave stock through a manual negative movement must be testable without a
 * database, and must live in exactly one place.
 *
 * ══ THE INTEGRITY GAP THIS CLOSES ════════════════════════════════════════
 *
 * R5 made every warehouse box labelable with a persistent NM-* identity.
 * Once it is, a plain `Stok Hareketi → Çıkış → 2` on an item whose five boxes
 * all carry a sticker has only two dishonest ways to complete:
 *
 *   - write `currentStock 5 → 3` and leave all five identities active, so
 *     the custody board and the stock ledger describe two different shelves;
 *   - pick two identities itself (first two rows, oldest two, any two) and
 *     retire them, inventing a physical fact nobody observed.
 *
 * Both are refused here. THE FROZEN INVARIANT:
 *
 *     A LABELED PHYSICAL UNIT MUST NEVER DISAPPEAR ANONYMOUSLY.
 *
 * A manual OUT or negative adjustment that removes labeled quantity must be
 * bound to the EXACT custody records the operator scanned or picked, and the
 * server never fills the gap with a selection of its own. There is no
 * `findMany({ take: quantity })` anywhere on this path, by construction:
 * this module receives the operator's selection and only ever validates it.
 *
 * ══ THE SECOND INVARIANT — one physical reality ══════════════════════════
 *
 * After every successful negative movement, stock accounting and physical
 * custody must agree:
 *
 *     requestedQuantity = Σ quantity(selected labeled units)
 *                       + unlabeledQuantity (drawn from the UNBACKED remainder)
 *
 * exactly — no over-selection, no under-selection, no duplicates. The
 * unlabeled part is R5's `unbackedQuantity` (stock with no custody row at
 * all): decrementing it changes no custody row and mints no NM identity,
 * which is the honest representation of "two anonymous boxes left". The
 * operator's physical action, not the server's convenience, decides the
 * source: scanned units are consumed as identities; a typed unlabeled
 * quantity is consumed from the anonymous remainder; never one swapped for
 * the other.
 *
 * ══ TERMINAL STATES ══════════════════════════════════════════════════════
 *
 * Only locations and event types the accepted custody state machine already
 * knows (custodyStateMachine.ts). No new state is invented:
 *
 *   OUT · Kullanım / Tedavide Kullanıldı  → CONSUME    → CONSUMED
 *   OUT · Fire / Bozulma                   → DAMAGED    → DAMAGED
 *   Düzeltme (negative delta)              → ADJUSTMENT → LOST
 *
 * The negative-count case reads as LOST deliberately: "system 15, counted
 * 13" means two units are not where the ledger says they are, which is what
 * LOST means in this domain; the ADJUSTMENT event type on the row records
 * that it left through a count correction rather than a loss report. A
 * dedicated ADJUSTED_OUT location does not exist and R6 does not add one —
 * the event type + location pair is reconstructable and honest.
 *
 * Each terminal carries the permission the EXISTING custody path for that
 * outcome already requires (consume → inventory.consume, a finalised
 * write-off → inventory.loss.approve, a count correction →
 * inventory.adjust). Nothing is widened: a role holding none of them keeps
 * exactly what it has today — a plain OUT of unlabeled stock — and is
 * refused, closed, on any labeled selection.
 */

import type { InventoryPermission } from '../../utils/inventoryPermissions.js';
import type { CustodyEventType, CustodyLocation } from './custodyStateMachine.js';
import { isPhysicalIdentityQuantity } from './labelReconciliation.js';
import { roundQuantity, sumExact, SCALE } from '../../lib/decimalMath.js';

export type ManualMovementType = 'in' | 'out' | 'adjustment';

/** Reasons the stock-movement modal offers for an OUT today (routes/inventory.ts, Inventory.tsx). */
export const MANUAL_OUT_REASONS = ['usage', 'treatment_use', 'wastage'] as const;
export type ManualOutReason = (typeof MANUAL_OUT_REASONS)[number];

export type ManualOutTerminal = {
  eventType: CustodyEventType;
  toLocation: CustodyLocation;
  /** The permission the existing custody path for this outcome already requires. */
  requiredPermission: InventoryPermission;
  /** Whether the expired-batch guard consumeCustody applies must run (only a USE is a use). */
  appliesExpiryGuard: boolean;
};

const OUT_TERMINALS: Readonly<Record<ManualOutReason, ManualOutTerminal>> = Object.freeze({
  usage: { eventType: 'CONSUME', toLocation: 'CONSUMED', requiredPermission: 'inventory.consume', appliesExpiryGuard: true },
  treatment_use: { eventType: 'CONSUME', toLocation: 'CONSUMED', requiredPermission: 'inventory.consume', appliesExpiryGuard: true },
  wastage: { eventType: 'DAMAGED', toLocation: 'DAMAGED', requiredPermission: 'inventory.loss.approve', appliesExpiryGuard: false },
});

const ADJUSTMENT_TERMINAL: ManualOutTerminal = Object.freeze({
  eventType: 'ADJUSTMENT',
  toLocation: 'LOST',
  requiredPermission: 'inventory.adjust',
  appliesExpiryGuard: false,
});

/**
 * Which terminal a labeled unit reaches for a given movement, or null when
 * the (type, reason) pair has no accepted physical meaning — in which case a
 * labeled selection is refused rather than mapped to something misleading.
 * An unlabeled-only movement never needs a terminal and keeps accepting any
 * reason, exactly as before R6.
 */
export function resolveManualOutTerminal(
  type: ManualMovementType,
  reason: string | null | undefined,
): ManualOutTerminal | null {
  if (type === 'adjustment') return ADJUSTMENT_TERMINAL;
  if (type !== 'out') return null;
  if (!reason) return null;
  return (OUT_TERMINALS as Record<string, ManualOutTerminal>)[reason] ?? null;
}

/** Exact equality at the storage scale (custody quantities are NUMERIC(20,6) columns). */
export function quantitiesEqual(a: number, b: number): boolean {
  return roundQuantity(a) === roundQuantity(b);
}

export type ManualOutSelectionErrorCode =
  | 'INVENTORY_OUT_SELECTION_DUPLICATE'
  | 'INVENTORY_OUT_UNLABELED_QUANTITY_INVALID'
  | 'INVENTORY_OUT_SELECTION_MISMATCH';

export type ManualOutSelectionInput = {
  /** The movement's negative quantity, in the item's base/consumption unit. */
  requestedQuantity: number;
  /** The operator's selected labeled units, AS RE-RESOLVED BY THE SERVER. */
  selectedUnits: ReadonlyArray<{ id: string; quantity: number }>;
  /** The operator's explicitly typed anonymous quantity (0 when none). */
  unlabeledQuantity: number;
};

export type ManualOutSelectionPlan =
  | {
      ok: true;
      selectedPhysicalQuantity: number;
      unlabeledQuantity: number;
      /** Whether this movement touches any labeled identity at all. */
      bindsIdentities: boolean;
    }
  | { ok: false; code: ManualOutSelectionErrorCode; message: string };

/**
 * The exactness rule. Duplicates are refused before any arithmetic so a unit
 * named twice can never count twice; then the labeled sum plus the unlabeled
 * quantity must equal the request to the float epsilon — over-selection and
 * under-selection are the same refusal, because both would leave stock and
 * custody describing different shelves.
 */
export function planManualOutSelection(input: ManualOutSelectionInput): ManualOutSelectionPlan {
  const seen = new Set<string>();
  for (const unit of input.selectedUnits) {
    if (seen.has(unit.id)) {
      return {
        ok: false,
        code: 'INVENTORY_OUT_SELECTION_DUPLICATE',
        message: 'The same physical unit was selected more than once',
      };
    }
    seen.add(unit.id);
  }

  const unlabeled = input.unlabeledQuantity;
  if (!Number.isFinite(unlabeled) || unlabeled < 0) {
    return {
      ok: false,
      code: 'INVENTORY_OUT_UNLABELED_QUANTITY_INVALID',
      message: 'unlabeledQuantity must be a non-negative finite number',
    };
  }

  const selectedPhysicalQuantity = sumExact(input.selectedUnits.map((u) => u.quantity), SCALE.quantity);
  const total = selectedPhysicalQuantity + unlabeled;
  if (!quantitiesEqual(total, input.requestedQuantity)) {
    return {
      ok: false,
      code: 'INVENTORY_OUT_SELECTION_MISMATCH',
      message:
        `Selected physical units (${selectedPhysicalQuantity}) plus unlabeled quantity (${unlabeled}) ` +
        `must equal the requested quantity (${input.requestedQuantity}) exactly`,
    };
  }

  return {
    ok: true,
    selectedPhysicalQuantity,
    unlabeledQuantity: unlabeled,
    bindsIdentities: input.selectedUnits.length > 0,
  };
}

export type ManualOutUnitEligibilityCode =
  | 'INVENTORY_OUT_UNIT_WRONG_ITEM'
  | 'INVENTORY_OUT_UNIT_NOT_ACTIVE'
  | 'INVENTORY_OUT_UNIT_NOT_IN_WAREHOUSE'
  | 'INVENTORY_OUT_UNIT_NOT_PHYSICAL_IDENTITY';

export type ManualOutUnitEligibility =
  | { ok: true }
  | { ok: false; code: ManualOutUnitEligibilityCode; message: string };

/**
 * Whether ONE re-resolved custody row may leave stock through a warehouse
 * manual OUT. Tenant scope is NOT decided here: the caller resolves the row
 * by (id, siteId) so a foreign site's unit is indistinguishable from a
 * non-existent one — the non-oracle shape every custody read already uses.
 *
 * Ordered from "wrong thing" to "right thing in the wrong state" so the
 * operator gets the most specific refusal.
 */
export function evaluateManualOutUnitEligibility(
  unit: { itemId: string; location: string; isActive: boolean; quantity: number },
  expected: { itemId: string },
): ManualOutUnitEligibility {
  if (unit.itemId !== expected.itemId) {
    return { ok: false, code: 'INVENTORY_OUT_UNIT_WRONG_ITEM', message: 'This physical unit belongs to a different product' };
  }
  if (!unit.isActive) {
    return { ok: false, code: 'INVENTORY_OUT_UNIT_NOT_ACTIVE', message: 'This physical unit has already left inventory' };
  }
  if (unit.location !== 'WAREHOUSE') {
    // A unit assigned to staff/practitioner, in transit, or pending return is
    // NOT on the warehouse shelf. A warehouse OUT must not remove it — that
    // would deactivate a parcel someone is holding to make a count add up.
    return {
      ok: false,
      code: 'INVENTORY_OUT_UNIT_NOT_IN_WAREHOUSE',
      message: 'This physical unit is not in the warehouse; it is held elsewhere in the custody chain',
    };
  }
  if (!isPhysicalIdentityQuantity(unit.quantity)) {
    // A carton row (integer quantity > 1) has a parcel code, not a box code.
    // Consuming "two of it" would need either a split (which mints an
    // identity purely to retire it) or an anonymous in-place decrement of a
    // coded row — both refused. Label the carton first; then its boxes are
    // exact identities.
    return {
      ok: false,
      code: 'INVENTORY_OUT_UNIT_NOT_PHYSICAL_IDENTITY',
      message: 'This custody record is an aggregate parcel, not a single physical unit; label it first',
    };
  }
  return { ok: true };
}

/**
 * Every unit of one movement must belong to ONE lot. `InventoryTransaction`
 * carries a single `batchId`, and a movement that silently spans lots is the
 * exact thing the LOT contract forbids. Returns the shared batchId (null for
 * an untracked item), or `mixed` when the selection crosses lots — the
 * caller refuses rather than choosing.
 */
export function resolveSingleBatch(
  batchIds: ReadonlyArray<string | null>,
): { kind: 'single'; batchId: string | null } | { kind: 'mixed' } {
  const distinct = new Set(batchIds);
  if (distinct.size <= 1) return { kind: 'single', batchId: batchIds[0] ?? null };
  return { kind: 'mixed' };
}

/** `MANUAL_STOCK_OUT:<transactionId>:<reason>` — the custody event's own anchor to the ledger row. */
export const MANUAL_STOCK_OUT_REASON_PREFIX = 'MANUAL_STOCK_OUT:';
export function manualStockOutEventReason(transactionId: string, reason: string): string {
  return `${MANUAL_STOCK_OUT_REASON_PREFIX}${transactionId}:${reason}`;
}

/** referenceType on the InventoryTransaction binding a movement to its command key. */
export const STOCK_MOVEMENT_REQUEST_REFERENCE_TYPE = 'STOCK_MOVEMENT_REQUEST';

/** Same shape as custodyService's REQUEST_ID_PATTERN — 8-64 of [A-Za-z0-9_-]. */
export const STOCK_MOVEMENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
