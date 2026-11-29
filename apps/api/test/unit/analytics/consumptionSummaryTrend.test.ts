// Ported from NoraMedi server/src/tests/inventoryListQueryContract.test.ts @35fe2b53 — section 7 (report KPI/trend aggregates); ConsumptionLine fixture adapted to the opaque external-ref shape.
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
import {
  summariseConsumption,
  aggregateConsumptionTrend,
  chooseTrendGranularity,
  trendBucketKey,
  type ConsumptionLine,
} from '../../../src/services/inventory/consumptionCostReport.js';

// ══════════════════════════════════════════════════════════════════════════
section('7. Report aggregates: the KPI/chart layer folds the SAME lines as the table');

/** One ledger row reduced to the shape aggregateConsumption already folds. */
function line(over: Partial<ConsumptionLine> = {}): ConsumptionLine {
  return {
    transactionId: 't1',
    occurredAt: new Date('2026-08-17T09:00:00.000Z'),
    quantity: 2,
    grossQuantity: 2,
    reversedQuantity: 0,
    reason: 'treatment_use',
    itemId: 'item-1',
    itemName: 'Bonding Agent',
    itemUnit: 'piece',
    batchId: null,
    lotNo: null,
    serialNo: null,
    expiryDate: null,
    itemCategory: 'consumable',
    externalRefType: null,
    externalRefId: null,
    externalGroupRef: null,
    externalServiceRef: null,
    externalVisitRef: null,
    practitionerId: 'p1',
    practitionerName: 'Dr A',
    attributionSource: 'INVENTORY_ACTOR',
    actorUserId: 'u1',
    actorName: 'U',
    unitCost: 5,
    costBasis: 'SNAPSHOT',
    lineCost: 10,
    ...over,
  };
}

test('7.1 the KPI summary counts DISTINCT items, which summing the axis groups could not do', () => {
  const s = summariseConsumption(
    [line(), line({ itemId: 'item-2', itemName: 'Composite' }), line()],
    true,
  );
  assert.equal(s.itemCount, 2, 'the same item used twice is one item');
  assert.equal(s.lineCount, 3);
  assert.equal(s.quantity, 6);
  assert.equal(s.totalCost, 30);
});

test('7.2 an UNPRICED line counts towards quantity and towards NOTHING monetary', () => {
  const s = summariseConsumption(
    [line(), line({ costBasis: 'UNPRICED', lineCost: null, unitCost: null, quantity: 7 })],
    true,
  );
  assert.equal(s.quantity, 9, 'the quantity is real and must be counted');
  assert.equal(s.totalCost, 10, 'the unpriced line must contribute nothing to money');
  assert.equal(s.costBasis.unpricedLines, 1);
  assert.equal(s.costBasis.unpricedQuantity, 7);
  assert.equal(s.costBasis.complete, false, 'the caller must be told the money figure is partial');
});

test('7.3 a caller without inventory.cost.read gets null, not a zero that looks like a measurement', () => {
  const s = summariseConsumption([line()], false);
  assert.equal(s.totalCost, null);
  assert.equal(s.quantity, 2, 'quantities are still real for that role');
});

test('7.4 granularity is chosen from the window, so no chart draws one dot or 366', () => {
  assert.equal(chooseTrendGranularity(1), 'day');
  assert.equal(chooseTrendGranularity(31), 'day');
  assert.equal(chooseTrendGranularity(32), 'week');
  assert.equal(chooseTrendGranularity(120), 'week');
  assert.equal(chooseTrendGranularity(121), 'month');
  assert.equal(chooseTrendGranularity(366), 'month');
});

test('7.5 bucket keys are SITE-local and sort chronologically as plain strings', () => {
  // 2026-08-17T22:30Z is already the 18th in Istanbul. A UTC bucket would put
  // this movement on the wrong site day, disagreeing with the window
  // boundaries resolveReportWindow() computes in the same timezone.
  const lateEvening = new Date('2026-08-17T22:30:00.000Z');
  assert.equal(trendBucketKey(lateEvening, 'day', 'Europe/Istanbul'), '2026-08-18');
  assert.equal(trendBucketKey(lateEvening, 'day', 'UTC'), '2026-08-17');
  assert.equal(trendBucketKey(lateEvening, 'month', 'Europe/Istanbul'), '2026-08');

  // Week buckets are keyed by their Monday, so they sort like the others.
  const tuesday = new Date('2026-08-18T09:00:00.000Z'); // a Tuesday
  assert.equal(trendBucketKey(tuesday, 'week', 'UTC'), '2026-08-17');
  const sunday = new Date('2026-08-23T09:00:00.000Z');
  assert.equal(trendBucketKey(sunday, 'week', 'UTC'), '2026-08-17', 'Sunday belongs to the week that started Monday');
  const monday = new Date('2026-08-24T09:00:00.000Z');
  assert.equal(trendBucketKey(monday, 'week', 'UTC'), '2026-08-24');
});

test('7.6 the trend is ordered, and inherits the SAME cost rule as the table', () => {
  const points = aggregateConsumptionTrend(
    [
      line({ occurredAt: new Date('2026-08-18T09:00:00.000Z') }),
      line({ occurredAt: new Date('2026-08-17T09:00:00.000Z') }),
      line({
        occurredAt: new Date('2026-08-17T10:00:00.000Z'),
        costBasis: 'UNPRICED',
        lineCost: null,
        unitCost: null,
        quantity: 4,
      }),
    ],
    'day',
    'UTC',
    true,
  );
  assert.deepEqual(points.map((p) => p.period), ['2026-08-17', '2026-08-18']);
  const first = points[0];
  assert.equal(first.quantity, 6, '2 priced + 4 unpriced units');
  assert.equal(first.cost, 10, 'only the priced line contributes money');
  assert.equal(first.unpricedQuantity, 4, 'the chart can show how partial the point is');
  assert.equal(first.lineCount, 2);
});

test('7.7 an EMPTY bucket is omitted rather than synthesised — the payload reports facts', () => {
  const points = aggregateConsumptionTrend(
    [line({ occurredAt: new Date('2026-01-01T09:00:00.000Z') }), line({ occurredAt: new Date('2026-12-31T09:00:00.000Z') })],
    'day',
    'UTC',
    true,
  );
  assert.equal(points.length, 2, 'a year-long daily window must not become a 366-element payload');
});

test('7.8 a caller without cost.read gets null costs in the trend too, never zeros', () => {
  const points = aggregateConsumptionTrend([line()], 'day', 'UTC', false);
  assert.equal(points[0].cost, null);
  assert.equal(points[0].quantity, 2);
});

test('7.9 the report routes fold summary/trend/topItems from the same `lines` as the groups — one query, one truth', () => {
  const reportRoute = stripComments(src('../../../src/routes/inventoryConsumptionReports.ts'));
  assert.match(reportRoute, /function reportExtras\(lines: ConsumptionLine\[\]/);
  assert.match(reportRoute, /summary: summariseConsumption\(lines, canReadCost\)/);
  assert.match(reportRoute, /trend: aggregateConsumptionTrend\(lines, granularity, timezone, canReadCost\)/);
  // Both top-N lists are ranked server-side over the FULL item aggregate:
  // the ten items with the highest quantity are not the ten with the highest
  // cost, so re-sorting one list client-side would omit expensive items.
  assert.match(reportRoute, /topItemsByQuantity = byItem\.slice\(0, TOP_ITEMS_LIMIT\)/);
  assert.match(reportRoute, /topItemsByCost = canReadCost/);
  // And every axis endpoint spreads them, so no axis is missing its charts. NoraStock: the axes share ONE
  // axisRoute() factory (which spreads the extras) instead of four copy-pasted handlers; the detail route spreads them too.
  const spreads = reportRoute.match(/\.\.\.reportExtras\(lines, ctx\.filters, ctx\.timezone, ctx\.canReadCost\)/g) ?? [];
  assert.ok(spreads.length >= 2, `expected the shared axis handler and the detail route to include the extras, found ${spreads.length}`);
  const axes = reportRoute.match(/^axisRoute\(/gm) ?? [];
  assert.ok(axes.length >= 5, `expected by-group/by-practitioner/by-service/by-item/by-category axes, found ${axes.length}`);
});

