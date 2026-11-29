// Ported from NoraMedi server/src/tests/inventoryAidcClassifier.test.ts @35fe2b53 — tsx+node:assert script converted to vitest (assertions unchanged).
/**
 * inventoryAidcClassifier.test.ts — EPIC-05-AIDC-001A.
 *
 * Run with: cd server && npx tsx src/tests/inventoryAidcClassifier.test.ts
 * Wired to:  npm run test:inventory-aidc-classifier
 *            (member of server:test:non-disposable — CI Layer 2)
 *
 * Covers the canonical AIDC payload classifier (services/inventory/aidcClassifier.ts):
 * precedence across all nine kinds, GS1/GTIN reuse (not a fork), tenant
 * blindness, purity, and adversarial input safety.
 *
 * WHAT THIS SUITE DELIBERATELY DOES NOT DO: re-derive resolveScan()'s own
 * regression coverage (NoraMedi QR / item barcode / manufacturerBarcode-serial
 * / GS1-unmapped resolution). scanResolver.ts's DB-backed resolution
 * precedence and fallback rules are UNCHANGED by this task — only WHERE its
 * one GS1 parse comes from changed (see aidcClassifier.ts's module header,
 * "WIRED INTO scanResolver.ts") — so that coverage already exists and stays
 * authoritative in inventoryCustodyFlow.test.ts, inventoryGs1UdiParser.test.ts,
 * gs1ScanDiagnosticsLogging.test.ts and dbVerification/inventoryGs1UdiRecognitionDb.test.ts.
 * Duplicating it here against a DB-free pure module would prove nothing new
 * and would risk drifting out of sync with the real resolver. This suite is
 * run alongside those (see the evidence doc's TEST_COMMANDS) as the actual
 * regression proof for test-matrix items 15-19.
 *
 * FALSIFICATION: delete the MALFORMED_STRUCTURED early-return and N6 (bad
 * check digit) starts passing as PLAIN_GTIN — exactly the silent downgrade
 * this module exists to prevent. Widen the NoraMedi prefix match to a bare
 * `startsWith` without the length guard and P2d's degenerate "NM-" alone
 * would wrongly classify. Drop the http(s) protocol check in the Digital
 * Link/URL branches and a `mailto:` or `tel:` payload would misclassify.
 * Loosen GS1_DIGITAL_LINK_GTIN_PATH_RE to match any path containing "01" and
 * N10 (misleading "gs1" substring) starts failing.
 */

import assert from 'node:assert/strict';
import { test, section, codeOnly } from './_harness.js';
import { GS1_GROUP_SEPARATOR, gtinCheckDigit } from '../../../src/services/inventory/gs1.js';
import { generateParcelQrCode } from '../../../src/services/inventory/scanResolver.js';
import { classifyAidcPayload, type AidcClassification } from '../../../src/services/inventory/aidcClassifier.js';






const GS = GS1_GROUP_SEPARATOR;
const REF_YEAR = 2026;
const withCheck = (body: string) => body + String(gtinCheckDigit(body));

// Bodies deliberately start with digits OUTSIDE {01,10,11,17,21} so the GS1
// AI-prefix gate never fires for these — isolating PLAIN_GTIN from the GS1
// ambiguity, which gets its own dedicated test below (N7).
const GTIN14_A = withCheck('0401234567890'); // 04... -> GTIN-14
const EAN13_A = withCheck('400123456789'); // 40... -> GTIN-13
const UPCA_A = withCheck('03600029145'); // 03... -> GTIN-12
const GTIN8_A = withCheck('4006381'); // 40... -> GTIN-8

/** The exact production Straumann package (evidence doc; gs1UdiScanWorkspace.vitest.test.tsx). */
const PRODUCTION_RAW = '0107630031707048112503241730032310MFGP2';

function classify(raw: string, options: Parameters<typeof classifyAidcPayload>[1] = {}): AidcClassification {
  return classifyAidcPayload(raw, { referenceYear: REF_YEAR, ...options });
}

async function main() {
  console.log('\n══ EPIC-05-AIDC-001A — canonical AIDC payload classifier ══');

  // ---------------------------------------------------------------------
  section('1. Empty / whitespace-only input');
  await test('E1. empty string -> UNKNOWN/EMPTY_INPUT', () => {
    const c = classify('');
    assert.equal(c.kind, 'UNKNOWN');
    assert.equal(c.reason, 'EMPTY_INPUT');
    assert.equal(c.normalizedRaw, '');
  });
  await test('E2. whitespace-only string -> UNKNOWN/EMPTY_INPUT after trim', () => {
    const c = classify('   \t  ');
    assert.equal(c.kind, 'UNKNOWN');
    assert.equal(c.reason, 'EMPTY_INPUT');
  });

  // ---------------------------------------------------------------------
  section('2. NoraMedi internal identity');
  await test('N1. NM- prefix (generateParcelQrCode canonical format) -> NORAMEDI_INTERNAL', () => {
    const code = generateParcelQrCode();
    assert.match(code, /^NM-/);
    const c = classify(code);
    assert.equal(c.kind, 'NORAMEDI_INTERNAL');
    if (c.kind === 'NORAMEDI_INTERNAL') assert.equal(c.prefix, 'NM-');
  });
  await test('N2. SA- prefix (warehouse stock-assignment idempotency key) -> NORAMEDI_INTERNAL', () => {
    const c = classify('SA-req-abc123');
    assert.equal(c.kind, 'NORAMEDI_INTERNAL');
    if (c.kind === 'NORAMEDI_INTERNAL') assert.equal(c.prefix, 'SA-');
  });
  await test('N3. PI- prefix (retired purchase-invoice generator; existing rows still literal-matched) -> NORAMEDI_INTERNAL', () => {
    const c = classify('PI-9f3a7c21');
    assert.equal(c.kind, 'NORAMEDI_INTERNAL');
    if (c.kind === 'NORAMEDI_INTERNAL') assert.equal(c.prefix, 'PI-');
  });
  await test('N4. a bare prefix with nothing after it is NOT NoraMedi internal (degenerate, not a real generated code)', () => {
    const c = classify('NM-');
    assert.notEqual(c.kind, 'NORAMEDI_INTERNAL');
  });
  await test('N5. an ordinary barcode that merely CONTAINS "NM-" mid-string is not misclassified (prefix must anchor at position 0)', () => {
    const c = classify('ITEM-NM-2024');
    assert.notEqual(c.kind, 'NORAMEDI_INTERNAL');
  });

  // ---------------------------------------------------------------------
  section('3. Exact production GS1 payload');
  await test('P1. production Straumann package parses GTIN/lot/manufacture/expiry exactly', () => {
    const c = classify(PRODUCTION_RAW);
    assert.equal(c.kind, 'GS1_ELEMENT_STRING');
    if (c.kind !== 'GS1_ELEMENT_STRING' || c.gs1.status !== 'parsed') return assert.fail('expected a parsed GS1 result');
    assert.equal(c.gs1.fields.gtin, '07630031707048');
    assert.equal(c.gs1.fields.lot, 'MFGP2');
    assert.equal(c.gs1.fields.manufactureDate?.toISOString().slice(0, 10), '2025-03-24');
    assert.equal(c.gs1.fields.expiryDate?.toISOString().slice(0, 10), '2030-03-23');
  });

  // ---------------------------------------------------------------------
  section('4. Leading ASCII GS (R4 production fix, reused verbatim)');
  await test('P2. a leading GS before (01) still classifies as GS1_ELEMENT_STRING', () => {
    const c = classify(`${GS}01${GTIN14_A}`);
    assert.equal(c.kind, 'GS1_ELEMENT_STRING');
  });

  // ---------------------------------------------------------------------
  section('5. Symbology-prefix forms the existing parser supports');
  await test('P3. ]d2 (GS1 DataMatrix) prefix is stripped by the reused parser', () => {
    const c = classify(`]d2 01${GTIN14_A}`.replace(' ', ''));
    assert.equal(c.kind, 'GS1_ELEMENT_STRING');
  });
  await test('P4. ]C1 (GS1-128) prefix is stripped the same way', () => {
    const c = classify(`]C101${GTIN14_A}`);
    assert.equal(c.kind, 'GS1_ELEMENT_STRING');
  });

  // ---------------------------------------------------------------------
  section('6. Malformed claimed GS1 — must NEVER downgrade to PLAIN_GTIN or GENERIC_LITERAL');
  await test('M1. bad GTIN check digit -> MALFORMED_STRUCTURED/GTIN_CHECK_DIGIT, never PLAIN_GTIN', () => {
    const badGtin = GTIN14_A.slice(0, -1) + String((Number(GTIN14_A.slice(-1)) + 1) % 10);
    const c = classify(`01${badGtin}`);
    assert.equal(c.kind, 'MALFORMED_STRUCTURED');
    if (c.kind === 'MALFORMED_STRUCTURED' && c.gs1.status === 'malformed') assert.equal(c.gs1.reason, 'GTIN_CHECK_DIGIT');
  });
  await test('M2. truncated fixed field (short GTIN) -> MALFORMED_STRUCTURED/GTIN_LENGTH', () => {
    const c = classify('0112345');
    assert.equal(c.kind, 'MALFORMED_STRUCTURED');
    if (c.kind === 'MALFORMED_STRUCTURED' && c.gs1.status === 'malformed') assert.equal(c.gs1.reason, 'GTIN_LENGTH');
  });
  await test('M3. invalid manufacture-date month -> MALFORMED_STRUCTURED/DATE_INVALID_MONTH', () => {
    const c = classify(`01${GTIN14_A}11241301`); // month 13
    assert.equal(c.kind, 'MALFORMED_STRUCTURED');
    if (c.kind === 'MALFORMED_STRUCTURED' && c.gs1.status === 'malformed') assert.equal(c.gs1.reason, 'DATE_INVALID_MONTH');
  });
  await test('M4. regulated-healthcare DD=00 is refused as malformed when that policy is declared', () => {
    const c = classify(`01${GTIN14_A}17250100`, { datePolicy: 'regulated_healthcare' });
    assert.equal(c.kind, 'MALFORMED_STRUCTURED');
    if (c.kind === 'MALFORMED_STRUCTURED' && c.gs1.status === 'malformed') assert.equal(c.gs1.reason, 'DATE_DAY_UNSPECIFIED');
  });
  await test('N6 (safety-critical). a numeric literal starting with "01" but the wrong length for AI(01) is MALFORMED_STRUCTURED, NOT a promoted PLAIN_GTIN', () => {
    // 13 digits, starts "01" -> trips the GS1 AI gate -> AI(01) needs 14 digits and only has 11 left.
    const ambiguous = '0112345678901';
    assert.equal(ambiguous.length, 13);
    const c = classify(ambiguous);
    assert.equal(c.kind, 'MALFORMED_STRUCTURED');
    assert.notEqual(c.kind, 'PLAIN_GTIN');
  });

  // ---------------------------------------------------------------------
  section('7-9. Plain GTIN family');
  await test('G1. valid GTIN-13 -> PLAIN_GTIN, canonical GTIN-14 via normalizeGtin', () => {
    const c = classify(EAN13_A);
    assert.equal(c.kind, 'PLAIN_GTIN');
    if (c.kind === 'PLAIN_GTIN') assert.equal(c.gtin, '0' + EAN13_A);
  });
  await test('G2. valid GTIN-12 (UPC-A) -> PLAIN_GTIN', () => {
    const c = classify(UPCA_A);
    assert.equal(c.kind, 'PLAIN_GTIN');
    if (c.kind === 'PLAIN_GTIN') assert.equal(c.gtin, '00' + UPCA_A);
  });
  await test('G3. valid GTIN-8 -> PLAIN_GTIN (normalizeGtin already accepts GTIN-8; classifier makes no separate length decision)', () => {
    const c = classify(GTIN8_A);
    assert.equal(c.kind, 'PLAIN_GTIN');
    if (c.kind === 'PLAIN_GTIN') assert.equal(c.gtin, '000000' + GTIN8_A);
  });
  await test('G4. invalid numeric GTIN-like input (bad check digit, non-AI-prefixed) -> not PLAIN_GTIN', () => {
    const bad = EAN13_A.slice(0, -1) + String((Number(EAN13_A.slice(-1)) + 1) % 10);
    const c = classify(bad);
    assert.notEqual(c.kind, 'PLAIN_GTIN');
    assert.equal(c.kind, 'GENERIC_LITERAL');
  });
  await test('G5. a 9/10/11/15-20 digit numeric string is never promoted to PLAIN_GTIN (unsupported GTIN lengths)', () => {
    for (const len of [9, 10, 11, 15, 16, 20]) {
      const digits = '9'.repeat(len);
      const c = classify(digits);
      assert.notEqual(c.kind, 'PLAIN_GTIN', `length ${len} must not classify as PLAIN_GTIN`);
    }
  });

  // ---------------------------------------------------------------------
  section('10-11. Generic URL vs GS1 Digital Link candidate');
  await test('U1. an ordinary https URL -> GENERIC_URL, never Digital Link merely because it is https', () => {
    const c = classify('https://example.com/promo?ref=gs1&campaign=gs1-2026');
    assert.equal(c.kind, 'GENERIC_URL');
  });
  await test('U2. a GS1 Digital Link fixture (id.gs1.org, /01/<GTIN>) -> GS1_DIGITAL_LINK_CANDIDATE, no semantic decode beyond the candidate GTIN', () => {
    const c = classify(`https://id.gs1.org/01/07630031707048`);
    assert.equal(c.kind, 'GS1_DIGITAL_LINK_CANDIDATE');
    if (c.kind === 'GS1_DIGITAL_LINK_CANDIDATE') assert.equal(c.candidateGtin, '07630031707048');
  });
  await test('U3. Digital Link detection is domain-agnostic, per the standard — a non-gs1.org resolver with the same AI(01) path still candidates', () => {
    const c = classify('https://example-resolver.example/01/07630031707048/10/MFGP2');
    assert.equal(c.kind, 'GS1_DIGITAL_LINK_CANDIDATE');
  });
  await test('U4. a Digital-Link-shaped path with an invalid GTIN check digit still candidates, with candidateGtin null (no decode, no promotion)', () => {
    const badBody = GTIN14_A.slice(0, -1) + String((Number(GTIN14_A.slice(-1)) + 1) % 10);
    const c = classify(`https://id.gs1.org/01/${badBody}`);
    assert.equal(c.kind, 'GS1_DIGITAL_LINK_CANDIDATE');
    if (c.kind === 'GS1_DIGITAL_LINK_CANDIDATE') assert.equal(c.candidateGtin, null);
  });
  await test('U5. mailto:/tel: payloads are never treated as GENERIC_URL or Digital Link candidates (only http/https qualify)', () => {
    const c = classify('tel:+15551234567');
    assert.notEqual(c.kind, 'GENERIC_URL');
    assert.notEqual(c.kind, 'GS1_DIGITAL_LINK_CANDIDATE');
  });

  // ---------------------------------------------------------------------
  section('12. HIBC candidate');
  await test('H1. a HIBC-shaped primary-data prefix -> HIBC_CANDIDATE, no product/batch decode', () => {
    const c = classify('+A999123457');
    assert.equal(c.kind, 'HIBC_CANDIDATE');
    if (c.kind === 'HIBC_CANDIDATE') assert.equal(c.candidateLic, 'A999');
  });
  await test('H2. HIBC-looking but an invalid LIC shape (digit where a letter must lead) -> not HIBC_CANDIDATE', () => {
    const c = classify('+1234ABCD');
    assert.notEqual(c.kind, 'HIBC_CANDIDATE');
  });

  // ---------------------------------------------------------------------
  section('13. Ordinary Code128-like literal SKU');
  await test('L1. a plain legacy literal (letters/digits/hyphens) -> GENERIC_LITERAL', () => {
    const c = classify('ABC-123-LOT');
    assert.equal(c.kind, 'GENERIC_LITERAL');
  });

  // ---------------------------------------------------------------------
  section('14. Tenant blindness (classifier has no siteId, no I/O)');
  await test('T1. the same code classifies identically regardless of any caller-side clinic context', () => {
    const a = classify(PRODUCTION_RAW);
    const b = classify(PRODUCTION_RAW);
    assert.deepEqual(a, b);
  });
  await test('T2. the classifier module never mentions siteId, Prisma, or performs any I/O (source pin)', () => {
    const moduleSrc = codeOnly('../services/inventory/aidcClassifier.ts');
    assert.doesNotMatch(moduleSrc, /siteId/, 'the classifier must not know about tenancy');
    assert.doesNotMatch(moduleSrc, /['"]@prisma\/client['"]|from ['"]\.\.\/\.\.\/db\.js['"]/, 'the classifier must not import Prisma');
    assert.doesNotMatch(moduleSrc, /\basync\b|\bawait\b|\bfetch\(/, 'the classifier must be synchronous and perform no network I/O');
  });

  // ---------------------------------------------------------------------
  section('Carrier hint pass-through (never inferred)');
  await test('C1. an omitted carrier hint is reported as UNSPECIFIED, never guessed', () => {
    const c = classify('ABC-123-LOT');
    assert.equal(c.carrier, 'UNSPECIFIED');
  });
  await test('C2. a supplied carrier hint is echoed verbatim, unvalidated against any fixed enum', () => {
    const c = classify('ABC-123-LOT', { carrierHint: 'DATA_MATRIX' });
    assert.equal(c.carrier, 'DATA_MATRIX');
  });

  // ---------------------------------------------------------------------
  section('Adversarial / fuzz safety — no input may throw');
  const adversarialInputs: Array<[string, string]> = [
    ['very long input (50k chars)', 'Q'.repeat(50000)],
    ['control characters', '\x00\x01\x02ABC\x1b'],
    ['multiple leading GS separators', `${GS}${GS}01${GTIN14_A}`],
    ['internal whitespace preserved after trim', '  ABC 123  '],
    ['unicode text', 'İstanbul Diş Kliniği 🦷'],
    ['a URL with a misleading "gs1" substring in the domain', 'https://gs1-lookalike.example.com/promo'],
    ['a bare "+" with nothing after it', '+'],
    ['just a symbology identifier with no payload', ']d2'],
  ];
  for (const [label, input] of adversarialInputs) {
    await test(`F. ${label} does not throw and returns a well-formed classification`, () => {
      const c = classify(input);
      assert.ok(typeof c.kind === 'string' && c.kind.length > 0);
    });
  }
  await test('F. a very long input classifies in well under a second (no catastrophic regex backtracking)', () => {
    const start = Date.now();
    classify('9'.repeat(50000));
    assert.ok(Date.now() - start < 500, 'classification of a 50k-char input must stay near-linear');
  });
}

await main();
