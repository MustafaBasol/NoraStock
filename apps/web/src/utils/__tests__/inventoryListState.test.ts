/**
 * inventoryListState.test.ts — EPIC-05-UX-CONV-002.
 *
 * Run with: tsx src/utils/__tests__/inventoryListState.test.ts
 *
 * The two pure modules every inventory list and report now depends on:
 *
 *   utils/listQueryState.ts   — the sort/filter/page model and its URL
 *                               serialization, which is what makes a view
 *                               shareable, refresh-proof, back-button-proof
 *                               and deep-linkable from a dashboard KPI.
 *   utils/dateRangePresets.ts — the report date range, whose whole job is to
 *                               produce CALENDAR DAYS the backend can then
 *                               resolve in the CLINIC's timezone.
 *
 * Both are executed, not pattern-matched. The date cases all pin `now`
 * explicitly: a test that resolved against the real clock would pass on the
 * 15th and fail on the 1st.
 */

import { it as __vitestIt, expect as __vitestExpect } from 'vitest';
import assert from 'node:assert/strict';
import {
  nextSortState,
  sortIndicator,
  buildListSearchParams,
  readParam,
  readPage,
  readSortState,
  pageRange,
  pageCount,
  activeFilterKeys,
  type ListSortState,
} from '../listQueryState';
import {
  DATE_RANGE_PRESETS,
  toDayString,
  fromDayString,
  inclusiveDayCount,
  resolvePreset,
  addDays,
  matchPreset,
  normalizeRange,
} from '../dateRangePresets';

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err: any) {
    console.error(`  ✗ ${name}`);
    console.error(`      ${err?.message ?? err}`);
    failed++;
  }
}

function section(title: string) {
  console.log(`\n${title}`);
}

const params = (init: string) => new URLSearchParams(init);

// ══════════════════════════════════════════════════════════════════════════
section('1. Column sorting: asc -> desc -> off');

test('1.1 a first click sorts ascending, a second descending, a third returns to the natural order', () => {
  let state: ListSortState = { sort: '', order: 'asc' };
  state = nextSortState(state, 'name');
  assert.deepEqual(state, { sort: 'name', order: 'asc' });
  state = nextSortState(state, 'name');
  assert.deepEqual(state, { sort: 'name', order: 'desc' });
  // The third state matters: once a user has sorted by "Birim Maliyet" there
  // is otherwise no way back to the category/name grouping the page opens
  // with, short of reloading it.
  state = nextSortState(state, 'name');
  assert.deepEqual(state, { sort: '', order: 'asc' });
});

test('1.2 clicking a DIFFERENT column starts that column fresh, ascending', () => {
  const state = nextSortState({ sort: 'name', order: 'desc' }, 'unitCost');
  assert.deepEqual(state, { sort: 'unitCost', order: 'asc' });
});

test('1.3 the indicator reflects only the active column', () => {
  const state = { sort: 'name', order: 'desc' as const };
  assert.equal(sortIndicator(state, 'name'), 'desc');
  assert.equal(sortIndicator(state, 'category'), 'none');
  assert.equal(sortIndicator({ sort: '', order: 'asc' }, 'name'), 'none');
});

// ══════════════════════════════════════════════════════════════════════════
section('2. URL serialization: a default is never written');

test('2.1 a value equal to its default is dropped, so an untouched list has a clean URL', () => {
  const next = buildListSearchParams(
    params(''),
    { sort: '', order: 'asc', page: 1, q: '' },
    { sort: '', order: 'asc', page: 1, q: '' },
  );
  assert.equal(next.toString(), '');
});

test('2.2 only real deviations appear', () => {
  const next = buildListSearchParams(
    params(''),
    { sort: 'unitCost', order: 'desc', page: 3, q: '' },
    { sort: '', order: 'asc', page: 1, q: '' },
  );
  assert.equal(next.get('sort'), 'unitCost');
  assert.equal(next.get('order'), 'desc');
  assert.equal(next.get('page'), '3');
  assert.equal(next.get('q'), null);
});

test('2.3 clearing a filter REMOVES its param rather than writing an empty one', () => {
  const next = buildListSearchParams(params('q=bond&category=implant'), { q: '' }, { q: '', category: '' });
  assert.equal(next.get('q'), null);
  assert.equal(next.get('category'), 'implant', 'an untouched param must survive');
});

test('2.4 params the caller did not name are preserved — a sort change must not drop a drill-down', () => {
  // The consumption report carries ?itemId= from the dashboard; writing the
  // date range must not discard it.
  const next = buildListSearchParams(params('itemId=abc&from=2026-08-01'), { sort: 'name', order: 'asc' }, { sort: '', order: 'asc' });
  assert.equal(next.get('itemId'), 'abc');
  assert.equal(next.get('from'), '2026-08-01');
  assert.equal(next.get('sort'), 'name');
});

test('2.5 null and undefined are treated as "clear", not as the strings', () => {
  const next = buildListSearchParams(params('a=1&b=2'), { a: null, b: undefined }, {});
  assert.equal(next.get('a'), null);
  assert.equal(next.get('b'), null);
});

// ══════════════════════════════════════════════════════════════════════════
section('3. Reading state back out of a URL');

test('3.1 a blank or missing param reads as its fallback', () => {
  assert.equal(readParam(params('q='), 'q', 'fallback'), 'fallback');
  assert.equal(readParam(params(''), 'q', 'fallback'), 'fallback');
  assert.equal(readParam(params('q=bond'), 'q', 'fallback'), 'bond');
});

test('3.2 a junk page number reads as page one — a hand-typed URL must not blank the list', () => {
  for (const raw of ['0', '-3', 'abc', '', 'NaN']) {
    assert.equal(readPage(params(`page=${raw}`)), 1, `page=${raw}`);
  }
  assert.equal(readPage(params('page=4')), 4);
  assert.equal(readPage(params('page=4.7')), 4);
});

test('3.3 an unknown sort direction normalizes to ascending', () => {
  assert.deepEqual(readSortState(params('sort=name&order=desc')), { sort: 'name', order: 'desc' });
  assert.deepEqual(readSortState(params('sort=name&order=sideways')), { sort: 'name', order: 'asc' });
  assert.deepEqual(readSortState(params('')), { sort: '', order: 'asc' });
});

// ══════════════════════════════════════════════════════════════════════════
section('4. Pagination summaries');

test('4.1 the "1-25 / 137" range is computed from the real total', () => {
  assert.deepEqual(pageRange(1, 25, 137), { first: 1, last: 25 });
  assert.deepEqual(pageRange(6, 25, 137), { first: 126, last: 137 });
  assert.equal(pageCount(137, 25), 6);
});

test('4.2 an empty or overshot page returns null so the caller can render its own empty state', () => {
  assert.equal(pageRange(1, 25, 0), null);
  assert.equal(pageRange(99, 25, 137), null, 'a stale ?page= must not produce "2451-2475 / 137"');
  assert.equal(pageCount(0, 25), 1, 'there is always at least one page');
});

// ══════════════════════════════════════════════════════════════════════════
section('5. Active filters: telling "nothing exists" from "nothing matched"');

test('5.1 only values deviating from their defaults count as active', () => {
  assert.deepEqual(
    activeFilterKeys({ q: 'bond', category: '', stockStatus: 'critical' }, { q: '', category: '', stockStatus: '' }),
    ['q', 'stockStatus'],
  );
  assert.deepEqual(activeFilterKeys({ q: '', category: '' }, { q: '', category: '' }), []);
});

test('5.2 a filter set to its non-empty default is NOT active', () => {
  // e.g. a supplier list defaulting to "active suppliers": leaving it there
  // is not a filter the user applied, so the empty state must not blame it.
  assert.deepEqual(activeFilterKeys({ status: 'active' }, { status: 'active' }), []);
  assert.deepEqual(activeFilterKeys({ status: 'inactive' }, { status: 'active' }), ['status']);
});

// ══════════════════════════════════════════════════════════════════════════
section('6. Date range: calendar days, never instants');

test('6.1 a day string is built from LOCAL calendar fields, never toISOString()', () => {
  // The bug this exists to prevent: for a user in Istanbul at 01:30,
  // `new Date().toISOString().slice(0,10)` yields YESTERDAY, because
  // toISOString renders UTC.
  const localLateNight = new Date(2026, 7, 18, 1, 30); // 18 Aug, local
  assert.equal(toDayString(localLateNight), '2026-08-18');
  const localEarlyMorning = new Date(2026, 0, 1, 0, 5);
  assert.equal(toDayString(localEarlyMorning), '2026-01-01');
});

test('6.2 parsing rejects a well-formed but non-existent day instead of silently shifting it', () => {
  assert.equal(toDayString(fromDayString('2026-08-18') as Date), '2026-08-18');
  // The Date constructor would roll 2026-02-30 forward to March 2, silently
  // moving a range the user typed.
  assert.equal(fromDayString('2026-02-30'), null);
  assert.equal(fromDayString('2026-13-01'), null);
  assert.equal(fromDayString('18/08/2026'), null);
  assert.equal(fromDayString(''), null);
  // A leap day that DOES exist parses.
  assert.equal(toDayString(fromDayString('2028-02-29') as Date), '2028-02-29');
});

test('6.3 "Bu Ay" runs from the 1st to TODAY, never to a future end-of-month', () => {
  const now = new Date(2026, 7, 17);
  assert.deepEqual(resolvePreset('thisMonth', now), { from: '2026-08-01', to: '2026-08-17' });
  // Padding the range with days that have not happened would make every
  // trend chart end in a run of misleading zeros.
});

test('6.4 "Geçen Ay" is the whole previous month, across a year boundary and a leap February', () => {
  assert.deepEqual(resolvePreset('previousMonth', new Date(2026, 7, 17)), { from: '2026-07-01', to: '2026-07-31' });
  assert.deepEqual(resolvePreset('previousMonth', new Date(2026, 0, 9)), { from: '2025-12-01', to: '2025-12-31' });
  assert.deepEqual(resolvePreset('previousMonth', new Date(2028, 2, 5)), { from: '2028-02-01', to: '2028-02-29' });
  assert.deepEqual(resolvePreset('previousMonth', new Date(2026, 2, 5)), { from: '2026-02-01', to: '2026-02-28' });
});

test('6.5 "Son 30 Gün" really is 30 days, INCLUDING today — the classic off-by-one', () => {
  const range = resolvePreset('last30Days', new Date(2026, 7, 17));
  assert.deepEqual(range, { from: '2026-07-19', to: '2026-08-17' });
  assert.equal(inclusiveDayCount(range), 30, '"son 30 gün" must not quietly mean 31');

  const ninety = resolvePreset('last90Days', new Date(2026, 7, 17));
  assert.equal(inclusiveDayCount(ninety), 90);
});

test('6.6 "Bu Yıl" starts on 1 January and ends today', () => {
  assert.deepEqual(resolvePreset('thisYear', new Date(2026, 7, 17)), { from: '2026-01-01', to: '2026-08-17' });
  assert.deepEqual(resolvePreset('thisYear', new Date(2026, 0, 1)), { from: '2026-01-01', to: '2026-01-01' });
});

test('6.7 every preset produces a valid, non-inverted range', () => {
  const now = new Date(2026, 7, 17);
  for (const preset of DATE_RANGE_PRESETS) {
    const range = resolvePreset(preset, now);
    assert.ok(fromDayString(range.from), `${preset} produced an unparseable from`);
    assert.ok(fromDayString(range.to), `${preset} produced an unparseable to`);
    assert.ok(inclusiveDayCount(range) >= 1, `${preset} produced an inverted or empty range`);
  }
});

test('6.8 a range equal to a preset lights that chip up again after a refresh', () => {
  const now = new Date(2026, 7, 17);
  assert.equal(matchPreset({ from: '2026-08-01', to: '2026-08-17' }, now), 'thisMonth');
  assert.equal(matchPreset({ from: '2026-07-01', to: '2026-07-31' }, now), 'previousMonth');
  // An arbitrary custom range matches nothing, and the control shows the
  // dates instead of a preset name.
  assert.equal(matchPreset({ from: '2026-08-03', to: '2026-08-09' }, now), null);
});

test('6.9 day arithmetic rolls over months and years correctly', () => {
  assert.equal(toDayString(addDays(new Date(2026, 11, 31), 1)), '2027-01-01');
  assert.equal(toDayString(addDays(new Date(2027, 0, 1), -1)), '2026-12-31');
  assert.equal(toDayString(addDays(new Date(2028, 1, 28), 1)), '2028-02-29');
});

test('6.10 an inverted range is corrected by swapping, not rejected mid-edit', () => {
  assert.deepEqual(normalizeRange({ from: '2026-08-20', to: '2026-08-01' }), { from: '2026-08-01', to: '2026-08-20' });
  assert.deepEqual(normalizeRange({ from: '2026-08-01', to: '2026-08-20' }), { from: '2026-08-01', to: '2026-08-20' });
  // A single-day range is valid.
  assert.deepEqual(normalizeRange({ from: '2026-08-01', to: '2026-08-01' }), { from: '2026-08-01', to: '2026-08-01' });
  // An unparseable half is left alone rather than mangled.
  assert.deepEqual(normalizeRange({ from: 'x', to: '2026-08-01' }), { from: 'x', to: '2026-08-01' });
});

test('6.11 inclusiveDayCount is DST-proof — a spring-forward day still counts as one day', () => {
  // Turkey no longer changes clocks, but the app runs in other zones; the
  // count is computed through UTC of the same calendar fields precisely so a
  // 23- or 25-hour local day cannot round to 0 or 2.
  assert.equal(inclusiveDayCount({ from: '2026-03-29', to: '2026-03-29' }), 1);
  assert.equal(inclusiveDayCount({ from: '2026-03-28', to: '2026-03-30' }), 3);
  assert.equal(inclusiveDayCount({ from: '2026-10-25', to: '2026-10-25' }), 1);
  // An inverted range counts as nothing rather than a negative.
  assert.equal(inclusiveDayCount({ from: '2026-08-10', to: '2026-08-01' }), 0);
});

console.log('\n' + '─'.repeat(60));
console.log(`inventoryListState: ${passed} passed, ${failed} failed`);
__vitestIt('all assertions passed', () => { __vitestExpect(failed).toBe(0); });
