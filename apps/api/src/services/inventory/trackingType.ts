// Ported from NoraMedi server/src/services/inventory/trackingType.ts @35fe2b53 — verbatim (pure)..
/**
 * trackingType.ts — EPIC-05-TRACE-UNIT-001.
 *
 * The canonical, PURE contract for `InventoryItem.trackingType`. Three
 * questions live here and nowhere else:
 *
 *   1. What values are legal?              INVENTORY_TRACKING_TYPES
 *   2. May this item change to that value? evaluateTrackingTypeTransition()
 *   3. How many physical units does one
 *      received line materialize, and what
 *      is each one's manufacturer serial?  planSerializedUnits()
 *
 * WHY A SEPARATE FILE
 * -------------------
 * Before this task `trackingType` was written by NOTHING in `server/src`
 * except the demo-enrichment script (`grep -rn trackingType` over routes/
 * services returns only READS). It defaulted to 'QUANTITY' at the database
 * level and a real clinic user had no supported way to set it — while three
 * separate call sites (routes/inventory.ts's generic-movement refusal,
 * batchService.ts's receipt-data assertion, custodyService.ts's
 * split/assignment refusals) already BRANCHED on it. Adding a write path
 * without a single home for the rules would have produced a fourth and fifth
 * copy of "which strings are legal".
 *
 * Every function here is pure and does no I/O: callers pass rows they have
 * ALREADY read (inside their own transaction, under their own lock, in their
 * own clinic scope). This file therefore enforces no tenancy of its own and
 * must never be given a Prisma client — the caller's lock and clinic
 * predicate are what make its answers safe to act on.
 */

// ── The enum ────────────────────────────────────────────────────────────────

/**
 * The complete, closed set. Persisted as a plain String column (Prisma has no
 * native enum here — see schema.prisma's own comment on the field), so this
 * list IS the validation; there is no database CHECK constraint behind it.
 */
export const INVENTORY_TRACKING_TYPES = ['QUANTITY', 'LOT', 'SERIALIZED'] as const;

export type InventoryTrackingType = (typeof INVENTORY_TRACKING_TYPES)[number];

/** The value every pre-existing row carries (schema default). */
export const DEFAULT_TRACKING_TYPE: InventoryTrackingType = 'QUANTITY';

export function isInventoryTrackingType(value: unknown): value is InventoryTrackingType {
  return typeof value === 'string' && (INVENTORY_TRACKING_TYPES as readonly string[]).includes(value);
}

/**
 * Accepts ONLY an exact match against the three canonical values. Deliberately
 * NOT case-insensitive and deliberately not trimming: a lenient parser here
 * would let `" quantity "` become a legal write path, and the persisted value
 * is read back by source-level string comparisons (`item.trackingType ===
 * 'SERIALIZED'`) in four different files. Returns null for anything else so
 * the caller can answer with its own typed error.
 */
export function parseInventoryTrackingType(value: unknown): InventoryTrackingType | null {
  return isInventoryTrackingType(value) ? value : null;
}

// ── Transition safety ───────────────────────────────────────────────────────

export type TrackingTypeTransitionRefusal =
  | 'TRACKING_TYPE_HAS_BATCHES'
  | 'TRACKING_TYPE_HAS_CUSTODY'
  | 'TRACKING_TYPE_HAS_MOVEMENTS'
  | 'TRACKING_TYPE_HAS_STOCK';

export type TrackingTypeTransitionDecision =
  | { ok: true }
  | { ok: false; refusal: TrackingTypeTransitionRefusal; message: string };

/**
 * Everything the decision reads. All four counts must be taken INSIDE the
 * caller's transaction, AFTER it has row-locked the item — otherwise a
 * concurrent receipt can land between the count and the update and leave
 * physical records reinterpreted under a tracking mode they were never
 * created for.
 *
 * `custodyRecordCount` deliberately counts ACTIVE AND HISTORICAL rows
 * (`isActive` is not part of the predicate). A consumed or written-off parcel
 * is still a physical record whose `quantity` was recorded under the OLD
 * tracking semantics, and its InventoryCustodyEvent history is append-only and
 * permanent. Re-interpreting it later — e.g. reading a consumed
 * quantity-4 parcel as a SERIALIZED unit, where quantity is required to be 1 —
 * would silently corrupt every report that joins the two.
 */
export type TrackingTypeTransitionInput = {
  current: string;
  next: InventoryTrackingType;
  batchCount: number;
  /** Active AND historical InventoryCustodyRecord rows for this item. */
  custodyRecordCount: number;
  /** InventoryTransaction rows for this item — the value-movement ledger. */
  transactionCount: number;
  currentStock: number;
};

/**
 * THE transition rule, stated once.
 *
 *   * A no-op change is always allowed (idempotent PUTs must not 409).
 *   * Otherwise the item must be genuinely UNUSED: no batches, no custody
 *     records of any age, no stock movements, and zero current stock.
 *   * Anything else is refused. Nothing is deleted, rewritten or
 *     reinterpreted to make a switch possible.
 *
 * WHY SO CONSERVATIVE. The three tracking types are not three labels over the
 * same data; they are three different physical-record contracts:
 *
 *   QUANTITY   — an anonymous running total. Custody parcels carry no batch.
 *   LOT        — every parcel's identity IS its InventoryBatch (lot + expiry),
 *                and the FEFO/expiry/recall queries all join through it.
 *   SERIALIZED — every physical unit is its own batch AND its own custody
 *                record, with quantity hard-pinned to 1.
 *
 * Switching QUANTITY -> SERIALIZED on an item that already holds a
 * custody parcel of quantity 40 does not convert anything; it just makes the
 * "SERIALIZED quantity is always 1" invariant false for a row nobody will
 * ever re-examine. Switching LOT -> QUANTITY orphans the lot identity that
 * `orderBatchesFefo`, the expiry report and the recall query all read.
 * Refusing is therefore the only answer that cannot corrupt data, and the
 * clinic's escape hatch is the ordinary one: deactivate the mis-typed item
 * and create a correctly-typed one. Widening this rule later (e.g. allowing
 * QUANTITY -> LOT while stock is zero but history exists) is a deliberate
 * product decision, not a bug fix — which is exactly why the rule is a single
 * pure function with its own tests rather than an `if` inside a route.
 */
export function evaluateTrackingTypeTransition(
  input: TrackingTypeTransitionInput,
): TrackingTypeTransitionDecision {
  if (input.current === input.next) return { ok: true };

  if (input.batchCount > 0) {
    return {
      ok: false,
      refusal: 'TRACKING_TYPE_HAS_BATCHES',
      message:
        'This item already has lot/serial batch records; its tracking type cannot be changed without ' +
        'reinterpreting them under a different physical-record contract',
    };
  }
  if (input.custodyRecordCount > 0) {
    return {
      ok: false,
      refusal: 'TRACKING_TYPE_HAS_CUSTODY',
      message:
        'This item already has custody records (including historical ones); its tracking type cannot ' +
        'be changed without reinterpreting their recorded quantities',
    };
  }
  if (input.transactionCount > 0) {
    return {
      ok: false,
      refusal: 'TRACKING_TYPE_HAS_MOVEMENTS',
      message:
        'This item already has stock movement history; its tracking type cannot be changed without ' +
        'reinterpreting that history',
    };
  }
  if (input.currentStock !== 0) {
    return {
      ok: false,
      refusal: 'TRACKING_TYPE_HAS_STOCK',
      message:
        'This item currently holds stock; its tracking type can only be changed while its stock is zero',
    };
  }

  return { ok: true };
}

// ── Automatic (recipe) consumption ──────────────────────────────────────────

/**
 * UIG-003 — may a treatment RECIPE line (AppointmentTypeMaterial /
 * TreatmentPackageMaterial) consume this item automatically?
 *
 * Only QUANTITY. A recipe line carries nothing but (item, quantity): no lot,
 * no serial, no custody parcel. A LOT item's identity IS its InventoryBatch
 * and a SERIALIZED item's identity IS its batch + custody record, so
 * decrementing `currentStock` for one of them from a recipe would desynchronize
 * the stock total from the batch/custody records that FEFO, expiry and recall
 * traceability are read from — and choosing "a" lot or serial on the clinic's
 * behalf would invent traceability evidence. Tracked consumption therefore
 * stays on the supported lot/serial/custody paths (custody consume,
 * batch-sourced stock-out).
 *
 * Fail-closed on purpose: anything that is not exactly `'QUANTITY'`
 * (including a value outside the three canonical ones) is refused. Same
 * comparison treatmentCases.ts applies to manual material usage.
 */
export function supportsRecipeAutoConsumption(trackingType: unknown): boolean {
  return trackingType === DEFAULT_TRACKING_TYPE;
}

// ── SERIALIZED unit materialization ─────────────────────────────────────────

export type SerializedUnitPlanErrorCode =
  | 'SERIALIZED_QUANTITY_NOT_WHOLE_UNITS'
  | 'SERIALIZED_SERIAL_COUNT_MISMATCH'
  | 'SERIALIZED_SERIAL_DUPLICATE';

export class SerializedUnitPlanError extends Error {
  readonly code: SerializedUnitPlanErrorCode;
  /** Present on SERIALIZED_SERIAL_COUNT_MISMATCH. */
  readonly expected?: number;
  /** Present on SERIALIZED_SERIAL_COUNT_MISMATCH. */
  readonly received?: number;
  /** Present on SERIALIZED_SERIAL_DUPLICATE. */
  readonly duplicate?: string;

  constructor(
    code: SerializedUnitPlanErrorCode,
    message: string,
    extra?: { expected?: number; received?: number; duplicate?: string },
  ) {
    super(message);
    this.name = 'SerializedUnitPlanError';
    this.code = code;
    this.expected = extra?.expected;
    this.received = extra?.received;
    this.duplicate = extra?.duplicate;
  }
}

/** One physical unit to materialize. `serialNo === null` means "no manufacturer serial". */
export type SerializedUnitPlan = { serialNo: string | null };

/**
 * Turns "N units received, here are the serials I know" into exactly N unit
 * plans — the single place the invariant
 *
 *     N physical units received = N tracked records = each quantity 1
 *
 * is decided. Callers materialize one InventoryBatch (quantity 1) and one
 * InventoryCustodyRecord (quantity 1) per returned entry.
 *
 * INPUT SHAPES, and why `serialNumbers` is not simply "the serials":
 *
 *   serialNumbers = []            NOT SUPPLIED. The caller falls back to its
 *                                 own legacy contract (`legacySerialNo`), which
 *                                 is what every pre-existing invoice line and
 *                                 every existing API client sends. Preserved
 *                                 byte-for-byte for quantity 1.
 *   serialNumbers = ['A','','C']  SUPPLIED, one entry per unit, in order. An
 *                                 EMPTY entry is a deliberate, explicit "this
 *                                 unit has no manufacturer serial" — not a
 *                                 validation failure. NoraMedi then identifies
 *                                 that unit by its own custody qrCode and
 *                                 writes NULL to InventoryBatch.serialNo,
 *                                 rather than inventing a manufacturer serial
 *                                 that would later be indistinguishable from a
 *                                 real one.
 *
 * `quantity` must be a whole number of units: a SERIALIZED item measured in
 * 2.5 units is not a data point this model can represent, and silently
 * rounding it would mint or lose a physical unit.
 *
 * Duplicate NON-EMPTY serials inside one line are refused. Two units cannot
 * carry the same manufacturer serial, and the database would refuse the second
 * one anyway (`@@unique([clinicId, itemId, serialNo])`) — halfway through
 * creating the batch rows, as an opaque P2002. Catching it here makes the
 * refusal precise and keeps the transaction from doing partial work first.
 * Empty entries are exempt: NULL serials are distinct in a Postgres unique
 * index, and "several units with no manufacturer serial" is the normal case.
 */
export function planSerializedUnits(input: {
  quantity: number;
  serialNumbers?: readonly string[] | null;
  legacySerialNo?: string | null;
}): SerializedUnitPlan[] {
  const { quantity } = input;
  if (!Number.isInteger(quantity) || quantity < 1) {
    throw new SerializedUnitPlanError(
      'SERIALIZED_QUANTITY_NOT_WHOLE_UNITS',
      'A serialized item must be received as a whole number of physical units',
    );
  }

  const supplied = (input.serialNumbers ?? []).map((s) => String(s ?? '').trim());

  if (supplied.length === 0) {
    // Legacy shape: one optional serial for the whole line. Only coherent when
    // the line IS one unit — which is precisely the case that already worked.
    if (quantity !== 1) {
      throw new SerializedUnitPlanError(
        'SERIALIZED_SERIAL_COUNT_MISMATCH',
        'A serialized line of more than one unit must supply one serialNumbers entry per unit',
        { expected: quantity, received: 0 },
      );
    }
    const legacy = (input.legacySerialNo ?? '').trim();
    return [{ serialNo: legacy.length > 0 ? legacy : null }];
  }

  if (supplied.length !== quantity) {
    throw new SerializedUnitPlanError(
      'SERIALIZED_SERIAL_COUNT_MISMATCH',
      'serialNumbers must carry exactly one entry per received unit',
      { expected: quantity, received: supplied.length },
    );
  }

  const seen = new Set<string>();
  for (const serial of supplied) {
    if (serial.length === 0) continue;
    if (seen.has(serial)) {
      throw new SerializedUnitPlanError(
        'SERIALIZED_SERIAL_DUPLICATE',
        'The same manufacturer serial cannot be used for two physical units',
        { duplicate: serial },
      );
    }
    seen.add(serial);
  }

  return supplied.map((serial) => ({ serialNo: serial.length > 0 ? serial : null }));
}
