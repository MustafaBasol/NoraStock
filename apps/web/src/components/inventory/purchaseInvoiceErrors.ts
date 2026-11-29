/**
 * purchaseInvoiceErrors.ts — EPIC-05-INV-PROC-CONSISTENCY-001 (Group E).
 *
 * PurchaseInvoiceDetail.tsx's save/approve/cancel handlers used to render
 * `err.response.data.error` verbatim — the backend's raw English diagnostic
 * (e.g. "Line 3fae... is for a LOT-tracked item and must carry a lot number
 * to be approved"), shown even when the UI language is Turkish. The backend
 * already answers with BOTH that message and a stable `code`
 * (server/src/routes/purchaseInvoices.ts#handlePurchasingError) — this module
 * is the missing code -> i18n-key lookup, same shape as this file's sibling
 * `labelPrinting.ts#LABEL_ERROR_KEYS`/`labelErrorMessageKey`, already used
 * elsewhere in PurchaseInvoiceDetail.tsx for label printing.
 *
 * Never widen this into weakening the backend's fail-closed approval check —
 * it only translates an already-correct refusal into a safe, localized
 * message.
 */

import { translateApiError } from './inventoryItemShared';

export const PURCHASE_INVOICE_ERROR_KEYS: Record<string, string> = {
  PURCHASE_INVOICE_NOT_FOUND: 'inventory:purchaseInvoices.errors.notFound',
  PURCHASE_INVOICE_EMPTY: 'inventory:purchaseInvoices.errors.lineRequired',
  PURCHASE_INVOICE_NOT_DRAFT: 'inventory:purchaseInvoices.errors.notDraft',
  PURCHASE_INVOICE_ALREADY_CANCELLED: 'inventory:purchaseInvoices.errors.alreadyCancelled',
  PURCHASE_INVOICE_CROSS_CLINIC_REFERENCE: 'inventory:purchaseInvoices.errors.referenceInvalid',
  PURCHASE_INVOICE_LOT_NUMBER_REQUIRED: 'inventory:purchaseInvoices.errors.lotNumberRequiredApproval',
  PURCHASE_INVOICE_SERIAL_NUMBER_REQUIRED: 'inventory:purchaseInvoices.errors.serialNumberRequiredApproval',
  PURCHASE_INVOICE_CANCELLATION_STOCK_SHORTFALL: 'inventory:purchaseInvoices.errors.cancellationStockShortfall',
  PURCHASE_INVOICE_CANCEL_REASON_REQUIRED: 'inventory:purchaseInvoices.errors.cancelReasonRequired',
  // Service-owned codes (purchasing.ts / locationService.ts) keep their precise
  // identity; the location-not-found and precision copy is shared with the
  // custody/locations surfaces rather than duplicated here.
  INVENTORY_QUANTITY_PRECISION_INVALID: 'inventory:custody.errors.quantityPrecisionInvalid',
  LOCATION_NOT_FOUND: 'inventory:warehouseLocations.errors.locationNotFound',
  LOCATION_INACTIVE: 'inventory:purchaseInvoices.errors.locationInactive',
  // EPIC-05-INV-PROC-CONSISTENCY-001 (controller review round 3, P0 #2) —
  // routes/purchaseInvoices.ts#parseLines's own shape/traceability refusals,
  // reachable from THIS screen's saveDraft() (PUT .../:id) exactly as they
  // are from the create modal.
  PURCHASE_INVOICE_LINE_INVALID: 'inventory:purchaseInvoices.errors.lineInvalid',
  PURCHASE_INVOICE_LINE_TRACEABILITY_INVALID: 'inventory:purchaseInvoices.errors.traceabilityInvalid',
  // EPIC-05-UX-CONV-001 — a Pasif (inactive) product on a NEW line, or on a draft being approved.
  PURCHASE_INVOICE_ITEM_INACTIVE: 'inventory:purchaseInvoices.errors.itemInactive',
  // F3-I18N-ERR-MSG-008 — route-level create/update refusals and the pure
  // serialized-unit planner codes that approval surfaces unchanged.
  PURCHASE_INVOICE_FIELDS_REQUIRED: 'inventory:purchaseInvoices.errors.fieldsRequired',
  PURCHASE_INVOICE_NUMBER_DUPLICATE: 'inventory:purchaseInvoices.errors.numberDuplicate',
  PURCHASE_INVOICE_SUPPLIER_CROSS_CLINIC: 'inventory:purchaseInvoices.errors.referenceInvalid',
  PURCHASE_INVOICE_ITEM_CROSS_CLINIC: 'inventory:purchaseInvoices.errors.referenceInvalid',
  PURCHASE_INVOICE_DOCUMENT_KEY_INVALID: 'inventory:purchaseInvoices.errors.documentInvalid',
  SERIALIZED_QUANTITY_NOT_WHOLE_UNITS: 'inventory:purchaseInvoices.errors.serializedWholeUnits',
  SERIALIZED_SERIAL_COUNT_MISMATCH: 'inventory:purchaseInvoices.errors.serialCountMismatch',
  SERIALIZED_SERIAL_DUPLICATE: 'inventory:purchaseInvoices.errors.serialDuplicate',
};

interface PurchaseInvoiceErrorPayload {
  code?: string;
  expected?: number;
  received?: number;
  duplicate?: string;
  lineId?: string;
  /** parseLines's own refusals name a 0-based INDEX, not a persisted line id. */
  lineIndex?: number;
}

function payload(err: any): PurchaseInvoiceErrorPayload {
  return err?.response?.data ?? {};
}

/** The i18n key for whatever went wrong, never a raw code or raw server message. */
export function purchaseInvoiceErrorMessageKey(err: any): string {
  const code = payload(err).code;
  return code && PURCHASE_INVOICE_ERROR_KEYS[code] ? PURCHASE_INVOICE_ERROR_KEYS[code] : 'inventory:purchaseInvoices.errors.generic';
}

/** The line the refusal is about, when the backend named one (see purchasing.ts's *RequiredError.lineId). */
export function purchaseInvoiceErrorLineId(err: any): string | undefined {
  return payload(err).lineId;
}

/**
 * The 0-based line INDEX a parseLines refusal named, when it named one.
 * Distinct from `purchaseInvoiceErrorLineId` above: parseLines runs before
 * any `PurchaseInvoiceItem` row exists (or, on an edit, before the wholesale
 * replace commits), so it can only point at a position in the submitted
 * array — the caller resolves that back to a rendered line's stable id.
 */
export function purchaseInvoiceErrorLineIndex(err: any): number | undefined {
  return payload(err).lineIndex;
}

/**
 * Interpolation values for the messages that carry them. Only the serialized
 * planner's own counts / duplicate serial (the operator's own input) are read;
 * nothing else from the payload ever reaches the copy.
 */
export function purchaseInvoiceErrorParams(err: any): { expected?: number; received?: number; serial?: string } {
  const { expected, received, duplicate } = payload(err);
  return {
    ...(typeof expected === 'number' && { expected }),
    ...(typeof received === 'number' && { received }),
    ...(typeof duplicate === 'string' && { serial: duplicate }),
  };
}

/**
 * Localized message for a Purchase Invoice request failure: a known Purchase
 * Invoice code wins; anything else goes through the shared resolver, which
 * never surfaces raw backend prose (unknown/uncoded -> localized fallback).
 */
export function translatePurchaseInvoiceError(
  err: any,
  t: (key: string, opts?: any) => string,
  fallbackKey: string,
): string {
  const code = payload(err).code;
  if (code && PURCHASE_INVOICE_ERROR_KEYS[code]) return t(PURCHASE_INVOICE_ERROR_KEYS[code], purchaseInvoiceErrorParams(err));
  return translateApiError(err, t, fallbackKey);
}
