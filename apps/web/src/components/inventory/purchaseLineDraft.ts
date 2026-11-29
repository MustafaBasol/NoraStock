/**
 * purchaseLineDraft.ts — EPIC-05-UX-CONV-001 (user-test remediation).
 *
 * The ONE editable-line shape and the ONE wire mapping shared by every
 * purchase-invoice surface: the "Yeni Alış Faturası" form, and the draft
 * invoice's line dialog. No React, no API client.
 *
 * WHY THIS EXISTS. The create form kept its lines as text-input state
 * (`LineDraft`) while the draft page kept a second, number-typed shape
 * (`PurchaseInvoiceLineDto`) and built its own PUT payload. That second
 * payload silently omitted `unitId` and `serialNumbers`, and because
 * `PUT /purchase-invoices/:id` replaces the line set wholesale, a Save from
 * the draft page dropped both — an un-approvable draft
 * (INVENTORY_TRANSACTION_UNIT_REQUIRED) for a unit-configured item. Both
 * surfaces now go through `lineDraftToPayload`, so a line means the same
 * thing wherever it is edited, and the money maths stays in
 * purchaseInvoiceLines.ts (never re-implemented here).
 */

import type { InventoryUnitLite } from '../../pages/inventoryUnitHelpers';
import type { PurchaseInvoiceLineDto } from './inventoryApiTypes';
import {
  DEFAULT_LINE_QUANTITY,
  DEFAULT_VAT_RATE,
  parseLineNumber,
  type PurchaseLineTrackingType,
} from './purchaseInvoiceLines';

/** The item metadata a line needs, as returned by GET /inventory (and /inventory/:id). */
export interface PurchaseLineItemMeta {
  id: string;
  name: string;
  barcode?: string | null;
  trackingType?: PurchaseLineTrackingType;
  purchaseUnitId?: string | null;
  purchaseUnit?: InventoryUnitLite | null;
  consumptionUnitId?: string | null;
  consumptionUnit?: InventoryUnitLite | null;
}

export interface PurchaseLineDraft {
  /** Stable React key. Never sent; line identity on the wire is positional. */
  key: string;
  inventoryItemId: string;
  itemName: string;
  trackingType: PurchaseLineTrackingType;
  unitId: string;
  quantity: string;
  unitPrice: string;
  /** Fraction (0.20 = %20). See purchaseInvoiceLines.ts#PURCHASE_INVOICE_VAT_RATES. */
  vatRate: number;
  /** True while `unitPrice` still holds an auto-filled value the user has not touched. */
  priceIsSuggested: boolean;
  /** Invoice the suggested price came from, shown as its provenance. */
  priceSourceLabel: string | null;
  batchLotNo: string;
  expiryDate: string;
  /** GS1 AI (11), carried the same way expiryDate is. */
  manufactureDate: string;
  serialNumbers: string[];
}

let lineSeq = 0;

export function emptyPurchaseLine(): PurchaseLineDraft {
  lineSeq += 1;
  return {
    key: `line-${lineSeq}`,
    inventoryItemId: '',
    itemName: '',
    trackingType: 'QUANTITY',
    unitId: '',
    quantity: DEFAULT_LINE_QUANTITY,
    unitPrice: '',
    vatRate: DEFAULT_VAT_RATE,
    priceIsSuggested: false,
    priceSourceLabel: null,
    batchLotNo: '',
    expiryDate: '',
    manufactureDate: '',
    serialNumbers: [],
  };
}

/**
 * GET /purchase-invoices/:id returns dates as full ISO datetimes; a native
 * `<input type="date">` silently rejects that and renders empty.
 */
function dateInputValue(value?: string | null): string {
  return value ? value.slice(0, 10) : '';
}

/**
 * A persisted line, as an editable draft. Nothing is normalised away: a
 * historical VAT rate outside the current canonical set is carried verbatim
 * (vatRateOptionsFor() then offers it), and the persisted numbers become the
 * text the operator will see in the inputs.
 */
export function lineDraftFromDto(dto: PurchaseInvoiceLineDto): PurchaseLineDraft {
  const persistedSerials = Array.isArray(dto.serialNumbers) ? dto.serialNumbers : [];
  return {
    ...emptyPurchaseLine(),
    inventoryItemId: dto.inventoryItemId,
    itemName: dto.inventoryItem?.name ?? '',
    trackingType: ((dto.inventoryItem?.trackingType as PurchaseLineTrackingType | undefined) ?? 'QUANTITY'),
    unitId: dto.unitId ?? '',
    quantity: String(dto.quantity),
    unitPrice: String(dto.unitPrice),
    vatRate: dto.vatRate ?? 0,
    batchLotNo: dto.batchLotNo ?? '',
    expiryDate: dateInputValue(dto.expiryDate),
    manufactureDate: dateInputValue(dto.manufactureDate),
    // Legacy single-serial lines (written before per-unit slots existed) surface
    // as a one-entry slot list so the value is neither hidden nor lost on save.
    serialNumbers: persistedSerials.length > 0 ? [...persistedSerials] : dto.serialNo ? [dto.serialNo] : [],
  };
}

/**
 * The wire shape of one line — identical for POST and PUT.
 *
 * Sent only when the item's tracking type actually needs them, so a QUANTITY
 * line posts exactly the body it always did. `unitId` is always carried when
 * set: PUT replaces the line set wholesale, so leaving it out would erase it.
 */
export function lineDraftToPayload(line: PurchaseLineDraft): Record<string, unknown> {
  return {
    inventoryItemId: line.inventoryItemId,
    quantity: parseLineNumber(line.quantity),
    unitPrice: parseLineNumber(line.unitPrice),
    vatRate: line.vatRate,
    ...(line.unitId ? { unitId: line.unitId } : {}),
    ...(line.trackingType === 'LOT' && line.batchLotNo.trim() ? { batchLotNo: line.batchLotNo.trim() } : {}),
    ...(line.trackingType === 'LOT' && line.expiryDate ? { expiryDate: line.expiryDate } : {}),
    ...(line.trackingType === 'LOT' && line.manufactureDate ? { manufactureDate: line.manufactureDate } : {}),
    // Trimmed, empty entries preserved: an empty slot is a deliberate
    // "this unit has no manufacturer serial", NOT a missing value.
    ...(line.trackingType === 'SERIALIZED' && line.serialNumbers.length > 0
      ? { serialNumbers: line.serialNumbers.map((v) => v.trim()) }
      : {}),
  };
}

/** Unit options a line may be entered in: purchase unit first, then consumption unit. */
export function unitChoicesForMeta(meta: PurchaseLineItemMeta | undefined): InventoryUnitLite[] {
  if (!meta) return [];
  const choices: InventoryUnitLite[] = [];
  if (meta.purchaseUnit) choices.push(meta.purchaseUnit);
  if (meta.consumptionUnit && meta.consumptionUnit.id !== meta.purchaseUnit?.id) choices.push(meta.consumptionUnit);
  return choices;
}
