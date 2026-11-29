/**
 * inventoryItemShared.ts — EPIC-05-UX-CONV-002.
 *
 * The inventory-item vocabulary that pages/Inventory.tsx used to own
 * privately: the item shape, the picklists, the badge palettes, and the
 * backend-error-code -> i18n-key map.
 *
 * It moved here because the Pro dashboard's "Yeni Stok Kalemi" quick action
 * now opens the SAME item form IN PLACE (see InventoryItemFormModal.tsx and
 * the routing-fix note in ProDashboard.tsx) rather than navigating to
 * /inventory to open it there. Two surfaces rendering the same form must
 * share ONE definition of what a category is and how a refusal reads, or the
 * dashboard and the stock page drift into offering different options and
 * showing different error text for the same 400.
 *
 * No behaviour is changed by the move — every value below is verbatim what
 * pages/Inventory.tsx already used.
 */

import type { InventoryUnitLite } from '../../pages/inventoryUnitHelpers';
import { getLocalizedErrorMessage } from '../../utils/errors';

/** US-05.1 default expiry warning threshold — mirrors batchService.ts. */
export const EXPIRY_WARNING_WITHIN_DAYS = 60;

export const CATEGORY_KEYS = ['implant', 'prosthetic', 'consumable', 'medication', 'equipment', 'other'] as const;

export const UNIT_KEYS = ['piece', 'box', 'ml', 'gram', 'vial', 'set'] as const;

export const TRANSACTION_TYPES = ['in', 'out', 'adjustment'] as const;

export const REASON_KEYS = ['purchase', 'usage', 'treatment_use', 'adjustment', 'wastage', 'return'] as const;

/**
 * The canonical tracking modes, mirroring
 * server/src/services/inventory/trackingType.ts#INVENTORY_TRACKING_TYPES.
 * The backend re-validates every value; this list only decides what the
 * form OFFERS.
 */
export const TRACKING_TYPE_KEYS = ['QUANTITY', 'LOT', 'SERIALIZED'] as const;

export const CATEGORY_COLORS: Record<string, string> = {
  implant: 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200',
  prosthetic: 'bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-200',
  consumable: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200',
  medication: 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200',
  equipment: 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-200',
  other: 'bg-slate-100 text-slate-700 dark:bg-slate-700 dark:text-slate-200',
};

export const TX_COLORS: Record<string, string> = {
  in: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200',
  out: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
  adjustment: 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200',
};

// Maps backend error `code` values (see server/src/routes/inventory.ts and
// inventoryUnits.ts) to translation keys, so the same validation failure
// reads correctly in tr/en/fr/de regardless of the raw backend message.
export const ERROR_CODE_KEYS: Record<string, string> = {
  INVENTORY_UNIT_INACTIVE: 'inventory:errors.unitInactive',
  // EPIC-05-UX-CONV-001 — a Pasif (inactive) product takes no new stock.
  INVENTORY_ITEM_INACTIVE: 'inventory:errors.itemInactive',
  INVENTORY_ITEM_ACTIVE_INVALID: 'inventory:productStatus.changeFailed',
  INVENTORY_UNIT_NOT_ASSIGNED: 'inventory:errors.unitNotAssigned',
  INVENTORY_UNIT_CROSS_CLINIC: 'inventory:errors.unitCrossClinic',
  INVENTORY_CONVERSION_FACTOR_MISSING: 'inventory:errors.conversionFactorMissing',
  INVENTORY_CONVERSION_FACTOR_INVALID: 'inventory:errors.conversionFactorInvalid',
  INVENTORY_CONVERSION_FACTOR_LOCKED: 'inventory:errors.conversionFactorLocked',
  INVENTORY_UNIT_CONFIG_INCOMPLETE: 'inventory:errors.unitConfigIncomplete',
  INVENTORY_ADJUSTMENT_UNIT_UNSUPPORTED: 'inventory:errors.adjustmentUnitUnsupported',
  INVENTORY_UNIT_FIELDS_REQUIRED: 'inventory:errors.unitFieldsRequired',
  INVENTORY_UNIT_DUPLICATE: 'inventory:errors.unitDuplicate',
  INVENTORY_UNIT_CLINIC_MISMATCH: 'inventory:errors.unitClinicMismatch',
  // F3-I18N-ERR-MSG-007 — core item / unit / movement refusals.
  INVENTORY_ITEM_NOT_FOUND: 'inventory:errors.itemNotFound',
  INVENTORY_UNIT_NOT_FOUND: 'inventory:errors.unitNotFound',
  INVENTORY_PERMISSION_DENIED: 'inventory:errors.permissionDenied',
  INVENTORY_ITEM_FIELDS_REQUIRED: 'inventory:errors.itemFieldsRequired',
  INVENTORY_TRANSACTION_FIELDS_REQUIRED: 'inventory:transaction.errors.fieldsRequired',
  INVENTORY_TRANSACTION_TYPE_INVALID: 'inventory:transaction.errors.typeInvalid',
  INVENTORY_TRANSACTION_TYPE_PERMISSION_DENIED: 'inventory:transaction.errors.typePermissionDenied',
  TREATMENT_CASE_NOT_FOUND: 'errors:TREATMENT_CASE_NOT_FOUND',
  INVENTORY_INSUFFICIENT_STOCK: 'inventory:transaction.errors.insufficientStockGeneric',
  // EPIC-05-LOT-MOVEMENT-UX-001 — TransactionModal now avoids this refusal by
  // construction (Giriş on a tracked item receives a new lot instead; a
  // raising Düzeltme is blocked client-side), but it stays mapped as
  // defense-in-depth for any caller that bypasses the form, so the raw
  // backend string (server/src/routes/inventory.ts's TrackedItemGenericMovementError)
  // never reaches the UI untranslated.
  INVENTORY_TRACKED_ITEM_REQUIRES_BATCH_MOVEMENT: 'inventory:transaction.errors.trackedItemRequiresBatchMovement',
  MODULE_NOT_ENTITLED: 'inventory:errors.moduleNotEntitled',
  INVENTORY_TRANSACTION_UNIT_REQUIRED: 'inventory:errors.transactionUnitRequired',
  INVENTORY_CONSUMPTION_UNIT_LOCKED: 'inventory:errors.consumptionUnitLocked',
  INVENTORY_QUANTITY_INVALID: 'inventory:transaction.errors.quantityPositive',
  // EPIC-05-TRACE-UNIT-001 — the tracking-mode write path.
  INVENTORY_TRACKING_TYPE_INVALID: 'inventory:errors.trackingTypeInvalid',
  INVENTORY_TRACKING_TYPE_TRANSITION_BLOCKED: 'inventory:errors.trackingTypeTransitionBlocked',
  INVENTORY_TRACKING_TYPE_OPENING_STOCK_UNSUPPORTED: 'inventory:errors.trackingTypeOpeningStockUnsupported',
  // EPIC-05-TRACE-UNIT-001-R6 — manual OUT / negative adjustment bound to
  // exact physical identities. Every refusal fires before any write.
  INVENTORY_OUT_SELECTION_MISMATCH: 'inventory:transaction.source.errors.selectionMismatch',
  INVENTORY_OUT_SELECTION_DUPLICATE: 'inventory:transaction.source.errors.selectionDuplicate',
  INVENTORY_OUT_SELECTION_INVALID: 'inventory:transaction.source.errors.selectionInvalid',
  INVENTORY_OUT_UNLABELED_QUANTITY_INVALID: 'inventory:transaction.source.errors.unlabeledInvalid',
  INVENTORY_OUT_UNLABELED_INSUFFICIENT: 'inventory:transaction.source.errors.unlabeledInsufficient',
  INVENTORY_OUT_UNIT_WRONG_ITEM: 'inventory:transaction.source.errors.unitWrongItem',
  INVENTORY_OUT_UNIT_NOT_ACTIVE: 'inventory:transaction.source.errors.unitNotActive',
  INVENTORY_OUT_UNIT_NOT_IN_WAREHOUSE: 'inventory:transaction.source.errors.unitNotInWarehouse',
  INVENTORY_OUT_UNIT_NOT_PHYSICAL_IDENTITY: 'inventory:transaction.source.errors.unitNotPhysicalIdentity',
  INVENTORY_OUT_REASON_UNSUPPORTED: 'inventory:transaction.source.errors.reasonUnsupported',
  INVENTORY_OUT_SOURCE_PERMISSION_DENIED: 'inventory:transaction.source.errors.permissionDenied',
  INVENTORY_OUT_MIXED_BATCHES: 'inventory:transaction.source.errors.mixedBatches',
  INVENTORY_SOURCE_SELECTION_NOT_APPLICABLE: 'inventory:transaction.source.errors.selectionNotApplicable',
  INVENTORY_REQUEST_ID_CONFLICT: 'inventory:transaction.source.errors.requestConflict',
  CUSTODY_RECORD_NOT_FOUND: 'inventory:transaction.source.errors.unitNotFound',
  STOCK_ASSIGNMENT_REQUIRES_BATCH: 'inventory:transaction.source.errors.batchRequired',
  SERIALIZED_BATCH_NOT_A_SINGLE_UNIT: 'inventory:transaction.source.errors.serializedWhole',
  INVENTORY_BATCH_EXPIRED: 'inventory:transaction.source.errors.batchExpired',
  // EPIC-05-GS1-UDI-001-R5 — the create-from-unknown-GTIN path can hit either
  // refusal (a mistyped/re-normalized GTIN, or a race against another user
  // mapping/creating the same GTIN between scan and save). Reuses the exact
  // i18n keys the GS1 mapping/receive modals already show for the same codes
  // (gs1Scan.ts#gs1ErrorMessageKey) rather than duplicating the copy.
  INVENTORY_GTIN_INVALID: 'inventory:scan.gs1.errors.invalidGtin',
  INVENTORY_GTIN_ALREADY_MAPPED: 'inventory:scan.gs1.errors.gtinAlreadyMapped',
  // EPIC-05-GS1-UDI-002 — the item form can now create a tracked item together
  // with its opening batch, so every refusal the batch-receipt path could
  // already return is reachable from THIS form too. The client validates the
  // same rules first (openingStockTraceability.ts), so these fire only when
  // the two disagree — a race, a stale tab, or a caller bypassing the form —
  // which is exactly when a raw Turkish server string would otherwise reach a
  // non-Turkish operator. The three batch codes reuse the keys the GS1
  // receive modal already shows for them (gs1Scan.ts#gs1ErrorMessageKey)
  // rather than duplicating the copy; the two openingBatch codes are specific
  // to this form and have their own.
  INVENTORY_BATCH_LOT_DATA_REQUIRED: 'inventory:scan.gs1.errors.lotDataRequired',
  INVENTORY_BATCH_SERIAL_DATA_REQUIRED: 'inventory:scan.gs1.errors.serialDataRequired',
  INVENTORY_BATCH_SERIALIZED_QUANTITY_INVALID: 'inventory:scan.gs1.errors.serializedQuantityInvalid',
  INVENTORY_OPENING_BATCH_TRACKING_TYPE_INVALID:
    'inventory:itemForm.openingStock.errors.openingBatchTrackingTypeInvalid',
  INVENTORY_OPENING_BATCH_TRACEABILITY_INVALID:
    'inventory:itemForm.openingStock.errors.openingBatchTraceabilityInvalid',
  // EPIC-05-INV-PROC-CONSISTENCY-001 (controller review round 3, P0 #2) — a
  // purchase-invoice line's lot/serial/date data failed the same canonical
  // traceability contract the opening-batch refusal above already surfaces.
  // The client validates the same manufacture/expiry ordering first
  // (purchaseInvoiceLines.ts), so this fires only when the two disagree — a
  // direct API caller, a stale tab, or a value the client-side check does not
  // itself cover (an unparseable date, an over-length lot/serial).
  PURCHASE_INVOICE_LINE_TRACEABILITY_INVALID: 'inventory:purchaseInvoices.errors.traceabilityInvalid',
};

export function translateApiError(err: any, t: (key: string, opts?: any) => string, fallbackKey: string): string {
  const code = err?.response?.data?.code as string | undefined;
  if (code && ERROR_CODE_KEYS[code]) return t(ERROR_CODE_KEYS[code]);
  return getLocalizedErrorMessage(err, t(fallbackKey));
}

export interface InventoryItem {
  id: string;
  /**
   * EPIC-05-TRACE-UNIT-001-R6-R2 — always present on the wire (a raw
   * `InventoryItem.clinicId` spread from every GET /inventory,
   * /inventory/:id and /inventory/alerts response; routes/inventory.ts never
   * strips it). Required here — not merely typed as present — so the
   * verb-specific permission predicates (`canRecordInventoryStockIn/StockOut`,
   * `canAdjustInventoryStock`) always have the item's OWN clinic to resolve
   * the actor's per-clinic effective role against, matching exactly what the
   * backend authorizes against (`itemForAuth.clinicId`, never the page's
   * "selected clinic" filter).
   */
  clinicId: string;
  name: string;
  category: string;
  unit: string;
  currentStock: number;
  minimumStock: number;
  unitCost?: number | null;
  supplier?: string | null;
  barcode?: string | null;
  /**
   * EPIC-05-GS1-UDI-001 — canonical GTIN-14 product identity, when one has
   * been mapped. Distinct from `barcode` above, which stays the legacy
   * free-text column.
   */
  gtin?: string | null;
  notes?: string | null;
  isActive: boolean;
  isLowStock: boolean;
  /**
   * EPIC-05-UX-CONV-001 (production follow-up), GAP 2: `currentStock` minus
   * whatever is currently held outside the warehouse via custody (staff/
   * practitioner/in-transit/pending-return). A presentation-only aggregate —
   * equals `currentStock` exactly for any item never custody-transferred, or
   * for a clinic that never enabled the Pro inventory module. Never used for
   * low-stock/reorder — see stockAvailability.ts's own header for why.
   */
  warehouseAvailableStock: number;
  createdAt: string;
  updatedAt: string;
  purchaseUnitId?: string | null;
  purchaseUnit?: InventoryUnitLite | null;
  consumptionUnitId?: string | null;
  consumptionUnit?: InventoryUnitLite | null;
  conversionFactor?: number | null;
  /**
   * EPIC-05-TRACE-UNIT-001 — how physical units of this item are tracked.
   * Optional on the wire only because a response predating this field would
   * omit it; the column itself is NOT NULL with a 'QUANTITY' default.
   */
  trackingType?: 'QUANTITY' | 'LOT' | 'SERIALIZED';
}

// Renders an item's consumption unit (preferred, when configured) or falls
// back to the legacy free-text `unit` field — never both.
export function itemUnitLabel(item: InventoryItem, t: (key: string, opts?: any) => string): string {
  if (item.consumptionUnit) {
    return item.consumptionUnit.isActive
      ? item.consumptionUnit.abbreviation
      : `${item.consumptionUnit.abbreviation}${t('inventory:unitConversion.inactiveSuffix')}`;
  }
  return t(`inventory:units.${item.unit}`, { defaultValue: item.unit });
}
