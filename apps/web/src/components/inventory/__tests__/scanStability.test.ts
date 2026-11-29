/**
 * scanStability.test.ts — EPIC-05-UX-CONV-001C-R1: multi-frame consensus
 * (a barcode held in a phone camera's frame must not commit until several
 * consecutive frames agree) and GTIN structural validation (checksum as an
 * additional filter, never the primary defense).
 *
 * Run with: tsx src/components/inventory/__tests__/scanStability.test.ts
 * No external test framework — mirrors scanBurstDetector.test.ts.
 */

import { it as __vitestIt, expect as __vitestExpect } from 'vitest';
import assert from 'node:assert/strict';

import {
  advanceScanConsensus,
  createConsensusState,
  isReArmed,
  isStructurallyValidBarcode,
  isValidEan13,
  isValidEan8,
  isValidUpcA,
  isValidUpcE,
  type ConsensusState,
  type FrameCandidate,
} from '../scanStability';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(() => fn())
    .then(() => { console.log(`  ✓ ${name}`); passed++; })
    .catch((err: unknown) => {
      console.error(`  ✗ ${name}`);
      console.error(`      ${err instanceof Error ? err.message : String(err)}`);
      failed++;
    });
}

function section(title: string) {
  console.log(`\n${title}`);
}

const CFG = { requiredMatches: 3, windowMs: 1500 };

/** Feeds a sequence of frames (one per tick, 16ms apart) through advanceScanConsensus. Returns every accepted candidate, in order. */
function feed(frames: (FrameCandidate | null)[]): FrameCandidate[] {
  let state: ConsensusState = createConsensusState();
  const accepted: FrameCandidate[] = [];
  frames.forEach((frame, i) => {
    const result = advanceScanConsensus(state, frame, i * 16, CFG);
    state = result.state;
    if (result.accepted) accepted.push(result.accepted);
  });
  return accepted;
}

const EAN = (value: string): FrameCandidate => ({ value, format: 'ean_13' });

async function main() {
  section('── advanceScanConsensus: a single/partial detection never commits ──');

  await test('1. one detection does not emit', () => {
    assert.deepEqual(feed([EAN('3617170250219')]), []);
  });

  await test('2. two detections do not emit when the threshold is 3', () => {
    assert.deepEqual(feed([EAN('3617170250219'), EAN('3617170250219')]), []);
  });

  await test('3. three matching detections emit exactly once', () => {
    const result = feed([EAN('3617170250219'), EAN('3617170250219'), EAN('3617170250219')]);
    assert.equal(result.length, 1);
    assert.deepEqual(result[0], EAN('3617170250219'));
  });

  await test('a fourth identical frame right after acceptance does not emit a second time on its own (state resets, needs 3 more)', () => {
    const result = feed([
      EAN('3617170250219'), EAN('3617170250219'), EAN('3617170250219'),
      EAN('3617170250219'),
    ]);
    assert.equal(result.length, 1);
  });

  section('── advanceScanConsensus: changing candidate resets the count ────────');

  await test('4. a different candidate resets consensus back to 1', () => {
    // A,A then B,B,B: A never reached 3, and B starts its own fresh count.
    const result = feed([EAN('1111111111111'), EAN('1111111111111'), EAN('2222222222222'), EAN('2222222222222'), EAN('2222222222222')]);
    assert.equal(result.length, 1);
    assert.equal(result[0].value, '2222222222222');
  });

  await test('5. a noisy alternating sequence never emits', () => {
    const result = feed([
      EAN('3617170250219'),
      EAN('3617170053636'),
      { value: 'OPA', format: 'qr_code' },
      EAN('3617170250219'),
    ]);
    assert.deepEqual(result, []);
  });

  await test('6. same raw value with an inconsistent format does not satisfy consensus', () => {
    const result = feed([
      { value: '3617170250219', format: 'ean_13' },
      { value: '3617170250219', format: 'code_128' },
      { value: '3617170250219', format: 'ean_13' },
    ]);
    assert.deepEqual(result, []);
  });

  await test('a null (no-detection) frame in the middle of a steady read does not reset progress', () => {
    const result = feed([EAN('3617170250219'), null, EAN('3617170250219'), EAN('3617170250219')]);
    assert.equal(result.length, 1);
  });

  await test('a candidate older than windowMs restarts the count instead of accumulating forever', () => {
    let state = createConsensusState();
    let r = advanceScanConsensus(state, EAN('3617170250219'), 0, CFG);
    state = r.state;
    r = advanceScanConsensus(state, EAN('3617170250219'), 2000, CFG); // > windowMs later
    state = r.state;
    assert.equal(r.accepted, null);
    assert.equal(state.matches, 1);
  });

  section('── isReArmed: explicit batch-mode re-arm gate ─────────────────────────');

  await test('nothing accepted yet is always re-armed', () => {
    assert.equal(isReArmed(null, EAN('1')), true);
  });

  await test('the same code still in frame is NOT re-armed', () => {
    assert.equal(isReArmed(EAN('123'), EAN('123')), false);
  });

  await test('the code leaving frame (null) re-arms', () => {
    assert.equal(isReArmed(EAN('123'), null), true);
  });

  await test('a different code re-arms', () => {
    assert.equal(isReArmed(EAN('123'), EAN('456')), true);
  });

  section('── GTIN structural validation ──────────────────────────────────────');

  await test('7. a valid EAN-13 checksum is accepted', () => {
    assert.equal(isValidEan13('3017620422003'), true);
  });

  await test('8. an invalid EAN-13 checksum is rejected', () => {
    assert.equal(isValidEan13('3017620422004'), false);
  });

  await test('9. an invalid EAN-13 length is rejected', () => {
    assert.equal(isValidEan13('301762042200'), false);
    assert.equal(isValidEan13('30176204220031'), false);
  });

  await test('a valid EAN-8 checksum is accepted', () => {
    assert.equal(isValidEan8('96385074'), true);
  });

  await test('an invalid EAN-8 checksum is rejected', () => {
    assert.equal(isValidEan8('96385075'), false);
  });

  await test('a valid UPC-A checksum is accepted', () => {
    assert.equal(isValidUpcA('036000291452'), true);
  });

  await test('an invalid UPC-A checksum is rejected', () => {
    assert.equal(isValidUpcA('036000291453'), false);
  });

  await test('non-numeric input is rejected regardless of length', () => {
    assert.equal(isValidEan13('361717025021X'), false);
  });

  await test('UPC-E: a plausible 6-digit compressed code passes the structural check', () => {
    assert.equal(isValidUpcE('425261'), true);
  });

  await test('UPC-E: a bad number-system digit on the 8-digit form is rejected', () => {
    assert.equal(isValidUpcE('54252610'), false);
  });

  section('── isStructurallyValidBarcode: format dispatch ─────────────────────────');

  await test('dispatches ean_13 to isValidEan13', () => {
    assert.equal(isStructurallyValidBarcode('ean_13', '3017620422003'), true);
    assert.equal(isStructurallyValidBarcode('ean_13', '3017620422004'), false);
  });

  await test('10. a QR/non-GTIN payload is never rejected by numeric GTIN rules', () => {
    assert.equal(isStructurallyValidBarcode('qr_code', 'NORAMEDI-CUSTODY-xyz-not-numeric'), true);
    assert.equal(isStructurallyValidBarcode('data_matrix', 'anything'), true);
  });

  await test('an unknown/absent format is never rejected by numeric GTIN rules', () => {
    assert.equal(isStructurallyValidBarcode(null, 'anything-at-all'), true);
    assert.equal(isStructurallyValidBarcode('code_128', '12345'), true);
  });

  // ─── Summary ──────────────────────────────────────────────────────────────
  console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
  if (failed > 0) throw new Error(`${failed} assertion group(s) failed`);
}

__vitestIt('runs every assertion', async () => { await main(); }, 60_000);
