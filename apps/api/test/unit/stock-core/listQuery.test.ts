// Ported from NoraMedi server/src/tests/inventoryListQueryContract.test.ts @35fe2b53 — sections 1-4 (listQuery.ts + GET /inventory contract; node:assert → vitest, assertions kept). Sections 5-8 (purchase price source, consumption report aggregates, profitability) belong to workstream C; the dashboard source-grep in 3.2 is dropped for the same reason; the 1.4 route-source regex is adapted to the single-site capability derivation.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  resolveSort,
  resolvePage,
  parseSortOrder,
  parseStockStatus,
  stockStatusWhere,
  numericRangeWhere,
  normalizeSearchTerm,
  MAX_SEARCH_TERM_LENGTH,
  STOCK_STATUSES,
  type SortSpec,
} from '../../../src/services/inventory/listQuery.js';
import { hasInventoryPermission } from '../../../src/permissions/inventoryPermissions.js';
import { it } from 'vitest';
import assert from 'node:assert/strict';

// vitest adapter for the NoraMedi node:assert scripts: `test`/`section` keep the
// original call shape so every assertion below is carried over verbatim.
let currentSection = '';
const section = (title: string) => { currentSection = title; };
const test = (name: string, fn: () => void | Promise<void>): void => {
  it(currentSection ? `${currentSection} :: ${name}` : name, fn);
};


function src(relPath: string) {
  return readFileSync(fileURLToPath(new URL(relPath, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
}

/** Comment-free view of a source file (these files document, in prose, what the assertions forbid). */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}

const INVENTORY_ROUTE = src('../../../src/routes/inventory.ts');
const LIST_QUERY = src('../../../src/services/inventory/listQuery.ts');

/** A tiny orderBy shape so the sort helper can be exercised without Prisma. */
type Ob = Record<string, unknown>;
const SPECS: ReadonlyArray<SortSpec<Ob>> = [
  { key: 'name', build: (o) => [{ name: o }] },
  { key: 'unitCost', build: (o) => [{ unitCost: o }], requiresCapability: 'inventory.cost.read' },
];

console.log('\nEPIC-05-UX-CONV-002 — inventory list query contract\n');

// ══════════════════════════════════════════════════════════════════════════
section('1. Sorting: allow-listed, never interpolated, always tie-broken');

await test('1.1 a known key resolves to the fragment the route declared, in the asked direction', () => {
  const asc = resolveSort<Ob>({ sort: 'name', order: 'asc', specs: SPECS, defaultOrderBy: [{ id: 'asc' }] });
  assert.deepEqual(asc.orderBy, [{ name: 'asc' }]);
  assert.equal(asc.appliedSort, 'name');
  assert.equal(asc.appliedOrder, 'asc');

  const desc = resolveSort<Ob>({ sort: 'name', order: 'desc', specs: SPECS, defaultOrderBy: [{ id: 'asc' }] });
  assert.deepEqual(desc.orderBy, [{ name: 'desc' }]);
  assert.equal(desc.appliedOrder, 'desc');
});

await test('1.2 an UNKNOWN key falls back to the default ordering — it never errors and never reaches a query', () => {
  // A stale bookmark (?sort=oldColumn) must not break the page, and the value
  // must not be able to name a column the route did not offer.
  for (const bogus of ['id; DROP TABLE', 'password', '', '   ', 42, null, undefined, {}, ['name']]) {
    const r = resolveSort<Ob>({ sort: bogus, order: 'asc', specs: SPECS, defaultOrderBy: [{ category: 'asc' }] });
    assert.deepEqual(r.orderBy, [{ category: 'asc' }], `"${String(bogus)}" changed the ordering`);
    assert.equal(r.appliedSort, null);
  }
});

await test('1.3 a capability-gated column is refused for a caller that lacks it, silently falling back', () => {
  const withoutCost = resolveSort<Ob>({
    sort: 'unitCost', order: 'desc', specs: SPECS, defaultOrderBy: [{ name: 'asc' }],
    capabilities: new Set<string>(),
  });
  assert.deepEqual(withoutCost.orderBy, [{ name: 'asc' }]);
  assert.equal(withoutCost.appliedSort, null, 'a refused sort must not be echoed back as applied');

  const withCost = resolveSort<Ob>({
    sort: 'unitCost', order: 'desc', specs: SPECS, defaultOrderBy: [{ name: 'asc' }],
    capabilities: new Set(['inventory.cost.read']),
  });
  assert.deepEqual(withCost.orderBy, [{ unitCost: 'desc' }]);
});

await test('1.4 the cost-sort gate matches the projection gate — the SAME permission that strips the value', () => {
  // projectInventoryCost() removes `unitCost` from the response for a role
  // without inventory.cost.read. Ordering BY it would hand that role the
  // ranking the projection just removed, so both must key on one permission.
  assert.equal(hasInventoryPermission('WAREHOUSE_STAFF', 'inventory.cost.read'), false);
  assert.equal(hasInventoryPermission('WAREHOUSE_MANAGER', 'inventory.cost.read'), true);
  assert.match(
    stripComments(INVENTORY_ROUTE),
    /requiresCapability: 'inventory\.cost\.read'/,
    'GET /inventory must gate its unitCost sort on inventory.cost.read',
  );
  // NoraStock: the route serves ONE resolved site (inventoryContext), so the
  // capability set derives from that role's permission set — still the SAME
  // permission, never a hardcoded role list.
  assert.match(
    stripComments(INVENTORY_ROUTE),
    /permissions\.has\('inventory\.cost\.read'\)\) capabilities\.add\('inventory\.cost\.read'\)/,
    'the capability set must be derived from the requester\'s real permission matrix',
  );
});

await test('1.5 a tiebreaker is appended, so a paginated list cannot show one row twice and omit another', () => {
  const r = resolveSort<Ob>({
    sort: 'name', order: 'asc', specs: SPECS, defaultOrderBy: [{ id: 'asc' }], tiebreaker: { id: 'asc' },
  });
  assert.deepEqual(r.orderBy, [{ name: 'asc' }, { id: 'asc' }]);
});

await test('1.6 parseSortOrder accepts only the two directions', () => {
  assert.equal(parseSortOrder('desc'), 'desc');
  assert.equal(parseSortOrder('asc'), 'asc');
  assert.equal(parseSortOrder('DESC'), 'asc', 'case-folding is not offered; the fallback applies');
  assert.equal(parseSortOrder(undefined, 'desc'), 'desc');
  assert.equal(parseSortOrder(null), 'asc');
});

// ══════════════════════════════════════════════════════════════════════════
section('2. Paging: every list is bounded');

await test('2.1 a missing / junk limit falls back to the route default, never to unbounded', () => {
  for (const bogus of [undefined, null, '', 'all', NaN, -5, 0, {}]) {
    const p = resolvePage({ limit: bogus, offset: 0, defaultLimit: 25, maxLimit: 500 });
    assert.equal(p.limit, 25, `limit=${String(bogus)} must fall back`);
  }
});

await test('2.2 an oversized limit is clamped to the route ceiling', () => {
  assert.equal(resolvePage({ limit: 100000, offset: 0, defaultLimit: 25, maxLimit: 500 }).limit, 500);
  assert.equal(resolvePage({ limit: '501', offset: 0, defaultLimit: 25, maxLimit: 500 }).limit, 500);
  assert.equal(resolvePage({ limit: 500, offset: 0, defaultLimit: 25, maxLimit: 500 }).limit, 500);
});

await test('2.3 a negative or junk offset reads as page one, and a fractional page is floored', () => {
  for (const bogus of [-1, '-40', NaN, undefined, 'x']) {
    assert.equal(resolvePage({ limit: 25, offset: bogus, defaultLimit: 25, maxLimit: 500 }).offset, 0);
  }
  assert.equal(resolvePage({ limit: '25.9', offset: '50.4', defaultLimit: 25, maxLimit: 500 }).limit, 25);
  assert.equal(resolvePage({ limit: 25, offset: '50.4', defaultLimit: 25, maxLimit: 500 }).offset, 50);
});

await test('2.4 GET /inventory keeps its historical "everything" contract but is no longer unbounded', () => {
  const code = stripComments(INVENTORY_ROUTE);
  assert.match(code, /defaultLimit: INVENTORY_LIST_MAX_LIMIT/, 'no limit must still fall back to the cap, not to unbounded');
  assert.match(code, /const INVENTORY_LIST_MAX_LIMIT = \d+;/);
  assert.match(code, /res\.setHeader\('X-Total-Count'/, 'the real total must be reported when the cap bites');
});

// ══════════════════════════════════════════════════════════════════════════
section('3. Stock status: the lens the dashboard KPI drills into');

await test('3.1 only the three canonical values parse; anything else is no filter at all', () => {
  for (const value of STOCK_STATUSES) assert.equal(parseStockStatus(value), value);
  for (const bogus of ['CRITICAL', 'low', '', null, undefined, 1, {}]) {
    assert.equal(parseStockStatus(bogus), null, `"${String(bogus)}" must not become a filter`);
  }
});

await test('3.2 `critical` is EXACTLY the predicate the Pro dashboard counts — the drill-down must not disagree with the card', () => {
  const field = { __fieldRef: 'minimumStock' };
  assert.deepEqual(stockStatusWhere('critical', field), {
    minimumStock: { gt: 0 },
    currentStock: { lte: field },
  });
  // (NoraMedi also source-grepped routes/inventoryDashboard.ts here; that route belongs to workstream C.)
});

await test('3.3 `out` and `normal` mean what they say, and the overlap with `critical` is deliberate', () => {
  const field = { __fieldRef: 'minimumStock' };
  assert.deepEqual(stockStatusWhere('out', field), { currentStock: { lte: 0 } });
  assert.deepEqual(stockStatusWhere('normal', field), { currentStock: { gt: field } });
  // An item at zero with a minimum of five is BOTH critical and out. Forcing
  // a partition (by excluding zero from `critical`) would have made the KPI
  // and its own drill-down disagree, which is strictly worse.
  assert.match(LIST_QUERY, /LENS, not a partition/);
});

await test('3.4 `lowStock=true` still works, as an alias, and is now a WHERE fragment rather than a post-query filter', () => {
  const code = stripComments(INVENTORY_ROUTE);
  assert.match(code, /lowStock === 'true' \? 'critical' : null/, 'the legacy spelling must keep working');
  assert.ok(
    !/\.filter\(\(i\) => i\.isLowStock\)/.test(code),
    'filtering after the query would have filtered the PAGE, not the result set, once paging landed',
  );
});

// ══════════════════════════════════════════════════════════════════════════
section('4. Search and range inputs are bounded and typed');

await test('4.1 a search term is trimmed, blank-rejected and length-capped', () => {
  assert.equal(normalizeSearchTerm('  bond  '), 'bond');
  assert.equal(normalizeSearchTerm('   '), null);
  assert.equal(normalizeSearchTerm(''), null);
  assert.equal(normalizeSearchTerm(undefined), null);
  assert.equal(normalizeSearchTerm(123), null, 'a non-string must never become a LIKE pattern');
  const long = 'x'.repeat(MAX_SEARCH_TERM_LENGTH + 500);
  assert.equal(normalizeSearchTerm(long)?.length, MAX_SEARCH_TERM_LENGTH);
});

await test('4.2 an amount range accepts either bound, both, or neither', () => {
  assert.deepEqual(numericRangeWhere('10', '20'), { gte: 10, lte: 20 });
  assert.deepEqual(numericRangeWhere('10', ''), { gte: 10 });
  assert.deepEqual(numericRangeWhere('', '20'), { lte: 20 });
  assert.equal(numericRangeWhere('', ''), null);
  assert.equal(numericRangeWhere(undefined, undefined), null);
  assert.equal(numericRangeWhere('abc', 'def'), null, 'junk must not become an unfiltered range');
  // Zero is a real bound, not "absent".
  assert.deepEqual(numericRangeWhere('0', '0'), { gte: 0, lte: 0 });
});

// ══════════════════════════════════════════════════════════════════════════
