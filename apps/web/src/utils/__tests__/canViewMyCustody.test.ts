/**
 * canViewMyCustody.test.ts — EPIC-05-UX-CONV-001 hotfix.
 *
 * canViewMyCustody() gates the "Zimmetlerim" ("My Custody") tab/route,
 * mirroring the backend's `inventory.assigned.read` (server/src/utils/
 * inventoryPermissions.ts). It must be STRICTLY NARROWER than
 * canViewInventoryCustody() (which also covers the Custody Board, gated on
 * `inventory.location.read`) — both warehouse roles hold location.read but
 * NOT assigned.read, and previously fell through canViewInventoryCustody()
 * into a "Zimmetlerim" tab that 403'd on open.
 *
 * Run with: tsx src/utils/__tests__/canViewMyCustody.test.ts
 */

import { it as __vitestIt, expect as __vitestExpect } from 'vitest';
import assert from 'node:assert/strict';
import { canViewMyCustody, canViewInventoryCustody } from '../permissions';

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

const ALL_ROLES = [
  'owner', 'org_admin', 'site_manager', 'practitioner', 'front_desk', 'finance',
  'assistant', 'warehouse_staff', 'warehouse_manager',
] as const;

const ASSIGNED_READ_ROLES = new Set(['owner', 'org_admin', 'site_manager', 'practitioner', 'assistant']);

async function main() {
  section('canViewMyCustody() mirrors backend inventory.assigned.read exactly');

  for (const role of ALL_ROLES) {
    await test(`${role}: canViewMyCustody() ${ASSIGNED_READ_ROLES.has(role) ? 'true' : 'false'}`, () => {
      assert.equal(canViewMyCustody({ role }), ASSIGNED_READ_ROLES.has(role));
    });
  }

  section('Both warehouse roles are explicitly excluded — the hotfix\'s actual regression');

  await test('WAREHOUSE_STAFF cannot view My Custody', () => {
    assert.equal(canViewMyCustody({ role: 'warehouse_staff' }), false);
  });

  await test('WAREHOUSE_MANAGER cannot view My Custody', () => {
    assert.equal(canViewMyCustody({ role: 'warehouse_manager' }), false);
  });

  section('canViewMyCustody() is strictly narrower than canViewInventoryCustody()');

  for (const role of ALL_ROLES) {
    await test(`${role}: canViewMyCustody() implies canViewInventoryCustody()`, () => {
      const mine = canViewMyCustody({ role });
      const custody = canViewInventoryCustody({ role });
      assert.ok(!mine || custody, `${role} can view My Custody but not the Custody hub at all`);
    });
  }

  await test('the two predicates actually differ (both warehouse roles see the hub but not My Custody)', () => {
    assert.equal(canViewInventoryCustody({ role: 'warehouse_staff' }), true);
    assert.equal(canViewMyCustody({ role: 'warehouse_staff' }), false);
    assert.equal(canViewInventoryCustody({ role: 'warehouse_manager' }), true);
    assert.equal(canViewMyCustody({ role: 'warehouse_manager' }), false);
  });

  await test('a null/undefined user FAILS CLOSED (no role fallback in NoraStock)', () => {
    assert.equal(canViewMyCustody(null), false);
    assert.equal(canViewMyCustody(undefined), false);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) throw new Error(`${failed} assertion group(s) failed`);
}

__vitestIt('runs every assertion', async () => { await main(); }, 60_000);
