/**
 * labelPrinting.ts — EPIC-05-TRACE-UNIT-001-R1, one-click identity in R4.
 *
 * The ONE client-side path from "these parcels" to "a sheet of labels on
 * screen". Three surfaces now offer label printing — the custody board, the
 * approved purchase invoice, and the Stok & Tedarik Pro overview — and all
 * three call this, which calls the one canonical endpoint
 * (POST /api/inventory/custody/labels).
 *
 * ── WHY THIS IS A MODULE AND NOT A COPY IN EACH SCREEN ───────────────────
 * A second label path is how a second identifier model gets born. Extracting
 * the blob handling makes it structurally true that every print in the app
 * goes through the same request, so there is exactly one place where the
 * question "what is on the label" is answered, and it is the server's.
 *
 * ── WHAT R4 CHANGED, AND WHAT IT KEPT ────────────────────────────────────
 * Through R3 this path was a pure read: printing created nothing, ever, and
 * callers deliberately did not reload afterwards. Production showed the cost
 * of that purity — an operator with thirty boxes of a QUANTITY-tracked
 * product got ONE sticker, because the thirty physical identities the sheet
 * described did not exist and the separate verb that would have created them
 * was neither offered for their product nor discoverable.
 *
 * So the FIRST print of an aggregate now brings those identities into
 * existence, server-side, inside the one print request. This module still
 * mints nothing: it sends ids and a command key and receives PDF bytes. The
 * invariant that protects the operator is unchanged and is now the whole
 * contract —
 *
 *   EVERY LABEL CARRIES AN ALREADY-PERSISTED CODE, AND REPRINTING A
 *   SELECTION RENDERS THE SAME CODES AS THE FIRST PRINT.
 *
 * — because the server answers a reprint from the units it already persisted
 * rather than creating more. `X-Noramedi-Materialized-Units` says which kind
 * of print just happened, so a caller can refresh its list exactly when
 * something changed and say so honestly.
 */

import { inventoryCustodyService } from '../../services/api';

/**
 * Matches the backend's own cap (MAX_LABELS_PER_REQUEST). Applied to the LABEL
 * count of one ACTION/request, which is what the server checks it against — a
 * "Tümünü yazdır" over 200 existing and 50 unlabeled is 250 labels and is
 * refused here before the request, and there before any of the 50 identities
 * exist.
 *
 * Lives here (the one shared label module) rather than in either caller, so
 * CustodyLabelPrintModal.tsx's product-group dialog and the purchase-receipt
 * selection dialog cannot silently disclose two different caps.
 */
export const MAX_LABEL_SELECTION = 240;

/**
 * Typed refusals from POST /inventory/custody/labels, mapped to the i18n keys
 * the label surfaces already ship. Anything unrecognized falls through to the
 * generic key rather than surfacing a raw code.
 *
 * R4 folds in the refusals the ensure step can raise, because they now arrive
 * through THIS endpoint: an ineligible parcel, an unknown tracking mode, a
 * selection whose expanded label count exceeds the cap, and — the one an
 * operator will actually meet — a role that may print but may not create the
 * identities this particular selection would need.
 */
export const LABEL_ERROR_KEYS: Record<string, string> = {
  CUSTODY_LABEL_RECORDS_NOT_FOUND: 'inventory:labels.errors.notFound',
  CUSTODY_LABEL_SELECTION_INVALID: 'inventory:labels.errors.selectionInvalid',
  PURCHASE_RECEIPT_NOT_FOUND: 'inventory:labels.errors.receiptNotFound',
  CUSTODY_UNIT_MATERIALIZATION_FORBIDDEN: 'inventory:labels.errors.materializeForbidden',
  CUSTODY_NOT_MATERIALIZABLE: 'inventory:labels.errors.notMaterializable',
  CUSTODY_TRACKING_TYPE_NOT_MATERIALIZABLE: 'inventory:labels.errors.trackingTypeNotMaterializable',
  MATERIALIZATION_REQUEST_ID_CONFLICT: 'inventory:labels.errors.requestConflict',
};

/**
 * The label endpoint answers `responseType: 'blob'`, so an ERROR body arrives
 * as a Blob too and `err.response.data.code` is always undefined. Reading the
 * blob back as text is the only way to recover the typed refusal; anything
 * unreadable falls through to the generic message rather than being reported
 * as a success.
 */
export async function readBlobErrorCode(err: any): Promise<string | undefined> {
  const data = err?.response?.data;
  if (!data) return undefined;
  if (typeof data === 'object' && typeof data.code === 'string') return data.code;
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    try {
      return JSON.parse(await data.text())?.code;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** The i18n key for whatever went wrong, never a raw code. */
export async function labelErrorMessageKey(err: any): Promise<string> {
  const code = await readBlobErrorCode(err);
  return code && LABEL_ERROR_KEYS[code] ? LABEL_ERROR_KEYS[code] : 'inventory:labels.errors.generic';
}

/**
 * What the server did, read back from the response headers.
 *
 * `null` means the header was not readable — an older server, or a
 * cross-origin deployment that has not exposed it. Callers must treat that as
 * UNKNOWN rather than as zero: the safe reading of "I cannot tell whether
 * anything was created" is to refresh the list, never to assert that nothing
 * changed.
 */
export type PrintOutcome = {
  /** Labels on the sheet. */
  labelCount: number | null;
  /** Physical identities this print brought into existence. 0 on a reprint. */
  materializedCount: number | null;
};

/** A header value that must be a non-negative integer, or nothing at all. */
function readCountHeader(headers: any, name: string): number | null {
  const raw = headers?.[name] ?? headers?.[name.toLowerCase()];
  if (raw === undefined || raw === null || raw === '') return null;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * Downloads and opens an A4 label sheet for every physical unit the named
 * rows represent, creating those identities on the first print.
 *
 * Resolves with what the server reports having done, and REJECTS with the
 * original axios error on failure, so each caller renders the message in its
 * own error surface. An empty selection resolves without a request — there is
 * nothing to print, and the backend would only answer a 400 saying so.
 *
 * `requestId` is the caller's command key for THIS print intent: mint it once
 * and resend it on retries (see unitMaterialization.ts).
 */
export async function printCustodyLabels(
  custodyRecordIds: string[],
  requestId: string,
): Promise<PrintOutcome> {
  if (custodyRecordIds.length === 0) return { labelCount: 0, materializedCount: 0 };

  const res = await inventoryCustodyService.generateLabels(custodyRecordIds, requestId);
  return openLabelSheet(res);
}

/**
 * EPIC-05-TRACE-UNIT-001-R5 — the GROUP form of the print above: "print the 5
 * new stickers for this product" rather than "print these custody record ids".
 *
 * It exists because the row form cannot express the case R5 was opened for. An
 * operator whose five boxes arrived as opening stock, an Excel import or a
 * manual `Giriş` has NO custody rows to name — the identities do not exist
 * yet, which is precisely the thing being asked for. Naming the group and a
 * mode lets the server decide which rows that means, under the item lock,
 * against state the client cannot have raced.
 *
 * Deliberately routed through the SAME blob/window handling as the row form
 * rather than duplicating it: this is a second entry point to the one label
 * path, not a second label path. The invariant is unchanged and now explicit
 * in the mode — EXISTING creates nothing and reprints the persisted codes.
 */
export async function printWarehouseGroupLabels(
  group: { itemId: string; batchId?: string | null },
  mode: 'NEW' | 'EXISTING' | 'ALL',
  requestId: string,
): Promise<PrintOutcome> {
  const res = await inventoryCustodyService.generateGroupLabels({
    itemId: group.itemId,
    batchId: group.batchId ?? null,
    mode,
    requestId,
  });
  return openLabelSheet(res);
}

/**
 * The shared blob -> new tab step, extracted by R5 when the second entry point
 * arrived. Unchanged behaviour: opened rather than force-downloaded, because
 * the operator's next action is Ctrl+P on a sheet of adhesive labels.
 */
function openLabelSheet(res: { data: BlobPart; headers: any }): PrintOutcome {
  const url = URL.createObjectURL(new Blob([res.data], { type: 'application/pdf' }));
  const opened = window.open(url, '_blank', 'noopener');
  if (!opened) {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'norastock-inventory-labels.pdf';
    anchor.click();
  }
  // Revoked on a later turn of the event loop so the new tab has taken its
  // own reference first.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);

  return {
    labelCount: readCountHeader(res.headers, 'x-norastock-label-count'),
    materializedCount: readCountHeader(res.headers, 'x-norastock-materialized-units'),
  };
}
