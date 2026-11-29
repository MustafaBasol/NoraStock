/**
 * inventoryReceiveBatch.ts — EPIC-05-LOT-MOVEMENT-UX-001.
 *
 * Pure helper for the "Giriş" (stock-in) branch of the movement modal
 * (pages/Inventory.tsx#TransactionModal) when the item is LOT- or
 * SERIALIZED-tracked. No React, no i18n `t()` calls, no network — same
 * discipline as openingStockTraceability.ts, which this module deliberately
 * reuses `openingStockFields()` from rather than re-deriving which fields a
 * tracking mode requires.
 *
 * ── WHY ENTRY NEEDS A DIFFERENT REQUEST THAN OUT/CORRECTION ──────────────
 * The generic `POST /inventory/:id/transactions` route refuses ANY movement
 * on a non-QUANTITY item unless it is an 'out' carrying an explicit physical
 * source (server/src/routes/inventory.ts, TrackedItemGenericMovementError) —
 * there is no way to name a NEW lot through it. Receiving new stock into a
 * tracked item's first (or a later) lot is the pre-existing
 * `POST /inventory/items/:itemId/batches` command (routes/inventoryBatches.ts,
 * the same one `openingBatch` on create and Gs1ReceiveModal already use) —
 * this module builds exactly that payload from the modal's own quantity field
 * plus the lot/serial identity fields it renders only for this case. No new
 * backend contract, no second lot architecture.
 */

import { openingStockFields, type OpeningTrackingType } from './openingStockTraceability';

export interface ReceiveBatchFormValues {
  lotNumber: string;
  manufactureDate: string;
  expiryDate: string;
  serialNumber: string;
  unitCost: string;
  notes: string;
  /**
   * EPIC-05-LOT-MOVEMENT-UX-001 controller review round 1 — a tracked
   * Giriş is a purchase receipt unless the operator says otherwise;
   * 'return' is the only other reason routes/inventoryBatches.ts accepts
   * (RECEIVE_BATCH_REASONS). Mirrors the non-tracked Giriş reasonOptions.
   */
  reason: 'purchase' | 'return';
}

export const EMPTY_RECEIVE_BATCH_FORM: ReceiveBatchFormValues = {
  lotNumber: '',
  manufactureDate: '',
  expiryDate: '',
  serialNumber: '',
  unitCost: '',
  notes: '',
  reason: 'purchase',
};

// Reuses the exact refusal keys openingStockTraceability.ts already defines
// and the create form already shows for the identical validation rules —
// one set of copy for "a lot needs these fields", not two.
export type ReceiveBatchErrorKey =
  | 'inventory:itemForm.openingStock.errors.quantityInvalid'
  | 'inventory:itemForm.openingStock.errors.serializedQuantityMustBeOne'
  | 'inventory:itemForm.openingStock.errors.lotRequired'
  | 'inventory:itemForm.openingStock.errors.expiryRequired'
  | 'inventory:itemForm.openingStock.errors.serialRequired'
  | 'inventory:itemForm.openingStock.errors.dateFormat'
  | 'inventory:itemForm.openingStock.errors.expiryBeforeManufacture';

/** Body for POST /inventory/items/:itemId/batches (routes/inventoryBatches.ts). */
export interface ReceiveBatchPayload {
  quantity: number;
  lotNo?: string;
  manufactureDate?: string;
  expiryDate?: string;
  serialNo?: string;
  unitCost?: number;
  notes?: string;
  requestId: string;
  reason: 'purchase' | 'return';
}

/** ISO calendar day, and nothing else — mirrors the server's own refusal. */
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Turns the modal's quantity + this module's lot/serial fields into the
 * batch-receipt request body, or into the first refusal reason.
 *
 * `requestId` is minted by the caller ONCE per modal instance (mirroring the
 * existing R6 manual-movement idempotency key) and reused across retries, so
 * a timed-out-but-committed receive is answered by replay, never double-received.
 */
export function buildReceiveBatchPayload(
  trackingType: OpeningTrackingType,
  quantity: number,
  values: ReceiveBatchFormValues,
  requestId: string,
): { payload: ReceiveBatchPayload } | { error: ReceiveBatchErrorKey } {
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return { error: 'inventory:itemForm.openingStock.errors.quantityInvalid' };
  }

  const fields = openingStockFields(trackingType);
  if (fields.quantityFixedToOne && quantity !== 1) {
    return { error: 'inventory:itemForm.openingStock.errors.serializedQuantityMustBeOne' };
  }

  const lotNumber = values.lotNumber.trim();
  const serialNumber = values.serialNumber.trim();
  const manufactureDate = values.manufactureDate.trim();
  const expiryDate = values.expiryDate.trim();

  if (fields.lotRequired && !lotNumber) {
    return { error: 'inventory:itemForm.openingStock.errors.lotRequired' };
  }
  if (fields.expiryRequired && !expiryDate) {
    return { error: 'inventory:itemForm.openingStock.errors.expiryRequired' };
  }
  if (fields.serialRequired && !serialNumber) {
    return { error: 'inventory:itemForm.openingStock.errors.serialRequired' };
  }
  for (const date of [manufactureDate, expiryDate]) {
    if (date && !ISO_DAY.test(date)) {
      return { error: 'inventory:itemForm.openingStock.errors.dateFormat' };
    }
  }
  if (manufactureDate && expiryDate && expiryDate < manufactureDate) {
    return { error: 'inventory:itemForm.openingStock.errors.expiryBeforeManufacture' };
  }

  const unitCostTrimmed = values.unitCost.trim();
  const notesTrimmed = values.notes.trim();

  return {
    payload: {
      quantity,
      ...(fields.lotNumber && lotNumber ? { lotNo: lotNumber } : {}),
      ...(fields.manufactureDate && manufactureDate ? { manufactureDate } : {}),
      ...(fields.expiryDate && expiryDate ? { expiryDate } : {}),
      ...(fields.serialNumber && serialNumber ? { serialNo: serialNumber } : {}),
      ...(unitCostTrimmed ? { unitCost: Number(unitCostTrimmed) } : {}),
      ...(notesTrimmed ? { notes: notesTrimmed } : {}),
      requestId,
      reason: values.reason === 'return' ? 'return' : 'purchase',
    },
  };
}

export type { OpeningTrackingType };
