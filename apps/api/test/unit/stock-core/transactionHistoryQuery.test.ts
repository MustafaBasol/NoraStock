// Ported from NoraMedi server/src/tests/inventoryReportExportAndHistory.test.ts @35fe2b53 — section 2 only (pure transactionHistoryQuery: sort whitelist, filters, paging bounds; node:assert → vitest). Deviation: performedBy sorts by User.name (NoraStock users have a single name column). The real-handler sections 3-6 depend on the reportExport framework (other workstream).
import * as tx from '../../../src/services/inventory/transactionHistoryQuery.js';
import { resolveSort, resolvePage } from '../../../src/services/inventory/listQuery.js';
import { it } from 'vitest';
import assert from 'node:assert/strict';

// vitest adapter for the NoraMedi node:assert scripts: `test`/`section` keep the
// original call shape so every assertion below is carried over verbatim.
let currentSection = '';
const section = (title: string) => { currentSection = title; };
const test = (name: string, fn: () => void | Promise<void>): void => {
  it(currentSection ? `${currentSection} :: ${name}` : name, fn);
};

section('2. transactionHistoryQuery — sort whitelist, filters, paging bounds');

const sortOf = (sort: unknown, order: unknown) =>
  resolveSort<any>({ sort, order, specs: tx.TX_HISTORY_SORTS as any, defaultOrderBy: tx.TX_HISTORY_DEFAULT_ORDER_BY, tiebreaker: tx.TX_HISTORY_TIEBREAKER });

await test('default order is newest first with an id tiebreaker (stable across pages)', () => {
  const r = sortOf(undefined, undefined);
  assert.deepEqual(r.orderBy, [{ createdAt: 'desc' }, { id: 'desc' }]);
  assert.equal(r.appliedSort, null);
});
await test('every whitelisted sort key resolves, in both directions, and always ends in the id tiebreaker', () => {
  for (const key of tx.TX_HISTORY_SORT_KEYS) {
    for (const order of ['asc', 'desc'] as const) {
      const r = sortOf(key, order);
      assert.equal(r.appliedSort, key);
      assert.equal(r.appliedOrder, order);
      assert.deepEqual(r.orderBy[r.orderBy.length - 1], { id: 'desc' });
    }
  }
});
await test('date / item / quantity / performedBy map to the intended columns', () => {
  assert.deepEqual(sortOf('date', 'asc').orderBy[0], { createdAt: 'asc' });
  assert.deepEqual(sortOf('item', 'desc').orderBy[0], { item: { name: 'desc' } });
  assert.deepEqual(sortOf('quantity', 'asc').orderBy[0], { quantity: 'asc' });
  assert.deepEqual(sortOf('performedBy', 'asc').orderBy.slice(0, 2), [{ performedBy: { name: 'asc' } }, { id: 'desc' }]);
});
await test('an unknown / injected sort key (unitCost, notes, a column path) falls back to the default order', () => {
  for (const bad of ['unitCost', 'notes', 'item.name', '__proto__', 'createdAt; drop table', '']) {
    assert.equal(sortOf(bad, 'asc').appliedSort, null, bad);
  }
});
await test('page size is bounded: default 50, max 100, garbage -> default, negative offset -> 0', () => {
  const p = (limit: unknown, offset: unknown) => resolvePage({ limit, offset, defaultLimit: tx.TX_HISTORY_DEFAULT_LIMIT, maxLimit: tx.TX_HISTORY_MAX_LIMIT });
  assert.deepEqual(p(undefined, undefined), { limit: 50, offset: 0 });
  assert.deepEqual(p('25', '50'), { limit: 25, offset: 50 });
  assert.equal(p('100000', '0').limit, 100);
  assert.deepEqual(p('abc', '-4'), { limit: 50, offset: 0 });
});
await test('filters: date range is inclusive of the whole `to` day (clinic-local bounds)', () => {
  const w: any = tx.buildTransactionHistoryWhere({ from: '2026-03-01', to: '2026-03-31' }, 'UTC');
  assert.equal(w.createdAt.gte.toISOString(), '2026-03-01T00:00:00.000Z');
  assert.equal(w.createdAt.lt.toISOString(), '2026-04-01T00:00:00.000Z');
});
await test('filters: the day boundary follows the clinic timezone', () => {
  const w: any = tx.buildTransactionHistoryWhere({ from: '2026-03-01' }, 'Europe/Istanbul');
  assert.equal(w.createdAt.gte.toISOString(), '2026-02-28T21:00:00.000Z');
});
await test('filters: type, reason, itemId, performedById, notes/name search', () => {
  const w: any = tx.buildTransactionHistoryWhere({ type: 'out', reason: 'treatment_use', itemId: 'i1', performedById: 'u1', search: ' gloves ' }, 'UTC');
  assert.equal(w.type, 'out');
  assert.equal(w.reason, 'treatment_use');
  assert.equal(w.itemId, 'i1');
  assert.equal(w.performedById, 'u1');
  assert.deepEqual(w.OR, [
    { notes: { contains: 'gloves', mode: 'insensitive' } },
    { item: { name: { contains: 'gloves', mode: 'insensitive' } } },
  ]);
});
await test('integration reason views: (reasons [minus own excluded]) OR own-integration entries; source + integration identity both required', () => {
  const c = { source: 'noramedi', integrationId: 'int-1', actorUserId: 'u-mina' };
  const own = { AND: [{ externalSource: 'noramedi' }, { OR: [{ writtenByIntegrationId: null }, { writtenByIntegrationId: 'int-1' }] }] };
  const w: any = tx.buildTransactionHistoryWhere({ reasons: 'treatment_completed', ownIntegrationReasons: 'reservation_committed:treatment_procedure' }, 'UTC', c);
  assert.equal(w.reason, undefined);
  assert.deepEqual(w.AND, [{ OR: [{ reason: { in: ['treatment_completed'] } }, { AND: [own, { OR: [{ reason: 'reservation_committed', externalRefType: 'treatment_procedure' }] }] }] }]);
  const x: any = tx.buildTransactionHistoryWhere({ reasons: 'external_reversal', excludeOwnIntegrationReasons: 'external_reversal' }, 'UTC', c);
  assert.deepEqual(x.AND[0].AND[0], { reason: { in: ['external_reversal'] } });
  assert.deepEqual(x.AND[0].AND[1].OR.slice(0, 2), [{ externalSource: null }, { externalSource: { not: 'noramedi' } }], 'native rows (NULL source) are never dropped by the exclusion');
  const a: any = tx.buildTransactionHistoryWhere({ actorSubject: 'mina-sub' }, 'UTC', c);
  assert.deepEqual(a.AND[0].OR[1], { AND: [own, { externalActorRef: 'mina-sub' }] });
  assert.equal(a.AND[0].OR[0].AND[0].performedById, 'u-mina');
  const unknown: any = tx.buildTransactionHistoryWhere({ actorSubject: 'nobody' }, 'UTC', { ...c, actorUserId: null });
  assert.deepEqual(unknown.AND, [{ AND: [own, { externalActorRef: 'nobody' }] }], 'an unknown subject only matches rows written on its behalf');
  // search keeps its own OR next to the new AND
  const both: any = tx.buildTransactionHistoryWhere({ reasons: 'usage', search: 'x' }, 'UTC', null);
  assert.ok(Array.isArray(both.OR) && Array.isArray(both.AND));
});
await test('integration reason views: integration-only params without an integration session, exclusive or malformed values -> 400', () => {
  const c = { source: 'noramedi', integrationId: 'int-1' };
  for (const [q, ctx] of [
    [{ ownIntegrationReasons: 'external_reversal' }, null], [{ reasons: 'usage', excludeOwnIntegrationReasons: 'external_reversal' }, null], [{ actorSubject: 's' }, null],
    [{ reason: 'usage', reasons: 'usage' }, c], [{ excludeOwnIntegrationReasons: 'external_reversal' }, c], [{ reasons: 'a,B' }, c], [{ reasons: 'usage:treatment_procedure' }, c],
    [{ ownIntegrationReasons: 'a:b:c' }, c], [{ actorSubject: 's', performedById: 'u' }, c], [{ reasons: ',' }, c],
  ] as const) {
    assert.throws(() => tx.buildTransactionHistoryWhere(q as Record<string, unknown>, 'UTC', ctx as never), tx.TransactionHistoryFilterError, JSON.stringify(q));
  }
});
await test('filters: blank values contribute nothing', () => assert.deepEqual(tx.buildTransactionHistoryWhere({ type: '', search: '  ', itemId: '' }, 'UTC'), {}));
await test('filters: malformed values are rejected (400), never passed to the query', () => {
  for (const q of [{ from: '01/03/2026' }, { to: 'x' }, { type: 'delete' }, { reason: 'a b' }, { reason: 'DROP' }, { itemId: 'x'.repeat(65) }, { from: '2026-04-01', to: '2026-03-01' }]) {
    assert.throws(() => tx.buildTransactionHistoryWhere(q, 'UTC'), tx.TransactionHistoryFilterError, JSON.stringify(q));
  }
});

