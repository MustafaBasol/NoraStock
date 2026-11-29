// Ported from NoraMedi server/src/tests/inventoryQuantityPrecisionContract.test.ts @35fe2b53 — node:assert script → vitest (every assertion kept).
/** EPIC-05-LOT-MOVEMENT-UX-001-R2 (Finding 3): quantity precision, the without-a-database half. */
import {
  resolveQuantityPrecision,
  isQuantityPrecisionValid,
  assertQuantityPrecision,
  QuantityPrecisionInvalidError,
} from '../../../src/services/inventory/quantityPrecision.js';
import { it } from 'vitest';
import assert from 'node:assert/strict';

// vitest adapter for the NoraMedi node:assert scripts: `test`/`section` keep the
// original call shape so every assertion below is carried over verbatim.
let currentSection = '';
const section = (title: string) => { currentSection = title; };
const test = (name: string, fn: () => void | Promise<void>): void => {
  it(currentSection ? `${currentSection} :: ${name}` : name, fn);
};

section('A. Legacy `unit` enum classification — no consumptionUnit configured');

await test('A1. piece (Adet) is integer-only — the exact production unit', () => {
  assert.equal(resolveQuantityPrecision({ unit: 'piece' }).allowsFractional, false);
  assert.equal(isQuantityPrecisionValid(2, { unit: 'piece' }), true);
  assert.equal(isQuantityPrecisionValid(2.03, { unit: 'piece' }), false, 'the exact production repro');
});

await test('A2. box, vial and set are also integer-only', () => {
  for (const unit of ['box', 'vial', 'set']) {
    assert.equal(resolveQuantityPrecision({ unit }).allowsFractional, false, `${unit} must be integer-only`);
    assert.equal(isQuantityPrecisionValid(1.5, { unit }), false, `${unit} must reject 1.5`);
  }
});

await test('A3. ml and gram are divisible', () => {
  for (const unit of ['ml', 'gram']) {
    assert.equal(resolveQuantityPrecision({ unit }).allowsFractional, true, `${unit} must allow fractions`);
    assert.equal(isQuantityPrecisionValid(2.03, { unit }), true, `${unit} must accept 2.03`);
  }
});

await test('A4. an unrecognized/future legacy unit key defaults to divisible, never a silent integer clamp', () => {
  assert.equal(resolveQuantityPrecision({ unit: 'future-unit-key' }).allowsFractional, true);
});

section('B. Clinic-authored InventoryUnit (purchaseUnit/consumptionUnit) is authoritative when present');

await test('B1. a consumptionUnit with allowsFractionalQuantity=false wins over a divisible legacy `unit` string', () => {
  // The legacy `unit` field is superseded once a consumption unit is
  // configured (schema.prisma's own comment on InventoryItem.unit) — a
  // clinic naming its own unit "Litre" but marking it integer-only must be
  // obeyed, regardless of what the stale legacy field says.
  const item = { unit: 'ml', consumptionUnit: { allowsFractionalQuantity: false } };
  assert.equal(resolveQuantityPrecision(item).allowsFractional, false);
  assert.equal(isQuantityPrecisionValid(2.5, item), false);
});

await test('B2. a consumptionUnit with allowsFractionalQuantity=true wins over an integer-only legacy `unit` string', () => {
  const item = { unit: 'piece', consumptionUnit: { allowsFractionalQuantity: true } };
  assert.equal(resolveQuantityPrecision(item).allowsFractional, true);
  assert.equal(isQuantityPrecisionValid(2.5, item), true);
});

await test('B3. every EXISTING custom unit (no explicit column value read here) defaults to fractional-allowed — the exact pre-task behaviour', () => {
  // The schema column defaults to true; this proves the resolver's own
  // default-safe reading of that shape, independent of the DB default.
  const item = { unit: 'piece', consumptionUnit: { allowsFractionalQuantity: true } };
  assert.equal(isQuantityPrecisionValid(1.25, item), true, 'no existing clinic silently loses fractional capability');
});

section('C. assertQuantityPrecision — the throwing form routes call');

await test('C1. throws QuantityPrecisionInvalidError with the refusal code for a fractional integer-only quantity', () => {
  assert.throws(
    () => assertQuantityPrecision(2.03, { unit: 'piece' }),
    (err: unknown) => {
      assert.ok(err instanceof QuantityPrecisionInvalidError);
      assert.equal(err.code, 'INVENTORY_QUANTITY_PRECISION_INVALID');
      return true;
    },
  );
});

await test('C2. does not throw for a whole-number quantity on an integer-only unit', () => {
  assert.doesNotThrow(() => assertQuantityPrecision(3, { unit: 'piece' }));
});

await test('C3. does not throw for any finite quantity on a divisible unit', () => {
  assert.doesNotThrow(() => assertQuantityPrecision(2.03, { unit: 'ml' }));
});

await test('C4. negative-zero and exact integers expressed as floats are accepted (Number.isInteger semantics)', () => {
  assert.doesNotThrow(() => assertQuantityPrecision(4.0, { unit: 'piece' }));
});

