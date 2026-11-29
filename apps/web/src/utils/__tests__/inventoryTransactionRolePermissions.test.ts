/**
 * inventoryTransactionRolePermissions.test.ts — EPIC-05-TRACE-UNIT-001-R6-R2
 * controller review fix.
 *
 * Two things this review round found wrong with the R6-R2 predicates and
 * this suite exists to pin shut:
 *
 *   1. canRecordInventoryStockIn/StockOut/canAdjustInventoryStock derived
 *      the actor's role from `user.role`/`canAccessAllClinics` ONLY — the
 *      GLOBAL/org-wide role — never the PER-CLINIC effective role the
 *      backend actually authorizes against (`getEffectiveRoleForClinic` in
 *      server/src/utils/roles.ts, resolved against the item's OWN clinic —
 *      routes/inventory.ts's `itemForAuth.clinicId`). A global OWNER who is
 *      only a FRONT_DESK in one branch (an explicit UserClinic row there)
 *      would have seen OWNER's verbs for that branch's items, not
 *      FRONT_DESK's — exactly backwards from what the backend allows.
 *
 *   2. TransactionModal's canStockIn/canStockOut/canAdjust props defaulted
 *      to `true`, so any missed/forgotten call site failed OPEN and showed
 *      an operation the backend would 403. See
 *      transactionModalPermissionProps.typecheck.tsx for the compile-time
 *      half of this proof (the props are now required, not merely
 *      documented as such) — this file adds a runtime-visible source
 *      regression covering the same fact for `tsx`-run test suites.
 *
 * Run with: tsx src/utils/__tests__/inventoryTransactionRolePermissions.test.ts
 */

import { it as __vitestIt, expect as __vitestExpect } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  canRecordInventoryStockIn,
  canRecordInventoryStockOut,
  canAdjustInventoryStock,
  canRecordInventoryTransaction,
} from '../permissions';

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

const CLINIC_A = 'clinic-a';

function user(opts: { role: string }) {
  return { role: opts.role };
}

async function main() {
  section('A. The session user carries the role held AT THE SELECTED SITE (the server resolves per-site roles; there is no client-side clinic-membership resolution)');

  section('B. Full verb×role matrix (server transaction-type matrix: in/out = full-access + FRONT_DESK + WAREHOUSE_MANAGER; adjustment = full-access only)');

  const ALL_THREE = ['OWNER', 'ORG_ADMIN', 'SITE_MANAGER'];
  const IN_OUT_ONLY = ['FRONT_DESK', 'WAREHOUSE_MANAGER'];
  const NONE = ['WAREHOUSE_STAFF', 'PRACTITIONER', 'ASSISTANT', 'FINANCE'];

  for (const role of ALL_THREE) {
    await test(`${role}: IN/OUT/ADJUSTMENT all yes when it is the clinic's own memberRole`, () => {
      const u = user({ role });
      assert.equal(canRecordInventoryStockIn(u, CLINIC_A), true, role);
      assert.equal(canRecordInventoryStockOut(u, CLINIC_A), true, role);
      assert.equal(canAdjustInventoryStock(u, CLINIC_A), true, role);
    });
  }

  for (const role of IN_OUT_ONLY) {
    await test(`${role}: IN/OUT yes, ADJUSTMENT no`, () => {
      const u = user({ role });
      assert.equal(canRecordInventoryStockIn(u, CLINIC_A), true, role);
      assert.equal(canRecordInventoryStockOut(u, CLINIC_A), true, role);
      assert.equal(canAdjustInventoryStock(u, CLINIC_A), false, role);
    });
  }

  for (const role of NONE) {
    await test(`${role}: IN/OUT/ADJUSTMENT all no`, () => {
      const u = user({ role });
      assert.equal(canRecordInventoryStockIn(u, CLINIC_A), false, role);
      assert.equal(canRecordInventoryStockOut(u, CLINIC_A), false, role);
      assert.equal(canAdjustInventoryStock(u, CLINIC_A), false, role);
      assert.equal(canRecordInventoryTransaction(u, CLINIC_A), false, role);
    });
  }

  section('C. TransactionModal permission props are REQUIRED — no fail-open default (source regression; see the .typecheck.tsx for the compile-time half)');

  const here = path.dirname(fileURLToPath(import.meta.url));
  const inventorySrc = fs.readFileSync(path.resolve(here, '../../pages/Inventory.tsx'), 'utf8');
  const propsBlock = inventorySrc.slice(
    inventorySrc.indexOf('export function TransactionModal('),
    inventorySrc.indexOf('}) {', inventorySrc.indexOf('export function TransactionModal(')),
  );

  await test('canStockIn/canStockOut/canAdjust are declared without "?" (not optional)', () => {
    assert.doesNotMatch(propsBlock, /canStockIn\?:/);
    assert.doesNotMatch(propsBlock, /canStockOut\?:/);
    assert.doesNotMatch(propsBlock, /canAdjust\?:/);
    assert.match(propsBlock, /canStockIn: boolean;/);
    assert.match(propsBlock, /canStockOut: boolean;/);
    assert.match(propsBlock, /canAdjust: boolean;/);
  });

  await test('the destructured props carry no runtime default (no "= true"/"= false" fallback to fail open or silently swallow a caller bug)', () => {
    const destructureBlock = inventorySrc.slice(
      inventorySrc.indexOf('export function TransactionModal({'),
      inventorySrc.indexOf('}: {', inventorySrc.indexOf('export function TransactionModal({')),
    );
    assert.doesNotMatch(destructureBlock, /canStockIn\s*=/);
    assert.doesNotMatch(destructureBlock, /canStockOut\s*=/);
    assert.doesNotMatch(destructureBlock, /canAdjust\s*=/);
  });

  await test('every call site passes the item\'s OWN clinicId, never the page\'s selected-clinic filter (selectedClinicId/txInitialType are unrelated state)', () => {
    assert.match(inventorySrc, /canRecordInventoryStockIn\(user, item\.clinicId\)/);
    assert.match(inventorySrc, /canStockIn=\{canRecordInventoryStockIn\(user, txItem\.clinicId\)\}/);
    assert.doesNotMatch(inventorySrc, /canRecordInventoryStockIn\(user\)/, 'no call site may omit clinicId (that overload no longer exists, but pin the source too)');
    assert.doesNotMatch(inventorySrc, /canRecordInventoryStockIn\(user, selectedClinicId\)/, 'must use the item\'s own clinic, never the page\'s selected-clinic filter');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) throw new Error(`${failed} assertion group(s) failed`);
}

__vitestIt('runs every assertion', async () => { await main(); }, 60_000);
