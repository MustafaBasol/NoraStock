// Ported from NoraMedi server/src/tests/inventoryLinearBarcodeCarrier.test.ts @35fe2b53 — tsx+node:assert script converted to vitest (assertions unchanged).
/**
 * inventoryLinearBarcodeCarrier.test.ts — EPIC-05-AIDC-001C.
 * GS1-128 / Code128 + EAN/UPC + plain-GTIN linear carrier support.
 *
 * Run with: cd server && npx tsx src/tests/inventoryLinearBarcodeCarrier.test.ts
 * Wired to:  npm run test:inventory-linear-barcode-carrier
 *            (member of server:test:non-disposable — CI Layer 2)
 *
 * The basename contains "inventory" on purpose: scripts/ci-classify routes a
 * new server/src/tests file into the BACKEND_INVENTORY lane ONLY on that
 * substring. A suite named after its subject instead ("linearBarcode...")
 * would run, but outside the inventory lane and without its profile coverage.
 *
 * WHAT THIS SUITE OWNS
 * --------------------
 *  1. THE LEADING-01 COLLISION — the real 001C defect. A bare, ordinary linear
 *     GTIN whose own digits start "01" was read by the GS1 probe as AI (01),
 *     failed GTIN_LENGTH, and reported MALFORMED_STRUCTURED. Four lengths were
 *     affected. Section 1 pins the fix and, just as importantly, pins the four
 *     ways the fix must NOT widen.
 *  2. CARRIER vs PAYLOAD — that the classifier never derives a physical
 *     symbology from payload text, enforced as a SOURCE tripwire rather than a
 *     convention, plus the open-vocabulary echo contract.
 *  3. LINEAR CARRIER COVERAGE — GTIN-8/12/13/14 canonicalization through the
 *     ONE existing normalizeGtin, GS1-128 via the ]C1 AIM prefix, Code128
 *     literals staying GENERIC_LITERAL, and the absence of any false GS1 or
 *     false DataMatrix promotion.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 * --------------------------------
 *  * It does not re-derive gs1.ts's element-string coverage (that is
 *    inventoryGs1UdiParser.test.ts, 93 tests) or the healthcare profile's
 *    cross-field rules (inventoryGs1HealthcareProfile.test.ts, 74 tests).
 *  * It does not fake a tenancy test. `classifyAidcPayload` is pure and takes
 *    no siteId, so "the same GTIN in two clinics" is asserted at the level it
 *    actually exists here — classification is byte-identical for the same
 *    payload with no clinic input at all — while per-clinic GTIN uniqueness and
 *    isolation stay proven by the DB suites that can actually see a tenant
 *    (inventoryGs1UdiRecognitionDb, inventoryTenantIsolation).
 *  * It invents no UPC-E expansion. See section 6.
 *
 * FALSIFICATION ANCHORS — which deliberate source edit makes which test fail.
 * Every one below was ACTUALLY injected into the source, run, and reverted from
 * a pristine copy (baseline 51 passed / 0 failed, restored byte-identical).
 * These are measured results, not predictions.
 *
 *   A1. aidcClassifier.ts — delete the `wholePayloadGtin` early return inside
 *       the `malformed` branch (i.e. restore the pre-001C behaviour)
 *         -> 42 passed, 9 FAILED: L1 L2 L3 L4 L5 I1 I3 B3 and the
 *            trailing-newline F case. The negative controls L6-L12 all stay
 *            green, which is the point: they describe behaviour the fix does
 *            not touch.
 *   A2. aidcClassifier.ts — reclassify on a SLICE,
 *       `normalizeGtin(normalizedRaw.slice(0, 12))`
 *         -> 43 passed, 8 FAILED: L2 L3 L5 L9 L11 I3 B3 and the F case.
 *            Read L9 carefully — the slice variant PROMOTES a genuinely
 *            truncated production GS1 read to PLAIN_GTIN. That is the safety
 *            regression heuristic splitting causes, demonstrated rather than
 *            asserted.
 *   A3. aidcClassifier.ts — move the whole-payload GTIN check ABOVE the
 *       `gs1Probe.status === 'parsed'` branch
 *         -> 50 passed, 1 FAILED: K1. "11250326" is BOTH a valid GTIN-8 and a
 *            well-formed AI (11) date; a successful parse must keep winning.
 *   A4. aidcClassifier.ts — infer the carrier from payload shape, e.g.
 *       `... .length === 13 ? 'EAN_13' : AIDC_CARRIER_UNSPECIFIED`
 *         -> 49 passed, 2 FAILED: C1 and the C7 source tripwire.
 *   A5. aidcClassifier.ts — validate the hint, replacing an unrecognised
 *       carrier with the UNSPECIFIED marker
 *         -> 50 passed, 1 FAILED: C3 (the vocabulary is documentation, never a gate).
 *   A6. aidcClassifier.ts — hand-roll a mod-10 instead of calling normalizeGtin
 *         -> 50 passed, 1 FAILED: C9 (D1 — exactly one check-digit implementation).
 *   A7. aidcCarrier.ts — drop UPC_E from RECOGNISED_AIDC_CARRIERS
 *         -> 49 passed, 2 FAILED: C5 and E1.
 *   A8. scanResolver.ts — build gtinCandidates from the classification instead
 *       of its own independent normalizeGtin(code)
 *         -> 50 passed, 1 FAILED: R1 (D4 — a classification change may never
 *            move DB resolution).
 */

import assert from 'node:assert/strict';
import { test, section, codeOnly } from './_harness.js';
import { GS1_GROUP_SEPARATOR, gtinCheckDigit, normalizeGtin } from '../../../src/services/inventory/gs1.js';
import {
  AIDC_CARRIER_UNSPECIFIED,
  RECOGNISED_AIDC_CARRIERS,
  isRecognisedAidcCarrier,
} from '../../../src/services/inventory/aidcCarrier.js';
import { classifyAidcPayload, type AidcClassification } from '../../../src/services/inventory/aidcClassifier.js';






const GS = GS1_GROUP_SEPARATOR;
const REF_YEAR = 2026;

/** Append this repo's OWN mod-10 check digit — never a second implementation (D1). */
const withCheck = (body: string) => body + String(gtinCheckDigit(body));

function classify(raw: string, options: Parameters<typeof classifyAidcPayload>[1] = {}): AidcClassification {
  return classifyAidcPayload(raw, { referenceYear: REF_YEAR, ...options });
}

/** The exact production Straumann package (see gs1UdiScanWorkspace.vitest.test.tsx and the 001B evidence). */
const PRODUCTION_RAW = '0107630031707048112503241730032310MFGP2';

// ── The four leading-"01" fixtures, hard-coded from the wave's falsification
// matrix and then RE-DERIVED below (F0) with the repo's own mod-10, so a typo
// in a fixture cannot quietly turn a real assertion into a vacuous one.
const LEADING01_GTIN8 = '01234565';
const LEADING01_GTIN12 = '012345678905';
const LEADING01_GTIN13 = '0123456789012';
const LEADING01_GTIN14 = '01234567890128';

// ── Control fixtures whose bodies start with digits OUTSIDE {01,10,11,17,21},
// so the GS1 AI gate never fires and the ordinary PLAIN_GTIN path is isolated.
const PLAIN_GTIN14 = withCheck('0401234567890');
const PLAIN_GTIN13 = withCheck('400123456789');
const PLAIN_GTIN12 = withCheck('03600029145');
const PLAIN_GTIN8 = withCheck('4006381');

/** Flip the last digit so the mod-10 fails, leaving length and shape intact. */
const breakCheckDigit = (gtin: string) => gtin.slice(0, -1) + String((Number(gtin.slice(-1)) + 1) % 10);

/**
 * Symbology names that must NEVER appear in the classifier's executable code.
 * UNSPECIFIED is excluded on purpose: it is the "no carrier was reported"
 * marker, which the classifier legitimately owns.
 */
const SYMBOLOGY_NAMES = RECOGNISED_AIDC_CARRIERS.filter((c) => c !== AIDC_CARRIER_UNSPECIFIED);

/** The same symbologies as a human/vendor SDK would spell them — a rename must not dodge the tripwire. */
const SYMBOLOGY_HUMAN_SPELLINGS = [
  'GS1-128',
  'Code128',
  'Code-128',
  'EAN-13',
  'EAN-8',
  'UPC-A',
  'UPC-E',
  'DataMatrix',
  'Data Matrix',
] as const;

async function main() {
  console.log('\n══ EPIC-05-AIDC-001C — linear carriers (GS1-128 / Code128 / EAN / UPC / plain GTIN) ══');

  // ---------------------------------------------------------------------
  section('0. Fixture integrity (a wrong fixture would make every assertion below vacuous)');
  await test('F0. all four leading-"01" fixtures really do carry a valid mod-10 check digit, re-derived here', () => {
    for (const gtin of [LEADING01_GTIN8, LEADING01_GTIN12, LEADING01_GTIN13, LEADING01_GTIN14]) {
      assert.equal(
        gtin,
        withCheck(gtin.slice(0, -1)),
        `${gtin} is not check-digit-valid — the collision fixture would prove nothing`
      );
      assert.ok(gtin.startsWith('01'), `${gtin} does not start "01" and cannot exercise the AI(01) collision`);
      assert.notEqual(normalizeGtin(gtin), null, `${gtin} must be a GTIN by the canonical normalizer`);
    }
    assert.deepEqual(
      [LEADING01_GTIN8.length, LEADING01_GTIN12.length, LEADING01_GTIN13.length, LEADING01_GTIN14.length],
      [8, 12, 13, 14],
      'the four fixtures must cover all four GTIN lengths'
    );
  });

  // ---------------------------------------------------------------------
  section('1. THE LEADING-01 COLLISION — a valid GTIN starting "01" is a GTIN, not a broken GS1 read');
  await test('L1. GTIN-12 (UPC-A) "012345678905" -> PLAIN_GTIN, canonical 00012345678905', () => {
    const c = classify(LEADING01_GTIN12);
    assert.equal(c.kind, 'PLAIN_GTIN');
    if (c.kind === 'PLAIN_GTIN') {
      assert.equal(c.gtin, '00012345678905');
      assert.equal(c.reason, 'GTIN_CHECK_DIGIT_VALID');
    }
  });
  await test('L2. GTIN-13 (EAN-13) "0123456789012" -> PLAIN_GTIN, canonical 00123456789012', () => {
    const c = classify(LEADING01_GTIN13);
    assert.equal(c.kind, 'PLAIN_GTIN');
    if (c.kind === 'PLAIN_GTIN') assert.equal(c.gtin, '00123456789012');
  });
  await test('L3. GTIN-14 "01234567890128" -> PLAIN_GTIN, already canonical', () => {
    const c = classify(LEADING01_GTIN14);
    assert.equal(c.kind, 'PLAIN_GTIN');
    if (c.kind === 'PLAIN_GTIN') assert.equal(c.gtin, '01234567890128');
  });
  await test('L4. GTIN-8 "01234565" -> PLAIN_GTIN, canonical 00000001234565', () => {
    const c = classify(LEADING01_GTIN8);
    assert.equal(c.kind, 'PLAIN_GTIN');
    if (c.kind === 'PLAIN_GTIN') assert.equal(c.gtin, '00000001234565');
  });
  await test('L5. the reclassification does NOT rewrite gs1.ts — gs1Probe still carries the parser\'s own malformed/GTIN_LENGTH verdict verbatim', () => {
    // This is the load-bearing property of the chosen fix: the PARSER is still
    // correct to call these strings malformed in isolation, and any caller that
    // wants that verdict (scanResolver.ts's recoverableGs1Fields) still gets it.
    for (const gtin of [LEADING01_GTIN8, LEADING01_GTIN12, LEADING01_GTIN13, LEADING01_GTIN14]) {
      const c = classify(gtin);
      assert.equal(c.kind, 'PLAIN_GTIN', `${gtin} must classify as PLAIN_GTIN`);
      assert.equal(c.gs1Probe.status, 'malformed', `${gtin}: the GS1 probe verdict must be preserved unchanged`);
      if (c.gs1Probe.status === 'malformed') {
        assert.equal(c.gs1Probe.ai, '01');
        assert.equal(c.gs1Probe.reason, 'GTIN_LENGTH');
      }
    }
  });
  await test('L6. the evidence for the reclassification is the check digit — flipping it puts every length back to MALFORMED_STRUCTURED', () => {
    for (const gtin of [LEADING01_GTIN8, LEADING01_GTIN12, LEADING01_GTIN13, LEADING01_GTIN14]) {
      const bad = breakCheckDigit(gtin);
      const c = classify(bad);
      assert.equal(c.kind, 'MALFORMED_STRUCTURED', `${bad} has a broken check digit and must NOT be promoted`);
    }
  });
  await test('L7 (negative control). "01234567890" — 11 digits, NOT a valid GTIN length — is still NOT PLAIN_GTIN', () => {
    const c = classify('01234567890');
    assert.notEqual(c.kind, 'PLAIN_GTIN');
    assert.equal(c.kind, 'MALFORMED_STRUCTURED');
    assert.equal(normalizeGtin('01234567890'), null, 'a 9/10/11-digit numeric string is not a GTIN — padding it would invent an identifier');
  });
  await test('L8 (negative control). "0112345678901" (13 digits, leading "01", WRONG check digit) stays MALFORMED_STRUCTURED', () => {
    // This is the pre-existing inventoryAidcClassifier.test.ts N6 fixture. It
    // still fails the check digit, so 001C does not change its verdict — which
    // is why that suite needed no edit.
    const c = classify('0112345678901');
    assert.equal(c.kind, 'MALFORMED_STRUCTURED');
    assert.equal(normalizeGtin('0112345678901'), null);
  });
  await test('L9 (negative control). a genuinely TRUNCATED production GS1 read is still MALFORMED_STRUCTURED', () => {
    const truncated = PRODUCTION_RAW.slice(0, 20); // "01" + GTIN + a partial AI(11) date
    const c = classify(truncated);
    assert.equal(c.kind, 'MALFORMED_STRUCTURED');
    assert.equal(normalizeGtin(truncated), null, 'a truncated element string is not a GTIN length AND would still have to pass mod-10');
  });
  await test('L10 (negative control). an AIM symbology prefix or a leading FNC1 keeps the GS1 verdict — the reader itself said "this is GS1"', () => {
    // normalizeGtin runs on normalizedRaw (raw.trim()), NOT on gs1.ts's
    // symbology/FNC1-stripped form. So the exception applies only to a BARE
    // linear payload — exactly the case it exists for.
    for (const payload of [`]C1${LEADING01_GTIN12}`, `]d2${LEADING01_GTIN12}`, `${GS}${LEADING01_GTIN12}`]) {
      const c = classify(payload);
      assert.equal(c.kind, 'MALFORMED_STRUCTURED', `${JSON.stringify(payload)} carries an explicit GS1 marker and must not be promoted`);
    }
  });
  await test('L11 (negative control). the check runs on the WHOLE payload, never on a slice — "012345678905X" is not promoted off its valid prefix', () => {
    const c = classify(`${LEADING01_GTIN12}X`);
    assert.equal(c.kind, 'MALFORMED_STRUCTURED');
    assert.notEqual(normalizeGtin(LEADING01_GTIN12), null, 'the PREFIX really is a valid GTIN — this test is not vacuous');
  });
  await test('L12 (negative control). a 16+ char numeric run (the shape a corrupted 2D read actually has) is never promoted', () => {
    for (const len of [15, 16, 18, 20, 24]) {
      const digits = '01' + '3'.repeat(len - 2);
      const c = classify(digits);
      assert.notEqual(c.kind, 'PLAIN_GTIN', `a ${len}-digit run must never become PLAIN_GTIN`);
    }
  });

  // ---------------------------------------------------------------------
  section('2. One identifier, whatever length it was read at (D1 — the existing normalizeGtin, no second checksum)');
  await test('I1. the SAME product read as GTIN-12 / GTIN-13 / GTIN-14 yields ONE canonical GTIN-14 (leading-"01" family)', () => {
    // Zero-padding a GTIN does not change its check digit (a leading 0
    // contributes 0 at every weight), so these three strings are GS1's own
    // "same identifier, right-aligned in a 14-digit field".
    const asRead = [LEADING01_GTIN12, `0${LEADING01_GTIN12}`, `00${LEADING01_GTIN12}`];
    const canonical = asRead.map((s) => {
      const c = classify(s);
      assert.equal(c.kind, 'PLAIN_GTIN', `${s} must classify as PLAIN_GTIN`);
      return c.kind === 'PLAIN_GTIN' ? c.gtin : null;
    });
    assert.deepEqual(canonical, ['00012345678905', '00012345678905', '00012345678905']);
  });
  await test('I2. and the same holds for an ordinary UPC-A family that never touches the AI(01) gate', () => {
    const asRead = [PLAIN_GTIN12, `0${PLAIN_GTIN12}`, `00${PLAIN_GTIN12}`];
    const canonical = new Set(
      asRead.map((s) => {
        const c = classify(s);
        assert.equal(c.kind, 'PLAIN_GTIN', `${s} must classify as PLAIN_GTIN`);
        return c.kind === 'PLAIN_GTIN' ? c.gtin : '';
      })
    );
    assert.equal(canonical.size, 1, 'one product read at three lengths must produce ONE canonical GTIN');
    assert.equal([...canonical][0], `00${PLAIN_GTIN12}`);
  });
  await test('I3. the classifier\'s canonical value is IDENTICAL to calling gs1.ts#normalizeGtin directly (no forked canonicalization)', () => {
    for (const gtin of [LEADING01_GTIN8, LEADING01_GTIN12, LEADING01_GTIN13, LEADING01_GTIN14, PLAIN_GTIN8, PLAIN_GTIN12, PLAIN_GTIN13, PLAIN_GTIN14]) {
      const c = classify(gtin);
      assert.equal(c.kind, 'PLAIN_GTIN', `${gtin}`);
      if (c.kind === 'PLAIN_GTIN') assert.equal(c.gtin, normalizeGtin(gtin));
    }
  });

  // ---------------------------------------------------------------------
  section('3. Linear carrier coverage — EAN-8 / UPC-A / EAN-13 / GTIN-14');
  await test('B1. all four plain lengths (8/12/13/14) classify as PLAIN_GTIN and pad to GTIN-14', () => {
    const expected: Array<[string, string]> = [
      [PLAIN_GTIN8, `000000${PLAIN_GTIN8}`],
      [PLAIN_GTIN12, `00${PLAIN_GTIN12}`],
      [PLAIN_GTIN13, `0${PLAIN_GTIN13}`],
      [PLAIN_GTIN14, PLAIN_GTIN14],
    ];
    for (const [raw, canonical] of expected) {
      const c = classify(raw);
      assert.equal(c.kind, 'PLAIN_GTIN', `${raw} (length ${raw.length})`);
      if (c.kind === 'PLAIN_GTIN') assert.equal(c.gtin, canonical);
    }
  });
  await test('B2. a broken check digit at EVERY length degrades to GENERIC_LITERAL, never PLAIN_GTIN', () => {
    for (const raw of [PLAIN_GTIN8, PLAIN_GTIN12, PLAIN_GTIN13, PLAIN_GTIN14]) {
      const bad = breakCheckDigit(raw);
      const c = classify(bad);
      assert.notEqual(c.kind, 'PLAIN_GTIN', `${bad} must not be promoted`);
      assert.equal(c.kind, 'GENERIC_LITERAL', `${bad} still degrades to a literal the resolver can match`);
    }
  });
  await test('B3. surrounding whitespace on a keyboard-wedge read is trimmed and still resolves to the same GTIN', () => {
    const c = classify(`  ${LEADING01_GTIN13}\t `);
    assert.equal(c.kind, 'PLAIN_GTIN');
    if (c.kind === 'PLAIN_GTIN') assert.equal(c.gtin, '00123456789012');
  });

  // ---------------------------------------------------------------------
  section('4. GS1-128 (]C1) vs plain Code128 — the same bar pattern, two different payload contracts');
  await test('G1. a GS1-128 payload behind the ]C1 AIM prefix reuses the element-string parser and decodes field-by-field', () => {
    const c = classify(`]C1${PRODUCTION_RAW}`, { datePolicy: 'regulated_healthcare' });
    assert.equal(c.kind, 'GS1_ELEMENT_STRING');
    if (c.kind !== 'GS1_ELEMENT_STRING' || c.gs1.status !== 'parsed') return assert.fail('expected a parsed GS1 result');
    assert.equal(c.gs1.fields.gtin, '07630031707048');
    assert.equal(c.gs1.fields.lot, 'MFGP2');
    assert.equal(c.gs1.fields.manufactureDate?.toISOString().slice(0, 10), '2025-03-24');
    assert.equal(c.gs1.fields.expiryDate?.toISOString().slice(0, 10), '2030-03-23');
  });
  await test('G2. a GS1-128 payload with a real FNC1/GS separator between variable-length fields parses identically', () => {
    const c = classify(`]C101${PLAIN_GTIN14}10LOT-A${GS}21SER-9`);
    assert.equal(c.kind, 'GS1_ELEMENT_STRING');
    if (c.kind === 'GS1_ELEMENT_STRING' && c.gs1.status === 'parsed') {
      assert.equal(c.gs1.fields.gtin, PLAIN_GTIN14);
      assert.equal(c.gs1.fields.lot, 'LOT-A');
      assert.equal(c.gs1.fields.serial, 'SER-9');
    }
  });
  await test('G3. a plain Code128 literal SKU stays GENERIC_LITERAL — no GS1 semantics are invented for it', () => {
    for (const literal of ['ABC-123-LOT', 'IMPLANT/4.1x10', 'SKU_00417', 'K1B2-9Z']) {
      const c = classify(literal);
      assert.equal(c.kind, 'GENERIC_LITERAL', `${literal}`);
    }
  });
  await test('G4. a Code128 literal that merely CONTAINS "01" is not promoted to GS1 (the AI must anchor at position 0)', () => {
    for (const literal of [`ABC01${PLAIN_GTIN14}`, `X-01-${LEADING01_GTIN13}`, `LOT01${LEADING01_GTIN12}`]) {
      const c = classify(literal);
      assert.equal(c.kind, 'GENERIC_LITERAL', `${literal} must stay a literal`);
      assert.equal(c.gs1Probe.status, 'not_gs1', `${literal}: the parser must report not_gs1, not malformed`);
    }
  });
  await test('G5. no false GS1 promotion — a numeric Code128 body at a NON-GTIN length is a literal, not a product identity', () => {
    for (const digits of ['9'.repeat(9), '9'.repeat(10), '9'.repeat(11), '9'.repeat(16)]) {
      const c = classify(digits);
      assert.notEqual(c.kind, 'PLAIN_GTIN', `${digits} must not become a GTIN`);
      assert.notEqual(c.kind, 'GS1_ELEMENT_STRING', `${digits} must not become an element string`);
      assert.equal(c.kind, 'GENERIC_LITERAL', `${digits} must stay a literal the resolver can match`);
    }
  });

  // ---------------------------------------------------------------------
  section('5. Carrier vs payload — never inferred, echoed verbatim, and enforced at source level');
  await test('C1. an omitted carrier hint reports the "not stated" marker, for EVERY payload kind (no shape-based guess)', () => {
    const payloads = [
      PRODUCTION_RAW,
      LEADING01_GTIN12,
      PLAIN_GTIN13,
      'ABC-123-LOT',
      'https://id.gs1.org/01/07630031707048',
      '+A999123457',
      'NM-abc123',
      '',
    ];
    for (const p of payloads) {
      assert.equal(classify(p).carrier, AIDC_CARRIER_UNSPECIFIED, `${JSON.stringify(p)} must not receive a guessed carrier`);
      assert.equal(classify(p).carrier, 'UNSPECIFIED');
    }
  });
  await test('C2. every RECOGNISED carrier name is echoed back verbatim', () => {
    for (const name of RECOGNISED_AIDC_CARRIERS) {
      assert.equal(classify(PLAIN_GTIN13, { carrierHint: name }).carrier, name);
    }
  });
  await test('C3. the vocabulary is OPEN — an UNRECOGNISED carrier name is echoed verbatim, never dropped or downgraded', () => {
    for (const name of ['ITF-14', 'GS1_DATABAR_EXPANDED', 'PDF417', 'AZTEC', 'acme-scanner-model-7', 'ÜRÜN-KAMERA']) {
      assert.equal(isRecognisedAidcCarrier(name), false, `${name} is deliberately outside the shortlist`);
      assert.equal(classify(PLAIN_GTIN13, { carrierHint: name }).carrier, name, `${name} must survive verbatim`);
    }
  });
  await test('C4. the carrier hint changes NOTHING about the classification — payload decides the kind, carrier decides nothing', () => {
    const baseline = classify(LEADING01_GTIN12);
    for (const name of [...RECOGNISED_AIDC_CARRIERS, 'ITF-14', 'PDF417']) {
      const c = classify(LEADING01_GTIN12, { carrierHint: name });
      assert.equal(c.kind, baseline.kind, `${name} changed the kind`);
      if (c.kind === 'PLAIN_GTIN' && baseline.kind === 'PLAIN_GTIN') assert.equal(c.gtin, baseline.gtin);
    }
    // ...and a deliberately MISLEADING hint does not rewrite the payload's meaning either.
    const misled = classify(PRODUCTION_RAW, { carrierHint: 'EAN_13' });
    assert.equal(misled.kind, 'GS1_ELEMENT_STRING');
    assert.equal(misled.carrier, 'EAN_13');
    const misled2 = classify(PLAIN_GTIN13, { carrierHint: 'DATA_MATRIX' });
    assert.equal(misled2.kind, 'PLAIN_GTIN');
  });
  await test('C5. the documented vocabulary carries at least the nine names 001C committed to', () => {
    for (const required of ['GS1_128', 'CODE_128', 'EAN_13', 'EAN_8', 'UPC_A', 'UPC_E', 'DATA_MATRIX', 'QR', 'UNSPECIFIED']) {
      assert.ok((RECOGNISED_AIDC_CARRIERS as readonly string[]).includes(required), `${required} left the documented vocabulary`);
      assert.equal(isRecognisedAidcCarrier(required), true);
    }
  });
  await test('C6. no false DataMatrix inference — the classic 2D healthcare payload still reports no carrier at all', () => {
    const c = classify(PRODUCTION_RAW, { datePolicy: 'regulated_healthcare' });
    assert.equal(c.kind, 'GS1_ELEMENT_STRING');
    assert.equal(c.carrier, AIDC_CARRIER_UNSPECIFIED, 'a GS1 element string does NOT prove a Data Matrix — it is also how GS1-128 prints');
    // Even the ]d2 AIM prefix, which really does name DataMatrix, is consumed by
    // gs1.ts as a parser input and is NOT turned into a carrier claim here.
    const withAim = classify(`]d2${PRODUCTION_RAW}`, { datePolicy: 'regulated_healthcare' });
    assert.equal(withAim.kind, 'GS1_ELEMENT_STRING');
    assert.equal(withAim.carrier, AIDC_CARRIER_UNSPECIFIED);
  });
  await test('C7 (SOURCE TRIPWIRE). no symbology name appears anywhere in the classifier\'s executable code', () => {
    const classifierCode = codeOnly('../services/inventory/aidcClassifier.ts');
    for (const name of SYMBOLOGY_NAMES) {
      assert.doesNotMatch(
        classifierCode,
        new RegExp(`\\b${name}\\b`),
        `aidcClassifier.ts names the symbology "${name}" in executable code — a carrier may only ever be echoed from a caller's hint, never derived from payload text`
      );
    }
    for (const spelling of SYMBOLOGY_HUMAN_SPELLINGS) {
      assert.ok(
        !classifierCode.includes(spelling),
        `aidcClassifier.ts names the symbology "${spelling}" in executable code`
      );
    }
    // Not vacuous: the file IS being read, and it DOES still carry the one
    // carrier concept it is allowed to have.
    assert.ok(classifierCode.includes('AIDC_CARRIER_UNSPECIFIED'), 'the classifier source was not actually read, or lost its carrier default');
    assert.ok(classifierCode.includes('carrierHint'), 'the classifier no longer accepts a caller-supplied hint');
  });
  await test('C8 (negative control for C7). the tripwire actually bites on a real inferred-carrier line', () => {
    const synthetic = codeOnlyFrom("const carrier = normalizedRaw.length === 13 ? 'EAN_13' : AIDC_CARRIER_UNSPECIFIED; // shape-based\n");
    const caught = SYMBOLOGY_NAMES.some((n) => new RegExp(`\\b${n}\\b`).test(synthetic));
    assert.ok(caught, 'the symbology scan does not catch a real payload-shape carrier inference — the guard is vacuous');
    const clean = codeOnlyFrom("/* a comment mentioning EAN_13 and DataMatrix */\nconst carrier = hint ?? AIDC_CARRIER_UNSPECIFIED;\n");
    assert.ok(!SYMBOLOGY_NAMES.some((n) => new RegExp(`\\b${n}\\b`).test(clean)), 'the comment stripper leaked prose into the scan');
  });
  await test('C9 (D1). the classifier owns NO check-digit implementation — it delegates to gs1.ts#normalizeGtin', () => {
    const classifierCode = codeOnly('../services/inventory/aidcClassifier.ts');
    assert.ok(classifierCode.includes('normalizeGtin'), 'the classifier must reuse the canonical normalizer');
    assert.doesNotMatch(classifierCode, /%\s*10\b/, 'a mod-10 appeared in the classifier — there must be exactly ONE check-digit implementation (gs1.ts)');
    assert.doesNotMatch(classifierCode, /\bgtinCheckDigit\s*\(/, 'the classifier must not compute a check digit itself, even via the shared helper');
    assert.doesNotMatch(classifierCode, /\bparseGs1ElementString\s*\([^)]*\)[\s\S]{0,400}?\bparseGs1ElementString\s*\(/, 'NO DOUBLE GS1 PARSE — only one parseGs1ElementString call may exist');
  });
  await test('C10. aidcCarrier.ts is pure: no Prisma, no siteId, no I/O, no clock, no throw', () => {
    const carrierCode = codeOnly('../services/inventory/aidcCarrier.ts');
    assert.doesNotMatch(carrierCode, /siteId/, 'the carrier vocabulary must be tenant-blind');
    assert.doesNotMatch(carrierCode, /['"]@prisma\/client['"]|\bprisma\b/, 'the carrier vocabulary must not reach the database');
    assert.doesNotMatch(carrierCode, /\bfetch\(|node:fs|process\.env|Date\.now\(/, 'the carrier vocabulary must perform no I/O and read no ambient state');
    assert.doesNotMatch(carrierCode, /\bthrow\b/, 'the carrier vocabulary must never throw');
    assert.doesNotMatch(carrierCode, /\basync\b|\bawait\b/, 'the carrier vocabulary must be synchronous');
  });

  // ---------------------------------------------------------------------
  section('6. UPC-E — named in the vocabulary, deliberately NOT expanded (honest limitation)');
  await test('E1. UPC_E is a documented carrier NAME, and nothing in the decode path claims to expand it', () => {
    assert.equal(isRecognisedAidcCarrier('UPC_E'), true, 'the vocabulary must name the carrier a scanner can genuinely report');
    // The C7 tripwire already proves aidcClassifier.ts contains no UPC token at
    // all, which is exactly the proof that no expansion algorithm was invented
    // here. Restate it against gs1.ts too: the ONE GTIN implementation must not
    // have grown a guessed zero-suppression rule either.
    const gs1Code = codeOnly('../services/inventory/gs1.ts');
    assert.doesNotMatch(gs1Code, /\bUPC_E\b|\bupcE\b|zeroSuppress/i, 'a UPC-E expansion appeared without a standards check — that would MINT a product identity from a guessed rule');
  });
  await test('E2. a zero-suppressed 6-digit UPC-E body is never mistaken for a product — it is not a GTIN length at all', () => {
    for (const body of ['012345', '425261', '999999']) {
      assert.equal(normalizeGtin(body), null, `${body}: 6 digits is not a GTIN length`);
      const c = classify(body);
      assert.notEqual(c.kind, 'PLAIN_GTIN', `${body} must never be promoted to a product identity`);
      assert.notEqual(c.kind, 'GS1_ELEMENT_STRING');
    }
    // It degrades to whatever the payload honestly is (GENERIC_LITERAL, or
    // MALFORMED_STRUCTURED when the six digits happen to start "01"), and in
    // every case still reaches scanResolver's literal-match candidates (D4).
  });

  // ---------------------------------------------------------------------
  section('7. What was NOT fixed, pinned so it cannot silently change');
  await test('K1 (known limitation). a bare numeric payload beginning "10"/"21" is still a SUCCESSFUL GS1 parse, not a GTIN', () => {
    // "1012345678901" parses as AI(10) lot "12345678901". A successful parse is
    // stronger evidence than a coincidental check digit, so 001C's exception —
    // which lives ONLY in the malformed branch — deliberately never sees it.
    const asLot = classify('1012345678901');
    assert.equal(asLot.kind, 'GS1_ELEMENT_STRING');
    if (asLot.kind === 'GS1_ELEMENT_STRING' && asLot.gs1.status === 'parsed') assert.equal(asLot.gs1.fields.lot, '12345678901');

    // "11250326" is BOTH a check-digit-valid GTIN-8 AND a well-formed AI(11)
    // manufacture date. The parse wins. This is the ambiguity in the GS1
    // grammar itself, recorded rather than silently resolved.
    assert.notEqual(normalizeGtin('11250326'), null, 'the fixture really is a valid GTIN-8 — this test is not vacuous');
    const asDate = classify('11250326');
    assert.equal(asDate.kind, 'GS1_ELEMENT_STRING');
    if (asDate.kind === 'GS1_ELEMENT_STRING' && asDate.gs1.status === 'parsed') {
      assert.equal(asDate.gs1.fields.manufactureDate?.toISOString().slice(0, 10), '2025-03-26');
    }
  });

  // ---------------------------------------------------------------------
  section('8. Tenant blindness at the level it actually exists (D2) — and the resolver is untouched (D4/D6)');
  await test('T1. the classifier takes no clinic input at all, so the same payload classifies byte-identically every time', () => {
    // "the same GTIN in two clinics" cannot be expressed here: there is no
    // clinic parameter to differ. Per-clinic GTIN uniqueness and cross-tenant
    // isolation stay proven by the DB suites (inventoryGs1UdiRecognitionDb,
    // inventoryTenantIsolation), which can actually see a tenant.
    const a = classify(LEADING01_GTIN12);
    const b = classify(LEADING01_GTIN12);
    assert.deepEqual(a, b);
    assert.equal(classifyAidcPayload.length <= 2, true, 'classifyAidcPayload gained a parameter — check it is not a tenant');
  });
  await test('T2. neither new/changed module knows about tenancy or the database (source pin)', () => {
    for (const rel of ['../services/inventory/aidcClassifier.ts', '../services/inventory/aidcCarrier.ts']) {
      const code = codeOnly(rel);
      assert.doesNotMatch(code, /siteId/, `${rel} must not know about tenancy`);
      assert.doesNotMatch(code, /['"]@prisma\/client['"]|from ['"]\.\.\/\.\.\/db\.js['"]/, `${rel} must not import Prisma`);
      assert.doesNotMatch(code, /\bfetch\(|node:fs/, `${rel} must perform no I/O`);
    }
  });
  await test('R1 (D4, narrowed by EPIC-05-AIDC-001E, widened by EPIC-05-AIDC-001D-R1). scanResolver.ts still derives its GTIN candidates from its OWN independent normalizeGtin(code), not from the classification; the TWO reviewed exceptions are the HIBC inventory handoff and the Digital Link GTIN wiring', () => {
    const resolverCode = codeOnly('../services/inventory/scanResolver.ts');
    assert.ok(
      resolverCode.includes('const gtinCandidates = uniqueNonEmpty([gs1?.gtin, normalizeGtin(code)]);'),
      'the resolver\'s independent GTIN candidate is gone — a classification change could now move GTIN-based DB resolution, which D4 still forbids'
    );
    assert.ok(resolverCode.includes('classification.gs1Probe'), 'the resolver must still reuse the single GS1 parse');
    // EPIC-05-AIDC-001E: closing the HIBC inventory-handoff gap (LOT/serial
    // discarded into the legacy barcode field) required reading
    // `classification.hibc`, which only exists on the classifier's
    // discriminated `HIBC_CANDIDATE` branch — there is no way to read it
    // without narrowing on `kind`. EPIC-05-AIDC-001D-R1 added a SECOND,
    // equally reviewed and NAMED exception: closing the Digital Link
    // resolver-wiring gap required reading `classification.digitalLink`,
    // which only exists on the `GS1_DIGITAL_LINK_CANDIDATE` branch — same
    // reasoning, same narrow shape (feeds the SAME canonical `gs1`/
    // `gtinCandidates` path, no independent DB lookup). Neither is a
    // reopening of D4 in general: every OTHER classification.kind
    // comparison (PLAIN_GTIN, GENERIC_URL, ...) would still move a DB
    // lookup on a classification change and remains forbidden. Asserting
    // the exact match list (not just "at least N") is what makes a THIRD,
    // unreviewed dispatch fail this test instead of passing silently.
    // NOTE: `[A-Z0-9_]+` (not `[A-Z_]+`) — the original pattern silently
    // excluded any AI name containing a digit (e.g. "GS1_DIGITAL_LINK_
    // CANDIDATE"), which would have let exactly this widening through
    // unnoticed had it been reviewed less carefully.
    const kindComparisons = resolverCode.match(/classification\.kind\s*===\s*'[A-Z0-9_]+'/g) ?? [];
    assert.deepEqual(
      kindComparisons,
      ["classification.kind === 'GS1_DIGITAL_LINK_CANDIDATE'", "classification.kind === 'HIBC_CANDIDATE'"],
      'exactly two classification.kind comparisons are permitted (the Digital Link GTIN wiring, EPIC-05-AIDC-001D-R1, and the HIBC handoff, EPIC-05-AIDC-001E) — any other value widens D4\'s exception beyond what was reviewed'
    );
    assert.ok(resolverCode.includes('classification.hibc'), 'the HIBC handoff must reuse the classifier\'s own decode — no second parseHibc call');
    assert.ok(resolverCode.includes('classification.digitalLink'), 'the Digital Link handoff must reuse the classifier\'s own decode — no second parseGs1DigitalLink call');
  });
  await test('R2 (D6). no API field was added — the scan route still receives a decoded string and no symbology', () => {
    const routeCode = codeOnly('../routes/inventoryScan.ts');
    assert.doesNotMatch(routeCode, /carrierHint|symbology|carrier\b/i, 'a carrier/symbology request field appeared — nothing in this codebase can populate one, so it could only ever be a guess');
  });

  // ---------------------------------------------------------------------
  section('9. Adversarial safety — a linear scanner emits junk and this must not throw');
  const adversarial: Array<[string, string]> = [
    ['a 50k-digit run beginning "01"', '01' + '7'.repeat(49998)],
    ['digits with an embedded GS', `01234${GS}5678905`],
    ['digits with an internal space (wedge misfire)', '0123456 78905'],
    ['full-width digits', '０１２３４５６７８９０５'],
    ['a lone AIM prefix', ']C1'],
    ['a GTIN with a trailing newline', `${LEADING01_GTIN13}\n`],
    ['a negative-looking numeric', '-012345678905'],
    ['a GTIN in scientific notation', '1.2345678905e11'],
  ];
  for (const [label, input] of adversarial) {
    await test(`F. ${label} does not throw and returns a well-formed classification`, () => {
      const c = classify(input);
      assert.ok(typeof c.kind === 'string' && c.kind.length > 0);
      assert.equal(typeof c.carrier, 'string');
    });
  }
  await test('F. a trailing-newline GTIN still normalizes (trim is the classifier\'s only normalization)', () => {
    const c = classify(`${LEADING01_GTIN13}\n`);
    assert.equal(c.kind, 'PLAIN_GTIN');
  });
  await test('F. a 50k-char payload classifies in well under a second (no catastrophic backtracking)', () => {
    const start = Date.now();
    classify('01' + '7'.repeat(49998));
    assert.ok(Date.now() - start < 500, 'classification of a 50k-char input must stay near-linear');
  });
}

/** The same comment stripper as codeOnly(), applied to an inline string — used only by the C8 negative control. */
function codeOnlyFrom(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

await main();
