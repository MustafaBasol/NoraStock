/**
 * stockOutSourceSelection.test.ts — EPIC-05-TRACE-UNIT-001-R6.
 *
 * Source regressions (no rendering — same technique as
 * custodyTransferEntryPoints.test.ts and inventoryScanActionHandoff.test.ts)
 * proving the stock-movement modal's physical-source half:
 *
 *   A. the Giriş / Çıkış / Düzeltme modal is preserved and the selector is
 *      rendered ONLY for a negative movement under the Pro module;
 *   B. a Düzeltme derives its delta and asks for a source only when it is
 *      negative — a positive one keeps R5's unlabeled behaviour;
 *   C. the selection travels on the EXISTING addTransaction call (no new
 *      mutation endpoint) with a per-intent requestId, and Save is gated on
 *      an exact selection;
 *   D. the selector scans through the EXISTING resolver, never mints or
 *      pre-selects a labeled unit, and reads only the server's eligible list;
 *   E. every new i18n key exists in all four locales, and every R6 error
 *      code the server can return has a translation.
 *
 * Run with: tsx src/pages/inventory/__tests__/stockOutSourceSelection.test.ts
 */

import { it as __vitestIt, expect as __vitestExpect } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectionIsComplete } from '../../../components/inventory/stockOutSourceSelection';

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

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => fs.readFileSync(path.resolve(here, rel), 'utf8').replace(/\r\n/g, '\n');

const inventorySrc = read('../../Inventory.tsx');
const selectorSrc = read('../../../components/inventory/StockOutSourceSelector.tsx');
const apiSrc = read('../../../services/api.ts');
const sharedSrc = read('../../../components/inventory/inventoryItemShared.ts');
const serverRouteSrc = read('../../../../../api/src/routes/inventory.ts');
const serverCustodySrc = read('../../../../../api/src/services/inventory/custodyService.ts');
const serverPureSrc = read('../../../../../api/src/services/inventory/manualStockOutReconciliation.ts');

const modalBlock = inventorySrc.slice(inventorySrc.indexOf('function TransactionModal('), inventorySrc.indexOf('// ── Item Batches Modal'));

// Controller review round 1 (EPIC-05-LOT-MOVEMENT-UX-001): the Save-disabled
// expression previously had to match one exact, literal string. That broke
// the instant EPIC-05-LOT-MOVEMENT-UX-001 legitimately added a 4th disabling
// condition (isTrackedPositiveAdjustment) and a 5th (isTrackedEntry &&
// !moduleEnabled) — a reformatting-sensitive test, not a semantic one. This
// helper instead asserts the SET of OR'd disabling conditions, independent of
// whitespace/ordering, so it still fails if a required condition is dropped
// or an unreviewed one is silently added, but not merely because the
// expression was reflowed.
function submitDisabledOrTerms(block: string): string[] {
  const m = block.match(/<button\s+type="submit"\s+disabled=\{([\s\S]*?)\}\s*\n\s*className="px-4 py-2 text-sm rounded-lg bg-blue-600/);
  assert.ok(m, "could not locate the submit button's disabled={...} expression");
  return m![1]
    .split('||')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

const REQUIRED_SUBMIT_DISABLING_TERMS = [
  'saving',
  // Invariant 1: Save remains disabled until a required stock-out source selection is exact.
  '!sourceComplete',
  // Invariant 2: adjustment target === current stock remains a no-op and cannot submit.
  'isZeroDeltaAdjustment',
  // Invariant 3: a raising Düzeltme on a tracked item stays blocked (EPIC-05-LOT-MOVEMENT-UX-001).
  'isTrackedPositiveAdjustment',
  // Invariant 4: a tracked Giriş cannot submit while the Pro module is off (no lot-write path exists).
  '(isTrackedEntry && !moduleEnabled)',
  // Invariant 5 (EPIC-05-PROD-REMEDIATION-BATCH-001, Finding 8): a SERIALIZED
  // Giriş cannot submit an empty serial queue — there is no quantity field
  // to fall back on for this tracking type, so an empty queue must block
  // Save exactly like a missing serialNumber used to.
  '(isSerializedEntry && serialQueue.length === 0)',
  // Invariant 6 (EPIC-05-PROD-REMEDIATION-BATCH-002, Defect E): a LOT Giriş in
  // 'existing' lot-receive mode cannot submit until an existing lot has
  // actually been selected — it would otherwise round-trip to the server's
  // lotRequired error for nothing.
  "(isLotEntry && lotReceiveMode === 'existing' && !receiveBatch.lotNumber)",
];

function assertSubmitDisabledCoversAllInvariants(block: string) {
  const terms = submitDisabledOrTerms(block);
  for (const required of REQUIRED_SUBMIT_DISABLING_TERMS) {
    assert.ok(terms.includes(required), `Save's disabled expression is missing the required OR-term: ${required}`);
  }
  assert.equal(
    terms.length,
    REQUIRED_SUBMIT_DISABLING_TERMS.length,
    `Save's disabled expression has an unreviewed condition — expected exactly ${REQUIRED_SUBMIT_DISABLING_TERMS.length} OR-terms, found: ${terms.join(' | ')}`,
  );
}

async function main() {
  section('A. The modal is preserved; the selector is conditional');

  await test('the three movement types are still the same button row, now filtered to the caller\'s verb-specific permissions (EPIC-05-TRACE-UNIT-001-R6-R2)', () => {
    assert.match(modalBlock, /allowedTypes\.map\(\(type\) =>/);
    assert.match(
      modalBlock,
      /TRANSACTION_TYPES\.filter\(\s*\(t\) => \(t === 'in' && canStockIn\) \|\| \(t === 'out' && canStockOut\) \|\| \(t === 'adjustment' && canAdjust\),\s*\);/,
    );
  });

  await test('the selector renders only when the movement removes stock AND the Pro module is on', () => {
    assert.match(modalBlock, /const showSourceSelector = moduleEnabled && negativeQuantity > 0;/);
    assert.match(modalBlock, /\{showSourceSelector && \(\s*<StockOutSourceSelector/);
  });

  await test('Inventory.tsx passes the clinic\'s module flag, and the deep-link initialType contract is untouched', () => {
    assert.match(inventorySrc, /<TransactionModal[\s\S]{0,120}initialType=\{txInitialType\}/);
    assert.match(inventorySrc, /moduleEnabled=\{inventoryModuleEnabled\}/);
  });

  section('B. Düzeltme derives its delta');

  await test('negativeQuantity is the entered quantity for Çıkış, current − target for a Düzeltme below stock, and 0 otherwise', () => {
    assert.match(modalBlock, /form\.type === 'out'\s*\?\s*normalizedQty/);
    assert.match(modalBlock, /form\.type === 'adjustment' && normalizedQty < item\.currentStock\s*\?\s*item\.currentStock - normalizedQty\s*:\s*0/);
  });

  await test('a Düzeltme shows Mevcut / Yeni / Fark through the selector\'s adjustment summary', () => {
    assert.match(modalBlock, /adjustment=\{form\.type === 'adjustment' \? \{ current: item\.currentStock, target: normalizedQty \} : undefined\}/);
    assert.match(selectorSrc, /inventory:transaction\.source\.summary/);
  });

  section('C. The selection travels on the existing endpoint, with a per-intent requestId');

  await test('the modal still calls the existing addTransaction endpoint and introduces no new mutation call', () => {
    assert.match(inventorySrc, /inventoryService\.addTransaction\(itemId, data\)/);
    assert.doesNotMatch(selectorSrc, /api\.post|\.post\(/, 'the selector mutates nothing');
    assert.doesNotMatch(selectorSrc, /inventoryService\./, 'the selector never records a movement itself');
  });

  await test('custodyRecordIds / unlabeledQuantity / unlabeledBatchId are sent only when the selector is shown; the body is otherwise pre-R6', () => {
    assert.match(modalBlock, /\.\.\.\(showSourceSelector\s*\?\s*\{\s*custodyRecordIds: sourceSelection\.custodyRecordIds,\s*unlabeledQuantity: sourceSelection\.unlabeledQuantity,\s*unlabeledBatchId: sourceSelection\.unlabeledBatchId,\s*\}\s*:\s*\{\}\)/);
  });

  await test('the requestId is minted once per intent (a ref), sent with every attempt, and rotated only after success', () => {
    assert.match(modalBlock, /const requestIdRef = useRef<string>\(newMaterializationRequestId\(\)\);/);
    assert.match(modalBlock, /requestId: requestIdRef\.current,/);
    // EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 8) added an EARLIER
    // isSerializedEntry branch to handleSubmit with its own per-serial
    // `await onSave(`/`} catch` pairs (each serial mints its own fresh id
    // directly, never touching requestIdRef) — scoped past that branch to
    // the pre-existing tracked-entry (non-serialized) block this invariant
    // is actually about.
    const submit = modalBlock.slice(modalBlock.indexOf('if (isTrackedEntry) {'), modalBlock.indexOf('const reasonOptions'));
    assert.ok(submit.indexOf('requestIdRef.current = newMaterializationRequestId();') > submit.indexOf('await onSave('));
    assert.ok(submit.indexOf('requestIdRef.current = newMaterializationRequestId();') < submit.indexOf('} catch'));
  });

  await test('Save is disabled until the selection is exact (and, for Düzeltme, until the target differs from the current stock — EPIC-05-TRACE-UNIT-001-R6-R2), tracked-positive-adjustment stays blocked, and a tracked Giriş cannot submit without the Pro module (EPIC-05-LOT-MOVEMENT-UX-001)', () => {
    assertSubmitDisabledCoversAllInvariants(modalBlock);
    assert.equal(selectionIsComplete(2, 0, 2), true);
    assert.equal(selectionIsComplete(1, 0, 2), false);
    assert.equal(selectionIsComplete(2, 2, 4), true);
    assert.equal(selectionIsComplete(3, 0, 2), false);
    assert.equal(selectionIsComplete(0.1, 0.2, 0.3), true);
  });

  await test('switching the movement type clears any selection', () => {
    assert.match(modalBlock, /setSourceSelection\(EMPTY_SOURCE_SELECTION\);/);
  });

  await test('EPIC-05-TRACE-UNIT-001-R6-R1: switching the movement type remounts the selector (key=form.type), so a running camera scan does not survive the switch', () => {
    assert.match(modalBlock, /<StockOutSourceSelector[\s\S]{0,400}key=\{form\.type\}/);
  });

  section('D. The selector: existing scanner, server list, no pre-selection');

  await test('QR scans go through the existing inventoryScanService.resolve and are cross-checked against the server\'s eligible list', () => {
    assert.match(selectorSrc, /inventoryScanService\.resolve\(code\)/);
    assert.match(selectorSrc, /match\.kind !== 'custody_qr'/);
    assert.match(selectorSrc, /const unit = unitsById\.get\(match\.custodyRecordId\);/);
    assert.match(selectorSrc, /<ScanInput onScan=/);
    assert.match(selectorSrc, /<CameraScanner onScan=/);
  });

  await test('the eligible list comes from the dedicated out-sources read, never from a client-side filter of the whole board', () => {
    assert.match(selectorSrc, /inventoryCustodyService\s*\.getOutSources\(itemId\)/);
    assert.match(apiSrc, /getOutSources: \(itemId: string\) => api\.get\(`\/inventory\/custody\/out-sources\/\$\{itemId\}`\)/);
    assert.doesNotMatch(selectorSrc, /getAll\(|\/inventory\/custody\?/);
  });

  await test('labeled units are never pre-selected; only the no-labeled QUANTITY case pre-fills the unlabeled quantity', () => {
    const effect = selectorSrc.slice(selectorSrc.indexOf('// The ONE case with nothing to decide'), selectorSrc.indexOf('const unitsById'));
    assert.match(effect, /sources\.units\.length > 0\) return;/);
    assert.match(effect, /custodyRecordIds: \[\]/);
    assert.doesNotMatch(selectorSrc, /custodyRecordIds: sources\.units/, 'no "select all" of labeled units');
    assert.doesNotMatch(selectorSrc, /\.slice\(0, requiredQuantity\)/, 'no first-N selection');
  });

  await test('duplicate scans and over-selection are refused client-side (the server refuses them again)', () => {
    assert.match(selectorSrc, /scanErrors\.duplicate/);
    assert.match(selectorSrc, /scanErrors\.tooMany/);
  });

  await test('a tracked item exposes the lot for the unlabeled draw and a carton notice is shown when aggregates exist', () => {
    assert.match(selectorSrc, /data-testid="stock-out-source-batch"/);
    assert.match(selectorSrc, /transaction\.source\.aggregateNotice/);
  });

  section('E. i18n parity and error-code coverage');

  const LOCALES = ['tr', 'en', 'fr', 'de'] as const;
  const locale = (l: string) => JSON.parse(read(`../../../locales/${l}/inventory.json`)) as Record<string, any>;
  const flatten = (obj: Record<string, unknown>, prefix = ''): string[] =>
    Object.entries(obj).flatMap(([k, v]) =>
      v && typeof v === 'object' && !Array.isArray(v) ? flatten(v as Record<string, unknown>, `${prefix}${k}.`) : [`${prefix}${k}`],
    );

  await test('transaction.source keys are identical across tr/en/fr/de', () => {
    const tr = flatten(locale('tr').transaction.source).sort();
    assert.ok(tr.length >= 40, `expected a full R6 block, got ${tr.length} keys`);
    for (const l of LOCALES) {
      assert.deepEqual(flatten(locale(l).transaction.source).sort(), tr, `${l} drifted from tr`);
    }
  });

  await test('every selector i18n key used in source exists in tr', () => {
    const keys = flatten(locale('tr').transaction.source).map((k) => `inventory:transaction.source.${k}`);
    const used = Array.from(selectorSrc.matchAll(/t\('(inventory:transaction\.source\.[a-zA-Z.]+)'/g)).map((m) => m[1]);
    assert.ok(used.length > 10);
    for (const key of used) assert.ok(keys.includes(key), `${key} missing in tr/inventory.json`);
  });

  await test('every R6 error code the server can return maps to a translated message', () => {
    const codes = new Set<string>();
    for (const src of [serverRouteSrc, serverCustodySrc, serverPureSrc]) {
      for (const m of src.matchAll(/'(INVENTORY_OUT_[A-Z_]+|INVENTORY_SOURCE_SELECTION_NOT_APPLICABLE|INVENTORY_REQUEST_ID_CONFLICT)'/g)) codes.add(m[1]);
    }
    assert.ok(codes.size >= 12, `expected the R6 code set, got ${codes.size}`);
    const trKeys = flatten(locale('tr')).map((k) => `inventory:${k}`);
    for (const code of codes) {
      const m = sharedSrc.match(new RegExp(`${code}: '([^']+)'`));
      assert.ok(m, `${code} has no ERROR_CODE_KEYS mapping`);
      assert.ok(trKeys.includes(m![1]), `${code} → ${m![1]} missing in tr/inventory.json`);
    }
  });

  section('F. EPIC-05-TRACE-UNIT-001-R6-R2 — Düzeltme is an ABSOLUTE TARGET, shown clearly before Save');

  await test('U1/U7. the quantity field swaps to the absolute-target label + help text for Düzeltme, and OWNER (canAdjustInventoryStock resolves true for its own clinic) reaches it', () => {
    assert.match(
      modalBlock,
      /t\(form\.type === 'adjustment' \? 'inventory:transaction\.adjustment\.quantityLabel' : 'inventory:transaction\.quantityLabel', \{/,
    );
    assert.match(modalBlock, /form\.type === 'adjustment' && \(\s*<p className="text-xs text-gray-500 dark:text-gray-400 mt-1">\{t\('inventory:transaction\.adjustment\.helpText'\)\}<\/p>/);
    assert.match(read('../../../locales/tr/inventory.json'), /"quantityLabel": "Yeni stok miktarı/);
  });

  await test('U1/U2. current/new/delta render for EVERY adjustment case (positive, negative, and — before Save is disabled — zero), never only inside the R6 selector', () => {
    assert.match(modalBlock, /const isAdjustmentTypeWithQuantity = form\.type === 'adjustment' && Number\.isFinite\(normalizedQty\) && normalizedQty > 0;/);
    assert.match(modalBlock, /const adjustmentDelta = isAdjustmentTypeWithQuantity \? normalizedQty - item\.currentStock : 0;/);
    assert.match(modalBlock, /\{isAdjustmentTypeWithQuantity && \(/);
    assert.match(modalBlock, /data-testid="adjustment-summary"/);
    // Positive delta is shown with an explicit '+' sign; negative/zero use the plain number.
    assert.match(modalBlock, /\{adjustmentDelta > 0 \? `\+\$\{adjustmentDelta\}` : adjustmentDelta\}/);
    // The summary block is NOT conditioned on showSourceSelector/moduleEnabled — it must render for a
    // positive Düzeltme too, where no source selector ever appears.
    const summaryIdx = modalBlock.indexOf('data-testid="adjustment-summary"');
    const guardStart = modalBlock.lastIndexOf('{isAdjustmentTypeWithQuantity && (', summaryIdx);
    assert.ok(guardStart > -1 && summaryIdx > guardStart, 'the summary must be guarded by isAdjustmentTypeWithQuantity, not showSourceSelector');
  });

  await test('U3/U4. a negative Düzeltme still gets the R6 physical-source selector (mode=adjustment, target=normalizedQty); a positive one shows no removal selector because negativeQuantity stays 0', () => {
    assert.match(modalBlock, /mode=\{form\.type === 'adjustment' \? 'adjustment' : 'out'\}/);
    assert.match(
      modalBlock,
      /form\.type === 'adjustment' && normalizedQty < item\.currentStock\s*\?\s*item\.currentStock - normalizedQty\s*:\s*0/,
    );
  });

  await test('the no-op case (target === current) leaves Save disabled and shows the "no change" message rather than writing a meaningless transaction', () => {
    assert.match(modalBlock, /const isZeroDeltaAdjustment = isAdjustmentTypeWithQuantity && Math\.abs\(adjustmentDelta\) < 1e-9;/);
    assertSubmitDisabledCoversAllInvariants(modalBlock);
    assert.match(modalBlock, /isZeroDeltaAdjustment && \(\s*<p className="mt-1 text-xs">\{t\('inventory:transaction\.adjustment\.noChange'\)\}<\/p>/);
  });

  await test('U5/U6. FRONT_DESK and WAREHOUSE_MANAGER never see Düzeltme as usable: TransactionModal receives canAdjust from canAdjustInventoryStock(user, clinicId), not the broader canManageInventory/canRecordInventoryTransaction — and every predicate is resolved against the item\'s OWN clinic (EPIC-05-TRACE-UNIT-001-R6-R2 controller review: per-clinic effective role, not the global role)', () => {
    const txCall = inventorySrc.slice(inventorySrc.indexOf('<TransactionModal'), inventorySrc.indexOf('<TransactionModal') + 500);
    assert.match(txCall, /canStockIn=\{canRecordInventoryStockIn\(user, txItem\.clinicId\)\}/);
    assert.match(txCall, /canStockOut=\{canRecordInventoryStockOut\(user, txItem\.clinicId\)\}/);
    assert.match(txCall, /canAdjust=\{canAdjustInventoryStock\(user, txItem\.clinicId\)\}/);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) throw new Error(`${failed} assertion group(s) failed`);
}

__vitestIt('runs every assertion', async () => { await main(); }, 60_000);
