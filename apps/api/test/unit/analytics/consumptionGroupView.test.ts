// Ported from NoraMedi server/src/tests/inventoryReportExportAndHistory.test.ts @35fe2b53 — section 1 (consumptionGroupView).
import { it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

let currentSection = '';
function section(title: string) {
  currentSection = title;
}
function test(name: string, fn: () => void | Promise<void>) {
  it(currentSection ? `${currentSection} :: ${name}` : name, fn);
}
function src(relPath: string) {
  return readFileSync(fileURLToPath(new URL(relPath, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
}
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}
import { applyGroupView, sanitizeGroupViewParams } from '../../../src/services/inventory/consumptionGroupView.js';

// ─── 1. consumptionGroupView ───────────────────────────────────────────────

type G = Parameters<typeof applyGroupView>[0][number];
const g = (key: string, label: string | null, quantity: number, totalCost: number | null, extra: Partial<G> = {}): G => ({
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
const GROUPS: G[] = [
  g('a', 'Zeynep', 5, 50),
  g('b', 'ali', 9, 20, { costBasis: { complete: false }, attributionQuality: { INVENTORY_ACTOR: 2 } }),
  g('c', 'Çağlar', 5, 500),
  g('d', null, 1, 5),
  g('e', 'Ömer', 9, 90),
];
const keys = (rows: G[]) => rows.map((r) => r.key);
const view = (raw: Record<string, unknown>, axis: 'practitioner' | 'group' | 'service' = 'practitioner', canReadCost = true) =>
  applyGroupView(GROUPS, sanitizeGroupViewParams(raw, { axis, canReadCost }));

section('1. consumptionGroupView — filter + sort of the aggregated breakdown');

test('no params keeps the server order untouched', () => assert.deepEqual(keys(view({})), ['a', 'b', 'c', 'd', 'e']));
test('numeric sort ascending (quantity), ties broken by name then key', () =>
  assert.deepEqual(keys(view({ sort: 'quantity', order: 'asc' })), ['d', 'c', 'a', 'b', 'e']));
test('numeric sort descending (quantity)', () => assert.deepEqual(keys(view({ sort: 'quantity', order: 'desc' })), ['b', 'e', 'c', 'a', 'd']));
test('numeric sort by totalCost asc / desc', () => {
  assert.deepEqual(keys(view({ sort: 'totalCost', order: 'asc' })), ['d', 'b', 'a', 'e', 'c']);
  assert.deepEqual(keys(view({ sort: 'totalCost', order: 'desc' })), ['c', 'e', 'a', 'b', 'd']);
});
test('itemCount and lineCount are sortable', () => {
  assert.equal(view({ sort: 'lineCount', order: 'desc' })[0].key, 'b');
  assert.ok(view({ sort: 'itemCount', order: 'asc' }).length === 5);
});
test('text sort ascending is case-insensitive and Turkish-aware; the unlabelled row stays last', () =>
  assert.deepEqual(keys(view({ sort: 'label', order: 'asc' })), ['b', 'c', 'e', 'a', 'd']));
test('text sort descending; the unlabelled row STILL stays last', () =>
  assert.deepEqual(keys(view({ sort: 'label', order: 'desc' })), ['a', 'e', 'c', 'b', 'd']));
test('sorting is deterministic: shuffled input yields the same order', () => {
  const p = sanitizeGroupViewParams({ sort: 'quantity', order: 'desc' }, { axis: 'practitioner', canReadCost: true });
  const a = keys(applyGroupView(GROUPS, p));
  const b = keys(applyGroupView([...GROUPS].reverse(), p));
  assert.deepEqual(a, b);
});
test('an unknown sort key is dropped, not passed through', () => assert.deepEqual(keys(view({ sort: '__proto__' })), ['a', 'b', 'c', 'd', 'e']));
test('search filters the label, case-insensitively (Turkish İ/ı safe)', () => {
  assert.deepEqual(keys(view({ q: 'ZEY' })), ['a']);
  assert.deepEqual(keys(view({ q: 'ö' })), ['e']);
  assert.deepEqual(keys(view({ q: 'nomatch' })), []);
});
test('cost range filters inclusively', () => assert.deepEqual(keys(view({ costMin: '50', costMax: '90' })), ['a', 'e']));
test('partialCostOnly keeps only rows with an incomplete cost basis', () => assert.deepEqual(keys(view({ partialCostOnly: 'true' })), ['b']));
test('weakAttributionOnly applies on the practitioner axis only', () => {
  assert.deepEqual(keys(view({ weakAttributionOnly: 'true' }, 'practitioner')), ['b']);
  assert.deepEqual(keys(view({ weakAttributionOnly: 'true' }, 'group')), ['a', 'b', 'c', 'd', 'e'], 'invalid for this axis -> dropped');
});
test('a caller WITHOUT cost visibility cannot filter or order by cost (would leak the removed ranking)', () => {
  const p = sanitizeGroupViewParams(
    { costMin: '1', costMax: '2', partialCostOnly: 'true', sort: 'totalCost', order: 'desc', q: 'x' },
    { axis: 'practitioner', canReadCost: false },
  );
  assert.deepEqual(p, { q: 'x' });
});
test('filters compose (search + cost range + sort)', () =>
  assert.deepEqual(keys(view({ costMin: '40', sort: 'totalCost', order: 'desc' })), ['c', 'e', 'a']));

