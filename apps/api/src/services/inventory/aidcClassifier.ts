// Ported from NoraMedi server/src/services/inventory/aidcClassifier.ts @35fe2b53 — pure module; clinic wording → site, no logic changes.
/**
 * aidcClassifier.ts — EPIC-05-AIDC-001A canonical AIDC payload classifier.
 *
 * FOUNDATION ONLY. This module answers exactly one question — "what kind of
 * thing IS this scanned string?" — and answers nothing else. It is the single
 * place later tasks (Türkiye GS1 healthcare profile hardening, Code128/EAN/
 * plain-GTIN support, a real GS1 Digital Link decoder, a real HIBC decoder)
 * will extend, so that classification logic stops being re-derived ad hoc
 * inside resolution code every time a new payload shape shows up.
 *
 * PURITY (non-negotiable, matches gs1.ts and traceabilityInput.ts): no Prisma
 * import, no network I/O, no filesystem, no siteId, no tenant resolution,
 * no permissions, no inventory mutation. Given the same input and options
 * this always returns the same output. It never throws — see the adversarial
 * suite in inventoryAidcClassifier.test.ts.
 *
 * CARRIER vs PAYLOAD. `carrierHint` is an OPTIONAL passthrough for a physical
 * symbology name (QR / DataMatrix / Code128 / EAN-13 / ...) if a caller's
 * decoder genuinely reports one. Nothing in this codebase supplies one today
 * (server/src/routes/inventoryScan.ts only ever receives a decoded string —
 * see the evidence doc for the falsification). This module NEVER infers a
 * carrier from payload shape; an omitted hint is echoed back as the
 * "not stated" marker, never guessed as "this looks like a DataMatrix".
 * EPIC-05-AIDC-001C gave that concept a documented home in
 * services/inventory/aidcCarrier.ts (the OPEN vocabulary, plus the reasons the
 * two halves must not be mixed) and made the rule EXECUTABLE: a source
 * tripwire in inventoryLinearBarcodeCarrier.test.ts asserts that no symbology
 * name from that vocabulary appears anywhere in THIS file's executable code,
 * so a future "detect the carrier from the payload" shortcut fails a test
 * rather than passing review. The hint itself is still never validated against
 * that vocabulary — an unrecognised carrier name is echoed verbatim.
 *
 * REUSE, NOT FORK. GS1 element-string parsing is delegated entirely to
 * gs1.ts#parseGs1ElementString — this module owns none of that logic and
 * duplicates none of it. GTIN canonicalization is delegated to
 * gs1.ts#normalizeGtin for exactly the same reason. Two AI parsers, or two
 * check-digit algorithms, is how they drift; there must be exactly one of
 * each in this codebase.
 *
 * HIBC_CANDIDATE IS NO LONGER SIGNATURE-ONLY (EPIC-05-AIDC-001E).
 * ---------------------------------------------------------------
 * The `kind` NAME and the `candidateLic` field are kept unchanged (D6), but the
 * branch now delegates to services/inventory/hibc.ts#parseHibc, a pure decoder
 * that splits LIC / PCN / unit-of-measure, splits primary from secondary and
 * (as of EPIC-05-AIDC-001E-R2) any chained supplemental data, validates the
 * HIBC character set, and reads a lot, a serial, an expiry date (R1), and now
 * (R2) a manufacture date and a package quantity from the secondary and
 * supplemental data identifiers. Read that module's header for exactly which
 * HIBC structures are supported and on what evidence, for the things it still
 * REFUSES rather than guesses (hour-bearing dated formats, the check
 * character's VALUE, an unrecognised supplemental identifier), and for THE
 * BLOCKER: an HIBC LIC+PCN is not a GTIN and this repo has no non-GTIN
 * product-identifier column, so NO GTIN IS EVER INVENTED FOR ONE (wave
 * decision D8) and a HIBC package still resolves only by literal match.
 * Three properties of the integration:
 *
 *   THE BRANCH IS UNCHANGED IN MEMBERSHIP. parseHibc's `not_hibc` outcome
 *   reproduces this file's former `^\+[A-Z][A-Z0-9]{3}` signature exactly, so
 *   the set of payloads classified HIBC_CANDIDATE is byte-for-byte the same set
 *   as before this task. `+1234` is still not promoted; `+A123`/`+ABCD` are
 *   still HIBC_CANDIDATE — they now additionally carry a REFUSED decode instead
 *   of passing with no validation at all.
 *
 *   `candidateLic` SURVIVES A REFUSAL — deliberately the OPPOSITE of the
 *   Digital Link branch's `candidateGtin`, and for a stated reason. The two
 *   fields are different kinds of thing: `candidateGtin` was a check-digit
 *   VERIFIED identity, so continuing to hand it back out of a URI whose other
 *   identity fields were refused would be a half-decoded identity. `candidateLic`
 *   has always been documented as an UNVALIDATED syntax signature that makes no
 *   identity claim — it is the branch key, not a decode product — so preserving
 *   it costs no truthfulness and keeps every pre-001E consumer working
 *   byte-for-byte.
 *
 *   FAIL CLOSED, NOT DOWNGRADED. A payload that looks like HIBC and fails
 *   validation stays HIBC_CANDIDATE with a `refused` `hibc`. It is never
 *   re-reported as PLAIN_GTIN or GENERIC_LITERAL — the same rule
 *   MALFORMED_STRUCTURED and the Digital Link branch follow.
 *
 * GS1_DIGITAL_LINK_CANDIDATE IS NO LONGER CANDIDATE-ONLY (EPIC-05-AIDC-001D).
 * ------------------------------------------------------------------------
 * The `kind` NAME is kept — renaming it would break every existing consumer for
 * no behavioural gain (wave decision D6) — but the branch now delegates to
 * services/inventory/gs1DigitalLink.ts#parseGs1DigitalLink, a pure decoder that
 * reads the path key qualifiers AI (10)/(21), the query data attributes
 * AI (11)/(17), percent-decodes correctly, and fails closed on a duplicate or
 * misplaced AI. Read that module's header for exactly which Digital Link syntax
 * is supported, the evidence for each decision, and what was deliberately left
 * unsupported rather than guessed. Three properties of the integration:
 *
 *   ADDITIVE. `candidateGtin` is unchanged in TYPE and unchanged in VALUE for
 *   every payload that decodes: it is the same GTIN, canonicalized by the same
 *   gs1.ts#normalizeGtin. The decode itself arrives on a NEW `digitalLink`
 *   field, so an existing consumer that only reads `candidateGtin` keeps
 *   working byte-for-byte.
 *
 *   FAIL CLOSED, NOT DOWNGRADED. A payload that looks like a Digital Link and
 *   fails validation stays GS1_DIGITAL_LINK_CANDIDATE with a `refused`
 *   `digitalLink` and `candidateGtin: null`. It is never quietly re-reported as
 *   GENERIC_URL or PLAIN_GTIN — the same rule MALFORMED_STRUCTURED follows, for
 *   the same reason. This is the ONE intentional `candidateGtin` behaviour
 *   change: a URI whose GTIN is fine but whose qualifiers are duplicated or
 *   misplaced used to hand back that GTIN, and now hands back null. Reporting a
 *   verified GTIN out of a URI whose identity fields we refused to read is
 *   exactly the half-decoded identity this task exists to remove.
 *
 *   THE SIGNATURE WIDENED, DELIBERATELY AND BOUNDEDLY. It used to require the
 *   /01/ segment to be GTIN-SHAPED digits, so `/01/ABC` fell through to
 *   GENERIC_URL — a Digital Link with an unreadable primary key, silently
 *   reported as a marketing link. The signature is now "the path begins
 *   `/01/`", and the GTIN check is a refusal rather than a non-match. It is
 *   still ANCHORED AT THE START of the path, so an ordinary dated URL
 *   (`/2024/01/15/post`) is untouched — see gs1DigitalLink.ts's "path prefix"
 *   non-goal for why scanning the whole path was rejected.
 *
 * PRECEDENCE (falsified against current production behaviour — see the
 * evidence doc for the worked examples this order was checked against):
 *
 *   1. UNKNOWN / EMPTY            — nothing to classify
 *   2. NORAMEDI_INTERNAL          — NM-/SA-/PI- prefix (own custody QR)
 *   3. GS1_ELEMENT_STRING         — parseGs1ElementString() succeeded
 *   4. PLAIN_GTIN (whole-payload) — parseGs1ElementString() failed, but the
 *                                   ENTIRE payload is itself a check-digit-valid
 *                                   GTIN. See "THE LEADING-01 COLLISION" below.
 *   5. MALFORMED_STRUCTURED       — parseGs1ElementString() claimed GS1 and failed
 *   6. GS1_DIGITAL_LINK_CANDIDATE — http(s) URL whose path begins "/01/", as
 *                                   decided by gs1DigitalLink.ts; reached
 *                                   whether that URI DECODES or is REFUSED
 *   7. HIBC_CANDIDATE             — '+' + 4-char LIC-shaped primary-data prefix,
 *                                   as decided by hibc.ts; reached whether that
 *                                   message DECODES or is REFUSED
 *   8. PLAIN_GTIN                 — normalizeGtin() succeeded on the literal
 *   9. GENERIC_URL                — any other http(s) URL
 *  10. GENERIC_LITERAL            — everything else (legacy barcode, SKU, ...)
 *
 * THE LEADING-01 COLLISION — EPIC-05-AIDC-001C, step 4 above.
 * ----------------------------------------------------------
 * A GS1 element string begins with an Application Identifier, and AI (01) is
 * literally the two characters "01". A bare linear-barcode GTIN whose own
 * digits happen to START "01" is therefore read by the GS1 probe as AI (01),
 * which then demands 14 more digits, finds fewer, and reports GTIN_LENGTH.
 * All four GTIN lengths are affected — falsified empirically before the fix,
 * with check-digit-valid fixtures generated by this repo's own mod-10:
 *
 *     GTIN-8   "01234565"       -> MALFORMED_STRUCTURED (2 digits left over)
 *     GTIN-12  "012345678905"   -> MALFORMED_STRUCTURED (10 digits left over)
 *     GTIN-13  "0123456789012"  -> MALFORMED_STRUCTURED (11 digits left over)
 *     GTIN-14  "01234567890128" -> MALFORMED_STRUCTURED (12 digits left over)
 *
 * These are real, ordinary UPC-A/EAN-13 barcodes on real packages. Reporting
 * them as "a corrupted GS1 read" was simply wrong, and it cost the scan-prefill
 * metadata every other plain GTIN gets.
 *
 * THE FIX IS A BOUNDED PRECEDENCE CHANGE, NOT A SOFTENING OF THE RULE.
 * Before returning MALFORMED_STRUCTURED, this module asks gs1.ts#normalizeGtin
 * whether the WHOLE normalized payload is itself a valid GTIN. Only if that
 * succeeds does the payload become PLAIN_GTIN. The evidence for the
 * reclassification is the GTIN's own mod-10 CHECK DIGIT — a property of the
 * data, computed by the one canonical implementation, not a heuristic about
 * what the string "looks like".
 *
 * WHY THIS CANNOT ADMIT A GENUINELY CORRUPTED GS1 READ. The exception requires
 * the ENTIRE payload — every character, with nothing left over — to be exactly
 * 8, 12, 13 or 14 digits AND to satisfy the mod-10 check digit. A truncated
 * element string satisfies neither: it is the AI digits PLUS a partial field,
 * so its total length is essentially never a GTIN length, and even when it is,
 * the check digit of the AI-prefixed concatenation would have to come out
 * right by accident (a 1-in-10 coincidence stacked on top of an exact-length
 * coincidence). A corrupted or partially-read GS1 healthcare DataMatrix is in
 * practice 16+ characters, or contains a separator, or contains non-digits —
 * every one of which fails the /^\d{8}$|^\d{12,14}$/ gate before the check
 * digit is even reached. The residual: a string that IS a valid GTIN is
 * classified as one. That is not a downgrade; it is the correct answer.
 *
 * gs1.ts IS NOT CHANGED BY THIS, on purpose. The parser is still right to call
 * "012345678905" malformed IN ISOLATION — asked "is this a well-formed GS1
 * element string?", the answer really is no. `gs1Probe` therefore keeps
 * carrying that verdict verbatim on the returned classification, for any
 * caller that wants the parser's own opinion (scanResolver.ts's
 * recoverableGs1Fields() reads exactly that). What changed is only which KIND
 * this classifier reports, at this one layer, on the strength of a check digit.
 *
 * STILL NOT SOLVED, and deliberately so: a bare numeric payload beginning
 * "10"/"11"/"17"/"21" can be a SUCCESSFUL GS1 parse (e.g. "1012345678901"
 * parses as lot "12345678901"), so it never reaches step 4 at all. That
 * ambiguity is in the GS1 grammar itself and a successful parse is stronger
 * evidence than a coincidental check digit; overriding it would be the
 * unbounded version of this change. Recorded as a limitation, not fixed here.
 *
 * MALFORMED_STRUCTURED otherwise returns immediately — it is NEVER allowed to
 * fall through to GENERIC_LITERAL, and it reaches PLAIN_GTIN only through the
 * check-digit-evidenced exception above. Silently downgrading a corrupted
 * GS1 read into "just a plain barcode" is exactly the confusion gs1.ts's own
 * `not_gs1` vs `malformed` split exists to prevent; this classifier must not
 * re-introduce it one layer up. (The existing resolver's own INDEPENDENT
 * `normalizeGtin(code)` literal-candidate lookup — scanResolver.ts,
 * `gtinCandidates` — is a different, already-accepted safety net: it can
 * still resolve such a code to a product; it just does so without this
 * classifier's blessing, and without the scan-prefill metadata a genuine GS1
 * read would have carried. Classifier != resolver — see the module header.
 * MALFORMED_STRUCTURED must NOT make scanResolver.ts return early either —
 * the resolver's own literal-match fallbacks are unconditional.)
 *
 * WIRED INTO scanResolver.ts (EPIC-05-AIDC-001A). `resolveScan()` calls
 * `classifyAidcPayload(code, { referenceYear: currentGs1ReferenceYear(),
 * datePolicy: NORAMEDI_GS1_DATE_POLICY })` after its own custody-QR DB lookup
 * (step 1) misses, and reuses the returned `gs1Probe` for
 * `logGs1ScanDiagnostics`, `recoverableGs1Fields` and parsed-DTO construction.
 * It does NOT call `parseGs1ElementString` itself any more — see NO DOUBLE
 * GS1 PARSE below. This wiring changes no resolution precedence, no DB
 * lookup, no fallback rule and no API response shape; it only replaces WHERE
 * the one GS1 parse the resolver always did comes from.
 *
 * NO DOUBLE GS1 PARSE. `gs1Probe` on `AidcClassificationBase` is this
 * module's ONE call to `parseGs1ElementString`, computed unconditionally
 * (even for NORAMEDI_INTERNAL/UNKNOWN, so a caller never has to branch on
 * `kind` before deciding whether the probe exists) and attached to every
 * classification this function returns. A caller that already has an
 * `AidcClassification` must read `.gs1Probe` — never call
 * `parseGs1ElementString` a second time on the same code.
 *
 * THREE NAMES FOR THREE STRINGS (EPIC-05-AIDC-001E-R4). This module now
 * deliberately distinguishes three representations of the same scanned value,
 * named consistently in code comments so a reader never has to re-derive which
 * one a given line is using:
 *
 *   RAW                     — `rawSafe`, exactly as received (coerced from a
 *                             non-string only; never trimmed, never altered).
 *   NORMALIZED_FOR_GENERAL_AIDC — `normalizedRaw` (`rawSafe.trim()`), this
 *                             module's ONE normalization step for every branch
 *                             EXCEPT HIBC: NoraMedi-internal prefix matching,
 *                             the GS1 element-string probe, GS1 Digital Link,
 *                             plain-GTIN and generic-URL/literal fallback.
 *                             Unchanged behaviour, unchanged name, pre-dates
 *                             this round.
 *   HIBC_EXACT_INPUT        — `rawSafe` again, handed to `hibc.ts#parseHibc`
 *                             in place of `normalizedRaw`. See the HIBC branch
 *                             below for why: ANSI/HIBC 2.6 allows SPACE as a
 *                             legal check character, so the HIBC decode must
 *                             never be forced through the trimmed general-AIDC
 *                             representation, which would silently discard
 *                             that character. There is no second, HIBC-only
 *                             normalization invented here — HIBC_EXACT_INPUT
 *                             is exactly RAW, just given its own name at the
 *                             one call site that deliberately does not use
 *                             NORMALIZED_FOR_GENERAL_AIDC.
 */

import { AIDC_CARRIER_UNSPECIFIED } from './aidcCarrier.js';
import { parseGs1DigitalLink, type Gs1DigitalLinkResult } from './gs1DigitalLink.js';
import { parseHibc, type HibcResult } from './hibc.js';
import {
  currentGs1ReferenceYear,
  normalizeGtin,
  parseGs1ElementString,
  type Gs1DatePolicy,
  type Gs1ParseResult,
} from './gs1.js';

/**
 * Prefixes minted ONLY by NoraMedi's own custody-record QR generators:
 *   'NM-' — generateParcelQrCode() (scanResolver.ts), the canonical generator
 *           every new parcel uses today.
 *   'SA-' — STOCK_ASSIGNMENT_QR_PREFIX (custodyService.ts), derived from a
 *           caller-supplied requestId for warehouse stock-assignment
 *           idempotency.
 *   'PI-' — the retired purchase-invoice generator (purchasing.ts). No longer
 *           minted, but existing rows are never rewritten and the resolver
 *           still matches them literally, so the prefix remains a genuine
 *           NoraMedi signature.
 *
 * A match here is a SYNTACTIC signature only. It says nothing about whether a
 * custody record with this exact code exists in the caller's clinic — that DB
 * lookup is, and remains, resolveScan()'s job (step 1, site-scoped).
 */
const NORAMEDI_INTERNAL_PREFIXES = ['NM-', 'SA-', 'PI-'] as const;

export type AidcPayloadKind =
  | 'UNKNOWN'
  | 'NORAMEDI_INTERNAL'
  | 'GS1_ELEMENT_STRING'
  | 'MALFORMED_STRUCTURED'
  | 'GS1_DIGITAL_LINK_CANDIDATE'
  | 'HIBC_CANDIDATE'
  | 'PLAIN_GTIN'
  | 'GENERIC_URL'
  | 'GENERIC_LITERAL';

/** Deterministic classification reasons. No confidence scores — see module header. */
export type AidcClassificationReason =
  | 'EMPTY_INPUT'
  | 'NORAMEDI_PREFIX'
  | 'GS1_PARSED'
  | 'GS1_MALFORMED'
  | 'GS1_DIGITAL_LINK_PATH_MATCH'
  | 'HIBC_PRIMARY_SIGNATURE'
  | 'GTIN_CHECK_DIGIT_VALID'
  | 'URL_SCHEME_MATCH'
  | 'LITERAL_FALLBACK';

interface AidcClassificationBase {
  /** Exactly as received. */
  raw: string;
  /** NORMALIZED_FOR_GENERAL_AIDC — `raw.trim()`, used by every branch except HIBC (EPIC-05-AIDC-001E-R4 — see the module header's "THREE NAMES FOR THREE STRINGS"). Domain-specific normalization (GS1 symbology-prefix/FNC1 stripping) stays inside gs1.ts and is applied only on the GS1_ELEMENT_STRING/MALFORMED_STRUCTURED path. */
  normalizedRaw: string;
  /** The caller-supplied physical-carrier hint, echoed verbatim, or AIDC_CARRIER_UNSPECIFIED if none was supplied. Never inferred from payload shape — see aidcCarrier.ts. */
  carrier: string;
  /**
   * This module's ONE `parseGs1ElementString(normalizedRaw, ...)` call,
   * present on every `kind` — including NORAMEDI_INTERNAL and UNKNOWN, where
   * it is harmlessly `{ status: 'not_gs1' }` (or, for UNKNOWN, the parse of
   * an empty string). A caller that needs this exact parse (scanResolver.ts)
   * MUST reuse it instead of calling `parseGs1ElementString` again — see the
   * module header's "NO DOUBLE GS1 PARSE".
   */
  gs1Probe: Gs1ParseResult;
}

export type AidcClassification = AidcClassificationBase &
  (
    | { kind: 'UNKNOWN'; reason: 'EMPTY_INPUT' }
    | { kind: 'NORAMEDI_INTERNAL'; reason: 'NORAMEDI_PREFIX'; prefix: (typeof NORAMEDI_INTERNAL_PREFIXES)[number] }
    | { kind: 'GS1_ELEMENT_STRING'; reason: 'GS1_PARSED'; gs1: Extract<Gs1ParseResult, { status: 'parsed' }> }
    | { kind: 'MALFORMED_STRUCTURED'; reason: 'GS1_MALFORMED'; gs1: Extract<Gs1ParseResult, { status: 'malformed' }> }
    | {
        kind: 'GS1_DIGITAL_LINK_CANDIDATE';
        reason: 'GS1_DIGITAL_LINK_PATH_MATCH';
        /**
         * GTIN-14, canonicalized and check-digit-verified by gs1.ts#normalizeGtin
         * from the /01/ path segment — or null when the URI did not fully decode.
         * PRE-001D CONSUMERS: unchanged in type, and unchanged in value for every
         * payload that decodes. See the module header for the one intentional
         * change (a refused URI now yields null instead of a GTIN read out of a
         * URI whose identity fields were refused).
         */
        candidateGtin: string | null;
        /**
         * EPIC-05-AIDC-001D — the full semantic decode from
         * gs1DigitalLink.ts#parseGs1DigitalLink. `decoded` carries canonical
         * `Gs1Fields` (GTIN, lot, serial, both dates) plus any AI-shaped key the
         * repo does not model; `refused` names the AI and the half of the URI
         * that failed. It is never `not_digital_link` on this branch — that
         * verdict is what keeps a payload OUT of this branch in the first place.
         */
        digitalLink: Exclude<Gs1DigitalLinkResult, { status: 'not_digital_link' }>;
      }
    | {
        kind: 'HIBC_CANDIDATE';
        reason: 'HIBC_PRIMARY_SIGNATURE';
        /**
         * The 4-character LIC-shaped prefix as read, unvalidated against any
         * HIBCC registry. PRE-001E CONSUMERS: unchanged in type AND unchanged
         * in value for every payload, including a refused one — see the module
         * header for why this field survives a refusal while the Digital Link
         * branch's `candidateGtin` does not.
         */
        candidateLic: string;
        /**
         * EPIC-05-AIDC-001E (base) / R1 (expiry date) — the full structural
         * decode from hibc.ts#parseHibc. `decoded` carries `HibcFields` (LIC,
         * PCN, unit-of-measure, a lot OR a serial from the secondary
         * structure, and an optional expiry date decoded from a `$$…`/`$$+…`
         * dated secondary structure) plus the unverified check character;
         * `refused` names the reason and which half of the message failed. It
         * is never `not_hibc` on this branch — that verdict is what keeps a
         * payload OUT of this branch in the first place. THERE IS NO GTIN ON
         * IT, EVER (D8).
         */
        hibc: Exclude<HibcResult, { status: 'not_hibc' }>;
      }
    | { kind: 'PLAIN_GTIN'; reason: 'GTIN_CHECK_DIGIT_VALID'; gtin: string }
    | { kind: 'GENERIC_URL'; reason: 'URL_SCHEME_MATCH' }
    | { kind: 'GENERIC_LITERAL'; reason: 'LITERAL_FALLBACK' }
  );

export interface AidcClassifyOptions {
  /** A physical-carrier/symbology name, ONLY if a real decoder supplied one. Passed through verbatim; never validated against a fixed enum — aidcCarrier.ts's vocabulary is documentation, not a gate — so a genuinely new value is never silently dropped. */
  carrierHint?: string;
  /** GS1 century-determination anchor — see gs1.ts#gs1CenturyYear. Defaults to the current UTC year; tests must pin this explicitly. */
  referenceYear?: number;
  /** Which GS1 DD=00 rulebook the GS1_ELEMENT_STRING/MALFORMED_STRUCTURED branch runs under. Defaults to 'generic' (the GS1 standard's own default) — NOT NoraMedi's scan-surface 'regulated_healthcare' policy, which is a property of THAT surface and must be passed explicitly by a caller that wants it (mirrors gs1.ts's own default). */
  datePolicy?: Gs1DatePolicy;
}

function matchNoraMediPrefix(s: string): (typeof NORAMEDI_INTERNAL_PREFIXES)[number] | null {
  for (const prefix of NORAMEDI_INTERNAL_PREFIXES) {
    if (s.startsWith(prefix) && s.length > prefix.length) return prefix;
  }
  return null;
}

function parseHttpUrl(s: string): URL | null {
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return null;
  }
  return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
}

/**
 * Classify one scanned/typed AIDC payload string. Pure, deterministic,
 * O(n) in `raw`'s length. See the module header for precedence and for why
 * this is not yet called from scanResolver.ts.
 */
export function classifyAidcPayload(raw: string, options: AidcClassifyOptions = {}): AidcClassification {
  const rawSafe = typeof raw === 'string' ? raw : String(raw ?? '');
  const carrier = options.carrierHint && options.carrierHint.length > 0 ? options.carrierHint : AIDC_CARRIER_UNSPECIFIED;
  const normalizedRaw = rawSafe.trim();
  // Resolved ONCE and shared by both decoders below, so a single payload can
  // never be read against two different centuries or two different DD=00
  // rulebooks. The clock read stays visible here rather than inside either pure
  // module — see gs1.ts#currentGs1ReferenceYear.
  const referenceYear = options.referenceYear ?? currentGs1ReferenceYear();
  const datePolicy = options.datePolicy ?? 'generic';
  // The ONE parse of this code — see the module header's "NO DOUBLE GS1
  // PARSE". Computed unconditionally so every returned classification (even
  // NORAMEDI_INTERNAL/UNKNOWN) carries it; parseGs1ElementString never
  // throws, including on an empty string.
  const gs1Probe = parseGs1ElementString(normalizedRaw, { referenceYear, datePolicy });
  const base: AidcClassificationBase = { raw: rawSafe, normalizedRaw, carrier, gs1Probe };

  if (normalizedRaw.length === 0) {
    return { ...base, kind: 'UNKNOWN', reason: 'EMPTY_INPUT' };
  }

  const noraMediPrefix = matchNoraMediPrefix(normalizedRaw);
  if (noraMediPrefix) {
    return { ...base, kind: 'NORAMEDI_INTERNAL', reason: 'NORAMEDI_PREFIX', prefix: noraMediPrefix };
  }

  if (gs1Probe.status === 'parsed') {
    return { ...base, kind: 'GS1_ELEMENT_STRING', reason: 'GS1_PARSED', gs1: gs1Probe };
  }
  if (gs1Probe.status === 'malformed') {
    // EPIC-05-AIDC-001C — THE LEADING-01 COLLISION (see the module header for
    // the full argument and the four falsified fixtures). The ONE bounded
    // exception to "MALFORMED_STRUCTURED never falls through": if the WHOLE
    // normalized payload — every character, nothing left over — is itself a
    // check-digit-valid GTIN, then this was never a broken GS1 read, it was an
    // ordinary linear barcode whose own digits start with the two characters
    // that spell AI (01). The mod-10 check digit computed by gs1.ts is the
    // evidence, and normalizeGtin's /^\d{8}$|^\d{12,14}$/ length gate is what
    // keeps a truncated element string out: it must be EXACTLY a GTIN length
    // and pass the check digit, not merely resemble one.
    //
    // Note the call is on `normalizedRaw`, NOT on any slice of it. Reclassifying
    // on a SUBSTRING would be heuristic splitting — the thing gs1.ts's header
    // forbids outright — and is what would let a genuinely corrupted read
    // through.
    const wholePayloadGtin = normalizeGtin(normalizedRaw);
    if (wholePayloadGtin) {
      return { ...base, kind: 'PLAIN_GTIN', reason: 'GTIN_CHECK_DIGIT_VALID', gtin: wholePayloadGtin };
    }
    // Otherwise it never falls through — see the module header's
    // MALFORMED_STRUCTURED note.
    return { ...base, kind: 'MALFORMED_STRUCTURED', reason: 'GS1_MALFORMED', gs1: gs1Probe };
  }

  // EPIC-05-AIDC-001D — the Digital Link branch is a DELEGATION, not a regex.
  // gs1DigitalLink.ts owns the whole syntax decision; this file only maps its
  // three outcomes onto the classifier's vocabulary. `not_digital_link` falls
  // through (an ordinary URL); BOTH other outcomes stay on this branch, which
  // is what makes a broken Digital Link fail closed instead of being reported
  // as a marketing link. `candidateGtin` is derived from the decode rather than
  // recomputed, so there is exactly one GTIN answer per payload.
  const digitalLink = parseGs1DigitalLink(normalizedRaw, { referenceYear, datePolicy });
  if (digitalLink.status !== 'not_digital_link') {
    return {
      ...base,
      kind: 'GS1_DIGITAL_LINK_CANDIDATE',
      reason: 'GS1_DIGITAL_LINK_PATH_MATCH',
      candidateGtin: digitalLink.status === 'decoded' ? digitalLink.fields.gtin : null,
      digitalLink,
    };
  }

  // EPIC-05-AIDC-001E — the HIBC branch is a DELEGATION, not a regex. hibc.ts
  // owns the whole structural decision; this file only maps its three outcomes
  // onto the classifier's vocabulary. `not_hibc` falls through (an ordinary
  // literal); BOTH other outcomes stay on this branch, which is what makes a
  // broken HIBC message fail closed instead of being reported as a plain
  // barcode. `candidateLic` is taken from the decode's own branch key rather
  // than re-sliced here, so there is exactly one LIC answer per payload.
  //
  // EPIC-05-AIDC-001E-R4 — HIBC_EXACT_INPUT, NOT `normalizedRaw`. Every OTHER
  // branch above reads `normalizedRaw` (RAW, trimmed — see the field comment
  // above). This one deliberately reads `rawSafe` (RAW, untrimmed) instead:
  // ANSI/HIBC 2.6 defines SPACE as a legal Modulo-43 check character, so
  // forcing this decode through the trimmed general-AIDC representation would
  // silently discard a standards-valid message's real final character before
  // hibc.ts's own checksum gate ever saw it (see hibc.ts's EPIC-05-AIDC-001E-
  // R4 UPDATE for the full argument and why this does not reopen a transport-
  // garbage problem). This is the ONE place in this module that reads
  // `rawSafe` instead of `normalizedRaw` for a classification decision —
  // every branch ABOVE this one (NoraMedi-internal, GS1, GS1 Digital Link,
  // and the EMPTY_INPUT check) still runs on `normalizedRaw` exactly as
  // before, so a payload's PRECEDENCE never changes: HIBC is only ever
  // attempted after every prior branch has already said no on the trimmed
  // value.
  const hibc = parseHibc(rawSafe, { referenceYear });
  if (hibc.status !== 'not_hibc') {
    return { ...base, kind: 'HIBC_CANDIDATE', reason: 'HIBC_PRIMARY_SIGNATURE', candidateLic: hibc.candidateLic, hibc };
  }

  const gtin = normalizeGtin(normalizedRaw);
  if (gtin) {
    return { ...base, kind: 'PLAIN_GTIN', reason: 'GTIN_CHECK_DIGIT_VALID', gtin };
  }

  // Reached only when gs1DigitalLink.ts already said `not_digital_link`, so this
  // is genuinely "some other http(s) URL". The second URL parse is deliberate:
  // the Digital Link decoder takes a STRING and owns its own containment, which
  // is what lets it be tested and reasoned about without a URL object.
  if (parseHttpUrl(normalizedRaw)) {
    return { ...base, kind: 'GENERIC_URL', reason: 'URL_SCHEME_MATCH' };
  }

  return { ...base, kind: 'GENERIC_LITERAL', reason: 'LITERAL_FALLBACK' };
}
