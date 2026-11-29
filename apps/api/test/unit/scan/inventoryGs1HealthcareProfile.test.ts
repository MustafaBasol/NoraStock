// Ported from NoraMedi server/src/tests/inventoryGs1HealthcareProfile.test.ts @35fe2b53 — tsx+node:assert script converted to vitest (assertions unchanged).
/**
 * inventoryGs1HealthcareProfile.test.ts — EPIC-05-AIDC-001B.
 *
 * Run with: cd server && npx tsx src/tests/inventoryGs1HealthcareProfile.test.ts
 * Wired to:  npm run test:inventory-gs1-healthcare-profile
 *            (member of server:test:non-disposable — CI Layer 2)
 *
 * Covers the Türkiye GS1 Sağlık / İlaç traceability PROFILE:
 *   - services/inventory/gs1HealthcareProfile.ts (new, pure cross-field layer)
 *   - the two gs1.ts parser refusals 001B added (DUPLICATE_AI, and a
 *     blank-normalized variable-length field)
 *   - the scanResolver.ts wiring, asserted at source level only (that file is
 *     DB-backed; its runtime resolution coverage stays authoritative in
 *     inventoryCustodyFlow.test.ts and the dbVerification suites).
 *
 * THIS IS NOT AN İTS / ÜTS INTEGRATION TEST. Nothing here talks to the Turkish
 * Medicines Track & Trace System or the Medical Device Tracking System. The
 * fixtures are realistic Türkiye healthcare/pharma CARRIER CONTENT (GS1 prefix
 * 868 GTINs, lot/serial/date AIs) decoded offline.
 *
 * ── FALSIFICATION ANCHOR ─────────────────────────────────────────────────
 * Which deliberate source edit makes which test below fail. Every entry marked
 * OBSERVED was actually injected into the source, run, and reverted — the
 * failing-test lists below are measured, not predicted:
 *
 *   1. OBSERVED (68 passed, 6 failed). In gs1.ts#parseGs1ElementString, delete
 *      the `if (seenAis.has(ai))` early return — D1 D2 D3 D4 D5 D6 all fail:
 *      `(01)A(01)B` goes back to parsing with B silently winning and
 *      `(10)AAA<GS>(10)BBB` back to lot "BBB".
 *   2. Move that duplicate check AFTER the value is validated — D2 (identical
 *      values) still passes but D1's `partialFields.gtin` assertion changes,
 *      because the second occurrence would have overwritten the first.
 *      (Reasoned, not injected.)
 *   3. OBSERVED (71 passed, 3 failed). In gs1.ts, revert
 *      `value.trim().length === 0` to `value.length === 0` — B1 B2 B3 fail
 *      and lot comes back as "   ". B4 (the same field at END-of-string)
 *      still PASSES, which is precisely the point: end-of-string was only ever
 *      caught incidentally by the outer `.trim()`, so it can never evidence
 *      the mid-string rule.
 *   4. OBSERVED (72 passed, 2 failed). Keep the blank check but ALSO assign
 *      `fields.lot = value.trim()` — B5 and B6 fail. Only the all-blank case
 *      is a refusal; real content is never rewritten.
 *   5. OBSERVED (73 passed, 1 failed). In gs1HealthcareProfile.ts, change `>`
 *      to `>=` in the MANUFACTURE_AFTER_EXPIRY comparison — P3 (equal dates
 *      are allowed) fails.
 *   6. Change it to `<` — P2 (strictly-after is refused) fails.
 *      (Reasoned, not injected.)
 *   7. OBSERVED (73 passed, 1 failed). In impliedTrackingType, move the
 *      `fields.serial` check below the lot check — T7 fails. T1 does NOT,
 *      because its fixture carries a serial and no lot/date, so ordering is
 *      invisible to it; T7 (serial AND lot AND both dates) is the only test
 *      that can see the precedence at all. That asymmetry is the reason T7
 *      exists.
 *   8. Make impliedTrackingType return 'QUANTITY' instead of null for an empty
 *      Gs1Fields — T6 fails (null is not a fourth tracking type).
 *      (Reasoned, not injected.)
 *   9. OBSERVED (72 passed, 2 failed). Add `import prisma from '../../db.js'`
 *      to gs1HealthcareProfile.ts — the "no prisma in real code" and the
 *      "type-only sibling imports" tripwires both fail.
 *  10. In scanResolver.ts, build `serialCandidates` from `parsed` instead of
 *      `gs1` — W2 fails: that is the D4 violation (a profile refusal would
 *      silently shrink the candidate list and change resolution).
 *      (Reasoned, not injected.)
 *  11. In scanResolver.ts, drop `profileRefusal === null` from the `parsed`
 *      guard — W3 fails: a refused package would prefill again.
 *      (Reasoned, not injected.)
 */

import assert from 'node:assert/strict';
import { test, section, src, codeOnly } from './_harness.js';
import {
  GS1_GROUP_SEPARATOR,
  gtinCheckDigit,
  parseGs1ElementString,
  type Gs1Fields,
  type Gs1ParseResult,
} from '../../../src/services/inventory/gs1.js';
import {
  evaluateGs1HealthcareProfile,
  impliedTrackingType,
} from '../../../src/services/inventory/gs1HealthcareProfile.js';
import { INVENTORY_TRACKING_TYPES } from '../../../src/services/inventory/trackingType.js';






const GS = GS1_GROUP_SEPARATOR;
const REF_YEAR = 2026;
const HEALTHCARE = { referenceYear: REF_YEAR, datePolicy: 'regulated_healthcare' } as const;

const withCheck = (body: string) => body + String(gtinCheckDigit(body));

/** Türkiye GS1 member-organisation prefix 868, zero-padded into a GTIN-14. */
const GTIN_ILAC = withCheck('0868000112233'); // an ilaç (medicinal product) style GTIN
const GTIN_CIHAZ = withCheck('0868999000111'); // a tıbbi cihaz (medical device) style GTIN

/** The exact production Straumann package (EPIC-05-GS1-UDI-001 evidence). */
const PRODUCTION_RAW = '0107630031707048112503241730032310MFGP2';

function parse(raw: string): Gs1ParseResult {
  return parseGs1ElementString(raw, HEALTHCARE);
}

function parsedFields(raw: string): Gs1Fields {
  const result = parse(raw);
  assert.equal(result.status, 'parsed', `expected 'parsed', got '${result.status}' for this payload`);
  if (result.status !== 'parsed') throw new Error('unreachable');
  return result.fields;
}

function malformed(raw: string): Extract<Gs1ParseResult, { status: 'malformed' }> {
  const result = parse(raw);
  assert.equal(result.status, 'malformed', `expected 'malformed', got '${result.status}' for this payload`);
  if (result.status !== 'malformed') throw new Error('unreachable');
  return result;
}

function isoDay(date: Date | null): string | null {
  return date === null ? null : date.toISOString();
}

function fieldsOf(partial: Partial<Gs1Fields>): Gs1Fields {
  return {
    gtin: null,
    lot: null,
    manufactureDate: null,
    expiryDate: null,
    serial: null,
    ...partial,
  };
}

async function main() {
  // =====================================================================
  section('A. The pinned production fixture (regression pin, referenceYear 2026)');
  // =====================================================================

  await test('A1. the production element string decodes field-by-field, exactly', () => {
    const f = parsedFields(PRODUCTION_RAW);
    assert.equal(f.gtin, '07630031707048');
    assert.equal(isoDay(f.manufactureDate), '2025-03-24T00:00:00.000Z');
    assert.equal(isoDay(f.expiryDate), '2030-03-23T00:00:00.000Z');
    assert.equal(f.lot, 'MFGP2');
    assert.equal(f.serial, null);
  });

  await test('A2. the production fixture passes the healthcare profile (mfg 2025 before expiry 2030)', () => {
    const f = parsedFields(PRODUCTION_RAW);
    assert.deepEqual(evaluateGs1HealthcareProfile(f, { datePolicy: 'regulated_healthcare' }), { status: 'ok' });
  });

  await test("A3. the production fixture implies 'LOT' (lot + dates, no serial)", () => {
    assert.equal(impliedTrackingType(parsedFields(PRODUCTION_RAW)), 'LOT');
  });

  await test('A4. the production fixture reports no unsupported AI', () => {
    const result = parse(PRODUCTION_RAW);
    assert.equal(result.status === 'parsed' ? result.unsupportedAi : 'NOT_PARSED', null);
  });

  // =====================================================================
  section('M. Türkiye healthcare / pharma carrier matrix (realistic payloads)');
  // =====================================================================

  await test('M1. GTIN only (ilaç karekod without attributes) -> gtin only, QUANTITY implied', () => {
    const f = parsedFields(`01${GTIN_ILAC}`);
    assert.equal(f.gtin, GTIN_ILAC);
    assert.equal(f.lot, null);
    assert.equal(f.serial, null);
    assert.equal(impliedTrackingType(f), 'QUANTITY');
  });

  await test('M2. GTIN + expiry + lot, no separators (variable field last) -> LOT', () => {
    const f = parsedFields(`01${GTIN_ILAC}1727113010SKT-2027-A`);
    assert.equal(f.gtin, GTIN_ILAC);
    assert.equal(isoDay(f.expiryDate), '2027-11-30T00:00:00.000Z');
    assert.equal(f.lot, 'SKT-2027-A');
    assert.equal(impliedTrackingType(f), 'LOT');
  });

  await test('M3. GTIN + serial (serileştirilmiş kutu) -> SERIALIZED', () => {
    const f = parsedFields(`01${GTIN_ILAC}21SN-000123456`);
    assert.equal(f.gtin, GTIN_ILAC);
    assert.equal(f.serial, 'SN-000123456');
    assert.equal(f.lot, null);
    assert.equal(impliedTrackingType(f), 'SERIALIZED');
  });

  await test('M4. GTIN + both dates + lot + serial, FNC1-separated -> every field survives', () => {
    const f = parsedFields(`01${GTIN_CIHAZ}1125060117280630${GS}10LOT-TR-01${GS}21SN-TR-77`);
    assert.equal(f.gtin, GTIN_CIHAZ);
    assert.equal(isoDay(f.manufactureDate), '2025-06-01T00:00:00.000Z');
    assert.equal(isoDay(f.expiryDate), '2028-06-30T00:00:00.000Z');
    assert.equal(f.lot, 'LOT-TR-01');
    assert.equal(f.serial, 'SN-TR-77');
    assert.deepEqual(evaluateGs1HealthcareProfile(f, { datePolicy: 'regulated_healthcare' }), { status: 'ok' });
  });

  await test('M5. the same payload with an AIM ]d2 (GS1 DataMatrix) prefix decodes identically', () => {
    const bare = `01${GTIN_CIHAZ}1125060117280630${GS}10LOT-TR-01${GS}21SN-TR-77`;
    assert.deepEqual(parsedFields(`]d2${bare}`), parsedFields(bare));
  });

  await test('M6. the same payload with an AIM ]C1 (GS1-128) prefix decodes identically', () => {
    const bare = `01${GTIN_ILAC}1727113010SKT-2027-A`;
    assert.deepEqual(parsedFields(`]C1${bare}`), parsedFields(bare));
  });

  await test('M7. a leading FNC1/GS (the R4 production shape) decodes identically', () => {
    const bare = `01${GTIN_ILAC}10LOT-TR-09`;
    assert.deepEqual(parsedFields(`${GS}${bare}`), parsedFields(bare));
    assert.deepEqual(parsedFields(`]d2${GS}${bare}`), parsedFields(bare));
  });

  await test('M8. AI order is not a fixed template — 10 before 01 decodes the same fields', () => {
    const a = parsedFields(`01${GTIN_ILAC}${GS}10LOT-TR-09`);
    const b = parsedFields(`10LOT-TR-09${GS}01${GTIN_ILAC}`);
    assert.deepEqual(a, b);
  });

  await test('M9. every matrix payload passes the profile — the profile refuses nothing realistic', () => {
    const payloads = [
      `01${GTIN_ILAC}`,
      `01${GTIN_ILAC}1727113010SKT-2027-A`,
      `01${GTIN_ILAC}21SN-000123456`,
      `01${GTIN_CIHAZ}1125060117280630${GS}10LOT-TR-01${GS}21SN-TR-77`,
      PRODUCTION_RAW,
    ];
    for (const raw of payloads) {
      const verdict = evaluateGs1HealthcareProfile(parsedFields(raw), { datePolicy: 'regulated_healthcare' });
      assert.equal(verdict.status, 'ok', `profile unexpectedly refused a realistic payload: ${verdict.status}`);
    }
  });

  // =====================================================================
  section('D. DUPLICATE_AI — a repeated supported AI fails closed');
  // =====================================================================

  await test('D1. AI (01) repeated with CONFLICTING values is DUPLICATE_AI, not "last one wins"', () => {
    const result = malformed(`01${GTIN_ILAC}01${GTIN_CIHAZ}`);
    assert.equal(result.reason, 'DUPLICATE_AI');
    assert.equal(result.ai, '01');
    // partialFields carries what was validated BEFORE the repeat: the FIRST GTIN.
    assert.equal(result.partialFields.gtin, GTIN_ILAC);
  });

  await test('D2. AI (01) repeated with IDENTICAL values is STILL DUPLICATE_AI', () => {
    const result = malformed(`01${GTIN_ILAC}01${GTIN_ILAC}`);
    assert.equal(result.reason, 'DUPLICATE_AI');
    assert.equal(result.ai, '01');
    assert.equal(result.partialFields.gtin, GTIN_ILAC);
  });

  await test('D3. AI (10) repeated across a GS is DUPLICATE_AI; lot is the FIRST value, never "BBB"', () => {
    const result = malformed(`01${GTIN_ILAC}10AAA${GS}10BBB`);
    assert.equal(result.reason, 'DUPLICATE_AI');
    assert.equal(result.ai, '10');
    assert.equal(result.partialFields.lot, 'AAA');
    assert.equal(result.partialFields.gtin, GTIN_ILAC);
  });

  await test('D4. AI (21) repeated across a GS is DUPLICATE_AI', () => {
    const result = malformed(`01${GTIN_ILAC}21SN-1${GS}21SN-2`);
    assert.equal(result.reason, 'DUPLICATE_AI');
    assert.equal(result.ai, '21');
    assert.equal(result.partialFields.serial, 'SN-1');
  });

  await test('D5. a repeated fixed-length date AI (17) is DUPLICATE_AI', () => {
    const result = malformed(`01${GTIN_ILAC}1727113017271231`);
    assert.equal(result.reason, 'DUPLICATE_AI');
    assert.equal(result.ai, '17');
    assert.equal(isoDay(result.partialFields.expiryDate), '2027-11-30T00:00:00.000Z');
  });

  await test('D6. a repeated AI (11) is DUPLICATE_AI', () => {
    const result = malformed(`01${GTIN_ILAC}1125010111250102`);
    assert.equal(result.reason, 'DUPLICATE_AI');
    assert.equal(result.ai, '11');
  });

  await test('D7. CONTROL — all five supported AIs, each exactly once, still parses', () => {
    const f = parsedFields(`01${GTIN_CIHAZ}1125060117280630${GS}10LOT-TR-01${GS}21SN-TR-77`);
    assert.equal(f.gtin, GTIN_CIHAZ);
    assert.equal(f.lot, 'LOT-TR-01');
    assert.equal(f.serial, 'SN-TR-77');
  });

  await test('D8. a stray separator between two DIFFERENT AIs is still tolerated (not a duplicate)', () => {
    const f = parsedFields(`01${GTIN_ILAC}${GS}${GS}10LOT-TR-09`);
    assert.equal(f.gtin, GTIN_ILAC);
    assert.equal(f.lot, 'LOT-TR-09');
  });

  await test('D9. DUPLICATE_AI is a member of the parser refusal union (not a stringly-typed leak)', () => {
    const code = codeOnly('../services/inventory/gs1.ts');
    assert.ok(code.includes("| 'DUPLICATE_AI'"), 'Gs1MalformedReason must declare DUPLICATE_AI');
  });

  // =====================================================================
  section('B. A blank-normalized lot/serial is FIELD_EMPTY, mid-string as well as at the end');
  // =====================================================================

  await test('B1. an all-space AI (10) MID-STRING is FIELD_EMPTY (was silently stored as "   ")', () => {
    const result = malformed(`01${GTIN_ILAC}10   ${GS}21SN-1`);
    assert.equal(result.reason, 'FIELD_EMPTY');
    assert.equal(result.ai, '10');
    assert.equal(result.partialFields.lot, null);
  });

  await test('B2. an all-space AI (21) MID-STRING is FIELD_EMPTY', () => {
    const result = malformed(`01${GTIN_ILAC}21   ${GS}10LOT-TR-09`);
    assert.equal(result.reason, 'FIELD_EMPTY');
    assert.equal(result.ai, '21');
    assert.equal(result.partialFields.serial, null);
  });

  await test('B3. a tab-only AI (10) is FIELD_EMPTY (not just the space character)', () => {
    const result = malformed(`01${GTIN_ILAC}10${String.fromCharCode(9)}${GS}21SN-1`);
    assert.equal(result.reason, 'FIELD_EMPTY');
    assert.equal(result.ai, '10');
  });

  await test('B4. an all-space AI (10) at END-of-string is still FIELD_EMPTY (the old incidental catch)', () => {
    const result = malformed(`01${GTIN_ILAC}10   `);
    assert.equal(result.reason, 'FIELD_EMPTY');
    assert.equal(result.ai, '10');
  });

  await test('B5. a lot with REAL content keeps its surrounding whitespace BYTE-EXACT', () => {
    const f = parsedFields(`01${GTIN_ILAC}10L1 ${GS}21SN-1`);
    assert.equal(f.lot, 'L1 ');
    assert.equal(f.lot?.length, 3);
    assert.equal(f.serial, 'SN-1');
  });

  await test('B6. a serial with leading AND trailing spaces is preserved byte-exact', () => {
    const f = parsedFields(`01${GTIN_ILAC}21 S 9 ${GS}10LOT-TR-09`);
    assert.equal(f.serial, ' S 9 ');
    assert.equal(f.serial?.length, 5);
  });

  await test('B7. interior whitespace inside a lot is preserved', () => {
    const f = parsedFields(`01${GTIN_ILAC}10LOT 1${GS}21SN-1`);
    assert.equal(f.lot, 'LOT 1');
  });

  await test('B8. a zero-length AI (10) is still FIELD_EMPTY (pre-existing behaviour unchanged)', () => {
    const result = malformed(`01${GTIN_ILAC}10${GS}17271130`);
    assert.equal(result.reason, 'FIELD_EMPTY');
    assert.equal(result.ai, '10');
  });

  await test('B9. an over-long lot with REAL content is still FIELD_TOO_LONG, not FIELD_EMPTY', () => {
    const result = malformed(`01${GTIN_ILAC}10${'X'.repeat(25)}`);
    assert.equal(result.reason, 'FIELD_TOO_LONG');
    assert.equal(result.partialFields.gtin, GTIN_ILAC);
  });

  // =====================================================================
  section('P. The healthcare profile — cross-field semantics');
  // =====================================================================

  await test('P1. the module never sees a raw payload: it takes decoded Gs1Fields only', () => {
    const code = codeOnly('../services/inventory/gs1HealthcareProfile.ts');
    assert.ok(!code.includes('parseGs1ElementString'), 'the profile must not parse — gs1.ts is the only parser (D1)');
  });

  await test('P2. manufacture STRICTLY AFTER expiry is refused as MANUFACTURE_AFTER_EXPIRY', () => {
    // (11)300324 -> 2030-03-24, (17)250323 -> 2025-03-23. Two valid GS1 dates,
    // one impossible package. The parser is right to accept it; the profile refuses it.
    const f = parsedFields(`01${GTIN_CIHAZ}1130032417250323`);
    assert.equal(isoDay(f.manufactureDate), '2030-03-24T00:00:00.000Z');
    assert.equal(isoDay(f.expiryDate), '2025-03-23T00:00:00.000Z');
    const verdict = evaluateGs1HealthcareProfile(f, { datePolicy: 'regulated_healthcare' });
    assert.equal(verdict.status, 'refused');
    if (verdict.status !== 'refused') throw new Error('unreachable');
    assert.equal(verdict.reason, 'MANUFACTURE_AFTER_EXPIRY');
    assert.deepEqual([...verdict.ais], ['11', '17']);
  });

  await test('P3. manufacture EQUAL to expiry is ALLOWED (a real package may print one day)', () => {
    const f = parsedFields(`01${GTIN_CIHAZ}1125032417250324`);
    assert.equal(isoDay(f.manufactureDate), isoDay(f.expiryDate));
    assert.deepEqual(evaluateGs1HealthcareProfile(f, { datePolicy: 'regulated_healthcare' }), { status: 'ok' });
  });

  await test('P4. manufacture one day BEFORE expiry is allowed', () => {
    const f = parsedFields(`01${GTIN_CIHAZ}1125032317250324`);
    assert.deepEqual(evaluateGs1HealthcareProfile(f, { datePolicy: 'regulated_healthcare' }), { status: 'ok' });
  });

  await test('P5. one date alone never refuses — absence is not a refusal', () => {
    const mfgOnly = fieldsOf({ gtin: GTIN_ILAC, manufactureDate: new Date(Date.UTC(2030, 0, 1)) });
    const expOnly = fieldsOf({ gtin: GTIN_ILAC, expiryDate: new Date(Date.UTC(2020, 0, 1)) });
    assert.deepEqual(evaluateGs1HealthcareProfile(mfgOnly, {}), { status: 'ok' });
    assert.deepEqual(evaluateGs1HealthcareProfile(expOnly, {}), { status: 'ok' });
  });

  await test('P6. a completely empty Gs1Fields is ok, not a refusal and not a throw', () => {
    assert.deepEqual(evaluateGs1HealthcareProfile(fieldsOf({}), {}), { status: 'ok' });
  });

  await test('P7. the options argument is optional and the verdict does not change without it', () => {
    const f = parsedFields(`01${GTIN_CIHAZ}1130032417250323`);
    assert.deepEqual(evaluateGs1HealthcareProfile(f), evaluateGs1HealthcareProfile(f, { datePolicy: 'generic' }));
  });

  await test('P8. the profile never throws, on any shape — including NaN dates', () => {
    const hostile: Gs1Fields[] = [
      fieldsOf({}),
      fieldsOf({ manufactureDate: new Date('not-a-date'), expiryDate: new Date(Date.UTC(2027, 0, 1)) }),
      fieldsOf({ manufactureDate: new Date(Date.UTC(2027, 0, 1)), expiryDate: new Date('not-a-date') }),
      fieldsOf({ lot: '', serial: '' }),
      fieldsOf({ gtin: 'not a gtin', lot: 'x'.repeat(5000) }),
    ];
    for (const f of hostile) {
      const verdict = evaluateGs1HealthcareProfile(f, { datePolicy: 'regulated_healthcare' });
      assert.ok(verdict.status === 'ok' || verdict.status === 'refused');
    }
  });

  await test('P9. a refusal carries a reason and the AIs involved, and NO field value', () => {
    const f = parsedFields(`01${GTIN_CIHAZ}1130032417250323`);
    const verdict = evaluateGs1HealthcareProfile(f, { datePolicy: 'regulated_healthcare' });
    assert.equal(verdict.status, 'refused');
    if (verdict.status !== 'refused') throw new Error('unreachable');
    const serialized = JSON.stringify(verdict);
    assert.ok(!serialized.includes(GTIN_CIHAZ), 'a refusal must never echo the payload (D7)');
    assert.ok(!serialized.includes('2030'), 'a refusal must never echo decoded values (D7)');
    assert.deepEqual(Object.keys(verdict).sort(), ['ais', 'reason', 'status']);
  });

  // =====================================================================
  section('S. Syntax refusals still fail closed under the regulated_healthcare surface');
  // =====================================================================

  await test('S1. an invalid GTIN check digit is GTIN_CHECK_DIGIT', () => {
    const badBody = GTIN_ILAC.slice(0, 13);
    const wrongCheck = String((Number(GTIN_ILAC[13]) + 1) % 10);
    const result = malformed(`01${badBody}${wrongCheck}`);
    assert.equal(result.reason, 'GTIN_CHECK_DIGIT');
    assert.equal(result.partialFields.gtin, null);
  });

  await test('S2. a non-numeric GTIN is GTIN_NON_NUMERIC', () => {
    const result = malformed(`010868000112ABCD`);
    assert.equal(result.reason, 'GTIN_NON_NUMERIC');
  });

  await test('S3. a short GTIN is GTIN_LENGTH', () => {
    const result = malformed(`01086800011`);
    assert.equal(result.reason, 'GTIN_LENGTH');
  });

  await test('S4. month 13 is DATE_INVALID_MONTH', () => {
    assert.equal(malformed(`01${GTIN_ILAC}17271301`).reason, 'DATE_INVALID_MONTH');
  });

  await test('S5. 30 February is DATE_INVALID_DAY', () => {
    assert.equal(malformed(`01${GTIN_ILAC}17270230`).reason, 'DATE_INVALID_DAY');
  });

  await test('S6. DD=00 is refused as DATE_DAY_UNSPECIFIED under regulated_healthcare', () => {
    const result = malformed(`01${GTIN_ILAC}17271100`);
    assert.equal(result.reason, 'DATE_DAY_UNSPECIFIED');
    assert.equal(result.ai, '17');
  });

  await test('S7. CONTROL — the same DD=00 payload resolves to month-end under the generic rulebook', () => {
    const generic = parseGs1ElementString(`01${GTIN_ILAC}17271100`, {
      referenceYear: REF_YEAR,
      datePolicy: 'generic',
    });
    assert.equal(generic.status, 'parsed');
    if (generic.status !== 'parsed') throw new Error('unreachable');
    assert.equal(isoDay(generic.fields.expiryDate), '2027-11-30T00:00:00.000Z');
  });

  await test('S8. a plain non-GS1 literal is not_gs1, never malformed', () => {
    assert.equal(parse('NORAMEDI-LITERAL-CODE').status, 'not_gs1');
  });

  // =====================================================================
  section('T. impliedTrackingType — a SUGGESTION, never a write');
  // =====================================================================

  await test("T1. a serial present implies 'SERIALIZED'", () => {
    assert.equal(impliedTrackingType(fieldsOf({ gtin: GTIN_ILAC, serial: 'SN-1' })), 'SERIALIZED');
  });

  await test("T2. a lot without a serial implies 'LOT'", () => {
    assert.equal(impliedTrackingType(fieldsOf({ gtin: GTIN_ILAC, lot: 'L1' })), 'LOT');
  });

  await test("T3. a manufacture date alone implies 'LOT' (a parcel-level fact QUANTITY cannot hold)", () => {
    assert.equal(impliedTrackingType(fieldsOf({ gtin: GTIN_ILAC, manufactureDate: new Date(0) })), 'LOT');
  });

  await test("T4. an expiry date alone implies 'LOT'", () => {
    assert.equal(impliedTrackingType(fieldsOf({ gtin: GTIN_ILAC, expiryDate: new Date(0) })), 'LOT');
  });

  await test("T5. a bare GTIN implies 'QUANTITY'", () => {
    assert.equal(impliedTrackingType(fieldsOf({ gtin: GTIN_ILAC })), 'QUANTITY');
  });

  await test('T6. nothing decoded implies null — null is NOT a fourth tracking type', () => {
    assert.equal(impliedTrackingType(fieldsOf({})), null);
  });

  await test('T7. serial presence does NOT discard lot or date metadata', () => {
    const f = parsedFields(`01${GTIN_CIHAZ}1125060117280630${GS}10LOT-TR-01${GS}21SN-TR-77`);
    assert.equal(impliedTrackingType(f), 'SERIALIZED');
    // The implication is about the MODE, not about which fields survive.
    assert.equal(f.lot, 'LOT-TR-01');
    assert.equal(isoDay(f.manufactureDate), '2025-06-01T00:00:00.000Z');
    assert.equal(isoDay(f.expiryDate), '2028-06-30T00:00:00.000Z');
    assert.equal(f.gtin, GTIN_CIHAZ);
  });

  await test('T8. every non-null answer is a member of the canonical trackingType union (D1 reuse)', () => {
    const answers = [
      impliedTrackingType(fieldsOf({ gtin: GTIN_ILAC, serial: 'S' })),
      impliedTrackingType(fieldsOf({ gtin: GTIN_ILAC, lot: 'L' })),
      impliedTrackingType(fieldsOf({ gtin: GTIN_ILAC })),
    ];
    for (const answer of answers) {
      assert.ok(
        answer !== null && (INVENTORY_TRACKING_TYPES as readonly string[]).includes(answer),
        `impliedTrackingType returned "${answer}", which is not one of INVENTORY_TRACKING_TYPES`,
      );
    }
  });

  await test('T9. the module reuses InventoryTrackingType and declares no second union (D1)', () => {
    const code = codeOnly('../services/inventory/gs1HealthcareProfile.ts');
    assert.ok(code.includes("from './trackingType.js'"), 'must import the canonical tracking-type module');
    assert.ok(
      !code.includes('INVENTORY_TRACKING_TYPES = ['),
      'must not re-declare the tracking-type list',
    );
    assert.ok(
      !/type\s+\w*TrackingType\w*\s*=\s*'/.test(code),
      'must not declare a second tracking-type union',
    );
  });

  await test('T10. nothing in server/src calls impliedTrackingType on a write path (D5)', () => {
    // The suggestion may be derived; it must never be persisted. If a future
    // caller appears, this test is the place to prove it does not write.
    const resolver = codeOnly('../services/inventory/scanResolver.ts');
    assert.ok(
      !resolver.includes('impliedTrackingType'),
      'scanResolver.ts must not consume the tracking-type suggestion — it resolves, it does not write',
    );
  });

  // =====================================================================
  section('X. Purity — the profile is a pure decode layer (D2)');
  // =====================================================================

  const PROFILE_SOURCE = codeOnly('../services/inventory/gs1HealthcareProfile.ts');

  for (const forbidden of ['prisma', 'siteId', 'fetch(', 'node:fs', 'node:http', 'process.env', 'Date.now(']) {
    await test(`X. gs1HealthcareProfile.ts contains no "${forbidden}" in real code`, () => {
      assert.ok(
        !PROFILE_SOURCE.includes(forbidden),
        `gs1HealthcareProfile.ts must stay pure — found "${forbidden}" outside a comment`,
      );
    });
  }

  await test('X. gs1HealthcareProfile.ts imports nothing but type-only siblings', () => {
    const imports = [...PROFILE_SOURCE.matchAll(/^\s*import\s+([\s\S]*?)\s+from\s+'([^']+)';/gm)];
    assert.ok(imports.length > 0, 'expected at least one import');
    for (const [, clause, specifier] of imports) {
      assert.ok(
        specifier === './gs1.js' || specifier === './trackingType.js',
        `unexpected import specifier "${specifier}" — the profile layer may only reuse its pure siblings`,
      );
      assert.ok(clause.trim().startsWith('type '), `import from "${specifier}" must be type-only`);
    }
  });

  await test('X. gs1HealthcareProfile.ts never throws (no throw statement in real code)', () => {
    assert.ok(!/\bthrow\b/.test(PROFILE_SOURCE), 'the profile layer must return refusals, never throw (D2)');
  });

  await test('X. the module states in its own header that this is NOT an İTS/ÜTS integration', () => {
    const header = src('../services/inventory/gs1HealthcareProfile.ts');
    assert.ok(header.includes('NOT AN İTS / ÜTS INTEGRATION'));
  });

  // =====================================================================
  section('W. scanResolver wiring — additive, and D4-safe (source-level)');
  // =====================================================================

  const RESOLVER_SOURCE = codeOnly('../services/inventory/scanResolver.ts');

  await test('W1. scanResolver.ts evaluates the profile under its declared date policy', () => {
    assert.ok(RESOLVER_SOURCE.includes('evaluateGs1HealthcareProfile('), 'the profile must actually be applied');
    assert.ok(
      RESOLVER_SOURCE.includes("NORAMEDI_GS1_DATE_POLICY === 'regulated_healthcare'"),
      'the profile must run under the surface-declared regulated-healthcare policy',
    );
  });

  await test('W2. D4 — every candidate list is still built from the RECOVERED fields, not from `parsed`', () => {
    // EPIC-05-AIDC-001E added ONE additional, reviewed source to
    // `serialCandidates`: `hibcDecoded?.fields.serial`, the HIBC decode's own
    // serial — mirroring `gs1?.serial` exactly (same list, same siteId-
    // scoped lookup, same precedence position). It is still built from a
    // RECOVERED/decoded field, never from a `parsed`/prefill DTO, so this
    // profile's D4 guarantee (a profile refusal never moves resolution) is
    // unaffected: GS1's healthcare profile has no HIBC equivalent to refuse.
    assert.ok(RESOLVER_SOURCE.includes('const serialCandidates = uniqueNonEmpty([gs1?.serial, hibcDecoded?.fields.serial, code]);'));
    assert.ok(RESOLVER_SOURCE.includes('const barcodeCandidates = uniqueNonEmpty([gs1?.gtin, code]);'));
    assert.ok(RESOLVER_SOURCE.includes('const gtinCandidates = uniqueNonEmpty([gs1?.gtin, normalizeGtin(code)]);'));
  });

  await test('W3. a profile refusal suppresses the prefill DTO', () => {
    assert.ok(
      RESOLVER_SOURCE.includes('gs1 !== null && profileRefusal === null'),
      '`parsed` must be gated on the absence of a profile refusal',
    );
  });

  await test('W4. the refusal is surfaced as an OPTIONAL, additive ScanMatch field (D6)', () => {
    assert.ok(RESOLVER_SOURCE.includes('profileRefusal?: Gs1ProfileRefusalDto;'), 'must be optional on the variants');
    // EPIC-05-AIDC-001E added `hibcParsed?: HibcParsedDto` ahead of
    // `profileRefusal` on the `not_found` variant (mirroring the same
    // optional-and-additive shape D6 requires) — the substring below now
    // includes it rather than being immediately followed by profileRefusal.
    assert.ok(
      RESOLVER_SOURCE.includes("kind: 'not_found'; hibcParsed?: HibcParsedDto; profileRefusal?: Gs1ProfileRefusalDto"),
      'not_found must be able to carry the explanation too',
    );
    assert.ok(
      !RESOLVER_SOURCE.includes('profileRefusal: Gs1ProfileRefusalDto;'),
      'the field must never be required — that would break every existing client (D6)',
    );
  });

  await test('W5. every clinic-scoped lookup and the 1..5 precedence are untouched', () => {
    const expected = [
      'prisma.inventoryCustodyRecord.findUnique({',
      'where: { siteId_qrCode: { siteId, qrCode: code } },',
      'where: { siteId, serialNo: candidate },',
      'where: { siteId, manufacturerBarcode: candidate },',
      'where: { siteId, gtin: candidate },',
      'where: { siteId, barcode: candidate },',
    ];
    for (const fragment of expected) {
      assert.ok(RESOLVER_SOURCE.includes(fragment), `resolution query changed: missing "${fragment}"`);
    }
  });

  await test('W6. D7 — the refusal DTO carries no raw payload and nothing new is logged', () => {
    assert.ok(!RESOLVER_SOURCE.includes('profileRefusal, rawCode'), 'the refusal must never be logged with the payload');
    const logCalls = [...RESOLVER_SOURCE.matchAll(/instance\.(info|warn|error|debug)\(/g)];
    assert.equal(logCalls.length, 1, 'scanResolver must still have exactly one log call site (the R3 diagnostic)');
  });
}

await main();
