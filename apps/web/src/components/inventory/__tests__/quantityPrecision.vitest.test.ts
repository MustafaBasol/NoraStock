/**
 * quantityPrecision.vitest.test.ts — EPIC-05-LOT-MOVEMENT-UX-001-R2 (Finding 3).
 *
 * Mirrors server/src/tests/inventoryQuantityPrecisionContract.test.ts exactly
 * — same cases, same production repro (unit "Adet"/piece accepting 2,03) —
 * proving the client-side courtesy copy of the rule agrees with the
 * authoritative server one.
 */

import { describe, it, expect } from 'vitest';
import { resolveQuantityPrecision, isQuantityPrecisionValid, quantityInputStep, quantityInputMin } from '../quantityPrecision';

describe('legacy `unit` enum classification — no consumptionUnit configured', () => {
  it('piece (Adet) is integer-only — the exact production unit', () => {
    expect(resolveQuantityPrecision({ unit: 'piece' }).allowsFractional).toBe(false);
    expect(isQuantityPrecisionValid(2, { unit: 'piece' })).toBe(true);
    expect(isQuantityPrecisionValid(2.03, { unit: 'piece' })).toBe(false);
  });

  it('box, vial and set are also integer-only', () => {
    for (const unit of ['box', 'vial', 'set']) {
      expect(resolveQuantityPrecision({ unit }).allowsFractional).toBe(false);
      expect(quantityInputStep({ unit })).toBe('1');
    }
  });

  it('ml and gram are divisible', () => {
    for (const unit of ['ml', 'gram']) {
      expect(resolveQuantityPrecision({ unit }).allowsFractional).toBe(true);
      expect(quantityInputStep({ unit })).toBe('0.01');
      expect(isQuantityPrecisionValid(2.03, { unit })).toBe(true);
    }
  });

  it('an unrecognized/future unit key defaults to divisible, never a silent integer clamp', () => {
    expect(resolveQuantityPrecision({ unit: 'future-unit-key' }).allowsFractional).toBe(true);
  });
});

describe('clinic-authored InventoryUnit (consumptionUnit) is authoritative when present', () => {
  it('allowsFractionalQuantity=false wins over a divisible legacy `unit` string', () => {
    const item = { unit: 'ml', consumptionUnit: { allowsFractionalQuantity: false } };
    expect(resolveQuantityPrecision(item).allowsFractional).toBe(false);
    expect(isQuantityPrecisionValid(2.5, item)).toBe(false);
  });

  it('allowsFractionalQuantity=true wins over an integer-only legacy `unit` string', () => {
    const item = { unit: 'piece', consumptionUnit: { allowsFractionalQuantity: true } };
    expect(resolveQuantityPrecision(item).allowsFractional).toBe(true);
  });

  it('a consumptionUnit fetched before this field existed (undefined) defaults to fractional-allowed', () => {
    const item = { unit: 'piece', consumptionUnit: {} };
    expect(resolveQuantityPrecision(item).allowsFractional).toBe(true);
  });
});

// EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 5) — production repro: typing
// integer `2` into the stock-movement quantity input for an integer-only
// unit was refused by native stepMismatch validation, reporting nearest
// valid values ~1.01/~2.01. Root cause was `min` hardcoded to 0.01 while
// `step` correctly followed the precision rule — `min` must always equal
// `step`, never a literal.
describe('quantityInputMin() — Finding 5 (min must equal step, never a hardcoded literal)', () => {
  it('integer-only unit: min and step are both "1", so 1, 2, 10 are all reachable via min + n*step', () => {
    const item = { unit: 'piece' };
    expect(quantityInputMin(item)).toBe('1');
    expect(quantityInputMin(item)).toBe(quantityInputStep(item));
    const min = Number(quantityInputMin(item));
    const step = Number(quantityInputStep(item));
    for (const value of [1, 2, 10]) {
      expect((value - min) % step).toBeCloseTo(0, 9);
    }
  });

  it('fractional-allowed unit: min and step are both "0.01"', () => {
    const item = { unit: 'ml' };
    expect(quantityInputMin(item)).toBe('0.01');
    expect(quantityInputMin(item)).toBe(quantityInputStep(item));
  });

  it('clinic-authored integer-only InventoryUnit: min and step still agree', () => {
    const item = { unit: 'ml', consumptionUnit: { allowsFractionalQuantity: false } };
    expect(quantityInputMin(item)).toBe('1');
    expect(quantityInputMin(item)).toBe(quantityInputStep(item));
  });
});
