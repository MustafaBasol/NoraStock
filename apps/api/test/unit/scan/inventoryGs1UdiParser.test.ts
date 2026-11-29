// Ported from NoraMedi server/src/tests/inventoryGs1UdiParser.test.ts @35fe2b53 — tsx+node:assert script converted to vitest (assertions unchanged).
/**
 * inventoryGs1UdiParser.test.ts — EPIC-05-GS1-UDI-001.
 *
 * Run with: cd server && npx tsx src/tests/inventoryGs1UdiParser.test.ts
 * Wired to:  npm run test:inventory-gs1-udi-parser
 *            (member of server:test:non-disposable — CI Layer 2)
 *
 * Covers the GS1/UDI element-string parser and GTIN canonicalization
 * (services/inventory/gs1.ts), plus source-level regressions on the contracts
 * this task must not break.
 *
 * ── WHY A PARSER SUITE IS THE HIGH-VALUE ONE HERE ───────────────────────────
 * Every downstream guarantee of this feature — "the right product", "the right
 * lot", "the right expiry" — is downstream of six characters of YYMMDD and
 * fourteen digits of GTIN being sliced out of one uninterrupted string. The
 * failure mode is not a crash; it is a confident wrong answer. `01` followed by
 * eleven digits used to produce an eleven-character "GTIN"; a garbled read used
 * to produce a plausible date. Nothing downstream can detect either, because
 * from its point of view a value simply arrived.
 *
 * So every assertion below that says "malformed" is really saying: this input
 * must NOT produce a usable identifier. And the ones that say "not_gs1" are
 * saying: this is an ordinary barcode, do not report it as broken GS1.
 *
 * FALSIFICATION: delete the length check in parseGs1ElementString's fixed-AI
 * branch and P8 fails; delete the check-digit call in normalizeGtin and
 * P8b/N4 fail; delete the day-range check in parseGs1Date and P9/P10 fail;
 * replace the unsupported-AI `break` with a guessed length and P11 fails.
 * Restore the old DD=00 split (first-of-month for AI 11) and DATE-C1/C3b
 * fail; restore the fixed 00-50/51-99 century window and DATE-C7/C10 fail;
 * drop the regulated-healthcare refusal and DATE-C4/C5/C5c fail; let
 * parseGs1Date read the clock instead of options.referenceYear and DATE-C11
 * fails. Stop attaching `partialFields` to a malformed result (or attach the
 * FAILED field's own guessed value instead of leaving it null) and R2-P13
 * fails. Widen recoverableGs1Fields() back to "any malformed reason except
 * one" (a negative exclusion) instead of "AI 10/21 AND FIELD_TOO_LONG,
 * positively" and R2-P14-3 through R2-P14-9 fail. Add ANY heuristic
 * re-splitting of an unterminated AI (10)/(21) value that stays under the
 * 20-char max (guessing where a swallowed AI (17)/etc. would have started)
 * and RC2 fails (INV-E2E-177).
 *
 * CRLF trap: source-regression reads normalize to \n before any line-based
 * reasoning — most .ts files in this repo are CRLF in the working tree.
 */

import assert from 'node:assert/strict';
import { test, section, src, codeOnly } from './_harness.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  GS1_GROUP_SEPARATOR,
  gs1CenturyYear,
  gtinCheckDigit,
  isValidGtinCheckDigit,
  normalizeGs1ElementStringInput,
  normalizeGtin,
  parseGs1Date,
  parseGs1ElementString,
  stripSymbologyIdentifier,
  type Gs1DatePolicy,
} from '../../../src/services/inventory/gs1.js';
import {
  NORAMEDI_GS1_DATE_POLICY,
  buildGs1ScanDiagnostics,
  parseGs1,
  recoverableGs1Fields,
} from '../../../src/services/inventory/scanResolver.js';





const GS = GS1_GROUP_SEPARATOR;

/** Real, check-digit-valid identifiers — never hand-typed digits that "look like" a GTIN. */
const withCheck = (body: string) => body + String(gtinCheckDigit(body));
const GTIN_A = withCheck('0401234567890'); // 04012345678901
const GTIN_B = withCheck('0405555555555');
const EAN13_A = withCheck('401234567890'); // the 1D barcode of the SAME product as GTIN_A
const UPCA_A = withCheck('01234567890');

/**
 * THE ONE REFERENCE YEAR THIS SUITE USES.
 *
 * GS1 century determination is clock-relative by standard, so every century
 * assertion below is meaningless unless the anchor is pinned. It is passed
 * EXPLICITLY into the parser rather than faked via a clock stub: nothing here
 * reads `Date.now()`, so nothing here changes answer on 1 January of any year.
 * Production passes the real current year at its own call site
 * (scanResolver.ts, pinned by DATE-C11).
 *
 * With this anchor the GS1 window is exactly [1977, 2076] — see DATE-C8/C9/C10.
 */
const REF_YEAR = 2026;

/** parseGs1Date under an explicit reference year and policy; the ISO date, or null if refused. */
function dateOf(raw: string, kind: 'manufacture' | 'expiry', datePolicy: Gs1DatePolicy = 'generic'): string | null {
  const result = parseGs1Date(raw, kind, { referenceYear: REF_YEAR, datePolicy });
  return result.ok ? iso(result.date) : null;
}

/** parseGs1Date under an explicit reference year and policy; the refusal reason, or null if accepted. */
function reasonOf(raw: string, kind: 'manufacture' | 'expiry', datePolicy: Gs1DatePolicy = 'generic'): string | null {
  const result = parseGs1Date(raw, kind, { referenceYear: REF_YEAR, datePolicy });
  return result.ok ? null : result.reason;
}

/** Narrow a parse result to `parsed`, failing loudly (not silently) otherwise. */
function parsedFields(code: string, datePolicy: Gs1DatePolicy = 'generic') {
  const result = parseGs1ElementString(code, { referenceYear: REF_YEAR, datePolicy });
  assert.equal(result.status, 'parsed', `expected a parsed result for ${JSON.stringify(code)}, got ${JSON.stringify(result)}`);
  return result.status === 'parsed' ? result : assert.fail('unreachable');
}

/** The malformed reason for a whole element string, or null if it parsed. */
function elementReason(code: string, datePolicy: Gs1DatePolicy = 'generic'): string | null {
  const result = parseGs1ElementString(code, { referenceYear: REF_YEAR, datePolicy });
  return result.status === 'malformed' ? result.reason : null;
}


function iso(date: Date | null): string | null {
  return date ? date.toISOString().slice(0, 10) : null;
}

async function main() {
  console.log('\n══ EPIC-05-GS1-UDI-001 — GS1/UDI parser and GTIN canonicalization ══');

  // ───────────────────────────────────────────────────────────────────────────
  section('P1-P7: the AI combinations a real package carries');

  await test('P1. (01) alone — GTIN only, no lot/date fields invented', () => {
    const { fields, unsupportedAi } = parsedFields(`01${GTIN_A}`);
    assert.equal(fields.gtin, GTIN_A);
    assert.equal(fields.lot, null);
    assert.equal(fields.manufactureDate, null);
    assert.equal(fields.expiryDate, null);
    assert.equal(fields.serial, null);
    assert.equal(unsupportedAi, null);
  });

  await test('P2. (01) + (10) — a lot running to end-of-string is captured whole', () => {
    const { fields } = parsedFields(`01${GTIN_A}10LOT-2026-A`);
    assert.equal(fields.gtin, GTIN_A);
    assert.equal(fields.lot, 'LOT-2026-A');
  });

  await test('P3. (01) + (10) + (11) + (17) — all four, lot terminated by FNC1', () => {
    const { fields } = parsedFields(`01${GTIN_A}10LOTX${GS}1124011517270331`);
    assert.equal(fields.gtin, GTIN_A);
    assert.equal(fields.lot, 'LOTX');
    assert.equal(iso(fields.manufactureDate), '2024-01-15');
    assert.equal(iso(fields.expiryDate), '2027-03-31');
  });

  await test('P4. (01) + (17) + (10) — a DIFFERENT AI order parses identically (GS1 permits any order)', () => {
    const a = parsedFields(`01${GTIN_A}10LOTX${GS}17270331`).fields;
    const b = parsedFields(`01${GTIN_A}1727033110LOTX`).fields;
    assert.equal(a.gtin, b.gtin);
    assert.equal(a.lot, b.lot);
    assert.equal(iso(a.expiryDate), iso(b.expiryDate));
    assert.equal(b.lot, 'LOTX', 'a trailing variable-length lot runs to end-of-string');
  });

  await test('P4b. a variable-length field terminated by FNC1 does not swallow the AI that follows it', () => {
    // The classic mis-slice: without honouring the separator, `lot` becomes
    // "LOTX17270331" and the expiry silently disappears.
    const { fields } = parsedFields(`01${GTIN_A}10LOTX${GS}17270331`);
    assert.equal(fields.lot, 'LOTX');
    assert.equal(iso(fields.expiryDate), '2027-03-31');
  });

  await test('P5. (21) serial support is preserved, alongside and independently of the new AIs', () => {
    const both = parsedFields(`01${GTIN_A}21SER-9${GS}17270331`).fields;
    assert.equal(both.serial, 'SER-9');
    assert.equal(iso(both.expiryDate), '2027-03-31');

    const serialOnly = parsedFields('21SER-ONLY').fields;
    assert.equal(serialOnly.serial, 'SER-ONLY');
    assert.equal(serialOnly.gtin, null, 'a serial-only string identifies no product');
  });

  await test('P6. ]d2 (GS1 DataMatrix) symbology prefix is stripped', () => {
    const { fields } = parsedFields(`]d201${GTIN_A}10LOTD`);
    assert.equal(fields.gtin, GTIN_A);
    assert.equal(fields.lot, 'LOTD');
    assert.equal(stripSymbologyIdentifier(']d2ABC'), 'ABC');
  });

  await test('P7. ]C1 (GS1-128) symbology prefix is stripped; ]Q3/]e0 too', () => {
    assert.equal(parsedFields(`]C101${GTIN_A}`).fields.gtin, GTIN_A);
    assert.equal(parsedFields(`]Q301${GTIN_A}`).fields.gtin, GTIN_A);
    assert.equal(parsedFields(`]e001${GTIN_A}`).fields.gtin, GTIN_A);
  });

  // ───────────────────────────────────────────────────────────────────────────
  section('P8-P11: malformed input fails deterministically, never partially');

  await test('P8. (01) with fewer than 14 digits is MALFORMED — never a truncated "GTIN"', () => {
    const result = parseGs1ElementString('01123456789');
    assert.equal(result.status, 'malformed');
    if (result.status === 'malformed') {
      assert.equal(result.ai, '01');
      assert.equal(result.reason, 'GTIN_LENGTH');
    }
  });

  await test('P8b. (01) with a wrong check digit is MALFORMED — a misread must not become an identity', () => {
    // Same 13-digit body as GTIN_A, deliberately wrong last digit.
    const wrong = GTIN_A.slice(0, 13) + String((Number(GTIN_A[13]) + 1) % 10);
    assert.notEqual(wrong, GTIN_A);
    const result = parseGs1ElementString(`01${wrong}`);
    assert.equal(result.status, 'malformed');
    if (result.status === 'malformed') assert.equal(result.reason, 'GTIN_CHECK_DIGIT');
  });

  await test('P8c. (01) with a full-length but non-numeric payload is MALFORMED', () => {
    // Exactly 14 characters, so this gets PAST the length check and must be
    // caught by the charset check — the two refusals are distinct on purpose.
    const payload = '0401234567890A';
    assert.equal(payload.length, 14);
    const result = parseGs1ElementString(`01${payload}`);
    assert.equal(result.status, 'malformed');
    if (result.status === 'malformed') assert.equal(result.reason, 'GTIN_NON_NUMERIC');
  });

  await test('P9. invalid MANUFACTURE date (month 13, day 32, non-numeric, short) each fail with a distinct reason', () => {
    const month = parseGs1ElementString(`01${GTIN_A}11241301`, { referenceYear: REF_YEAR });
    assert.equal(month.status, 'malformed');
    if (month.status === 'malformed') assert.equal(month.reason, 'DATE_INVALID_MONTH');

    const day = parseGs1ElementString(`01${GTIN_A}11240132`, { referenceYear: REF_YEAR });
    assert.equal(day.status, 'malformed');
    if (day.status === 'malformed') assert.equal(day.reason, 'DATE_INVALID_DAY');

    // 2023 is not a leap year — Feb 29 must be refused, not rolled into Mar 1.
    const leap = parseGs1ElementString(`01${GTIN_A}11230229`, { referenceYear: REF_YEAR });
    assert.equal(leap.status, 'malformed');
    if (leap.status === 'malformed') assert.equal(leap.reason, 'DATE_INVALID_DAY');

    const nonNumeric = parseGs1ElementString(`01${GTIN_A}1124O115`, { referenceYear: REF_YEAR });
    assert.equal(nonNumeric.status, 'malformed');
    if (nonNumeric.status === 'malformed') assert.equal(nonNumeric.reason, 'DATE_NON_NUMERIC');

    const short = parseGs1ElementString(`01${GTIN_A}11240`, { referenceYear: REF_YEAR });
    assert.equal(short.status, 'malformed');
    if (short.status === 'malformed') assert.equal(short.reason, 'DATE_LENGTH');
  });

  await test('P9b. a leap-day manufacture date in a REAL leap year is accepted', () => {
    assert.equal(iso(parsedFields(`01${GTIN_A}11240229`).fields.manufactureDate), '2024-02-29');
  });

  await test('P10. invalid EXPIRY date is refused the same way, and a valid one is exact', () => {
    const bad = parseGs1ElementString(`01${GTIN_A}17279931`, { referenceYear: REF_YEAR });
    assert.equal(bad.status, 'malformed');
    if (bad.status === 'malformed') {
      assert.equal(bad.ai, '17');
      assert.equal(bad.reason, 'DATE_INVALID_MONTH');
    }
    assert.equal(iso(parsedFields(`01${GTIN_A}17271231`).fields.expiryDate), '2027-12-31');
  });

  // ───────────────────────────────────────────────────────────────────────────
  section('DATE-C1..C12: GS1 date semantics — DD=00 policy and century determination');

  /**
   * WHY THIS SECTION EXISTS (EPIC-05-GS1-UDI-001-R1, controller review).
   *
   * The first implementation of this module got two standards-level things
   * wrong, and both failed SILENTLY — they produced a well-formed Date that
   * was simply the wrong day, or the wrong century, and every layer
   * downstream (batch persistence, FEFO, expiry alerts, recall lookup) would
   * have accepted it without complaint:
   *
   *   1. AI (11) with DD=00 resolved to the FIRST day of the month. GS1
   *      General Specifications define DD=00 as the LAST day of the stated
   *      month, for AI (11) exactly as for AI (17). The old behaviour
   *      back-dated a manufacture date by up to 30 days.
   *
   *   2. The century came from a hard-coded 00-50 -> 2000-2050 /
   *      51-99 -> 1951-1999 window. GS1 uses a window that moves with the
   *      current year (49 past / 50 future). With reference year 2026 the old
   *      rule turned every YY in 51..76 into a date ONE HUNDRED YEARS EARLY —
   *      an expiry of 2051 read back as 1951, i.e. "expired long ago".
   *
   * Every assertion below is anchored on REF_YEAR, never on the clock.
   */

  await test('DATE-C1. AI (11) DD=00 is the LAST day of the month, not the first (generic GS1)', () => {
    // Falsifies the original implementation directly: it answered 2024-03-01.
    assert.equal(dateOf('240300', 'manufacture'), '2024-03-31');
    assert.equal(dateOf('241100', 'manufacture'), '2024-11-30', '30-day month');
    assert.equal(dateOf('240100', 'manufacture'), '2024-01-31', '31-day month');
    // And through the whole element string, which is what production calls.
    assert.equal(
      iso(parsedFields(`01${GTIN_A}11240300`).fields.manufactureDate),
      '2024-03-31',
    );
  });

  await test('DATE-C2. AI (11) YY0200 lands on Feb 29 in a leap year and Feb 28 otherwise', () => {
    assert.equal(dateOf('240200', 'manufacture'), '2024-02-29', '2024 is a leap year');
    assert.equal(dateOf('230200', 'manufacture'), '2023-02-28', '2023 is not');
    assert.equal(dateOf('000200', 'manufacture'), '2000-02-29', '2000 IS a leap year (divisible by 400)');
    // The leap adjustment has to follow the CENTURY the GS1 rule chose, not a
    // 20xx assumption: with REF_YEAR 2026, YY=76 is 2076 (leap), YY=77 is 1977.
    assert.equal(dateOf('760200', 'manufacture'), '2076-02-29');
    assert.equal(dateOf('770200', 'manufacture'), '1977-02-28');
  });

  await test('DATE-C3. AI (17) DD=00 keeps its month-end meaning (generic GS1, unchanged)', () => {
    assert.equal(dateOf('270200', 'expiry'), '2027-02-28');
    assert.equal(dateOf('240200', 'expiry'), '2024-02-29', 'leap year end-of-February');
    assert.equal(dateOf('270400', 'expiry'), '2027-04-30');
    assert.equal(
      iso(parsedFields(`01${GTIN_A}17270200`).fields.expiryDate),
      '2027-02-28',
    );
  });

  await test('DATE-C3b. AI (11) and AI (17) DD=00 now resolve IDENTICALLY under generic GS1', () => {
    // The old code split them (first-of-month vs last-of-month). Nothing in
    // the General Specifications supports that split, so pin the equality.
    for (const yymm of ['2402', '2403', '2711', '2612']) {
      assert.equal(
        dateOf(`${yymm}00`, 'manufacture'),
        dateOf(`${yymm}00`, 'expiry'),
        `AI (11) and AI (17) must agree on ${yymm}00 under generic GS1`,
      );
    }
  });

  await test('DATE-C4. regulated healthcare: AI (11) DD=00 is REFUSED, not resolved', () => {
    // GS1 Healthcare requires a real day 01-31 on AI (11) for regulated
    // healthcare trade items. Resolving 00 would mint a manufacture date the
    // package never printed and attach it to a traceability record.
    assert.equal(reasonOf('240300', 'manufacture', 'regulated_healthcare'), 'DATE_DAY_UNSPECIFIED');
    assert.equal(dateOf('240300', 'manufacture', 'regulated_healthcare'), null);
    // The whole element string is malformed, so no usable identifier survives.
    assert.equal(
      elementReason(`01${GTIN_A}11240300`, 'regulated_healthcare'),
      'DATE_DAY_UNSPECIFIED',
    );
    // A REAL day is still accepted under the same policy — the refusal is
    // scoped to DD=00, it does not reject regulated dates in general.
    assert.equal(dateOf('240315', 'manufacture', 'regulated_healthcare'), '2024-03-15');
  });

  await test('DATE-C5. regulated healthcare: AI (17) DD=00 is REFUSED, not resolved', () => {
    assert.equal(reasonOf('270200', 'expiry', 'regulated_healthcare'), 'DATE_DAY_UNSPECIFIED');
    assert.equal(
      elementReason(`01${GTIN_A}17270200`, 'regulated_healthcare'),
      'DATE_DAY_UNSPECIFIED',
    );
    assert.equal(dateOf('270228', 'expiry', 'regulated_healthcare'), '2027-02-28');
  });

  await test('DATE-C5b. an out-of-range day stays DATE_INVALID_DAY under BOTH policies', () => {
    // The regulated refusal must not swallow the ordinary calendar refusal:
    // 32 is not "unspecified", it is invalid, and the reasons must stay
    // distinguishable for anything reading them.
    for (const policy of ['generic', 'regulated_healthcare'] as const) {
      assert.equal(reasonOf('240132', 'manufacture', policy), 'DATE_INVALID_DAY', policy);
      assert.equal(reasonOf('230229', 'expiry', policy), 'DATE_INVALID_DAY', policy);
      assert.equal(reasonOf('241301', 'manufacture', policy), 'DATE_INVALID_MONTH', policy);
    }
  });

  await test('DATE-C5c. NoraMedi declares regulated_healthcare, and the declaration is what runs', () => {
    // The POLICY VALUE, not a source string: parse under the exported constant
    // and assert the refusal actually happens. If the constant is flipped to
    // 'generic' this fails, which is the point — the choice must stay visible.
    assert.equal(NORAMEDI_GS1_DATE_POLICY, 'regulated_healthcare');
    assert.equal(
      elementReason(`01${GTIN_A}17270200`, NORAMEDI_GS1_DATE_POLICY),
      'DATE_DAY_UNSPECIFIED',
      'the declared NoraMedi policy must be the one that refuses DD=00',
    );
    // And the compatibility shim, which production still exports, refuses it
    // by returning null rather than a half-parsed identifier.
    assert.equal(parseGs1(`01${GTIN_A}17270200`), null);
    // A DD=00 scan is refused as GS1 but NOT rejected outright: the raw code
    // is still a literal candidate, exactly like any other malformed string.
    assert.equal(elementReason(`01${GTIN_A}17270200`, 'generic'), null, 'generic still resolves it');
  });

  await test('DATE-C6. a two-digit year inside the current century resolves there (REF_YEAR 2026)', () => {
    assert.equal(dateOf('260101', 'expiry'), '2026-01-01', 'the reference year itself');
    assert.equal(dateOf('300101', 'expiry'), '2030-01-01', 'a few years ahead');
    assert.equal(dateOf('250101', 'manufacture'), '2025-01-01', 'a year behind');
    assert.equal(dateOf('000101', 'manufacture'), '2000-01-01', 'the start of the century');
  });

  await test('DATE-C7. YY 51-76 is 20xx under GS1 — the old fixed window called these 19xx', () => {
    // THE falsification case for blocker 2. Old implementation: 1951/1976.
    // GS1 with REF_YEAR 2026: 2051/2076, because both are within +50 years.
    assert.equal(dateOf('510101', 'expiry'), '2051-01-01');
    assert.equal(dateOf('600615', 'expiry'), '2060-06-15');
    assert.equal(dateOf('760101', 'expiry'), '2076-01-01');
    // An expiry read as 1951 instead of 2051 is not a cosmetic error: every
    // expiry check downstream would treat the lot as long expired.
    assert.notEqual(dateOf('510101', 'expiry'), '1951-01-01');
  });

  await test('DATE-C8. the 49-years-past boundary: YY 77 is 1977 with REF_YEAR 2026', () => {
    assert.equal(dateOf('770101', 'manufacture'), '1977-01-01', 'exactly 49 years past');
    // NOTE: this particular boundary is the ONE value where the GS1 rule and
    // the old fixed window happen to agree at REF_YEAR 2026, so C8 passing is
    // not evidence the century rule is right — DATE-C7/C9/C10 are.
    assert.equal(dateOf('991231', 'manufacture'), '1999-12-31', 'well inside the past half');
    assert.equal(gs1CenturyYear(77, 2026), 1977);
    assert.equal(gs1CenturyYear(77, 2026), REF_YEAR - 49);
  });

  await test('DATE-C9. the 50-years-future boundary: YY 76 is 2076, and 77 is NOT 2077', () => {
    assert.equal(gs1CenturyYear(76, 2026), 2076);
    assert.equal(gs1CenturyYear(76, 2026), REF_YEAR + 50);
    // Through the parser too: a test that only exercises gs1CenturyYear()
    // would still pass if parseGs1Date stopped calling it.
    assert.equal(dateOf('760101', 'expiry'), '2076-01-01');
    assert.equal(iso(parsedFields(`01${GTIN_A}17760101`).fields.expiryDate), '2076-01-01');
    // The boundary is hard: one year further and the same encoding means the
    // OTHER end of the window. This is the standard, not a bug in the parser.
    assert.equal(gs1CenturyYear(77, 2026), 1977);
    assert.notEqual(gs1CenturyYear(77, 2026), 2077);
  });

  await test('DATE-C10. the GS1 window is exactly 100 years wide, so NO YY falls outside it', () => {
    /**
     * DEFINED BEHAVIOUR FOR "BEYOND THE WINDOW", stated explicitly because the
     * intuitive answer ("refuse it") is not implementable:
     *
     * The GS1 rule maps 00-99 onto [REF_YEAR-49, REF_YEAR+50] — 100 distinct
     * years for 100 distinct inputs, a bijection. There is therefore NO
     * two-digit year a parser could refuse as out of range, and this test
     * proves that rather than asserting a refusal that cannot exist.
     *
     * The limitation is on the encoding side: a real date outside that span
     * cannot be expressed in a 6-digit GS1 date at all. With REF_YEAR 2026 a
     * genuine 2077 expiry would be printed `77` and read back as 1977. Six
     * digits carry no information that would let any parser tell those apart,
     * so the defined behaviour is deterministic in-window interpretation, and
     * the aliasing is documented in the evidence file rather than papered over
     * with a guess.
     */
    const years = new Set<number>();
    for (let yy = 0; yy <= 99; yy += 1) years.add(gs1CenturyYear(yy, REF_YEAR));
    assert.equal(years.size, 100, 'every YY must map to a DISTINCT year — no collisions, no gaps');
    assert.equal(Math.min(...years), REF_YEAR - 49, 'the window starts 49 years in the past');
    assert.equal(Math.max(...years), REF_YEAR + 50, 'the window ends 50 years in the future');
    // The old fixed window would answer 1951 / 2050 here.
    assert.notEqual(Math.min(...years), 1951);
    assert.notEqual(Math.max(...years), 2050);
    // The unrepresentable-date alias, asserted so the behaviour is pinned and
    // not merely described in a comment.
    assert.equal(dateOf('770101', 'expiry'), '1977-01-01', 'a genuine 2077 expiry aliases to 1977');

    // The same window, measured through parseGs1Date rather than through the
    // helper, so that reverting the CALL SITE to a fixed window is caught here
    // and not only in DATE-C7.
    const parsedYears = new Set<number>();
    for (let yy = 0; yy <= 99; yy += 1) {
      const value = dateOf(`${String(yy).padStart(2, '0')}0101`, 'expiry');
      assert.ok(value, `YY=${yy} must resolve`);
      parsedYears.add(Number(value!.slice(0, 4)));
    }
    assert.equal(parsedYears.size, 100, 'the parser must reproduce the same bijection');
    assert.equal(Math.min(...parsedYears), REF_YEAR - 49);
    assert.equal(Math.max(...parsedYears), REF_YEAR + 50);
  });

  await test('DATE-C10b. the window MOVES with the reference year — it is not a 20xx assumption', () => {
    // Same YY, different anchors, different centuries. This is what makes the
    // rule GS1-compliant rather than a hard-coded table, and it is asserted
    // with explicit anchors so it can never depend on when the suite runs.
    assert.equal(gs1CenturyYear(30, 2026), 2030, '2026: +4 years');
    assert.equal(gs1CenturyYear(30, 2080), 2130, '2080: +50 years, next century');
    assert.equal(gs1CenturyYear(31, 2080), 2031, '2080: 49 years past, current century');
    assert.equal(gs1CenturyYear(10, 2080), 2110, '2080: +30 years, next century');
    assert.equal(gs1CenturyYear(99, 1999), 1999, 'a reference year in the previous century');
    assert.equal(gs1CenturyYear(0, 1999), 2000, '1999: YY=00 is the year after, not 1900');
    // Every anchor keeps the same 100-year span.
    for (const anchor of [1999, 2026, 2080, 2100]) {
      const span = new Set<number>();
      for (let yy = 0; yy <= 99; yy += 1) span.add(gs1CenturyYear(yy, anchor));
      assert.equal(Math.min(...span), anchor - 49, `window start for ${anchor}`);
      assert.equal(Math.max(...span), anchor + 50, `window end for ${anchor}`);
    }
  });

  await test('DATE-C11. the reference year is INJECTED — the parser reads no clock, and 2026 is not hard-coded', () => {
    // Determinism, as a source property rather than a lucky test run: if
    // parseGs1Date ever reads the clock itself, every boundary assertion above
    // silently becomes time-dependent again.
    const gs1Code = codeOnly('../services/inventory/gs1.ts');
    const dateFnStart = gs1Code.indexOf('export function parseGs1Date');
    assert.ok(dateFnStart > 0, 'parseGs1Date not found');
    const dateFnBody = gs1Code.slice(dateFnStart, gs1Code.indexOf('\nexport ', dateFnStart + 1));
    assert.doesNotMatch(dateFnBody, /Date\.now\(\)/, 'parseGs1Date must not read the clock');
    assert.match(dateFnBody, /options\.referenceYear/, 'the anchor must come from the caller');

    // No year literal anywhere in gs1.ts CODE (prose in doc comments is fine,
    // which is why this reads the comment-stripped source).
    assert.doesNotMatch(
      gs1Code,
      /\b(?:19|20)\d{2}\b/,
      'gs1.ts must not hard-code a year — the century rule is computed from referenceYear',
    );

    // Production passes BOTH inputs explicitly at the call site. EPIC-05-AIDC-001A:
    // resolveScan no longer calls parseGs1ElementString directly — it calls the
    // canonical classifier, which owns the one parseGs1ElementString call and
    // hands the resolver its gs1Probe (see aidcClassifier.ts's module header,
    // "NO DOUBLE GS1 PARSE"). The injected inputs are unchanged either way.
    //
    // EPIC-05-AIDC-001E-R4: the FIRST argument is now `rawCode` (untrimmed),
    // not `code` — see hibc.ts's EPIC-05-AIDC-001E-R4 UPDATE and this suite's
    // own R4-LGS-N below. classifyAidcPayload computes its own
    // `normalizedRaw = rawCode.trim()` internally (byte-identical to `code`),
    // so this does not reopen DATE-C11's own claim: referenceYear/datePolicy
    // are still injected explicitly, at this exact call site, unchanged.
    const resolverSrc = src('../services/inventory/scanResolver.ts');
    assert.match(
      resolverSrc,
      /classifyAidcPayload\(rawCode,\s*\{[\s\S]{0,200}?referenceYear:\s*currentGs1ReferenceYear\(\)[\s\S]{0,200}?datePolicy:\s*NORAMEDI_GS1_DATE_POLICY/,
      'resolveScan must inject the real current year and the declared policy into the canonical classifier explicitly',
    );
  });

  await test('AIDC-C1. resolveScan is wired to the canonical AIDC classifier, not merely defining unused foundation code (EPIC-05-AIDC-001A)', () => {
    const resolverSrc = src('../services/inventory/scanResolver.ts');
    assert.match(
      resolverSrc,
      /import\s*\{\s*classifyAidcPayload\s*\}\s*from\s*'\.\/aidcClassifier\.js'/,
      'resolveScan must import the canonical classifier',
    );
    // No double GS1 parse: the direct parseGs1ElementString(code, ...) call
    // site this suite used to pin (see the superseded DATE-C11/R4-LGS-N
    // assertions above) must be gone from resolveScan — the classifier is the
    // only caller of parseGs1ElementString for this code now.
    assert.doesNotMatch(
      resolverSrc,
      /parseGs1ElementString\(code,/,
      'resolveScan must not call parseGs1ElementString directly any more — it must reuse classifyAidcPayload\'s gs1Probe instead',
    );
  });

  await test('DATE-C12. realistic package dates are unchanged by the new century rule', () => {
    // The rule change must not disturb anything a clinic actually scans today;
    // only the far ends of the window move. Pinned so a future change to the
    // algorithm cannot quietly shift ordinary dates.
    assert.equal(dateOf('240115', 'manufacture'), '2024-01-15');
    assert.equal(dateOf('270331', 'expiry'), '2027-03-31');
    assert.equal(dateOf('271231', 'expiry'), '2027-12-31');
    assert.equal(dateOf('500101', 'expiry'), '2050-01-01', 'unchanged from the old window');
  });

  await test('P11. an UNSUPPORTED AI stops parsing and is reported — it never mis-slices what follows', () => {
    // (30) is a variable-length count AI this parser does not implement.
    // Guessing its length would corrupt every field after it; stopping does not.
    const result = parsedFields(`01${GTIN_A}30123`);
    assert.equal(result.fields.gtin, GTIN_A, 'fields read BEFORE the unsupported AI are still exact');
    assert.equal(result.unsupportedAi, '30');
    assert.equal(result.fields.lot, null, 'nothing after the unsupported AI is guessed at');
  });

  await test('P11b. an unsupported AI appearing FIRST is reported as not_gs1, not as a broken package', () => {
    assert.equal(parseGs1ElementString('30123456').status, 'not_gs1');
  });

  await test('P11c. an empty or over-long variable-length field is malformed', () => {
    const empty = parseGs1ElementString(`01${GTIN_A}10${GS}17270331`);
    assert.equal(empty.status, 'malformed');
    if (empty.status === 'malformed') assert.equal(empty.reason, 'FIELD_EMPTY');

    const tooLong = parseGs1ElementString(`01${GTIN_A}10${'L'.repeat(21)}`);
    assert.equal(tooLong.status, 'malformed');
    if (tooLong.status === 'malformed') assert.equal(tooLong.reason, 'FIELD_TOO_LONG');
  });

  await test('P11d. no input throws — malformed, adversarial and empty strings all return a value', () => {
    const inputs = ['', '   ', '01', '0', ']d2', ']d201', '17', '10', GS, `01${GS}`, '01'.repeat(40), '\u0000\u0001', 'DROP TABLE'];
    for (const input of inputs) {
      assert.doesNotThrow(() => parseGs1ElementString(input), `parseGs1ElementString threw on ${JSON.stringify(input)}`);
      assert.doesNotThrow(() => parseGs1(input), `parseGs1 threw on ${JSON.stringify(input)}`);
    }
  });

  // ───────────────────────────────────────────────────────────────────────────
  section('P12: a non-GS1 literal barcode is not GS1, and is never rejected');

  await test('P12. a plain literal barcode reports not_gs1 (so the caller falls back to a literal match)', () => {
    for (const literal of ['NM-abc-123', 'SHELF-LABEL-7', 'ABC123', '  ']) {
      assert.equal(parseGs1ElementString(literal).status, 'not_gs1', literal);
      assert.equal(parseGs1(literal), null, literal);
    }
  });

  await test('P12b. an EAN-13 that happens to START with "01" is not mistaken for a usable GS1 GTIN', () => {
    // This is the false-positive that matters: `01` + 11 more digits looks like
    // AI (01) with a short GTIN. It must be malformed (not a truncated GTIN),
    // which leaves the caller's literal fallback as the only match path.
    const looksLikeAi01 = '0112345678901';
    assert.equal(looksLikeAi01.length, 13);
    assert.equal(parseGs1ElementString(looksLikeAi01).status, 'malformed');
    assert.equal(parseGs1(looksLikeAi01), null, 'the compatibility shim returns null, so the literal candidate survives');
  });

  // ───────────────────────────────────────────────────────────────────────────
  section(
    'R4-LGS: EPIC-05-GS1-UDI-001-R4 — a leading FNC1/ASCII-GS before AI 01 (proven in REAL production ' +
      'diagnostics: gsPositions containing 0, firstAiPrefix NON_NUMERIC, normalizationChanged=false) must not ' +
      'report not_gs1 for an otherwise well-formed element string',
  );

  await test('R4-LGS-A. leading GS + (01) alone parses — mirrors PRODUCTION CAPTURE shape stringLength=40, gsPositions=[0]', () => {
    const { fields } = parsedFields(`${GS}01${GTIN_A}`);
    assert.equal(fields.gtin, GTIN_A);
    assert.equal(fields.lot, null);
  });

  await test('R4-LGS-B. leading GS + (01)+(10)+internal GS+(11)+(17) — GTIN/LOT/manufacture/expiry all parsed, mirrors PRODUCTION CAPTURE shape stringLength=47, gsPositions=[0,30]', () => {
    const { fields } = parsedFields(`${GS}01${GTIN_A}10LOTX${GS}1124011517270331`);
    assert.equal(fields.gtin, GTIN_A);
    assert.equal(fields.lot, 'LOTX');
    assert.equal(iso(fields.manufactureDate), '2024-01-15');
    assert.equal(iso(fields.expiryDate), '2027-03-31');
  });

  await test('R4-LGS-C. the INTERNAL GS survives and remains the AI (10) terminator — it is never the one stripped', () => {
    // Without the internal GS terminating LOTX, it would swallow the dates
    // that follow it (see P4b's non-leading-GS version of this same trap).
    const { fields } = parsedFields(`${GS}01${GTIN_A}10LOTX${GS}17270331`);
    assert.equal(fields.lot, 'LOTX', 'the lot must stop at the internal GS, not run into the expiry digits');
    assert.equal(iso(fields.expiryDate), '2027-03-31');
  });

  await test('R4-LGS-D. the SAME string without a leading GS parses identically — this task changes nothing for the pre-existing shape', () => {
    const withLeadingGs = parsedFields(`${GS}01${GTIN_A}10LOTX${GS}1124011517270331`).fields;
    const without = parsedFields(`01${GTIN_A}10LOTX${GS}1124011517270331`).fields;
    assert.equal(withLeadingGs.gtin, without.gtin);
    assert.equal(withLeadingGs.lot, without.lot);
    assert.equal(iso(withLeadingGs.manufactureDate), iso(without.manufactureDate));
    assert.equal(iso(withLeadingGs.expiryDate), iso(without.expiryDate));
  });

  await test('R4-LGS-E. an AIM symbology identifier followed by a leading GS is tolerated — the AIM prefix is stripped first, then the leading GS', () => {
    const { fields } = parsedFields(`]d2${GS}01${GTIN_A}10LOTD`);
    assert.equal(fields.gtin, GTIN_A);
    assert.equal(fields.lot, 'LOTD');
    // Direct proof of the normalization function's order, independent of parsing.
    assert.equal(normalizeGs1ElementStringInput(`]d2${GS}01${GTIN_A}`), `01${GTIN_A}`);
  });

  await test('R4-LGS-F. a malformed GTIN behind a leading GS is still malformed — never parsed', () => {
    const wrong = GTIN_A.slice(0, 13) + String((Number(GTIN_A[13]) + 1) % 10);
    const result = parseGs1ElementString(`${GS}01${wrong}`);
    assert.equal(result.status, 'malformed');
    if (result.status === 'malformed') assert.equal(result.reason, 'GTIN_CHECK_DIGIT');
  });

  await test('R4-LGS-G. an invalid date behind a leading GS is still malformed', () => {
    const result = parseGs1ElementString(`${GS}01${GTIN_A}11241301`, { referenceYear: REF_YEAR }); // month 13
    assert.equal(result.status, 'malformed');
    if (result.status === 'malformed') assert.equal(result.reason, 'DATE_INVALID_MONTH');
  });

  await test('R4-LGS-H. FIELD_TOO_LONG behind a leading GS still recovers the GTIN via partialFields — R2 behaviour is unchanged by R4', () => {
    const raw = `${GS}01${GTIN_A}10${'X'.repeat(25)}`; // unterminated (no GS), over the 20-char GS1 max
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR });
    assert.equal(result.status, 'malformed');
    if (result.status !== 'malformed') return;
    assert.equal(result.ai, '10');
    assert.equal(result.reason, 'FIELD_TOO_LONG');
    assert.equal(result.partialFields.gtin, GTIN_A);
    assert.equal(recoverableGs1Fields(result)?.gtin, GTIN_A);
  });

  await test('R4-LGS-I. a plain non-GS1 literal barcode still reports not_gs1 — this task never widens what counts as GS1', () => {
    for (const literal of ['NM-abc-123', 'SHELF-LABEL-7', 'ABC123']) {
      assert.equal(parseGs1ElementString(literal).status, 'not_gs1', literal);
    }
    // A leading GS ahead of a literal that still does not resolve to a
    // supported AI must also stay not_gs1 — stripping the GS does not make
    // an ordinary barcode into GS1 data.
    assert.equal(parseGs1ElementString(`${GS}NM-abc-123`).status, 'not_gs1');
  });

  await test('R4-LGS-J. a random leading control/non-numeric character that is NOT ASCII GS must NOT be stripped — not_gs1, never forced into GS1 parsing', () => {
    // SOH (code point 1, escaped rather than embedded as a literal byte — this
    // suite's own R1 fix already established why: a raw control byte here makes
    // `git diff` render nothing and git classify the file as binary) is a
    // plausible mis-decode neighbour of GS (code point 29) but is not it;
    // stripping it too would be exactly the heuristic broadening this task forbids.
    const soh = '\u0001';
    assert.equal(parseGs1ElementString(`${soh}01${GTIN_A}`).status, 'not_gs1');
    assert.equal(parseGs1ElementString(`X01${GTIN_A}`).status, 'not_gs1');
    assert.notEqual(normalizeGs1ElementStringInput(`${soh}01${GTIN_A}`), `01${GTIN_A}`);
  });

  await test('R4-LGS-K. MULTIPLE leading GS characters are explicitly REFUSED (not_gs1) — only exactly one is tolerated', () => {
    // Policy decision, stated and tested rather than left implicit: GS1's
    // FNC1-in-first-position is a single one-time flag with no repeat form,
    // and both real production captures showed exactly one leading GS, never
    // a run of them. Only the first is ever stripped; a second still-present
    // leading GS fails the not_gs1 guard by construction.
    const twoLeading = `${GS}${GS}01${GTIN_A}`;
    assert.equal(parseGs1ElementString(twoLeading).status, 'not_gs1');
    assert.equal(
      normalizeGs1ElementStringInput(twoLeading),
      `${GS}01${GTIN_A}`,
      'exactly one GS is consumed, the rest is left untouched for the not_gs1 guard to see',
    );

    const threeLeading = `${GS}${GS}${GS}01${GTIN_A}`;
    assert.equal(parseGs1ElementString(threeLeading).status, 'not_gs1', 'the refusal holds for any run length beyond one');
  });

  await test('R4-LGS-L. regulated-healthcare DD=00 behind a leading GS is still refused — R4 does not soften §3a\'s business rule', () => {
    const raw = `${GS}01${GTIN_A}17270200`;
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR, datePolicy: 'regulated_healthcare' });
    assert.equal(result.status, 'malformed');
    if (result.status === 'malformed') assert.equal(result.reason, 'DATE_DAY_UNSPECIFIED');
  });

  await test('R4-LGS-M. normalizeGs1ElementStringInput in isolation: whitespace, no-GS, and leading-GS-only inputs', () => {
    assert.equal(normalizeGs1ElementStringInput(`  01${GTIN_A}  `), `01${GTIN_A}`, 'surrounding whitespace is still trimmed');
    assert.equal(normalizeGs1ElementStringInput(`01${GTIN_A}`), `01${GTIN_A}`, 'no leading GS: input passes through unchanged');
    assert.equal(normalizeGs1ElementStringInput(GS), '', 'a lone leading GS strips to empty, never throws');
    assert.doesNotThrow(() => normalizeGs1ElementStringInput(''));
  });

  await test('R4-LGS-N. resolveScan\'s call site is unchanged — R4 lives entirely inside parseGs1ElementString, not at the resolver boundary', () => {
    // Source regression: the resolver (via the canonical classifier — see
    // AIDC-C1/DATE-C11 above, EPIC-05-AIDC-001A) must still hand off the
    // RAW value — never a pre-normalized value of its own —
    // normalizeGs1ElementStringInput must be an internal detail of the
    // parser, not something every caller has to remember to apply.
    //
    // EPIC-05-AIDC-001E-R4 renamed the exact identifier passed here from
    // `code` (`rawCode.trim()`) to `rawCode` itself, so the canonical
    // classifier's HIBC branch can decode a message whose real check
    // character is a space without it being stripped first — see hibc.ts's
    // EPIC-05-AIDC-001E-R4 UPDATE. `classifyAidcPayload` still computes its
    // own `normalizedRaw = rawCode.trim()` internally for every OTHER branch
    // (byte-identical to the old `code`), so this GS1 normalization claim is
    // unaffected either way: this suite's own R4 GS1-normalization coverage
    // above never touches this call site.
    const resolverSrc = src('../services/inventory/scanResolver.ts');
    assert.doesNotMatch(resolverSrc, /normalizeGs1ElementStringInput/, 'the resolver must not need to know about this normalization');
    assert.match(resolverSrc, /classifyAidcPayload\(rawCode,/, 'resolveScan must pass its own RAW (untrimmed) rawCode to the canonical classifier (EPIC-05-AIDC-001E-R4)');
  });

  // ───────────────────────────────────────────────────────────────────────────
  section('R2-P13: EPIC-05-GS1-UDI-001-R2 — a lost GS1 group separator must not discard an already-valid GTIN');

  await test('R2-P13a. REAL-CARRIER SHAPE: a checksum-valid GTIN followed by an unterminated AI (10) (the FNC1/ASCII-GS separator did not survive decode) is still malformed FIELD_TOO_LONG, but the GTIN is recoverable via partialFields', () => {
    // Mirrors the production failure: AI (01) GTIN decodes correctly (it is
    // fixed-length and position-based, so it is immune to a lost separator
    // elsewhere), then AI (10) LOT — with no GS to terminate it — runs on
    // into what should have been AI (11)/(17)/(21)'s own digits and overflows
    // the 20-character GS1 max for a variable-length field.
    const REAL_CARRIER = `01${GTIN_A}10LOT20242401152703310912`;
    const result = parseGs1ElementString(REAL_CARRIER, { referenceYear: REF_YEAR, datePolicy: 'regulated_healthcare' });
    assert.equal(result.status, 'malformed');
    if (result.status !== 'malformed') return;
    assert.equal(result.ai, '10');
    assert.equal(result.reason, 'FIELD_TOO_LONG');
    // The load-bearing assertion: the GTIN survived, independently validated
    // BEFORE parsing ever reached the field that failed.
    assert.equal(result.partialFields.gtin, GTIN_A);
    // The non-negotiable safety rule, restated as a test: the field that
    // actually failed is NEVER guessed at — not truncated, not best-effort
    // sliced. It is simply absent.
    assert.equal(result.partialFields.lot, null);
    assert.equal(result.partialFields.manufactureDate, null);
    assert.equal(result.partialFields.expiryDate, null);
    assert.equal(result.partialFields.serial, null);
  });

  await test('R2-P13b. a fixed-length AI parsed BEFORE the corrupted field is preserved too — never re-derived, never guessed', () => {
    // AI (11) manufacture date parses (and validates) fully BEFORE the loop
    // reaches the runaway AI (10) later in the string.
    const raw = `01${GTIN_A}11240115` + `10LOT12345678901234567890`; // AI (10) value is 23 chars, over the 20-char GS1 max

    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR, datePolicy: 'regulated_healthcare' });
    assert.equal(result.status, 'malformed');
    if (result.status !== 'malformed') return;
    assert.equal(result.reason, 'FIELD_TOO_LONG');
    assert.equal(result.partialFields.gtin, GTIN_A);
    assert.equal(result.partialFields.manufactureDate?.toISOString().slice(0, 10), '2024-01-15');
    assert.equal(result.partialFields.lot, null, 'the corrupted field itself is still never guessed');
  });

  await test('R2-P13c. when the GTIN itself is the malformed field, there is nothing to recover', () => {
    const badGtin = GTIN_A.slice(0, -1) + String((Number(GTIN_A[GTIN_A.length - 1]) + 1) % 10); // wrong check digit
    const raw = `01${badGtin}10LOT-X`;
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR });
    assert.equal(result.status, 'malformed');
    if (result.status !== 'malformed') return;
    assert.equal(result.reason, 'GTIN_CHECK_DIGIT');
    assert.equal(result.partialFields.gtin, null, 'a malformed GTIN itself must never appear as a "recovered" identity');
  });

  await test('R2-P13d. partialFields is populated even under a regulated-healthcare DATE_DAY_UNSPECIFIED refusal — the PARSER makes no policy judgment about whether that GTIN should be used; that exclusion is scanResolver\'s job (see recoverableGs1Fields), not gs1.ts\'s', () => {
    const raw = `01${GTIN_A}17270200`; // AI (17) DD=00 — refused only under regulated_healthcare
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR, datePolicy: 'regulated_healthcare' });
    assert.equal(result.status, 'malformed');
    if (result.status !== 'malformed') return;
    assert.equal(result.reason, 'DATE_DAY_UNSPECIFIED');
    assert.equal(result.partialFields.gtin, GTIN_A, 'the parser itself does not withhold this — the withholding is a resolver-level policy choice');
  });

  await test('R2-P13e. resolveScan\'s recoverableGs1Fields() is what actually enforces the exclusion: a full parse and a boundary-loss malformed result both yield the GTIN, but DATE_DAY_UNSPECIFIED yields null', () => {
    const fullyParsed = parseGs1ElementString(`01${GTIN_A}10LOT-OK`, { referenceYear: REF_YEAR });
    assert.equal(recoverableGs1Fields(fullyParsed)?.gtin, GTIN_A);

    const boundaryLoss = parseGs1ElementString(`01${GTIN_A}10LOT12345678901234567890`, { referenceYear: REF_YEAR });
    assert.equal(recoverableGs1Fields(boundaryLoss)?.gtin, GTIN_A, 'a decoder-boundary loss must still surface the GTIN');

    const regulatedRefusal = parseGs1ElementString(`01${GTIN_A}17270200`, { referenceYear: REF_YEAR, datePolicy: 'regulated_healthcare' });
    assert.equal(recoverableGs1Fields(regulatedRefusal), null, 'the regulated-healthcare DD=00 business refusal must NOT be softened by R2');

    const gtinItselfBad = parseGs1ElementString(`0112345678901210LOT`, { referenceYear: REF_YEAR });
    assert.equal(recoverableGs1Fields(gtinItselfBad), null);

    assert.equal(recoverableGs1Fields({ status: 'not_gs1' }), null);
  });

  // ───────────────────────────────────────────────────────────────────────────
  section(
    'R2-P14: controller-review narrowing — recoverableGs1Fields() recovers ONLY (AI 10 or 21) + FIELD_TOO_LONG, ' +
      'stated positively, never by excluding one bad reason at a time',
  );

  await test('R2-P14-1. AI (10) + FIELD_TOO_LONG => the GTIN IS recovered', () => {
    const raw = `01${GTIN_A}10${'X'.repeat(25)}`; // unterminated (no GS), over the 20-char GS1 max
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR });
    assert.equal(result.status, 'malformed');
    if (result.status !== 'malformed') return;
    assert.equal(result.ai, '10');
    assert.equal(result.reason, 'FIELD_TOO_LONG');
    assert.equal(recoverableGs1Fields(result)?.gtin, GTIN_A);
  });

  await test('R2-P14-2. AI (21) + FIELD_TOO_LONG => the GTIN IS recovered too — the rule is symmetric across both variable-length AIs', () => {
    const raw = `01${GTIN_A}21${'X'.repeat(25)}`; // unterminated (no GS), over the 20-char GS1 max
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR });
    assert.equal(result.status, 'malformed');
    if (result.status !== 'malformed') return;
    assert.equal(result.ai, '21');
    assert.equal(result.reason, 'FIELD_TOO_LONG');
    assert.equal(recoverableGs1Fields(result)?.gtin, GTIN_A);
  });

  await test('R2-P14-3. valid GTIN + invalid AI (11) MONTH => null (not recoverable)', () => {
    const raw = `01${GTIN_A}11241315`; // month 13
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR });
    assert.equal(result.status, 'malformed');
    if (result.status !== 'malformed') return;
    assert.equal(result.reason, 'DATE_INVALID_MONTH');
    assert.equal(result.partialFields.gtin, GTIN_A, 'the parser itself still surfaces it in partialFields...');
    assert.equal(recoverableGs1Fields(result), null, '...but the resolver-level rule must not recover a date-failure AI');
  });

  await test('R2-P14-4. valid GTIN + invalid AI (11) DAY => null (not recoverable)', () => {
    const raw = `01${GTIN_A}11240132`; // day 32
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR });
    assert.equal(result.status, 'malformed');
    if (result.status !== 'malformed') return;
    assert.equal(result.reason, 'DATE_INVALID_DAY');
    assert.equal(recoverableGs1Fields(result), null);
  });

  await test('R2-P14-5. valid GTIN + invalid AI (17) MONTH => null (not recoverable)', () => {
    const raw = `01${GTIN_A}17271301`; // month 13
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR });
    assert.equal(result.status, 'malformed');
    if (result.status !== 'malformed') return;
    assert.equal(result.reason, 'DATE_INVALID_MONTH');
    assert.equal(recoverableGs1Fields(result), null);
  });

  await test('R2-P14-6. valid GTIN + invalid AI (17) DAY => null (not recoverable)', () => {
    const raw = `01${GTIN_A}17270132`; // day 32
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR });
    assert.equal(result.status, 'malformed');
    if (result.status !== 'malformed') return;
    assert.equal(result.reason, 'DATE_INVALID_DAY');
    assert.equal(recoverableGs1Fields(result), null);
  });

  await test('R2-P14-7. DATE_DAY_UNSPECIFIED (regulated-healthcare DD=00 business refusal) => null (not recoverable), restated at the narrowed rule', () => {
    const raw = `01${GTIN_A}17270200`;
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR, datePolicy: 'regulated_healthcare' });
    assert.equal(result.status, 'malformed');
    if (result.status !== 'malformed') return;
    assert.equal(result.reason, 'DATE_DAY_UNSPECIFIED');
    assert.equal(recoverableGs1Fields(result), null);
  });

  await test('R2-P14-8. a malformed GTIN itself => null (not recoverable) — there is nothing to recover', () => {
    const badGtin = GTIN_A.slice(0, -1) + String((Number(GTIN_A[GTIN_A.length - 1]) + 1) % 10);
    const raw = `01${badGtin}10LOT-X`;
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR });
    assert.equal(result.status, 'malformed');
    if (result.status !== 'malformed') return;
    assert.equal(result.reason, 'GTIN_CHECK_DIGIT');
    assert.equal(recoverableGs1Fields(result), null);
  });

  await test('R2-P14-9. FIELD_EMPTY on a variable-length AI => null (not recoverable) — that AI terminated correctly, it is simply invalid, not a lost separator', () => {
    const raw = `01${GTIN_A}10${GS}17270331`; // AI (10) immediately terminated with zero-length content
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR });
    assert.equal(result.status, 'malformed');
    if (result.status !== 'malformed') return;
    assert.equal(result.reason, 'FIELD_EMPTY');
    assert.equal(recoverableGs1Fields(result), null);
  });

  // ───────────────────────────────────────────────────────────────────────────
  section('INV-E2E-177: a lost AI(10)/GS separator that stays UNDER the 20-char max');

  /**
   * INV-E2E-177 — R2-P14-1/2 above already pin the lost-separator case where the
   * run-on tail overflows AI (10)'s 20-char maximum (FIELD_TOO_LONG, GTIN
   * recoverable). This pins the DIFFERENT, previously untested case where the
   * run-on tail — the lot PLUS a swallowed AI (17) — is itself <= 20 characters.
   * That case is not malformed at all: `variableMaxLength` never trips, so
   * `parseGs1ElementString` returns `status: 'parsed'` with no error, no
   * `unsupportedAi`, and no signal of any kind that AI (17) was ever present in
   * the input.
   *
   * The real product these two tests use — GTIN 07630031743299, LOT-A,
   * exp 2028-10-31 — is the SAME canonical "Bio Implant X" example already used
   * by inventoryImport.ts and inventoryTraceabilityInput.test.ts (not a
   * synthetic GTIN), so RC1's GTIN is a real, check-digit-valid, already-known
   * identifier rather than an invented one.
   *
   * WHAT THIS DOES AND DOES NOT ASSERT: it does NOT assert that a lost
   * separator should produce a warning or a `malformed` result — gs1.ts's own
   * header rule is that a variable-length field runs to the next GS or
   * end-of-string, and "the rest of the string is one opaque lot value" is a
   * GS1-legal reading of an unterminated field, not a parser defect. What these
   * tests pin is narrower and non-negotiable: the parser must never GUESS where
   * AI (10) ends and AI (17) begins. It must not produce a validated lot of
   * exactly "TESTLOT" alongside a validated expiry of 2028-10-31 from the
   * separator-missing input — that would be exactly the heuristic boundary-
   * splitting this file's header (WHY THIS FILE EXISTS, point 1) forbids.
   *
   * A THIRD RISK, OUT OF SCOPE FOR THIS FILE: whether an operator-facing screen
   * should warn when AI (10) is present near its max length with no AI (17) at
   * all is a product/UX question, not a syntax-parser question — see the task
   * evidence doc's separate traceability finding. Nothing here should be read
   * as endorsing silent acceptance at the UI layer; it only pins what THIS pure
   * function does with these bytes.
   *
   * FALSIFICATION: raise `GS1_VARIABLE_LENGTH_AI_MAX_LENGTHS['10']` and RC2
   * still passes with a longer swallowed lot (expected — it is testing
   * ambiguity, not a length boundary). Add any form of heuristic re-splitting
   * of an over-length-looking AI (10) value in `parseGs1ElementString` and RC2
   * fails, because `fields.lot` would stop being the full run-on string and/or
   * `fields.expiryDate` would stop being `null`.
   */
  const RC_GTIN = '07630031743299'; // real, check-digit-valid — see inventoryImport.ts's "Bio Implant X" example
  await test('RC1. CONTROL — real GS (0x1D) between AI (10) and AI (17): GTIN, lot=TESTLOT and expiry=2028-10-31 all parse correctly', () => {
    assert.equal(isValidGtinCheckDigit(RC_GTIN), true, 'sanity: this is a real, valid GTIN, not a made-up digit string');
    const raw = `01${RC_GTIN}10TESTLOT${GS}17281031`;
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR, datePolicy: 'regulated_healthcare' });
    assert.equal(result.status, 'parsed');
    if (result.status !== 'parsed') return;
    assert.equal(result.fields.gtin, RC_GTIN);
    assert.equal(result.fields.lot, 'TESTLOT');
    assert.equal(result.fields.expiryDate?.toISOString(), '2028-10-31T00:00:00.000Z');
    assert.equal(result.fields.manufactureDate, null);
    assert.equal(result.unsupportedAi, null);
  });

  await test('RC2. SEPARATOR-MISSING — the identical bytes with the GS dropped: GTIN is preserved, but the parser does NOT guess a TESTLOT/281031 boundary and does NOT fabricate a validated lot+expiry pair', () => {
    // Exactly the RC1 string with the single GS removed — the literal shape a
    // decoder that fails to transmit FNC1/ASCII-GS would produce.
    const raw = `01${RC_GTIN}10TESTLOT17281031`;
    assert.equal(raw, '010763003174329910TESTLOT17281031', 'pin the exact byte sequence the task specifies');
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR, datePolicy: 'regulated_healthcare' });
    assert.equal(result.status, 'parsed', 'under 20 chars: this does NOT trip FIELD_TOO_LONG, unlike R2-P14-1');
    if (result.status !== 'parsed') return;
    assert.equal(result.fields.gtin, RC_GTIN, 'the fixed-length, position-based GTIN is immune to a lost LATER separator');
    // The negative half of the contract: no guessed boundary, in either direction.
    assert.notEqual(result.fields.lot, 'TESTLOT', 'must not silently produce the "obviously intended" lot by guessing where AI (17) starts');
    assert.equal(result.fields.expiryDate, null, 'must not fabricate a validated expiry from a run-on string AI (10) swallowed');
    assert.equal(result.fields.manufactureDate, null);
    assert.equal(result.unsupportedAi, null, 'the swallowed "17281031" is never re-examined as an AI — it is already inside AI (10)\'s value');
    // The positive half: document exactly what DOES happen, so a future change
    // to the loop's field-boundary logic cannot silently alter it unnoticed.
    assert.equal(result.fields.lot, 'TESTLOT17281031', 'current, correct behaviour: the whole unterminated remainder is one opaque lot value');
  });

  // ───────────────────────────────────────────────────────────────────────────
  section('N: GTIN canonicalization — one product, one identity');

  await test('N1. GTIN-14, EAN-13 and UPC-A of the same product all normalize to ONE canonical GTIN-14', () => {
    // Without this, scanning the DataMatrix and scanning the 1D barcode on the
    // same box would look like two different products.
    assert.equal(normalizeGtin(GTIN_A), GTIN_A);
    assert.equal(normalizeGtin(EAN13_A), GTIN_A, 'EAN-13 is the same identity, right-aligned in 14 digits');
    assert.equal(normalizeGtin(UPCA_A), UPCA_A.padStart(14, '0'));
    assert.equal(normalizeGtin(`  ${GTIN_A}  `), GTIN_A, 'surrounding whitespace is tolerated');
  });

  await test('N2. a length that is not a real GTIN length is refused rather than padded into one', () => {
    // 9/10/11 digits are not GTINs. Padding them would invent an identifier
    // that no package in the world carries.
    for (const bad of ['123456789', '1234567890', '12345678901', '123456789012345']) {
      assert.equal(normalizeGtin(bad), null, bad);
    }
  });

  await test('N3. non-strings and non-digits are refused', () => {
    for (const bad of [null, undefined, 42, {}, [], '', 'ABCDEFGH', '0401234567890X']) {
      assert.equal(normalizeGtin(bad as unknown), null, String(bad));
    }
  });

  await test('N4. the check digit is verified, and gtinCheckDigit computes the GS1 mod-10 value', () => {
    assert.equal(isValidGtinCheckDigit(GTIN_A), true);
    assert.equal(isValidGtinCheckDigit(GTIN_B), true);
    assert.equal(isValidGtinCheckDigit('04012345678909'), false);
    assert.equal(gtinCheckDigit('0401234567890'), Number(GTIN_A[13]));
    // Known published example: GTIN-13 4006381333931 (check digit 1).
    assert.equal(gtinCheckDigit('400638133393'), 1);
  });

  // ───────────────────────────────────────────────────────────────────────────
  section('C: backward compatibility of the pre-existing contracts');

  await test('C1. parseGs1() still returns null (never throws) for a non-GS1 string', () => {
    assert.equal(parseGs1('NOT-GS1'), null);
  });

  await test('C2. parseGs1() still exposes gtin/lot/expiry/serial in its original YYMMDD shape', () => {
    const out = parseGs1(`01${GTIN_A}10LOTZ${GS}1727033121SER1`);
    assert.ok(out);
    assert.equal(out!.gtin, GTIN_A);
    assert.equal(out!.lot, 'LOTZ');
    assert.equal(out!.expiry, '270331', 'the shim keeps the raw YYMMDD form its previous callers saw');
    assert.equal(out!.serial, 'SER1');
  });

  await test('C3. scanResolver still keeps the literal `code` as a fallback candidate (source regression)', () => {
    // Mirrors the assertion in inventoryCustodyFlow.test.ts. If GS1 parsing
    // ever becomes the ONLY candidate source, a plain barcode stops resolving.
    const resolverSrc = src('../services/inventory/scanResolver.ts');
    assert.match(
      resolverSrc,
      /uniqueNonEmpty\(\[gs1\?\.\w+,\s*code\]\)/,
      'the literal `code` must always be a fallback candidate alongside any GS1 field',
    );
  });

  await test('C4. every ScanMatch variant that existed before this task still exists', () => {
    const resolverSrc = src('../services/inventory/scanResolver.ts');
    for (const kind of ['custody_qr', 'batch_serial', 'batch_barcode', 'item_barcode', 'not_found']) {
      assert.match(resolverSrc, new RegExp(`kind: '${kind}'`), `the '${kind}' variant was removed — existing callers break`);
    }
    assert.match(resolverSrc, /kind: 'gs1_unmapped'/, 'the new unmapped variant is missing');
  });

  await test('C5. every scanResolver lookup is still clinic-scoped, including the new GTIN one', () => {
    const resolverSrc = src('../services/inventory/scanResolver.ts');
    const findCalls = [...resolverSrc.matchAll(/prisma\.(inventoryCustodyRecord|inventoryBatch|inventoryItem)\.find\w+\(\{([\s\S]{0,200}?)\}\)/g)];
    assert.ok(findCalls.length >= 5, `expected at least 5 scoped lookups, found ${findCalls.length}`);
    for (const match of findCalls) {
      assert.match(match[2], /siteId/, `lookup on ${match[1]} must be scoped by siteId: ${match[2].slice(0, 80)}`);
    }
    assert.doesNotMatch(
      resolverSrc,
      /findFirst\(\{\s*where:\s*\{\s*gtin/,
      'an unscoped gtin lookup would resolve another tenant\'s product',
    );
  });

  // ───────────────────────────────────────────────────────────────────────────
  section('A: authorization and no-inference boundaries (source regressions)');

  await test('A1. the GTIN-mapping route requires inventory.product.manage, NOT inventory.scan', () => {
    const routeSrc = src('../routes/inventoryScan.ts');
    assert.match(
      routeSrc,
      /router\.post\('\/inventory\/scan\/gtin-mappings',\s*requireInventoryProPermission\('inventory\.product\.manage'\)/,
      'the mapping route must be gated by inventory.product.manage on its registration line',
    );
    // The resolve routes must NOT have been widened to product.manage, and the
    // mapping route must not be reachable with mere scan permission.
    assert.match(routeSrc, /router\.post\('\/inventory\/scan\/resolve',\s*requireInventoryProPermission\('inventory\.scan'\)/);
    assert.match(routeSrc, /router\.post\('\/inventory\/scan\/batch-resolve',\s*requireInventoryProPermission\('inventory\.scan'\)/);
  });

  await test('A2. inventory.scan does NOT imply inventory.product.manage in the permission matrix', () => {
    // The matrix itself is the authority; this pins the specific separation
    // this task depends on. Every role that can scan but must not define
    // products is listed explicitly rather than derived, so widening one of
    // them is a visible edit here.
    const matrixSrc = src('../utils/inventoryPermissions.ts');
    for (const roleConst of ['WAREHOUSE_STAFF_PERMISSIONS', 'PRACTITIONER_PERMISSIONS', 'ASSISTANT_PERMISSIONS', 'FRONT_DESK_PERMISSIONS']) {
      const start = matrixSrc.indexOf(`const ${roleConst} = set(`);
      assert.ok(start >= 0, `${roleConst} not found`);
      const end = matrixSrc.indexOf('\n);', start);
      const body = matrixSrc.slice(start, end);
      assert.match(body, /'inventory\.scan'/, `${roleConst} should still hold inventory.scan`);
      assert.doesNotMatch(body, /'inventory\.product\.manage'/, `${roleConst} must NOT hold inventory.product.manage`);
    }
  });

  await test('A3. the GS1 surface performs NO product inference — no AI, no external catalog lookup', () => {
    // ADR-009's negative constraint, applied to this task's own files. The
    // repository-wide version of this guard is inventoryAiBoundaryGuard.test.ts;
    // this is the task-local, more specific one: an external UDI/GS1 catalog
    // integration is a documented FOLLOW-UP, and must not appear as a hidden
    // runtime dependency of product recognition.
    const files = ['../services/inventory/gs1.ts', '../services/inventory/scanResolver.ts', '../routes/inventoryScan.ts'];
    const forbidden = [
      'gs1.org', 'gepir', 'utsuygulama', 'titck', 'accessgudid', 'gudid',
      'openai', 'generativelanguage', 'anthropic', 'googleAiStudio',
      'fetch(', 'axios', 'node-fetch',
    ];
    for (const file of files) {
      const body = src(file);
      for (const needle of forbidden) {
        assert.ok(
          !body.toLowerCase().includes(needle.toLowerCase()),
          `${file} references "${needle}" — product identity must come from the package plus the clinic's own catalog, nothing else`,
        );
      }
    }
  });

  await test('A4. gs1.ts is pure — it imports no database client, so it cannot leak across tenants', () => {
    const body = src('../services/inventory/gs1.ts');
    assert.doesNotMatch(body, /from '\.\.\/\.\.\/db\.js'/);
    assert.doesNotMatch(body, /@prisma\/client/);
  });

  // ───────────────────────────────────────────────────────────────────────────
  section('R: receipt idempotency and manufacture-date wiring (source regressions)');

  await test('R1. the batch-receipt route reuses the EXISTING stock-movement idempotency contract', () => {
    // Not a new mechanism: same advisory lock, same referenceType anchor as
    // routes/inventory.ts's manual movement. A second, divergent idempotency
    // scheme in the same lane is how two paths end up disagreeing.
    const routeSrc = src('../routes/inventoryBatches.ts');
    assert.match(routeSrc, /acquireManualStockMovementRequestLock\(tx, siteId, parsedRequestId\)/);
    assert.match(routeSrc, /STOCK_MOVEMENT_REQUEST_REFERENCE_TYPE/);
    assert.match(routeSrc, /STOCK_MOVEMENT_REQUEST_ID_PATTERN\.test\(parsedRequestId\)/);
    // The lock must be taken BEFORE the item row lock, or a retry races the
    // original instead of waiting for it.
    const lockIdx = routeSrc.indexOf('acquireManualStockMovementRequestLock');
    const itemLockIdx = routeSrc.indexOf('FOR UPDATE');
    assert.ok(lockIdx > 0 && itemLockIdx > lockIdx, 'the advisory lock must precede the InventoryItem FOR UPDATE lock');
  });

  await test('R2. the batch-receipt route persists AI (11) onto the batch, not onto the product', () => {
    const routeSrc = src('../routes/inventoryBatches.ts');
    assert.match(routeSrc, /manufactureDate: parsedManufactureDate/);
    const schema = src('../../prisma/schema.prisma');
    const batchStart = schema.indexOf('model InventoryBatch {');
    const batchEnd = schema.indexOf('\n}', batchStart);
    const batchBlock = schema.slice(batchStart, batchEnd);
    assert.match(batchBlock, /manufactureDate\s+DateTime\?/, 'manufactureDate belongs on InventoryBatch and must be nullable');

    const itemStart = schema.indexOf('model InventoryItem {');
    const itemEnd = schema.indexOf('\n}', itemStart);
    const itemBlock = schema.slice(itemStart, itemEnd);
    assert.doesNotMatch(itemBlock, /manufactureDate/, 'manufacture date must NOT be attached to the product');
    assert.doesNotMatch(itemBlock, /\n\s+lotNo/, 'lot must NOT be attached to the product');
    assert.doesNotMatch(itemBlock, /\n\s+expiryDate/, 'expiry must NOT be attached to the product');
  });

  await test('R3. GTIN is a dedicated, clinic-scoped-unique column — the legacy barcode column is untouched', () => {
    const schema = src('../../prisma/schema.prisma');
    const itemStart = schema.indexOf('model InventoryItem {');
    const itemEnd = schema.indexOf('\n}', itemStart);
    const itemBlock = schema.slice(itemStart, itemEnd);
    assert.match(itemBlock, /\n\s+gtin\s+String\?/, 'gtin must exist and be nullable (existing rows have none)');
    assert.match(itemBlock, /\n\s+barcode\s+String\?/, 'the legacy barcode column must survive unchanged');
    assert.match(
      itemBlock,
      /@@unique\(\[siteId, gtin\]\)/,
      'GTIN uniqueness must be PER CLINIC — a global unique would let one clinic block another from mapping the same product',
    );
    assert.doesNotMatch(itemBlock, /gtin\s+String\s/, 'gtin must not be NOT NULL — that would break every existing row');
  });

  await test('R4. the init migration carries both columns and the per-site GTIN unique index (NoraStock ships a single init migration; the NoraMedi additive-only loop does not apply)', () => {
    const migration = readFileSync(
      fileURLToPath(new URL('../../../prisma/migrations/20261129065251_init/migration.sql', import.meta.url)),
      'utf8',
    ).replace(/\r\n/g, '\n');
    assert.match(migration, /"gtin" TEXT,/);
    assert.match(migration, /"manufactureDate" TIMESTAMP\(3\),/);
    assert.match(migration, /CREATE UNIQUE INDEX "InventoryItem_siteId_gtin_key"/);
  });

  section('R3-DIAG — production decode-boundary diagnostics (EPIC-05-GS1-UDI-001-R3, temporary)');

  await test('R3-DIAG1. a parsed result reports parserStatus=parsed and partialGtinPresent from fields.gtin', () => {
    const raw = `01${GTIN_A}10LOT1${GS}17250101`;
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR });
    const diag = buildGs1ScanDiagnostics(raw, raw, result);
    assert.equal(diag.parserStatus, 'parsed');
    assert.equal(diag.failingAi, null);
    assert.equal(diag.malformedReason, null);
    assert.equal(diag.partialGtinPresent, true);
    assert.equal(diag.normalized.firstAiPrefix, '01');
  });

  await test('R3-DIAG2. a malformed FIELD_TOO_LONG result surfaces the failing AI/reason and partialFields.gtin', () => {
    const raw = `01${GTIN_A}10${'A'.repeat(25)}`;
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR });
    assert.equal(result.status, 'malformed');
    const diag = buildGs1ScanDiagnostics(raw, raw, result);
    assert.equal(diag.parserStatus, 'malformed');
    assert.equal(diag.failingAi, '10');
    assert.equal(diag.malformedReason, 'FIELD_TOO_LONG');
    assert.equal(diag.partialGtinPresent, true, 'the GTIN was validated before the failing field — must still be reported present');
  });

  await test('R3-DIAG3. not_gs1 reports no failing AI and no partial GTIN', () => {
    const raw = 'ABC123NOTGS1';
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR });
    assert.equal(result.status, 'not_gs1');
    const diag = buildGs1ScanDiagnostics(raw, raw, result);
    assert.equal(diag.failingAi, null);
    assert.equal(diag.malformedReason, null);
    assert.equal(diag.partialGtinPresent, false);
    assert.equal(diag.normalized.firstAiPrefix, 'NON_NUMERIC', 'a non-digit prefix is classified, not echoed as a raw slice');
  });

  await test('R3-DIAG4. gsPositions reports every ASCII-GS index, not just presence', () => {
    const raw = `01${GTIN_A}${GS}10LOT${GS}17250101`;
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR });
    const diag = buildGs1ScanDiagnostics(raw, raw, result);
    assert.equal(diag.normalized.gsPresent, true);
    const expected: number[] = [];
    for (let i = 0; i < raw.length; i++) if (raw[i] === GS) expected.push(i);
    assert.deepEqual(diag.normalized.gsPositions, expected);
    assert.equal(diag.normalized.stringLength, raw.length);
  });

  await test('R3-DIAG5. a string with no GS at all reports gsPresent=false and an empty position list', () => {
    const raw = `01${GTIN_A}10LOT1`;
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR });
    const diag = buildGs1ScanDiagnostics(raw, raw, result);
    assert.equal(diag.normalized.gsPresent, false);
    assert.deepEqual(diag.normalized.gsPositions, []);
  });

  await test('R3-DIAG6. firstAiPrefix classifies a too-short raw code without throwing', () => {
    const raw = '0';
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR });
    const diag = buildGs1ScanDiagnostics(raw, raw, result);
    assert.equal(diag.normalized.firstAiPrefix, 'TOO_SHORT');
    assert.equal(diag.normalized.stringLength, 1);
  });

  await test('R3-DIAG7. buildGs1ScanDiagnostics never appears in the diagnostic object it returns — no raw code, GTIN, lot or serial leak', () => {
    const raw = `01${GTIN_A}10SECRETLOT${GS}21SERIAL9`;
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR });
    const diag = buildGs1ScanDiagnostics(raw, raw, result);
    const serialized = JSON.stringify(diag);
    assert.ok(!serialized.includes(GTIN_A), 'diagnostics must never carry the GTIN value itself');
    assert.ok(!serialized.includes('SECRETLOT'), 'diagnostics must never carry the lot value itself');
    assert.ok(!serialized.includes('SERIAL9'), 'diagnostics must never carry the serial value itself');
  });

  await test('R3-DIAG9. received !== normalized (leading/trailing whitespace) is reported independently, with normalizationChanged=true', () => {
    const trimmed = `01${GTIN_A}10LOT1${GS}17250101`;
    const padded = `  ${trimmed}  `;
    const normalizedValue = padded.trim();
    const result = parseGs1ElementString(normalizedValue, { referenceYear: REF_YEAR });
    const diag = buildGs1ScanDiagnostics(padded, normalizedValue, result);
    assert.equal(diag.received.stringLength, padded.length);
    assert.equal(diag.normalized.stringLength, normalizedValue.length);
    assert.notEqual(diag.received.stringLength, diag.normalized.stringLength);
    assert.equal(diag.normalizationChanged, true);
  });

  await test('R3-DIAG10. an embedded ASCII GS survives normalization; only a leading-whitespace offset shifts its reported position', () => {
    const trimmed = `01${GTIN_A}${GS}10LOT1`;
    const padded = `  ${trimmed}`;
    const normalizedValue = padded.trim();
    const result = parseGs1ElementString(normalizedValue, { referenceYear: REF_YEAR });
    const diag = buildGs1ScanDiagnostics(padded, normalizedValue, result);
    assert.equal(diag.received.gsPresent, true);
    assert.equal(diag.normalized.gsPresent, true, 'the GS itself must not disappear across normalization');
    assert.equal(
      diag.received.gsPositions[0] - diag.normalized.gsPositions[0],
      2,
      'the only offset change must be the 2 leading whitespace characters trimmed off',
    );
  });

  await test('R3-DIAG11. received === normalized reports normalizationChanged=false with equivalent shape metadata', () => {
    const raw = `01${GTIN_A}10LOT1${GS}17250101`;
    const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR });
    const diag = buildGs1ScanDiagnostics(raw, raw, result);
    assert.equal(diag.normalizationChanged, false);
    assert.deepEqual(diag.received, diag.normalized);
  });

  await test('R3-DIAG8. the diagnostics gate is OFF unless GS1_SCAN_DIAGNOSTICS_ENABLED is exactly "1"', () => {
    const resolverSrc = src('../services/inventory/scanResolver.ts');
    assert.match(
      resolverSrc,
      /process\.env\.GS1_SCAN_DIAGNOSTICS_ENABLED !== '1'\) return;/,
      'the diagnostic log call must be gated behind an explicit opt-in env var, not always-on',
    );
    // Actual emission (gate off / on, log level, redaction) is proven by
    // executing logGs1ScanDiagnostics against a real captured pino stream —
    // see gs1ScanDiagnosticsLogging.test.ts. A source-regex alone cannot
    // prove WHAT level a call logs at.
  });
}

await main();
