/**
 * custodyTransferEntryPoints.test.ts — EPIC-05-UX-CONV-001 (findings #1 and
 * #3): production had no UI path to warehouse-to-staff custody transfer at
 * all — not from the QR/barcode scan workspace, and not from the product
 * list — even though the backend (`POST /inventory/custody/transfer`,
 * `inventory.transfer.create`) already supported it.
 *
 * Source regressions only (no rendering) — same technique as
 * mainLayoutStockProGate.test.ts and custodyHistoryUi.test.ts, since these are
 * large connected pages/components not worth mounting for this. What matters
 * here is provable from source: which permission gates each entry point, and
 * that the mutation is always the EXISTING transfer endpoint over
 * user-selected concrete custody record ids — never a new endpoint, and never
 * an item-level (aggregate stock) mutation.
 *
 * Run with: tsx src/pages/inventory/__tests__/custodyTransferEntryPoints.test.ts
 */

import { it as __vitestIt, expect as __vitestExpect } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

async function main() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const scanPath = path.resolve(here, '../ScanWorkspace.tsx');
  const scanSrc = fs.readFileSync(scanPath, 'utf8');
  const inventoryPath = path.resolve(here, '../../Inventory.tsx');
  const inventorySrc = fs.readFileSync(inventoryPath, 'utf8');
  const modalPath = path.resolve(here, '../../../components/inventory/CustodyTransferModal.tsx');
  const modalSrc = fs.readFileSync(modalPath, 'utf8');
  const apiPath = path.resolve(here, '../../../services/api.ts');
  const apiSrc = fs.readFileSync(apiPath, 'utf8');

  section('Finding #1 — ScanWorkspace exposes a staff-transfer action');

  await test('the staff target picker is fetched only for a role holding canTransferInventoryCustody', () => {
    const idx = scanSrc.indexOf('userService\n    .getClinicStaff(');
    const start = Math.max(0, idx - 400);
    const body = scanSrc.slice(start, idx);
    assert.match(body, /canTransferInventoryCustody\(user\)/);
  });

  await test('the fetch requires a single concrete clinic — GET /users/clinic-staff needs a clinicId', () => {
    const idx = scanSrc.indexOf('userService\n    .getClinicStaff(');
    const body = scanSrc.slice(Math.max(0, idx - 400), idx);
    assert.match(body, /selectedClinicId === 'all'/);
  });

  await test('the transfer button calls the EXISTING inventoryCustodyService.transfer — not a new endpoint', () => {
    assert.match(
      scanSrc,
      /inventoryCustodyService\.transfer\(\{ custodyRecordIds: ids, toCustodianUserId: selectedStaffTargetId \}\)/,
    );
  });

  await test('the transfer button operates on actionableIds (scanned custody records), same as every other bulk action', () => {
    // EPIC-05-UX-CONV-001C-R2: applyBulkAction now takes an explicit ids
    // array (renderCustodyActionControls(ids) closes over it) instead of
    // reading `actionableIds` from closure, so the single-scan result card
    // can apply a custody action to just its own record without also
    // touching every other identified row still in the session (see the
    // "single mode does not leak stale rows" test below). The bottom bulk
    // bar still calls `renderCustodyActionControls(actionableIds)`, so this
    // button still operates on the full scanned-custody-record list.
    const idx = scanSrc.indexOf('toCustodianUserId: selectedStaffTargetId');
    const body = scanSrc.slice(Math.max(0, idx - 200), idx);
    assert.match(body, /applyBulkAction\(ids, \(ids\) =>/);
    assert.match(scanSrc, /renderCustodyActionControls\(actionableIds\)/);
  });

  await test('the button is disabled until a staff target is actually selected', () => {
    const idx = scanSrc.indexOf('toCustodianUserId: selectedStaffTargetId');
    const body = scanSrc.slice(Math.max(0, idx - 250), idx + 50);
    assert.match(body, /disabled=\{applying \|\| !selectedStaffTargetId\}/);
  });

  await test('pre-existing actions (assign-to-me, initiate-return, receive-return, handover) are untouched', () => {
    assert.match(scanSrc, /inventoryCustodyService\.transfer\(\{ custodyRecordIds: ids, toCustodianUserId: user!\.id \}\)/);
    assert.match(scanSrc, /inventoryCustodyService\.initiateReturn\(\{ custodyRecordIds: ids \}\)/);
    assert.match(scanSrc, /inventoryCustodyService\.receiveReturn\(ids\)/);
    assert.match(scanSrc, /inventoryCustodyService\.handover\(\{ custodyRecordIds: ids, toPractitionerUserId: selectedPractitionerId \}\)/);
  });

  section('Finding #3 — the product list can also start a transfer, not just the scanner');

  await test('the row action is gated by canTransferInventoryCustody(user) and requires the Pro module', () => {
    const idx = inventorySrc.indexOf('setTransferItem(item)');
    const body = inventorySrc.slice(Math.max(0, idx - 200), idx);
    // RBAC-UX-03: and not under All Clinics - the transfer modal addresses one clinic and has none there.
    assert.match(body, /inventoryModuleEnabled && selectedClinicId !== 'all' && canTransferInventoryCustody\(user\)/);
  });

  await test('CustodyTransferModal is rendered from Inventory.tsx, reusing the existing services (no duplicate transfer logic)', () => {
    assert.match(inventorySrc, /import CustodyTransferModal from '\.\.\/components\/inventory\/CustodyTransferModal';/);
    const idx = inventorySrc.indexOf('<CustodyTransferModal');
    assert.ok(idx >= 0, 'CustodyTransferModal is never rendered');
    const jsx = inventorySrc.slice(idx, idx + 300);
    assert.match(jsx, /item=\{transferItem\}/);
    assert.match(jsx, /onClose=\{\(\) => setTransferItem\(null\)\}/);
  });

  await test('CRITICAL RULE: the modal fetches concrete WAREHOUSE custody records for the item — never the item aggregate', () => {
    assert.match(
      modalSrc,
      /inventoryCustodyService\.getAll\(\{ itemId: item\.id, location: 'WAREHOUSE' \}\)/,
    );
    assert.ok(
      !modalSrc.includes('inventoryService.update') && !modalSrc.includes('inventoryService.adjustStock'),
      'the modal must never call an item-level stock mutation',
    );
  });

  await test('the transfer call only ever carries user-SELECTED record ids, not the full eligible list', () => {
    assert.match(modalSrc, /const ids = Array\.from\(selectedIds\);/);
    assert.match(modalSrc, /custodyRecordIds: ids,\s*\r?\n\s*toCustodianUserId: selectedStaffId,/);
  });

  await test('the submit control is disabled until a SOURCE and a target (staff or, per Finding 4, practitioner) are both selected, and never while an entered quantity is invalid', () => {
    // EPIC-05-CUSTODY-QUANTITY-001 widened the source condition from
    // "selectedIds.size > 0" to "a record OR the warehouse-stock section is
    // selected" — MODE 3 has no custodyRecordId to put in selectedIds, so
    // requiring a selected record would have kept the exact production
    // dead-end this task fixes. EPIC-05-PROD-REMEDIATION-BATCH-001
    // (Finding 4) then split the single target field into two, keyed by
    // targetKind — the gate must require WHICHEVER one applies, never just
    // selectedStaffId, or the practitioner path could submit with no target
    // chosen at all. Everything else about the gate is unchanged: a target
    // is still mandatory, and BOTH quantity-validity guards (per-record and
    // stock) still block submission outright rather than letting an invalid
    // explicit value degrade into a full move.
    const idx = modalSrc.indexOf('const canSubmit =');
    assert.ok(idx >= 0, 'canSubmit is no longer declared');
    const body = modalSrc.slice(idx, idx + 400);
    assert.match(body, /selectedIds\.size > 0 \|\| \(stockSelected && showStockSection\)/);
    assert.match(body, /Boolean\(targetKind === 'practitioner' \? selectedHandoverId : selectedStaffId\)/);
    assert.match(body, /!submitting/);
    assert.match(body, /quantityInvalidIds\.size === 0/);
    assert.match(body, /!stockQuantityInvalid/);
  });

  await test('no mutation fires merely from opening the modal — records/staff/handover-targets/assignable-stock are only ever GET-fetched on mount', () => {
    // EPIC-05-CUSTODY-QUANTITY-001 adds a SECOND mutation (assignFromStock,
    // the MODE 3 leg). EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 4) adds a
    // THIRD (handover, the practitioner target kind's record-based leg). All
    // three are still confined to the submit path — the mount effect issues
    // only GETs (getAll x2, getClinicStaff, getAssignableStock,
    // getHandoverTargets) — which is the property this test actually guards.
    const mutationCalls = modalSrc.match(/inventoryCustodyService\.(transfer|assignFromStock|handover|initiateReturn|receiveReturn|consume)\(/g) ?? [];
    assert.deepEqual(
      mutationCalls.slice().sort(),
      ['inventoryCustodyService.assignFromStock(', 'inventoryCustodyService.handover(', 'inventoryCustodyService.transfer('],
      'the modal must call exactly the three assignment mutations, and only from the submit path',
    );
    const submitIdx = modalSrc.indexOf('const submitStockAssignment');
    assert.ok(submitIdx >= 0, 'submitStockAssignment is no longer declared');
    assert.ok(modalSrc.indexOf('inventoryCustodyService.transfer(') > submitIdx, 'the transfer call must live inside the submit path, not the mount effect');
    assert.ok(modalSrc.indexOf('inventoryCustodyService.assignFromStock(') > submitIdx, 'the stock assignment must live inside the submit path, not the mount effect');
    assert.ok(modalSrc.indexOf('inventoryCustodyService.handover(') > submitIdx, 'the handover call must live inside the submit path, not the mount effect');
    // The mount effect must remain read-only.
    const effectIdx = modalSrc.indexOf('setPhase(\'initial_loading\');');
    const effectBody = modalSrc.slice(effectIdx, modalSrc.indexOf('const toggleRecord'));
    assert.ok(!/\.transfer\(|\.assignFromStock\(|\.handover\(/.test(effectBody), 'the mount effect must issue no mutation');
  });

  section('Finding 4 (EPIC-05-PROD-REMEDIATION-BATCH-001) — practitioner handoff target is separate from staff transfer');

  await test('canHandover gates a distinct practitioner target kind, sourced from getHandoverTargets — never the generic staff list', () => {
    assert.match(modalSrc, /import\s*\{[^}]*canInitiateInventoryHandover[^}]*\}\s*from\s*'\.\.\/\.\.\/utils\/permissions';/);
    assert.match(modalSrc, /const canHandover = canInitiateInventoryHandover\(user\);/);
    assert.match(modalSrc, /userService\.getHandoverTargets\(clinicId as string\)/);
  });

  await test('the practitioner target kind submits via .handover() with toPractitionerUserId, never .transfer()', () => {
    const idx = modalSrc.indexOf("targetKind === 'practitioner'");
    const body = modalSrc.slice(idx, modalSrc.indexOf('setOutcomes(next);', idx));
    assert.match(body, /inventoryCustodyService\.handover\(\{\s*custodyRecordIds: ids,\s*toPractitionerUserId: selectedHandoverId,/);
  });

  await test('MODE 3 (raw warehouse stock assignment) is hidden for the practitioner target kind — assignWarehouseStockToStaff cannot target a handover-eligible recipient', () => {
    // EPIC-05-PROD-REMEDIATION-BATCH-002 (Defect C) factored the raw-stock
    // availability check into `hasAssignableRawStock` (reused by the new
    // practitioner guidance block), but the gating invariant this test
    // exists to pin — MODE 3 only for targetKind === 'staff' — is unchanged.
    assert.match(modalSrc, /const hasAssignableRawStock = isLotTracked \? assignableLots\.length > 0 : stockAssignableMax > 0;/);
    assert.match(modalSrc, /const showStockSection = targetKind === 'staff' && hasAssignableRawStock;/);
  });

  section('Shared contract — both entry points reuse the SAME backend endpoint');

  await test('src/services/api.ts declares exactly one custody transfer client method, used by both entry points', () => {
    const transferDecls = apiSrc.match(/transfer:\s*\(data:/g) ?? [];
    assert.equal(transferDecls.length, 1, 'exactly one transfer() client method should exist');
    assert.match(apiSrc, /api\.post\('\/inventory\/custody\/transfer', data\)/);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) throw new Error(`${failed} assertion group(s) failed`);
}

__vitestIt('runs every assertion', async () => { await main(); }, 60_000);
