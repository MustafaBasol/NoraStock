// Ported from NoraMedi server/src/services/inventory/batchService.ts @35fe2b53 — verbatim logic; permission import path.
/**
 * batchService.ts — US-05.1 lot / serial / expiry traceability.
 *
 * Owner: WS-D. This is the ONLY place FEFO ordering, expiry evaluation, and
 * the expired-use guard are implemented — routes/inventoryBatches.ts,
 * routes/inventoryRecall.ts, and any other workstream that consumes stock
 * (notably WS-C's custody CONSUME path) must import from here rather than
 * re-deriving the logic, per EPIC05_IMPLEMENTATION_CONTRACT.md §2.4/§4.
 *
 * The ordering/expiry/allocation/cost functions below are PURE — no Prisma
 * import, no I/O — so they are exhaustively unit-testable without a live
 * database. `assertLotDataForTrackingType` and `assertBatchUsable` are also
 * pure (they take already-fetched rows), so the DB access stays entirely in
 * the route layer, which is what "DB-backed helpers" means here: they encode
 * a rule a DB-backed caller must apply, not that they perform I/O themselves.
 */

import type { InventoryPermission } from '../../utils/inventoryPermissions.js';
import { SCALE, roundTo, subRound, sumExact, toDecimal } from '../../lib/decimalMath.js';

// ─── Shared row shapes ──────────────────────────────────────────────────────

/** Minimal shape FEFO ordering/allocation needs from an InventoryBatch row. */
export type FefoBatch = {
  expiryDate: Date | null;
  receivedAt: Date;
  quantity: number;
};

export type AllocatableBatch = FefoBatch & { id: string };

// ─── Errors ─────────────────────────────────────────────────────────────────

export class InsufficientBatchStockError extends Error {
  readonly code = 'INVENTORY_BATCH_INSUFFICIENT_STOCK' as const;
  readonly requested: number;
  readonly available: number;

  constructor(requested: number, available: number) {
    super(`Requested quantity ${requested} exceeds available batch stock ${available}`);
    this.name = 'InsufficientBatchStockError';
    this.requested = requested;
    this.available = available;
  }
}

/**
 * Thrown by assertLotDataForTrackingType when a LOT-tracked item's receipt is
 * missing lotNo and/or expiryDate. Gherkin: "takip tipini LOT seçersem ...
 * her giriş hareketinde lot no ve SKT zorunlu olmalı".
 */
export class LotDataRequiredError extends Error {
  readonly code = 'INVENTORY_BATCH_LOT_DATA_REQUIRED' as const;
  readonly missing: ('lotNo' | 'expiryDate')[];

  constructor(missing: ('lotNo' | 'expiryDate')[]) {
    super(`LOT-tracked item requires: ${missing.join(', ')}`);
    this.name = 'LotDataRequiredError';
    this.missing = missing;
  }
}

/** Thrown when a SERIALIZED-tracked item's receipt is missing a serialNo. */
export class SerialDataRequiredError extends Error {
  readonly code = 'INVENTORY_BATCH_SERIAL_DATA_REQUIRED' as const;

  constructor() {
    super('SERIALIZED-tracked item requires a serialNo on every receipt');
    this.name = 'SerialDataRequiredError';
  }
}

/**
 * Thrown when a SERIALIZED-tracked item's receipt does not carry exactly
 * quantity 1 — the invariant that makes "a serialized unit IS a batch with
 * quantity 1" hold (schema.prisma InventoryBatch doc comment).
 */
export class SerializedQuantityInvalidError extends Error {
  readonly code = 'INVENTORY_BATCH_SERIALIZED_QUANTITY_INVALID' as const;

  constructor() {
    super('SERIALIZED-tracked item receipts must have quantity exactly 1');
    this.name = 'SerializedQuantityInvalidError';
  }
}

/**
 * Thrown by assertBatchUsable() when a caller (custody CONSUME, a
 * transaction draw, etc.) attempts to use an expired batch without a valid
 * authorized override (inventory.expiry.override permission + a non-empty
 * reason). See EPIC05_IMPLEMENTATION_CONTRACT.md §4 / US-05.1 acceptance
 * criteria: "son kullanma tarihi geçmiş ürünü kullanmaya çalışırsam sistem
 * beni engellemeli; sadece yetkili kullanıcı gerekçe belirterek onaylarsa
 * kullanabilmeli".
 */
export class ExpiredBatchUsageBlockedError extends Error {
  readonly code = 'INVENTORY_BATCH_EXPIRED' as const;
  readonly batchId: string;

  constructor(batchId: string) {
    super('This batch is expired; use requires an authorized override with a reason');
    this.name = 'ExpiredBatchUsageBlockedError';
    this.batchId = batchId;
  }
}

// ─── FEFO ordering ──────────────────────────────────────────────────────────

/**
 * FEFO (first-expired, first-out) ordering: soonest non-null expiry first,
 * null-expiry batches sort LAST (an undated batch is not "expiring now" —
 * see EPIC05_IMPLEMENTATION_CONTRACT.md §2.4). Ties broken by receivedAt
 * ascending (oldest stock first). Does not mutate the input array.
 */
export function orderBatchesFefo<T extends FefoBatch>(batches: T[]): T[] {
  return [...batches].sort((a, b) => {
    if (a.expiryDate === null && b.expiryDate === null) {
      return a.receivedAt.getTime() - b.receivedAt.getTime();
    }
    if (a.expiryDate === null) return 1;
    if (b.expiryDate === null) return -1;
    const expiryDiff = a.expiryDate.getTime() - b.expiryDate.getTime();
    if (expiryDiff !== 0) return expiryDiff;
    return a.receivedAt.getTime() - b.receivedAt.getTime();
  });
}

// ─── Expiry evaluation ──────────────────────────────────────────────────────

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** A null-expiry batch is never "expired". */
export function isExpired(b: { expiryDate: Date | null }, now: Date = new Date()): boolean {
  if (b.expiryDate === null) return false;
  return b.expiryDate.getTime() < now.getTime();
}

/**
 * True when the batch expires within `withinDays` days from `now` — but is
 * NOT already expired (an expired batch belongs in the expired report, not
 * the expiring-soon one). A null-expiry batch is never "expiring soon".
 * Default threshold per US-05.1 acceptance criteria is 60 days (applied by
 * the route layer, not hardcoded here, so it stays overridable).
 */
export function isExpiringSoon(
  b: { expiryDate: Date | null },
  withinDays: number,
  now: Date = new Date(),
): boolean {
  if (b.expiryDate === null) return false;
  if (isExpired(b, now)) return false;
  const diffDays = (b.expiryDate.getTime() - now.getTime()) / MS_PER_DAY;
  return diffDays <= withinDays;
}

/** Default expiry warning threshold in days (US-05.1 acceptance criteria). */
export const DEFAULT_EXPIRY_WARNING_DAYS = 60;

// ─── FEFO allocation ────────────────────────────────────────────────────────

/**
 * Plans which batches to draw `qty` from, FEFO. By default refuses to
 * allocate from an expired batch — pass `allowExpired: true` only from an
 * already-authorized override path (the caller is responsible for having
 * checked assertBatchUsable/the override permission before opting in).
 * Throws InsufficientBatchStockError when the allocatable batches (after the
 * expired filter) do not cover `qty`. Never mutates the input batches.
 */
export function planFefoAllocation<T extends AllocatableBatch>(
  batches: T[],
  qty: number,
  opts: { allowExpired?: boolean; now?: Date } = {},
): { batchId: string; quantity: number }[] {
  if (!(qty > 0)) return [];

  const now = opts.now ?? new Date();
  const candidates = opts.allowExpired ? batches : batches.filter((b) => !isExpired(b, now));
  const ordered = orderBatchesFefo(candidates);

  const plan: { batchId: string; quantity: number }[] = [];
  let remaining = qty;
  for (const batch of ordered) {
    if (remaining <= 0) break;
    if (batch.quantity <= 0) continue;
    const draw = Math.min(batch.quantity, remaining);
    plan.push({ batchId: batch.id, quantity: draw });
    remaining = subRound(remaining, draw, SCALE.quantity);
  }

  if (remaining > 0) {
    const available = sumExact(candidates.map((b) => Math.max(b.quantity, 0)), SCALE.quantity);
    throw new InsufficientBatchStockError(qty, available);
  }

  return plan;
}

// ─── Weighted-average cost ──────────────────────────────────────────────────

/**
 * Weighted-average cost after receiving `incoming` quantity of an item that
 * currently holds `current`. A null current.unitCost (no prior cost basis)
 * is treated as 0 for the weighting, matching how InventoryItem.unitCost
 * starts unset for a brand-new item.
 */
export function weightedAverageCost(
  current: { quantity: number; unitCost: number | null },
  incoming: { quantity: number; unitCost: number },
): number {
  const currentQty = Math.max(current.quantity, 0);
  const currentCost = current.unitCost ?? 0;
  const incomingQty = Math.max(incoming.quantity, 0);
  // Exact decimal arithmetic; the result is quantised to the unit-cost scale
  // (NUMERIC(18,6)) once, at the end, so repeated receipts never drift.
  const totalQty = toDecimal(currentQty).plus(toDecimal(incomingQty));
  if (totalQty.lte(0)) return incoming.unitCost;
  const weighted = toDecimal(currentQty).mul(toDecimal(currentCost)).plus(toDecimal(incomingQty).mul(toDecimal(incoming.unitCost)));
  return roundTo(weighted.div(totalQty), SCALE.unitPrice);
}

// ─── Tracking-type receipt validation ──────────────────────────────────────

/**
 * Enforces the receipt-time data requirements for an item's trackingType:
 *   QUANTITY   — no lot/serial data required (may still be supplied, ignored).
 *   LOT        — lotNo AND expiryDate are both required on every receipt.
 *   SERIALIZED — serialNo is required, and quantity must be exactly 1 (the
 *                invariant that makes a serialized unit "a batch with
 *                quantity 1 and a non-null serialNo").
 * Throws a typed error naming exactly what is missing; never silently
 * defaults. Pure — the caller supplies the already-fetched item.
 */
export function assertLotDataForTrackingType(
  item: { trackingType: string },
  input: { lotNo?: string | null; expiryDate?: Date | string | null; serialNo?: string | null; quantity?: number },
): void {
  if (item.trackingType === 'LOT') {
    const missing: ('lotNo' | 'expiryDate')[] = [];
    if (!input.lotNo || !String(input.lotNo).trim()) missing.push('lotNo');
    if (!input.expiryDate) missing.push('expiryDate');
    if (missing.length > 0) throw new LotDataRequiredError(missing);
    return;
  }
  if (item.trackingType === 'SERIALIZED') {
    if (!input.serialNo || !String(input.serialNo).trim()) throw new SerialDataRequiredError();
    if (input.quantity !== undefined && input.quantity !== 1) throw new SerializedQuantityInvalidError();
    return;
  }
  // QUANTITY (or any future default): no lot/serial data required.
}

// ─── Expired-use guard (shared with WS-C's custody CONSUME path) ──────────

/**
 * assertBatchUsable(batch, { permissions, overrideReason })
 *
 * THE single shared guard for "may this batch be used/consumed right now".
 * Any code path that draws stock from a specific InventoryBatch — this
 * workstream's own receive/allocate flow, and WS-C's custody CONSUME
 * transition — MUST call this before committing the draw, so the
 * expired-use rule has exactly one implementation.
 *
 * Behaviour (US-05.1 acceptance criteria):
 *   - A non-expired batch: always usable, returns { overridden: false }.
 *   - An expired batch, caller lacks 'inventory.expiry.override': throws
 *     ExpiredBatchUsageBlockedError, REGARDLESS of whether a reason was
 *     supplied (a reason from an unprivileged caller does not grant it).
 *   - An expired batch, caller holds the override permission but supplied no
 *     (or a blank) overrideReason: throws ExpiredBatchUsageBlockedError.
 *   - An expired batch, caller holds the override permission AND supplied a
 *     non-empty overrideReason: returns { overridden: true } — the CALLER is
 *     responsible for writing the AuditLog row in the SAME transaction as the
 *     stock mutation (see EPIC05_IMPLEMENTATION_CONTRACT.md §4), this
 *     function does no I/O.
 */
export function assertBatchUsable(
  batch: { id: string; expiryDate: Date | null },
  opts: { permissions: ReadonlySet<InventoryPermission>; overrideReason?: string | null; now?: Date },
): { overridden: boolean } {
  const now = opts.now ?? new Date();
  if (!isExpired(batch, now)) return { overridden: false };

  const hasOverridePermission = opts.permissions.has('inventory.expiry.override');
  const reason = opts.overrideReason?.trim();
  if (!hasOverridePermission || !reason) {
    throw new ExpiredBatchUsageBlockedError(batch.id);
  }
  return { overridden: true };
}
