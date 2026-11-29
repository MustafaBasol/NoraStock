// Ported from NoraMedi server/src/services/inventory/traceabilityInput.ts @35fe2b53 — pure module; clinic wording → site, no logic changes.
/**
 * traceabilityInput.ts — EPIC-05-GS1-UDI-002.
 *
 * THE single normalization boundary for traceability data that arrives as
 * TEXT rather than as a decoded GS1 element string.
 *
 * ── WHY THIS FILE EXISTS ─────────────────────────────────────────────────
 * NoraMedi has three ways to put a traceable parcel into stock:
 *
 *   1. GS1 DataMatrix / UDI scan — services/inventory/gs1.ts decodes AI
 *      01/10/11/17/21 and hands back a validated `Gs1Fields`.
 *   2. Manual entry in the "Yeni Malzeme" modal.
 *   3. Excel stock import.
 *
 * (1) already had a rigorous contract. (2) and (3) had NO contract at all —
 * neither could express a lot, a manufacture date, an expiry or a serial, so
 * the question "does a lot typed by hand mean the same thing as a lot read
 * off a package?" had never had to be answered. Answering it with a second
 * and third ad-hoc parser is how the two halves drift: a scan storing UTC
 * midnight and a typed date storing local midnight are the same calendar day
 * in the UI and two different instants in a FEFO comparison.
 *
 * So this module states the answer ONCE, and both the manual route and the
 * Excel importer call it. It deliberately does NOT re-implement anything
 * gs1.ts already decides:
 *
 *   - GTIN canonicalization is delegated verbatim to `normalizeGtin()`, so a
 *     typed GTIN-13 and a scanned AI (01) GTIN-14 land on the same stored
 *     value and the same `@@unique([siteId, gtin])` row.
 *   - The tracking-type receipt rules (LOT needs lot+expiry, SERIALIZED needs
 *     serial and quantity 1) stay in
 *     `batchService.assertLotDataForTrackingType`, which the batch-receipt
 *     route already enforces. This module normalizes the VALUES; that
 *     function decides whether they are SUFFICIENT.
 *
 * ── WHAT IS DELIBERATELY STRICT ──────────────────────────────────────────
 * Dates accept an unambiguous ISO calendar date (`YYYY-MM-DD`) or a full ISO
 * instant, and nothing else. `new Date('13/09/2026')` is engine- and
 * locale-dependent — it is 13 September in one runtime and a parse failure or
 * an invented date in another. On an expiry date attached to an implant that
 * is not a parsing nicety, so a value this module cannot read unambiguously
 * is refused rather than guessed. Note this is the OPPOSITE end of the pipe
 * from GS1's own `YYMMDD`: an operator types a calendar date, a package
 * carries a GS1 date, and gs1.ts remains the only thing that reads `YYMMDD`.
 *
 * TENANCY: none. Pure string/date logic, no Prisma import, no clinic — the
 * clinic predicate lives in the callers, exactly as it does for gs1.ts.
 */

import { normalizeGtin } from './gs1.js';

/**
 * GS1 General Specifications field lengths for the two variable-length AIs
 * NoraMedi understands. Mirrored here rather than imported because gs1.ts
 * keeps its table private to the parser; `inventoryTraceabilityInput.test.ts`
 * pins both against the parser's ACTUAL behaviour so they cannot drift apart
 * silently.
 *
 * They bound the TYPED path for the same reason the parser bounds the scanned
 * one: a lot number that cannot be printed in a GS1 carrier cannot be scanned
 * back later, so accepting it here would create a parcel that only ever
 * matches by keyboard.
 */
export const GS1_MAX_LOT_LENGTH = 20;
export const GS1_MAX_SERIAL_LENGTH = 20;

export type TraceabilityErrorCode =
  | 'GTIN_INVALID'
  | 'LOT_TOO_LONG'
  | 'SERIAL_TOO_LONG'
  | 'MANUFACTURE_DATE_INVALID'
  | 'EXPIRY_DATE_INVALID'
  | 'EXPIRY_BEFORE_MANUFACTURE';

export type TraceabilityField =
  | 'gtin'
  | 'lotNumber'
  | 'serialNumber'
  | 'manufactureDate'
  | 'expiryDate';

/** One refusal, naming the field and the reason. Never a partial success. */
export interface TraceabilityError {
  code: TraceabilityErrorCode;
  field: TraceabilityField;
  /** The offending value, echoed for the operator. Never a repaired guess. */
  value: string;
}

/** Product-level identity — stable across every parcel of the product. */
export interface CanonicalProductIdentity {
  /** Legacy free-text barcode/SKU. Trimmed only; it has no agreed format. */
  barcode: string | null;
  /** Canonical GTIN-14, check-digit verified (gs1.ts#normalizeGtin). */
  gtin: string | null;
}

/** Parcel-level identity — a property of ONE physical lot or unit. */
export interface CanonicalTraceability {
  lotNo: string | null;
  serialNo: string | null;
  /** GS1 AI (11) equivalent, as a UTC calendar date. */
  manufactureDate: Date | null;
  /** GS1 AI (17) equivalent, as a UTC calendar date. */
  expiryDate: Date | null;
}

export type TraceabilityResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: TraceabilityError[] };

function trimmedOrNull(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  return s.length > 0 ? s : null;
}

/**
 * An ISO calendar date, or an ISO instant, to UTC MIDNIGHT of the calendar
 * day it names.
 *
 * UTC midnight is not an arbitrary choice: it is exactly what
 * `gs1.ts#parseGs1Date` produces for a scanned AI (11)/(17), so a lot received
 * by scan and the same lot typed by hand compare equal, sort identically under
 * FEFO, and render as the same day in `formatGs1Date()` on the client (which
 * formats from UTC parts for precisely this reason).
 *
 * An INSTANT (`...T09:30:00Z`) is accepted because that is the shape the scan
 * surface hands back over HTTP (`Gs1ParsedDto` dates are ISO strings) and the
 * manual UI echoes; it is truncated to its UTC calendar day rather than
 * refused, so a scan -> manual round-trip is lossless. Anything else — a
 * locale date, a bare year, a spreadsheet serial number — is refused.
 *
 * The calendar is validated by round-tripping the constructed Date back to its
 * UTC parts: `Date.UTC(2026, 1, 30)` silently rolls into 2 March, and an
 * expiry that slides forward by two days is exactly the kind of quiet
 * corruption this whole file exists to prevent.
 */
export function parseTraceabilityDate(
  raw: unknown,
): { ok: true; date: Date | null } | { ok: false } {
  const s = trimmedOrNull(raw);
  if (s === null) return { ok: true, date: null };

  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ][0-9:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(s);
  if (!match) return { ok: false };

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return { ok: false };

  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    // 2026-02-30 and friends: JS rolled it into the next month.
    return { ok: false };
  }
  return { ok: true, date };
}

/**
 * Product identity from free text.
 *
 * `barcode` is trimmed and otherwise untouched — it is the legacy column with
 * no agreed meaning, and normalizing it would silently rewrite values clinics
 * already rely on. `gtin` goes through the canonical GTIN pipeline, so a
 * mistyped check digit is a refusal here rather than a mapping that never
 * matches a scan.
 */
export function normalizeProductIdentityInput(input: {
  barcode?: unknown;
  gtin?: unknown;
}): TraceabilityResult<CanonicalProductIdentity> {
  const errors: TraceabilityError[] = [];
  const barcode = trimmedOrNull(input.barcode);

  let gtin: string | null = null;
  const rawGtin = trimmedOrNull(input.gtin);
  if (rawGtin !== null) {
    gtin = normalizeGtin(rawGtin);
    if (gtin === null) errors.push({ code: 'GTIN_INVALID', field: 'gtin', value: rawGtin });
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { barcode, gtin } };
}

/**
 * Parcel traceability from free text.
 *
 * Lot and serial are TRIMMED AND NOTHING ELSE. No case folding, no character
 * stripping, no separator removal: a manufacturer's serial is an exact
 * identifier, and "normalizing" `AXWW8 ` to `axww8` would make the stored
 * value disagree with the printed package and with the same serial arriving
 * later through a scan — while `@@unique([siteId, itemId, serialNo])` would
 * happily accept both as different units.
 *
 * The cross-field rule (expiry >= manufacture) is checked here rather than in
 * a caller because it is a property of the PAIR, and every entry path that can
 * supply both must apply it identically. Equality is allowed: a package may
 * legitimately print the same day for both, and refusing that would refuse a
 * real package.
 */
export function normalizeTraceabilityInput(input: {
  lotNumber?: unknown;
  serialNumber?: unknown;
  manufactureDate?: unknown;
  expiryDate?: unknown;
}): TraceabilityResult<CanonicalTraceability> {
  const errors: TraceabilityError[] = [];

  const lotNo = trimmedOrNull(input.lotNumber);
  if (lotNo !== null && lotNo.length > GS1_MAX_LOT_LENGTH) {
    errors.push({ code: 'LOT_TOO_LONG', field: 'lotNumber', value: lotNo });
  }

  const serialNo = trimmedOrNull(input.serialNumber);
  if (serialNo !== null && serialNo.length > GS1_MAX_SERIAL_LENGTH) {
    errors.push({ code: 'SERIAL_TOO_LONG', field: 'serialNumber', value: serialNo });
  }

  const manufacture = parseTraceabilityDate(input.manufactureDate);
  if (!manufacture.ok) {
    errors.push({
      code: 'MANUFACTURE_DATE_INVALID',
      field: 'manufactureDate',
      value: String(input.manufactureDate ?? '').trim(),
    });
  }

  const expiry = parseTraceabilityDate(input.expiryDate);
  if (!expiry.ok) {
    errors.push({
      code: 'EXPIRY_DATE_INVALID',
      field: 'expiryDate',
      value: String(input.expiryDate ?? '').trim(),
    });
  }

  if (manufacture.ok && expiry.ok && manufacture.date && expiry.date) {
    if (expiry.date.getTime() < manufacture.date.getTime()) {
      errors.push({
        code: 'EXPIRY_BEFORE_MANUFACTURE',
        field: 'expiryDate',
        value: expiry.date.toISOString().slice(0, 10),
      });
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      lotNo,
      serialNo,
      manufactureDate: manufacture.ok ? manufacture.date : null,
      expiryDate: expiry.ok ? expiry.date : null,
    },
  };
}

/**
 * The product-matching key derived from a name.
 *
 * Case-insensitive AND whitespace-collapsed, because a spreadsheet round-trip
 * routinely introduces a double space or a trailing one, and "Bio Implant X"
 * vs "Bio  Implant X" must not become two product masters. `toLowerCase()` is
 * deliberately the locale-INDEPENDENT one (never `toLocaleLowerCase()`): under
 * a tr-TR locale the latter maps `I` to a dotless `ı`, so an English product
 * name would key differently depending on the SERVER's locale.
 */
export function normalizeProductNameKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}
