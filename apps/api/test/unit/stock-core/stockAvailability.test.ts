// Ported from NoraMedi server/src/tests/inventoryStockAvailability.test.ts @35fe2b53 — pure half only (node:assert → vitest). The source-regression half (readFileSync of routes/inventory.ts) is replaced by behavioural DB assertions in test/db/stock-core/itemCrud.test.ts.
import { computeWarehouseAvailableStock } from '../../../src/services/inventory/stockAvailability.js';
import { it } from 'vitest';
import assert from 'node:assert/strict';

// vitest adapter for the NoraMedi node:assert scripts: `test`/`section` keep the
// original call shape so every assertion below is carried over verbatim.
let currentSection = '';
const section = (title: string) => { currentSection = title; };
const test = (name: string, fn: () => void | Promise<void>): void => {
  it(currentSection ? `${currentSection} :: ${name}` : name, fn);
};

section('── computeWarehouseAvailableStock: pure arithmetic ──────────────────────');

await test('an item never custody-transferred (heldOutsideWarehouse: 0) is fully available — equals currentStock exactly', () => {
  assert.equal(computeWarehouseAvailableStock({ currentStock: 80, heldOutsideWarehouse: 0 }), 80);
});

await test('the task\'s own worked example: total 80, 20 held outside the warehouse -> 60 available', () => {
  assert.equal(computeWarehouseAvailableStock({ currentStock: 80, heldOutsideWarehouse: 20 }), 60);
});

await test('returning 10 to the warehouse (held-outside drops from 20 to 10) raises availability from 60 to 70, total unchanged', () => {
  const beforeReturn = computeWarehouseAvailableStock({ currentStock: 80, heldOutsideWarehouse: 20 });
  const afterReturn = computeWarehouseAvailableStock({ currentStock: 80, heldOutsideWarehouse: 10 });
  assert.equal(beforeReturn, 60);
  assert.equal(afterReturn, 70);
});

await test('consuming 10 through the canonical consumption flow (currentStock AND held-outside both drop by 10) leaves availability unchanged, only the total moves', () => {
  const before = computeWarehouseAvailableStock({ currentStock: 80, heldOutsideWarehouse: 10 });
  const after = computeWarehouseAvailableStock({ currentStock: 70, heldOutsideWarehouse: 0 });
  assert.equal(before, 70);
  assert.equal(after, 70, 'availability is unchanged: the consumed unit left both the total AND the held-elsewhere bucket together');
});

await test('an item with 100% of its stock held outside the warehouse has zero warehouse-available stock', () => {
  assert.equal(computeWarehouseAvailableStock({ currentStock: 30, heldOutsideWarehouse: 30 }), 0);
});

