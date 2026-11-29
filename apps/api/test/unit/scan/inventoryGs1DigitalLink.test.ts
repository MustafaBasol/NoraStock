// Ported from NoraMedi server/src/tests/inventoryGs1DigitalLink.test.ts @35fe2b53 — tsx+node:assert script converted to vitest (assertions unchanged).
/**
 * inventoryGs1DigitalLink.test.ts — EPIC-05-AIDC-001D.
 *
 * Run with: cd server && npx tsx src/tests/inventoryGs1DigitalLink.test.ts
 * Wired to:  npm run test:inventory-gs1-digital-link
 *            (member of server:test:non-disposable — CI Layer 2, and of the
 *            `test` aggregate; a suite that exists only as a file never runs)
 *
 * The basename contains "inventory" ON PURPOSE: scripts/ci-classify routes a
 * new server/src/tests file into the BACKEND_INVENTORY lane only when it does.
 *
 * Covers services/inventory/gs1DigitalLink.ts (the new pure decoder) and the
 * classifier branch that delegates to it. Read gs1DigitalLink.ts's header first:
 * it states which Digital Link syntax is supported and the evidence for each
 * decision, and — the part these tests pin hardest — what was deliberately left
 * UNSUPPORTED rather than guessed.
 *
 * ══ FALSIFICATION ANCHORS ═════════════════════════════════════════════════
 * Each line names a deliberate source edit and the tests it must turn red. The
 * four marked RUN were actually injected, measured, reverted, and the sources
 * re-verified byte-identical (md5) with the whole matrix re-run green. TWO OF
 * THE FOUR PREDICTIONS WERE WRONG, and the misses are recorded rather than
 * quietly corrected — an anchor that only ever confirms is not an experiment.
 *
 *   A1 (RUN) gs1DigitalLink.ts — decode the path BEFORE splitting it on '/'
 *            (percentDecode(uri.pathname), then split). Predicted P1 only.
 *            MEASURED 92/1: exactly P1. Note P4 (%ZZ) stayed green because the
 *            whole-path decode fails and falls back to the raw pathname, so the
 *            per-segment decode still refuses — i.e. this really is a
 *            structure bug, not a decoding bug.
 *   A2 (RUN) gs1DigitalLink.ts — drop the whole-URI duplicate scan (delete the
 *            `seenAis` loop). Predicted U1-U6. MEASURED 86/7: U1-U6 **plus I2**
 *            — PREDICTION MISS, I2's fail-closed loop includes a duplicated
 *            qualifier. Probed directly with the anchor in place:
 *            `/01/<gtin>/10/L1/10/L2` decoded happily with lot "L2" — the exact
 *            "last one wins" behaviour EPIC-05-AIDC-001B removed from the
 *            element-string parser, reproduced verbatim in the new syntax; and
 *            `/10/L1?10=L2` degraded to the LESS accurate AI_MISPLACED.
 *   A3 (RUN) gs1DigitalLink.ts — accept a misplaced path AI (17)/(11) as if it
 *            were a query attribute. Predicted M1, M2. MEASURED 91/2: exactly
 *            M1 and M2.
 *   A8 (RUN) aidcClassifier.ts — let a refused Digital Link fall through to the
 *            GENERIC_URL branch (`status === 'decoded'` instead of
 *            `!== 'not_digital_link'`). Predicted I2, I3b. MEASURED 92/1 here:
 *            I2 only — PREDICTION MISS on I3b, which was never reachable
 *            (a `tel:` payload never enters the Digital Link branch at all).
 *            The real extra finding is CROSS-SUITE: inventoryAidcClassifier
 *            went 41/1 on its pre-existing U4, so the 001A suite is itself the
 *            backward-compatibility guard for this exact downgrade.
 *   A4       gs1DigitalLink.ts — replace normalizeGtin with a bare
 *            /^\d{8,14}$/ shape test. Expected: G1, G3, G5 and the D1 pin B5.
 *   A5       gs1DigitalLink.ts — scan the WHOLE path for a "01" segment instead
 *            of anchoring at its start. Expected: S7 (the dated blog URL).
 *   A6       gs1DigitalLink.ts — support the alphanumeric alias by mapping
 *            "gtin" to AI (01). Expected: L1 and L2 (the documented-gap pins).
 *   A7       gs1DigitalLink.ts — continue past an unsupported path qualifier
 *            instead of halting. Expected: N2.
 *   A9       gs1DigitalLink.ts — add `await fetch(...)` to "resolve" the URI.
 *            Expected: B4, the no-network tripwire (its own negative control
 *            B4b proves the tripwire is not vacuous).
 */

import assert from 'node:assert/strict';
import { test, section, codeOnly } from './_harness.js';
import { gtinCheckDigit, normalizeGtin, parseGs1ElementString, type Gs1Fields } from '../../../src/services/inventory/gs1.js';
import { parseGs1DigitalLink, type Gs1DigitalLinkResult } from '../../../src/services/inventory/gs1DigitalLink.js';
import { classifyAidcPayload, type AidcClassification } from '../../../src/services/inventory/aidcClassifier.js';






/** The same stripper applied to an inline string — used only by the tripwire negative controls. */
function codeOnlyFrom(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

const REF_YEAR = 2026;

/** Append this repo's OWN mod-10 — never a second implementation (wave decision D1). */
const withCheck = (body: string) => body + String(gtinCheckDigit(body));

/** The exact production Straumann package's GTIN (see the 001B/001C fixtures). */
const GTIN14 = '07630031707048';
const EAN13 = withCheck('400123456789');
/** Same shape and length, one digit off, so only the mod-10 differs. */
const breakCheckDigit = (gtin: string) => gtin.slice(0, -1) + String((Number(gtin.slice(-1)) + 1) % 10);

function decode(raw: string, datePolicy?: 'generic' | 'regulated_healthcare', referenceYear = REF_YEAR): Gs1DigitalLinkResult {
  return parseGs1DigitalLink(raw, { referenceYear, ...(datePolicy ? { datePolicy } : {}) });
}

function decoded(raw: string, datePolicy?: 'generic' | 'regulated_healthcare', referenceYear = REF_YEAR): Gs1Fields {
  const result = decode(raw, datePolicy, referenceYear);
  assert.equal(result.status, 'decoded', `expected a decoded Digital Link, got ${JSON.stringify(result)}`);
  if (result.status !== 'decoded') throw new Error('unreachable');
  return result.fields;
}

function refusal(raw: string, datePolicy?: 'generic' | 'regulated_healthcare') {
  const result = decode(raw, datePolicy);
  assert.equal(result.status, 'refused', `expected a refusal, got ${JSON.stringify(result)}`);
  if (result.status !== 'refused') throw new Error('unreachable');
  return result;
}

function classify(raw: string, options: Parameters<typeof classifyAidcPayload>[1] = {}): AidcClassification {
  return classifyAidcPayload(raw, { referenceYear: REF_YEAR, ...options });
}

const iso = (d: Date | null) => (d === null ? null : d.toISOString().slice(0, 10));

async function main() {
  console.log('\n══ EPIC-05-AIDC-001D — GS1 Digital Link semantic decoder ══');

  // =====================================================================
  section('0. Fixture integrity (a wrong fixture makes every assertion below vacuous)');
  await test('F0. the GTIN fixtures really do carry a valid mod-10, re-derived with this repo\'s own implementation', () => {
    assert.equal(GTIN14, withCheck(GTIN14.slice(0, -1)));
    assert.equal(EAN13, withCheck(EAN13.slice(0, -1)));
    assert.notEqual(normalizeGtin(GTIN14), null);
    assert.equal(normalizeGtin(breakCheckDigit(GTIN14)), null, 'the broken fixture must really be invalid');
  });

  // =====================================================================
  section('1. Scheme and signature — http(s) only, domain-agnostic, anchored at the start of the path');
  await test('S1. https + /01/<gtin> decodes to the canonical GTIN-14', () => {
    assert.equal(decoded(`https://id.gs1.org/01/${GTIN14}`).gtin, GTIN14);
  });
  await test('S2. the SAME payload over http decodes byte-identically — only the scheme differs', () => {
    const secure = decode(`https://id.gs1.org/01/${GTIN14}/10/LOT-A`);
    const plain = decode(`http://id.gs1.org/01/${GTIN14}/10/LOT-A`);
    assert.deepEqual(plain, secure, 'http and https must decode to the same fields');
  });
  await test('S3. a non-http(s) scheme is NOT a Digital Link (ftp:) — no decode, no refusal', () => {
    const r = decode(`ftp://id.gs1.org/01/${GTIN14}`);
    assert.equal(r.status, 'not_digital_link');
    if (r.status === 'not_digital_link') assert.equal(r.reason, 'NON_HTTP_SCHEME');
  });
  await test('S3b. javascript:/file:/tel: payloads are likewise not Digital Links', () => {
    for (const payload of [`javascript:alert(1)`, `file:///01/${GTIN14}`, 'tel:+15551234567']) {
      const r = decode(payload);
      assert.equal(r.status, 'not_digital_link', `${payload} must not decode`);
    }
  });
  await test('S4. a non-URL literal is NOT_A_URL, never a refusal (an ordinary barcode is not a broken Digital Link)', () => {
    const r = decode('ABC-123-LOT');
    assert.equal(r.status, 'not_digital_link');
    if (r.status === 'not_digital_link') assert.equal(r.reason, 'NOT_A_URL');
  });
  await test('S5 (negative control). a marketing URL merely CONTAINING "gs1" is not a Digital Link', () => {
    for (const url of [
      'https://example.com/promo?ref=gs1&campaign=gs1-2026',
      'https://gs1-lookalike.example.com/promo',
      'https://id.gs1.org/about/gs1',
    ]) {
      const r = decode(url);
      assert.equal(r.status, 'not_digital_link', `${url} must not be a Digital Link`);
      if (r.status === 'not_digital_link') assert.equal(r.reason, 'NO_PRIMARY_KEY_PATH');
    }
  });
  await test('S6. domain-agnostic: three different hosts decode the same payload identically (id.gs1.org is NOT required)', () => {
    const hosts = ['id.gs1.org', 'example.com', 'resolver.klinik.example'];
    const results = hosts.map((h) => decoded(`https://${h}/01/${GTIN14}/10/LOT-A`));
    for (const fields of results) assert.deepEqual(fields, results[0]);
    assert.equal(results[0]!.gtin, GTIN14);
  });
  await test('S7 (path-prefix non-goal). an ordinary dated URL whose path merely CONTAINS "/01/" is untouched', () => {
    // The reason the primary key is anchored at the START of the path: scanning
    // for a "01" segment anywhere would read this as a Digital Link whose GTIN
    // is "15". A very common URL shape must not become a refused identifier.
    const r = decode('https://blog.example/2024/01/15/post');
    assert.equal(r.status, 'not_digital_link');
    if (r.status === 'not_digital_link') assert.equal(r.reason, 'NO_PRIMARY_KEY_PATH');
    assert.equal(classify('https://blog.example/2024/01/15/post').kind, 'GENERIC_URL');
  });
  await test('S8. an uppercase scheme still decodes (the URL parser lower-cases it, this module adds no second rule)', () => {
    assert.equal(decoded(`HTTPS://id.gs1.org/01/${GTIN14}`).gtin, GTIN14);
  });
  await test('S9. a trailing slash is tolerated; any OTHER empty path segment is not', () => {
    assert.equal(decoded(`https://id.gs1.org/01/${GTIN14}/10/LOT-A/`).lot, 'LOT-A');
    assert.equal(refusal(`https://id.gs1.org/01/${GTIN14}/10/LOT-A//`).reason, 'MALFORMED_PATH');
  });

  // =====================================================================
  section('2. The decode matrix — GTIN, lot, serial, dates, in both halves of the URI');
  await test('D1. GTIN only', () => {
    assert.deepEqual(decoded(`https://id.gs1.org/01/${GTIN14}`), {
      gtin: GTIN14, lot: null, manufactureDate: null, expiryDate: null, serial: null,
    });
  });
  await test('D2. GTIN + lot (AI (10) as a path key qualifier)', () => {
    const f = decoded(`https://id.gs1.org/01/${GTIN14}/10/MFGP2`);
    assert.equal(f.gtin, GTIN14);
    assert.equal(f.lot, 'MFGP2');
    assert.equal(f.serial, null);
  });
  await test('D3. GTIN + serial (AI (21) as a path key qualifier)', () => {
    const f = decoded(`https://id.gs1.org/01/${GTIN14}/21/SN-0001`);
    assert.equal(f.serial, 'SN-0001');
    assert.equal(f.lot, null);
  });
  await test('D4. GTIN + lot + serial together (GS1 permits both on one item)', () => {
    const f = decoded(`https://id.gs1.org/01/${GTIN14}/10/MFGP2/21/SN-0001`);
    assert.equal(f.lot, 'MFGP2');
    assert.equal(f.serial, 'SN-0001');
  });
  await test('D5. qualifier ORDER is not enforced — /21/.../10/... decodes to the same fields (documented divergence)', () => {
    const canonical = decoded(`https://id.gs1.org/01/${GTIN14}/10/MFGP2/21/SN-0001`);
    const reversed = decoded(`https://id.gs1.org/01/${GTIN14}/21/SN-0001/10/MFGP2`);
    assert.deepEqual(reversed, canonical);
  });
  await test('D6. GTIN + lot in the path + AI (17) expiry in the query — the canonical healthcare Digital Link', () => {
    const f = decoded(`https://id.gs1.org/01/${GTIN14}/10/MFGP2?17=300323`, 'regulated_healthcare');
    assert.equal(f.gtin, GTIN14);
    assert.equal(f.lot, 'MFGP2');
    assert.equal(iso(f.expiryDate), '2030-03-23');
  });
  await test('D7. AI (11) production date and AI (17) expiry together in the query', () => {
    const f = decoded(`https://id.gs1.org/01/${GTIN14}?11=250324&17=300323`, 'regulated_healthcare');
    assert.equal(iso(f.manufactureDate), '2025-03-24');
    assert.equal(iso(f.expiryDate), '2030-03-23');
  });
  await test('D8. a GTIN-13 in the path is canonicalized to GTIN-14 by gs1.ts#normalizeGtin, not padded here', () => {
    assert.equal(decoded(`https://example.com/01/${EAN13}`).gtin, `0${EAN13}`);
  });
  await test('D9. a clean decode reports NO unsupported AIs', () => {
    const r = decode(`https://id.gs1.org/01/${GTIN14}/10/MFGP2?17=300323`);
    if (r.status !== 'decoded') return assert.fail('expected decoded');
    assert.deepEqual([...r.unsupportedAis], []);
  });

  // =====================================================================
  section('3. The GTIN check digit is a REFUSAL, never a half-decoded identity');
  await test('G1. an invalid check digit refuses the whole URI (PRIMARY_KEY_NOT_A_GTIN)', () => {
    const r = refusal(`https://id.gs1.org/01/${breakCheckDigit(GTIN14)}/10/MFGP2?17=300323`);
    assert.equal(r.reason, 'PRIMARY_KEY_NOT_A_GTIN');
    assert.equal(r.ai, '01');
    assert.equal(r.location, 'path');
  });
  await test('G2. a refusal carries NO fields at all — not even the lot and expiry that were syntactically fine', () => {
    const r = refusal(`https://id.gs1.org/01/${breakCheckDigit(GTIN14)}/10/MFGP2?17=300323`);
    assert.equal('fields' in r, false, 'a refused Digital Link must not hand back a partial identity');
  });
  await test('G3. a non-numeric primary key refuses (it does NOT fall through to "just a URL")', () => {
    assert.equal(refusal('https://id.gs1.org/01/ABCDEF').reason, 'PRIMARY_KEY_NOT_A_GTIN');
  });
  await test('G4. an 11-digit numeric is not a GTIN length and refuses', () => {
    assert.equal(refusal('https://id.gs1.org/01/01234567890').reason, 'PRIMARY_KEY_NOT_A_GTIN');
  });
  await test('G5. every GTIN length the repo accepts (8/12/13/14) decodes here too — no second length rule', () => {
    for (const body of ['4006381', '03600029145', '400123456789', '0401234567890']) {
      const gtin = withCheck(body);
      assert.equal(decoded(`https://example.com/01/${gtin}`).gtin, normalizeGtin(gtin));
    }
  });

  // =====================================================================
  section('4. Percent-decoding — split FIRST, decode SECOND');
  await test('P1. a lot containing an encoded slash (%2F) decodes to ONE lot, not two path segments', () => {
    // The order proof: decoding before splitting would turn "AB%2FCD" into the
    // segments "AB" and "CD" and silently restructure the URI.
    assert.equal(decoded(`https://id.gs1.org/01/${GTIN14}/10/AB%2FCD`).lot, 'AB/CD');
  });
  await test('P2. an encoded space in a lot decodes', () => {
    assert.equal(decoded(`https://id.gs1.org/01/${GTIN14}/10/LOT%20A`).lot, 'LOT A');
  });
  await test('P3. query VALUES are percent-decoded too', () => {
    // "%33%30%30%33%32%33" is "300323".
    const f = decoded(`https://id.gs1.org/01/${GTIN14}?17=%33%30%30%33%32%33`, 'regulated_healthcare');
    assert.equal(iso(f.expiryDate), '2030-03-23');
  });
  await test('P4. an undecodable percent-escape refuses rather than throwing', () => {
    const r = refusal(`https://id.gs1.org/01/${GTIN14}/10/A%ZZB`);
    assert.equal(r.reason, 'PERCENT_DECODE_FAILED');
  });
  await test('P5. a lot that decodes to nothing but whitespace is FIELD_EMPTY (gs1.ts\'s own 001B rule)', () => {
    const r = refusal(`https://id.gs1.org/01/${GTIN14}/10/%20%20%20`);
    assert.equal(r.reason, 'FIELD_EMPTY');
    assert.equal(r.ai, '10');
  });
  await test('P6. "+" in a path segment stays a literal plus (a member of the GS1 character set 82), never a space', () => {
    assert.equal(decoded(`https://id.gs1.org/01/${GTIN14}/10/A+B`).lot, 'A+B');
  });
  await test('P7 (source pin for the query half of P6). the query is tokenized by hand, NOT through URLSearchParams', () => {
    // URLSearchParams applies application/x-www-form-urlencoded semantics, in
    // which "+" means space. A scanned package is not an HTML form, and a lot
    // number may legitimately contain "+", so that convention must not be
    // applied to a GS1 value. Pinned as source because no SUPPORTED query AI
    // (11/17 are six digits) can carry a "+" to observe it through.
    const code = codeOnly('../services/inventory/gs1DigitalLink.ts');
    assert.doesNotMatch(code, /URLSearchParams|\.searchParams\b/, 'form-encoding semantics must not decide a GS1 value');
    assert.ok(code.includes('decodeURIComponent'), 'the module must still percent-decode');
  });

  // =====================================================================
  section('5. Malformed structure fails closed');
  await test('T1. a qualifier key with no value (odd path run) is MALFORMED_PATH', () => {
    assert.equal(refusal(`https://id.gs1.org/01/${GTIN14}/10`).reason, 'MALFORMED_PATH');
  });
  await test('T2. a bare "/01/" with no value is MALFORMED_PATH, not a decode', () => {
    assert.equal(refusal('https://id.gs1.org/01/').reason, 'MALFORMED_PATH');
  });
  await test('T3. a lot longer than the GS1 maximum is FIELD_TOO_LONG (limit read from gs1.ts, not retyped)', () => {
    const r = refusal(`https://id.gs1.org/01/${GTIN14}/10/${'L'.repeat(21)}`);
    assert.equal(r.reason, 'FIELD_TOO_LONG');
    assert.equal(r.ai, '10');
    // ...and exactly at the limit it is fine, which is what makes the bound real.
    assert.equal(decoded(`https://id.gs1.org/01/${GTIN14}/10/${'L'.repeat(20)}`).lot, 'L'.repeat(20));
  });
  await test('T4. an AI-shaped query key with no "=value" is MALFORMED_QUERY', () => {
    const r = refusal(`https://id.gs1.org/01/${GTIN14}?17`);
    assert.equal(r.reason, 'MALFORMED_QUERY');
    assert.equal(r.location, 'query');
  });
  await test('T5. a NON-AI query parameter with no value is simply ignored (it is not an identifier claim)', () => {
    assert.equal(decoded(`https://id.gs1.org/01/${GTIN14}?debug`).gtin, GTIN14);
  });
  await test('T6. ordinary web query parameters (linkType, utm_*) are ignored, not refused and not reported', () => {
    const r = decode(`https://id.gs1.org/01/${GTIN14}/10/MFGP2?linkType=gs1%3Apip&utm_source=qr&17=300323`, 'regulated_healthcare');
    if (r.status !== 'decoded') return assert.fail(`expected decoded, got ${JSON.stringify(r)}`);
    assert.equal(r.fields.lot, 'MFGP2');
    assert.equal(iso(r.fields.expiryDate), '2030-03-23');
    assert.deepEqual([...r.unsupportedAis], [], 'a non-AI parameter is not an "unsupported AI"');
  });
  await test('T7. an empty query token (a trailing "&") is skipped, not refused', () => {
    assert.equal(iso(decoded(`https://id.gs1.org/01/${GTIN14}?17=300323&`, 'regulated_healthcare').expiryDate), '2030-03-23');
  });

  // =====================================================================
  section('6. Duplicate AIs fail closed — path, query, AND across the two (001B\'s decision, applied here)');
  await test('U1. a repeated path qualifier /10/L1/10/L2 is DUPLICATE_AI — the second does not silently win', () => {
    const r = refusal(`https://id.gs1.org/01/${GTIN14}/10/L1/10/L2`);
    assert.equal(r.reason, 'DUPLICATE_AI');
    assert.equal(r.ai, '10');
    assert.equal(r.location, 'path');
  });
  await test('U2. a repeat is refused EVEN WHEN THE TWO VALUES ARE IDENTICAL (agreement is not evidence of a sound URI)', () => {
    assert.equal(refusal(`https://id.gs1.org/01/${GTIN14}/10/L1/10/L1`).reason, 'DUPLICATE_AI');
  });
  await test('U3. a repeated query attribute ?17=&17= is DUPLICATE_AI', () => {
    const r = refusal(`https://id.gs1.org/01/${GTIN14}?17=300323&17=300324`);
    assert.equal(r.reason, 'DUPLICATE_AI');
    assert.equal(r.location, 'query');
  });
  await test('U4 (THE DECISION). the SAME AI in BOTH the path and the query IS a duplicate — refused, values agreeing or not', () => {
    const conflicting = refusal(`https://id.gs1.org/01/${GTIN14}/10/L1?10=L2`);
    assert.equal(conflicting.reason, 'DUPLICATE_AI');
    assert.equal(conflicting.ai, '10');
    assert.equal(conflicting.location, 'query', 'the SECOND occurrence is what is reported');
    const agreeing = refusal(`https://id.gs1.org/01/${GTIN14}/10/L1?10=L1`);
    assert.equal(agreeing.reason, 'DUPLICATE_AI');
  });
  await test('U5. the primary key restated in the query is a duplicate too', () => {
    assert.equal(refusal(`https://id.gs1.org/01/${GTIN14}?01=${GTIN14}`).reason, 'DUPLICATE_AI');
  });
  await test('U6. the duplicate scan runs BEFORE placement and value rules, so the refusal does not depend on reading order', () => {
    // Both halves are ALSO misplaced (10 in the query) and one value is a broken
    // lot; DUPLICATE_AI must still be the reported reason.
    assert.equal(refusal(`https://id.gs1.org/01/${GTIN14}/10/L1?10=`).reason, 'DUPLICATE_AI');
  });

  // =====================================================================
  section('7. Placement — a key qualifier belongs in the path, a data attribute in the query');
  await test('M1. AI (17) in the PATH is AI_MISPLACED, an explicit refusal rather than a silent drop', () => {
    const r = refusal(`https://id.gs1.org/01/${GTIN14}/17/300323`);
    assert.equal(r.reason, 'AI_MISPLACED');
    assert.equal(r.ai, '17');
    assert.equal(r.location, 'path');
  });
  await test('M2. AI (11) in the PATH is AI_MISPLACED', () => {
    assert.equal(refusal(`https://id.gs1.org/01/${GTIN14}/11/250324`).reason, 'AI_MISPLACED');
  });
  await test('M3. AI (10) in the QUERY is AI_MISPLACED', () => {
    const r = refusal(`https://id.gs1.org/01/${GTIN14}?10=MFGP2`);
    assert.equal(r.reason, 'AI_MISPLACED');
    assert.equal(r.location, 'query');
  });
  await test('M4. AI (21) in the QUERY is AI_MISPLACED', () => {
    assert.equal(refusal(`https://id.gs1.org/01/${GTIN14}?21=SN-0001`).reason, 'AI_MISPLACED');
  });
  await test('M5. a misplaced AI never silently populates the field it names', () => {
    const r = decode(`https://id.gs1.org/01/${GTIN14}?10=MFGP2`);
    assert.equal(r.status, 'refused');
    assert.equal('fields' in r, false);
  });

  // =====================================================================
  section('8. Unsupported AIs are REPORTED, never silently dropped');
  await test('N1. an unsupported path key qualifier (22 CPV) is reported and the GTIN still decodes', () => {
    const r = decode(`https://id.gs1.org/01/${GTIN14}/22/VARIANT-A`);
    if (r.status !== 'decoded') return assert.fail(`expected decoded, got ${JSON.stringify(r)}`);
    assert.equal(r.fields.gtin, GTIN14);
    assert.deepEqual([...r.unsupportedAis], ['22']);
  });
  await test('N2. an unsupported path qualifier HALTS path consumption — a lot AFTER it is not decoded', () => {
    // Deliberate: a key qualifier is part of the item's identity, so decoding
    // past one we do not understand would hang a lot off an identity we only
    // partly read. This is NOT a mis-slicing risk (path segments are
    // self-delimiting); it is a meaning decision, and it mirrors gs1.ts.
    const r = decode(`https://id.gs1.org/01/${GTIN14}/22/VARIANT-A/10/MFGP2`);
    if (r.status !== 'decoded') return assert.fail(`expected decoded, got ${JSON.stringify(r)}`);
    assert.equal(r.fields.lot, null, 'the lot after an unsupported qualifier must NOT be decoded');
    assert.deepEqual([...r.unsupportedAis], ['22']);
  });
  await test('N3. an unsupported QUERY attribute (3103 net weight) is reported and skipped, never halting', () => {
    const r = decode(`https://id.gs1.org/01/${GTIN14}?3103=000189&17=300323`, 'regulated_healthcare');
    if (r.status !== 'decoded') return assert.fail(`expected decoded, got ${JSON.stringify(r)}`);
    assert.equal(iso(r.fields.expiryDate), '2030-03-23', 'a later supported attribute must still decode');
    assert.deepEqual([...r.unsupportedAis], ['3103']);
  });
  await test('N4. another primary key (00 SSCC, 8006 ITIP) is not a Digital Link here at all — ownership, not syntax', () => {
    for (const url of ['https://id.gs1.org/00/106141411234567890', 'https://id.gs1.org/8006/0123456789012312']) {
      assert.equal(decode(url).status, 'not_digital_link');
    }
  });

  // =====================================================================
  section('9. Dates are gs1.ts\'s — same century window, same DD=00 rulebook, same refusal vocabulary');
  await test('E1. an invalid month reports gs1.ts\'s own DATE_INVALID_MONTH', () => {
    const r = refusal(`https://id.gs1.org/01/${GTIN14}?17=261301`);
    assert.equal(r.reason, 'DATE_INVALID_MONTH');
    assert.equal(r.ai, '17');
  });
  await test('E2. a non-six-digit date value reports DATE_LENGTH; a non-numeric one DATE_NON_NUMERIC', () => {
    assert.equal(refusal(`https://id.gs1.org/01/${GTIN14}?17=2612`).reason, 'DATE_LENGTH');
    assert.equal(refusal(`https://id.gs1.org/01/${GTIN14}?17=26AB31`).reason, 'DATE_NON_NUMERIC');
    assert.equal(refusal(`https://id.gs1.org/01/${GTIN14}?17=`).reason, 'DATE_LENGTH');
  });
  await test('E3. DD=00 follows the CALLER\'S declared policy, exactly as it does for an element string', () => {
    assert.equal(iso(decoded(`https://id.gs1.org/01/${GTIN14}?17=250100`, 'generic').expiryDate), '2025-01-31');
    assert.equal(refusal(`https://id.gs1.org/01/${GTIN14}?17=250100`, 'regulated_healthcare').reason, 'DATE_DAY_UNSPECIFIED');
  });
  await test('E4. the century comes from the INJECTED referenceYear — this module reads no clock', () => {
    // GS1's moving 49-past/50-future window: with referenceYear 2026, YY=77 is
    // 1977; with referenceYear 2030 it is 2077. Same six digits, same function.
    assert.equal(iso(decoded(`https://id.gs1.org/01/${GTIN14}?17=770101`, 'generic', 2026).expiryDate), '1977-01-01');
    assert.equal(iso(decoded(`https://id.gs1.org/01/${GTIN14}?17=770101`, 'generic', 2030).expiryDate), '2077-01-01');
  });
  await test('E5. an out-of-range day is DATE_INVALID_DAY under both policies', () => {
    assert.equal(refusal(`https://id.gs1.org/01/${GTIN14}?17=250132`, 'generic').reason, 'DATE_INVALID_DAY');
    assert.equal(refusal(`https://id.gs1.org/01/${GTIN14}?17=250132`, 'regulated_healthcare').reason, 'DATE_INVALID_DAY');
  });

  // =====================================================================
  section('10. Canonical mapping — one Gs1Fields shape, shared with the element-string path');
  await test('C1. a decode returns exactly the five canonical Gs1Fields keys, nothing invented alongside them', () => {
    const f = decoded(`https://id.gs1.org/01/${GTIN14}/10/MFGP2/21/SN-1?17=300323`, 'regulated_healthcare');
    assert.deepEqual(Object.keys(f).sort(), ['expiryDate', 'gtin', 'lot', 'manufactureDate', 'serial']);
  });
  await test('C2 (CROSS-SYNTAX EQUIVALENCE). the same package as an element string and as a Digital Link yields IDENTICAL fields', () => {
    // The strongest available proof that this is one identity model and not a
    // parallel one: two completely different carriers, one Gs1Fields.
    const elementString = parseGs1ElementString(`01${GTIN14}112503241730032310MFGP2`, {
      referenceYear: REF_YEAR,
      datePolicy: 'regulated_healthcare',
    });
    assert.equal(elementString.status, 'parsed');
    if (elementString.status !== 'parsed') return assert.fail('fixture regression');
    const digitalLink = decoded(
      `https://id.gs1.org/01/${GTIN14}/10/MFGP2?11=250324&17=300323`,
      'regulated_healthcare',
    );
    assert.deepEqual(digitalLink, elementString.fields);
  });
  await test('C3. a decoded lot is stored byte-for-byte, exactly as the element-string path stores its slice', () => {
    assert.equal(decoded(`https://id.gs1.org/01/${GTIN14}/10/L1%20`).lot, 'L1 ', 'a trailing space is part of the printed lot');
  });

  // =====================================================================
  section('11. Classifier integration — additive, fail-closed, backward compatible');
  await test('I1. a decoded Digital Link classifies GS1_DIGITAL_LINK_CANDIDATE and carries the decode', () => {
    const c = classify(`https://id.gs1.org/01/${GTIN14}/10/MFGP2?17=300323`, { datePolicy: 'regulated_healthcare' });
    assert.equal(c.kind, 'GS1_DIGITAL_LINK_CANDIDATE');
    if (c.kind !== 'GS1_DIGITAL_LINK_CANDIDATE') return;
    assert.equal(c.candidateGtin, GTIN14, 'the pre-001D field keeps its meaning and its value');
    assert.equal(c.digitalLink.status, 'decoded');
    if (c.digitalLink.status === 'decoded') {
      assert.equal(c.digitalLink.fields.lot, 'MFGP2');
      assert.equal(iso(c.digitalLink.fields.expiryDate), '2030-03-23');
    }
  });
  await test('I2 (FAIL CLOSED). a Digital Link that fails validation is NOT downgraded to GENERIC_URL or PLAIN_GTIN', () => {
    for (const payload of [
      `https://id.gs1.org/01/${breakCheckDigit(GTIN14)}`,
      `https://id.gs1.org/01/${GTIN14}/10/L1/10/L2`,
      `https://id.gs1.org/01/${GTIN14}?10=MFGP2`,
      'https://id.gs1.org/01/ABCDEF',
      `https://id.gs1.org/01/${GTIN14}?17=261301`,
    ]) {
      const c = classify(payload);
      assert.equal(c.kind, 'GS1_DIGITAL_LINK_CANDIDATE', `${payload} must stay on the Digital Link branch`);
      if (c.kind !== 'GS1_DIGITAL_LINK_CANDIDATE') continue;
      assert.equal(c.candidateGtin, null, 'a refused URI must not hand back a GTIN it could not stand behind');
      assert.equal(c.digitalLink.status, 'refused');
    }
  });
  await test('I3. the pre-001D negative controls are unchanged — an ordinary URL is still GENERIC_URL', () => {
    assert.equal(classify('https://example.com/promo?ref=gs1&campaign=gs1-2026').kind, 'GENERIC_URL');
    assert.equal(classify('https://gs1-lookalike.example.com/promo').kind, 'GENERIC_URL');
  });
  await test('I3b. a tel:/mailto: payload is neither a Digital Link nor a GENERIC_URL (pre-001D behaviour, kept)', () => {
    const c = classify('tel:+15551234567');
    assert.notEqual(c.kind, 'GENERIC_URL');
    assert.notEqual(c.kind, 'GS1_DIGITAL_LINK_CANDIDATE');
  });
  await test('I4. the classification still carries its ONE GS1 element-string probe (NO DOUBLE GS1 PARSE)', () => {
    const c = classify(`https://id.gs1.org/01/${GTIN14}/10/MFGP2`);
    assert.equal(c.gs1Probe.status, 'not_gs1', 'a URL is not an element string, and the probe still says so');
  });
  await test('I5. the classifier and the decoder agree on the GTIN — there is exactly one answer per payload', () => {
    const payload = `https://example.com/01/${EAN13}/21/SN-9`;
    const c = classify(payload);
    if (c.kind !== 'GS1_DIGITAL_LINK_CANDIDATE') return assert.fail('expected a Digital Link');
    assert.equal(c.candidateGtin, decoded(payload).gtin);
  });
  await test('I6. the classifier still classifies a GS1 element string and a plain GTIN exactly as before', () => {
    assert.equal(classify('0107630031707048112503241730032310MFGP2').kind, 'GS1_ELEMENT_STRING');
    assert.equal(classify(EAN13).kind, 'PLAIN_GTIN');
    assert.equal(classify('+A999123457').kind, 'HIBC_CANDIDATE');
    assert.equal(classify('ABC-123-LOT').kind, 'GENERIC_LITERAL');
  });

  // =====================================================================
  section('12. The alphanumeric alias was NOT guessed — a documented gap, pinned so it cannot appear silently');
  await test('L1. /gtin/<gtin> is NOT a Digital Link here and degrades exactly as it did before 001D', () => {
    // A short-name table (gtin=01, lot=10, ser=21) exists in the Digital Link
    // literature, but this task could not establish offline whether it is
    // normative in the current standard or deprecated in favour of the numeric
    // form. Supporting it would mean accepting an identity claim on a
    // recollection, so it is refused as a GAP rather than guessed. Nothing is
    // lost relative to the pre-001D behaviour: it was GENERIC_URL then too.
    const r = decode(`https://id.gs1.org/gtin/${GTIN14}`);
    assert.equal(r.status, 'not_digital_link');
    if (r.status === 'not_digital_link') assert.equal(r.reason, 'NO_PRIMARY_KEY_PATH');
    assert.equal(classify(`https://id.gs1.org/gtin/${GTIN14}`).kind, 'GENERIC_URL');
    assert.equal(decode(`https://id.gs1.org/gtin/${GTIN14}/lot/MFGP2`).status, 'not_digital_link');
  });
  await test('L2 (source pin). no alphanumeric alias table appeared in the decoder\'s executable code', () => {
    const code = codeOnly('../services/inventory/gs1DigitalLink.ts');
    for (const alias of ['gtin', 'lot', 'ser', 'cpv', 'sscc', 'itip', 'gmn']) {
      assert.doesNotMatch(
        code,
        new RegExp(`['"]${alias}['"]`),
        `the alias "${alias}" appeared as a string literal — a short-name mapping must not be added without a spec reading`,
      );
    }
  });
  await test('L3. a compressed Digital Link (base64url payload, no /01/ path) is not decoded and not guessed at', () => {
    assert.equal(decode('https://id.gs1.org/AQnYlpqDdIxxLu8').status, 'not_digital_link');
  });

  // =====================================================================
  section('13. Purity, tenant blindness, and the no-network tripwire (wave decisions D1/D2)');
  await test('B1. the same payload with no clinic input decodes byte-identically every time', () => {
    // "The same URL in two clinics" cannot be expressed here: this module is
    // pure and takes no clinic parameter at all, so it is asserted at the level
    // that actually exists. Per-clinic GTIN uniqueness and cross-tenant
    // isolation stay proven by the DB suites that can see a tenant
    // (inventoryGs1UdiRecognitionDb, inventoryTenantIsolation).
    const payload = `https://id.gs1.org/01/${GTIN14}/10/MFGP2?17=300323`;
    assert.deepEqual(decode(payload, 'regulated_healthcare'), decode(payload, 'regulated_healthcare'));
    assert.deepEqual(classify(payload), classify(payload));
  });
  await test('B2. parseGs1DigitalLink takes a payload and options — and nothing that could be a tenant', () => {
    assert.equal(parseGs1DigitalLink.length, 2, 'the decoder gained a parameter — check it is not a tenant');
  });
  await test('B3. the decoder knows nothing about tenancy or the database (source pin)', () => {
    const code = codeOnly('../services/inventory/gs1DigitalLink.ts');
    assert.doesNotMatch(code, /siteId/, 'the decoder must be tenant-blind');
    assert.doesNotMatch(code, /['"]@prisma\/client['"]|from ['"]\.\.\/\.\.\/db\.js['"]|\bprisma\b/, 'the decoder must not reach the database');
    assert.doesNotMatch(code, /node:fs|process\.env/, 'the decoder must perform no filesystem or environment I/O');
    assert.doesNotMatch(code, /\bnew Date\b|Date\.now\(/, 'the decoder must read no clock — referenceYear is injected');
    assert.doesNotMatch(code, /\bthrow\b/, 'the decoder must never throw');
  });
  await test('B4 (NO-NETWORK SOURCE TRIPWIRE). a Digital Link is a URL, and this module RESOLVES NOTHING', () => {
    const code = codeOnly('../services/inventory/gs1DigitalLink.ts');
    const forbidden: Array<[string, RegExp]> = [
      ['fetch()', /\bfetch\s*\(/],
      ['XMLHttpRequest', /XMLHttpRequest/],
      ['node:http / node:https import', /from\s+['"](?:node:)?https?['"]|require\(\s*['"](?:node:)?https?['"]\s*\)/],
      ['node:net / node:tls / node:dns import', /from\s+['"]node:(?:net|tls|dns)['"]/],
      ['an http client dependency', /\baxios\b|node-fetch|\bundici\b|\bsuperagent\b|\bgot\b/],
      ['an async boundary a request would need', /\basync\b|\bawait\b/],
    ];
    for (const [label, pattern] of forbidden) {
      assert.doesNotMatch(code, pattern, `gs1DigitalLink.ts contains ${label} — a Digital Link decoder must PARSE the URI, never dereference it`);
    }
    // Not vacuous: the file really was read and really does contain the decode.
    assert.ok(code.includes('parseGs1DigitalLink'), 'the decoder source was not actually read');
    assert.ok(code.includes('new URL('), 'the decoder no longer parses the URI locally');
  });
  await test('B4b (negative control for B4). the tripwire bites on a real resolver call', () => {
    const synthetic = codeOnlyFrom("const meta = await fetch(uri.toString()); // resolve the Digital Link\n");
    assert.match(synthetic, /\bfetch\s*\(/, 'the no-network scan does not catch a real fetch — the guard is vacuous');
    const clean = codeOnlyFrom('/* NO NETWORK: this module never calls fetch() and imports no http client */\nconst u = new URL(raw);\n');
    assert.doesNotMatch(clean, /\bfetch\s*\(/, 'the comment stripper leaked prose into the scan');
  });
  await test('B5 (D1). the decoder owns NO check digit, NO century window and NO date parser of its own', () => {
    const code = codeOnly('../services/inventory/gs1DigitalLink.ts');
    assert.ok(code.includes('normalizeGtin'), 'the decoder must delegate GTIN validation to gs1.ts');
    assert.ok(code.includes('parseGs1Date'), 'the decoder must delegate date semantics to gs1.ts');
    assert.ok(code.includes('GS1_VARIABLE_LENGTH_AI_MAX_LENGTHS'), 'the lot/serial limit must come from gs1.ts, not be retyped');
    assert.doesNotMatch(code, /\bgtinCheckDigit\s*\(/, 'the decoder must not compute a check digit, even via the shared helper');
    assert.doesNotMatch(code, /%\s*10\b/, 'a mod-10 appeared in the decoder — there must be exactly ONE (gs1.ts)');
    assert.doesNotMatch(code, /\bgs1CenturyYear\s*\(/, 'the century window has exactly one implementation, inside gs1.ts');
    assert.doesNotMatch(code, /\bpadStart\s*\(\s*14/, 'GTIN canonicalization belongs to normalizeGtin alone');
  });
  await test('B6. the classifier still delegates rather than re-implementing the Digital Link syntax', () => {
    const code = codeOnly('../services/inventory/aidcClassifier.ts');
    assert.ok(code.includes('parseGs1DigitalLink'), 'the classifier must delegate to the decoder');
    assert.doesNotMatch(code, /\/\^\\\/01\\\//, 'a Digital Link path regex reappeared in the classifier');
  });

  // =====================================================================
  section('14. Adversarial safety — no input may throw');
  const adversarial: Array<[string, string]> = [
    ['a 50k-char Digital Link path', `https://id.gs1.org/01/${GTIN14}/10/${'L'.repeat(50000)}`],
    ['a 50k-char query', `https://id.gs1.org/01/${GTIN14}?17=${'9'.repeat(50000)}`],
    ['deeply repeated qualifiers', `https://id.gs1.org/01/${GTIN14}${'/10/L'.repeat(500)}`],
    ['control characters in a lot', `https://id.gs1.org/01/${GTIN14}/10/%01%02%03`],
    ['a lone percent sign', `https://id.gs1.org/01/${GTIN14}/10/%`],
    ['unicode in the host and path', 'https://diş.example/01/İSTANBUL'],
    ['an empty string', ''],
    ['a bare scheme', 'https://'],
    ['a userinfo/port URL', `https://user:pw@id.gs1.org:8443/01/${GTIN14}`],
    ['a fragment after the path', `https://id.gs1.org/01/${GTIN14}#frag`],
    ['a protocol-relative reference', `//id.gs1.org/01/${GTIN14}`],
  ];
  for (const [label, input] of adversarial) {
    await test(`F. ${label} does not throw and returns a well-formed result`, () => {
      const r = decode(input);
      assert.ok(typeof r.status === 'string' && r.status.length > 0);
      assert.ok(typeof classify(input).kind === 'string');
    });
  }
  await test('F. a 50k-char payload decodes in well under a second (no catastrophic backtracking)', () => {
    const start = Date.now();
    decode(`https://id.gs1.org/01/${GTIN14}/10/${'L'.repeat(50000)}`);
    assert.ok(Date.now() - start < 500, 'decoding a 50k-char input must stay near-linear');
  });
  await test('F. a userinfo/port URL still decodes on its path — the authority is irrelevant to the syntax', () => {
    assert.equal(decoded(`https://user:pw@id.gs1.org:8443/01/${GTIN14}`).gtin, GTIN14);
  });
  await test('F. a fragment is not part of the decode and does not break it', () => {
    assert.equal(decoded(`https://id.gs1.org/01/${GTIN14}/10/MFGP2#frag`).lot, 'MFGP2');
  });
}

await main();
