import { describe, expect, it } from 'vitest';
import { aggregateNet, computeNetConsumption } from '../../../src/services/inventory/netConsumption.js';

describe('computeNetConsumption (decisions.md row 20)', () => {
  it('no reversal: net == gross', () => {
    expect(computeNetConsumption({ quantity: 5, unitCost: 2 }, [])).toEqual({ grossQuantity: 5, reversedQuantity: 0, netQuantity: 5, netCost: 10 });
  });
  it('full reversal -> 0 quantity and 0 cost', () => {
    expect(computeNetConsumption({ quantity: 5, unitCost: 2 }, [5])).toMatchObject({ netQuantity: 0, reversedQuantity: 5, netCost: 0 });
  });
  it('partial reversal -> remainder at the ORIGINAL unit cost', () => {
    expect(computeNetConsumption({ quantity: 10, unitCost: 3 }, [4])).toMatchObject({ netQuantity: 6, reversedQuantity: 4, netCost: 18 });
  });
  it('multiple partial reversals add up; over-reversal is capped (never negative)', () => {
    expect(computeNetConsumption({ quantity: 10, unitCost: 1 }, [2, 3])).toMatchObject({ netQuantity: 5 });
    expect(computeNetConsumption({ quantity: 10, unitCost: 1 }, [8, 8])).toMatchObject({ netQuantity: 0, reversedQuantity: 10 });
  });
  it('unpriced original stays unpriced (netCost null), ignores non-positive/NaN reversal quantities', () => {
    expect(computeNetConsumption({ quantity: 4, unitCost: null }, [1])).toMatchObject({ netQuantity: 3, netCost: null });
    expect(computeNetConsumption({ quantity: 4, unitCost: 1 }, [-2, Number.NaN, 0])).toMatchObject({ netQuantity: 4 });
  });
  it('float dust does not leave a phantom remainder', () => {
    expect(computeNetConsumption({ quantity: 0.3, unitCost: 1 }, [0.1, 0.2]).netQuantity).toBe(0);
  });
});

describe('aggregateNet (per item / per period grouping)', () => {
  const o = (id: string, itemId: string, quantity: number, unitCost: number | null, month = '2026-01') => ({ id, itemId, quantity, unitCost, month });
  const originals = [o('a', 'i1', 10, 2), o('b', 'i1', 5, 2), o('c', 'i2', 3, null), o('d', 'i1', 4, 2, '2026-02')];

  it('groups by item: a reversal only affects its own original; reversal of a different item id never matches', () => {
    const m = aggregateNet(originals, [
      { reversesTransactionId: 'a', quantity: 4 },
      { reversesTransactionId: 'b', quantity: 5 },
      { reversesTransactionId: 'zzz-other-site-or-item', quantity: 99 },
    ], (x) => x.itemId);
    expect(m.get('i1')).toEqual({ gross: 19, reversed: 9, net: 10, netCost: 20, unpricedNetQuantity: 0, lines: 2 });
    expect(m.get('i2')).toEqual({ gross: 3, reversed: 0, net: 3, netCost: 0, unpricedNetQuantity: 3, lines: 1 });
  });
  it('period semantics: a later-period reversal is netted against the ORIGINAL period', () => {
    // reversal row recorded in March, but it references a January original: January is corrected, March shows nothing.
    const m = aggregateNet(originals, [{ reversesTransactionId: 'a', quantity: 10 }], (x) => x.month);
    expect(m.get('2026-01')!.net).toBe(8); // a: 10-10, b: 5, c: 3
    expect(m.get('2026-02')!.net).toBe(4);
    expect(m.has('2026-03')).toBe(false);
  });
});
