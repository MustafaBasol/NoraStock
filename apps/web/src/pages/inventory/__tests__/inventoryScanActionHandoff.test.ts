/**
 * inventoryScanActionHandoff.test.ts — EPIC-05-UX-CONV-001C-R2: the
 * single-scan result card's action handoff (Stok Girişi/Çıkışı/Düzeltme,
 * Ürün Detayı) deep-links into the EXISTING /inventory page instead of
 * ScanWorkspace reimplementing TransactionModal/ItemFormModal. This proves,
 * from source, that Inventory.tsx's ?action= handling:
 *   - re-fetches the item by id rather than trusting anything scan-derived
 *   - re-applies the same permission gates the manual row buttons use
 *   - opens the SAME modals the manual row buttons open (no duplicate form)
 *   - strips the query params once consumed
 *
 * Source regressions only (no rendering) — same technique as
 * custodyTransferEntryPoints.test.ts and mainLayoutStockProGate.test.ts,
 * since Inventory.tsx is a large connected page not worth mounting for this.
 *
 * Run with: tsx src/pages/inventory/__tests__/inventoryScanActionHandoff.test.ts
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
  const inventoryPath = path.resolve(here, '../../Inventory.tsx');
  const inventorySrc = fs.readFileSync(inventoryPath, 'utf8').split('\r\n').join('\n');
  const scanPath = path.resolve(here, '../ScanWorkspace.tsx');
  const scanSrc = fs.readFileSync(scanPath, 'utf8').split('\r\n').join('\n');

  section('Inventory.tsx — the ?action=stock-in|stock-out|stock-adjust deep link');

  await test('the three stock actions map to TransactionModal types via the existing addTransaction endpoint (no new endpoint)', () => {
    assert.match(inventorySrc, /'stock-in':\s*'in'/);
    assert.match(inventorySrc, /'stock-out':\s*'out'/);
    assert.match(inventorySrc, /'stock-adjust':\s*'adjustment'/);
  });

  await test('a stock action re-fetches the item by id via the existing GET /inventory/:id, never trusting scan-derived data, and gates the SAME fetched item (never a pre-fetch check on the global role alone)', () => {
    const idx = inventorySrc.indexOf('setTxInitialType(requestedType);\n        setTxItem(item);');
    assert.ok(idx > -1, 'expected the stock-action branch to set txItem from the getById response, after the permission check on that same response');
    const body = inventorySrc.slice(Math.max(0, idx - 450), idx);
    assert.match(body, /inventoryService\s*\.getById\(itemId\)/);
    assert.match(body, /const item = res\.data;/);
  });

  await test('a stock action is gated by the VERB-SPECIFIC predicate for its own requested type, resolved against the FETCHED item\'s own clinicId (EPIC-05-TRACE-UNIT-001-R6-R2 controller review: per-clinic effective role, not the global role) — a mirror of POST /inventory/:id/transactions\'s canRecordInventoryTransactionType, not the broader canViewInventory() menu-visibility check nor a single all-types predicate', () => {
    const idx = inventorySrc.indexOf('setTxInitialType(requestedType);\n        setTxItem(item);');
    const body = inventorySrc.slice(Math.max(0, idx - 450), idx);
    assert.match(body, /canAdjustInventoryStock\(user, item\.clinicId\)/);
    assert.match(body, /canRecordInventoryStockOut\(user, item\.clinicId\)/);
    assert.match(body, /canRecordInventoryStockIn\(user, item\.clinicId\)/);
    assert.doesNotMatch(body, /canViewInventory\(user\)/);
  });

  await test('TransactionModal renders with the deep-linked initialType, defaulting every pre-existing caller to "in"', () => {
    assert.match(inventorySrc, /<TransactionModal[\s\S]{0,120}initialType=\{txInitialType\}/);
    assert.match(inventorySrc, /initialType\?:\s*'in'\s*\|\s*'out'\s*\|\s*'adjustment'/);
    assert.match(inventorySrc, /type:\s*\(initialType\s*\?\?\s*'in'\)/);
  });

  await test('the manual "add transaction" call sites still default to type "in", never leaking a stale deep-linked type', () => {
    // 2 (table row + the "Düşük Stok" alert card) -> 3 (EPIC-05-UX-MOB-001):
    // the list tab's new < sm mobile card list adds a THIRD manual call site
    // reusing the exact same `setTxInitialType('in'); setTxItem(item)` reset
    // — same handler, same data, different presentation only.
    const matches = [...inventorySrc.matchAll(/setTxInitialType\('in'\);\s*setTxItem\(item\)/g)];
    assert.equal(matches.length, 3, 'expected all three manual call sites (table row, mobile card, alert card) to reset txInitialType to "in"');
  });

  section('Inventory.tsx — the ?action=item-detail deep link');

  // EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section A) changed this block from a
  // pre-fetch `if (!isAdmin) return;` gate to a "fetch first, then gate on
  // the item's OWN clinicId" pattern (canManageInventoryProduct), matching
  // the stock-in/out/adjust deep link below and the per-row Edit button —
  // WAREHOUSE_MANAGER's edit access is per-clinic, not the org-wide isAdmin
  // this used to check. The explanatory comment this added also pushed the
  // block past the OLD 500-char slice window this suite used to assert
  // against; sliced to the next `if (action === 'custody-transfer')` branch
  // instead, an unambiguous end marker.
  const itemDetailIdx = inventorySrc.indexOf("if (action === 'item-detail')");
  const itemDetailBody = inventorySrc.slice(
    itemDetailIdx,
    inventorySrc.indexOf("if (action === 'custody-transfer')", itemDetailIdx),
  );

  await test('item-detail opens the SAME ItemFormModal the manual edit-pencil button opens (setEditItem + setShowItemForm), not a new detail view', () => {
    assert.ok(itemDetailIdx > -1);
    assert.match(itemDetailBody, /setEditItem\(res\.data\)/);
    assert.match(itemDetailBody, /setShowItemForm\(true\)/);
  });

  await test('item-detail is gated by canManageInventoryProduct(user, res.data.clinicId) — the per-clinic mirror of the manual edit-pencil button\'s own gate, checked AFTER the item is fetched (never a pre-fetch isAdmin check)', () => {
    assert.match(itemDetailBody, /if \(!canManageInventoryProduct\(user, res\.data\.clinicId\)\) return;/);
    assert.doesNotMatch(itemDetailBody, /if \(!isAdmin\)/);
    // The gate must run AFTER inventoryService.getById(itemId), inside the
    // .then() — never before the fetch (which would need a pre-fetch clinicId
    // this deep link does not have).
    const fetchIdx = itemDetailBody.indexOf('inventoryService');
    const gateIdx = itemDetailBody.indexOf('canManageInventoryProduct(user, res.data.clinicId)');
    assert.ok(fetchIdx > -1 && gateIdx > fetchIdx, 'the permission gate must run after the item fetch, not before it');
  });

  section('Inventory.tsx — deep link hygiene');

  await test('the action/itemId params are consumed and stripped so a refresh does not reopen the modal', () => {
    assert.match(inventorySrc, /next\.delete\('action'\);\s*next\.delete\('itemId'\);/);
  });

  await test('a stock/detail deep link never bypasses TransactionModal/ItemFormModal — no new mutation endpoint is introduced', () => {
    // The stock-action branch only ever calls inventoryService.getById to
    // populate txItem/editItem for the EXISTING modals; it must not call
    // addTransaction/update/create directly from inside the effect.
    const idx = inventorySrc.indexOf('const STOCK_ACTION_TYPES');
    const effectEnd = inventorySrc.indexOf('}, [searchParams, setSearchParams, isAdmin, canImportStock, inventoryModuleEnabled, user, selectedClinicId]);');
    assert.ok(idx > -1 && effectEnd > idx);
    const body = inventorySrc.slice(idx, effectEnd);
    assert.doesNotMatch(body, /inventoryService\.(addTransaction|update|create)\(/);
  });

  section('ScanWorkspace.tsx — the caller side of the handoff');

  await test('ScanWorkspace navigates to the stock-action deep links, never mutating inventory directly for a quantity-based item', () => {
    assert.match(scanSrc, /`\/inventory\?action=\$\{action\}&itemId=\$\{encodeURIComponent\(itemId\)\}`/);
    // Scoped to the two handoff handlers themselves (mirrors how the
    // Inventory.tsx test above scopes to its own effect body) — NOT the
    // whole file. EPIC-05-GS1-UDI-001-R5 gives ScanWorkspace exactly one
    // deliberate exception to "never mutates inventory directly":
    // inventoryService.create() for the unknown-GTIN "Yeni Ürün Oluştur"
    // exit, covered by its own tests below. That exception must not silence
    // this one: stock-in/out/adjust and item-detail still ONLY navigate.
    const start = scanSrc.indexOf('const handleOpenTransaction = useCallback');
    const end = scanSrc.indexOf('const handleAssignToStaff = useCallback');
    assert.ok(start > -1 && end > start, 'handleOpenTransaction..handleAssignToStaff span not found — update this regression');
    const body = scanSrc.slice(start, end);
    assert.doesNotMatch(body, /inventoryService\.(addTransaction|update|create)\(/);
  });

  await test('ScanWorkspace navigates to the item-detail deep link', () => {
    assert.match(scanSrc, /`\/inventory\?action=item-detail&itemId=\$\{encodeURIComponent\(itemId\)\}`/);
  });

  section('ScanWorkspace.tsx — EPIC-05-GS1-UDI-001-R5: the ONE deliberate exception');

  await test('the unknown-GTIN create-product exit calls inventoryService.create() directly, in place — it no longer navigates to ?action=new-item&gtin=', () => {
    // The old deep-link mechanism is gone for this exit specifically: a
    // navigation would drop the parsed GS1 package context (lot/manufacture/
    // expiry/serial) this task exists to preserve. See handleGs1OpenCreate's
    // own header comment for why. Matched as an actual navigate() CALL, not
    // a bare substring — a doc comment elsewhere in this file legitimately
    // references Inventory.tsx's OWN, still-existing `?action=new-item&gtin=`
    // deep link (a different, unrelated entry point; see InventoryItemFormModal's
    // `prefillName` doc comment) when explaining why the name default is not
    // tied to `prefillGtin` alone.
    assert.doesNotMatch(scanSrc, /navigate\(`\/inventory\?action=new-item&gtin=/);
    assert.match(scanSrc, /const res = await inventoryService\.create\(\s*gs1PermissionClinicId \? \{ \.\.\.data, clinicId: gs1PermissionClinicId \} : data,\s*\);/);
  });

  await test('EPIC-05-GS1-UDI-002-R1: the unknown-GTIN create explicitly propagates the selected clinic, never trusting a body/query fallback the way this route\'s server side does', () => {
    // Scoped to the create-call expression itself, not the whole file — this
    // must not become a vacuous "inventoryService.create exists somewhere"
    // assertion. gs1PermissionClinicId is already '' on "Tüm Klinikler" (see
    // its own definition above), so the ternary is the guard against sending
    // a literal empty-string clinicId.
    const idx = scanSrc.indexOf('const res = await inventoryService.create(');
    assert.ok(idx > -1, 'unknown-GTIN create call not found');
    const body = scanSrc.slice(idx, idx + 200);
    assert.match(body, /gs1PermissionClinicId \? \{ \.\.\.data, clinicId: gs1PermissionClinicId \} : data/);
  });

  await test('creating the item never reaches the stock/batch endpoints — only the pre-existing Gs1ReceiveModal confirmation may', () => {
    const start = scanSrc.indexOf('const resolveGs1RowToItem = useCallback');
    const end = scanSrc.indexOf('const handleOpenTransaction = useCallback');
    assert.ok(start > -1 && end > start, 'resolveGs1RowToItem..handleOpenTransaction span not found — update this regression');
    const body = scanSrc.slice(start, end);
    assert.doesNotMatch(body, /inventoryBatchService\.receive\(/);
  });

  section('ScanWorkspace.tsx — per-verb custody permission gating (controller review fix)');

  await test('renderCustodyActionControls gates each button by the predicate mirroring its own backend verb, not the broad canScanInventory reach-check', () => {
    const idx = scanSrc.indexOf('const renderCustodyActionControls = (ids: string[]) =>');
    const end = scanSrc.indexOf('if (moduleDisabled) return <ModuleNotEntitled />;');
    assert.ok(idx > -1 && end > idx);
    const body = scanSrc.slice(idx, end);
    assert.match(body, /canTransferInventoryCustody\(user\) && \(\s*<button[\s\S]{0,500}assignToMe/);
    assert.match(body, /canReturnHeldCustody\(user\) && \(\s*<button[\s\S]{0,500}initiateReturn/);
    assert.match(body, /canReceiveCustodyReturn\(user\) && \(\s*<button[\s\S]{0,500}receiveReturn/);
    assert.match(body, /canInitiateInventoryHandover\(user\) && practitioners\.length > 0/);
    assert.match(body, /canTransferInventoryCustody\(user\) && staffTargets\.length > 0/);
  });

  console.log(`\n${'─'.repeat(60)}`);
  console.log(`inventoryScanActionHandoff: ${passed} passed, ${failed} failed`);
  if (failed > 0) throw new Error(`${failed} assertion group(s) failed`);
}

__vitestIt('runs every assertion', async () => { await main(); }, 60_000);
