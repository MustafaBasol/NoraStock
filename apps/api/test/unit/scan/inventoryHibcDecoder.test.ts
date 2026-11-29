// Ported from NoraMedi server/src/tests/inventoryHibcDecoder.test.ts @35fe2b53 — tsx+node:assert script converted to vitest (assertions unchanged).
/**
 * inventoryHibcDecoder.test.ts — EPIC-05-AIDC-001E (base) / R1 (secondary
 * dates).
 *
 * Run with: cd server && npx tsx src/tests/inventoryHibcDecoder.test.ts
 * Wired to:  npm run test:inventory-hibc-decoder
 *            (member of server:test:non-disposable — CI Layer 2, and of the
 *            `test` aggregate; a suite that exists only as a file never runs)
 *
 * The basename contains "inventory" ON PURPOSE: scripts/ci-classify routes a
 * new server/src/tests file into the BACKEND_INVENTORY lane only when it does.
 *
 * Covers services/inventory/hibc.ts (the new pure decoder) and the classifier
 * branch that delegates to it. Read hibc.ts's header first — in particular THE
 * BLOCKER (an HIBC LIC+PCN is not a GTIN and this repo has no non-GTIN
 * product-identifier column, so no GTIN is ever invented for one), and the
 * failure-mode rule that decided what was implemented and what was refused:
 * a rule whose worst case is REFUSING a valid package is implemented and fails
 * closed; a rule whose worst case is PRODUCING A WRONG VALUE is not implemented
 * at any confidence short of independently corroborated evidence.
 *
 * THE HARDEST TESTS HERE ARE THE ONES THAT PIN AN ABSENCE. X1-X6 pin that no
 * GTIN is minted; N1-N7 pin that no MANUFACTURE date, no quantity and no
 * check-character arithmetic exists in the source (narrowed in R1 — the
 * decoder now DOES decode an EXPIRY date, on new evidence; see hibc.ts's
 * header for the citation trail). Those exist because the dangerous next
 * commit is not a wrong branch — it is a helpful one.
 *
 * ══ FALSIFICATION ANCHORS ═════════════════════════════════════════════════
 * Each line names a deliberate source edit and the tests it must turn red. The
 * three marked RUN were actually injected, measured, reverted, and the sources
 * re-verified byte-identical (md5) with the whole matrix re-run green. The
 * MEASURED column is what happened, including where it disagreed with the
 * prediction — an anchor that only ever confirms is not an experiment.
 *
 *   A1 (RUN, base 001E — SUPERSEDED BY R1, kept as history) hibc.ts — delete
 *            the `$$` date-family refusal, so a dated secondary falls through
 *            to the `$` lot branch. Predicted Y7, Y8.
 *            MEASURED 101/6: Y7, Y8, Y9 **plus R1, R3 and I6** — PREDICTION
 *            MISS (three fail-closed inventories also cover this rule). Probed
 *            directly with the anchor in place, and this is the finding that
 *            justified the ORIGINAL blanket refusal: `+A123PCN1/$$3231231LOT1X`
 *            decoded HAPPILY with lot `"$3231231LOT1"` — an expiry date
 *            silently glued onto the front of a lot number — and
 *            `+A123PCN1/$$+3231231SER1X` decoded with lot `"$+3231231SER1"`,
 *            i.e. a SERIAL number reported as a LOT. Exactly the category-(ii)
 *            "produces a wrong value" failure hibc.ts's header says a GUESSED
 *            date rule would cause. R1 does not repeat that mistake: it
 *            replaces the blanket refusal with an EVIDENCED grammar (see
 *            hibc.ts's EPIC-05-AIDC-001E-R1 UPDATE) that reads the SAME
 *            `+A123PCN1/$$3231231LOT1X` fixture correctly (lot `"LOT1"`,
 *            expiry 2023-12-31 — see test Y7-R1), so A1's finding is now
 *            historical evidence for WHY the grammar matters, not a live
 *            anchor — re-running A1 today (deleting a refusal that no longer
 *            exists in that shape) would not reproduce the 2026 measurement.
 *   A1-R1    hibc.ts — delete the hour-bearing-format refusal (drop the
 *            `HIBC_UNSUPPORTED_DATE_FLAGS` check), so `$$4`/`$$6`/`$$+4`/`$$+6`
 *            fall through to the ordinary date/lot decode with the two hour
 *            digits silently folded into the date or the lot. Expected: D5,
 *            R3 (a declared reason stops being exercised).
 *   A2 (RUN) hibc.ts — delete the character-set membership loop. Predicted
 *            C1-C5.
 *            MEASURED 98/9: C1-C5 **plus C7, R1, R3 and I6** — PREDICTION
 *            MISS. C7 is the interesting one: without the loop, `+ABCDx` is
 *            refused as PRIMARY_TRUNCATED instead of CHARSET_INVALID, so the
 *            ordering claim (character set first, positional rules second) is
 *            genuinely load-bearing and not decoration.
 *   A3 (RUN) aidcClassifier.ts — let a REFUSED HIBC message fall through
 *            (`status === 'decoded'` instead of `!== 'not_hibc'`). Predicted
 *            I5, I6, I7.
 *            MEASURED 103/4: I5, I6, I7 **plus I4** — PREDICTION MISS.
 *            The more important measurement is the CROSS-SUITE one, and it went
 *            the OPPOSITE way to EPIC-05-AIDC-001D's equivalent anchor:
 *            inventoryAidcClassifier stayed **42/0**. The 001A suite is NOT a
 *            backward-compatibility guard for this downgrade, because its only
 *            HIBC fixture ('+A99912345D') DECODES and so never exercises the
 *            refusal path. Nothing outside this new suite would have caught it.
 *   A4       hibc.ts — accept a non-digit unit-of-measure (drop the
 *            HIBC_UNIT_OF_MEASURE_RE test). Expected: P7, P8.
 *   A5       hibc.ts — treat the last character as data instead of the check
 *            character (`body = message.slice(1)`). Expected: P2, P3, K1, K2.
 *   A6       hibc.ts — swap the `$` and `$+` interpretations. Expected: Y1-Y4,
 *            Y16, Y17 (the two normative-worked-example tests added on
 *            controller review, PR #706 — see hibc.ts rule 6's citation).
 *   A7 (SUPERSEDED BY EPIC-05-AIDC-001E-R2, kept as history) hibc.ts — allow
 *            more than one '/'. Predicted M1, M2 (base 001E/R1's
 *            `MULTIPLE_SECONDARY_STRUCTURES` refusal). R2 retired that
 *            refusal ON EVIDENCE (ANSI/HIBC 2.6-2016's own Supplemental Data
 *            syntax, controller review R2 on PR #724) rather than by deleting
 *            a guard with nothing behind it — see section 5-R2 below for the
 *            grammar this anchor's own prediction now describes correctly.
 *   A10 (EPIC-05-AIDC-001E-R2) hibc.ts — delete the `EXPIRY_DATE_CONFLICT`/
 *            `SERIAL_CONFLICT` checks, so a supplemental field silently
 *            overwrites a disagreeing secondary-structure value instead of
 *            refusing. Expected: 5-R2 CONFLICT tests, R3 (two declared
 *            reasons stop being exercised).
 *   A11 (EPIC-05-AIDC-001E-R2) hibc.ts — drop the
 *            `HIBC_LOT_SERIAL_MAX_LENGTH` checks. Expected: 5-R2 LENGTH
 *            tests.
 *   A12 (EPIC-05-AIDC-001E-R2) scanResolver.ts / gs1Scan.ts — wire
 *            `hibcParsed.quantity` into the batch-receive `quantity` field
 *            instead of the operator-entered form value. Expected: the
 *            frontend suite's H-E4 (gs1UdiScanWorkspace.vitest.test.tsx) —
 *            not this backend suite, which has no operator form to check
 *            against.
 *   A8       hibc.ts — add a `gtin` member derived from the LIC+PCN.
 *            Expected: X1 and the X4/X5 source pins — the D8 tripwire.
 *   A9       hibc.ts — add `await fetch('https://…hibcc…')` to look the LIC up
 *            in a registry. Expected: B4 (negative control B4b proves the
 *            tripwire is not vacuous).
 *   A13 (EPIC-05-AIDC-001E-R3) hibc.ts — delete the final Modulo-43
 *            comparison (`if (expectedCheckCharacter !== checkCharacterUnverified) return refuse(...)`),
 *            so every structurally-valid message decodes regardless of its
 *            check character. Expected: every V-series (§13) test, K2, K3,
 *            R3-R2 (CHECK_CHARACTER_INVALID stops being exercised).
 *   A14 (EPIC-05-AIDC-001E-R3) hibc.ts — delete the `QUANTITY_UOM_INVALID`
 *            check, so a `/Q` decodes on any unit-of-measure again (R2
 *            behaviour). Expected: the Q9-series (§5-R3) tests, R3-R2.
 */

import assert from 'node:assert/strict';
import { test, section, src, codeOnly } from './_harness.js';
import {
  HIBC_CHARACTER_SET,
  HIBC_FLAG_CHARACTER,
  HIBC_LIC_LENGTH,
  HIBC_LOT_SERIAL_MAX_LENGTH,
  HIBC_PCN_MAX_LENGTH,
  HIBC_QUANTITY_REQUIRED_UNIT_OF_MEASURE,
  HIBC_SECONDARY_SEPARATOR,
  parseHibc,
  type HibcFields,
  type HibcResult,
} from '../../../src/services/inventory/hibc.js';
import { classifyAidcPayload, type AidcClassification } from '../../../src/services/inventory/aidcClassifier.js';






/** The same stripper applied to an inline string — used only by the tripwire negative controls. */
function codeOnlyFrom(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/**
 * `referenceYear` is REQUIRED by parseHibc and currently UNREAD by it (this
 * module decodes no dates — see hibc.ts non-goal A). It is passed here anyway,
 * pinned to a fixed value, so that the day date support lands this suite is
 * already deterministic rather than clock-dependent.
 */
const REF_YEAR = 2026;

/**
 * EPIC-05-AIDC-001E-R3 — computes the SAME Modulo-43 check character
 * `hibc.ts`'s `hibcCheckCharacter` computes (ANSI/HIBC 2.6 Appendix B),
 * REIMPLEMENTED independently here (not imported — hibc.ts exposes no
 * internal check-character function, only the `HIBC_CHARACTER_SET` table
 * both sides read), so this suite's fixtures are never tautologically
 * "correct by construction" against the exact same function under test.
 */
function hibcCheckCharacterFor(messageWithoutCheckCharacter: string): string {
  let sum = 0;
  for (const character of messageWithoutCheckCharacter) {
    const value = HIBC_CHARACTER_SET.indexOf(character);
    assert.notEqual(value, -1, `not an HIBC character: ${JSON.stringify(character)}`);
    sum += value;
  }
  return HIBC_CHARACTER_SET[sum % HIBC_CHARACTER_SET.length];
}

/** Appends a VALID Modulo-43 check character to a message body, so a fixture decodes instead of refusing CHECK_CHARACTER_INVALID. */
function hc(messageWithoutCheckCharacter: string): string {
  return `${messageWithoutCheckCharacter}${hibcCheckCharacterFor(messageWithoutCheckCharacter)}`;
}

/**
 * The repo's OWN pre-existing HIBC fixture, from inventoryAidcClassifier.test.ts
 * (H1) and inventoryLinearBarcodeCarrier.test.ts (C1). Reused deliberately: the
 * backward-compatibility claim is only worth anything if it is checked against
 * the exact string the pre-001E suites already assert on.
 *   '+' | LIC 'A999' | PCN '1234' | U/M '5' | check character (EPIC-05-AIDC-001E-R3: now a VERIFIED Modulo-43 value, '7' — was the placeholder 'D' through R2)
 * The literal '+A999123457' (not `hc(...)`) is used ON PURPOSE for this ONE
 * fixture: F0b below pins that three OTHER suites contain this exact string,
 * so it must be a value this file can quote back byte-for-byte.
 */
const PRIMARY_ONLY = '+A999123457';
/** Same shape, with a date-free `$` secondary structure carrying a lot. */
const PRIMARY_WITH_LOT = hc('+A123PCN1/$LOT42');
/** Same shape, with a date-free `$+` secondary structure carrying a serial. */
const PRIMARY_WITH_SERIAL = hc('+A123PCN1/$+SER99');

function decode(raw: string): HibcResult {
  return parseHibc(raw, { referenceYear: REF_YEAR });
}

function decoded(raw: string): HibcFields {
  const result = decode(raw);
  assert.equal(result.status, 'decoded', `expected a decoded HIBC message, got ${JSON.stringify(result)}`);
  if (result.status !== 'decoded') throw new Error('unreachable');
  return result.fields;
}

function refusal(raw: string) {
  const result = decode(raw);
  assert.equal(result.status, 'refused', `expected a refusal, got ${JSON.stringify(result)}`);
  if (result.status !== 'refused') throw new Error('unreachable');
  return result;
}

function nonMatch(raw: string) {
  const result = decode(raw);
  assert.equal(result.status, 'not_hibc', `expected not_hibc, got ${JSON.stringify(result)}`);
  if (result.status !== 'not_hibc') throw new Error('unreachable');
  return result;
}

function classify(raw: string, options: Parameters<typeof classifyAidcPayload>[1] = {}): AidcClassification {
  return classifyAidcPayload(raw, { referenceYear: REF_YEAR, ...options });
}

async function main() {
  console.log('\n══ EPIC-05-AIDC-001E — HIBC / HIBCC structural decoder ══');

  // =====================================================================
  section('0. Fixture integrity (a wrong fixture makes every assertion below vacuous)');
  await test('F0. the three fixtures really are the shapes the rest of this suite assumes', () => {
    assert.equal(PRIMARY_ONLY[0], HIBC_FLAG_CHARACTER);
    assert.equal(PRIMARY_ONLY.slice(1, 1 + HIBC_LIC_LENGTH), 'A999');
    assert.ok(!PRIMARY_ONLY.includes(HIBC_SECONDARY_SEPARATOR), 'the primary-only fixture must carry no secondary structure');
    assert.ok(PRIMARY_WITH_LOT.includes(`${HIBC_SECONDARY_SEPARATOR}$`), 'the lot fixture must carry a $ secondary structure');
    assert.ok(PRIMARY_WITH_SERIAL.includes(`${HIBC_SECONDARY_SEPARATOR}$+`), 'the serial fixture must carry a $+ secondary structure');
  });
  await test('F0b. PRIMARY_ONLY is the byte-identical fixture the pre-001E suites already assert on', () => {
    // If this ever diverges, the backward-compatibility section below is
    // testing a string nothing else in the repo cares about. EPIC-05-AIDC-
    // 001E-R3 changed the trailing character from the placeholder 'D' to the
    // now-VERIFIED Modulo-43 value '7' — every other suite quoting this
    // fixture was updated in the same round (see hibcCheckCharacterFor above).
    assert.equal(PRIMARY_ONLY, '+A999123457');
    assert.equal(PRIMARY_ONLY, hc('+A99912345'), 'fixture integrity: PRIMARY_ONLY must itself carry a VALID check character');
    const carrierSuite = src('./inventoryLinearBarcodeCarrier.test.ts');
    const classifierSuite = src('./inventoryAidcClassifier.test.ts');
    const digitalLinkSuite = src('./inventoryGs1DigitalLink.test.ts');
    assert.ok(carrierSuite.includes(PRIMARY_ONLY), 'the 001C suite no longer uses this fixture');
    assert.ok(classifierSuite.includes(PRIMARY_ONLY), 'the 001A suite no longer uses this fixture');
    assert.ok(digitalLinkSuite.includes(PRIMARY_ONLY), 'the 001D suite no longer uses this fixture');
  });
  await test('F0c. the character set really is the 43 Code 39 characters, with no duplicates', () => {
    assert.equal(HIBC_CHARACTER_SET.length, 43);
    assert.equal(new Set(HIBC_CHARACTER_SET.split('')).size, 43, 'a duplicate character would make the set smaller than it claims');
    for (const required of ['0', '9', 'A', 'Z', '-', '.', ' ', '$', '/', '+', '%']) {
      assert.ok(HIBC_CHARACTER_SET.includes(required), `${JSON.stringify(required)} must be in the HIBC character set`);
    }
    assert.ok(!HIBC_CHARACTER_SET.includes('a'), 'lowercase is not an HIBC character');
    assert.ok(!HIBC_CHARACTER_SET.includes('*'), '* is a Code 39 start/stop character, not a data character');
  });

  // =====================================================================
  section('1. The signature — not_hibc means "an ordinary literal", NOT "broken HIBC"');
  await test('S1. a payload with no flag character is not HIBC at all', () => {
    assert.equal(nonMatch('A99912345D').reason, 'NO_FLAG_CHARACTER');
  });
  await test('S2. a bare "+" is not promoted — there is no LIC to read', () => {
    assert.equal(nonMatch('+').reason, 'NO_LIC_SIGNATURE');
  });
  await test('S3. "+1234" is not promoted — a LIC must LEAD with a letter (the pre-001E rule, unchanged)', () => {
    assert.equal(nonMatch('+1234').reason, 'NO_LIC_SIGNATURE');
    assert.equal(nonMatch('+1234ABCD').reason, 'NO_LIC_SIGNATURE');
  });
  await test('S4. a lowercase LIC is not promoted — lowercase is not an HIBC character', () => {
    assert.equal(nonMatch('+a123PCN15').reason, 'NO_LIC_SIGNATURE');
  });
  await test('S5. a LIC-shaped run shorter than four characters is not promoted', () => {
    assert.equal(nonMatch('+A12').reason, 'NO_LIC_SIGNATURE');
    assert.equal(nonMatch('+A1').reason, 'NO_LIC_SIGNATURE');
  });
  await test('S6. a secondary-only symbol (+$$…) is not_hibc — a documented non-goal, and exactly today\'s behaviour', () => {
    assert.equal(nonMatch('+$$320240101LOT1X').reason, 'NO_LIC_SIGNATURE');
  });
  await test('S7. an empty payload and a whitespace-only payload are not HIBC', () => {
    assert.equal(nonMatch('').reason, 'NO_FLAG_CHARACTER');
    assert.equal(nonMatch('    ').reason, 'NO_FLAG_CHARACTER');
  });
  await test('S8 (RETIRED — EPIC-05-AIDC-001E-R4, kept as history). surrounding whitespace is NO LONGER trimmed before the signature is read', () => {
    // Pre-R4 this parser trimmed its input, so a leading/trailing-padded
    // message decoded identically to the unpadded one. R4 removes that trim
    // entirely (see hibc.ts's EPIC-05-AIDC-001E-R4 UPDATE and section 13
    // below) because ANSI/HIBC 2.6 allows SPACE as a legal check character,
    // and a blanket trim could never tell that apart from incidental padding.
    // A LEADING space now fails the flag-character check exactly like any
    // other non-'+' leading character — see S8b, and 13.T7 for the
    // trailing-space case, which is no longer symmetrical with the leading one.
    const padded = decode(`  ${PRIMARY_ONLY}  `);
    assert.equal(padded.status, 'not_hibc');
    if (padded.status === 'not_hibc') assert.equal(padded.reason, 'NO_FLAG_CHARACTER');
  });
  await test('S8b (EPIC-05-AIDC-001E-R4). a leading space before the flag character is not_hibc, not silently trimmed', () => {
    assert.equal(nonMatch(` ${PRIMARY_ONLY}`).reason, 'NO_FLAG_CHARACTER');
  });
  await test('S9. a non-string input does not throw and is not HIBC', () => {
    assert.equal((parseHibc(undefined as unknown as string, { referenceYear: REF_YEAR })).status, 'not_hibc');
    assert.equal((parseHibc(null as unknown as string, { referenceYear: REF_YEAR })).status, 'not_hibc');
    assert.equal((parseHibc(12345 as unknown as string, { referenceYear: REF_YEAR })).status, 'not_hibc');
  });

  // =====================================================================
  section('2. The primary data structure — LIC / PCN / unit of measure');
  await test('P1. a valid primary-only message decodes to LIC, PCN and unit of measure', () => {
    const f = decoded(PRIMARY_ONLY);
    assert.equal(f.lic, 'A999');
    assert.equal(f.pcn, '1234');
    assert.equal(f.unitOfMeasure, '5');
  });
  await test('P2. a primary-only message carries NO secondary data — lot and serial stay null, not empty strings', () => {
    const f = decoded(PRIMARY_ONLY);
    assert.equal(f.lot, null);
    assert.equal(f.serial, null);
    assert.equal(f.secondaryDataIdentifier, null);
  });
  await test('P3. the LAST character is the check character and is NOT part of the product number', () => {
    // '+A99912345D': the 'D' is the check character, so the PCN is '1234' and
    // the unit of measure is '5'. If the last character were treated as data,
    // 'D' would land in the unit-of-measure position and the message would be
    // refused instead.
    assert.equal(decoded(PRIMARY_ONLY).pcn, '1234');
    assert.equal(decoded(PRIMARY_ONLY).unitOfMeasure, '5');
  });
  await test('P4. the PCN is taken verbatim, including the HIBC characters "-", "." and "$"', () => {
    assert.equal(decoded(hc('+A123PART-1.2$A1')).pcn, 'PART-1.2$A');
  });
  await test('P5. a PCN at the maximum length decodes', () => {
    const pcn = 'P'.repeat(HIBC_PCN_MAX_LENGTH);
    assert.equal(decoded(hc(`+A123${pcn}1`)).pcn, pcn);
  });
  await test('P6. a PCN one character over the maximum is refused, not truncated', () => {
    const r = refusal(`+A123${'P'.repeat(HIBC_PCN_MAX_LENGTH + 1)}1X`);
    assert.equal(r.reason, 'PCN_TOO_LONG');
    assert.equal(r.part, 'primary');
  });
  await test('P7. a non-digit in the unit-of-measure position is refused', () => {
    const r = refusal('+A123PCNXX');
    assert.equal(r.reason, 'UNIT_OF_MEASURE_INVALID');
    assert.equal(r.part, 'primary');
  });
  await test('P8. a unit-of-measure of "0" is a real value, not a falsy absence', () => {
    assert.equal(decoded(hc('+A123PCN0')).unitOfMeasure, '0');
  });
  await test('P9 (THE HEADLINE 001E FIX). "+A123" was accepted with ZERO validation before this task — it is now REFUSED', () => {
    const r = refusal('+A123');
    assert.equal(r.reason, 'PRIMARY_TRUNCATED');
    assert.equal(r.part, 'primary');
    assert.equal(r.candidateLic, 'A123');
  });
  await test('P10 (THE HEADLINE 001E FIX). "+ABCD" likewise — a LIC alone is not a product identity', () => {
    const r = refusal('+ABCD');
    assert.equal(r.reason, 'PRIMARY_TRUNCATED');
    assert.equal(r.candidateLic, 'ABCD');
  });
  await test('P11. a message with a LIC, one data character and a check character is still truncated', () => {
    // '+ABCD1X' -> after the flag and the check character, only 'ABCD1' remains:
    // there is no room for BOTH a product number and a unit-of-measure digit.
    assert.equal(refusal('+ABCD1X').reason, 'PRIMARY_TRUNCATED');
    assert.equal(refusal('+ABCD12').reason, 'PRIMARY_TRUNCATED');
  });
  await test('P12. the shortest legal primary is exactly LIC + one PCN character + the unit-of-measure digit + the check character', () => {
    const f = decoded(hc('+ABCDP1'));
    assert.equal(f.pcn, 'P');
    assert.equal(f.unitOfMeasure, '1');
  });
  await test('P13. a PCN of only spaces is refused — it identifies nothing and can never be typed back (the 001B FIELD_EMPTY argument)', () => {
    const r = refusal('+A123   1X');
    assert.equal(r.reason, 'PCN_EMPTY');
    assert.equal(r.part, 'primary');
  });
  await test('P14. PCN_EMPTY is checked BEFORE PCN_TOO_LONG — a blank run carries no content however long it is', () => {
    assert.equal(refusal(`+A123${' '.repeat(HIBC_PCN_MAX_LENGTH + 5)}1X`).reason, 'PCN_EMPTY');
  });

  // =====================================================================
  section('3. The character set — membership is validated, the value ordering is not');
  await test('C1. a lowercase character anywhere in the message is refused', () => {
    const r = refusal('+A123pcn1X');
    assert.equal(r.reason, 'CHARSET_INVALID');
    assert.equal(r.part, null, 'a character-set failure is a whole-message failure, not a half-of-the-message one');
  });
  await test('C2. "*" (a Code 39 start/stop character, never data) is refused', () => {
    assert.equal(refusal('+A123PC*N1X').reason, 'CHARSET_INVALID');
  });
  await test('C3. "#", "@" and "_" are refused', () => {
    for (const bad of ['#', '@', '_']) {
      assert.equal(refusal(`+A123PC${bad}N1X`).reason, 'CHARSET_INVALID', `${bad} must not be an HIBC character`);
    }
  });
  await test('C4. a non-ASCII character is refused', () => {
    assert.equal(refusal('+A123PÇN1X').reason, 'CHARSET_INVALID');
  });
  await test('C5. a control byte is refused', () => {
    assert.equal(refusal(`+A123PC${String.fromCharCode(29)}N1X`).reason, 'CHARSET_INVALID');
  });
  await test('C6. every character of the HIBC set is accepted inside a product number', () => {
    // Built from the exported set itself, minus the separator (which is
    // structural) and minus the space and the digits that would collide with
    // the unit-of-measure position — so the assertion cannot go stale if the
    // set is ever edited.
    // EPIC-05-AIDC-001E-R4: this loop no longer skips the case where the
    // computed check character happens to be a space — parseHibc stopped
    // trimming its input (see the module header's EPIC-05-AIDC-001E-R4
    // UPDATE and section 13 below), so a real trailing-space check character
    // now decodes exactly like any other. See 13.T1 for a dedicated,
    // hand-verified fixture; this loop is the BREADTH check that no OTHER
    // PCN character was accidentally made unusable by that change.
    const usable = HIBC_CHARACTER_SET.split('').filter((c) => c !== HIBC_SECONDARY_SEPARATOR && c !== ' ');
    for (const c of usable) {
      const body = `+A123${c}1`;
      const checkCharacter = hibcCheckCharacterFor(body);
      assert.equal(decode(`${body}${checkCharacter}`).status, 'decoded', `${JSON.stringify(c)} must be usable in a PCN`);
    }
  });
  await test('C7. the character-set check runs BEFORE any positional rule, so the refusal never depends on how far a reader got', () => {
    // This message is ALSO truncated. The character-set failure must win.
    assert.equal(refusal('+ABCDx').reason, 'CHARSET_INVALID');
  });

  // =====================================================================
  section('4. The secondary data structure — the two DATE-FREE identifiers (dated families in section 4-R1 below)');
  await test('Y1. a "$" secondary structure yields a LOT', () => {
    const f = decoded(PRIMARY_WITH_LOT);
    assert.equal(f.lot, 'LOT42');
    assert.equal(f.serial, null);
  });
  await test('Y2. a "$" secondary structure reports its data identifier verbatim, so the interpretation is re-derivable', () => {
    assert.equal(decoded(PRIMARY_WITH_LOT).secondaryDataIdentifier, '$');
  });
  await test('Y3. a "$+" secondary structure yields a SERIAL', () => {
    const f = decoded(PRIMARY_WITH_SERIAL);
    assert.equal(f.serial, 'SER99');
    assert.equal(f.lot, null);
  });
  await test('Y4. a "$+" secondary structure reports its data identifier verbatim', () => {
    assert.equal(decoded(PRIMARY_WITH_SERIAL).secondaryDataIdentifier, '$+');
  });
  await test('Y5. the primary is decoded identically whether or not a secondary structure follows', () => {
    const withSecondary = decoded(PRIMARY_WITH_LOT);
    const withoutSecondary = decoded(hc('+A123PCN1'));
    assert.equal(withSecondary.lic, withoutSecondary.lic);
    assert.equal(withSecondary.pcn, withoutSecondary.pcn);
    assert.equal(withSecondary.unitOfMeasure, withoutSecondary.unitOfMeasure);
  });
  await test('Y6. a lot is stored verbatim, including a trailing space and embedded "$"/"+" characters', () => {
    assert.equal(decoded(hc('+A123PCN1/$LO$T+1 ')).lot, 'LO$T+1 ');
  });
  await test('Y7-R1 (EPIC-05-AIDC-001E-R1, NOW EVIDENCED). a "$$3" (YYMMDD) dated secondary structure DECODES — lot AND expiryDate', () => {
    // This is the EXACT fixture base 001E's own falsification anchor A1 used
    // to justify a blanket refusal ('+A123PCN1/$$3231231LOT1X' decoded with
    // lot "$3231231LOT1" if the refusal were simply deleted). R1 does not
    // delete the refusal — it replaces it with an evidenced grammar that
    // reads '3' as an explicit YYMMDD flag and '231231' as the date, so the
    // date is never glued onto the lot. EPIC-05-AIDC-001E-R3: the trailing
    // character is now a VERIFIED Modulo-43 value (`hc(...)`), not a bare 'X'.
    const f = decoded(hc('+A123PCN1/$$3231231LOT1'));
    assert.equal(f.lot, 'LOT1');
    assert.equal(f.serial, null);
    assert.equal(f.secondaryDataIdentifier, '$$3');
    assert.ok(f.expiryDate instanceof Date);
    assert.equal(f.expiryDate?.toISOString(), '2023-12-31T00:00:00.000Z');
  });
  await test('Y8-R1 (EPIC-05-AIDC-001E-R1). a "$$+3" dated-serial secondary structure DECODES — the $$+ family is tested FIRST, so a SERIAL is never reported as a LOT', () => {
    // Ordering matters: '$$+' also starts with '$$', so a naive '$$' branch
    // (tested before '$$+') would read this as the LOT family instead.
    const f = decoded(hc('+A123PCN1/$$+3231231SER1'));
    assert.equal(f.serial, 'SER1');
    assert.equal(f.lot, null);
    assert.equal(f.secondaryDataIdentifier, '$$+3');
    assert.equal(f.expiryDate?.toISOString(), '2023-12-31T00:00:00.000Z');
  });
  await test('Y9-R1. no lot/serial after an otherwise-valid date is FIELD_EMPTY, not an invented empty value', () => {
    const r = decode('+A123PCN1/$$3231231X');
    assert.equal(r.status, 'refused');
    if (r.status !== 'refused') throw new Error('unreachable');
    assert.equal(r.reason, 'FIELD_EMPTY');
    assert.ok(!('fields' in r), 'a refused HIBC message must never carry decoded fields');
  });
  await test('Y7-9 REGRESSION (what base 001E named "NOT GUESSED"). a format this module still does NOT evidence stays refused with fields absent entirely', () => {
    // '$$4' is a REAL, NAMED HIBC format (YYMMDDHH) this module still refuses
    // (non-goal A-R1, no hour field to hold the extra two digits) — the same
    // "refuse the whole structure, never half-read it" discipline the base
    // task applied to every $$ format before R1's evidence arrived.
    const r = decode('+A123PCN1/$$420020216LOT123456789012345X');
    assert.equal(r.status, 'refused');
    assert.ok(!('fields' in r), 'a refused HIBC message must never carry decoded fields');
    if (r.status !== 'refused') throw new Error('unreachable');
    assert.equal(r.reason, 'SECONDARY_DATE_FORMAT_UNSUPPORTED');
  });
  await test('Y10. an unsupported secondary data identifier is refused by name, not skipped', () => {
    const r = refusal('+A123PCN1/16D20240101X');
    assert.equal(r.reason, 'SECONDARY_IDENTIFIER_UNSUPPORTED');
    assert.equal(r.part, 'secondary');
  });
  await test('Y11. a separator with nothing after it is refused', () => {
    const r = refusal('+A123PCN1/X');
    assert.equal(r.reason, 'SECONDARY_EMPTY');
    assert.equal(r.part, 'secondary');
  });
  await test('Y12. a blank lot and a blank serial are refused (the 001B FIELD_EMPTY argument, second syntax)', () => {
    assert.equal(refusal('+A123PCN1/$ X').reason, 'FIELD_EMPTY');
    assert.equal(refusal('+A123PCN1/$+ X').reason, 'FIELD_EMPTY');
  });
  await test('Y13. a "$" with nothing after it at all is FIELD_EMPTY, not a silent empty lot', () => {
    assert.equal(refusal('+A123PCN1/$X').status, 'refused');
    assert.equal(refusal('+A123PCN1/$X').reason, 'FIELD_EMPTY');
  });
  await test('Y14. no HIBC message can carry BOTH a lot and a serial — the data identifier selects exactly one', () => {
    const lotFields = decoded(PRIMARY_WITH_LOT);
    const serialFields = decoded(PRIMARY_WITH_SERIAL);
    assert.ok(lotFields.lot !== null && lotFields.serial === null);
    assert.ok(serialFields.serial !== null && serialFields.lot === null);
  });
  await test('Y15-R2 (RETIRED non-goal D). a lot over HIBC_LOT_SERIAL_MAX_LENGTH is now REFUSED, not accepted unbounded — see section 5-R2 LENGTH tests for the full coverage', () => {
    const longLot = 'L'.repeat(64);
    const r = refusal(`+A123PCN1/$${longLot}X`);
    assert.equal(r.reason, 'FIELD_TOO_LONG');
    assert.equal(r.part, 'secondary');
  });
  await test('Y16 (NORMATIVE SOURCE, controller PR #706). ANSI/HIBC 2.6-2016 (R2026) Appendix E1.1\'s own worked example — "+$A1234GU" -> "Lot # is A1234" — decodes as a LOT', () => {
    // Appendix E1.1 (HIBCC, https://www.hibcc.org/wp-content/uploads/SLS-2.6-Final.pdf):
    // "If the character following the leading '+' is a '$' but the next
    // character is alphanumeric, then the Date Field is null, and the
    // character following the '$' is the first character in the Lot/Batch
    // Number. For example: + $ A 1 2 3 4 G U   Lot # is A1234"
    // ('G' is the standalone-symbol Link Character, 'U' its check character;
    // §2.2.1.1 drops both plus the leading '+' when concatenating primary and
    // secondary with '/' — exactly this module's input shape.)
    const f = decoded(hc('+A123PCN1/$A1234'));
    assert.equal(f.lot, 'A1234');
    assert.equal(f.serial, null);
    assert.equal(f.secondaryDataIdentifier, '$');
  });
  await test('Y17 (NORMATIVE SOURCE, controller PR #706). ANSI/HIBC 2.6-2016 (R2026) Appendix F Table F1\'s own worked example — serial number "0001" under the "+$+" row — decodes as a SERIAL', () => {
    // Appendix F, Table F1, row "+$+": Serial Number Field example data
    // "0001" (example data string "+$+0001LC"), confirming the bare `$+`
    // form is the serial-only variant and is never a lot.
    const f = decoded(hc('+A123PCN1/$+0001'));
    assert.equal(f.serial, '0001');
    assert.equal(f.lot, null);
    assert.equal(f.secondaryDataIdentifier, '$+');
  });

  // =====================================================================
  section('4-R1. EPIC-05-AIDC-001E-R1 — the dated secondary families ($$…/$$+…)');
  await test('D1. implicit MMYY (no flag digit) decodes, resolving to the LAST DAY of the month (no day is printed)', () => {
    const f = decoded(hc('+A123PCN1/$$0627LOT9'));
    assert.equal(f.lot, 'LOT9');
    assert.equal(f.secondaryDataIdentifier, '$$', 'no flag digit was consumed');
    assert.equal(f.expiryDate?.toISOString(), '2027-06-30T00:00:00.000Z', 'June has 30 days');
  });
  await test('D1b. implicit MMYY in February resolves to the 29th in a leap year — the SAME "last day of month" rule, not a hard-coded 28', () => {
    const f = decoded(hc('+A123PCN1/$$0224LOT5'));
    assert.equal(f.expiryDate?.toISOString(), '2024-02-29T00:00:00.000Z');
  });
  await test('D2. explicit flag "2" (MMDDYY) decodes with the PRINTED day, not the month\'s last day', () => {
    const f = decoded(hc('+A123PCN1/$$2061527LOT8'));
    assert.equal(f.lot, 'LOT8');
    assert.equal(f.secondaryDataIdentifier, '$$2');
    assert.equal(f.expiryDate?.toISOString(), '2027-06-15T00:00:00.000Z');
  });
  await test('D3. explicit flag "5" (Julian YYJJJ) decodes on a "$$+" serial structure, including a leap-year day-of-year', () => {
    // Day-of-year 060 in 2024 (a leap year) is 29 February — day 060 would be
    // 1 March in a non-leap year, so this also pins the leap-year table.
    const f = decoded(hc('+A123PCN1/$$+524060SER7'));
    assert.equal(f.serial, 'SER7');
    assert.equal(f.lot, null);
    assert.equal(f.secondaryDataIdentifier, '$$+5');
    assert.equal(f.expiryDate?.toISOString(), '2024-02-29T00:00:00.000Z');
  });
  await test('D4. flag "7" is the standard\'s own "no date after all" alternate — decodes exactly like the bare $/$+ forms', () => {
    const lot = decoded(hc('+A123PCN1/$$7LOT6'));
    assert.equal(lot.lot, 'LOT6');
    assert.equal(lot.secondaryDataIdentifier, '$$7');
    assert.equal(lot.expiryDate, null, 'the "7" alternate carries no date at all');
    const serial = decoded(hc('+A123PCN1/$$+7SER6'));
    assert.equal(serial.serial, 'SER6');
    assert.equal(serial.secondaryDataIdentifier, '$$+7');
    assert.equal(serial.expiryDate, null);
  });
  await test('D5 (NOT GUESSED). the hour-bearing formats ($$4/$$6/$$+4/$$+6 — YYMMDDHH/YYJJJHH) are REAL, NAMED HIBC formats this module still REFUSES — no field exists to hold the hour', () => {
    for (const raw of ['+A123PCN1/$$4X', '+A123PCN1/$$6X', '+A123PCN1/$$+4X', '+A123PCN1/$$+6X']) {
      const r = refusal(raw);
      assert.equal(r.reason, 'SECONDARY_DATE_FORMAT_UNSUPPORTED', `${raw} must be refused, not half-read`);
    }
  });
  await test('D6 (TRUNCATED). fewer characters remain than the selected date format requires', () => {
    assert.equal(refusal('+A123PCN1/$$3X').reason, 'SECONDARY_DATE_TRUNCATED', 'YYMMDD needs 6 digits, none remain after the flag');
    assert.equal(refusal('+A123PCN1/$$X').reason, 'SECONDARY_DATE_TRUNCATED', 'implicit MMYY needs 4 digits, none remain');
  });
  await test('D7 (MALFORMED — NON-NUMERIC). a non-digit inside the date field is refused, never coerced', () => {
    assert.equal(refusal('+A123PCN1/$$3ABCDEFLOT1X').reason, 'SECONDARY_DATE_NON_NUMERIC');
  });
  await test('D8 (INVALID CALENDAR DATE — month). YYMMDD month 13 is refused, not silently clamped', () => {
    assert.equal(refusal('+A123PCN1/$$3231331LOT1X').reason, 'SECONDARY_DATE_INVALID_MONTH');
  });
  await test('D9 (INVALID CALENDAR DATE — day). 30 February (2023, not a leap year) is refused, not rolled into March', () => {
    assert.equal(refusal('+A123PCN1/$$3230230LOT1X').reason, 'SECONDARY_DATE_INVALID_DAY');
  });
  await test('D10 (INVALID CALENDAR DATE — Julian). day-of-year 400 (2023, 365-day year) is refused', () => {
    assert.equal(refusal('+A123PCN1/$$523400LOT1X').reason, 'SECONDARY_DATE_INVALID_JULIAN_DAY');
  });
  await test('D11 (AMBIGUOUS-LOOKING, RESOLVED BY CONSTRUCTION). a digit not in the explicit flag set falls through to implicit MMYY and fails there — never a silent misread', () => {
    // '8' is not one of the recognised explicit flags {2,3,5,7} (nor the
    // refused {4,6}), so it is read as the FIRST digit of an implicit MMYY
    // date — "89" is then an invalid month, refused by name rather than
    // guessed at as some other format.
    assert.equal(refusal('+A123PCN1/$$8912LOT1X').reason, 'SECONDARY_DATE_INVALID_MONTH');
  });
  await test('D12-R2 (RETIRED non-goal A-manufacture-date). manufacture date is now decoded from a "/16D" SUPPLEMENTAL field (see section 5-R2a) — but a message with NO such field still carries manufactureDate: null, never invented from an unrelated dated expiry', () => {
    const f = decoded(hc('+A123PCN1/$$3231231LOT1'));
    assert.ok(f.expiryDate !== null, 'fixture integrity: this message must carry a decoded expiry');
    assert.equal(f.manufactureDate, null, 'a dated EXPIRY must never be mistaken for a manufacture date');
  });
  await test('D13. an absent dated secondary structure leaves expiryDate null, never invented', () => {
    assert.equal(decoded(PRIMARY_WITH_LOT).expiryDate, null);
    assert.equal(decoded(PRIMARY_ONLY).expiryDate, null);
  });

  // =====================================================================
  section('5-R2. EPIC-05-AIDC-001E-R2 — supplemental data (chained "/DI…" segments)');

  section('5-R2a. Positive decode — manufacture date, expiry, supplemental serial, quantity');
  await test('M1-R2 (RETIRED base 001E/R1 refusal, NOW DECODES). a "/16D" manufacture-date supplement, chained after an ordinary lot, decodes cleanly', () => {
    const f = decoded(hc('+A123PCN1/$LOT1/16D20240115'));
    assert.equal(f.lot, 'LOT1');
    assert.ok(f.manufactureDate instanceof Date);
    assert.equal(f.manufactureDate?.toISOString(), '2024-01-15T00:00:00.000Z');
    assert.equal(f.expiryDate, null, 'no expiry was present on this fixture — never invented');
  });
  await test('S1-R2. REAL-PACKAGE-CLASS FIXTURE — primary + lot, THEN a chained manufacture date AND expiry date, exactly the dental-implant shape this round exists for', () => {
    const f = decoded(hc('+A123PCN1/$LOT1/16D20240115/14D20270331'));
    assert.equal(f.lic, 'A123');
    assert.equal(f.lot, 'LOT1');
    assert.equal(f.serial, null);
    assert.equal(f.manufactureDate?.toISOString(), '2024-01-15T00:00:00.000Z');
    assert.equal(f.expiryDate?.toISOString(), '2027-03-31T00:00:00.000Z');
  });
  await test('S2-R2. REAL-PACKAGE-CLASS FIXTURE — a secondary LOT plus a supplemental "/S" SERIAL (ANSI/HIBC 2.6-2016: "/S… where the lot number is also required")', () => {
    const f = decoded(hc('+A123PCN1/$LOT1/SSER-42'));
    assert.equal(f.lot, 'LOT1');
    assert.equal(f.serial, 'SER-42');
  });
  // Q1-Q5/M2-R2 below use a UOM of '9' (PCN "PCN9"), not the "PCN1" used
  // elsewhere in this section — EPIC-05-AIDC-001E-R3 (ANSI/HIBC 2.6 §2.3.2.4)
  // refuses any "/Q" on a unit-of-measure other than '9' (QUANTITY_UOM_INVALID,
  // see section 5-R3). Q3 below is untouched: its refusal is QUANTITY_NOT_LAST,
  // checked BEFORE the UOM rule, so it stays on UOM '1' unmodified.
  await test('Q1. a "/Q" quantity, alone after a lot, decodes as package metadata', () => {
    const f = decoded(hc('+A123PCN9/$LOT1/Q123'));
    assert.equal(f.quantity, 123);
  });
  await test('Q2. "/Q" is capped at 5 digits (max 99999) and rejects a non-numeric value', () => {
    assert.equal(refusal('+A123PCN9/$LOT1/QABCX').reason, 'QUANTITY_INVALID');
    assert.equal(refusal('+A123PCN9/$LOT1/Q123456X').reason, 'QUANTITY_INVALID');
    assert.equal(decoded(hc('+A123PCN9/$LOT1/Q1')).quantity, 1);
    assert.equal(decoded(hc('+A123PCN9/$LOT1/Q99999')).quantity, 99999);
  });
  await test('Q3 (MUST BE LAST). a "/Q" segment followed by ANY other supplemental segment is refused — the standard requires quantity last when combined', () => {
    const r = refusal('+A123PCN1/$LOT1/Q123/16D20240115X');
    assert.equal(r.reason, 'QUANTITY_NOT_LAST');
    assert.equal(r.part, 'supplemental');
  });
  await test('Q4. "/Q" as the ONLY supplemental segment is never "not last" — it trivially is', () => {
    assert.equal(decoded(hc('+A123PCN9/$LOT1/Q5')).quantity, 5);
  });
  await test('Q5. "/Q" LAST, after other supplemental segments, decodes fine — order is "quantity last", not "quantity first"', () => {
    const f = decoded(hc('+A123PCN9/$LOT1/16D20240115/Q7'));
    assert.equal(f.manufactureDate?.toISOString(), '2024-01-15T00:00:00.000Z');
    assert.equal(f.quantity, 7);
  });
  await test('M2-R2. all four supplemental fields chained together on one message decode independently', () => {
    const f = decoded(hc('+A123PCN9/$LOT1/16D20240115/14D20270331/Q10'));
    assert.equal(f.lot, 'LOT1');
    assert.equal(f.manufactureDate?.toISOString(), '2024-01-15T00:00:00.000Z');
    assert.equal(f.expiryDate?.toISOString(), '2027-03-31T00:00:00.000Z');
    assert.equal(f.quantity, 10);
  });

  section('5-R2b. Supplemental date grammar — /16D and /14D (YYYYMMDD, no century policy needed)');
  await test('T1. "/16D"/"/14D" require EXACTLY 8 digits — fewer is TRUNCATED', () => {
    assert.equal(refusal('+A123PCN1/$LOT1/16D2024X').reason, 'SUPPLEMENTAL_DATE_TRUNCATED');
    assert.equal(refusal('+A123PCN1/$LOT1/14D2024X').reason, 'SUPPLEMENTAL_DATE_TRUNCATED');
  });
  await test('T2. more than 8 characters is MALFORMED — a supplemental segment carries nothing but its own date, so there is no "trailing lot" to separate it from', () => {
    assert.equal(refusal('+A123PCN1/$LOT1/16D202401011X').reason, 'SUPPLEMENTAL_DATE_MALFORMED');
  });
  await test('T3. a non-digit inside an otherwise 8-character date is NON_NUMERIC, never coerced', () => {
    assert.equal(refusal('+A123PCN1/$LOT1/16D2024AB01X').reason, 'SUPPLEMENTAL_DATE_NON_NUMERIC');
  });
  await test('T4 (INVALID CALENDAR DATE — month). month 13 is refused, not clamped', () => {
    assert.equal(refusal('+A123PCN1/$LOT1/16D20241301X').reason, 'SUPPLEMENTAL_DATE_INVALID_MONTH');
  });
  await test('T5 (INVALID CALENDAR DATE — day). 30 February 2024 (a leap year, but Feb has at most 29) is refused, not rolled into March', () => {
    assert.equal(refusal('+A123PCN1/$LOT1/16D20240230X').reason, 'SUPPLEMENTAL_DATE_INVALID_DAY');
  });
  await test('T6 (LEAP YEAR). 29 February 2024 is a VALID date for /16D — the 4-digit year makes the leap-year table exact, unlike a windowed 2-digit year', () => {
    assert.equal(decoded(hc('+A123PCN1/$LOT1/16D20240229')).manufactureDate?.toISOString(), '2024-02-29T00:00:00.000Z');
  });
  await test('T7 (referenceYear IS IRRELEVANT to a supplemental date). a /16D or /14D date decodes identically no matter what referenceYear is passed — the year is printed in full, so there is no century to resolve (CENTURY POLICY, module header)', () => {
    const raw = hc('+A123PCN1/$LOT1/16D20240115');
    const near = parseHibc(raw, { referenceYear: 1999 });
    const far = parseHibc(raw, { referenceYear: 2200 });
    assert.deepEqual(near, far);
    assert.equal(near.status, 'decoded', 'fixture integrity: this comparison is only meaningful if the message actually decodes');
  });

  section('5-R2c. Fail-closed grammar guards');
  await test('U1. an unrecognised supplemental data identifier refuses the WHOLE message, never skipped', () => {
    const r = refusal('+A123PCN1/$LOT1/ZZZ1X');
    assert.equal(r.reason, 'SUPPLEMENTAL_IDENTIFIER_UNSUPPORTED');
    assert.equal(r.part, 'supplemental');
  });
  await test('U2. an empty supplemental segment (a doubled or trailing "/") is refused, not compacted away', () => {
    assert.equal(refusal('+A123PCN1/$LOT1//X').reason, 'SUPPLEMENTAL_EMPTY');
    assert.equal(refusal('+A123PCN1/$LOT1/16D20240115/X').reason, 'SUPPLEMENTAL_EMPTY');
  });
  await test('U3. a bare "/S" with nothing after it is FIELD_EMPTY, not a silent empty serial', () => {
    assert.equal(refusal('+A123PCN1/$LOT1/SX').reason, 'FIELD_EMPTY');
  });
  await test('U4. a repeated supplemental identifier ("/16D" twice) is refused — even when the two values AGREE, "the same field said twice" is not parsed as meaningfully different from "said twice, differently"', () => {
    const r = refusal('+A123PCN1/$LOT1/16D20240115/16D20240115X');
    assert.equal(r.reason, 'SUPPLEMENTAL_DUPLICATE_IDENTIFIER');
  });
  await test('U5 (SAME NAMED LIMITATION AS K3, RESOLVED BY EPIC-05-AIDC-001E-R3). a message ending in a bare "/" with nothing captured after it is now REFUSED, not read as an unverified check character', () => {
    // Through R2 this decoded, reading the stray '/' as the (unverified)
    // check character (non-goal B). R3 verifies the check character: this
    // message's real Modulo-43 value over "+A123PCN1/$LOT1/16D20240115" is
    // NOT '/', so it now refuses instead of silently accepting a lost
    // trailing supplemental segment.
    const r = decode('+A123PCN1/$LOT1/16D20240115/');
    assert.equal(r.status, 'refused');
    if (r.status !== 'refused') throw new Error('unreachable');
    assert.equal(r.reason, 'CHECK_CHARACTER_INVALID');
    assert.ok(!('fields' in r), 'a refused HIBC message must never carry decoded fields');
  });
  await test('U6. supplemental processing never runs when the secondary structure itself is unreadable — the earlier refusal wins', () => {
    // '16D1' is not a recognised SECONDARY family ($/$+/$$/$$+), so this
    // refuses at the secondary stage; the supplemental segment after it is
    // never reached at all.
    const r = refusal('+A123PCN1/16D1/14D20240101X');
    assert.equal(r.reason, 'SECONDARY_IDENTIFIER_UNSUPPORTED');
    assert.equal(r.part, 'secondary');
  });

  section('5-R2d. Conflicts — two decoded values for the same fact must AGREE, never silently pick a winner');
  await test('C1-R2. a secondary "$$…" expiry and a supplemental "/14D" expiry that AGREE decode once, cleanly', () => {
    const f = decoded(hc('+A123PCN1/$$3231231LOT1/14D20231231'));
    assert.equal(f.lot, 'LOT1');
    assert.equal(f.expiryDate?.toISOString(), '2023-12-31T00:00:00.000Z');
  });
  await test('C2-R2 (EXPIRY_DATE_CONFLICT). a secondary "$$…" expiry and a supplemental "/14D" expiry that DISAGREE refuse the whole message — neither silently wins', () => {
    const r = refusal('+A123PCN1/$$3231231LOT1/14D20240101X');
    assert.equal(r.reason, 'EXPIRY_DATE_CONFLICT');
    assert.equal(r.part, 'supplemental');
  });
  await test('C3-R2. a secondary "$+…" serial and a supplemental "/S" serial that AGREE decode once, cleanly', () => {
    const f = decoded(hc('+A123PCN1/$+SER1/SSER1'));
    assert.equal(f.serial, 'SER1');
  });
  await test('C4-R2 (SERIAL_CONFLICT). a secondary "$+…" serial and a supplemental "/S" serial that DISAGREE refuse the whole message', () => {
    const r = refusal('+A123PCN1/$+SER1/SSER2X');
    assert.equal(r.reason, 'SERIAL_CONFLICT');
    assert.equal(r.part, 'supplemental');
  });
  await test('C5-R2. a secondary LOT (not serial) plus a supplemental "/S" is never a conflict — there is no pre-existing serial to disagree with, so "/S" simply populates one (the standard\'s own primary intended usage of "/S")', () => {
    const f = decoded(hc('+A123PCN1/$LOT1/SSER-9'));
    assert.equal(f.lot, 'LOT1');
    assert.equal(f.serial, 'SER-9');
  });

  section('5-R2e. Lot/serial maximum length (18 characters, HIBC-normative)');
  await test('L1. a secondary lot at exactly HIBC_LOT_SERIAL_MAX_LENGTH decodes', () => {
    const lot = 'L'.repeat(HIBC_LOT_SERIAL_MAX_LENGTH);
    assert.equal(decoded(hc(`+A123PCN1/$${lot}`)).lot, lot);
  });
  await test('L2. a secondary lot ONE character over the maximum is refused, not truncated', () => {
    const lot = 'L'.repeat(HIBC_LOT_SERIAL_MAX_LENGTH + 1);
    const r = refusal(`+A123PCN1/$${lot}X`);
    assert.equal(r.reason, 'FIELD_TOO_LONG');
    assert.equal(r.part, 'secondary');
  });
  await test('L3. a secondary serial at exactly the maximum decodes; one over refuses', () => {
    const ok = 'S'.repeat(HIBC_LOT_SERIAL_MAX_LENGTH);
    const tooLong = 'S'.repeat(HIBC_LOT_SERIAL_MAX_LENGTH + 1);
    assert.equal(decoded(hc(`+A123PCN1/$+${ok}`)).serial, ok);
    assert.equal(refusal(`+A123PCN1/$+${tooLong}X`).reason, 'FIELD_TOO_LONG');
  });
  await test('L4. a DATED secondary lot ("$$…") is bounded by the same maximum', () => {
    const tooLong = 'L'.repeat(HIBC_LOT_SERIAL_MAX_LENGTH + 1);
    assert.equal(refusal(`+A123PCN1/$$3231231${tooLong}X`).reason, 'FIELD_TOO_LONG');
  });
  await test('L5. a supplemental "/S" serial at exactly the maximum decodes; one over refuses', () => {
    const ok = 'S'.repeat(HIBC_LOT_SERIAL_MAX_LENGTH);
    const tooLong = 'S'.repeat(HIBC_LOT_SERIAL_MAX_LENGTH + 1);
    assert.equal(decoded(hc(`+A123PCN1/$LOT1/S${ok}`)).serial, ok);
    assert.equal(refusal(`+A123PCN1/$LOT1/S${tooLong}X`).reason, 'FIELD_TOO_LONG');
  });

  // =====================================================================
  section('5-R3. EPIC-05-AIDC-001E-R3 — "/Q" requires unit-of-measure "9" (ANSI/HIBC 2.6 §2.3.2.4)');
  await test('V1 (UOM=9, valid digits). a "/Q" on a variable-quantity package (UOM "9") decodes', () => {
    const f = decoded(hc('+A123PCN9/$LOT1/Q42'));
    assert.equal(f.unitOfMeasure, '9');
    assert.equal(f.quantity, 42);
  });
  await test('V2 (UOM!=9). a "/Q" on ANY other unit-of-measure is refused, even with otherwise-valid digits', () => {
    const r = refusal('+A123PCN1/$LOT1/Q42X');
    assert.equal(r.reason, 'QUANTITY_UOM_INVALID');
    assert.equal(r.part, 'supplemental');
  });
  await test('V3 (UOM=9, invalid digits). the digit-shape rule is checked independently of, and does not depend on, the UOM rule', () => {
    const r = refusal('+A123PCN9/$LOT1/QABCX');
    assert.equal(r.reason, 'QUANTITY_INVALID');
  });
  await test('V4 (UOM=9, "/Q" not last). the "must be last" rule is likewise independent of the UOM rule', () => {
    const r = refusal('+A123PCN9/$LOT1/Q1/16D20240115X');
    assert.equal(r.reason, 'QUANTITY_NOT_LAST');
  });
  await test('V5. every unit-of-measure digit OTHER than "9" refuses an otherwise-valid "/Q"', () => {
    for (const uom of '012345678') {
      const r = refusal(`+A123PCN${uom}/$LOT1/Q1X`);
      assert.equal(r.reason, 'QUANTITY_UOM_INVALID', `UOM ${uom} must refuse a "/Q"`);
    }
  });
  await test('V6. HIBC_QUANTITY_REQUIRED_UNIT_OF_MEASURE is the literal "9", not merely truthy', () => {
    assert.equal(HIBC_QUANTITY_REQUIRED_UNIT_OF_MEASURE, '9');
  });

  // =====================================================================
  section('6. The check character — EPIC-05-AIDC-001E-R3: position AND value now verified (Modulo-43, ANSI/HIBC 2.6 Appendix B)');
  await test('K1. the check character is returned under its verified name, and is the actual Modulo-43 value', () => {
    const r = decode(PRIMARY_ONLY);
    assert.equal(r.status, 'decoded');
    if (r.status !== 'decoded') throw new Error('unreachable');
    assert.equal(r.checkCharacter, '7');
    assert.equal(r.checkCharacter, hibcCheckCharacterFor(PRIMARY_ONLY.slice(0, -1)));
  });
  await test('K2 (RETIRED — R2 pinned this as a documented gap; R3 closes it). a WRONG check character is now REFUSED, not silently decoded', () => {
    // Through R2, hibc.ts's non-goal B left the check character's VALUE
    // unverified: the Modulo-43 algorithm family was known but the exact span
    // it covers could not be established offline (a recalled published
    // example reproduced neither of the two candidate spans tried). Controller
    // review R3 supplied the span directly. A single-character change to the
    // LAST character of an otherwise-valid message must now refuse.
    const wrongCheck = `${PRIMARY_ONLY.slice(0, -1)}Z`;
    assert.notEqual(wrongCheck, PRIMARY_ONLY);
    assert.notEqual('Z', hibcCheckCharacterFor(PRIMARY_ONLY.slice(0, -1)), 'fixture integrity: Z must actually be WRONG for this body');
    const r = refusal(wrongCheck);
    assert.equal(r.reason, 'CHECK_CHARACTER_INVALID');
    assert.ok(!('fields' in r), 'a refused HIBC message must never carry decoded fields');
  });
  await test('K3 (RETIRED — same named limitation as R2\'s U5; R3 closes it). a truncated message ending in a separator no longer decodes as primary-only', () => {
    // Through R2 this decoded: the last character is the check character BY
    // POSITION, and its value was not verified, so the trailing '/' — itself
    // a legitimate HIBC character — was accepted as an (unverified) check
    // character and the message decoded, losing the fact that its secondary
    // structure was truncated. R3's verified checksum catches this: the real
    // Modulo-43 value for "+A123PCN1" is NOT '/', so the message now refuses.
    assert.notEqual(HIBC_SECONDARY_SEPARATOR, hibcCheckCharacterFor('+A123PCN1'), "fixture integrity: '/' must actually be WRONG for this body");
    const r = decode('+A123PCN1/');
    assert.equal(r.status, 'refused');
    if (r.status !== 'refused') throw new Error('unreachable');
    assert.equal(r.reason, 'CHECK_CHARACTER_INVALID');
  });
  await test('K4. a valid primary-only message survives round-tripping through the SAME corruption K2 applied — every OTHER wrong character also refuses, not just "Z"', () => {
    const body = PRIMARY_WITH_LOT.slice(0, -1);
    const correct = hibcCheckCharacterFor(body);
    for (const candidate of HIBC_CHARACTER_SET) {
      const r = decode(`${body}${candidate}`);
      if (candidate === correct) {
        assert.equal(r.status, 'decoded', `the ONE correct character (${JSON.stringify(candidate)}) must still decode`);
      } else {
        assert.equal(r.status, 'refused', `every OTHER character (${JSON.stringify(candidate)}) must now refuse`);
        if (r.status === 'refused') assert.equal(r.reason, 'CHECK_CHARACTER_INVALID');
      }
    }
  });
  await test('K5 (a valid supplemental chain, corrupted INTERIOR to the chain). the check character is verified over the WHOLE message, including chained supplemental segments, not just the primary/secondary portion', () => {
    const valid = hc('+A123PCN1/$LOT1/16D20240115/14D20270331');
    assert.equal(decode(valid).status, 'decoded', 'fixture integrity');
    // Flip one digit inside the /14D expiry date, deep in the chain — the
    // check character itself stays untouched.
    const dateIndex = valid.indexOf('20270331');
    assert.ok(dateIndex >= 0, 'fixture integrity: the /14D date must be findable in the fixture');
    const corrupted = `${valid.slice(0, dateIndex)}20270330${valid.slice(dateIndex + 8)}`;
    assert.equal(corrupted.length, valid.length);
    assert.notEqual(corrupted, valid);
    const r = refusal(corrupted);
    assert.equal(r.reason, 'CHECK_CHARACTER_INVALID');
  });
  await test('K6 (one-character transposition INSIDE the message, not at the check-character position). changing a single interior character now refuses, closing exactly the consequence R2\'s non-goal B named', () => {
    const valid = PRIMARY_WITH_LOT; // '+A123PCN1/$LOT42<check>'
    assert.equal(decode(valid).status, 'decoded', 'fixture integrity');
    // Flip the 'L' that opens the lot to 'M' — a single interior character,
    // untouched check character.
    const lotIndex = valid.indexOf('LOT42');
    assert.ok(lotIndex >= 0, 'fixture integrity: the lot must be findable in the fixture');
    const corrupted = `${valid.slice(0, lotIndex)}M${valid.slice(lotIndex + 1)}`;
    assert.equal(corrupted.length, valid.length);
    assert.notEqual(corrupted, valid);
    const r = refusal(corrupted);
    assert.equal(r.reason, 'CHECK_CHARACTER_INVALID');
  });

  // =====================================================================
  section('7. A refusal is fail-closed — never a partial identity');
  await test('R1. every refusal carries the branch key and no decoded fields', () => {
    const refusals = ['+A123', '+ABCD', '+A123pcn1X', '+A123PCNXX', '+A123PCN1/$$3231231X', '+A123PCN1/16D1X', '+A123PCN1/X'];
    for (const raw of refusals) {
      const r = decode(raw);
      assert.equal(r.status, 'refused', `${raw} should be refused`);
      if (r.status !== 'refused') continue;
      assert.ok(!('fields' in r), `${raw} leaked fields on a refusal`);
      assert.ok(!('checkCharacter' in r), `${raw} leaked a check character on a refusal`);
      assert.equal(typeof r.candidateLic, 'string');
      assert.equal(r.candidateLic.length, HIBC_LIC_LENGTH);
    }
  });
  await test('R2. a not_hibc verdict carries no LIC at all — there is nothing to be a candidate for', () => {
    const r = decode('+1234');
    assert.equal(r.status, 'not_hibc');
    assert.ok(!('candidateLic' in r));
  });
  await test('R3-R2 (EPIC-05-AIDC-001E-R3: +2 reasons — QUANTITY_UOM_INVALID, CHECK_CHARACTER_INVALID). every refusal reason returned by this suite is one of the declared union members (EPIC-05-AIDC-001E-R2: MULTIPLE_SECONDARY_STRUCTURES retired, 13 new supplemental-grammar reasons added)', () => {
    const declared = new Set([
      'CHARSET_INVALID',
      'PRIMARY_TRUNCATED',
      'PCN_EMPTY',
      'PCN_TOO_LONG',
      'UNIT_OF_MEASURE_INVALID',
      'SECONDARY_EMPTY',
      'SECONDARY_DATE_FORMAT_UNSUPPORTED',
      'SECONDARY_DATE_TRUNCATED',
      'SECONDARY_DATE_NON_NUMERIC',
      'SECONDARY_DATE_INVALID_MONTH',
      'SECONDARY_DATE_INVALID_DAY',
      'SECONDARY_DATE_INVALID_JULIAN_DAY',
      'SECONDARY_IDENTIFIER_UNSUPPORTED',
      'FIELD_EMPTY',
      'FIELD_TOO_LONG',
      'SUPPLEMENTAL_EMPTY',
      'SUPPLEMENTAL_IDENTIFIER_UNSUPPORTED',
      'SUPPLEMENTAL_DATE_TRUNCATED',
      'SUPPLEMENTAL_DATE_MALFORMED',
      'SUPPLEMENTAL_DATE_NON_NUMERIC',
      'SUPPLEMENTAL_DATE_INVALID_MONTH',
      'SUPPLEMENTAL_DATE_INVALID_DAY',
      'SUPPLEMENTAL_DUPLICATE_IDENTIFIER',
      'EXPIRY_DATE_CONFLICT',
      'SERIAL_CONFLICT',
      'QUANTITY_INVALID',
      'QUANTITY_NOT_LAST',
      'QUANTITY_UOM_INVALID',
      'CHECK_CHARACTER_INVALID',
    ]);
    const probes = [
      '+A123', '+A123pcn1X', '+A123PCNXX', `+A123${'P'.repeat(19)}1X`, '+A123   1X',
      '+A123PCN1/X', '+A123PCN1/$$1X', '+A123PCN1/16D1X', '+A123PCN1/$ X',
      '+A123PCN1/$$4X', '+A123PCN1/$$3ABCDEFLOT1X', '+A123PCN1/$$3231331LOT1X',
      '+A123PCN1/$$3230230LOT1X', '+A123PCN1/$$523400LOT1X',
      `+A123PCN1/$${'L'.repeat(19)}X`,
      '+A123PCN1/$LOT1//X',
      '+A123PCN1/$LOT1/ZZZ1X',
      '+A123PCN1/$LOT1/16D2024X',
      '+A123PCN1/$LOT1/16D202401011X',
      '+A123PCN1/$LOT1/16D2024AB01X',
      '+A123PCN1/$LOT1/16D20241301X',
      '+A123PCN1/$LOT1/16D20240230X',
      '+A123PCN1/$LOT1/16D20240101/16D20240102X',
      '+A123PCN1/$$3231231LOT1/14D20240101X',
      '+A123PCN1/$+SER1/SSER2X',
      '+A123PCN1/$LOT1/QABCDEX',
      '+A123PCN1/$LOT1/Q123/16D20240101X',
      '+A123PCN1/$LOT1/Q5X', // EPIC-05-AIDC-001E-R3: valid digits, UOM '1' -> QUANTITY_UOM_INVALID
      `${PRIMARY_ONLY.slice(0, -1)}Z`, // EPIC-05-AIDC-001E-R3: wrong Modulo-43 check character -> CHECK_CHARACTER_INVALID
    ];
    const seen = new Set<string>();
    for (const raw of probes) {
      const r = decode(raw);
      assert.equal(r.status, 'refused', `${raw} should be refused`);
      if (r.status !== 'refused') continue;
      assert.ok(declared.has(r.reason), `undeclared refusal reason ${r.reason}`);
      seen.add(r.reason);
    }
    assert.equal(seen.size, declared.size, `not every declared refusal reason was exercised: missing ${[...declared].filter((d) => !seen.has(d)).join(', ')}`);
  });

  // =====================================================================
  section('8. Classifier integration — additive, fail-closed, backward compatible (D6)');
  await test('I1 (BACKWARD COMPATIBILITY). the repo\'s pre-existing fixture still classifies HIBC_CANDIDATE with the SAME candidateLic', () => {
    const c = classify(PRIMARY_ONLY);
    assert.equal(c.kind, 'HIBC_CANDIDATE');
    if (c.kind !== 'HIBC_CANDIDATE') throw new Error('unreachable');
    assert.equal(c.candidateLic, 'A999');
    assert.equal(c.reason, 'HIBC_PRIMARY_SIGNATURE');
  });
  await test('I2. the decode arrives on a NEW `hibc` field — the legacy field is untouched', () => {
    const c = classify(PRIMARY_WITH_LOT);
    assert.equal(c.kind, 'HIBC_CANDIDATE');
    if (c.kind !== 'HIBC_CANDIDATE') throw new Error('unreachable');
    assert.equal(c.hibc.status, 'decoded');
    if (c.hibc.status !== 'decoded') throw new Error('unreachable');
    assert.equal(c.hibc.fields.lot, 'LOT42');
    assert.equal(c.candidateLic, 'A123');
  });
  await test('I3. "+1234" is still NOT promoted to HIBC_CANDIDATE (the pre-001E rule, unchanged)', () => {
    assert.notEqual(classify('+1234').kind, 'HIBC_CANDIDATE');
    assert.notEqual(classify('+').kind, 'HIBC_CANDIDATE');
  });
  await test('I4. the classifier branch membership is UNCHANGED by this task — the same payloads reach it', () => {
    const hibcShaped = [PRIMARY_ONLY, PRIMARY_WITH_LOT, PRIMARY_WITH_SERIAL, '+A123', '+ABCD', '+A123pcn1X', '+A123PCN1/$$1X'];
    for (const raw of hibcShaped) {
      assert.equal(classify(raw).kind, 'HIBC_CANDIDATE', `${raw} must stay on the HIBC branch`);
    }
    const notHibcShaped = ['+1234', '+', '+a123PCN15', 'ABC-123-LOT', ''];
    for (const raw of notHibcShaped) {
      assert.notEqual(classify(raw).kind, 'HIBC_CANDIDATE', `${raw} must not be promoted`);
    }
  });
  await test('I5 (FAIL CLOSED). a REFUSED HIBC message stays HIBC_CANDIDATE — never downgraded to GENERIC_LITERAL', () => {
    const c = classify('+A123');
    assert.equal(c.kind, 'HIBC_CANDIDATE');
    if (c.kind !== 'HIBC_CANDIDATE') throw new Error('unreachable');
    assert.equal(c.hibc.status, 'refused');
    if (c.hibc.status !== 'refused') throw new Error('unreachable');
    assert.equal(c.hibc.reason, 'PRIMARY_TRUNCATED');
  });
  await test('I6 (THE DELIBERATE ASYMMETRY WITH 001D). candidateLic SURVIVES a refusal — it is a branch key, not a verified identity', () => {
    for (const raw of ['+A123', '+ABCD', '+A123pcn1X', '+A123PCN1/$$1X']) {
      const c = classify(raw);
      assert.equal(c.kind, 'HIBC_CANDIDATE');
      if (c.kind !== 'HIBC_CANDIDATE') continue;
      assert.equal(c.candidateLic, raw.slice(1, 5), `${raw} must keep its pre-001E candidateLic byte-for-byte`);
      assert.equal(c.hibc.status, 'refused');
    }
  });
  await test('I7. a refused HIBC message is not re-reported as PLAIN_GTIN either', () => {
    // A payload that is HIBC-shaped can never also be a bare GTIN (the flag
    // character is not a digit), but the branch order is pinned anyway so a
    // future reordering is caught.
    assert.equal(classify('+A123PCN1/$$1X').kind, 'HIBC_CANDIDATE');
  });
  await test('I8 (PRECEDENCE). a GS1 element string still wins over the HIBC branch', () => {
    assert.equal(classify('0107630031707048').kind, 'GS1_ELEMENT_STRING');
  });
  await test('I9 (PRECEDENCE). a GS1 Digital Link still wins over the HIBC branch', () => {
    assert.equal(classify('https://id.gs1.org/01/07630031707048').kind, 'GS1_DIGITAL_LINK_CANDIDATE');
  });
  await test('I10 (PRECEDENCE). a NoraMedi custody QR still wins over everything', () => {
    assert.equal(classify('NM-abc123').kind, 'NORAMEDI_INTERNAL');
  });
  await test('I11. `gs1Probe` is still attached to an HIBC classification (the NO DOUBLE GS1 PARSE invariant)', () => {
    const c = classify(PRIMARY_ONLY);
    assert.ok(c.gs1Probe, 'every classification must carry the one GS1 probe');
    assert.equal(c.gs1Probe.status, 'not_gs1');
  });
  await test('I12. the carrier hint is still echoed, never inferred, on the HIBC branch', () => {
    assert.equal(classify(PRIMARY_ONLY).carrier, 'UNSPECIFIED');
    assert.equal(classify(PRIMARY_ONLY, { carrierHint: 'DATA_MATRIX' }).carrier, 'DATA_MATRIX');
  });

  // =====================================================================
  section('9. THE BLOCKER (wave decision D8) — no GTIN is ever invented for an HIBC identifier');
  await test('X1. a decoded HIBC message has NO gtin member — not null, ABSENT', () => {
    const f = decoded(PRIMARY_WITH_LOT);
    assert.ok(!('gtin' in f), 'HibcFields must never grow a gtin member — an HIBC LIC+PCN is not a GTIN and cannot be converted into one');
    assert.deepEqual(Object.keys(f).sort(), ['expiryDate', 'lic', 'lot', 'manufactureDate', 'pcn', 'quantity', 'secondaryDataIdentifier', 'serial', 'unitOfMeasure']);
  });
  await test('X2. no decoded field is GTIN-shaped by accident — the PCN is returned verbatim, never padded or checksummed', () => {
    // A 13-digit numeric PCN must come back as those 13 digits, NOT as a
    // zero-padded GTIN-14 and NOT rejected for failing a mod-10.
    const f = decoded(hc('+A1234001234567891'));
    assert.equal(f.pcn, '400123456789');
    assert.equal(f.pcn.length, 12, 'the PCN must not be padded to a GTIN length');
  });
  await test('X3. the classification carries no product identity the catalog could key on', () => {
    const c = classify(PRIMARY_WITH_LOT);
    assert.equal(c.kind, 'HIBC_CANDIDATE');
    if (c.kind !== 'HIBC_CANDIDATE') throw new Error('unreachable');
    assert.ok(!('gtin' in c), 'the HIBC classification variant must not carry a gtin');
    assert.ok(!('candidateGtin' in c), 'the HIBC classification variant must not carry a candidateGtin');
  });
  await test('X4 (SOURCE TRIPWIRE). the decoder contains no GTIN logic of any kind', () => {
    const code = codeOnly('../services/inventory/hibc.ts');
    assert.doesNotMatch(code, /\bgtin\b/i, 'a GTIN appeared in the HIBC decoder — see wave decision D8');
    assert.doesNotMatch(code, /\bnormalizeGtin\b|\bgtinCheckDigit\b|\bisValidGtinCheckDigit\b/, 'the HIBC decoder must not reach for the GTIN helpers');
    assert.doesNotMatch(code, /\bpadStart\s*\(\s*14/, 'the HIBC decoder must never canonicalize anything to a GTIN-14');
    assert.doesNotMatch(code, /%\s*10\b/, 'a mod-10 appeared in the HIBC decoder — there must be exactly ONE (gs1.ts)');
    // Not vacuous: the file really was read and really does contain the decode.
    assert.ok(code.includes('parseHibc'), 'the decoder source was not actually read');
  });
  await test('X5 (SOURCE TRIPWIRE). the decoder imports nothing at all — not even gs1.ts', () => {
    const code = codeOnly('../services/inventory/hibc.ts');
    assert.doesNotMatch(code, /^\s*import\s/m, 'the HIBC decoder must own no dependency — reaching for gs1.ts is how a GTIN gets minted');
  });
  await test('X6 (NEGATIVE CONTROL for X4). the gtin scan really would bite', () => {
    const synthetic = codeOnlyFrom("  fields.gtin = normalizeGtin(lic + pcn); // helpfully map HIBC onto the catalog key\n");
    assert.match(synthetic, /\bgtin\b/i, 'the D8 scan is vacuous — it does not catch a real GTIN assignment');
    const clean = codeOnlyFrom('/* THE BLOCKER: an HIBC LIC+PCN is not a GTIN and no GTIN is ever invented for one */\nconst lic = message.slice(1, 5);\n');
    assert.doesNotMatch(clean, /\bgtin\b/i, 'the comment stripper leaked prose into the D8 scan');
  });
  await test(
    'X7 (narrowed, EPIC-05-AIDC-001F — controller-authorized). the schema change this decoder\'s own §5 proposed is exactly what landed: a GENERIC scheme+value identity pair, never a one-off HIBC-only column, and `gtin` untouched',
    () => {
      const schema = src('../../prisma/schema.prisma');
      // The generic pair this file's own header proposed (§5.4) is present...
      assert.match(schema, /productIdScheme\s+String\?/, 'the additive generic productIdScheme column is missing');
      assert.match(schema, /productIdValue\s+String\?/, 'the additive generic productIdValue column is missing');
      // ...and remains GENERIC: no one-off "lic"/"pcn" column was added instead
      // (or in addition) — a future non-GTIN standard must reuse this pair,
      // not force a fourth identity column onto InventoryItem.
      assert.doesNotMatch(schema, /\blic\b\s+String/i, 'a one-off LIC column appeared in the Prisma schema — the proposal was a generic scheme+value pair');
      assert.doesNotMatch(schema, /\bpcn\b\s+String/i, 'a one-off PCN column appeared in the Prisma schema');
      // `gtin` itself is untouched — no GTIN is ever fabricated for an HIBC
      // identity (D8), and the legacy column keeps resolving exactly as before.
      assert.match(schema, /gtin\s+String\?/, 'InventoryItem.gtin must remain exactly as it was');
    },
  );

  // =====================================================================
  section('10. What was NOT guessed — pinned as source, so a "helpful" next commit fails a test');
  await test('N1-R1 (EPIC-05-AIDC-001E-R1 NARROWED). the decoder now decodes dates itself, but still reuses NONE of gs1.ts\'s date-parsing functions and reads no clock', () => {
    // Base 001E's N1 forbade ALL date construction outright, because no date
    // format was evidenced. R1 has evidence for the $$/$$+ expiry family (see
    // the module header), so `new Date`/`Date.UTC`/`Julian`/`YYMMDD`/`MMDDYY`
    // are now EXPECTED to appear — what must still never appear is a REUSE of
    // gs1.ts's own date machinery (HIBC dates are not GS1 YYMMDD) or a clock
    // read (referenceYear must stay the only date input).
    const code = codeOnly('../services/inventory/hibc.ts');
    assert.doesNotMatch(code, /\bparseGs1Date\b|\bgs1CenturyYear\b/, 'HIBC dates are not GS1 YYMMDD — forcing them through the GS1 parser would silently reinterpret them; the century window is REIMPLEMENTED locally as hibcCenturyYear, not imported');
    assert.doesNotMatch(code, /\bDate\.now\b/, 'the decoder must read no clock — referenceYear is injected');
    assert.ok(code.includes('Date.UTC'), 'the decoder was expected to construct dates for the now-decoded $$/$$+ secondary structures (test fixture assumption stale — update this suite deliberately)');
  });
  await test('N2-R3 (RETIRED — EPIC-05-AIDC-001E-R3, "the decoder computes no check character"). the decoder NOW computes a Modulo-43 check character, on the controller-supplied span, and applies it as the FINAL gate before every "decoded" return', () => {
    const code = codeOnly('../services/inventory/hibc.ts');
    assert.match(code, /%\s*43\b|%\s*HIBC_CHARACTER_SET\.length\b/, 'the Modulo-43 arithmetic must be present — R3 retires the "not computed" non-goal B');
    assert.ok(code.includes('hibcCheckCharacter'), 'the check-character function must exist under its own name');
    assert.ok(code.includes('CHECK_CHARACTER_INVALID'), 'a checksum mismatch must refuse by this named reason');
    // Still true, unchanged since base 001E: the LIC/CHARSET membership loop
    // uses `.has(character)` on a Set, never an index lookup — the NEW
    // `indexOf` reads belong exclusively to `hibcCheckCharacter`.
    assert.doesNotMatch(code, /HIBC_CHARACTER_SET_MEMBERS\.indexOf/, 'the membership Set must never be index-looked-up');
  });
  await test('N3-R2 (RETIRED non-goal C). the decoder DOES now decode a quantity, but ONLY from an explicit "/Q" supplemental field — it computes no quantity by any other means (no arithmetic on the PCN/lot/UOM, no unit-of-measure-conditional inference)', () => {
    const code = codeOnly('../services/inventory/hibc.ts');
    assert.ok(code.includes('HIBC_SUPPLEMENTAL_QUANTITY_DI'), 'quantity must be reached exclusively through the named "/Q" supplemental identifier');
    // The digit-parse is the ONLY quantity arithmetic: no percentage/ratio/
    // multiplication against unitOfMeasure, PCN or lot.
    assert.doesNotMatch(code, /quantity\s*\*|\*\s*quantity/i, 'a quantity must never be multiplied against anything — it is a straight digit-parse of "/Q"');
  });
  await test('N4-R2 (NARROWED FURTHER). HibcFields exposes expiryDate (R1) and now manufactureDate/quantity (R2), but a message with none of the underlying supplemental/dated fields leaves every one of them null — never invented from an unrelated field', () => {
    const f = decoded(PRIMARY_WITH_LOT);
    assert.ok('expiryDate' in f && 'manufactureDate' in f && 'quantity' in f, 'all three must be present (null when absent)');
    assert.equal(f.expiryDate, null, 'PRIMARY_WITH_LOT carries no dated secondary structure');
    assert.equal(f.manufactureDate, null, 'PRIMARY_WITH_LOT carries no supplemental /16D');
    assert.equal(f.quantity, null, 'PRIMARY_WITH_LOT carries no supplemental /Q');
    assert.ok(!('gtin' in f), 'HibcFields must still never carry a gtin — THE BLOCKER is untouched by R2');
  });
  await test('N5. the decoder borrows no GS1 length table for its own fields', () => {
    const code = codeOnly('../services/inventory/hibc.ts');
    assert.doesNotMatch(code, /GS1_VARIABLE_LENGTH_AI_MAX_LENGTHS/, 'GS1\'s 20 is a GS1 rule; borrowing it for an HIBC field would invent an HIBC rule (non-goal D)');
  });
  await test('N6 (NEGATIVE CONTROL for N1/N3-R2). the not-guessed scans really would bite', () => {
    // EPIC-05-AIDC-001E-R3: the "%43" negative control was retired along with
    // N2 itself — R3 now WANTS "%43" to appear in source (see N2-R3), so a
    // synthetic snippet containing it is no longer evidence of anything.
    assert.match(codeOnlyFrom('const expiry = parseGs1Date(secondary.slice(2, 8), "expiry", options);\n'), /\bparseGs1Date\b/);
    assert.match(codeOnlyFrom('fields.quantity = quantity * 2; // helpfully double it for a case pack\n'), /quantity\s*\*/);
  });
  await test('N7. the classifier delegates rather than re-implementing the HIBC signature', () => {
    const code = codeOnly('../services/inventory/aidcClassifier.ts');
    assert.ok(code.includes('parseHibc'), 'the classifier must delegate to the decoder');
    assert.doesNotMatch(code, /HIBC_PRIMARY_SIGNATURE_RE/, 'the HIBC signature regex reappeared in the classifier');
    assert.doesNotMatch(code, /\\\+\[A-Z\]\[A-Z0-9\]/, 'a HIBC signature regex literal reappeared in the classifier');
  });

  // =====================================================================
  section('11. Purity, tenant blindness, and the no-network / no-registry tripwire (D1/D2)');
  await test('B1. the same payload with no clinic input decodes byte-identically every time', () => {
    // "The same HIBC package in two clinics" cannot be expressed here: this
    // module is pure and takes no clinic parameter at all, so it is asserted at
    // the level that actually exists. Per-clinic catalog isolation stays proven
    // by the DB suites that can see a tenant (inventoryTenantIsolation).
    assert.deepEqual(decode(PRIMARY_WITH_LOT), decode(PRIMARY_WITH_LOT));
    assert.deepEqual(classify(PRIMARY_WITH_LOT), classify(PRIMARY_WITH_LOT));
    assert.deepEqual(decode('+A123'), decode('+A123'));
  });
  await test('B2. parseHibc takes a payload and options — and nothing that could be a tenant', () => {
    assert.equal(parseHibc.length, 2, 'the decoder gained a parameter — check it is not a tenant');
  });
  await test('B3. the decoder knows nothing about tenancy, the database, the filesystem or the clock (source pin)', () => {
    const code = codeOnly('../services/inventory/hibc.ts');
    assert.doesNotMatch(code, /siteId/, 'the decoder must be tenant-blind');
    assert.doesNotMatch(code, /['"]@prisma\/client['"]|from ['"]\.\.\/\.\.\/db\.js['"]|\bprisma\b/, 'the decoder must not reach the database');
    assert.doesNotMatch(code, /node:fs|process\.env/, 'the decoder must perform no filesystem or environment I/O');
    // EPIC-05-AIDC-001E-R1 NARROWED: `new Date(...)` is now legitimate — the
    // decoder constructs dates for the now-decoded $$/$$+ secondary
    // structures, always from explicit UTC(year, month, day) components. What
    // must still never appear is a CLOCK READ: `new Date()` with no
    // arguments, or `Date.now()`.
    assert.doesNotMatch(code, /\bnew Date\(\s*\)/, 'the decoder must read no clock — referenceYear is injected');
    assert.doesNotMatch(code, /Date\.now\(/, 'the decoder must read no clock — referenceYear is injected');
    assert.doesNotMatch(code, /\bthrow\b/, 'the decoder must never throw');
  });
  await test('B4 (NO-NETWORK / NO-REGISTRY SOURCE TRIPWIRE). a LIC is validated for SHAPE and never for EXISTENCE', () => {
    const code = codeOnly('../services/inventory/hibc.ts');
    const forbidden: Array<[string, RegExp]> = [
      ['fetch()', /\bfetch\s*\(/],
      ['XMLHttpRequest', /XMLHttpRequest/],
      ['node:http / node:https import', /from\s+['"](?:node:)?https?['"]|require\(\s*['"](?:node:)?https?['"]\s*\)/],
      ['node:net / node:tls / node:dns import', /from\s+['"]node:(?:net|tls|dns)['"]/],
      ['an http client dependency', /\baxios\b|node-fetch|\bundici\b|\bsuperagent\b|\bgot\b/],
      ['a registry host or lookup', /hibcc?\.org|\bregistry\b|\blookupLic\b/i],
      ['an async boundary a request would need', /\basync\b|\bawait\b/],
    ];
    for (const [label, pattern] of forbidden) {
      assert.doesNotMatch(code, pattern, `hibc.ts contains ${label} — an HIBC decoder must READ the message, never dereference the labeler code`);
    }
    assert.ok(code.includes('parseHibc'), 'the decoder source was not actually read');
  });
  await test('B4b (negative control for B4). the tripwire bites on a real registry call', () => {
    const synthetic = codeOnlyFrom("const labeler = await fetch(`https://www.hibcc.org/lic/${lic}`); // confirm the LIC is registered\n");
    assert.match(synthetic, /\bfetch\s*\(/, 'the no-network scan does not catch a real fetch — the guard is vacuous');
    assert.match(synthetic, /hibcc?\.org/i, 'the registry-host scan is vacuous');
    const clean = codeOnlyFrom('/* NO REGISTRY: the LIC is shape-validated only; this module never calls fetch() */\nconst lic = message.slice(1, 5);\n');
    assert.doesNotMatch(clean, /\bfetch\s*\(/, 'the comment stripper leaked prose into the scan');
  });
  await test('B5-R1 (NARROWED). the decode of a DATE-FREE secondary structure is still unaffected by referenceYear', () => {
    // A "$" / "$+" message carries no 2-digit year to anchor, so referenceYear
    // genuinely changes nothing for it — unlike base 001E's B5, this is no
    // longer true of EVERY decode (see B5-R1b below).
    assert.deepEqual(parseHibc(PRIMARY_WITH_LOT, { referenceYear: 1999 }), parseHibc(PRIMARY_WITH_LOT, { referenceYear: 2200 }));
  });
  await test('B5-R1b (EPIC-05-AIDC-001E-R1). referenceYear DOES change century resolution for a DATED secondary structure — the sliding-window assumption is load-bearing and must stay pinned', () => {
    const raw = hc('+A123PCN1/$$3231231LOT1'); // YY = '23'
    const near = parseHibc(raw, { referenceYear: 2000 });
    const far = parseHibc(raw, { referenceYear: 2126 });
    assert.equal(near.status, 'decoded');
    assert.equal(far.status, 'decoded');
    if (near.status !== 'decoded' || far.status !== 'decoded') throw new Error('unreachable');
    assert.equal(near.fields.expiryDate?.getUTCFullYear(), 2023, 'anchored on 2000, YY=23 resolves to 2023');
    assert.equal(far.fields.expiryDate?.getUTCFullYear(), 2123, 'anchored on 2126, the SAME YY=23 resolves to a different century (2123), 100 years apart');
  });
  await test('B6. the classifier still performs exactly ONE GS1 parse for an HIBC payload', () => {
    const code = codeOnly('../services/inventory/aidcClassifier.ts');
    const calls = code.match(/parseGs1ElementString\s*\(/g) ?? [];
    assert.equal(calls.length, 1, 'the NO DOUBLE GS1 PARSE invariant broke');
  });
  await test('B7 (trap T2). no docs path appears as a string literal in the new source or this suite', () => {
    for (const relative of ['../services/inventory/hibc.ts', './inventoryHibcDecoder.test.ts']) {
      const code = src(relative);
      assert.doesNotMatch(code, /['"`]docs\//, 'a docs/… string literal forces the FULL DEEP GATE for the whole PR');
    }
  });

  // =====================================================================
  section('12. Adversarial safety — no input may throw');
  const adversarial: Array<[string, string]> = [
    ['a 50k-char product number', `+A123${'P'.repeat(50000)}1X`],
    ['a 50k-char lot', `+A123PCN1/$${'L'.repeat(50000)}X`],
    ['500 separators', `+A123PCN1${'/$L'.repeat(500)}X`],
    ['500 chained supplemental segments (EPIC-05-AIDC-001E-R2)', `+A123PCN1/$LOT1${'/16D20240101'.repeat(500)}X`],
    ['only flag characters', '+'.repeat(100)],
    ['only separators', '/'.repeat(100)],
    ['only dollar signs', '$'.repeat(100)],
    ['an empty string', ''],
    ['a lone flag character', '+'],
    ['a lone separator after the flag', '+/'],
    ['every HIBC character in a row', `+A123${HIBC_CHARACTER_SET}1X`],
    ['a unicode payload', '+ÇĞÜ123'],
    ['a control-byte payload', `+A123${String.fromCharCode(0)}1X`],
    ['a GS1 element string', '0107630031707048101234'],
    ['a Digital Link', 'https://id.gs1.org/01/07630031707048'],
    ['a NoraMedi custody QR', 'NM-abc123'],
  ];
  for (const [label, input] of adversarial) {
    await test(`T. ${label} does not throw and returns a well-formed result`, () => {
      const r = decode(input);
      assert.ok(typeof r.status === 'string' && r.status.length > 0);
      assert.ok(typeof classify(input).kind === 'string');
    });
  }
  await test('T. a 50k-char payload decodes in well under a second (no catastrophic backtracking)', () => {
    const start = Date.now();
    decode(`+A123PCN1/$${'L'.repeat(50000)}X`);
    assert.ok(Date.now() - start < 500, 'decoding a 50k-char input must stay near-linear');
  });

  // =====================================================================
  section('13. EPIC-05-AIDC-001E-R4 — SPACE is a legal Modulo-43 check character; the parser no longer trims');
  // '+A123PCN7': '+'=41, 'A'=10, '1'=1, '2'=2, '3'=3, 'P'=25, 'C'=12, 'N'=23,
  // '7'=7 (HIBC_CHARACTER_SET's own 0-42 order) — sum 124, 124 % 43 = 38,
  // and HIBC_CHARACTER_SET[38] is ' '. Hand-computed AND cross-checked below
  // (T0) against `hibcCheckCharacterFor`, this suite's own independent
  // reimplementation of the same Appendix B arithmetic hibc.ts uses — so this
  // fixture is not "correct by construction" against either single source.
  const SPACE_CHECKSUM_FIXTURE = '+A123PCN7 ';
  await test('T0 (fixture integrity). SPACE_CHECKSUM_FIXTURE really does carry a check character whose value is a space', () => {
    assert.equal(hibcCheckCharacterFor('+A123PCN7'), ' ');
    assert.equal(SPACE_CHECKSUM_FIXTURE, `${'+A123PCN7'}${' '}`);
    assert.equal(SPACE_CHECKSUM_FIXTURE.slice(-1), ' ');
  });
  await test('T1 (THE HEADLINE R4 FIX, parser layer). a valid HIBC message whose real check character is a space now decodes', () => {
    const f = decoded(SPACE_CHECKSUM_FIXTURE);
    assert.equal(f.lic, 'A123');
    assert.equal(f.pcn, 'PCN');
    assert.equal(f.unitOfMeasure, '7');
    const result = decode(SPACE_CHECKSUM_FIXTURE);
    assert.equal(result.status, 'decoded');
    if (result.status === 'decoded') assert.equal(result.checkCharacter, ' ');
  });
  await test('T2 (THE HEADLINE R4 FIX, classifier layer). classifyAidcPayload decodes the same space-checksum message', () => {
    const c = classify(SPACE_CHECKSUM_FIXTURE);
    assert.equal(c.kind, 'HIBC_CANDIDATE');
    if (c.kind !== 'HIBC_CANDIDATE') throw new Error('unreachable');
    assert.equal(c.hibc.status, 'decoded');
    if (c.hibc.status === 'decoded') {
      assert.equal(c.hibc.fields.pcn, 'PCN');
      assert.equal(c.hibc.fields.unitOfMeasure, '7');
    }
  });
  await test('T3. a wrong final character in the same position (not the real Modulo-43 value) still refuses CHECK_CHARACTER_INVALID', () => {
    // Every OTHER HIBC character in the check-character position over the
    // same body must refuse — the space case is not special-cased, it is
    // simply the one value that happens to be correct for this body.
    for (const wrong of HIBC_CHARACTER_SET.split('').filter((c) => c !== ' ')) {
      const r = refusal(`+A123PCN7${wrong}`);
      assert.equal(r.reason, 'CHECK_CHARACTER_INVALID', `${JSON.stringify(wrong)} must not be accepted in place of the real check character`);
    }
  });
  await test('T4. a trailing TAB after an otherwise-valid message is refused (TAB is not an HIBC character)', () => {
    assert.equal(refusal(`${PRIMARY_ONLY}\t`).reason, 'CHARSET_INVALID');
  });
  await test('T5. a trailing CR after an otherwise-valid message is refused — CR is not proven to be transport noise this module may discard', () => {
    assert.equal(refusal(`${PRIMARY_ONLY}\r`).reason, 'CHARSET_INVALID');
  });
  await test('T6. a trailing LF after an otherwise-valid message is refused — LF is not proven to be transport noise this module may discard', () => {
    assert.equal(refusal(`${PRIMARY_ONLY}\n`).reason, 'CHARSET_INVALID');
  });
  await test('T7. a leading space before the flag character is not valid HIBC (see S8b — no longer silently trimmed)', () => {
    assert.equal(nonMatch(` ${SPACE_CHECKSUM_FIXTURE}`).reason, 'NO_FLAG_CHARACTER');
  });
  await test('T8 (regression). an ordinary HIBC message with a non-space checksum still decodes unchanged', () => {
    assert.deepEqual(decoded(PRIMARY_ONLY), decoded(PRIMARY_ONLY));
    assert.equal(decode(PRIMARY_ONLY).status, 'decoded');
  });
  await test('T9 (regression). a GS1 element string with surrounding whitespace behaves exactly as before — the HIBC-only change does not touch normalizedRaw', () => {
    const padded = '  0107630031707048101234  ';
    const unpadded = '0107630031707048101234';
    assert.deepEqual(classify(padded).gs1Probe, classify(unpadded).gs1Probe);
    assert.equal(classify(padded).kind, classify(unpadded).kind);
  });
  await test('T10 (regression). a plain legacy literal with surrounding whitespace still classifies via the trimmed representation, unchanged', () => {
    const padded = '  SHELF-LABEL-42  ';
    const c = classify(padded);
    assert.equal(c.kind, 'GENERIC_LITERAL');
    assert.equal(c.normalizedRaw, 'SHELF-LABEL-42');
    assert.equal(c.raw, padded, 'raw must still be preserved verbatim, unchanged by this task');
  });
}

await main();
