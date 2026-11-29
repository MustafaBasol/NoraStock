/**
 * custodyHubMyCustodyGate.test.ts — EPIC-05-UX-CONV-001 hotfix.
 *
 * CustodyHub previously rendered both the "Zimmet Panosu" (board) and
 * "Zimmetlerim" (mine) tabs for EVERY role that could open the hub at all
 * (canViewInventoryCustody()), including WAREHOUSE_STAFF/WAREHOUSE_MANAGER —
 * neither holds `inventory.assigned.read`, so clicking "Zimmetlerim" 403'd on
 * GET /inventory/custody/mine. This is a source regression (same technique as
 * custodyTransferEntryPoints.test.ts): CustodyHub renders two large connected
 * pages and isn't worth mounting for this, but the gating predicate and its
 * wiring are fully provable from source.
 *
 * Run with: tsx src/pages/inventory/__tests__/custodyHubMyCustodyGate.test.ts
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
  const hubSrc = fs.readFileSync(path.resolve(here, '../CustodyHub.tsx'), 'utf8');

  section('CustodyHub gates "Zimmetlerim" on canViewMyCustody(), not canViewInventoryCustody()');

  await test('CustodyHub imports canViewMyCustody from utils/permissions', () => {
    assert.match(hubSrc, /import \{ canViewMyCustody, canViewWarehouseSelfCustody \} from '\.\.\/\.\.\/utils\/permissions';/);
  });

  await test('canMine is computed from canViewMyCustody(user), not hardcoded true', () => {
    assert.match(hubSrc, /const canMine = canViewMyCustody\(user\);/);
  });

  await test('the "mine" tab button only renders when canMine is true', () => {
    const btnIdx = hubSrc.indexOf("selectTab('mine')");
    const before = hubSrc.slice(Math.max(0, btnIdx - 200), btnIdx);
    assert.match(before, /\{canMine && \(/);
  });

  await test('selectTab refuses to switch to "mine" when canMine is false, even if called directly', () => {
    const idx = hubSrc.indexOf('const selectTab = (next: Tab) => {');
    const body = hubSrc.slice(idx, idx + 200);
    assert.match(body, /if \(next === 'mine' && !canMine\) return;/);
  });

  await test('the initial tab from a ?tab=mine URL is rejected when canMine is false — falls back to board', () => {
    const idx = hubSrc.indexOf('const initialTabAllowed =');
    const body = hubSrc.slice(idx, idx + 300);
    assert.match(body, /\(initialTab === 'mine' && canMine\)/);
    assert.match(hubSrc, /const \[tab, setTab\] = useState<Tab>\(initialTabAllowed \? \(initialTab as Tab\) : 'board'\);/);
  });

  await test('the rendered page falls back to CustodyBoard whenever canMine is false, regardless of `tab` state', () => {
    assert.match(hubSrc, /const showBoard = tab === 'board' \|\| \(tab === 'mine' && !canMine\) \|\| \(tab === 'warehouseMine' && !canWarehouseMine\);/);
    assert.match(hubSrc, /\{showBoard \? <CustodyBoard \/> : tab === 'mine' \? <MyCustody \/> : <WarehouseCustodyMine \/>\}/);
  });

  section('CustodyHub gates "Elimdekiler" (warehouse self-custody) on canViewWarehouseSelfCustody(), a THIRD, mutually-exclusive tab');

  await test('canWarehouseMine is computed from canViewWarehouseSelfCustody(user)', () => {
    assert.match(hubSrc, /const canWarehouseMine = canViewWarehouseSelfCustody\(user\);/);
  });

  await test('the "warehouseMine" tab button only renders when canWarehouseMine is true', () => {
    const btnIdx = hubSrc.indexOf("selectTab('warehouseMine')");
    const before = hubSrc.slice(Math.max(0, btnIdx - 200), btnIdx);
    assert.match(before, /\{canWarehouseMine && \(/);
  });

  await test('selectTab refuses to switch to "warehouseMine" when canWarehouseMine is false, even if called directly', () => {
    const idx = hubSrc.indexOf('const selectTab = (next: Tab) => {');
    const body = hubSrc.slice(idx, idx + 300);
    assert.match(body, /if \(next === 'warehouseMine' && !canWarehouseMine\) return;/);
  });

  await test('the initial tab from a ?tab=warehouseMine URL is rejected when canWarehouseMine is false — falls back to board', () => {
    const idx = hubSrc.indexOf('const initialTabAllowed =');
    const body = hubSrc.slice(idx, idx + 300);
    assert.match(body, /\(initialTab === 'warehouseMine' && canWarehouseMine\)/);
  });

  await test('CustodyHub renders WarehouseCustodyMine.tsx — a SEPARATE component from MyCustody.tsx, never the practitioner page for this tab', () => {
    assert.match(hubSrc, /import WarehouseCustodyMine from '\.\/WarehouseCustodyMine';/);
    assert.ok(!hubSrc.includes('<WarehouseCustodyMine /> : <MyCustody />'), 'the two tabs must never be swapped');
  });

  await test('canMine and canWarehouseMine gate mutually exclusive tabs (WAREHOUSE_STAFF/WAREHOUSE_MANAGER never see "Zimmetlerim")', () => {
    // Structural proof, not a role-truth-table duplicate (that lives in
    // canViewMyCustody.test.ts): the two predicates are computed
    // independently and each button is independently gated, so nothing here
    // forces them to be mutually exclusive by ACCIDENT — canViewMyCustody.test.ts's
    // own "the two predicates actually differ" case is what proves the sets
    // are disjoint today.
    assert.match(hubSrc, /const canMine = canViewMyCustody\(user\);/);
    assert.match(hubSrc, /const canWarehouseMine = canViewWarehouseSelfCustody\(user\);/);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) throw new Error(`${failed} assertion group(s) failed`);
}

__vitestIt('runs every assertion', async () => { await main(); }, 60_000);
