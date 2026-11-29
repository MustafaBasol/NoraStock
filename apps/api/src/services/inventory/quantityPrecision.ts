// Ported from NoraMedi server/src/services/inventory/quantityPrecision.ts @35fe2b53 — verbatim (pure)..
/**
 * quantityPrecision.ts — EPIC-05-LOT-MOVEMENT-UX-001-R2 (Finding 3).
 *
 * Production evidence: an item whose unit is "Adet" (piece — an indivisible,
 * countable unit) accepted a stock-out quantity of 2,03 — the browser's own
 * number-input spinner can produce a fractional value for ANY step, and
 * nothing server-side ever refused it. Reconciliation then expected the same
 * fractional amount back. Frontend-only validation is not sufficient: this is
 * the SERVER-side, authoritative half.
 *
 * ── THE CANONICAL UNIT CONTRACT, AS IT ACTUALLY EXISTS TODAY ───────────────
 * There is no dedicated "divisibility" field anywhere in the schema before
 * this task. Two different unit representations exist, and they are
 * classified differently, deliberately:
 *
 *   1. InventoryItem.unit — a small CLOSED enum the server already owns
 *      (UNIT_KEYS in src/components/inventory/inventoryItemShared.ts:
 *      piece | box | ml | gram | vial | set). Classified here, in code,
 *      exactly like the tracking-type/opening-stock rules elsewhere in this
 *      module family: piece/box/vial/set are one indivisible physical thing
 *      (a piece, a box, a vial/flakon, a set) and gain no meaning by being
 *      cut into fractions; ml/gram are measured, continuous quantities.
 *   2. InventoryItem.purchaseUnit/consumptionUnit — a CLINIC-AUTHORED
 *      InventoryUnit row (US-05.2: "Koli", "Kutu", any free name a clinic
 *      types in). The server has no way to infer whether a clinic's own
 *      "Koli" means an indivisible case or a bulk-measured amount, and
 *      hardcoding a guess from the clinic's own free-text name is exactly
 *      what this task's own instructions forbid ("do not hardcode Turkish
 *      label comparisons"). InventoryUnit.allowsFractionalQuantity is the
 *      additive column that answers this for a clinic-authored unit, and it
 *      defaults to true — the exact pre-task behaviour — so no existing
 *      custom unit silently starts refusing quantities it already accepted.
 *
 * A consumptionUnit, when the item has one, is authoritative over the legacy
 * `unit` enum (the item's `unit` field is superseded, exactly as
 * schema.prisma's own comment on it says).
 */

/** InventoryItem.unit values (UNIT_KEYS) that are one indivisible physical thing. */
const INTEGER_ONLY_LEGACY_UNITS = new Set(['piece', 'box', 'vial', 'set']);

export type QuantityPrecisionSubject = {
  unit: string;
  consumptionUnit?: { allowsFractionalQuantity: boolean } | null;
};

export function resolveQuantityPrecision(item: QuantityPrecisionSubject): { allowsFractional: boolean } {
  if (item.consumptionUnit) {
    return { allowsFractional: item.consumptionUnit.allowsFractionalQuantity };
  }
  return { allowsFractional: !INTEGER_ONLY_LEGACY_UNITS.has(item.unit) };
}

export function isQuantityPrecisionValid(quantity: number, item: QuantityPrecisionSubject): boolean {
  const { allowsFractional } = resolveQuantityPrecision(item);
  return allowsFractional || Number.isInteger(quantity);
}

/** Thrown when a fractional quantity is submitted for an integer-only unit. */
export class QuantityPrecisionInvalidError extends Error {
  readonly code = 'INVENTORY_QUANTITY_PRECISION_INVALID' as const;
  readonly quantity: number;
  readonly unit: string;

  constructor(quantity: number, unit: string) {
    super(`Quantity ${quantity} is not a whole number, but unit "${unit}" only accepts whole-number quantities`);
    this.name = 'QuantityPrecisionInvalidError';
    this.quantity = quantity;
    this.unit = unit;
  }
}

/** Throws QuantityPrecisionInvalidError when `quantity` is fractional and the item's unit does not allow that. */
export function assertQuantityPrecision(quantity: number, item: QuantityPrecisionSubject): void {
  if (!isQuantityPrecisionValid(quantity, item)) {
    throw new QuantityPrecisionInvalidError(quantity, item.unit);
  }
}
