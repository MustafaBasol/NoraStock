/**
 * quantityPrecision.ts — EPIC-05-LOT-MOVEMENT-UX-001-R2 (Finding 3).
 *
 * Client-side MIRROR of server/src/services/inventory/quantityPrecision.ts —
 * same discipline as openingStockTraceability.ts/buildOpeningStockPayload
 * mirroring assertLotDataForTrackingType: this decides NOTHING the server
 * does not re-decide. It exists so the operator sees "bu birim yalnızca tam
 * sayı miktar kabul eder" next to the field instead of a round-trip and a
 * banner, and so the input's own min/step reflect it (an integer-only unit
 * must not let the number-input spinner produce 2.03 in the first place —
 * the exact production repro).
 *
 * No React, no i18n `t()` calls, no network — pure and independently
 * unit-testable, matching every other *Traceability/*Selection helper in
 * this directory.
 */

const INTEGER_ONLY_LEGACY_UNITS = new Set(['piece', 'box', 'vial', 'set']);

export type QuantityPrecisionSubject = {
  unit: string;
  consumptionUnit?: { allowsFractionalQuantity?: boolean } | null;
};

export function resolveQuantityPrecision(item: QuantityPrecisionSubject): { allowsFractional: boolean } {
  if (item.consumptionUnit) {
    // A fetch that predates this field (or a test fixture) leaves it
    // `undefined`; the safe reading is the pre-task default (fractional
    // allowed), never a silently-invented integer-only clamp.
    return { allowsFractional: item.consumptionUnit.allowsFractionalQuantity ?? true };
  }
  return { allowsFractional: !INTEGER_ONLY_LEGACY_UNITS.has(item.unit) };
}

export function isQuantityPrecisionValid(quantity: number, item: QuantityPrecisionSubject): boolean {
  const { allowsFractional } = resolveQuantityPrecision(item);
  return allowsFractional || Number.isInteger(quantity);
}

/** `step`/`min` pair for a quantity `<input type="number">`, driven by the same rule. */
export function quantityInputStep(item: QuantityPrecisionSubject): string {
  return resolveQuantityPrecision(item).allowsFractional ? '0.01' : '1';
}

/**
 * EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 5) — `min` MUST equal `step`.
 * The browser's native stepMismatch validation only accepts `min + n·step`;
 * a caller that hardcodes `min={0.01}` alongside an integer-only `step="1"`
 * produces a valid-value set of 0.01, 1.01, 2.01, ... — rejecting the plain
 * integer `2` a user types for an "Adet"-style unit. This is the exact
 * production repro. Always call this alongside quantityInputStep(), never a
 * literal `min`.
 */
export function quantityInputMin(item: QuantityPrecisionSubject): string {
  return quantityInputStep(item);
}
