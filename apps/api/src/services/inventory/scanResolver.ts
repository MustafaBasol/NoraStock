// Ported from NoraMedi server/src/services/inventory/scanResolver.ts @35fe2b53 — clinicId→siteId (all lookups site-scoped), logger path, clinic wording → site.
/**
 * scanResolver.ts — US-05.5 scan-to-parcel resolution, extended by
 * EPIC-05-GS1-UDI-001 with GS1/UDI product recognition.
 *
 * Serves BOTH the phone-camera scan and the USB/Bluetooth keyboard-wedge
 * scanner (routes/inventoryScan.ts's POST /scan/resolve is the single
 * endpoint both transports feed) — this file does not know or care which
 * one produced the string.
 *
 * Resolution order, ALWAYS scoped to the caller's own clinic:
 *   1. NoraMedi QR         — InventoryCustodyRecord.qrCode
 *   2. Batch serial number — InventoryBatch.serialNo
 *   3. Batch manufacturer barcode — InventoryBatch.manufacturerBarcode
 *   4. Item GTIN           — InventoryItem.gtin        (GS1-UDI-001)
 *   5. Item barcode        — InventoryItem.barcode     (legacy, unchanged)
 *   6. Item HIBC identity  — InventoryItem.productIdScheme/productIdValue
 *                            (AIDC-001F, new — see the block below)
 * A code that matches nothing IN THIS CLINIC returns 'not_found' — never a
 * parcel from another tenant. Every query below has `siteId` in its WHERE
 * clause for exactly that reason; there is no fallback lookup that omits it.
 *
 * GS1 DATE POLICY: this surface parses under 'regulated_healthcare' (see
 * NORAMEDI_GS1_DATE_POLICY below), so an AI (11)/(17) date with DD=00 is
 * refused rather than resolved to an invented day. The refusal degrades to the
 * literal-match candidates like any other malformed element string; it never
 * makes a code unscannable.
 *
 * GTIN sits at 4 rather than 5 on purpose: it is the DEDICATED, normalized,
 * per-clinic-unique product identity (see gs1.ts#normalizeGtin), whereas
 * `barcode` is a legacy free-text column with no uniqueness and no agreed
 * meaning. When both could match, the deliberate mapping must win over the
 * incidental one. Placing it AFTER the two batch lookups equally deliberately
 * preserves every pre-existing resolution: a code that resolved to a batch
 * before this task still resolves to that same batch.
 *
 * CANONICAL CLASSIFICATION (EPIC-05-AIDC-001A): after the custody-QR DB
 * lookup misses, resolveScan() calls aidcClassifier.ts#classifyAidcPayload —
 * the single place payload semantics (NoraMedi internal, GS1, GS1 Digital
 * Link candidate, HIBC candidate, plain GTIN, URL, generic literal) are
 * decided — and reuses its `gs1Probe` for diagnostics/recovery/parsed-DTO
 * construction below, so the GS1 element string is parsed exactly once. This
 * is classification, not dispatch: it changes no lookup, no precedence and no
 * fallback rule here. A `MALFORMED_STRUCTURED` classification does NOT short-
 * circuit resolution — the literal-match candidates below still run exactly
 * as they did before this task (see aidcClassifier.ts's module header).
 *
 * GS1 DIGITAL LINK GTIN WIRING (EPIC-05-AIDC-001D-R1). 001D taught
 * aidcClassifier.ts to fully decode a GS1 Digital Link URI (via
 * gs1DigitalLink.ts#parseGs1DigitalLink) but deliberately left resolver
 * wiring out of scope - the decode landed on `classification.digitalLink`
 * and was never read here, so a Digital Link payload could decode cleanly
 * and still fail to resolve/map the product an equivalent GS1 element
 * string, GS1-128, EAN/UPC or plain GTIN resolves. This task closes exactly
 * that gap, and ONLY that gap: when the classifier reports
 * `GS1_DIGITAL_LINK_CANDIDATE` with a `decoded` result, its `fields` (the
 * SAME canonical `Gs1Fields` shape an element-string parse produces) become
 * this function's `gs1` variable below - the ONE variable every candidate
 * list (`serialCandidates`, `barcodeCandidates`, `gtinCandidates`), the
 * healthcare-profile evaluation and the `parsed` prefill DTO are already
 * built from. No second candidate list, no second DB lookup, no second GTIN
 * normalizer: a Digital Link's GTIN reaches `InventoryItem.gtin` exactly the
 * way an element string's does, because after this point in the function
 * they are the same value flowing through the same code. GS1_ELEMENT_STRING
 * and GS1_DIGITAL_LINK_CANDIDATE are mutually exclusive per
 * aidcClassifier.ts's precedence (a Digital Link URI never itself parses as
 * an element string), so at most one of the two ever contributes to `gs1` -
 * mirrors the pre-existing `gs1?.serial` / `hibcDecoded?.fields.serial`
 * mutual exclusion a few lines below. A `refused` or `not_digital_link`
 * Digital Link result contributes nothing (`null`), so a malformed or
 * unsupported Digital Link URI falls through to the unconditional
 * literal-match candidates exactly as it did before this task - this is
 * additive wiring, not a new resolution path.
 *
 * HIBC INVENTORY HANDOFF (EPIC-05-AIDC-001E — this task, extended R1/R2). The
 * base HIBC decoder (hibc.ts) and its classifier branch shipped with resolver
 * wiring DELIBERATELY left out of scope, on record in hibc.ts's own header
 * and this file's prior revision. That was correct for THAT task's mandate;
 * it is exactly the gap THIS task closes: a real bredent SKY implant package
 * decodes cleanly at the camera layer today, and its LOT/serial were being
 * discarded — the whole HIBC string landed only in the legacy `barcode`
 * field, indistinguishable from an unrecognised code. This is ONE narrow,
 * reviewed exception to "the resolver never dispatches on classification.kind"
 * (inventoryLinearBarcodeCarrier.test.ts, R1) — `classification.kind ===
 * 'HIBC_CANDIDATE'` is the only classification.kind comparison in this file,
 * and it exists to read `classification.hibc`, the ONE HIBC decode
 * aidcClassifier.ts already computed (no double parse, mirroring "NO DOUBLE
 * GS1 PARSE" above). What it changes, precisely:
 *   - a decoded HIBC serial is added to `serialCandidates` (mirrors the
 *     pre-existing `gs1?.serial` entry exactly — same list, same siteId-
 *     scoped `inventoryBatch.serialNo` lookup, same precedence position);
 *   - every ScanMatch variant gains an OPTIONAL `hibcParsed` field carrying
 *     LIC/PCN/unit-of-measure/lot/serial/expiryDate and, as of
 *     EPIC-05-AIDC-001E-R2, manufactureDate (from a supplemental `/16D`) and
 *     quantity (from a supplemental `/Q` — DISPLAY-ONLY package metadata,
 *     see hibc.ts's QUANTITY MAPPING POLICY; nothing in this file maps it
 *     onto a stock quantity), so the UI can prefill a batch receipt the same
 *     way it already does for a decoded GS1 package.
 * What it does NOT change: `gtinCandidates` and `barcodeCandidates` are
 * untouched (D4/D8 — HIBC never produces a GTIN, see hibc.ts's THE BLOCKER),
 * the 1..5 resolution precedence is unchanged, and every siteId predicate
 * is exactly the pre-existing one. A refused or non-HIBC payload behaves
 * byte-for-byte as before this task.
 *
 * EPIC-05-AIDC-001E-R4 — `classifyAidcPayload` below is now called with
 * `rawCode` (untrimmed), not `code`, so the classifier's HIBC branch can
 * decode a message whose real check character is a space without it being
 * stripped first. `gtinCandidates`, `barcodeCandidates`, `serialCandidates`
 * and every siteId-scoped lookup still derive from `code`
 * (`rawCode.trim()`) exactly as before — see hibc.ts's EPIC-05-AIDC-001E-R4
 * UPDATE for the full argument and its RAW_PERSISTENCE_POLICY note.
 *
 * GS1 HEALTHCARE PROFILE (EPIC-05-AIDC-001B): once the fields are recovered,
 * this surface additionally runs services/inventory/gs1HealthcareProfile.ts —
 * the CROSS-FIELD layer gs1.ts (a single-field syntax parser) must not own.
 * A profile refusal suppresses the `parsed` prefill DTO and the
 * `gs1_unmapped` mapping offer, and is surfaced as the OPTIONAL
 * `profileRefusal` field so the UI can explain the empty form. It changes no
 * resolution: the candidate lists, the DB lookups, their siteId predicates
 * and the 1..5 precedence are all built from the recovered fields, never from
 * `parsed`, and run exactly as they do today.
 *
 * WHAT THIS FILE DOES NOT DO (EPIC-05-GS1-UDI-001, and it is a requirement,
 * not an omission): it never creates, mutates or infers a product. An unknown
 * GTIN comes back as `gs1_unmapped` with the parsed package data and nothing
 * else — no "closest match", no external catalog lookup, no AI. Mapping a GTIN
 * to a product is an explicit, separately-permissioned operator action
 * (routes/inventoryScan.ts, `inventory.product.manage`). Resolution is a pure
 * read; scanning creates no stock.
 *
 * HIBC CANONICAL PRODUCT IDENTITY (EPIC-05-AIDC-001F). Closes "THE BLOCKER"
 * recorded in hibc.ts and in
 * docs/program/evidence/EPIC-05-AIDC-001E_HIBC_DECODER.md §5: until this task,
 * a never-before-seen HIBC package could be decoded (structured LOT/serial —
 * see the 001E block above) but never IDENTIFIED, because `InventoryItem` had
 * no column that could hold a non-GTIN product identity. `productIdScheme`/
 * `productIdValue` (additive, nullable, `@@unique([siteId, productIdScheme,
 * productIdValue])`) is that column pair. Mirrors the GS1 GTIN precedent
 * exactly: NOTHING is inferred or fuzzy-matched — a never-seen HIBC identity
 * comes back as `hibc_unmapped` with the decoded package data, and mapping it
 * to a product is an explicit, separately-permissioned operator action
 * (routes/inventoryScan.ts, POST /scan/hibc-mappings, `inventory.product.manage`).
 * `productIdValue` is `lic + pcn + unitOfMeasure` concatenated exactly as
 * hibc.ts decodes them — never converted toward, or derived from, a GTIN
 * (D8, unchanged). Step 6 runs AFTER the legacy barcode fallback (step 5),
 * deliberately: this is the smallest safe insertion — steps 1-5 keep their
 * exact prior order, predicates and return values, so no scan that resolved
 * before this task resolves differently now.
 */

import crypto from 'node:crypto';
import type pino from 'pino';
import prisma from '../../db.js';
import { logger } from '../../logger.js';
import { classifyAidcPayload } from './aidcClassifier.js';
import type { HibcFields } from './hibc.js';
import {
  evaluateGs1HealthcareProfile,
  type Gs1HealthcareProfileRefusal,
} from './gs1HealthcareProfile.js';
import {
  GS1_GROUP_SEPARATOR,
  currentGs1ReferenceYear,
  normalizeGtin,
  parseGs1ElementString,
  type Gs1DatePolicy,
  type Gs1Fields,
  type Gs1ParseResult,
} from './gs1.js';

export { GS1_GROUP_SEPARATOR };

/**
 * TEMPORARY — EPIC-05-GS1-UDI-001-R3 production root-cause diagnostics.
 *
 * R2's `partialFields` recovery did not fix a real physical GS1 DataMatrix
 * retest: the whole raw value still landed in the legacy `barcode` field,
 * GTIN/lot/dates all empty — i.e. `resolveScan` never even reached a `parsed`
 * or recoverable `malformed` result for that scan. WHERE the structure is
 * lost (native decoder, fallback decoder, frontend normalization, or this
 * parser) is genuinely unproven from source alone — see the R3 evidence doc.
 * This function exists to answer that from a REAL production scan, not to
 * guess it.
 *
 * Deliberately excludes the raw code, normalized code, GTIN, lot, serial, or
 * any other identifier value — only shape/status facts, gated behind
 * `GS1_SCAN_DIAGNOSTICS_ENABLED` (default OFF) so it never runs, let alone
 * logs anything, unless explicitly turned on for a bounded retest window.
 * Remove this whole block once the production loss boundary is proven and a
 * real fix (or a documented, standards-safe manual-confirmation fallback) has
 * shipped — it is not meant to become a permanent feature.
 *
 * CONTROLLER FOLLOW-UP (same PR): the first cut of this diagnostic summarized
 * only the ALREADY-TRIMMED `code` (`resolveScan`'s `rawCode.trim()`), so it
 * could never show whether the production loss happens AT that server-side
 * normalization boundary — a silent rename from `rawCode` to `code` would
 * have kept the parameter name honest while leaving that blind spot in
 * place. The shape below now reports `received` (exactly what `resolveScan`
 * was called with) and `normalized` (what the parser actually receives)
 * independently, plus `normalizationChanged`, so a retest capture can show
 * "the server received it already broken" vs. "trimming/whitespace handling
 * broke it here" without ever logging either string.
 */
export interface Gs1ScanDiagnosticsShape {
  stringLength: number;
  gsPresent: boolean;
  gsPositions: number[];
  /** First two characters of the value, or a shape label when that is not a plausible AI. */
  firstAiPrefix: string;
}

export interface Gs1ScanDiagnostics {
  /** Shape of the value exactly as resolveScan() received it, before any normalization. */
  received: Gs1ScanDiagnosticsShape;
  /** Shape of the value the parser actually runs on (resolveScan()'s `rawCode.trim()`). */
  normalized: Gs1ScanDiagnosticsShape;
  /** True when normalization changed the value (received !== normalized). */
  normalizationChanged: boolean;
  parserStatus: Gs1ParseResult['status'];
  failingAi: string | null;
  malformedReason: string | null;
  partialGtinPresent: boolean;
}

function computeGs1ScanDiagnosticsShape(value: string): Gs1ScanDiagnosticsShape {
  const gsPositions: number[] = [];
  for (let i = 0; i < value.length; i++) {
    if (value[i] === GS1_GROUP_SEPARATOR) gsPositions.push(i);
  }
  const prefix = value.slice(0, 2);
  const firstAiPrefix = prefix.length < 2 ? 'TOO_SHORT' : /^\d{2}$/.test(prefix) ? prefix : 'NON_NUMERIC';
  return {
    stringLength: value.length,
    gsPresent: gsPositions.length > 0,
    gsPositions,
    firstAiPrefix,
  };
}

/**
 * @param rawCode value exactly as resolveScan() received it (its own `rawCode` parameter, untrimmed).
 * @param code the normalized value the parser actually runs on (resolveScan()'s `rawCode.trim()`).
 */
export function buildGs1ScanDiagnostics(rawCode: string, code: string, result: Gs1ParseResult): Gs1ScanDiagnostics {
  return {
    received: computeGs1ScanDiagnosticsShape(rawCode),
    normalized: computeGs1ScanDiagnosticsShape(code),
    normalizationChanged: rawCode !== code,
    parserStatus: result.status,
    failingAi: result.status === 'malformed' ? result.ai : null,
    malformedReason: result.status === 'malformed' ? result.reason : null,
    partialGtinPresent:
      result.status === 'malformed'
        ? !!result.partialFields.gtin
        : result.status === 'parsed'
          ? !!result.fields.gtin
          : false,
  };
}

/**
 * Gate + emit for the diagnostic above. Split out from resolveScan() so it is
 * testable without a database — a test only needs to spy on `instance.info`,
 * not stub prisma.
 *
 * Logged at `info`, not `debug`: NoraMedi's production logger defaults to
 * `LOG_LEVEL || 'info'` (server/src/utils/logger.ts), so a `debug` call here
 * would never reach production output regardless of this gate, short of also
 * raising the GLOBAL log level — which would enlarge the log-volume/KVKK
 * surface for the whole application just to see this one temporary signal.
 * `GS1_SCAN_DIAGNOSTICS_ENABLED` is the only switch; it does not read or
 * change `LOG_LEVEL`.
 *
 * @param rawCode resolveScan()'s own `rawCode` parameter, untrimmed.
 * @param code resolveScan()'s `rawCode.trim()` — what the parser actually receives.
 */
export function logGs1ScanDiagnostics(
  rawCode: string,
  code: string,
  result: Gs1ParseResult,
  instance: pino.Logger = logger,
): void {
  if (process.env.GS1_SCAN_DIAGNOSTICS_ENABLED !== '1') return;
  instance.info(
    { gs1ScanDiagnostics: buildGs1ScanDiagnostics(rawCode, code, result) },
    'GS1 scan decode diagnostics (temporary, EPIC-05-GS1-UDI-001-R3)',
  );
}

/**
 * WHICH GS1 DATE RULEBOOK NORAMEDI'S SCAN SURFACE RUNS UNDER — declared once,
 * here, as a constant. This is the answer to "generic GS1 or regulated
 * healthcare UDI?", and it is deliberately a property of the SURFACE.
 *
 * 'regulated_healthcare', because that is what this surface is: the scan path
 * exists to recognise dental and medical-device packaging and turn it into a
 * lot-traceability record. GS1 Healthcare requires a real day 01-31 on AI (11)
 * and AI (17) for regulated healthcare trade items, so a `DD=00` date on this
 * path is refused rather than resolved to a day the manufacturer never printed.
 * Minting a manufacture or expiry date and attaching it to a traceability
 * record is not recoverable at recall time; refusing one is.
 *
 * WHAT THE REFUSAL COSTS, stated honestly: a pre-2025 package that legally
 * carried `DD=00` loses its GS1 identity on this path. It does NOT stop
 * resolving — `malformed` still falls through to the literal-match candidates
 * below, so the code can still match a stored serial, manufacturer barcode or
 * legacy barcode, and the operator can still find and receive the item by hand.
 * It only loses the automatic GTIN/lot/expiry prefill.
 *
 * NOT inferred per scan. There is no product-name, category or GTIN-prefix
 * heuristic anywhere on this path deciding whether a given box is "healthcare";
 * flipping this constant is the only way to change the rulebook, and it is a
 * reviewable one-line change rather than a silent classification.
 */
export const NORAMEDI_GS1_DATE_POLICY: Gs1DatePolicy = 'regulated_healthcare';

/**
 * The decoded package metadata carried back to the caller alongside the match.
 * Dates are ISO strings because this crosses the HTTP boundary verbatim.
 *
 * ADDITIVE: every pre-existing ScanMatch variant keeps its exact shape and
 * gains this as an OPTIONAL field, so a caller written against the previous
 * contract (`custody_qr` / `batch_serial` / `batch_barcode` / `item_barcode` /
 * `not_found`) keeps working byte-for-byte.
 */
export interface Gs1ParsedDto {
  gtin: string | null;
  lot: string | null;
  /** AI (11), ISO-8601 date-time (UTC midnight). */
  manufactureDate: string | null;
  /** AI (17), ISO-8601 date-time (UTC midnight). */
  expiryDate: string | null;
  serial: string | null;
  /** An AI present on the package that this parser deliberately does not interpret. */
  unsupportedAi: string | null;
}

/**
 * WHY THE SCAN CARRIED NO PARSED PACKAGE DATA — EPIC-05-AIDC-001B.
 *
 * The element string decoded cleanly (gs1.ts said `parsed`, or R2 recovery
 * salvaged a checksum-valid GTIN), but the GS1 HEALTHCARE PROFILE refused the
 * COMBINATION of fields — see services/inventory/gs1HealthcareProfile.ts. The
 * refusal is surfaced instead of the prefill so the UI can say WHY the form
 * came back empty rather than showing an unexplained blank; without it the
 * operator sees the same screen as an ordinary unrecognised barcode and has no
 * reason to look at the package.
 *
 * ADDITIVE AND OPTIONAL on every variant, absent by default (wave decision
 * D6): a client written against the previous contract sees the exact same
 * bytes it saw before, because the field is only present when a refusal
 * actually happened. No existing field is removed or retyped.
 *
 * Shape-only, never the payload (wave decision D7): a reason code and the AIs
 * whose combination failed. No GTIN, lot, serial or raw code.
 */
export interface Gs1ProfileRefusalDto {
  reason: Gs1HealthcareProfileRefusal;
  /** The Application Identifiers whose COMBINATION was refused, e.g. ['11','17']. */
  ais: string[];
}

export type ScanMatch =
  | {
      kind: 'custody_qr';
      custodyRecordId: string;
      itemId: string;
      batchId: string | null;
      parsed?: Gs1ParsedDto;
      hibcParsed?: HibcParsedDto;
      profileRefusal?: Gs1ProfileRefusalDto;
    }
  | {
      kind: 'batch_serial';
      batchId: string;
      itemId: string;
      custodyRecordId: string | null;
      parsed?: Gs1ParsedDto;
      hibcParsed?: HibcParsedDto;
      profileRefusal?: Gs1ProfileRefusalDto;
    }
  | {
      kind: 'batch_barcode';
      batchId: string;
      itemId: string;
      custodyRecordId: string | null;
      parsed?: Gs1ParsedDto;
      hibcParsed?: HibcParsedDto;
      profileRefusal?: Gs1ProfileRefusalDto;
    }
  | {
      kind: 'item_barcode';
      itemId: string;
      /**
       * Which catalog column matched. Absent on a pre-GS1 match path only in
       * the sense that older CLIENTS ignore it; the server always sets it.
       * `hibcIdentity` (AIDC-001F) means `productIdScheme`/`productIdValue`,
       * never the legacy `barcode` column.
       */
      matchedBy?: 'gtin' | 'barcode' | 'hibcIdentity';
      parsed?: Gs1ParsedDto;
      hibcParsed?: HibcParsedDto;
      profileRefusal?: Gs1ProfileRefusalDto;
    }
  /**
   * NEW (EPIC-05-GS1-UDI-001). The package was understood — a valid GTIN was
   * decoded — but no product in THIS site claims that GTIN. Distinct from
   * `not_found` (which stays the answer for a code we could not decode at all)
   * because the operator can act on it: map the GTIN to an existing product,
   * or create one. The parsed lot/expiry travels with it so that mapping does
   * not force a rescan.
   */
  | { kind: 'gs1_unmapped'; parsed: Gs1ParsedDto }
  /**
   * NEW (EPIC-05-AIDC-001F). The HIBC sibling of `gs1_unmapped`: the message
   * decoded cleanly (LIC+PCN+unit-of-measure, the HIBC product identity — see
   * hibc.ts) but no product in THIS site claims that identity. The operator
   * can map it to an existing product or create one, exactly as for
   * `gs1_unmapped`; the decoded lot/serial travel with it so mapping never
   * forces a rescan. GS1 and HIBC classification are mutually exclusive
   * (aidcClassifier.ts precedence), so a match is never both `gs1_unmapped`
   * and `hibc_unmapped`.
   */
  | { kind: 'hibc_unmapped'; hibcParsed: HibcParsedDto }
  /**
   * NEW (EPIC-05-INV-CUSTODY-UX-RBAC-001, Section H). `InventoryBatch`'s
   * canonical identity is `@@unique([siteId, itemId, serialNo])` — a
   * serial number is only guaranteed unique WITHIN one item, never across
   * different items in the same clinic (this is deliberate: see the
   * `add_epic05_inventory_procurement` migration's own comment). A scanned
   * serial with no other identifying context (no GTIN, no manufacturer
   * barcode match) can therefore legitimately match more than one physical
   * unit belonging to DIFFERENT products. Silently returning whichever row
   * the database happened to return first — the previous behavior — risks
   * resolving a scan to the wrong product's batch/custody chain. This is
   * refused instead: the operator must disambiguate (typically by also
   * scanning/selecting the product), never NoraMedi guessing on their
   * behalf.
   */
  | { kind: 'ambiguous_serial'; serialNo: string; candidates: Array<{ batchId: string; itemId: string }> }
  | { kind: 'not_found'; hibcParsed?: HibcParsedDto; profileRefusal?: Gs1ProfileRefusalDto };

/**
 * A NoraMedi-issued scan identifier, unique per clinic in practice via
 * crypto.randomUUID()'s collision odds, and unique in fact via the DB's
 * `@@unique([siteId, qrCode])` constraint on InventoryCustodyRecord —
 * which is the actual guarantee, not this function. Deliberately encodes NO
 * tenant/clinic data into the string itself (do not "helpfully" prefix it
 * with a clinic id or similar — that would leak tenant identifiers into a
 * value that gets printed on a physical label and photographed).
 */
export function generateParcelQrCode(): string {
  return `NM-${crypto.randomUUID()}`;
}

/**
 * BACKWARD-COMPATIBLE SHIM for the pre-GS1-UDI-001 four-AI parser.
 *
 * Kept because it is exported API and its "returns null rather than throwing,
 * so the caller can still try a literal match" contract is pinned by
 * tests/inventoryCustodyFlow.test.ts. It now delegates to the validating
 * parser in gs1.ts, which means a malformed element string yields null here
 * (previously: a silently truncated field) — strictly safer, and the literal
 * fallback below is unchanged either way.
 *
 * New code should call parseGs1ElementString() and get the three-way result.
 */
export function parseGs1(
  rawCode: string,
): { gtin?: string; lot?: string; expiry?: string; serial?: string } | null {
  const result = parseGs1ElementString(rawCode, {
    referenceYear: currentGs1ReferenceYear(),
    datePolicy: NORAMEDI_GS1_DATE_POLICY,
  });
  if (result.status !== 'parsed') return null;
  const f: Gs1Fields = result.fields;
  const out: { gtin?: string; lot?: string; expiry?: string; serial?: string } = {};
  if (f.gtin) out.gtin = f.gtin;
  if (f.lot) out.lot = f.lot;
  if (f.expiryDate) out.expiry = toGs1DateString(f.expiryDate);
  if (f.serial) out.serial = f.serial;
  return Object.keys(out).length > 0 ? out : null;
}

/** Date -> the YYMMDD form AI (17)/(11) carry, for the compatibility shim above. */
function toGs1DateString(date: Date): string {
  const yy = String(date.getUTCFullYear() % 100).padStart(2, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  return `${yy}${mm}${dd}`;
}

function toParsedDto(fields: Gs1Fields, unsupportedAi: string | null): Gs1ParsedDto {
  return {
    gtin: fields.gtin,
    lot: fields.lot,
    manufactureDate: fields.manufactureDate ? fields.manufactureDate.toISOString() : null,
    expiryDate: fields.expiryDate ? fields.expiryDate.toISOString() : null,
    serial: fields.serial,
    unsupportedAi,
  };
}

/**
 * EPIC-05-AIDC-001E (base) / R1 (expiry date) / R2 (manufacture date,
 * quantity) — the decoded HIBC package metadata carried back to the caller
 * alongside the match. Deliberately its OWN shape, not folded into
 * `Gs1ParsedDto`: HIBC has no GTIN (hibc.ts's THE BLOCKER — see the module
 * header), so forcing it into the GS1 shape would mean either inventing a
 * `gtin` field HIBC never produces or silently renaming HIBC's own
 * LIC/PCN/unit-of-measure vocabulary to look GS1-shaped. Neither is reuse;
 * both would be a fork wearing GS1's name. `lic`/`pcn`/`unitOfMeasure` are
 * ALWAYS present together on a decode (hibc.ts's primary data structure is
 * never partial); `lot`/`serial` mirror `HibcFields` exactly (serial may now
 * additionally arrive from a supplemental `/S`, R2 — still at most one
 * non-null pairing with lot). `expiryDate`/`manufactureDate` mirror
 * `Gs1ParsedDto`'s own ISO-8601 representation exactly, so a frontend that
 * already knows how to render one GS1 date renders an HIBC one with the same
 * helper (see gs1Scan.ts#formatGs1Date) — each is `null` when hibc.ts decoded
 * no such field, never invented. `quantity` (R2) is DISPLAY-ONLY package
 * metadata (see hibc.ts's QUANTITY MAPPING POLICY) — nothing in this file or
 * gs1Scan.ts's receive-payload builder maps it onto a stock quantity.
 */
export interface HibcParsedDto {
  lic: string;
  pcn: string;
  unitOfMeasure: string;
  lot: string | null;
  serial: string | null;
  expiryDate: string | null;
  manufactureDate: string | null;
  quantity: number | null;
}

function toHibcParsedDto(fields: HibcFields): HibcParsedDto {
  return {
    lic: fields.lic,
    pcn: fields.pcn,
    unitOfMeasure: fields.unitOfMeasure,
    lot: fields.lot,
    serial: fields.serial,
    expiryDate: fields.expiryDate ? fields.expiryDate.toISOString() : null,
    manufactureDate: fields.manufactureDate ? fields.manufactureDate.toISOString() : null,
    quantity: fields.quantity,
  };
}

/**
 * EPIC-05-AIDC-001F — the closed vocabulary for `InventoryItem.productIdScheme`.
 * Exactly one member today; a future non-GTIN standard adds a member here
 * rather than a new column.
 */
export const HIBC_PRODUCT_ID_SCHEME = 'HIBC_LIC_PCN' as const;

/**
 * The canonical `productIdValue` for an HIBC identity: `lic + pcn +
 * unitOfMeasure`, concatenated exactly as hibc.ts decodes them. Lossless and
 * unambiguous — LIC is always exactly 4 characters and unit-of-measure is
 * always exactly the last character of hibc.ts's primary data structure, so
 * whatever remains between them is PCN, exactly reproducing the original
 * primary-data split. Never derived from, or converted toward, a GTIN (D8).
 */
export function hibcProductIdValue(fields: Pick<HibcFields, 'lic' | 'pcn' | 'unitOfMeasure'>): string {
  return `${fields.lic}${fields.pcn}${fields.unitOfMeasure}`;
}

function uniqueNonEmpty(values: Array<string | undefined | null>): string[] {
  return Array.from(new Set(values.filter((v): v is string => !!v && v.length > 0)));
}

/**
 * EPIC-05-GS1-UDI-001-R2 — production found a REAL DataMatrix (a checksum-
 * valid GTIN, followed by lot content whose FNC1/ASCII-GS separator did not
 * survive decode) rejected WHOLE: `malformed` on the runaway variable-length
 * AI discarded the GTIN too, even though it had already been independently
 * validated before parsing ever reached the field that failed. The parser is
 * right to refuse guessing where that field ends (FIELD_TOO_LONG) — see
 * gs1.ts's non-negotiable rule against heuristic AI splitting — but throwing
 * away an already-safe GTIN alongside it was an architecture gap, not a
 * safety requirement, and it is what turned a decoded, recognizable package
 * into "Bu barkod sistemde kayıtlı değil" with the whole raw element string
 * dumped into a literal-match attempt.
 *
 * NARROWLY SCOPED (R2 controller-review correction — the first cut of this
 * function recovered on every malformed reason except one exclusion, which
 * is exactly the shape that silently grows to cover a reason it should not).
 * Recovery requires ALL of, positively, not by exclusion:
 *   - the failing AI is a VARIABLE-LENGTH one this parser owns ('10' or '21')
 *   - the reason is SPECIFICALLY `FIELD_TOO_LONG` — an unterminated run past
 *     the max length, which is exactly the "lost separator" shape production
 *     hit, and the only reason where "everything before this field" is known
 *     to be unrelated to why parsing failed
 *   - `partialFields.gtin` is present (AI (01) was read and validated first)
 *
 * Every other malformed reason returns null here, INCLUDING a malformed GTIN
 * itself (GTIN_LENGTH/GTIN_NON_NUMERIC/GTIN_CHECK_DIGIT — there is no GTIN to
 * recover), a bad AI (11)/(17) date (DATE_LENGTH/DATE_NON_NUMERIC/
 * DATE_INVALID_MONTH/DATE_INVALID_DAY — a date failure says nothing about
 * whether the separator ahead of it was lost), an empty variable field
 * (FIELD_EMPTY — that AI was terminated correctly; it is simply invalid), and
 * `DATE_DAY_UNSPECIFIED` — the regulated-healthcare DD=00 REFUSAL (see
 * Gs1DatePolicy above), a reviewed, documented business decision to withhold
 * GS1 identification entirely for a package whose date the standard requires
 * and the label omitted — not a decoder artifact. R2 fixes a decoding-
 * boundary bug; it must not soften that refusal, or any other malformed
 * reason, as a side effect.
 */
export function recoverableGs1Fields(result: Gs1ParseResult): Gs1Fields | null {
  if (result.status === 'parsed') return result.fields;
  if (
    result.status === 'malformed' &&
    (result.ai === '10' || result.ai === '21') &&
    result.reason === 'FIELD_TOO_LONG' &&
    result.partialFields.gtin
  ) {
    return result.partialFields;
  }
  return null;
}

export async function resolveScan(siteId: string, rawCode: string): Promise<ScanMatch> {
  const code = rawCode.trim();
  if (!code) return { kind: 'not_found' };

  // 1. NoraMedi QR — a literal match; GS1 parsing would never produce one of
  // our own generated identifiers, so trying this first is always safe.
  const custody = await prisma.inventoryCustodyRecord.findUnique({
    where: { siteId_qrCode: { siteId, qrCode: code } },
    select: { id: true, itemId: true, batchId: true },
  });
  if (custody) {
    return { kind: 'custody_qr', custodyRecordId: custody.id, itemId: custody.itemId, batchId: custody.batchId };
  }

  // The clock read lives HERE, at the call site, not inside the parser: the
  // parser stays pure and deterministically testable, and the one place that
  // depends on "what year is it" is visible in the resolution path.
  //
  // EPIC-05-AIDC-001A: this is the canonical classifier's one GS1 parse of
  // `code` — resolveScan() must NOT also call parseGs1ElementString itself
  // (see aidcClassifier.ts's "NO DOUBLE GS1 PARSE"). classification.kind is
  // read in exactly ONE place below (the EPIC-05-AIDC-001E HIBC handoff) —
  // see that block's comment for why that one exception is reviewed and safe.
  //
  // EPIC-05-AIDC-001E-R4: the classifier is handed `rawCode` (RAW, untrimmed)
  // here, NOT `code`. This changes NOTHING for any non-HIBC classification:
  // `classifyAidcPayload` computes its own `normalizedRaw = rawCode.trim()`
  // internally, which is byte-identical to `code` above (trim is idempotent),
  // so `classification.gs1Probe`, every candidate list built below, and every
  // DB lookup's siteId predicate are exactly what they were before this
  // round. The ONE thing this DOES change: the classifier's HIBC branch now
  // decodes the EXACT payload (hibc.ts#parseHibc, HIBC_EXACT_INPUT) instead of
  // the trimmed one — ANSI/HIBC 2.6 allows SPACE as a legal Modulo-43 check
  // character, and forcing HIBC decoding through `code` would silently
  // discard a standards-valid message's real final character. DB/literal
  // matching below deliberately KEEPS using `code` (`rawCode.trim()`) — see
  // hibc.ts's EPIC-05-AIDC-001E-R4 UPDATE / RAW_PERSISTENCE_POLICY for why
  // that is unchanged and reviewed, not an oversight.
  const classification = classifyAidcPayload(rawCode, {
    referenceYear: currentGs1ReferenceYear(),
    datePolicy: NORAMEDI_GS1_DATE_POLICY,
  });
  const parseResult = classification.gs1Probe;
  // TEMPORARY — EPIC-05-GS1-UDI-001-R3, see logGs1ScanDiagnostics above.
  // OFF by default; never runs, let alone logs, without the operator
  // deliberately setting this env var for a bounded production retest.
  // Passes BOTH rawCode (as received) and code (post-.trim()) so the
  // diagnostic can show whether server-side normalization changed the value.
  logGs1ScanDiagnostics(rawCode, code, parseResult);
  const elementStringGs1 = recoverableGs1Fields(parseResult);

  /**
   * EPIC-05-AIDC-001D-R1 — the resolver's read of `classification.digitalLink`
   * (see the module header's "GS1 DIGITAL LINK GTIN WIRING"). `classification
   * .digitalLink` only exists on the `GS1_DIGITAL_LINK_CANDIDATE` branch of the
   * discriminated union aidcClassifier.ts returns, so narrowing on `kind` is the
   * only way to read it — there is no second Digital Link parse here (mirrors
   * "NO DOUBLE GS1 PARSE"). `digitalLinkDecoded` is null for a `refused` Digital
   * Link URI (fail-closed — see gs1DigitalLink.ts) exactly as `elementStringGs1`
   * is null for a malformed/unrecoverable GS1 element-string read.
   */
  const digitalLinkDecoded =
    classification.kind === 'GS1_DIGITAL_LINK_CANDIDATE' && classification.digitalLink.status === 'decoded'
      ? classification.digitalLink
      : null;

  /**
   * EPIC-05-AIDC-001D-R1 — the canonical decoded fields for this scan, from
   * whichever structured carrier produced them. GS1_ELEMENT_STRING and
   * GS1_DIGITAL_LINK_CANDIDATE are mutually exclusive per aidcClassifier.ts's
   * precedence (an http(s) URL never itself parses as a GS1 element string),
   * so at most one of the two ever contributes here. Everything downstream —
   * the healthcare profile, `parsed`, `serialCandidates`, `barcodeCandidates`,
   * `gtinCandidates` — reads only this `gs1` variable and does not know or
   * care which carrier produced it, which is what makes this ADDITIVE WIRING
   * rather than a parallel Digital Link resolution path.
   */
  const gs1 = elementStringGs1 ?? digitalLinkDecoded?.fields ?? null;

  /**
   * EPIC-05-AIDC-001E — the ONE OTHER `classification.kind` comparison in this
   * file (pinned by inventoryLinearBarcodeCarrier.test.ts R1). `classification.hibc`
   * only exists on the `HIBC_CANDIDATE` branch of the discriminated union
   * aidcClassifier.ts returns, so narrowing on `kind` is the only way to read
   * it — there is no second HIBC parse here (mirrors "NO DOUBLE GS1 PARSE").
   * `hibcDecoded` is null for a `refused` HIBC message (fail-closed — see
   * hibc.ts) exactly as `gs1` is null for a malformed/unrecoverable GS1 read.
   */
  const hibcDecoded =
    classification.kind === 'HIBC_CANDIDATE' && classification.hibc.status === 'decoded'
      ? classification.hibc
      : null;
  const hibcParsed = hibcDecoded ? toHibcParsedDto(hibcDecoded.fields) : null;
  const hibcMeta = hibcParsed ? { hibcParsed } : {};

  /**
   * EPIC-05-AIDC-001B — THE GS1 HEALTHCARE PROFILE, applied here and only here.
   *
   * gs1.ts answered "is each field individually well-formed". This answers "is
   * the COMBINATION coherent" — today: a production date strictly after the
   * expiration date, which is two valid GS1 dates describing an impossible
   * package (see gs1HealthcareProfile.ts). It runs under the rulebook THIS
   * SURFACE declared, which is why the check is written against
   * NORAMEDI_GS1_DATE_POLICY rather than assumed: flipping that one constant
   * back to 'generic' turns the whole profile layer off in one reviewable
   * place, exactly as it does the DD=00 refusal.
   *
   * WHAT A REFUSAL DOES: it suppresses `parsed` — the prefill DTO — and
   * nothing else. Prefill is precisely the path by which a
   * manufacture-after-expiry pair would reach an InventoryBatch: the operator
   * accepts a form that came back filled in, and a date nobody typed becomes a
   * traceability record. Withholding it costs seconds of typing; persisting it
   * is not recoverable at recall time. Suppressing `parsed` also removes the
   * `gs1_unmapped` "map this GTIN to a product" offer below, which is
   * deliberate: that offer writes a permanent product-identity mapping off the
   * back of a package this profile just said it does not trust.
   *
   * WHAT A REFUSAL MUST NOT DO (wave decision D4, and the reason the two
   * assignments below are ordered this way): it must not change resolution.
   * `serialCandidates`, `barcodeCandidates` and `gtinCandidates` are all
   * built from `gs1` — the RECOVERED FIELDS — and never from `parsed`, so a
   * refusal leaves every candidate list, every DB lookup, every siteId
   * predicate and the whole 1..5 precedence byte-identical to today. A refused
   * package is still findable by its stored serial, manufacturer barcode, GTIN
   * or legacy barcode. A refusal costs the prefill, never the operator's
   * ability to find the item.
   */
  const profile =
    gs1 !== null && NORAMEDI_GS1_DATE_POLICY === 'regulated_healthcare'
      ? evaluateGs1HealthcareProfile(gs1, { datePolicy: NORAMEDI_GS1_DATE_POLICY })
      : null;
  const profileRefusal: Gs1ProfileRefusalDto | null =
    profile !== null && profile.status === 'refused'
      ? { reason: profile.reason, ais: [...profile.ais] }
      : null;
  /** Spread into every post-classification return so the UI can explain the empty prefill. */
  const refusalMeta = profileRefusal ? { profileRefusal } : {};

  const parsed =
    gs1 !== null && profileRefusal === null
      ? toParsedDto(gs1, parseResult.status === 'parsed' ? parseResult.unsupportedAi : null)
      : null;

  // EPIC-05-AIDC-001E: `hibcDecoded?.fields.serial` mirrors `gs1?.serial`
  // exactly — same list, same siteId-scoped `inventoryBatch.serialNo`
  // lookup below, same precedence position. GS1 and HIBC classification are
  // mutually exclusive per aidcClassifier.ts's precedence, so at most one of
  // the two ever contributes a value here.
  const serialCandidates = uniqueNonEmpty([gs1?.serial, hibcDecoded?.fields.serial, code]);
  const barcodeCandidates = uniqueNonEmpty([gs1?.gtin, code]);

  /**
   * GTIN candidates are a SEPARATE, narrower list than `barcodeCandidates`.
   * The GS1-decoded GTIN is one; the other is the literal code when — and only
   * when — it is itself a valid GTIN. That second candidate is what makes the
   * EAN-13/UPC-A printed on the same box resolve to the product whose GTIN-14
   * was mapped from a DataMatrix: normalizeGtin() right-aligns both into the
   * same canonical 14-digit identity. A literal that is NOT a valid GTIN never
   * enters this list, so it can never be written to or matched against the
   * gtin column.
   */
  const gtinCandidates = uniqueNonEmpty([gs1?.gtin, normalizeGtin(code)]);

  // 2. Batch serial number. `serialNo` is unique only WITHIN an item
  // (@@unique([siteId, itemId, serialNo])) — see this function's
  // 'ambiguous_serial' ScanMatch variant for why >1 match must be refused
  // rather than resolved to an arbitrary row. `take: 2` is enough to prove
  // "more than one" without fetching every colliding row.
  for (const candidate of serialCandidates) {
    const batches = await prisma.inventoryBatch.findMany({
      where: { siteId, serialNo: candidate },
      select: { id: true, itemId: true },
      take: 2,
    });
    if (batches.length > 1) {
      return {
        kind: 'ambiguous_serial',
        serialNo: candidate,
        candidates: batches.map((b) => ({ batchId: b.id, itemId: b.itemId })),
        ...(parsed ? { parsed } : {}),
        ...hibcMeta,
        ...refusalMeta,
      };
    }
    const batch = batches[0];
    if (batch) {
      const linked = await prisma.inventoryCustodyRecord.findFirst({
        where: { siteId, batchId: batch.id },
        select: { id: true },
      });
      return {
        kind: 'batch_serial',
        batchId: batch.id,
        itemId: batch.itemId,
        custodyRecordId: linked?.id ?? null,
        ...(parsed ? { parsed } : {}),
        ...hibcMeta,
        ...refusalMeta,
      };
    }
  }

  // 3. Batch manufacturer barcode.
  for (const candidate of barcodeCandidates) {
    const batch = await prisma.inventoryBatch.findFirst({
      where: { siteId, manufacturerBarcode: candidate },
      select: { id: true, itemId: true },
    });
    if (batch) {
      const linked = await prisma.inventoryCustodyRecord.findFirst({
        where: { siteId, batchId: batch.id },
        select: { id: true },
      });
      return {
        kind: 'batch_barcode',
        batchId: batch.id,
        itemId: batch.itemId,
        custodyRecordId: linked?.id ?? null,
        ...(parsed ? { parsed } : {}),
        ...hibcMeta,
        ...refusalMeta,
      };
    }
  }

  // 4. Item GTIN — the deliberate product-identity mapping (GS1-UDI-001).
  for (const candidate of gtinCandidates) {
    const item = await prisma.inventoryItem.findFirst({
      where: { siteId, gtin: candidate },
      select: { id: true },
    });
    if (item) {
      return { kind: 'item_barcode', itemId: item.id, matchedBy: 'gtin', ...(parsed ? { parsed } : {}), ...hibcMeta, ...refusalMeta };
    }
  }

  // 5. Item barcode — legacy free-text column, unchanged.
  for (const candidate of barcodeCandidates) {
    const item = await prisma.inventoryItem.findFirst({
      where: { siteId, barcode: candidate },
      select: { id: true },
    });
    if (item) {
      return { kind: 'item_barcode', itemId: item.id, matchedBy: 'barcode', ...(parsed ? { parsed } : {}), ...hibcMeta, ...refusalMeta };
    }
  }

  // 6. Item HIBC identity (AIDC-001F) — the smallest safe insertion: steps
  // 1-5 above are byte-for-byte unchanged, so no scan that resolved before
  // this task resolves differently now. Only reached when hibc.ts fully
  // decoded a message (never for a `refused` one — fail-closed, same
  // discipline as every other HIBC branch in this file).
  if (hibcDecoded) {
    const productIdValue = hibcProductIdValue(hibcDecoded.fields);
    const item = await prisma.inventoryItem.findFirst({
      where: { siteId, productIdScheme: HIBC_PRODUCT_ID_SCHEME, productIdValue },
      select: { id: true },
    });
    if (item) {
      return { kind: 'item_barcode', itemId: item.id, matchedBy: 'hibcIdentity', ...(parsed ? { parsed } : {}), ...hibcMeta, ...refusalMeta };
    }
  }

  // Understood the package, but no product in THIS site claims that GTIN.
  // Requires a GTIN specifically: a GS1 string carrying only a lot or a serial
  // identifies no product, so there is nothing for an operator to map.
  // A profile refusal cannot reach this branch — it nulls `parsed` above, on
  // purpose: 'gs1_unmapped' is the mapping OFFER, and a package the profile
  // refused must not become a permanent product-identity mapping.
  if (parsed && parsed.gtin) return { kind: 'gs1_unmapped', parsed };

  // HIBC sibling of the GTIN offer above: the identity decoded cleanly but no
  // product in THIS site claims it yet — offer the mapping, never a guess.
  if (hibcParsed) return { kind: 'hibc_unmapped', hibcParsed };

  return { kind: 'not_found', ...hibcMeta, ...refusalMeta };
}

export async function resolveScanBatch(
  siteId: string,
  codes: string[],
): Promise<Array<{ code: string } & ScanMatch>> {
  const results: Array<{ code: string } & ScanMatch> = [];
  for (const code of codes) {
    const match = await resolveScan(siteId, code);
    results.push({ code, ...match });
  }
  return results;
}
