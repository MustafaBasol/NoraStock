// Ported from NoraMedi server/src/services/inventory/purchaseSuggestion.ts @35fe2b53 — verbatim (pure module); wording clinic→site.
/**
 * purchaseSuggestion.ts — EPIC-05-OPS-001 "kritik stok → satın alma önerisi".
 *
 * PURE module. No Prisma import, no I/O, no clock — so every rule below is
 * exhaustively unit-testable and the route stays a thin adapter over it
 * (same shape as custodyStateMachine.ts / batchService.ts in this folder).
 *
 * WHAT THIS IS
 * ------------
 * The existing low-stock signal is passive: routes/inventory.ts flags
 * `isLowStock`, services/inventoryAlerts.ts writes a `low_stock` notification,
 * and routes/inventoryDashboard.ts counts the items. None of them says what to
 * BUY. This module turns that signal into an explainable purchase suggestion.
 *
 * DETERMINISTIC AND EXPLAINABLE ONLY
 * ----------------------------------
 * No forecasting, no moving average, no consumption-rate projection. The only
 * rule is the one the task fixes:
 *
 *     suggestedQty = max(0, targetStock - currentStock)
 *
 * and it is applied ONLY when the existing domain model yields a valid target.
 *
 * WHERE THE TARGET COMES FROM — and what is NOT there
 * ---------------------------------------------------
 * `InventoryItem` carries `minimumStock` ("triggers low-stock alert", same
 * base unit as `currentStock`) and NOTHING else that expresses a stock level:
 * there is no `targetStock`, no `maximumStock`, no `reorderQuantity` column
 * anywhere in schema.prisma. This module therefore resolves the target from
 * `minimumStock` — the only level the model has — and reports that choice
 * back on every row as `targetStockSource`, so the number is never a black
 * box to the operator.
 *
 * Because the target IS the alert threshold, restoring to it exactly does not
 * clear the alert (the predicate is `<=`). That is a real limitation of the
 * data, not something to paper over with an invented buffer: an item sitting
 * EXACTLY at its minimum yields a deficit of 0, and a suggestion of "buy 0" is
 * not a suggestion. Such a row falls back to
 * `purchaseRequired: true, suggestedQty: null` and manual quantity entry —
 * the same fallback used when no target exists at all. `manualEntryReason`
 * distinguishes the two cases.
 *
 * BASE UNITS
 * ----------
 * `currentStock`, `minimumStock` and therefore `suggestedQty` are all in the
 * item's consumption/base unit (contract §1 invariant 4). Items configured
 * with a purchase unit (koli) additionally get `suggestedPurchaseUnitQty` —
 * the suggestion rounded UP to whole purchase units — as a clearly separate,
 * clearly labelled convenience. `suggestedQty` itself is never rounded, so it
 * remains literally `max(0, target - current)`.
 */

/** The stock level a suggestion was measured against. */

export const TARGET_STOCK_SOURCES = ['MINIMUM_STOCK'] as const;
export type TargetStockSource = (typeof TARGET_STOCK_SOURCES)[number];

/** How critical the item is, for ordering and for the operator's triage. */
export const CRITICAL_STOCK_SEVERITIES = ['OUT_OF_STOCK', 'BELOW_MINIMUM', 'AT_MINIMUM'] as const;
export type CriticalStockSeverity = (typeof CRITICAL_STOCK_SEVERITIES)[number];

/** Which rule produced (or failed to produce) the quantity. */
export const SUGGESTION_BASES = ['TARGET_DEFICIT', 'MANUAL_ENTRY_REQUIRED'] as const;
export type SuggestionBasis = (typeof SUGGESTION_BASES)[number];

/** Why the operator must type the quantity themselves. */
export const MANUAL_ENTRY_REASONS = ['NO_TARGET_STOCK', 'TARGET_ALREADY_MET'] as const;
export type ManualEntryReason = (typeof MANUAL_ENTRY_REASONS)[number];

export type StockLevels = {
  /** Base/consumption unit, per contract §1 invariant 4. */
  currentStock: number;
  /** Base/consumption unit. `<= 0` means the site set no minimum. */
  minimumStock: number;
};

export type TargetStockResolution = {
  targetStock: number | null;
  source: TargetStockSource | null;
};

export type PurchaseSuggestion = {
  targetStock: number | null;
  targetStockSource: TargetStockSource | null;
  /** `max(0, targetStock - currentStock)`, or null when manual entry is required. */
  suggestedQty: number | null;
  /** Always true for a row this module emits — the item IS at/below its minimum. */
  purchaseRequired: true;
  basis: SuggestionBasis;
  manualEntryReason: ManualEntryReason | null;
};

function isUsableNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * The critical-stock predicate. Deliberately IDENTICAL to the one the Pro
 * dashboard's `criticalStockItemCount` KPI already uses
 * (routes/inventoryDashboard.ts: `"minimumStock" > 0 AND "currentStock" <=
 * "minimumStock"`), because this list is the drill-down BEHIND that card — a
 * card reading "7" that opens a list of 9 rows is a bug report waiting to
 * happen.
 *
 * Note this is stricter than `isLowStock` in routes/inventory.ts, which omits
 * the `minimumStock > 0` guard and therefore flags every zero-stock item that
 * has no minimum configured at all. That behaviour is NOT changed here; this
 * module simply does not offer to buy for an item whose site never declared
 * a minimum.
 */
export function isCriticalStock(levels: StockLevels): boolean {
  const { currentStock, minimumStock } = levels;
  if (!isUsableNumber(currentStock) || !isUsableNumber(minimumStock)) return false;
  return minimumStock > 0 && currentStock <= minimumStock;
}

export function classifySeverity(levels: StockLevels): CriticalStockSeverity {
  if (levels.currentStock <= 0) return 'OUT_OF_STOCK';
  if (levels.currentStock < levels.minimumStock) return 'BELOW_MINIMUM';
  return 'AT_MINIMUM';
}

/**
 * The single place that decides what "target stock" means. When a future
 * migration adds a real target column, ONLY this function changes — every
 * caller, every DTO field and every test above it keeps working.
 */
export function resolveTargetStock(levels: StockLevels): TargetStockResolution {
  const { minimumStock } = levels;
  if (!isUsableNumber(minimumStock) || minimumStock <= 0) {
    return { targetStock: null, source: null };
  }
  return { targetStock: minimumStock, source: 'MINIMUM_STOCK' };
}

/**
 * `suggestedQty = max(0, targetStock - currentStock)`, with the mandated
 * fallback when the model gives no actionable target.
 */
export function computeSuggestedQuantity(levels: StockLevels): PurchaseSuggestion {
  const { targetStock, source } = resolveTargetStock(levels);

  if (targetStock === null || source === null) {
    return {
      targetStock: null,
      targetStockSource: null,
      suggestedQty: null,
      purchaseRequired: true,
      basis: 'MANUAL_ENTRY_REQUIRED',
      manualEntryReason: 'NO_TARGET_STOCK',
    };
  }

  const currentStock = isUsableNumber(levels.currentStock) ? levels.currentStock : 0;
  const deficit = Math.max(0, Math.round((targetStock - currentStock) * 1e6) / 1e6) /* pure module: quantised to NUMERIC(20,6) without imports */;

  if (deficit <= 0) {
    // Reachable: an item sitting EXACTLY at its minimum is critical under the
    // `<=` predicate yet has zero deficit. "Buy 0" is not a suggestion.
    return {
      targetStock,
      targetStockSource: source,
      suggestedQty: null,
      purchaseRequired: true,
      basis: 'MANUAL_ENTRY_REQUIRED',
      manualEntryReason: 'TARGET_ALREADY_MET',
    };
  }

  return {
    targetStock,
    targetStockSource: source,
    suggestedQty: deficit,
    purchaseRequired: true,
    basis: 'TARGET_DEFICIT',
    manualEntryReason: null,
  };
}

/**
 * Whole purchase units (koli) covering `suggestedQty` base units. Returned
 * SEPARATELY from `suggestedQty` so the mandated formula stays untouched and
 * the rounding is visible rather than baked in. Null when the item has no
 * usable purchase-unit conversion, or when there is no quantity to convert.
 */
export function suggestedPurchaseUnitQuantity(
  suggestedQty: number | null,
  conversionFactor: number | null | undefined,
): number | null {
  if (suggestedQty === null || !isUsableNumber(suggestedQty) || suggestedQty <= 0) return null;
  if (!isUsableNumber(conversionFactor) || conversionFactor <= 0) return null;
  return Math.ceil(suggestedQty / conversionFactor);
}

/**
 * What the US-05.4 purchasing flow will REQUIRE on the invoice line for this
 * item once the draft is approved (services/inventory/purchasing.ts:
 * `trackingType === 'LOT'` needs `batchLotNo`, `'SERIALIZED'` needs
 * `serialNo`). Surfaced read-only so the drill-down can warn the operator up
 * front. This module never relaxes or pre-satisfies those rules — the draft it
 * leads into is validated by the existing approval path, unchanged.
 */
export function purchaseLineRequirements(trackingType: string | null | undefined): {
  requiresLotNo: boolean;
  requiresSerialNo: boolean;
} {
  return {
    requiresLotNo: trackingType === 'LOT',
    requiresSerialNo: trackingType === 'SERIALIZED',
  };
}
