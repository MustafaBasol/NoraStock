/**
 * serializedMultiUnitReceiveQueue.test.ts —
 * EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 8).
 *
 * Production report: receiving SERIALIZED stock only ever accepted ONE
 * serial number per submit — the modal had to be closed and reopened for
 * each physical unit. Duplicate-serial rejection was already correct and
 * must not be touched.
 *
 * Required behavior:
 *   - manual typing still supported (Enter or the Add button queues a serial)
 *   - client-side dedupe within the queue (server remains the uniqueness
 *     authority for anything already in the database)
 *   - each queued serial submits as its OWN quantity=1
 *     POST /inventory/items/:itemId/batches call, never quantity>1 with one
 *     serial
 *   - a duplicate/refused serial does not block the OTHERS: succeeded
 *     serials leave the queue, failed ones stay with their own error for a
 *     retry
 *   - the modal closes only once every queued serial has succeeded
 *
 * Inventory.tsx's TransactionModal is a large connected component (not
 * mounted here — same reasoning as sibling *SourceSelection/*Wiring test
 * files in this directory); this proves the contract from source instead.
 *
 * Run with: npx tsx src/pages/inventory/__tests__/serializedMultiUnitReceiveQueue.test.ts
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

const inventorySrc = src('../../Inventory.tsx');
const submitBlock = inventorySrc.slice(inventorySrc.indexOf('if (isSerializedEntry) {'), inventorySrc.indexOf('if (isTrackedEntry) {'));

section('── Finding 8: the queue replaces the single serialNumber field for SERIALIZED only ──');

await test('isSerializedEntry is derived from isTrackedEntry AND trackingType === SERIALIZED — LOT/QUANTITY entries are unaffected', () => {
  assert.match(inventorySrc, /const isSerializedEntry = isTrackedEntry && trackingType === 'SERIALIZED';/);
});

await test('addSerialToQueue trims, rejects a duplicate already in the queue with an inline error, and never silently drops it', () => {
  const idx = inventorySrc.indexOf('const addSerialToQueue = (raw: string) => {');
  const body = inventorySrc.slice(idx, inventorySrc.indexOf('const removeSerialFromQueue'));
  assert.match(body, /const value = raw\.trim\(\);/);
  assert.match(body, /if \(!value\) return;/);
  assert.match(body, /if \(serialQueue\.includes\(value\)\) \{/);
  assert.match(body, /setSerialQueueError\(t\('inventory:transaction\.receive\.serialQueue\.duplicateInQueue', \{ serial: value \}\)\);/);
  assert.match(body, /setSerialQueue\(\(prev\) => \[\.\.\.prev, value\]\);/);
});

await test('the queue input adds on Enter, not just the Add button — manual entry stays a fast, single-flow action', () => {
  const idx = inventorySrc.indexOf('data-testid="serial-queue-input"');
  const block = inventorySrc.slice(idx, idx + 400);
  assert.match(block, /onKeyDown=\{\(e\) => \{/);
  assert.match(block, /if \(e\.key === 'Enter'\)/);
  assert.match(block, /addSerialToQueue\(serialQueueInput\)/);
});

await test('the main quantity input is hidden for a SERIALIZED entry — there is no single quantity to enter, only the queue length', () => {
  assert.match(inventorySrc, /\{!isSerializedEntry && \(\s*<div>\s*<label/);
});

await test('Save is disabled while the serial queue is empty, for a SERIALIZED entry specifically', () => {
  const idx = inventorySrc.indexOf('disabled={\n                saving ||');
  assert.ok(idx >= 0, 'expected to find the Save button disabled expression');
  const block = inventorySrc.slice(idx, idx + 400);
  assert.match(block, /\(isSerializedEntry && serialQueue\.length === 0\)/);
});

section('── Finding 8: each queued serial is an independent quantity=1 receipt ──');

await test('the SERIALIZED submit branch refuses to run with an empty queue', () => {
  assert.match(submitBlock, /if \(serialQueue\.length === 0\) return setError\(t\('inventory:transaction\.receive\.serialQueue\.empty'\)\);/);
});

await test('every queued serial is submitted with buildReceiveBatchPayload(trackingType, 1, ...) — quantity is hardcoded to 1, never form.quantity or the queue length', () => {
  assert.match(submitBlock, /buildReceiveBatchPayload\(trackingType!, 1, \{ \.\.\.receiveBatch, serialNumber: serial \}, newMaterializationRequestId\(\)\)/);
});

await test('each serial mints its OWN fresh requestId inline — never the shared requestIdRef used by the non-serialized tracked-entry path', () => {
  assert.ok(!submitBlock.includes('requestIdRef.current'), 'the serialized branch must not reuse the single shared requestIdRef — each unit is an independent idempotent command');
});

await test('the loop is sequential (a for...of, not Promise.all) — one duplicate-serial refusal cannot corrupt or race another unit\'s own request', () => {
  assert.match(submitBlock, /for \(const serial of serialQueue\) \{/);
  assert.doesNotMatch(submitBlock, /Promise\.all/);
});

await test('a per-serial failure is caught and recorded WITHOUT aborting the loop — the next serial in the queue still gets its own attempt', () => {
  const forIdx = submitBlock.indexOf('for (const serial of serialQueue)');
  const forBody = submitBlock.slice(forIdx, submitBlock.indexOf('setSaving(false);'));
  assert.match(forBody, /try \{/);
  assert.match(forBody, /catch \(err: any\) \{/);
  assert.match(forBody, /results\.push\(\{ serial, ok: false, message: translateApiError\(err, t, 'inventory:transaction\.errors\.actionFailed'\) \}\);/);
  // The catch body must not re-throw or return out of the loop.
  const catchIdx = forBody.indexOf('catch (err: any) {');
  const catchBody = forBody.slice(catchIdx, forBody.indexOf('}', catchIdx + 20) + 1);
  assert.ok(!catchBody.includes('return'), 'a caught per-serial failure must not return early and skip the remaining queue');
  assert.ok(!catchBody.includes('throw'), 'a caught per-serial failure must not propagate and abort the whole batch');
});

section('── Finding 8: partial failure keeps only the failed serials, full success closes the modal ──');

await test('succeeded serials are dropped from the queue; failed ones (e.g. a duplicate-serial refusal) stay for a retry with their own error message', () => {
  assert.match(submitBlock, /const failed = results\.filter\(\(r\) => !r\.ok\);/);
  assert.match(submitBlock, /setSerialQueue\(failed\.map\(\(r\) => r\.serial\)\);/);
  assert.match(submitBlock, /setSerialQueueResults\(results\);/);
});

await test('the modal closes ONLY when every queued serial succeeded — a partial or full failure never calls onClose', () => {
  assert.match(submitBlock, /if \(failed\.length === 0\) \{\s*onClose\(\);\s*return;\s*\}/);
});

await test('a failed serial\'s own message is rendered inline next to it in the queue list, not just a generic top-level error', () => {
  const idx = inventorySrc.indexOf('data-testid="serial-queue-item"');
  const block = inventorySrc.slice(idx - 300, idx + 600);
  assert.match(block, /const failedResult = serialQueueResults\?\.find\(\(r\) => r\.serial === serial && !r\.ok\);/);
  assert.match(block, /\{failedResult\?\.message && \(/);
});

section('── Duplicate-serial rejection is untouched (must not be weakened) ──');

await test('inventoryReceiveBatch.ts\'s buildReceiveBatchPayload is reused verbatim — no second, parallel serial-validation path was introduced for the queue', () => {
  assert.match(inventorySrc, /import \{[\s\S]{0,200}buildReceiveBatchPayload[\s\S]{0,200}\} from '\.\.\/components\/inventory\/inventoryReceiveBatch';/);
});

await test('serialRequired validation for SERIALIZED items in openingStockTraceability.ts is unchanged', () => {
  const openingSrc = src('../../../components/inventory/openingStockTraceability.ts');
  const idx = openingSrc.indexOf("case 'SERIALIZED':");
  const block = openingSrc.slice(idx, idx + 400);
  assert.match(block, /serialNumber: true,/);
  assert.match(block, /serialRequired: true,/);
  assert.match(block, /quantityFixedToOne: true,/);
});

section('── i18n parity for the new serial-queue keys ──');

const LANGS = ['tr', 'en', 'fr', 'de'] as const;
function locale(lang: string): any {
  return JSON.parse(src(`../../../locales/${lang}/inventory.json`));
}

await test('inventory:transaction.receive.serialQueue.{add,remove,empty,duplicateInQueue,count} exist in all four locales and are never blank', () => {
  for (const lang of LANGS) {
    const bundle = locale(lang);
    const queue = bundle?.transaction?.receive?.serialQueue;
    assert.ok(queue, `${lang} is missing transaction.receive.serialQueue`);
    for (const key of ['add', 'remove', 'empty', 'duplicateInQueue', 'count']) {
      const value = queue[key];
      assert.equal(typeof value, 'string', `${lang} is missing transaction.receive.serialQueue.${key}`);
      assert.ok(value.trim().length > 0, `${lang}'s transaction.receive.serialQueue.${key} must not be blank`);
    }
    assert.ok(queue.duplicateInQueue.includes('{{serial}}'), `${lang}'s duplicateInQueue must interpolate {{serial}}`);
    assert.ok(queue.count.includes('{{count}}'), `${lang}'s count must interpolate {{count}}`);
  }
});

console.log(`\n${'─'.repeat(60)}\nTotal: ${passed + failed} tests | Passed: ${passed} | Failed: ${failed}`);
__vitestIt('all assertions passed', () => { __vitestExpect(failed).toBe(0); });
