/**
 * stockOutSourceSelectorTrackingTypeBranch.test.ts —
 * EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 9).
 *
 * Source-regression, same technique as stockOutSourceSelection.test.ts (no
 * rendering — StockOutSourceSelector.tsx transitively imports CameraScanner
 * -> frameDecoders -> @zxing/library/esm/core/*, which fails module
 * resolution in this environment; a pre-existing, unrelated, already-
 * documented gap — see PhysicalCount's own scanCustodyClinicContinuity
 * suite). This proves the specific defect and its fix by reading the real
 * source, exactly like the repo's own established convention for this file.
 *
 * Production repro: a SERIALIZED stock-out with the exact required number of
 * physical units explicitly picked ("Seçilen: 2/2", green "Seçim
 * tamamlandı") simultaneously showed the LOT-only red warning "Bu ürün için
 * uygun ... bir lot bulunamadı. Çıkış yapılamaz." Root cause: the component
 * collapsed LOT and SERIALIZED into one `isTracked` boolean for the
 * "unlabeled draw from an eligible lot" UI block, but that whole concept
 * (an anonymous portion drawn from a named lot without identifying the
 * exact physical unit) does not exist for SERIALIZED — every serialized
 * batch has quantity=1 and is always fully backed by its own custody
 * record, so `eligibleBatches` (`unbackedQuantity > 0`) is unconditionally
 * empty for SERIALIZED, making the "no eligible batch" warning a permanent
 * false positive.
 *
 * Run with: npx tsx src/components/inventory/__tests__/stockOutSourceSelectorTrackingTypeBranch.test.ts
 */

import { it as __vitestIt, expect as __vitestExpect } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolveFromTest } from '../../../test/testPaths';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (err: any) {
    console.error(`  ❌ ${name}`);
    console.error(`     ${err?.message ?? err}`);
    failed++;
  }
}

function section(title: string) {
  console.log(`\n${title}`);
}

function src(relPath: string) {
  return readFileSync(resolveFromTest(relPath, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
}

const selectorSrc = src('../StockOutSourceSelector.tsx');

section('── Finding 9: LOT vs SERIALIZED are separate branches, not one `isTracked` ──');

await test('the component declares distinct isLot/isSerialized flags, not just the old two-way isTracked', () => {
  assert.match(selectorSrc, /const isLot = sources\?\.trackingType === 'LOT'/);
  assert.match(selectorSrc, /const isSerialized = sources\?\.trackingType === 'SERIALIZED'/);
});

await test('the "no eligible batch" LOT warning is gated on isLot, never on the broader isTracked', () => {
  assert.match(selectorSrc, /\{isLot && eligibleBatches\.length === 0 && \(/);
  // The old buggy gate must not remain anywhere in the file.
  assert.doesNotMatch(selectorSrc, /\{isTracked && eligibleBatches\.length === 0/);
});

await test('the batch-selector-or-unlabeled-draw block never renders for SERIALIZED (only QUANTITY unlabeled input, or LOT batch selector)', () => {
  assert.match(selectorSrc, /\{\(!isTracked \? sources\.unbackedQuantity > 0 : isLot && eligibleBatches\.length > 0\) && \(/);
});

await test('the LOT-only batch dropdown/auto-select label is gated on isLot, not isTracked', () => {
  const block = selectorSrc.slice(selectorSrc.indexOf('space-y-1">\n          {isLot && ('));
  assert.ok(block.length > 0, 'expected the isLot-gated batch label block to exist');
});

await test('the single-eligible-lot auto-select effect fires only for isLot (never for SERIALIZED, where eligibleBatches is always empty anyway)', () => {
  const effectBlock = selectorSrc.slice(
    selectorSrc.indexOf('CASE B — exactly one eligible source'),
    selectorSrc.indexOf('const addUnit'),
  );
  assert.match(effectBlock, /if \(!isLot \|\| eligibleBatches\.length !== 1\) return;/);
  assert.match(effectBlock, /\}, \[isLot, eligibleBatches\.length, eligibleBatches\[0\]\?\.batchId\]\);/);
});

await test('unlabeledCapacity is forced to 0 for SERIALIZED — no anonymous draw quantity can ever be typed', () => {
  const block = selectorSrc.slice(selectorSrc.indexOf('const unlabeledCapacity ='), selectorSrc.indexOf('const emit = useCallback'));
  assert.match(block, /!sources \|\| isSerialized\s*\n\s*\? 0/);
});

await test('a SERIALIZED-specific insufficiency message exists, distinct from the LOT copy, and is never the LOT warning text', () => {
  assert.match(selectorSrc, /\{isSerialized && serializedInsufficient && \(/);
  assert.match(selectorSrc, /transaction\.source\.serializedInsufficient/);
  assert.doesNotMatch(selectorSrc, /isSerialized[\s\S]{0,80}noEligibleBatch/);
});

await test('serializedInsufficient is computed from the actually-remaining eligible units, not from eligibleBatches (the LOT-only list)', () => {
  const block = selectorSrc.slice(selectorSrc.indexOf('const remainingEligibleSerializedCount'), selectorSrc.indexOf('return (', selectorSrc.indexOf('const remainingEligibleSerializedCount')));
  assert.match(block, /remainingEligibleSerializedCount = sources\.units\.filter/);
  assert.match(block, /serializedInsufficient = isSerialized && selectedQuantity \+ remainingEligibleSerializedCount < requiredQuantity/);
});

section('── i18n parity for the new SERIALIZED-specific key ──');

const LANGS = ['tr', 'en', 'fr', 'de'] as const;
function locale(lang: string): any {
  return JSON.parse(src(`../../../locales/${lang}/inventory.json`));
}

await test('inventory:transaction.source.serializedInsufficient exists in all four locales and is never blank', () => {
  for (const lang of LANGS) {
    const bundle = locale(lang);
    const value = bundle?.transaction?.source?.serializedInsufficient;
    assert.equal(typeof value, 'string', `${lang} is missing transaction.source.serializedInsufficient`);
    assert.ok(value.trim().length > 0, `${lang}'s serializedInsufficient must not be blank`);
  }
});

console.log(`\n${'─'.repeat(60)}\nTotal: ${passed + failed} tests | Passed: ${passed} | Failed: ${failed}`);
__vitestIt('all assertions passed', () => { __vitestExpect(failed).toBe(0); });
