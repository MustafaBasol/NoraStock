// Ported from NoraMedi server/src/services/inventory/gs1.ts @35fe2b53 — pure module; clinic wording → site, no logic changes.
/**
 * gs1.ts — EPIC-05-GS1-UDI-001 GS1 / UDI element-string parsing.
 *
 * WHY THIS FILE EXISTS (and why it is not a general GS1 library)
 * -------------------------------------------------------------
 * scanResolver.ts already carried a pragmatic four-AI parser inline. That was
 * enough to *match* a scanned string against stored identifiers, which is all
 * US-05.5 needed. It is not enough for GS1/UDI product recognition, which has
 * to hand the operator the package's own metadata — GTIN, lot, manufacture
 * date, expiry — and drive a stock receipt from it. Two properties the inline
 * parser did not have are load-bearing for that:
 *
 *   1. It never *validated*. `parseGs1('01' + '123')` returned a 3-character
 *      "GTIN". A short/garbled read therefore produced a confident-looking,
 *      wrong identifier, and the only thing that saved us was that nothing
 *      matched it. Once a GTIN is a catalog key that maps a scanned package to
 *      a product a clinician will use on a patient, a mis-sliced identifier
 *      that happens to collide with a real mapping is a safety problem, not a
 *      lookup miss. So: fixed-length AIs are length- and charset-checked, the
 *      GTIN's mod-10 check digit is verified, and dates are calendar-validated.
 *      Anything that fails is `malformed` — never a partial "best guess".
 *
 *   2. It returned raw 6-character date strings with no calendar meaning. Giving
 *      them one means committing to GS1's century determination and to a DD=00
 *      rule, both of which are policy inputs rather than parser opinions — see
 *      gs1CenturyYear() and Gs1DatePolicy.
 *
 * Deliberately bounded: this parses the five AIs NoraMedi's inventory model can
 * actually represent (01/10/11/17/21) and stops — cleanly, without mis-slicing
 * — at anything else. It is not a route to a full GS1 Application Identifier
 * table, and it must not grow into one without a real requirement per AI.
 *
 * TENANCY: none. This module is pure string/date logic — no prisma import, no
 * clinic, no I/O. That is what makes it exhaustively testable offline, and it
 * is the reason the tenant-scoping rules live entirely in scanResolver.ts.
 */

/** FNC1 / ASCII GS (29) — the variable-length field terminator in a GS1 element string. */
export const GS1_GROUP_SEPARATOR = String.fromCharCode(29);

/** AIs this parser understands. Everything else terminates parsing (see `unsupportedAi`). */
export const GS1_SUPPORTED_AIS = ['01', '10', '11', '17', '21'] as const;

/**
 * Fixed-length AIs, by data length (excluding the two AI digits). A fixed-length
 * AI is NOT followed by a separator in a well-formed element string, but some
 * encoders emit one anyway, so `parseGs1ElementString` tolerates (and skips) a
 * stray separator after any field.
 */
const FIXED_LENGTH_AIS: Readonly<Record<string, number>> = Object.freeze({
  '01': 14, // GTIN-14
  '11': 6, // Production/manufacture date, YYMMDD
  '17': 6, // Expiration/use-by date, YYMMDD
});

/**
 * Variable-length AIs, terminated by FNC1/GS or end-of-string, with their GS1 max length.
 *
 * EXPORTED (EPIC-05-AIDC-001D) so a second syntax for the SAME AIs — a GS1
 * Digital Link URI, where AI (10)/(21) arrive as path segments instead of
 * separator-terminated fields — reuses this table instead of writing "20" out a
 * second time. Wave decision D1: one owner per rule. The parsing below is
 * unchanged; only the visibility of the table changed.
 */
export const GS1_VARIABLE_LENGTH_AI_MAX_LENGTHS: Readonly<Record<string, number>> = Object.freeze({
  '10': 20, // Batch/lot number
  '21': 20, // Serial number
});

/** The parsed, validated payload of one scanned GS1 element string. */
export interface Gs1Fields {
  /** Canonical GTIN-14 (zero-padded, check digit verified). */
  gtin: string | null;
  lot: string | null;
  /** AI (11), as a UTC calendar date. */
  manufactureDate: Date | null;
  /** AI (17), as a UTC calendar date. */
  expiryDate: Date | null;
  serial: string | null;
}

/**
 * Every way this parser can refuse an element string.
 *
 * DUPLICATE_AI (EPIC-05-AIDC-001B) — a supported AI (01/10/11/17/21) appeared
 * more than ONCE in one element string. GS1's General Specifications do not
 * permit repeating any of these AIs within a single element string: each one
 * carries exactly one value for the one trade item / one parcel the string
 * describes. Before this reason existed the loop simply overwrote the field,
 * so `(01)A(01)B` parsed happily with B silently winning and
 * `(10)AAA<GS>(10)BBB` yielded lot "BBB" — a scanner glitch, a concatenation
 * of two symbols, or a genuinely mis-encoded package all resolved to "the last
 * one wins", which is a decision no decoder is entitled to make about which of
 * two printed GTINs identifies the box a clinician is about to open.
 *
 * A REPEAT IS REFUSED EVEN WHEN THE TWO VALUES ARE IDENTICAL. That is
 * deliberate and it is the part most likely to look over-strict, so: the
 * agreement of the two values is not evidence that the string is sound. An
 * element string that repeats an AI is already outside the standard's
 * grammar, which means the parser's positional reasoning about it — where each
 * field starts and ends, whether a separator was lost, whether two symbols were
 * concatenated — no longer rests on anything. "The values happened to match"
 * is a property of THIS payload, not a property the decoder can rely on, and
 * accepting it would mean the refusal is conditional on data rather than on
 * grammar. A refusal here costs the GTIN/lot/expiry prefill and nothing else:
 * `malformed` still degrades to the caller's literal-match path.
 */
export type Gs1MalformedReason =
  | 'GTIN_LENGTH'
  | 'GTIN_NON_NUMERIC'
  | 'GTIN_CHECK_DIGIT'
  | 'DATE_LENGTH'
  | 'DATE_NON_NUMERIC'
  | 'DATE_INVALID_MONTH'
  | 'DATE_INVALID_DAY'
  | 'DATE_DAY_UNSPECIFIED'
  | 'FIELD_EMPTY'
  | 'FIELD_TOO_LONG'
  | 'DUPLICATE_AI';

/**
 * WHICH DATE RULEBOOK THIS PARSE IS RUN UNDER — an EXPLICIT input, never inferred.
 *
 * GS1 has two answers to `DD=00` on AI (11)/(17) and they contradict each other,
 * so the caller must say which one applies rather than the parser picking:
 *
 *   'generic'              GS1 General Specifications. `DD=00` means "no day
 *                          specified" and resolves to the LAST day of the stated
 *                          month, for AI (11) and AI (17) alike.
 *
 *   'regulated_healthcare' GS1 Healthcare. Effective 1 January 2025, a
 *                          regulated healthcare trade item's production date
 *                          AI (11) or expiration date AI (17) SHALL carry a
 *                          real day 01-31; `DD=00` shall not be used. A
 *                          package that carries it is refused as
 *                          `DATE_DAY_UNSPECIFIED` rather than resolved to a
 *                          day the package never stated.
 *
 * Refusal here is a refusal to *identify a product from this element string*,
 * not a refusal of the scan: `malformed` still falls through to the caller's
 * literal-match path (see Gs1ParseResult). That is the whole reason the refusal
 * is safe to make — it costs a lookup path, never the operator's ability to
 * find the item.
 *
 * NOT inferred from the product, its name, its category or its GTIN prefix.
 * Which rulebook applies is a property of the SURFACE doing the scanning, and
 * NoraMedi's inventory scan surface declares it once (scanResolver.ts,
 * NORAMEDI_GS1_DATE_POLICY). A per-item guess would be exactly the kind of
 * silent, unauditable classification a UDI path must not contain.
 */
export type Gs1DatePolicy = 'generic' | 'regulated_healthcare';

/**
 * Per-parse inputs that must not come from ambient state.
 *
 * `referenceYear` is the anchor for GS1 century determination (see
 * gs1CenturyYear). It is an explicit parameter and not a `Date.now()` read
 * inside the parser, because a clock read inside a pure function makes every
 * boundary assertion a time bomb: a suite pinning "YY=77 is 1977" would start
 * failing on 1 January of some future year with no code change. Production
 * passes the real current year at the call site, where the clock read is
 * visible; tests pass a fixed year and get a fixed answer.
 */
export interface Gs1ParseOptions {
  /** Four-digit year anchoring GS1 century determination. Defaults to the current UTC year. */
  referenceYear?: number;
  /** Which DD=00 rulebook applies. Defaults to 'generic' — the standards default, not NoraMedi's. */
  datePolicy?: Gs1DatePolicy;
}

/** The production clock read, named so every call site that takes it is greppable. */
export function currentGs1ReferenceYear(): number {
  return new Date().getUTCFullYear();
}

/**
 * GS1 CENTURY DETERMINATION — the algorithm from the General Specifications,
 * not a fixed window.
 *
 * A GS1 date carries two year digits and nothing else, so the century has to be
 * derived. GS1 defines a window that MOVES with the current year: 49 years in
 * the past through 50 years in the future. Concretely, with `difference =
 * YY - (referenceYear mod 100)`:
 *
 *   difference in [51, 99]    -> previous century
 *   difference in [0, 50]     -> current century
 *   difference in [-49, -1]   -> current century
 *   difference in [-99, -50]  -> next century
 *
 * WHAT THIS REPLACED, AND WHY IT WAS WRONG: this module previously hard-coded
 * 00-50 -> 2000-2050 and 51-99 -> 1951-1999, on the argument that a medical
 * device lot never expires after 2050. That is not GS1 semantics and it is
 * already wrong today: with referenceYear 2026, YY values 51 through 76 are
 * 2051-2076 under the standard, and the fixed window silently turned every one
 * of them into a date 100 years earlier — an expiry in the past, which any
 * downstream FEFO or expiry check would read as "expired long ago".
 *
 * THE WINDOW IS EXACTLY 100 YEARS WIDE, so this is a bijection: every YY in
 * 00-99 maps to exactly one year in [referenceYear-49, referenceYear+50], and
 * there is no YY input "outside the window" to refuse. The limitation is on the
 * other side of the encoding: a real date outside that span cannot be expressed
 * in a 6-digit GS1 date at all, and aliases onto its in-window counterpart
 * (with referenceYear 2026, a genuine 2077 expiry would be encoded `77` and
 * read back as 1977). That is a property of the GS1 date field itself, not
 * something a parser can detect from six digits, and it is documented rather
 * than papered over.
 */
export function gs1CenturyYear(yy: number, referenceYear: number): number {
  const currentCentury = Math.floor(referenceYear / 100) * 100;
  const difference = yy - (referenceYear % 100);
  if (difference >= 51) return currentCentury - 100 + yy;
  if (difference <= -50) return currentCentury + 100 + yy;
  return currentCentury + yy;
}

/**
 * Three outcomes, never two. `not_gs1` and `malformed` are deliberately
 * distinct: the first means "this is an ordinary barcode, go match it
 * literally", the second means "this claimed to be GS1 and is not
 * trustworthy". Collapsing them would make a corrupted DataMatrix read
 * indistinguishable from a plain EAN-13, which is exactly the confusion this
 * module exists to prevent. BOTH still permit the caller's literal-match
 * fallback — a code is never rejected outright — but only `parsed` may be used
 * to *identify a product*.
 */
export type Gs1ParseResult =
  | { status: 'not_gs1' }
  | {
      status: 'malformed';
      ai: string;
      reason: Gs1MalformedReason;
      /**
       * EPIC-05-GS1-UDI-001-R2 — whatever AIs were INDEPENDENTLY VALIDATED
       * before parsing hit the field that failed. Never a guess: every value
       * here passed the exact same length/charset/check-digit/calendar
       * validation as a fully `parsed` result would apply to it. Production
       * found a real DataMatrix whose FNC1/ASCII-GS separator did not survive
       * decode, so a variable-length AI (10)/(21) ran unterminated to the end
       * of the string and failed FIELD_TOO_LONG — and the GTIN that had
       * already been checksum-verified before that point was being discarded
       * along with it. This field lets a caller recover what was safely
       * established, WITHOUT inventing anything about the field that failed
       * (see the file header's non-negotiable rule against heuristic
       * splitting) — the failed field's own value is never in here.
       */
      partialFields: Gs1Fields;
    }
  | {
      status: 'parsed';
      fields: Gs1Fields;
      /** The first AI that stopped parsing, if any — parsing halts rather than guessing its length. */
      unsupportedAi: string | null;
    };

/**
 * Strip a scanner symbology identifier. `]d2` = GS1 DataMatrix, `]C1` = GS1-128,
 * `]Q3` = GS1 QR, `]e0` = GS1 DataBar. Case-sensitive by the AIM standard.
 */
export function stripSymbologyIdentifier(raw: string): string {
  return raw.replace(/^\](?:d2|C1|Q3|e0)/, '');
}

/**
 * NORMALIZE THE ELEMENT-STRING INPUT BOUNDARY — EPIC-05-GS1-UDI-001-R4.
 *
 * R3's production diagnostics (server-side, `GS1_SCAN_DIAGNOSTICS_ENABLED=1`,
 * against the SAME physical failing dental GS1 DataMatrix) proved the loss
 * boundary this file's §3c hypothesized but could not confirm from source
 * alone: `received`/`normalized` are byte-identical (`normalizationChanged:
 * false` on every capture — nothing in this codebase's own request/trim path
 * is corrupting the value), yet `gsPositions` includes `0` and
 * `firstAiPrefix` is `NON_NUMERIC`. The parser is receiving an ASCII Group
 * Separator (0x1D) BEFORE AI 01, not after it. That is a leading FNC1: some
 * GS1 DataMatrix decoders represent the standard's "FNC1 in first position"
 * flag (which marks the message as GS1-formatted) as a literal transmitted
 * GS byte instead of consuming it as a non-data trigger before returning the
 * decoded value. `parseGs1ElementString`'s `not_gs1` guard runs on the WHOLE
 * string before the AI loop, so that one leading byte alone made a genuine,
 * otherwise well-formed GS1 element string report `not_gs1`.
 *
 * WHAT THIS DOES, narrowly: strip the AIM symbology identifier (unchanged,
 * pre-existing logic), then tolerate EXACTLY ONE leading ASCII GS
 * immediately after it. Nothing else is touched — this function never scans
 * for or removes a GS anywhere else in the string. An internal GS (the
 * AI 10/21 terminator) is untouched because it is never the first character
 * once the leading one, if any, has been consumed once.
 *
 * WHY EXACTLY ONE, not "one or more": FNC1-in-first-position is a single,
 * one-time flag that a symbol either carries or does not — GS1's General
 * Specifications give it no repeat form, and both real production captures
 * (`gsPositions=[0,30]` and `gsPositions=[0]`) show exactly one leading GS,
 * never a run of them. Stripping more than one would be accepting an
 * encoding shape no capture has evidenced and no standard defines, which is
 * exactly the kind of silent input-acceptance broadening this task forbids.
 * A SECOND leading GS is therefore left in place on purpose: with it still
 * there, the string no longer starts with a supported AI, so the very next
 * line's `not_gs1` guard refuses it — accept-one is enforced by construction,
 * not by a separate "reject two" branch that could drift out of sync.
 *
 * Order matters: an AIM prefix (`]d2` etc.) is added by the READER as a
 * preamble ahead of the symbol's own decoded content, so it is stripped
 * first; a leading FNC1/GS is part of that decoded content and can only
 * appear after the AIM prefix is gone.
 */
export function normalizeGs1ElementStringInput(raw: string): string {
  const withoutSymbology = stripSymbologyIdentifier(raw.trim());
  if (withoutSymbology[0] === GS1_GROUP_SEPARATOR) {
    return withoutSymbology.slice(1);
  }
  return withoutSymbology;
}

/**
 * GS1 mod-10 (the same algorithm for GTIN-8/12/13/14): weight the digits right
 * to left, excluding the check digit, alternating 3 and 1, and the check digit
 * is what brings the total to a multiple of 10.
 */
export function gtinCheckDigit(digitsWithoutCheck: string): number {
  let sum = 0;
  // Rightmost body digit gets weight 3, then alternate.
  for (let i = digitsWithoutCheck.length - 1, weight = 3; i >= 0; i -= 1, weight = weight === 3 ? 1 : 3) {
    sum += Number(digitsWithoutCheck[i]) * weight;
  }
  return (10 - (sum % 10)) % 10;
}

export function isValidGtinCheckDigit(gtin: string): boolean {
  if (!/^\d{8}$|^\d{12,14}$/.test(gtin)) return false;
  return gtinCheckDigit(gtin.slice(0, -1)) === Number(gtin[gtin.length - 1]);
}

/**
 * CANONICAL GTIN FORM — the single most important decision in this file.
 *
 * The same physical product yields DIFFERENT strings depending on how it is
 * read: a GS1 DataMatrix AI (01) always carries GTIN-14, while the EAN-13 or
 * UPC-A printed next to it carries 13 or 12 digits. GS1's own rule is that
 * these are the SAME identifier, right-aligned in a 14-digit field. If we
 * stored what we happened to read, one product would end up with two
 * identities and the second scan of the same box would look unmapped.
 *
 * So every GTIN — parsed from AI (01), typed by an operator, or read off a 1D
 * barcode — passes through here and is stored/compared as zero-padded GTIN-14
 * with a verified check digit. Returns null for anything that is not a valid
 * GTIN, so callers can fall back to a literal match rather than persisting an
 * identifier they cannot trust.
 */
export function normalizeGtin(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const digits = raw.trim();
  // GTIN-8/12/13/14 only. A 9/10/11-digit numeric string is not a GTIN, and
  // padding it to 14 would invent an identifier that no package carries.
  if (!/^\d{8}$|^\d{12,14}$/.test(digits)) return null;
  if (!isValidGtinCheckDigit(digits)) return null;
  return digits.padStart(14, '0');
}

/**
 * YYMMDD -> UTC Date, per GS1 date semantics.
 *
 * CENTURY: delegated to gs1CenturyYear() — GS1's clock-relative 49-past/50-future
 * window, anchored on an EXPLICIT `referenceYear` rather than an internal clock
 * read. See gs1CenturyYear for the algorithm and for what the previous fixed
 * 1951-2050 window got wrong.
 *
 * DAY 00: `DD=00` means "no day specified" and its meaning depends on the
 * declared `datePolicy` (see Gs1DatePolicy) — there is no single correct answer
 * to pick silently:
 *
 *   generic               -> the LAST day of the stated month, for AI (11) and
 *                            AI (17) alike, with leap years honoured. This is
 *                            GS1 General Specifications semantics. The earlier
 *                            "first day for manufacture, last day for expiry"
 *                            split was invented here, not standardised, and it
 *                            silently persisted a manufacture date up to 30 days
 *                            earlier than the package's own month-end reading.
 *
 *   regulated_healthcare  -> refused as DATE_DAY_UNSPECIFIED. GS1 Healthcare
 *                            requires a real day on AI (11)/(17) for regulated
 *                            healthcare trade items, so `00` is not a date this
 *                            surface may resolve at all — resolving it would
 *                            mint a day the manufacturer never printed and
 *                            attach it to a traceability record.
 *
 * VALIDATION ORDER is deliberate: month, then the day-00 policy, then the day
 * range. A regulated refusal must not depend on whether 00 happens to be within
 * the month's length (it always is), and an out-of-range day like 32 must stay
 * DATE_INVALID_DAY under both policies.
 */
export function parseGs1Date(
  raw: string,
  kind: 'manufacture' | 'expiry',
  options: { referenceYear: number; datePolicy?: Gs1DatePolicy },
): { ok: true; date: Date } | { ok: false; reason: Gs1MalformedReason } {
  if (raw.length !== 6) return { ok: false, reason: 'DATE_LENGTH' };
  if (!/^\d{6}$/.test(raw)) return { ok: false, reason: 'DATE_NON_NUMERIC' };

  const yy = Number(raw.slice(0, 2));
  const mm = Number(raw.slice(2, 4));
  const dd = Number(raw.slice(4, 6));

  if (mm < 1 || mm > 12) return { ok: false, reason: 'DATE_INVALID_MONTH' };

  const policy = options.datePolicy ?? 'generic';
  if (dd === 0 && policy === 'regulated_healthcare') {
    return { ok: false, reason: 'DATE_DAY_UNSPECIFIED' };
  }

  const year = gs1CenturyYear(yy, options.referenceYear);
  // Day 0 of month N+1 in JS Date arithmetic IS the last day of month N.
  const lastDayOfMonth = new Date(Date.UTC(year, mm, 0)).getUTCDate();
  if (dd > lastDayOfMonth) return { ok: false, reason: 'DATE_INVALID_DAY' };

  // `kind` no longer changes the DD=00 answer — both AIs resolve to month-end
  // under generic GS1 — but it is kept in the signature because it is what a
  // caller reads at the call site and what a future AI-specific rule would key
  // on. Silently dropping it would make every call site less legible.
  void kind;
  const day = dd === 0 ? lastDayOfMonth : dd;
  return { ok: true, date: new Date(Date.UTC(year, mm - 1, day)) };
}

/**
 * Parse one scanned string as a GS1 element string.
 *
 * ORDERING: GS1 permits AIs in any order, so this is a loop over whatever
 * comes next — never a fixed 01/17/10 template. The only ordering rule it
 * enforces is GS1's own: a variable-length field runs to the next FNC1/GS or
 * to end-of-string.
 *
 * DATE INPUTS: `options.referenceYear` anchors GS1 century determination and
 * `options.datePolicy` selects the DD=00 rulebook. Both default to the GS1
 * generic behaviour (current UTC year, 'generic'); NoraMedi's own UDI surface
 * passes them explicitly rather than relying on those defaults.
 *
 * TERMINATION: an AI outside the supported five stops the loop and is reported
 * in `unsupportedAi`. It is NOT skipped, because skipping requires knowing the
 * unsupported AI's length — guessing that is precisely how a parser silently
 * mis-slices every field after it. Whatever was parsed BEFORE the unsupported
 * AI is still returned and is still trustworthy: each field was independently
 * validated as it was read.
 */
export function parseGs1ElementString(rawCode: string, options: Gs1ParseOptions = {}): Gs1ParseResult {
  const referenceYear = options.referenceYear ?? currentGs1ReferenceYear();
  const datePolicy = options.datePolicy ?? 'generic';
  // EPIC-05-GS1-UDI-001-R4: strips the AIM symbology identifier and tolerates
  // exactly one leading FNC1/ASCII-GS before the first AI — see
  // normalizeGs1ElementStringInput's doc comment for the production evidence
  // and why the policy stops at exactly one.
  const s = normalizeGs1ElementStringInput(rawCode);
  // A GS1 element string starts with a supported AI followed by data. Anything
  // else is an ordinary barcode; say so rather than reporting it as broken GS1.
  if (!/^(01|10|11|17|21)./.test(s)) return { status: 'not_gs1' };

  const fields: Gs1Fields = { gtin: null, lot: null, manufactureDate: null, expiryDate: null, serial: null };
  let unsupportedAi: string | null = null;
  let i = 0;
  let consumedAny = false;
  /** Supported AIs already consumed — see Gs1MalformedReason#DUPLICATE_AI. */
  const seenAis = new Set<string>();

  while (i < s.length) {
    // Tolerate a stray separator between fields (some encoders emit one after a
    // fixed-length AI, which is legal-ish in the wild and harmless to skip).
    if (s[i] === GS1_GROUP_SEPARATOR) {
      i += 1;
      continue;
    }

    const ai = s.slice(i, i + 2);
    const fixedLength = FIXED_LENGTH_AIS[ai];
    const variableMaxLength = GS1_VARIABLE_LENGTH_AI_MAX_LENGTHS[ai];

    // EPIC-05-AIDC-001B — fail closed on a repeated AI, BEFORE the second
    // occurrence's value is looked at at all. Checking here rather than inside
    // each branch is what makes the rule uniform across fixed- and
    // variable-length AIs and independent of whether the two values agree (see
    // Gs1MalformedReason#DUPLICATE_AI for why identical values still fail).
    // `partialFields` therefore carries exactly what was INDEPENDENTLY
    // VALIDATED before the repeat — including the FIRST occurrence's value,
    // which is correct: it passed the same length/charset/check-digit/calendar
    // validation a fully `parsed` result would have applied to it. Nothing
    // about the repeat is guessed or merged.
    if (fixedLength !== undefined || variableMaxLength !== undefined) {
      if (seenAis.has(ai)) {
        return { status: 'malformed', ai, reason: 'DUPLICATE_AI', partialFields: fields };
      }
      seenAis.add(ai);
    }

    if (fixedLength !== undefined) {
      const value = s.slice(i + 2, i + 2 + fixedLength);
      // A short read must fail, not silently produce a truncated identifier.
      if (value.length !== fixedLength) {
        return { status: 'malformed', ai, reason: ai === '01' ? 'GTIN_LENGTH' : 'DATE_LENGTH', partialFields: fields };
      }
      if (ai === '01') {
        if (!/^\d{14}$/.test(value)) return { status: 'malformed', ai, reason: 'GTIN_NON_NUMERIC', partialFields: fields };
        const normalized = normalizeGtin(value);
        if (!normalized) return { status: 'malformed', ai, reason: 'GTIN_CHECK_DIGIT', partialFields: fields };
        fields.gtin = normalized;
      } else {
        const parsed = parseGs1Date(value, ai === '11' ? 'manufacture' : 'expiry', { referenceYear, datePolicy });
        if (!parsed.ok) return { status: 'malformed', ai, reason: parsed.reason, partialFields: fields };
        if (ai === '11') fields.manufactureDate = parsed.date;
        else fields.expiryDate = parsed.date;
      }
      i += 2 + fixedLength;
      consumedAny = true;
      continue;
    }

    if (variableMaxLength !== undefined) {
      const start = i + 2;
      const sepIdx = s.indexOf(GS1_GROUP_SEPARATOR, start);
      const end = sepIdx === -1 ? s.length : sepIdx;
      const value = s.slice(start, end);
      /**
       * EPIC-05-AIDC-001B — A BLANK-NORMALIZED LOT/SERIAL IS INVALID, EXPLICITLY.
       *
       * This was previously `value.length === 0`, which refused an empty field
       * only when it was literally zero-length. An all-whitespace field —
       * `10` followed by three spaces and then a separator — passed, and lot
       * was stored as "   ". It LOOKED refused in testing only because a
       * trailing all-space field at END of string is eaten by
       * normalizeGs1ElementStringInput's outer `.trim()` before the loop ever
       * sees it; the same field mid-string survived. A lot number that is only
       * whitespace identifies nothing, cannot be typed back, cannot be printed
       * back into a carrier, and would sit in InventoryBatch.lotNo as a value
       * no operator can ever match — so it is a refusal, not a value.
       *
       * ORDERED BEFORE the FIELD_TOO_LONG check on purpose: an all-blank run,
       * however long, carries no content, so it is not the "lost separator"
       * shape that FIELD_TOO_LONG exists to describe and must not be handed to
       * scanResolver's R2 recovery path as if it were.
       *
       * SCOPE — this changes NOTHING for a field with real content. The stored
       * value is still the raw slice, byte for byte: a lot of "L1 " is still
       * stored as "L1 ", including its trailing space. Only the case where
       * trimming leaves NOTHING becomes a refusal.
       *
       * WHITESPACE AGREEMENT WITH THE TYPED PATH — stated explicitly rather
       * than assumed, because it is the obvious next question:
       * services/inventory/traceabilityInput.ts (the manual + Excel entry
       * boundary) runs lot/serial through `trimmedOrNull()`, which TRIMS and
       * then maps "" to null. So the two paths AGREE on the all-blank case
       * (both refuse it: null there, FIELD_EMPTY here) and DIVERGE on
       * surrounding whitespace around real content: a typed "L1 " is stored as
       * "L1" while a scanned "L1 " is stored as "L1 ". That divergence is
       * PRE-EXISTING and is deliberately NOT closed here. The scanned value is
       * what the package physically carries between two GS1 delimiters, and
       * trimming it would silently rewrite a manufacturer identifier that GS1
       * treats as significant; changing it would also retroactively disagree
       * with every lot already stored from a scan. Closing the gap is a
       * separate, data-affecting decision — it is recorded here so the next
       * reader does not conclude the two paths are equivalent.
       */
      if (value.trim().length === 0) return { status: 'malformed', ai, reason: 'FIELD_EMPTY', partialFields: fields };
      if (value.length > variableMaxLength) {
        return { status: 'malformed', ai, reason: 'FIELD_TOO_LONG', partialFields: fields };
      }
      if (ai === '10') fields.lot = value;
      else fields.serial = value;
      i = sepIdx === -1 ? s.length : sepIdx + 1;
      consumedAny = true;
      continue;
    }

    // Unsupported AI: stop rather than guess a length and mis-slice the rest.
    unsupportedAi = ai;
    break;
  }

  if (!consumedAny) return { status: 'not_gs1' };
  return { status: 'parsed', fields, unsupportedAi };
}
