/**
 * quantityStockCustodyHandoff.test.ts — EPIC-05-CUSTODY-QUANTITY-001, the
 * FRONTEND half: the three surfaces production reported as broken for a
 * quantity item with real warehouse stock but no custody record.
 *
 *   A) Inventory row "Personele Zimmetle" opened CustodyTransferModal, which
 *      only ever fetched EXISTING custody records and so always reported
 *      "Bu malzeme için depoda transfer uygun kayıt bulunamadı."
 *   B) Camera single-scan offered stock in/out/adjust + detail and NO custody
 *      action at all.
 *   C) The keyboard/barcode-reader running list showed the row and offered
 *      NOTHING — the bulk-action bar is fed only by rows carrying a real
 *      custodyRecordId, and an item-only row has none.
 *
 * Source regressions only (no rendering) — the same technique
 * custodyTransferEntryPoints.test.ts and inventoryScanActionHandoff.test.ts
 * already use for these large connected pages. What matters here is provable
 * from source: which source each surface offers, which permission gates it,
 * that the scan surfaces HAND OFF rather than reimplementing the mutation,
 * and — the invariant this whole task turns on — that no synthetic
 * custodyRecordId is ever minted for stock that has none.
 *
 * Run with: tsx src/pages/inventory/__tests__/quantityStockCustodyHandoff.test.ts
 *
 * NOTE ON CRLF: these sources use CRLF line endings, so each is normalized
 * before any window- or line-based reasoning below.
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
  const read = (rel: string) => fs.readFileSync(path.resolve(here, rel), 'utf8').replace(/\r\n/g, '\n');

  const modalSrc = read('../../../components/inventory/CustodyTransferModal.tsx');
  const scanSrc = read('../ScanWorkspace.tsx');
  const inventorySrc = read('../../Inventory.tsx');
  const apiSrc = read('../../../services/api.ts');
  const typesSrc = read('../../../components/inventory/inventoryApiTypes.ts');
  const labelsSrc = read('../../../components/inventory/custodyLabels.ts');
  const trLocale = JSON.parse(read('../../../locales/tr/inventory.json'));

  // ══════════════════════════════════════════════════════════════════════
  section('A. Inventory row — CustodyTransferModal offers the warehouse-stock source');
  // ══════════════════════════════════════════════════════════════════════

  await test('A1. the modal probes assignable warehouse stock on mount, alongside the two record fetches', () => {
    assert.match(modalSrc, /inventoryCustodyService\.getAssignableStock\(item\.id\)/);
    // Non-blocking: a failed probe must leave the pre-existing record-based
    // list working exactly as before.
    assert.match(modalSrc, /getAssignableStock\(item\.id\)\.catch\(\(\) => \(\{ data: null \}\)\)/);
  });

  await test('A2. THE PRODUCTION BUG: "nothing to transfer" now requires BOTH sources to be empty', () => {
    assert.match(
      modalSrc,
      /setPhase\(fetched\.length === 0 && stockOffer <= 0 \? 'initial_empty' : 'idle'\)/,
    );
  });

  // DELIBERATELY UPDATED in EPIC-05-TRACE-UNIT-001, and left STRONGER.
  //
  // The pre-existing assertion pinned "the offer is ZERO for LOT/SERIALIZED",
  // which was how "tracking types are not flattened" was enforced when the
  // bridge refused those types outright. The bridge now serves them — but it
  // still never FLATTENS them, because the operator must NAME the lot and the
  // offer is that lot's own remainder, not an anonymous item-level number.
  //
  // So the property is unchanged and the assertion follows it: a lot-tracked
  // item must offer NOTHING until a lot is chosen, and must never fall back to
  // `unmaterializedWarehouseStock` (which is the item's total across all lots
  // — offering it would be exactly the flattening this test exists to stop).
  await test('A3. a LOT/SERIALIZED item offers nothing until a lot is NAMED — never a flattened item-level number', () => {
    assert.match(modalSrc, /if \(isLotTracked\) return selectedLot\?\.unmaterializedQuantity \?\? 0;/);
    assert.match(modalSrc, /return assignable\.unmaterializedWarehouseStock;/);
    // Submission is blocked while a lot-tracked assignment has no lot.
    assert.match(modalSrc, /const stockLotMissing = stockSelected && showStockSection && isLotTracked && !selectedLot;/);
    assert.match(modalSrc, /!stockLotMissing/);
    // ...and the lot is sent ONLY for a lot-tracked item.
    assert.match(modalSrc, /\.\.\.\(isLotTracked \? \{ batchId: selectedLotId \} : \{\}\)/);
  });

  await test('A3b. only lots the BACKEND marked assignable are offered — the UI adds no rule of its own', () => {
    assert.match(modalSrc, /\(assignable\?\.lots \?\? \[\]\)\.filter\(\(lot\) => lot\.assignable\)/);
    // No client-side expiry/status re-derivation: the canonical guard is the
    // backend's assertBatchUsable, and a second copy here could disagree.
    assert.ok(
      !/expiryDate[^\n]*<[^\n]*Date\(\)/.test(modalSrc),
      'the modal must not re-derive expiry — it renders the flag the backend computed',
    );
  });

  await test('A3c. a SERIALIZED unit is assigned whole: exactly one unit, and no quantity input', () => {
    assert.match(modalSrc, /stockQuantity = isSerialized \? 1 :/);
    assert.match(modalSrc, /stockSelected && !stockOutcome\?\.ok && !isSerialized/);
  });

  await test('A4. NO SYNTHETIC CUSTODY RECORD: the stock source is its own section, never a row pushed into `records`', () => {
    // `records` may only ever be assigned from what the custody GETs returned.
    assert.match(modalSrc, /const fetched = \[\.\.\.warehouseRecords, \.\.\.heldRecords\];/);
    assert.match(modalSrc, /setRecords\(fetched\);/);
    assert.ok(
      !/setRecords\(\[[^\]]*stock/i.test(modalSrc),
      'the stock source must never be injected into the custody-record list',
    );
    // And it is rendered as its own block.
    assert.match(modalSrc, /data-testid="custody-transfer-stock-source"/);
  });

  await test('A5. the stock leg calls the dedicated endpoint — never /custody/transfer with a fabricated id', () => {
    assert.match(modalSrc, /inventoryCustodyService\.assignFromStock\(\{/);
    assert.match(modalSrc, /itemId: item\.id,/);
    // The transfer call still carries only real, user-selected record ids.
    assert.match(modalSrc, /const ids = Array\.from\(selectedIds\);/);
    assert.match(modalSrc, /custodyRecordIds: ids,/);
  });

  await test('A6. a stock-only submission skips the record call entirely rather than posting an empty id list', () => {
    assert.match(modalSrc, /ids\.length === 0\s*\n?\s*\?\s*\[\]/);
  });

  await test('A7. IDEMPOTENCY: the requestId is generated once and reused across retries, cleared only on success', () => {
    assert.match(modalSrc, /const stockRequestIdRef = useRef<string \| null>\(null\);/);
    assert.match(modalSrc, /if \(!stockRequestIdRef\.current\) stockRequestIdRef\.current = crypto\.randomUUID\(\);/);
    // Cleared AFTER the awaited call resolves — i.e. only on success. A
    // failure path must leave the key in place so a retry replays.
    const fnIdx = modalSrc.indexOf('const submitStockAssignment');
    const fnBody = modalSrc.slice(fnIdx, modalSrc.indexOf('const handleSubmit'));
    const awaitIdx = fnBody.indexOf('await inventoryCustodyService.assignFromStock(');
    const clearIdx = fnBody.indexOf('stockRequestIdRef.current = null;');
    const catchIdx = fnBody.indexOf('} catch (err: any) {');
    assert.ok(awaitIdx >= 0 && clearIdx >= 0 && catchIdx >= 0, 'expected structure is missing');
    assert.ok(clearIdx > awaitIdx, 'the key must not be cleared before the call resolves');
    assert.ok(clearIdx < catchIdx, 'the key must be cleared on the SUCCESS path only, never in catch');
  });

  await test('A8. an invalid stock quantity blocks submission rather than degrading into a full assignment', () => {
    assert.match(modalSrc, /parseCustodyQuantityInput\(stockQuantityInput, stockAssignableMax\)\.kind === 'invalid'/);
    assert.match(modalSrc, /!stockQuantityInvalid/);
  });

  await test('A9. a BLANK stock quantity means "assign the whole offered amount", matching the record inputs', () => {
    // EPIC-05-TRACE-UNIT-001 prefixed this with the serialized case (always
    // exactly 1, never a parsed input); the blank-means-full rule for every
    // other tracking type is unchanged and still asserted here.
    assert.match(
      modalSrc,
      /stockQuantity = isSerialized \? 1 : parsedStock\.kind === 'valid' \? parsedStock\.value : stockAssignableMax;/,
    );
  });

  // ══════════════════════════════════════════════════════════════════════
  section('B & C. Scan surfaces — one shared action set, no dead ends');
  // ══════════════════════════════════════════════════════════════════════

  await test('B1. ONE implementation: the item-only actions live in a shared ItemOnlyActions component', () => {
    assert.match(scanSrc, /function ItemOnlyActions\(\{/);
    const usages = scanSrc.match(/<ItemOnlyActions/g) ?? [];
    assert.equal(usages.length, 2, 'exactly two call sites: the single-scan card and the running-list row');
  });

  await test('B2. CAMERA SINGLE: the quantity card keeps stock in/out/adjust + detail AND gains the custody handoff', () => {
    const compIdx = scanSrc.indexOf('function ItemOnlyActions({');
    const compBody = scanSrc.slice(compIdx, scanSrc.indexOf('\n/**', compIdx + 10));
    for (const key of ['stockIn', 'stockOut', 'stockAdjust', 'itemDetail', 'assignToStaff']) {
      assert.match(compBody, new RegExp(`inventory:scan\\.actions\\.${key}`), `missing action: ${key}`);
    }
  });

  await test('C1. KEYBOARD/BARCODE READER: an item-only running-list row is no longer a dead end', () => {
    // The row previously rendered only the "identified, no custody" line.
    const rowIdx = scanSrc.indexOf("{row.status === 'identified' && !row.custodyRecord && (");
    assert.ok(rowIdx >= 0, 'the item-only running-list branch is gone');
    const rowBody = scanSrc.slice(rowIdx, rowIdx + 1600);
    assert.match(rowBody, /<ItemOnlyActions/);
    assert.match(rowBody, /itemId=\{row\.itemOnlyId\}/);
    assert.match(rowBody, /compact/);
  });

  await test('C2. the bulk-action bar is STILL fed only by rows carrying a real custodyRecordId', () => {
    // The regression this task must not introduce: a stock-only row entering
    // the custody bulk actions behind a fabricated id.
    assert.match(
      scanSrc,
      /const actionableRows = useMemo\(\s*\n\s*\(\) => rows\.filter\(\(r\) => r\.status === 'identified' && r\.custodyRecord\),/,
    );
    assert.match(scanSrc, /\(\) => actionableRows\.map\(\(r\) => r\.custodyRecord!\.id\),/);
    assert.match(scanSrc, /renderCustodyActionControls\(actionableIds\)/);
  });

  // EPIC-05-UX-MOBILE-CLINIC-001-R2: the handoff no longer navigates —
  // production found that navigating away unmounted the whole scan session,
  // so a "select a concrete clinic first" recovery meant losing the scan and
  // rescanning. CustodyTransferModal is now mounted IN PLACE inside
  // ScanWorkspace (the SAME component/props/service contract Inventory.tsx's
  // own row action uses), so the property this test guards — ScanWorkspace
  // itself never reimplements the assignment mutation — still holds; only
  // the mechanism (render, not navigate) changed.
  await test('B3/C3. NO DUPLICATE MUTATION LOGIC: the handoff mounts the EXISTING CustodyTransferModal in place; ScanWorkspace calls no assignment endpoint itself', () => {
    assert.match(scanSrc, /import CustodyTransferModal from '\.\.\/\.\.\/components\/inventory\/CustodyTransferModal';/);
    assert.ok(!scanSrc.includes("navigate(`/inventory?action=custody-transfer"), 'the handoff must no longer navigate away from the scan session');
    const idx = scanSrc.indexOf('<CustodyTransferModal');
    assert.ok(idx >= 0, 'CustodyTransferModal is never rendered');
    const jsx = scanSrc.slice(idx, idx + 400);
    assert.match(jsx, /clinicId=\{selectedClinicId\}/);
    assert.match(jsx, /onClose=\{\(\) => setCustodyTransferRowKey\(null\)\}/);
    assert.ok(
      !scanSrc.includes('assignFromStock'),
      'ScanWorkspace must never call the assignment endpoint itself — it hands off to the imported CustodyTransferModal',
    );
    assert.ok(
      !scanSrc.includes('getAssignableStock'),
      'ScanWorkspace must not re-derive assignable stock either',
    );
  });

  await test('B4/C4. every permission prop traces to its own predicate — the card FORWARDS, the list passes it directly', () => {
    // Two paths reach ItemOnlyActions: the running-list row passes the
    // predicate straight in, while SingleScanResultCard receives it as its
    // own prop and forwards it. So the rule is: every value ever bound to one
    // of these props is EITHER the predicate call itself OR the identical
    // pass-through name — never a broader reach-check (the exact asymmetry
    // the EPIC-05-UX-CONV-001C-R2 controller review flagged), and never a
    // hardcoded `true`.
    const uniformGates: Array<[string, string]> = [
      ['canAssignToStaff', 'canTransferInventoryCustody(user)'],
      ['canViewItemDetail', 'canManageInventory(user)'],
    ];
    for (const [prop, predicate] of uniformGates) {
      const bindings = [...scanSrc.matchAll(new RegExp(`${prop}=\\{([^}]*)\\}`, 'g'))].map((m) => m[1].trim());
      assert.ok(bindings.length >= 2, `${prop} should be bound at least twice, found ${bindings.length}`);
      for (const value of bindings) {
        assert.ok(
          value === predicate || value === prop,
          `${prop} is bound to "${value}" — expected either ${predicate} or the pass-through "${prop}"`,
        );
      }
      assert.ok(
        bindings.includes(predicate),
        `${prop} is never bound to its own predicate ${predicate} anywhere`,
      );
    }

    // EPIC-05-TRACE-UNIT-001-R6-R2: the three verb-specific stock props are
    // resolved per-clinic (fail-closed while the row's clinicId is still
    // unknown — see verbAllowedForRow), so their two DIRECT call sites bind
    // to different clinicId sources (rows[0] vs row) rather than one uniform
    // string. Still exactly two shapes total: the fail-closed wrapper call
    // (never a broader reach-check, never a bare `true`) OR the identical
    // pass-through name (SingleScanResultCard forwarding its own prop).
    const stockGates: Array<[string, RegExp]> = [
      ['canStockIn', /^verbAllowedForRow\(canRecordInventoryStockIn, user, (rows\[0\]|row)\.itemDetail\?\.clinicId\)$/],
      ['canStockOut', /^verbAllowedForRow\(canRecordInventoryStockOut, user, (rows\[0\]|row)\.itemDetail\?\.clinicId\)$/],
      ['canAdjust', /^verbAllowedForRow\(canAdjustInventoryStock, user, (rows\[0\]|row)\.itemDetail\?\.clinicId\)$/],
    ];
    for (const [prop, predicatePattern] of stockGates) {
      const bindings = [...scanSrc.matchAll(new RegExp(`${prop}=\\{([^}]*)\\}`, 'g'))].map((m) => m[1].trim());
      assert.equal(bindings.length, 3, `${prop} should be bound exactly three times (2 direct call sites + 1 forward), found ${bindings.length}`);
      let directCallCount = 0;
      for (const value of bindings) {
        if (value === prop) continue; // the forward inside SingleScanResultCard
        assert.match(value, predicatePattern, `${prop} is bound to "${value}" — expected the fail-closed verbAllowedForRow(...) wrapper or the pass-through "${prop}"`);
        directCallCount += 1;
      }
      assert.equal(directCallCount, 2, `${prop} should have exactly 2 direct verbAllowedForRow(...) call sites (SingleScanResultCard's own call + the running-list row's own call)`);
    }

    // And the two ItemOnlyActions call sites really do bind all five.
    const usageBlocks = scanSrc.split('<ItemOnlyActions').slice(1);
    assert.equal(usageBlocks.length, 2);
    for (const block of usageBlocks) {
      const props = block.slice(0, 700);
      for (const [prop] of [...uniformGates, ...stockGates]) assert.match(props, new RegExp(`${prop}=\\{`), `${prop} missing at a call site`);
    }
  });

  await test('B5/C5. UNAUTHORIZED STAYS HIDDEN: the component renders nothing when no predicate holds', () => {
    // EPIC-05-INV-PROC-CONSISTENCY-001 (A1) — `canStockIn` alone no longer
    // decides the null-render: a row whose GS1-aware "Stok Girişi Yap" button
    // covers the receive action suppresses the generic one via `hideStockIn`,
    // derived into `showStockIn`. The "fully unauthorized still hides"
    // invariant is unchanged (hideStockIn is false whenever canStockIn is
    // false, so showStockIn tracks canStockIn exactly in that case) — this
    // just widens the null-check to the derived flag.
    assert.match(
      scanSrc,
      /if \(!showStockIn && !canStockOut && !canAdjust && !canViewItemDetail && !canAssignToStaff\) return null;/,
    );
    // Each button is individually gated by ITS OWN verb-specific predicate
    // (EPIC-05-TRACE-UNIT-001-R6-R2) — a role holding only one verb (e.g.
    // FRONT_DESK: in/out but not adjust) sees only that button.
    const compIdx = scanSrc.indexOf('function ItemOnlyActions({');
    const compBody = scanSrc.slice(compIdx, scanSrc.indexOf('\n/**', compIdx + 10));
    assert.match(compBody, /\{canAssignToStaff && \(/);
    assert.match(compBody, /\{canViewItemDetail && \(/);
    assert.match(compBody, /\{showStockIn && \(/);
    assert.match(compBody, /\{canStockOut && \(/);
    assert.match(compBody, /\{canAdjust && \(/);
  });

  await test('B6. the camera R1 lock / re-scan behaviour is untouched', () => {
    assert.match(scanSrc, /if \(cameraMode === 'single'\) setCameraLocked\(true\);/);
    assert.match(scanSrc, /skipDuplicateCheck: cameraMode === 'single'/);
    assert.match(scanSrc, /const handleScanAgain = useCallback\(\(\) => setCameraLocked\(false\), \[\]\);/);
    assert.match(scanSrc, /cameraMode === 'single' && cameraLocked && rows\[0\]/);
  });

  // ══════════════════════════════════════════════════════════════════════
  section('D. Inventory.tsx — the deep-link target');
  // ══════════════════════════════════════════════════════════════════════

  await test('D1. ?action=custody-transfer opens the SAME CustodyTransferModal the row button opens', () => {
    assert.match(inventorySrc, /if \(action === 'custody-transfer'\) \{/);
    assert.match(inventorySrc, /\.then\(\(res\) => \{ setTransferItem\(res\.data\); \}\)/);
    // One modal, one state variable — no second assignment surface.
    assert.equal((inventorySrc.match(/<CustodyTransferModal/g) ?? []).length, 1);
  });

  await test('D2. the deep link is gated by exactly the pair the in-page row button uses', () => {
    const idx = inventorySrc.indexOf("if (action === 'custody-transfer') {");
    const body = inventorySrc.slice(idx, idx + 400);
    assert.match(body, /if \(!inventoryModuleEnabled \|\| selectedClinicId === 'all' \|\| !canTransferInventoryCustody\(user\)\) \{ consume\(\); return; \}/);
    // Same pair as the row button.
    const rowIdx = inventorySrc.indexOf('setTransferItem(item)');
    assert.match(
      inventorySrc.slice(Math.max(0, rowIdx - 200), rowIdx),
      /inventoryModuleEnabled && selectedClinicId !== 'all' && canTransferInventoryCustody\(user\)/,
    );
  });

  await test('D3. the item is re-fetched by id, never trusted from the scan, and the param is consumed once', () => {
    const idx = inventorySrc.indexOf("if (action === 'custody-transfer') {");
    const body = inventorySrc.slice(idx, idx + 400);
    assert.match(body, /inventoryService\s*\n?\s*\.getById\(itemId\)/);
    assert.match(body, /\.finally\(consume\)/);
  });

  await test('D4. an unrecognized action still falls through untouched (no behaviour change for existing links)', () => {
    assert.match(
      inventorySrc,
      /if \(!itemId \|\| \(!STOCK_ACTION_TYPES\[action\] && action !== 'item-detail' && action !== 'custody-transfer'\)\) return;/,
    );
  });

  // ══════════════════════════════════════════════════════════════════════
  section('E. Shared client contract and error surfacing');
  // ══════════════════════════════════════════════════════════════════════

  await test('E1. api.ts declares exactly one assignFromStock and one getAssignableStock', () => {
    assert.equal((apiSrc.match(/assignFromStock:\s*\(data:/g) ?? []).length, 1);
    assert.equal((apiSrc.match(/getAssignableStock:\s*\(itemId:/g) ?? []).length, 1);
    assert.match(apiSrc, /api\.post\('\/inventory\/custody\/assign-from-stock', data\)/);
    assert.match(apiSrc, /api\.get\(`\/inventory\/custody\/assignable-stock\/\$\{itemId\}`\)/);
  });

  await test('E2. the DTOs mirror the backend contract, including the non-batch single-result shape', () => {
    assert.match(typesSrc, /export interface AssignableWarehouseStockDto \{/);
    assert.match(typesSrc, /unmaterializedWarehouseStock: number;/);
    assert.match(typesSrc, /assignableFromStock: boolean;/);
    assert.match(typesSrc, /export interface StockAssignmentResultDto \{/);
    assert.match(typesSrc, /replayed: boolean;/);
  });

  await test('E3. every backend refusal code maps to a real, translated message — never a raw code', () => {
    // EPIC-05-TRACE-UNIT-001: STOCK_ASSIGNMENT_REQUIRES_QUANTITY_TRACKING is
    // retired — the bridge no longer refuses LOT/SERIALIZED outright, so the
    // backend cannot emit it any more. The refusals that replaced it (plus the
    // lot-resolution and expiry ones the lot-aware path can now return) are
    // listed instead, so every code a caller can actually receive still has a
    // real translated message rather than a raw string.
    const codes = [
      'INSUFFICIENT_WAREHOUSE_STOCK',
      'ASSIGNMENT_REQUEST_ID_CONFLICT',
      'ITEM_NOT_FOUND',
      'INVALID_TRANSFER_QUANTITY',
      'SERIALIZED_CUSTODY_NOT_SPLITTABLE',
      'STOCK_ASSIGNMENT_REQUIRES_BATCH',
      'STOCK_ASSIGNMENT_BATCH_NOT_APPLICABLE',
      'BATCH_NOT_FOUND',
      'BATCH_NOT_ASSIGNABLE',
      'SERIALIZED_BATCH_NOT_A_SINGLE_UNIT',
      'INVENTORY_BATCH_EXPIRED',
    ];
    for (const code of codes) {
      const match = labelsSrc.match(new RegExp(`${code}: '([^']+)'`));
      assert.ok(match, `${code} has no i18n mapping`);
      // Resolve the key path against the real tr bundle.
      const keyPath = match![1].replace(/^inventory:/, '').split('.');
      let node: any = trLocale;
      for (const part of keyPath) {
        assert.ok(node && typeof node === 'object' && part in node, `${match![1]} is missing from tr/inventory.json`);
        node = node[part];
      }
      assert.equal(typeof node, 'string', `${match![1]} does not resolve to a string`);
      assert.ok(node.length > 0, `${match![1]} is empty`);
    }
  });

  await test('E4. the stock-source section\'s own strings exist in the tr bundle', () => {
    for (const key of ['title', 'available', 'hint']) {
      assert.equal(typeof trLocale.custody.transferModal.stockSource[key], 'string');
    }
    assert.equal(typeof trLocale.scan.actions.assignToStaff, 'string');
  });

  console.log(`\n${'─'.repeat(60)}`);
  console.log(`quantityStockCustodyHandoff: ${passed} passed, ${failed} failed`);
  if (failed > 0) throw new Error(`${failed} assertion group(s) failed`);
}

__vitestIt('runs every assertion', async () => { await main(); }, 60_000);
