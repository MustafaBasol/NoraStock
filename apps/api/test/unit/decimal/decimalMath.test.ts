import { describe, expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import {
  SCALE,
  compareExact,
  deepDecimalToNumber,
  equalsExact,
  mulRound,
  roundQuantity,
  roundTo,
  subRound,
  sumExact,
  toDecimal,
} from '../../../src/lib/decimalMath.js';
import { weightedAverageCost } from '../../../src/services/inventory/batchService.js';
import { computeQuantityInBaseUnit, isValidQuantity, isValidConversionFactor } from '../../../src/services/inventory/inventoryUnitConversion.js';
import { computeTotals, parseLines } from '../../../src/routes/purchaseInvoices.js';

describe('decimalMath', () => {
  it('shows the float drift this module exists to remove', () => {
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(sumExact([0.1, 0.2], SCALE.quantity)).toBe(0.3);
    expect(1 - 0.9).not.toBe(0.1);
    expect(subRound(1, 0.9, SCALE.quantity)).toBe(0.1);
    expect(3 * 0.1).not.toBe(0.3);
    expect(mulRound(3, 0.1, SCALE.quantity)).toBe(0.3);
  });

  it('adds 0.1 ten times to exactly 1', () => {
    let acc = 0;
    for (let i = 0; i < 10; i++) acc = sumExact([acc, 0.1], SCALE.quantity);
    expect(acc).toBe(1);
    expect(sumExact(Array(10).fill(0.1), SCALE.quantity)).toBe(1);
  });

  it('rounds half away from zero like PostgreSQL numeric', () => {
    expect(roundTo(1.005, 2)).toBe(1.01); // binary 1.00499999999999989... — decimal text 1.005 wins
    expect(roundTo(2.675, 2)).toBe(2.68);
    expect(roundTo(-1.005, 2)).toBe(-1.01);
    expect(roundTo(0.0000005, 6)).toBe(0.000001);
    expect(roundTo(0.0000004, 6)).toBe(0);
    expect(roundQuantity(1 / 3)).toBe(0.333333);
  });

  it('rejects non-finite numbers', () => {
    expect(() => toDecimal(Number.NaN)).toThrow(RangeError);
    expect(() => toDecimal(Infinity)).toThrow(RangeError);
  });

  it('compares exactly', () => {
    expect(equalsExact(0.1 + 0.2, 0.3)).toBe(false); // the raw doubles really differ
    expect(equalsExact(sumExact([0.1, 0.2], 6), 0.3)).toBe(true);
    expect(compareExact('0.30', 0.3)).toBe(0);
    expect(compareExact(1, 0.999999)).toBeGreaterThan(0);
  });

  it('sumExact skips null/undefined and handles empty input', () => {
    expect(sumExact([], 2)).toBe(0);
    expect(sumExact([1.1, null, undefined, 2.2], 2)).toBe(3.3);
  });
});

describe('deepDecimalToNumber', () => {
  const D = Prisma.Decimal;
  it('converts nested Decimals, keeps everything else by identity', () => {
    const date = new Date();
    const buf = new Uint8Array([1]);
    const input = {
      a: new D('1.5'),
      n: null,
      s: 'x',
      big: 10n,
      d: date,
      buf,
      list: [new D('0.1'), 2, { deep: new D('3.25') }],
      nested: { _sum: { quantity: new D('7.000001') }, _count: 3 },
    };
    const out = deepDecimalToNumber(input);
    expect(out.a).toBe(1.5);
    expect(out.n).toBeNull();
    expect(out.big).toBe(10n);
    expect(out.d).toBe(date);
    expect(out.buf).toBe(buf);
    expect(out.list).toEqual([0.1, 2, { deep: 3.25 }]);
    expect(out.nested).toEqual({ _sum: { quantity: 7.000001 }, _count: 3 });
    // Decimal('0.1') is exactly the double 0.1 (shortest round trip), not 0.1000000000000000055
    expect(out.list[0]).toBe(0.1);
  });

  it('returns the very same object when nothing needs converting', () => {
    const input = { a: 1, b: [1, 2, { c: 'x' }] };
    expect(deepDecimalToNumber(input)).toBe(input);
  });

  it('converts top-level Decimals and arrays of rows', () => {
    expect(deepDecimalToNumber(new D('12.34'))).toBe(12.34);
    expect(deepDecimalToNumber([{ v: new D('1') }, { v: null }])).toEqual([{ v: 1 }, { v: null }]);
  });
});

describe('weightedAverageCost (exact)', () => {
  it('has no drift and quantises to 6 places once', () => {
    expect(weightedAverageCost({ quantity: 10, unitCost: 1.1 }, { quantity: 20, unitCost: 2.2 })).toBe(1.833333);
    expect(weightedAverageCost({ quantity: 0, unitCost: null }, { quantity: 5, unitCost: 33.333333 })).toBe(33.333333);
    expect(weightedAverageCost({ quantity: 3, unitCost: 0.1 }, { quantity: 0, unitCost: 5 })).toBe(0.1);
    expect(weightedAverageCost({ quantity: 0.1, unitCost: 10 }, { quantity: 0.2, unitCost: 10 })).toBe(10);
  });
});

describe('unit conversion (exact)', () => {
  it('3 boxes x 0.1 is 0.3 and 1/3-sized factors do not leak noise', () => {
    expect(computeQuantityInBaseUnit({ quantity: 3, role: 'purchase', conversionFactor: 0.1 })).toBe(0.3);
    expect(computeQuantityInBaseUnit({ quantity: 3, role: 'purchase', conversionFactor: 0.33333333 })).toBe(1);
    expect(computeQuantityInBaseUnit({ quantity: 7, role: 'consumption', conversionFactor: null })).toBe(7);
  });
  it('refuses a result NUMERIC(20,6) cannot store', () => {
    expect(() => computeQuantityInBaseUnit({ quantity: 1e9, role: 'purchase', conversionFactor: 1e6 })).toThrow(/storable range/);
  });
  it('quantities / factors that round to zero at the storage scale are invalid', () => {
    expect(isValidQuantity(1e-9)).toBe(false);
    expect(isValidQuantity(0.000001)).toBe(true);
    expect(isValidConversionFactor(1e-9)).toBe(false);
    expect(isValidConversionFactor(0.00000001)).toBe(true);
  });
});

describe('purchase invoice totals (exact cents)', () => {
  it('1.005 x 1 rounds half-up to 1.01 and totals reconcile', () => {
    const r = computeTotals([{ inventoryItemId: 'i', quantity: 1, unitPrice: 1.005, vatRate: 0.2 } as never]);
    expect(r.lines[0]!.netAmount).toBe(1.01);
    expect(r.lines[0]!.vatAmount).toBe(0.2);
    expect(r.lines[0]!.lineTotal).toBe(1.21);
    expect(r.subtotal + r.vatAmount).toBeCloseTo(r.total, 10);
    expect(sumExact([r.subtotal, r.vatAmount], 2)).toBe(r.total);
  });
  it('many mixed-rate lines never drift: header = exact sum of rounded line amounts', () => {
    const lines = Array.from({ length: 200 }, (_, i) => ({
      inventoryItemId: `i${i}`,
      quantity: 0.1 * ((i % 7) + 1),
      unitPrice: 0.07 * ((i % 5) + 1) + 0.003,
      vatRate: [0, 0.01, 0.08, 0.18, 0.2][i % 5]!,
    })) as never[];
    const r = computeTotals(lines);
    expect(r.subtotal).toBe(sumExact(r.lines.map((l) => l.netAmount), 2));
    expect(r.vatAmount).toBe(sumExact(r.lines.map((l) => l.vatAmount), 2));
    expect(r.total).toBe(sumExact(r.lines.map((l) => l.lineTotal), 2));
    expect(sumExact([r.subtotal, r.vatAmount], 2)).toBe(r.total);
    for (const l of r.lines) expect(sumExact([l.netAmount, l.vatAmount], 2)).toBe(l.lineTotal);
  });
  it('parseLines quantises quantity/price/vat to their column scales and caps a line amount', () => {
    const [l] = parseLines([{ inventoryItemId: 'a', quantity: 0.1 + 0.2, unitPrice: 1 / 3, vatRate: 0.18000001 }]);
    expect(l!.quantity).toBe(0.3);
    expect(l!.unitPrice).toBe(0.333333);
    expect(l!.vatRate).toBe(0.18);
    expect(() => parseLines([{ inventoryItemId: 'a', quantity: 1e9, unitPrice: 1e9 }])).toThrow(/amount/);
  });
});
