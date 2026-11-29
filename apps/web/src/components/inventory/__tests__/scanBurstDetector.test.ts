/**
 * scanBurstDetector.test.ts — fast keystrokes + Enter must classify as a
 * scanner burst; slow/human typing of the same code must not.
 *
 * Run with: tsx src/components/inventory/__tests__/scanBurstDetector.test.ts
 * No external test framework — mirrors src/pages/__tests__/inventoryUnitHelpers.test.ts.
 */

import { it as __vitestIt, expect as __vitestExpect } from 'vitest';
import assert from 'node:assert/strict';

import {
  classifyScanBurst,
  ScanKeystrokeBuffer,
  type ScanKeystroke,
} from '../scanBurstDetector';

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

/** Builds a keystroke sequence for `code` with a fixed interval between characters. */
function typeAt(code: string, intervalMs: number, startAt = 0): ScanKeystroke[] {
  return code.split('').map((char, i) => ({ char, timestamp: startAt + i * intervalMs }));
}

async function main() {
  section('── classifyScanBurst: scanner-speed bursts ─────────────────────');

  await test('a barcode typed 5ms apart (typical 2D scanner) is a burst', () => {
    const result = classifyScanBurst(typeAt('8690123456789', 5));
    assert.equal(result.code, '8690123456789');
    assert.equal(result.isBurst, true);
  });

  await test('a short serial typed 1ms apart is a burst', () => {
    const result = classifyScanBurst(typeAt('SN-004', 1));
    assert.equal(result.isBurst, true);
  });

  await test('averageIntervalMs and maxIntervalMs are reported for a burst', () => {
    const result = classifyScanBurst(typeAt('ABCDE', 10));
    assert.equal(result.averageIntervalMs, 10);
    assert.equal(result.maxIntervalMs, 10);
  });

  section('── classifyScanBurst: slow / human typing ──────────────────────');

  await test('the same code typed 300ms apart (human) is not a burst', () => {
    const result = classifyScanBurst(typeAt('8690123456789', 300));
    assert.equal(result.code, '8690123456789');
    assert.equal(result.isBurst, false);
  });

  await test('a human typing at a moderate 120ms/char pace is not a burst', () => {
    const result = classifyScanBurst(typeAt('ABCDEF', 120));
    assert.equal(result.isBurst, false);
  });

  await test('mostly-fast keystrokes with one long human pause are not a burst (max-gap guard)', () => {
    const fastPart = typeAt('ABC', 5, 0);
    const afterPause = typeAt('DEF', 5, fastPart[fastPart.length - 1].timestamp + 500);
    const result = classifyScanBurst([...fastPart, ...afterPause]);
    assert.equal(result.isBurst, false);
  });

  section('── classifyScanBurst: edge cases ────────────────────────────────');

  await test('a single keystroke cannot be classified as a burst (no interval to measure)', () => {
    const result = classifyScanBurst([{ char: 'A', timestamp: 0 }]);
    assert.equal(result.isBurst, false);
    assert.equal(result.averageIntervalMs, null);
    assert.equal(result.maxIntervalMs, null);
  });

  await test('an empty sequence yields an empty code and is not a burst', () => {
    const result = classifyScanBurst([]);
    assert.equal(result.code, '');
    assert.equal(result.isBurst, false);
  });

  await test('below minLength (default 3) a fast 2-char sequence is not treated as a burst', () => {
    const result = classifyScanBurst(typeAt('AB', 2));
    assert.equal(result.isBurst, false);
  });

  await test('a custom maxAverageIntervalMs threshold can widen what counts as a burst', () => {
    const result = classifyScanBurst(typeAt('ABCDE', 80), { maxAverageIntervalMs: 100 });
    assert.equal(result.isBurst, true);
  });

  await test('a custom minLength can require longer codes before classifying as a burst', () => {
    const result = classifyScanBurst(typeAt('ABCDE', 5), { minLength: 10 });
    assert.equal(result.isBurst, false);
  });

  section('── ScanKeystrokeBuffer ──────────────────────────────────────────');

  await test('the buffer accumulates pushes and classifies + clears on submit()', () => {
    const buffer = new ScanKeystrokeBuffer();
    'ABCDE'.split('').forEach((c, i) => buffer.push(c, i * 5));
    assert.equal(buffer.length, 5);
    const result = buffer.submit();
    assert.equal(result.code, 'ABCDE');
    assert.equal(result.isBurst, true);
    assert.equal(buffer.length, 0);
  });

  await test('the buffer is reusable across multiple scans', () => {
    const buffer = new ScanKeystrokeBuffer();
    'AAA'.split('').forEach((c, i) => buffer.push(c, i * 5));
    const first = buffer.submit();
    'BBB'.split('').forEach((c, i) => buffer.push(c, i * 300));
    const second = buffer.submit();
    assert.equal(first.isBurst, true);
    assert.equal(second.isBurst, false);
  });

  await test('clear() discards buffered keystrokes without classifying them', () => {
    const buffer = new ScanKeystrokeBuffer();
    buffer.push('A', 0);
    buffer.push('B', 5);
    buffer.clear();
    assert.equal(buffer.length, 0);
  });

  // ─── Summary ──────────────────────────────────────────────────────────────
  console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
  if (failed > 0) throw new Error(`${failed} assertion group(s) failed`);
}

__vitestIt('runs every assertion', async () => { await main(); }, 60_000);
