/**
 * consumptionGroupView.vitest.test.ts — EPIC-05-UX-CONV-001F.
 *
 * The browser copy of the Consumption Report's filter/sort. These are the SAME
 * fixture cases (and expected orders) as the server suite
 * server/src/tests/inventoryReportExportAndHistory.test.ts section 1, so the
 * table and the export it feeds cannot drift apart without one of the two
 * suites failing.
 */

import { describe, it, expect } from 'vitest';
import { applyGroupView, sanitizeGroupViewParams, type ViewableGroup } from '../consumptionGroupView';

const g = (key: string, label: string | null, quantity: number, totalCost: number | null, extra: Partial<ViewableGroup> = {}): ViewableGroup => ({
  key,
  label,
  quantity,
  totalCost,
  lineCount: quantity * 2,
  itemCount: 1 + (quantity % 3),
  costBasis: { complete: true },
  attributionQuality: { INVENTORY_ACTOR: 0 },
  ...extra,
});

const GROUPS: ViewableGroup[] = [
  g('a', 'Zeynep', 5, 50),
  g('b', 'ali', 9, 20, { costBasis: { complete: false }, attributionQuality: { INVENTORY_ACTOR: 2 } }),
  g('c', 'Çağlar', 5, 500),
  g('d', null, 1, 5),
  g('e', 'Ömer', 9, 90),
];

const keys = (rows: ViewableGroup[]) => rows.map((r) => r.key);
const view = (raw: Record<string, unknown>, axis: 'practitioner' | 'patient' | 'procedure' = 'practitioner', canReadCost = true) =>
  applyGroupView(GROUPS, sanitizeGroupViewParams(raw, { axis, canReadCost }));

describe('consumptionGroupView (browser copy — parity with the server export)', () => {
  it('keeps the server order when no view is applied', () => {
    expect(keys(view({}))).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('numeric sort ascending / descending, ties broken by name then key', () => {
    expect(keys(view({ sort: 'quantity', order: 'asc' }))).toEqual(['d', 'c', 'a', 'b', 'e']);
    expect(keys(view({ sort: 'quantity', order: 'desc' }))).toEqual(['b', 'e', 'c', 'a', 'd']);
    expect(keys(view({ sort: 'totalCost', order: 'asc' }))).toEqual(['d', 'b', 'a', 'e', 'c']);
    expect(keys(view({ sort: 'totalCost', order: 'desc' }))).toEqual(['c', 'e', 'a', 'b', 'd']);
  });

  it('text sort ascending / descending is case-insensitive and Turkish-aware; unlabelled stays last both ways', () => {
    expect(keys(view({ sort: 'label', order: 'asc' }))).toEqual(['b', 'c', 'e', 'a', 'd']);
    expect(keys(view({ sort: 'label', order: 'desc' }))).toEqual(['a', 'e', 'c', 'b', 'd']);
  });

  it('is deterministic regardless of input order', () => {
    const p = sanitizeGroupViewParams({ sort: 'quantity', order: 'desc' }, { axis: 'practitioner', canReadCost: true });
    expect(keys(applyGroupView([...GROUPS].reverse(), p))).toEqual(keys(applyGroupView(GROUPS, p)));
  });

  it('drops an unknown sort key', () => {
    expect(keys(view({ sort: '__proto__' }))).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('filters: search, cost range, partial-only, weak attribution (practitioner axis only)', () => {
    expect(keys(view({ q: 'ZEY' }))).toEqual(['a']);
    expect(keys(view({ q: 'ö' }))).toEqual(['e']);
    expect(keys(view({ costMin: '50', costMax: '90' }))).toEqual(['a', 'e']);
    expect(keys(view({ partialCostOnly: 'true' }))).toEqual(['b']);
    expect(keys(view({ weakAttributionOnly: 'true' }, 'practitioner'))).toEqual(['b']);
    expect(keys(view({ weakAttributionOnly: 'true' }, 'patient'))).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(keys(view({ costMin: '40', sort: 'totalCost', order: 'desc' }))).toEqual(['c', 'e', 'a']);
  });

  it('a caller without cost visibility cannot filter or order by cost', () => {
    const p = sanitizeGroupViewParams(
      { costMin: '1', costMax: '2', partialCostOnly: true, sort: 'totalCost', order: 'desc', q: 'x' },
      { axis: 'practitioner', canReadCost: false },
    );
    expect(p).toEqual({ q: 'x' });
  });
});
