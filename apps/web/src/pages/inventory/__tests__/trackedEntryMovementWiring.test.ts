/**
 * trackedEntryMovementWiring.test.ts — EPIC-05-LOT-MOVEMENT-UX-001.
 *
 * Source-regression coverage for TransactionModal's LOT/SERIALIZED "Giriş"
 * fix, run the same way this repo's other source-regression suites are
 * (a local test() counter, no framework, no live Postgres — see
 * EPIC05_IMPLEMENTATION_CONTRACT.md's "Test conventions").
 *
 * WHY SOURCE-REGRESSION RATHER THAN A MOUNT TEST: TransactionModal is
 * exported from pages/Inventory.tsx, which imports StockOutSourceSelector ->
 * CameraScanner -> frameDecoders.ts, and frameDecoders.ts's `@zxing/library`
 * deep-subpath imports are unresolvable in THIS checkout's toolchain
 * (pre-existing, unrelated to this task — confirmed by running the
 * PRE-EXISTING StockOutSourceSelector.vitest.test.tsx, which fails on the
 * exact same "Failed to resolve import @zxing/library/esm/core/..." before
 * this task's changes). Any test that imports pages/Inventory.tsx — directly
 * or via TransactionModal — inherits that failure. buildReceiveBatchPayload's
 * OWN logic is unit-tested directly in
 * components/inventory/__tests__/inventoryReceiveBatch.vitest.test.ts; this
 * suite instead proves the WIRING between that pure function and the modal
 * exists in the actual source, by reading the real file.
 *
 * Run: npx tsx src/pages/inventory/__tests__/trackedEntryMovementWiring.test.ts
 */
import { it as __vitestIt, expect as __vitestExpect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = readFileSync(path.join(__dirname, '../../Inventory.tsx'), 'utf8');

let pass = 0;
let fail = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    pass += 1;
    console.log(`  ok - ${name}`);
  } catch (err) {
    fail += 1;
    console.error(`  FAIL - ${name}`);
    console.error(`    ${(err as Error).message}`);
  }
}
function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}

test('imports the receive-batch payload builder and form values from the pure helper module', () => {
  assert(
    SOURCE.includes("from '../components/inventory/inventoryReceiveBatch'"),
    'expected an import from inventoryReceiveBatch.ts',
  );
  assert(SOURCE.includes('buildReceiveBatchPayload'), 'expected buildReceiveBatchPayload to be used');
  assert(SOURCE.includes('EMPTY_RECEIVE_BATCH_FORM'), 'expected EMPTY_RECEIVE_BATCH_FORM to be used');
});

test('isTrackedEntry is derived from item.trackingType and the Giriş type, not module entitlement alone', () => {
  assert(
    /const isTrackedEntry = trackingType !== null && form\.type === 'in'/.test(SOURCE),
    'expected isTrackedEntry to gate on trackingType + form.type, independent of moduleEnabled',
  );
});

test('handleSubmit branches a tracked entry into a batch-receive request instead of the generic transaction body', () => {
  assert(SOURCE.includes('if (isTrackedEntry) {'), 'expected an isTrackedEntry branch in handleSubmit');
  assert(
    SOURCE.includes("kind: 'inventoryBatchReceive'"),
    "expected the tracked-entry submit to tag its payload with kind: 'inventoryBatchReceive'",
  );
});

test('a positive-delta Düzeltme on a tracked item is refused client-side rather than silently sent', () => {
  assert(SOURCE.includes('isTrackedPositiveAdjustment'), 'expected an isTrackedPositiveAdjustment guard');
  assert(
    SOURCE.includes('adjustmentDelta > 0'),
    'expected isTrackedPositiveAdjustment to require a positive delta',
  );
  assert(
    SOURCE.includes('if (isTrackedPositiveAdjustment) {'),
    'expected handleSubmit to refuse before calling onSave',
  );
});

test('Save is disabled for a tracked entry with no Pro module entitlement and for a blocked positive adjustment', () => {
  const submitButtonRegion = SOURCE.slice(SOURCE.indexOf('type="submit"', SOURCE.indexOf("t('inventory:transaction.title'")));
  assert(
    submitButtonRegion.includes('isTrackedPositiveAdjustment') &&
      submitButtonRegion.includes('isTrackedEntry && !moduleEnabled'),
    'expected the Save button\'s disabled expression to include both tracked-entry guards',
  );
});

test('EPIC-05-LOT-MOVEMENT-UX-001 controller review round 1 (BLOCKER 2): the Neden (reason) field is shown for a tracked entry too, bound to the receive-batch form, not silently forced to purchase', () => {
  const reasonFieldIndex = SOURCE.indexOf("t('inventory:transaction.fields.reason')");
  assert(reasonFieldIndex > -1, 'expected the reason field to exist');
  const before = SOURCE.slice(Math.max(0, reasonFieldIndex - 400), reasonFieldIndex);
  assert(
    !before.includes('{!isTrackedEntry &&'),
    'the reason field must no longer be gated out for a tracked entry — a tracked Giriş still needs purchase/return',
  );
  const selectRegion = SOURCE.slice(reasonFieldIndex, reasonFieldIndex + 500);
  assert(
    selectRegion.includes('isTrackedEntry ? receiveBatch.reason : form.reason'),
    'expected the reason <select> to read receiveBatch.reason for a tracked entry, form.reason otherwise',
  );
  assert(
    selectRegion.includes('setReceiveBatch((v) => ({ ...v, reason:'),
    'expected the reason <select> to write into receiveBatch.reason for a tracked entry',
  );
});

test('the generic Notlar field stays hidden for a tracked entry — it has its own notes field inside the receive-batch block', () => {
  const notesFieldIndex = SOURCE.indexOf("t('inventory:itemForm.fields.notes')", SOURCE.indexOf('showSourceSelector &&'));
  assert(notesFieldIndex > -1, 'expected the generic notes field to still exist for non-tracked-entry movements');
  const before = SOURCE.slice(Math.max(0, notesFieldIndex - 200), notesFieldIndex);
  assert(before.includes('{!isTrackedEntry &&'), 'expected the generic notes field to remain gated on !isTrackedEntry');
});

test('handleAddTransaction dispatches a tagged payload to the batch-receipt service, not the generic transactions endpoint', () => {
  const handlerIndex = SOURCE.indexOf('const handleAddTransaction');
  assert(handlerIndex > -1, 'expected handleAddTransaction to exist');
  const handlerBody = SOURCE.slice(handlerIndex, handlerIndex + 900);
  assert(
    handlerBody.includes("data.kind === 'inventoryBatchReceive'") &&
      handlerBody.includes('inventoryBatchService.receive(itemId, payload'),
    'expected handleAddTransaction to route a tagged batch-receive payload to inventoryBatchService.receive',
  );
});

test('type-switch resets the receive-batch form and the error banner (no stale English error surviving a tab switch)', () => {
  const switchIndex = SOURCE.indexOf('setSourceSelection(EMPTY_SOURCE_SELECTION);');
  assert(switchIndex > -1, 'expected the type-switch handler to exist');
  // EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 8) widened this block with
  // the serial-queue reset (setSerialQueue/setSerialQueueInput/
  // setSerialQueueError/setSerialQueueResults), pushing setError('') further
  // away — window widened accordingly. EPIC-05-PROD-REMEDIATION-BATCH-002
  // (Defect E) widened it again with the existing-lot picker reset
  // (setLotReceiveMode/setExistingLots/setSelectedExistingBatchId) — window
  // widened again accordingly; the assertion itself is unchanged.
  const after = SOURCE.slice(switchIndex, switchIndex + 550);
  assert(
    after.includes('setReceiveBatch(EMPTY_RECEIVE_BATCH_FORM)') && after.includes("setError('')"),
    'expected the type-switch handler to also reset receiveBatch and error',
  );
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);

__vitestIt('script ran to completion', () => { /* every assertion above throws on failure */ });
