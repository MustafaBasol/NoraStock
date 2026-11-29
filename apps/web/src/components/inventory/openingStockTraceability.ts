/**
 * openingStockTraceability.ts — EPIC-05-GS1-UDI-002 pure helpers for the
 * "Yeni Malzeme" form's opening-stock section.
 *
 * No React, no i18n `t()` calls, no network — the same discipline as
 * gs1Scan.ts, and for the same reason: the two things that actually matter
 * about this feature can then be tested without mounting anything.
 *
 *   1. WHICH FIELDS the form must show for a tracking mode, and
 *   2. that the values the operator typed SURVIVE into the create request
 *      under the right ownership — lot/serial/dates in `openingBatch` (they
 *      describe one physical parcel) and never on the product itself.
 *
 * (2) is the one that fails silently in production: a form that quietly
 * dropped the lot would still create the item, and the clinic would only find
 * out at recall time that the batch has no identity.
 *
 * ── WHY THE CLIENT VALIDATES AT ALL ──────────────────────────────────────
 * It does not decide anything. Every rule below is re-decided server-side by
 * `assertLotDataForTrackingType` and `normalizeTraceabilityInput`, and the
 * server's answer wins. This exists so the operator sees "son kullanma tarihi
 * zorunlu" next to the field instead of a round-trip and a banner — and so the
 * refusal reasons are enumerable in a test rather than only reachable through
 * a live backend.
 */

import { formatGs1Date } from './gs1Scan';
import type { Gs1Parsed, HibcParsed } from './inventoryApiTypes';

export type OpeningTrackingType = 'QUANTITY' | 'LOT' | 'SERIALIZED';

export interface OpeningStockFormValues {
  /** Opening quantity, as typed. '' means "none". */
  quantity: string;
  lotNumber: string;
  manufactureDate: string;
  expiryDate: string;
  serialNumber: string;
}

export const EMPTY_OPENING_STOCK: OpeningStockFormValues = {
  quantity: '',
  lotNumber: '',
  manufactureDate: '',
  expiryDate: '',
  serialNumber: '',
};

/**
 * WHICH TRACEABILITY FIELDS THIS TRACKING MODE OWNS.
 *
 * The single source of the form's conditional rendering, so "does SERIALIZED
 * show a lot field?" has one answer rather than one per JSX branch.
 *
 *   QUANTITY   — an anonymous running total. Opening stock only; showing a lot
 *                field would invite data the model has nowhere to put.
 *   LOT        — the parcel IS its lot + expiry, so both are required whenever
 *                an opening quantity is entered. Manufacture date is optional:
 *                plenty of real packages carry AI (17) and not AI (11).
 *   SERIALIZED — the parcel is ONE physical unit with a manufacturer serial.
 *                Lot and both dates are also supported, because InventoryBatch
 *                carries them and real serialized devices are lot-controlled
 *                too — but the quantity is pinned to 1.
 */
export function openingStockFields(trackingType: OpeningTrackingType): {
  quantity: boolean;
  quantityFixedToOne: boolean;
  lotNumber: boolean;
  lotRequired: boolean;
  manufactureDate: boolean;
  expiryDate: boolean;
  expiryRequired: boolean;
  serialNumber: boolean;
  serialRequired: boolean;
} {
  switch (trackingType) {
    case 'LOT':
      return {
        quantity: true,
        quantityFixedToOne: false,
        lotNumber: true,
        lotRequired: true,
        manufactureDate: true,
        expiryDate: true,
        expiryRequired: true,
        serialNumber: false,
        serialRequired: false,
      };
    case 'SERIALIZED':
      return {
        quantity: true,
        quantityFixedToOne: true,
        lotNumber: true,
        lotRequired: false,
        manufactureDate: true,
        expiryDate: true,
        expiryRequired: false,
        serialNumber: true,
        serialRequired: true,
      };
    default:
      return {
        quantity: true,
        quantityFixedToOne: false,
        lotNumber: false,
        lotRequired: false,
        manufactureDate: false,
        expiryDate: false,
        expiryRequired: false,
        serialNumber: false,
        serialRequired: false,
      };
  }
}

export type OpeningStockErrorKey =
  | 'inventory:itemForm.openingStock.errors.quantityInvalid'
  | 'inventory:itemForm.openingStock.errors.serializedQuantityMustBeOne'
  | 'inventory:itemForm.openingStock.errors.lotRequired'
  | 'inventory:itemForm.openingStock.errors.expiryRequired'
  | 'inventory:itemForm.openingStock.errors.serialRequired'
  | 'inventory:itemForm.openingStock.errors.dateFormat'
  | 'inventory:itemForm.openingStock.errors.expiryBeforeManufacture'
  | 'inventory:itemForm.openingStock.errors.traceabilityWithoutQuantity';

export interface OpeningBatchPayload {
  quantity: number;
  lotNumber?: string;
  manufactureDate?: string;
  expiryDate?: string;
  serialNumber?: string;
}

/** ISO calendar day, and nothing else — mirrors the server's own refusal. */
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Turns the form's opening-stock section into the `POST /inventory` fields it
 * contributes, or into the first refusal reason.
 *
 * THE SPLIT IS THE CONTRACT, and it mirrors the schema exactly:
 *   - `currentStock` carries an opening quantity ONLY for QUANTITY items,
 *     which is the only mode the server accepts a bare quantity for.
 *   - `openingBatch` carries the quantity AND the parcel identity for LOT and
 *     SERIALIZED, so the server writes the InventoryBatch in the same
 *     transaction as the item. Nothing lot- or serial-shaped is ever put on
 *     the product fields.
 *
 * An empty/zero quantity means "no opening stock": the item is created empty,
 * which is a legitimate and common way to onboard a catalog ahead of the first
 * delivery. In that case NO traceability is required — but if the operator
 * DID type any (lotNumber/serialNumber/manufactureDate/expiryDate), that is no
 * longer "no opening stock", it is a parcel with no quantity, which cannot be
 * persisted (InventoryBatch has no row to exist without a quantity). Production
 * evidence (EPIC-05-LOT-MOVEMENT-UX-001-R2): the pre-fix behaviour silently
 * discarded exactly this data — the operator typed a lot/expiry, believed it
 * was saved (the field was right there on the form they submitted), and the
 * item was created with trackingType LOT/SERIALIZED and ZERO InventoryBatch
 * rows, with no error and no indication anything was dropped. Per the
 * canonical invariant, the UI must not pretend to save traceability data with
 * no canonical persisted record — so this is now a refusal, not a silent drop.
 */
export function buildOpeningStockPayload(
  trackingType: OpeningTrackingType,
  values: OpeningStockFormValues,
): { currentStock: number; openingBatch?: OpeningBatchPayload } | { error: OpeningStockErrorKey } {
  const fields = openingStockFields(trackingType);
  const raw = values.quantity.trim();

  const hasTypedTraceability =
    trackingType !== 'QUANTITY' &&
    (values.lotNumber.trim() !== '' ||
      values.serialNumber.trim() !== '' ||
      values.manufactureDate.trim() !== '' ||
      values.expiryDate.trim() !== '');

  if (raw === '') {
    if (hasTypedTraceability) {
      return { error: 'inventory:itemForm.openingStock.errors.traceabilityWithoutQuantity' };
    }
    return { currentStock: 0 };
  }
  const quantity = Number(raw);
  if (!Number.isFinite(quantity) || quantity < 0) {
    return { error: 'inventory:itemForm.openingStock.errors.quantityInvalid' };
  }
  if (quantity === 0) {
    if (hasTypedTraceability) {
      return { error: 'inventory:itemForm.openingStock.errors.traceabilityWithoutQuantity' };
    }
    return { currentStock: 0 };
  }

  if (trackingType === 'QUANTITY') {
    return { currentStock: quantity };
  }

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
    // Plain string comparison is correct and total for zero-padded ISO days.
    return { error: 'inventory:itemForm.openingStock.errors.expiryBeforeManufacture' };
  }

  return {
    // `currentStock` is deliberately 0 here: the server derives the item's
    // stock from `openingBatch.quantity` for a tracked item, and sending both
    // would leave two numbers that could disagree.
    currentStock: 0,
    openingBatch: {
      quantity,
      ...(lotNumber ? { lotNumber } : {}),
      ...(fields.manufactureDate && manufactureDate ? { manufactureDate } : {}),
      ...(fields.expiryDate && expiryDate ? { expiryDate } : {}),
      ...(fields.serialNumber && serialNumber ? { serialNumber } : {}),
    },
  };
}

// ── EPIC-05-GS1-UDI-002-R2 — GS1 scan -> new-product continuation ───────────
//
// Production evidence: physical GS1 scan -> "GTIN tanımlı değil" -> "Ürünü
// Tanımla" already prefills the GTIN and defaults the name (R5), but the form
// this section belongs to (above) started every create at the QUANTITY
// default with an EMPTY opening parcel — the exact decoded lot/manufacture/
// expiry/serial `Gs1PackageDetails` was already showing read-only got
// discarded rather than seeded into the parcel the operator is about to
// receive. These two functions are the fix: they answer "what should this
// create form start as" from the SAME `Gs1Parsed` the read-only panel already
// receives, and nothing else — no category, name, manufacturer, REF, barcode
// length or "implant" keyword ever reaches them.

/**
 * THE tracking-type default for a GS1 continuation create. A DEFAULT ONLY —
 * `form.trackingType` stays a normal controlled `<select>`, so the operator
 * may change it before submitting, and doing so is never reverted (see
 * InventoryItemFormModal's own React-initialization-safety note: this is read
 * once, at mount, from the initial `useState` value — never re-applied by an
 * effect keyed on `gs1PackageContext`'s identity).
 *
 * Inferred ONLY from what the package's OWN element string decoded:
 *
 *   AI (21) serial present             -> SERIALIZED
 *   no serial, but AI (10)/(11)/(17)   -> LOT
 *   GTIN only (or no context at all)   -> QUANTITY, the pre-existing default
 */
export function inferGs1TrackingType(parsed: Gs1Parsed | null | undefined): OpeningTrackingType {
  if (!parsed) return 'QUANTITY';
  if (parsed.serial) return 'SERIALIZED';
  if (parsed.lot || parsed.manufactureDate || parsed.expiryDate) return 'LOT';
  return 'QUANTITY';
}

/**
 * Seeds the opening-stock section's DEFAULT values from the same decoded
 * package, so "Ürünü Tanımla" stops losing the lot/manufacture/expiry/serial
 * a physical scan already decoded. Opening QUANTITY is deliberately left
 * blank — the package identifies the parcel, never how many physical units
 * the operator intends to receive; that number stays operator-entered, exactly
 * like every other entry into this form.
 *
 * Dates go through `formatGs1Date` (gs1Scan.ts) rather than a raw ISO slice:
 * the backend emits UTC midnight for a YYMMDD field, so a browser in any
 * negative-offset timezone would otherwise render (and submit, via the date
 * input's own value) a calendar day earlier than the package prints.
 */
export function seedOpeningStockFromGs1(parsed: Gs1Parsed | null | undefined): OpeningStockFormValues {
  if (!parsed) return { ...EMPTY_OPENING_STOCK };
  return {
    quantity: '',
    lotNumber: parsed.lot ?? '',
    manufactureDate: formatGs1Date(parsed.manufactureDate) ?? '',
    expiryDate: formatGs1Date(parsed.expiryDate) ?? '',
    serialNumber: parsed.serial ?? '',
  };
}

// ── EPIC-05-AIDC-001F-R2 — HIBC scan -> new-product continuation ────────────
//
// Production evidence (real Android device, LIC EBRM / PCN BSKY4008 / UOM 0):
// an unmapped HIBC scan's "Ürünü Tanımla" -> "Yeni Malzeme Oluştur" exit
// mounts InventoryItemFormModal (ScanWorkspace.tsx's `gs1CreateRow` branch),
// but that mount only ever read `gs1PackageContext` — null for an HIBC row,
// since HIBC and GS1 populate mutually-exclusive fields on the row (`parsed`
// vs `hibcParsed`, see scanResolver.ts). The identity itself still got mapped
// correctly (AIDC-001F's own `mapHibc()` call, run after creation succeeds),
// but the create form showed no read-only confirmation of what was scanned
// and started every create at QUANTITY with an EMPTY opening parcel — the
// exact decoded lot/manufacture/expiry/serial the operator had just watched
// the scanner read had to be retyped by hand. `hibcPackageContext` (see
// InventoryItemFormModal.tsx) is the missing wiring; these two functions are
// its HIBC-shaped mirror of `inferGs1TrackingType`/`seedOpeningStockFromGs1`
// above — same rules, same DEFAULT-only contract, applied to `HibcParsed`
// instead of `Gs1Parsed`. `lic`/`pcn`/`unitOfMeasure` (the product IDENTITY)
// never drive a tracking-type or opening-stock decision here, exactly as
// `gtin` never does for the GS1 sibling — only the PACKAGE-LEVEL fields
// (lot/serial/dates) do.

/**
 * THE tracking-type default for an HIBC continuation create. Mirrors
 * `inferGs1TrackingType` exactly: `hibc.ts`'s own secondary-data-structure
 * rule (`$` -> lot, `$+` -> serial) makes lot and serial mutually exclusive on
 * a single decode, so at most one of the two conditions below ever fires.
 *
 *   serial present                     -> SERIALIZED
 *   no serial, but lot/manufacture/expiry -> LOT
 *   LIC+PCN+UOM only (or no context)   -> QUANTITY, the pre-existing default
 */
export function inferHibcTrackingType(parsed: HibcParsed | null | undefined): OpeningTrackingType {
  if (!parsed) return 'QUANTITY';
  if (parsed.serial) return 'SERIALIZED';
  if (parsed.lot || parsed.manufactureDate || parsed.expiryDate) return 'LOT';
  return 'QUANTITY';
}

/**
 * Seeds the opening-stock section's DEFAULT values from the decoded HIBC
 * package, mirroring `seedOpeningStockFromGs1`. Dates go through the SAME
 * `formatGs1Date` helper GS1 uses — `scanResolver.ts`'s `HibcParsedDto`
 * deliberately mirrors `Gs1ParsedDto`'s ISO-8601 (UTC midnight) shape exactly
 * so one date formatter serves both standards. Opening QUANTITY is left
 * blank for the same reason it is for GS1: the package identifies the
 * parcel, never how many physical units the operator intends to receive.
 */
export function seedOpeningStockFromHibc(parsed: HibcParsed | null | undefined): OpeningStockFormValues {
  if (!parsed) return { ...EMPTY_OPENING_STOCK };
  return {
    quantity: '',
    lotNumber: parsed.lot ?? '',
    manufactureDate: formatGs1Date(parsed.manufactureDate) ?? '',
    expiryDate: formatGs1Date(parsed.expiryDate) ?? '',
    serialNumber: parsed.serial ?? '',
  };
}

/**
 * True when a `POST /inventory` create payload already carried opening stock
 * — either an `openingBatch` (LOT/SERIALIZED) or a bare `currentStock`
 * (QUANTITY) — meaning the server has already created the batch/transaction
 * and incremented stock as part of that same call. A caller that then opens a
 * follow-up receive step regardless would let the operator receive the same
 * physical parcel a second time.
 */
export function wasOpeningStockReceivedOnCreate(payload: {
  currentStock?: number;
  openingBatch?: { quantity: number };
}): boolean {
  return (payload.openingBatch?.quantity ?? 0) > 0 || (payload.currentStock ?? 0) > 0;
}
