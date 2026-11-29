// Ported from NoraMedi server/src/tests/inventoryUnitConversion.test.ts @35fe2b53 — node:assert script → vitest (every assertion kept).
/** US-05.2 purchase-unit <-> consumption-unit conversion math and validation rules (koli <-> adet). Pure, DB-free. */
import {
  computeQuantityInBaseUnit,
  isCoherentUnitConfiguration,
  isConsumptionUnitChangeBlocked,
  isConversionFactorChangeBlocked,
  isValidConversionFactor,
  isValidQuantity,
  InventoryUnitConversionError,
  resolveUnitRole,
} from '../../../src/services/inventory/inventoryUnitConversion.js';
import { it } from 'vitest';
import assert from 'node:assert/strict';

// vitest adapter for the NoraMedi node:assert scripts: `test`/`section` keep the
// original call shape so every assertion below is carried over verbatim.
let currentSection = '';
const section = (title: string) => { currentSection = title; };
const test = (name: string, fn: () => void | Promise<void>): void => {
  it(currentSection ? `${currentSection} :: ${name}` : name, fn);
};

const ITEM_WITH_CONVERSION = { purchaseUnitId: 'unit-koli', consumptionUnitId: 'unit-adet' };
const LEGACY_ITEM = { purchaseUnitId: null, consumptionUnitId: null };

section('── isValidConversionFactor ──────────────────────────────────────────');

await test('positive conversion factor is accepted', () => {
  assert.equal(isValidConversionFactor(100), true);
  assert.equal(isValidConversionFactor(1), true, 'factor of 1 is valid when purchase and consumption units are equivalent');
  assert.equal(isValidConversionFactor(0.5), true);
});

await test('zero conversion factor is rejected', () => {
  assert.equal(isValidConversionFactor(0), false);
});

await test('negative conversion factor is rejected', () => {
  assert.equal(isValidConversionFactor(-10), false);
});

await test('non-finite / non-numeric values are rejected', () => {
  assert.equal(isValidConversionFactor(NaN), false);
  assert.equal(isValidConversionFactor(Infinity), false);
  assert.equal(isValidConversionFactor(null), false);
  assert.equal(isValidConversionFactor('100'), false);
});

section('── resolveUnitRole ───────────────────────────────────────────────────');

await test('legacy item (no units configured) + omitted unitId → legacy role (backward-compatible)', () => {
  assert.equal(resolveUnitRole(LEGACY_ITEM, undefined), 'legacy');
  assert.equal(resolveUnitRole(LEGACY_ITEM, null), 'legacy');
});

await test('configured item + omitted unitId → INVENTORY_TRANSACTION_UNIT_REQUIRED (unitId is mandatory once units are configured)', () => {
  assert.throws(
    () => resolveUnitRole(ITEM_WITH_CONVERSION, undefined),
    (err: unknown) => err instanceof InventoryUnitConversionError && err.code === 'INVENTORY_TRANSACTION_UNIT_REQUIRED',
  );
  assert.throws(
    () => resolveUnitRole(ITEM_WITH_CONVERSION, null),
    (err: unknown) => err instanceof InventoryUnitConversionError && err.code === 'INVENTORY_TRANSACTION_UNIT_REQUIRED',
  );
});

await test('partially-configured item (only purchaseUnitId set) + omitted unitId → also INVENTORY_TRANSACTION_UNIT_REQUIRED (fail-safe, not legacy passthrough)', () => {
  assert.throws(
    () => resolveUnitRole({ purchaseUnitId: 'unit-koli', consumptionUnitId: null }, undefined),
    (err: unknown) => err instanceof InventoryUnitConversionError && err.code === 'INVENTORY_TRANSACTION_UNIT_REQUIRED',
  );
});

await test('unitId matching purchaseUnitId → purchase role', () => {
  assert.equal(resolveUnitRole(ITEM_WITH_CONVERSION, 'unit-koli'), 'purchase');
});

await test('unitId matching consumptionUnitId → consumption role', () => {
  assert.equal(resolveUnitRole(ITEM_WITH_CONVERSION, 'unit-adet'), 'consumption');
});

await test('unitId matching neither unit on the item → INVENTORY_UNIT_NOT_ASSIGNED', () => {
  assert.throws(
    () => resolveUnitRole(ITEM_WITH_CONVERSION, 'unit-from-another-item'),
    (err: unknown) => err instanceof InventoryUnitConversionError && err.code === 'INVENTORY_UNIT_NOT_ASSIGNED',
  );
});

await test('unitId supplied on a legacy item (no units configured) → still INVENTORY_UNIT_NOT_ASSIGNED, never accepted', () => {
  assert.throws(
    () => resolveUnitRole(LEGACY_ITEM, 'unit-koli'),
    (err: unknown) => err instanceof InventoryUnitConversionError && err.code === 'INVENTORY_UNIT_NOT_ASSIGNED',
  );
});

section('── isValidQuantity ────────────────────────────────────────────────────');

await test('positive finite quantities are accepted', () => {
  assert.equal(isValidQuantity(1), true);
  assert.equal(isValidQuantity(0.5), true);
  assert.equal(isValidQuantity(1e9), true);
});

await test('zero and negative quantities are rejected', () => {
  assert.equal(isValidQuantity(0), false);
  assert.equal(isValidQuantity(-5), false);
});

await test('NaN, Infinity and -Infinity are rejected', () => {
  assert.equal(isValidQuantity(NaN), false);
  assert.equal(isValidQuantity(Infinity), false);
  assert.equal(isValidQuantity(-Infinity), false);
});

await test('non-numeric values are rejected', () => {
  assert.equal(isValidQuantity('5'), false);
  assert.equal(isValidQuantity(null), false);
  assert.equal(isValidQuantity(undefined), false);
});

section('── computeQuantityInBaseUnit ─────────────────────────────────────────');

await test('3 Koli x 100 = 300 base units (purchase-unit receipt)', () => {
  const result = computeQuantityInBaseUnit({ quantity: 3, role: 'purchase', conversionFactor: 100 });
  assert.equal(result, 300);
});

await test('consumption of 2 Adet → quantityInBaseUnit is 2 (1:1, no conversion)', () => {
  const result = computeQuantityInBaseUnit({ quantity: 2, role: 'consumption', conversionFactor: 100 });
  assert.equal(result, 2);
});

await test('legacy role (pre-conversion item) → 1:1 passthrough regardless of conversionFactor', () => {
  const result = computeQuantityInBaseUnit({ quantity: 5, role: 'legacy', conversionFactor: null });
  assert.equal(result, 5);
});

await test('purchase role with no configured conversionFactor → INVENTORY_CONVERSION_FACTOR_MISSING', () => {
  assert.throws(
    () => computeQuantityInBaseUnit({ quantity: 3, role: 'purchase', conversionFactor: null }),
    (err: unknown) => err instanceof InventoryUnitConversionError && err.code === 'INVENTORY_CONVERSION_FACTOR_MISSING',
  );
});

await test('purchase role with an invalid (zero) conversionFactor → INVENTORY_CONVERSION_FACTOR_MISSING', () => {
  assert.throws(
    () => computeQuantityInBaseUnit({ quantity: 3, role: 'purchase', conversionFactor: 0 }),
    (err: unknown) => err instanceof InventoryUnitConversionError && err.code === 'INVENTORY_CONVERSION_FACTOR_MISSING',
  );
});

await test('multiplication overflowing to a non-finite result → INVENTORY_QUANTITY_INVALID (never reaches Prisma)', () => {
  assert.throws(
    () => computeQuantityInBaseUnit({ quantity: Number.MAX_VALUE, role: 'purchase', conversionFactor: Number.MAX_VALUE }),
    (err: unknown) => err instanceof InventoryUnitConversionError && err.code === 'INVENTORY_QUANTITY_INVALID',
  );
});

section('── isConversionFactorChangeBlocked (historical immutability) ────────');

await test('first-time factor assignment (currently null) is never blocked, even with prior transactions', () => {
  const blocked = isConversionFactorChangeBlocked({
    currentConversionFactor: null,
    nextConversionFactor: 100,
    hasNormalizedPurchaseTransactions: true,
  });
  assert.equal(blocked, false);
});

await test('changing an established factor is blocked once purchase-unit transactions were normalized against it', () => {
  const blocked = isConversionFactorChangeBlocked({
    currentConversionFactor: 100,
    nextConversionFactor: 50,
    hasNormalizedPurchaseTransactions: true,
  });
  assert.equal(blocked, true);
});

await test('changing an established factor is allowed when no purchase-unit transaction has used it yet', () => {
  const blocked = isConversionFactorChangeBlocked({
    currentConversionFactor: 100,
    nextConversionFactor: 50,
    hasNormalizedPurchaseTransactions: false,
  });
  assert.equal(blocked, false);
});

await test('setting the same value is a no-op, never blocked', () => {
  const blocked = isConversionFactorChangeBlocked({
    currentConversionFactor: 100,
    nextConversionFactor: 100,
    hasNormalizedPurchaseTransactions: true,
  });
  assert.equal(blocked, false);
});

await test('field not present in the request (undefined) is never blocked', () => {
  const blocked = isConversionFactorChangeBlocked({
    currentConversionFactor: 100,
    nextConversionFactor: undefined,
    hasNormalizedPurchaseTransactions: true,
  });
  assert.equal(blocked, false);
});

section('── isCoherentUnitConfiguration ───────────────────────────────────────');

await test('all three unset (legacy item) is coherent', () => {
  assert.equal(isCoherentUnitConfiguration({ purchaseUnitId: null, consumptionUnitId: null, conversionFactor: null }), true);
});

await test('all three set together is coherent', () => {
  assert.equal(isCoherentUnitConfiguration({ purchaseUnitId: 'u1', consumptionUnitId: 'u2', conversionFactor: 100 }), true);
});

await test('partial configuration (missing conversionFactor) is rejected', () => {
  assert.equal(isCoherentUnitConfiguration({ purchaseUnitId: 'u1', consumptionUnitId: 'u2', conversionFactor: null }), false);
});

await test('partial configuration (only purchaseUnitId) is rejected', () => {
  assert.equal(isCoherentUnitConfiguration({ purchaseUnitId: 'u1', consumptionUnitId: null, conversionFactor: null }), false);
});

section('── isConsumptionUnitChangeBlocked (base-unit lock) ───────────────────');

await test('first-time assignment (currently null) is allowed when stock, minimum stock and history are all empty', () => {
  const blocked = isConsumptionUnitChangeBlocked({
    currentConsumptionUnitId: null,
    nextConsumptionUnitId: 'unit-adet',
    currentStock: 0,
    minimumStock: 0,
    hasTransactions: false,
  });
  assert.equal(blocked, false);
});

await test('first-time assignment is rejected when currentStock is nonzero', () => {
  const blocked = isConsumptionUnitChangeBlocked({
    currentConsumptionUnitId: null,
    nextConsumptionUnitId: 'unit-adet',
    currentStock: 5,
    minimumStock: 0,
    hasTransactions: false,
  });
  assert.equal(blocked, true);
});

await test('change to a different unit is rejected when currentStock is nonzero', () => {
  const blocked = isConsumptionUnitChangeBlocked({
    currentConsumptionUnitId: 'unit-adet',
    nextConsumptionUnitId: 'unit-gram',
    currentStock: 5,
    minimumStock: 0,
    hasTransactions: false,
  });
  assert.equal(blocked, true);
});

await test('change is rejected when minimumStock is nonzero (even with currentStock at 0)', () => {
  const blocked = isConsumptionUnitChangeBlocked({
    currentConsumptionUnitId: 'unit-adet',
    nextConsumptionUnitId: 'unit-gram',
    currentStock: 0,
    minimumStock: 10,
    hasTransactions: false,
  });
  assert.equal(blocked, true);
});

await test('change is rejected when at least one transaction exists (even with stock and minimumStock at 0)', () => {
  const blocked = isConsumptionUnitChangeBlocked({
    currentConsumptionUnitId: 'unit-adet',
    nextConsumptionUnitId: 'unit-gram',
    currentStock: 0,
    minimumStock: 0,
    hasTransactions: true,
  });
  assert.equal(blocked, true);
});

await test('clearing the consumption unit (to null) is rejected under the same conditions as changing it', () => {
  const blocked = isConsumptionUnitChangeBlocked({
    currentConsumptionUnitId: 'unit-adet',
    nextConsumptionUnitId: null,
    currentStock: 5,
    minimumStock: 0,
    hasTransactions: false,
  });
  assert.equal(blocked, true);
});

await test('clearing the consumption unit is allowed when stock, minimum stock and history are all empty', () => {
  const blocked = isConsumptionUnitChangeBlocked({
    currentConsumptionUnitId: 'unit-adet',
    nextConsumptionUnitId: null,
    currentStock: 0,
    minimumStock: 0,
    hasTransactions: false,
  });
  assert.equal(blocked, false);
});

await test('swapping purchase/consumption unit values (consumption receives the old purchase unit id) is rejected once history exists', () => {
  const blocked = isConsumptionUnitChangeBlocked({
    currentConsumptionUnitId: 'unit-adet',
    nextConsumptionUnitId: 'unit-koli',
    currentStock: 0,
    minimumStock: 0,
    hasTransactions: true,
  });
  assert.equal(blocked, true);
});

await test('setting the same value is a no-op, never blocked, regardless of stock/history', () => {
  const blocked = isConsumptionUnitChangeBlocked({
    currentConsumptionUnitId: 'unit-adet',
    nextConsumptionUnitId: 'unit-adet',
    currentStock: 100,
    minimumStock: 10,
    hasTransactions: true,
  });
  assert.equal(blocked, false);
});

await test('field not present in the request (undefined) is never blocked — unrelated item edits stay unaffected', () => {
  const blocked = isConsumptionUnitChangeBlocked({
    currentConsumptionUnitId: 'unit-adet',
    nextConsumptionUnitId: undefined,
    currentStock: 100,
    minimumStock: 10,
    hasTransactions: true,
  });
  assert.equal(blocked, false);
});

