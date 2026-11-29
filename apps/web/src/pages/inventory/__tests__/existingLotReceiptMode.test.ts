/**
 * existingLotReceiptMode.test.ts —
 * EPIC-05-PROD-REMEDIATION-BATCH-002 (Defect E).
 *
 * Production report: LOT-tracked "Stok Hareketi -> Giriş" only ever offered
 * free-text Lot/Parti No entry, with no way to distinguish a genuine second
 * delivery of an ALREADY-KNOWN lot from creating a brand-new one.
 *
 * Investigated backend contract (SAME_LOT_RECEIPT_STORAGE_MODEL = A, proven
 * from routes/inventoryBatches.ts and schema.prisma before this change): a
 * genuine repeat receipt of the same lotNo ALWAYS creates a NEW InventoryBatch
 * row — there is no unique constraint on (clinicId, itemId, lotNo), only on
 * (clinicId, itemId, serialNo) — and dedup is solely via the optional
 * requestId. So the fix is a UI convenience (pre-fill identity fields from a
 * previously-received lot) through the EXACT SAME POST
 * /inventory/items/:itemId/batches command with a fresh requestId — no
 * backend change, no new endpoint, reuses GET /inventory/items/:itemId/batches
 * (inventoryBatchService.getForItem) the way StockOutSourceSelector already
 * does.
 *
 * Required behavior:
 *   - the toggle ("Yeni Lot Oluştur" / "Mevcut Lota Ekle") only appears for
 *     LOT — never SERIALIZED (serial uniqueness/free-text lotNumber is
 *     unaffected) and never QUANTITY (no lot concept at all)
 *   - 'existing' mode fetches eligible ('active') lots for the item and
 *     auto-selects when exactly one is eligible (same convention as
 *     StockOutSourceSelector / PhysicalCountWorkspace's own batch picker)
 *   - selecting an existing lot pre-fills lotNumber/manufactureDate/
 *     expiryDate read-only; submission still goes through the unchanged
 *     buildReceiveBatchPayload/POST .../batches path
 *   - submit is blocked in 'existing' mode until a lot is actually selected
 *   - switching the transaction type resets the toggle back to 'new'
 *
 * Inventory.tsx's TransactionModal is a large connected component (not
 * mounted here — same reasoning as sibling *SourceSelection/*Wiring test
 * files in this directory); this proves the contract from source instead.
 *
 * Run with: npx tsx src/pages/inventory/__tests__/existingLotReceiptMode.test.ts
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

section('── isLotEntry is LOT-only, never SERIALIZED/QUANTITY ──');

await test("isLotEntry is derived from isTrackedEntry AND trackingType === 'LOT'", () => {
  assert.match(inventorySrc, /const isLotEntry = isTrackedEntry && trackingType === 'LOT';/);
});

section('── existing-lot fetch effect: fetches once, filters to active, single-eligible auto-select ──');

{
  const idx = inventorySrc.indexOf("if (!isLotEntry || lotReceiveMode !== 'existing' || existingLots !== null) return;");
  assert.ok(idx !== -1, 'fetch-guard line not found verbatim in source');
  const body = inventorySrc.slice(idx, idx + 1400);

  await test('fetches via inventoryBatchService.getForItem(item.id) — the same endpoint StockOutSourceSelector already uses', () => {
    assert.match(body, /inventoryBatchService\s*\n(?:\s*\/\/[^\n]*\n)*\s*\.getForItem\(item\.id[,)]/);
  });

  await test('filters the response to status === \'active\' only', () => {
    assert.match(body, /const active = \(res\.data \?\? \[\]\)\.filter\(\(b\) => b\.status === 'active'\);/);
  });

  await test('auto-selects when exactly one eligible lot is returned', () => {
    assert.match(body, /if \(active\.length === 1\) setSelectedExistingBatchId\(active\[0\]\.id\);/);
  });

  await test('a failed fetch sets an empty list and an error flag, never leaves the picker stuck loading', () => {
    assert.match(body, /setExistingLots\(\[\]\);/);
    assert.match(body, /setExistingLotsError\(true\);/);
  });
}

section('── selecting an existing lot pre-fills lotNumber/manufactureDate/expiryDate, read-only, no backend change ──');

{
  const idx = inventorySrc.indexOf("if (lotReceiveMode !== 'existing' || !selectedExistingBatchId || !existingLots) return;");
  assert.ok(idx !== -1, 'prefill-guard line not found verbatim in source');
  const body = inventorySrc.slice(idx, idx + 700);

  await test('pre-fills lotNumber from the selected batch\'s lotNo', () => {
    assert.match(body, /lotNumber: selected\.lotNo \?\? '',/);
  });

  await test('pre-fills manufactureDate/expiryDate from the selected batch, ISO-date-sliced', () => {
    assert.match(body, /manufactureDate: selected\.manufactureDate \? selected\.manufactureDate\.slice\(0, 10\) : '',/);
    assert.match(body, /expiryDate: selected\.expiryDate \? selected\.expiryDate\.slice\(0, 10\) : '',/);
  });
}

section('── the toggle UI: gated on isLotEntry, resets identity fields on switch ──');

{
  const idx = inventorySrc.indexOf('data-testid="lot-receive-mode-new"');
  assert.ok(idx !== -1, 'lot-receive-mode-new testid not found');
  const newButtonBlock = inventorySrc.slice(inventorySrc.lastIndexOf('<button', idx), idx + 400);

  await test('the "new" mode button clears the selected existing batch and identity fields on click', () => {
    assert.match(newButtonBlock, /setLotReceiveMode\('new'\);/);
    assert.match(newButtonBlock, /setSelectedExistingBatchId\(''\);/);
    assert.match(newButtonBlock, /setReceiveBatch\(\(v\) => \(\{ \.\.\.v, lotNumber: '', manufactureDate: '', expiryDate: '' \}\)\);/);
  });

  const existingIdx = inventorySrc.indexOf('data-testid="lot-receive-mode-existing"');
  assert.ok(existingIdx !== -1, 'lot-receive-mode-existing testid not found');
  const existingButtonBlock = inventorySrc.slice(inventorySrc.lastIndexOf('<button', existingIdx), existingIdx + 400);

  await test('the "existing" mode button switches mode and clears any stale identity fields before a lot is picked', () => {
    assert.match(existingButtonBlock, /setLotReceiveMode\('existing'\);/);
    assert.match(existingButtonBlock, /setReceiveBatch\(\(v\) => \(\{ \.\.\.v, lotNumber: '', manufactureDate: '', expiryDate: '' \}\)\);/);
  });
}

section('── existing-lot picker states: loading / error / empty / single auto-select / multi select ──');

{
  const idx = inventorySrc.indexOf('data-testid="existing-lot-picker"');
  assert.ok(idx !== -1, 'existing-lot-picker testid not found');
  const block = inventorySrc.slice(idx, idx + 2400);

  await test('shows a loading state', () => {
    assert.match(block, /data-testid="existing-lot-loading"/);
  });
  await test('shows a load-error state', () => {
    assert.match(block, /data-testid="existing-lot-load-error"/);
    assert.match(block, /existingLotsError/);
  });
  await test('shows an empty state when no eligible lot exists — never a silent dead end', () => {
    assert.match(block, /data-testid="existing-lot-empty"/);
    assert.match(block, /inventory:transaction\.receive\.lotMode\.noExisting/);
  });
  await test('shows the single eligible lot read-only, same convention as the single-eligible-batch pattern elsewhere', () => {
    assert.match(block, /data-testid="existing-lot-auto"/);
  });
  await test('shows a real <select> only when MULTIPLE lots are eligible', () => {
    assert.match(block, /data-testid="existing-lot-select"/);
    assert.match(block, /existingLots\.map\(\(b\) => \(/);
  });
}

section('── manufactureDate/expiryDate become read-only ONLY in existing mode with a selection context ──');

await test('manufactureDate input is readOnly exactly when isLotEntry && lotReceiveMode === \'existing\'', () => {
  const idx = inventorySrc.indexOf('value={receiveBatch.manufactureDate}');
  const block = inventorySrc.slice(idx, idx + 700);
  assert.match(block, /readOnly=\{isLotEntry && lotReceiveMode === 'existing'\}/);
});

await test('expiryDate input is readOnly exactly when isLotEntry && lotReceiveMode === \'existing\'', () => {
  const idx = inventorySrc.indexOf('value={receiveBatch.expiryDate}');
  const block = inventorySrc.slice(idx, idx + 400);
  assert.match(block, /readOnly=\{isLotEntry && lotReceiveMode === 'existing'\}/);
});

section('── submit guard: existing mode with no selection must never submit ──');

await test('the submit button is disabled while isLotEntry && lotReceiveMode === \'existing\' && no lotNumber is set', () => {
  const idx = inventorySrc.indexOf("(isLotEntry && lotReceiveMode === 'existing' && !receiveBatch.lotNumber)");
  assert.ok(idx !== -1, 'submit-guard clause not found verbatim in source');
});

section('── switching the transaction type resets the toggle back to \'new\' (no stale mode/selection survives) ──');

{
  const idx = inventorySrc.indexOf('setReceiveBatch(EMPTY_RECEIVE_BATCH_FORM);');
  assert.ok(idx !== -1, 'type-toggle reset block not found');
  const block = inventorySrc.slice(idx, idx + 300);

  await test('type toggle resets lotReceiveMode to \'new\'', () => {
    assert.match(block, /setLotReceiveMode\('new'\);/);
  });
  await test('type toggle clears the fetched existing-lot list and selection', () => {
    assert.match(block, /setExistingLots\(null\);/);
    assert.match(block, /setSelectedExistingBatchId\(''\);/);
  });
}

console.log('\n' + '─'.repeat(50));
console.log(`Total: ${passed + failed} tests | Passed: ${passed} | Failed: ${failed}`);
__vitestIt('all assertions passed', () => { __vitestExpect(failed).toBe(0); });
