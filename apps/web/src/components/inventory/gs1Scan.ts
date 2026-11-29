/**
 * gs1Scan.ts — EPIC-05-GS1-UDI-001 pure helpers for the GS1/UDI scan surface.
 *
 * No React, no i18n `t()` calls, no network. Everything here is a plain
 * function over plain data so the two things that actually matter about this
 * feature can be tested without mounting anything:
 *
 *   1. the parsed package data is DISPLAYED as the package says it, and
 *   2. the parsed package data SURVIVES into the receipt request unmodified.
 *
 * (2) is the one that would fail silently in production: a mapping step that
 * quietly dropped the lot or the expiry would still "work" — you would just
 * end up with an untraceable batch and find out at recall time.
 */

import type { Gs1Parsed, HibcParsed } from './inventoryApiTypes';

/**
 * Render an ISO instant produced by the GS1 parser as a calendar date.
 *
 * Formatted from the UTC parts DELIBERATELY, not via toLocaleDateString():
 * the backend emits UTC midnight for a YYMMDD field, so a browser in any
 * negative-offset timezone would render "2027-03-31" for an expiry the
 * package prints as 2027-04-01. An expiry date that reads a day early on a
 * medical package is not a cosmetic bug.
 */
export function formatGs1Date(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const yyyy = String(date.getUTCFullYear()).padStart(4, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/** One displayable line of decoded package data. `key` is an i18n key, never text. */
export interface Gs1DisplayRow {
  key: string;
  value: string;
}

/**
 * The decoded package, as ordered display rows. Absent AIs are OMITTED rather
 * than rendered as an empty row: showing "Üretim tarihi: —" for a package that
 * simply does not carry AI (11) invites an operator to think the data was lost.
 */
export function gs1DisplayRows(parsed: Gs1Parsed | null | undefined): Gs1DisplayRow[] {
  if (!parsed) return [];
  const rows: Gs1DisplayRow[] = [];
  if (parsed.gtin) rows.push({ key: 'inventory:scan.gs1.gtin', value: parsed.gtin });
  if (parsed.lot) rows.push({ key: 'inventory:scan.gs1.lot', value: parsed.lot });
  const manufactured = formatGs1Date(parsed.manufactureDate);
  if (manufactured) rows.push({ key: 'inventory:scan.gs1.manufactureDate', value: manufactured });
  const expiry = formatGs1Date(parsed.expiryDate);
  if (expiry) rows.push({ key: 'inventory:scan.gs1.expiryDate', value: expiry });
  if (parsed.serial) rows.push({ key: 'inventory:scan.gs1.serial', value: parsed.serial });
  return rows;
}

/**
 * EPIC-05-AIDC-001E (base) / R1 (expiry date) / R2 (manufacture date,
 * quantity) — the decoded HIBC package, as ordered display rows. Mirrors
 * `gs1DisplayRows` (same "absent field is omitted, never shown blank" rule),
 * over HIBC's own vocabulary: LIC, product/catalog number, unit-of-measure,
 * lot, serial, manufacture date, expiry, and quantity. There is still no
 * GTIN row — HIBC never decodes one (see hibc.ts's THE BLOCKER). `quantity`
 * is rendered for information only: it is package metadata (see hibc.ts's
 * QUANTITY MAPPING POLICY), never a value the receive form reads.
 */
export function hibcDisplayRows(parsed: HibcParsed | null | undefined): Gs1DisplayRow[] {
  if (!parsed) return [];
  const rows: Gs1DisplayRow[] = [];
  rows.push({ key: 'inventory:scan.hibc.lic', value: parsed.lic });
  rows.push({ key: 'inventory:scan.hibc.pcn', value: parsed.pcn });
  rows.push({ key: 'inventory:scan.hibc.unitOfMeasure', value: parsed.unitOfMeasure });
  if (parsed.lot) rows.push({ key: 'inventory:scan.hibc.lot', value: parsed.lot });
  if (parsed.serial) rows.push({ key: 'inventory:scan.hibc.serial', value: parsed.serial });
  const manufactured = formatGs1Date(parsed.manufactureDate);
  if (manufactured) rows.push({ key: 'inventory:scan.hibc.manufactureDate', value: manufactured });
  const expiry = formatGs1Date(parsed.expiryDate);
  if (expiry) rows.push({ key: 'inventory:scan.hibc.expiryDate', value: expiry });
  if (parsed.quantity !== null) rows.push({ key: 'inventory:scan.hibc.quantity', value: String(parsed.quantity) });
  return rows;
}

/**
 * A client-minted command key for ONE receipt confirmation.
 *
 * Shape is the backend's own STOCK_MOVEMENT_REQUEST_ID_PATTERN
 * (`[A-Za-z0-9_-]{8,64}`) — the key is generated ONCE when the confirmation
 * form opens, not per submit, which is the whole point: a retried or
 * double-tapped submit carries the SAME key and is answered with the receipt
 * that already happened instead of creating a second one.
 */
export function newGs1RequestId(): string {
  const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return `gs1-${cryptoObj.randomUUID().replace(/-/g, '')}`;
  }
  // jsdom/older browsers: still 8-64 of the accepted charset, still unique
  // enough for one form instance's lifetime.
  return `gs1-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export interface Gs1ReceiveFormValues {
  quantity: string;
  unitCost: string;
  supplierId: string;
  notes: string;
}

export interface Gs1ReceivePayload {
  quantity: number;
  lotNo?: string;
  serialNo?: string;
  manufactureDate?: string;
  expiryDate?: string;
  manufacturerBarcode?: string;
  unitCost?: number;
  supplierId?: string;
  notes?: string;
  requestId: string;
  /**
   * INV-E2E-177-RECEIVE-001 — set ONLY when the operator explicitly confirmed
   * the physical-label check `gs1LotExpiryNeedsVerification` below requires.
   * Never set for a non-ambiguous receipt (the backend gate never looks at it
   * in that case). See Gs1ReceiveModal.tsx for the confirmation UI and
   * routes/inventoryBatches.ts for the matching server-side gate.
   */
  labelVerified?: true;
}

/**
 * INV-E2E-177-RECEIVE-001 — the decoded lot identity a receipt would carry,
 * taken with the SAME parsed/hibcParsed precedence buildGs1ReceivePayload
 * uses (never re-derived, so the two can never disagree about what "the
 * lot" is).
 */
export function resolveGs1LotIdentity(
  parsed: Gs1Parsed | null | undefined,
  hibcParsed?: HibcParsed | null,
): { lotNo: string | null; expiryDate: string | null } {
  return {
    lotNo: parsed?.lot ?? hibcParsed?.lot ?? null,
    expiryDate: parsed?.expiryDate ?? hibcParsed?.expiryDate ?? null,
  };
}

/**
 * INV-E2E-177-RECEIVE-001 — true when a scanned package carries a lot but no
 * expiry date. This is DELIBERATELY not an error signal: a genuinely valid
 * GS1/HIBC code can carry AI (10) with no AI (17)/(11) at all (gs1.ts's own
 * design rule is that it must never guess a field boundary), so this same
 * shape also covers the "no separator was lost, this package simply has no
 * expiry" case. Either way, the operator must check the physical label
 * before a batch is written from it — see Gs1ReceiveModal.tsx's
 * confirmation step, which this flag gates.
 */
export function gs1LotExpiryNeedsVerification(identity: { lotNo: string | null; expiryDate: string | null }): boolean {
  return Boolean(identity.lotNo) && !identity.expiryDate;
}

/**
 * Build the `POST /inventory/items/:itemId/batches` body from the scanned
 * package plus the handful of values the package cannot know.
 *
 * THE SPLIT IS THE CONTRACT: everything identifying the physical lot (lot no,
 * serial, manufacture date, expiry) comes from `parsed` and is never taken
 * from the form; everything commercial/operational (quantity, cost, supplier,
 * notes) comes from the form and is never invented from the package. An
 * operator cannot retype an expiry date into a different one here, and the
 * scanner cannot decide how many boxes arrived.
 *
 * `manufacturerBarcode` carries the RAW scanned string, not the GTIN: it is
 * the "what was physically on this package" record, and it also preserves the
 * pre-existing `batch_barcode` resolution path for a later rescan.
 *
 * Empty optional fields are OMITTED, not sent as '' — the backend treats a
 * present-but-empty date as a 400, and sending `supplierId: ''` would fail a
 * foreign-key lookup for what the operator meant as "no supplier".
 *
 * EPIC-05-AIDC-001E (base) / R1 (expiry date) / R2 (manufacture date) —
 * `hibcParsed` is an ADDITIVE second source for the SAME lot-identity fields
 * (`lotNo`/`serialNo`/`expiryDate`, and as of R2, `manufactureDate`), never a
 * second code path: the backend batch-receipt contract
 * (`POST /inventory/items/:itemId/batches`) was already standard-agnostic
 * (`lotNo`/`serialNo`/`manufactureDate`/`expiryDate`/`manufacturerBarcode`,
 * nothing GS1-specific in the field names), so REUSING this one builder for
 * both standards is the correct application of "reuse, not fork" — forking a
 * second `buildHibcReceivePayload` would duplicate the quantity validation,
 * the empty-field omission rule and the requestId plumbing for no reason.
 * `parsed` and `hibcParsed` are mutually exclusive in practice (a scanned code
 * is classified as GS1 or HIBC, never both — aidcClassifier.ts's precedence),
 * so `parsed`'s lot/serial/manufactureDate/expiryDate win when both are
 * somehow present.
 *
 * `hibcParsed.quantity` (R2) is DELIBERATELY NEVER READ HERE. It is HIBC
 * package metadata — "how many units does the box itself contain" — not the
 * SAME fact as `values.quantity` — "how many units did the operator just
 * count into stock" (see hibc.ts's QUANTITY MAPPING POLICY for why those are
 * not interchangeable). `quantity` in the returned payload always comes from
 * the operator-entered form value; a scanned package can never silently
 * overwrite the count a human is about to confirm.
 */
export function buildGs1ReceivePayload(args: {
  parsed: Gs1Parsed | null;
  hibcParsed?: HibcParsed | null;
  rawCode: string;
  values: Gs1ReceiveFormValues;
  requestId: string;
  /**
   * INV-E2E-177-RECEIVE-001 — the caller (Gs1ReceiveModal) passes `true`
   * ONLY once the operator has completed the physical-label confirmation
   * `gs1LotExpiryNeedsVerification` requires. Omitted entirely otherwise, so
   * a non-ambiguous receipt's payload is byte-identical to before this task.
   */
  labelVerified?: true;
}): Gs1ReceivePayload | { error: 'QUANTITY_INVALID' } {
  const quantity = Number(args.values.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) return { error: 'QUANTITY_INVALID' };

  const parsed = args.parsed;
  const hibcParsed = args.hibcParsed ?? null;
  const { lotNo, expiryDate } = resolveGs1LotIdentity(parsed, hibcParsed);
  const serialNo = parsed?.serial ?? hibcParsed?.serial ?? null;
  const manufactureDate = parsed?.manufactureDate ?? hibcParsed?.manufactureDate ?? null;
  const unitCost = args.values.unitCost.trim() === '' ? undefined : Number(args.values.unitCost);
  const payload: Gs1ReceivePayload = {
    quantity,
    requestId: args.requestId,
    ...(lotNo ? { lotNo } : {}),
    ...(serialNo ? { serialNo } : {}),
    ...(manufactureDate ? { manufactureDate } : {}),
    ...(expiryDate ? { expiryDate } : {}),
    ...(args.rawCode ? { manufacturerBarcode: args.rawCode } : {}),
    ...(unitCost !== undefined && Number.isFinite(unitCost) ? { unitCost } : {}),
    ...(args.values.supplierId ? { supplierId: args.values.supplierId } : {}),
    ...(args.values.notes.trim() ? { notes: args.values.notes.trim() } : {}),
    ...(args.labelVerified ? { labelVerified: true } : {}),
  };
  return payload;
}

/**
 * Map a backend refusal code from the GS1 surface to its i18n key. Bounded by
 * design: an unrecognized code falls back to the generic message rather than
 * being rendered raw, so a server-side string can never reach the UI verbatim.
 */
export function gs1ErrorMessageKey(code: string | undefined): string {
  switch (code) {
    case 'INVENTORY_GTIN_INVALID':
      return 'inventory:scan.gs1.errors.invalidGtin';
    case 'INVENTORY_GTIN_ALREADY_MAPPED':
      return 'inventory:scan.gs1.errors.gtinAlreadyMapped';
    case 'INVENTORY_ITEM_GTIN_CONFLICT':
      return 'inventory:scan.gs1.errors.itemGtinConflict';
    case 'INVENTORY_BATCH_DUPLICATE_SERIAL':
      return 'inventory:scan.gs1.errors.duplicateSerial';
    case 'INVENTORY_REQUEST_ID_CONFLICT':
      return 'inventory:scan.gs1.errors.requestIdConflict';
    case 'INVENTORY_QUANTITY_INVALID':
      return 'inventory:scan.gs1.errors.quantityInvalid';
    case 'INVENTORY_BATCH_LOT_DATA_REQUIRED':
      return 'inventory:scan.gs1.errors.lotDataRequired';
    case 'INVENTORY_BATCH_SERIAL_DATA_REQUIRED':
      return 'inventory:scan.gs1.errors.serialDataRequired';
    case 'INVENTORY_BATCH_SERIALIZED_QUANTITY_INVALID':
      return 'inventory:scan.gs1.errors.serializedQuantityInvalid';
    // INV-E2E-177-RECEIVE-001 — defensive only: the modal already blocks the
    // "Receive" button until this is satisfied, so a real operator should
    // never see this message. It exists for a request that bypassed the UI
    // gate (e.g. a stale client, a direct API call) — never a raw server
    // string, same bounded-fallback rule as every other case here.
    case 'INVENTORY_BATCH_LABEL_VERIFICATION_REQUIRED':
      return 'inventory:scan.gs1.errors.labelVerificationRequired';
    case 'INVENTORY_PERMISSION_DENIED':
      return 'inventory:scan.gs1.errors.permissionDenied';
    default:
      return 'inventory:scan.gs1.errors.generic';
  }
}

/**
 * EPIC-05-AIDC-001F — the HIBC sibling of `gs1ErrorMessageKey`, same bounded
 * fallback rule: an unrecognized code never reaches the UI verbatim.
 */
export function hibcErrorMessageKey(code: string | undefined): string {
  switch (code) {
    case 'INVENTORY_HIBC_INVALID':
      return 'inventory:scan.hibc.errors.invalidHibc';
    case 'INVENTORY_HIBC_ALREADY_MAPPED':
      return 'inventory:scan.hibc.errors.hibcAlreadyMapped';
    case 'INVENTORY_ITEM_PRODUCT_ID_CONFLICT':
      return 'inventory:scan.hibc.errors.itemProductIdConflict';
    case 'INVENTORY_PERMISSION_DENIED':
      return 'inventory:scan.hibc.errors.permissionDenied';
    default:
      return 'inventory:scan.hibc.errors.generic';
  }
}
