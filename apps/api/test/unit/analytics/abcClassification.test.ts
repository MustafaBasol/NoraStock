/**
 * inventoryAbcClassification.test.ts — EPIC-05-INV-ABC-001 pure-logic tests.
 *
 * Run with: cd server && npx tsx src/tests/inventoryAbcClassification.test.ts
 *
 * Exercises the ACTUAL exported functions from
 * services/inventory/abcClassification.ts (not a re-simulation): the
 * classification ranking/cumulative-percentage/tie-handling math, the
 * usage-basis honesty flag, the window resolver, and the summary fold. Plus
 * source-regression assertions on the route/mount/registry wiring, following
 * the established pattern in inventoryUnitClinicScope.test.ts /
 * inventoryRouteMountOrder.test.ts.
 */

import { it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import {
  classifyAbc,
  summariseAbc,
  resolveUsageBasis,
  resolveAbcAnalysisWindow,
  AbcAnalysisRangeError,
  ABC_ANALYSIS_DEFAULT_WINDOW_DAYS,
  ABC_ANALYSIS_MAX_WINDOW_DAYS,
  ABC_THRESHOLDS,
  type AbcSourceRow,
  type AbcClass,
} from '../../../src/services/inventory/abcClassification.js';

function section(title: string) {
  currentSection = title;
}
let currentSection = '';

function src(relPath: string) {
  return readFileSync(fileURLToPath(new URL(relPath, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
}
function test(name: string, fn: () => void | Promise<void>) {
  it(currentSection ? `${currentSection} :: ${name}` : name, fn);
}


console.log('\nEPIC-05-INV-ABC-001 — ABC classification analytics\n');

// ─── classifyAbc: dataset with known ranks ─────────────────────────────────
section('classifyAbc — deterministic dataset');

test('descending rank order, cumulative percentage, thresholds 80/95', () => {
  // Total = 1000. i1=800 (80.0% cum -> A), i2=100 (90% cum -> B),
  // i3=50 (95% cum -> B, exactly at threshold), i4=30 (98% cum -> C),
  // i5=20 (100% cum -> C).
  const rows = [
    { itemId: 'i5', contributionMetric: 20 },
    { itemId: 'i2', contributionMetric: 100 },
    { itemId: 'i1', contributionMetric: 800 },
    { itemId: 'i4', contributionMetric: 30 },
    { itemId: 'i3', contributionMetric: 50 },
  ];
  const result = classifyAbc(rows);
  const byId = new Map(result.map((r) => [r.itemId, r]));

  assert.equal(byId.get('i1')!.rank, 1);
  assert.equal(byId.get('i1')!.abcClass, 'A');
  assert.ok(Math.abs(byId.get('i1')!.cumulativePercentage! - 0.8) < 1e-9);

  assert.equal(byId.get('i2')!.rank, 2);
  assert.equal(byId.get('i2')!.abcClass, 'B');
  assert.ok(Math.abs(byId.get('i2')!.cumulativePercentage! - 0.9) < 1e-9);

  assert.equal(byId.get('i3')!.rank, 3);
  assert.equal(byId.get('i3')!.abcClass, 'B');
  assert.ok(Math.abs(byId.get('i3')!.cumulativePercentage! - 0.95) < 1e-9);

  assert.equal(byId.get('i4')!.rank, 4);
  assert.equal(byId.get('i4')!.abcClass, 'C');

  assert.equal(byId.get('i5')!.rank, 5);
  assert.equal(byId.get('i5')!.abcClass, 'C');
  assert.ok(Math.abs(byId.get('i5')!.cumulativePercentage! - 1) < 1e-9);
});

test('zero and negative/non-finite contributionMetric are always UNCLASSIFIED, never on the curve', () => {
  const result = classifyAbc([
    { itemId: 'zero', contributionMetric: 0 },
    { itemId: 'nan', contributionMetric: NaN },
    { itemId: 'real', contributionMetric: 10 },
  ]);
  const byId = new Map(result.map((r) => [r.itemId, r]));
  assert.equal(byId.get('zero')!.abcClass, 'UNCLASSIFIED');
  assert.equal(byId.get('zero')!.cumulativePercentage, null);
  assert.equal(byId.get('zero')!.rank, null);
  assert.equal(byId.get('nan')!.abcClass, 'UNCLASSIFIED');
  assert.equal(byId.get('real')!.abcClass, 'A');
});

test('empty input classifies nothing and does not throw', () => {
  assert.deepEqual(classifyAbc([]), []);
});

// ─── Tie handling ───────────────────────────────────────────────────────────
section('classifyAbc — tie handling');

test('a tie straddling the A/B boundary is never split: both land in the same class', () => {
  // Two items tied at 500 each = 1000 total. First one alone would cross 80%
  // (cum 50%), but the GROUP's ending cumulative is 100% -> both must agree.
  const rows = [
    { itemId: 'tie-a', contributionMetric: 500 },
    { itemId: 'tie-b', contributionMetric: 500 },
  ];
  const result = classifyAbc(rows);
  const classes = new Set(result.map((r) => r.abcClass));
  assert.equal(classes.size, 1, `tied items must share one class, got ${[...classes].join(',')}`);
});

test('tie-break order is deterministic regardless of input order (itemId ascending)', () => {
  const a = classifyAbc([
    { itemId: 'x', contributionMetric: 10 },
    { itemId: 'y', contributionMetric: 10 },
    { itemId: 'z', contributionMetric: 10 },
  ]);
  const b = classifyAbc([
    { itemId: 'z', contributionMetric: 10 },
    { itemId: 'x', contributionMetric: 10 },
    { itemId: 'y', contributionMetric: 10 },
  ]);
  assert.deepEqual(a.map((r) => r.itemId), ['x', 'y', 'z']);
  assert.deepEqual(b.map((r) => r.itemId), ['x', 'y', 'z']);
});

test('a single dominant item can legitimately be the only A, with everything else B/C', () => {
  const result = classifyAbc([
    { itemId: 'dominant', contributionMetric: 900 },
    { itemId: 'small1', contributionMetric: 60 },
    { itemId: 'small2', contributionMetric: 40 },
  ]);
  const byId = new Map(result.map((r) => [r.itemId, r]));
  assert.equal(byId.get('dominant')!.abcClass, 'A');
  assert.notEqual(byId.get('small1')!.abcClass, 'A');
});

// ─── resolveUsageBasis ──────────────────────────────────────────────────────
section('resolveUsageBasis');

test('no usage, fully priced, fully unpriced, partially priced', () => {
  assert.equal(resolveUsageBasis(0, 0), 'NO_USAGE');
  assert.equal(resolveUsageBasis(10, 0), 'FULLY_PRICED');
  assert.equal(resolveUsageBasis(10, 10), 'FULLY_UNPRICED');
  assert.equal(resolveUsageBasis(10, 4), 'PARTIALLY_PRICED');
});

// ─── resolveAbcAnalysisWindow ───────────────────────────────────────────────
section('resolveAbcAnalysisWindow');

test('defaults to a 365-day window ending now when nothing is supplied', () => {
  const now = new Date('2026-06-15T00:00:00.000Z');
  const { from, to, days } = resolveAbcAnalysisWindow(undefined, undefined, undefined, 'UTC', now);
  assert.equal(to.getTime(), now.getTime());
  assert.equal(days, ABC_ANALYSIS_DEFAULT_WINDOW_DAYS);
  assert.equal(Math.round((to.getTime() - from.getTime()) / 86400000), ABC_ANALYSIS_DEFAULT_WINDOW_DAYS);
});

test('periodDays is honored and clamped to the max window', () => {
  const now = new Date('2026-06-15T00:00:00.000Z');
  const { days } = resolveAbcAnalysisWindow(undefined, undefined, '30', 'UTC', now);
  assert.equal(days, 30);

  const clamped = resolveAbcAnalysisWindow(undefined, undefined, String(ABC_ANALYSIS_MAX_WINDOW_DAYS + 500), 'UTC', now);
  assert.equal(clamped.days, ABC_ANALYSIS_MAX_WINDOW_DAYS);
});

test('explicit from/to resolves clinic-local inclusive-to-exclusive bounds', () => {
  const { from, to, days } = resolveAbcAnalysisWindow('2026-01-01', '2026-01-31', undefined, 'UTC');
  assert.equal(days, 31);
  assert.equal(from.toISOString(), '2026-01-01T00:00:00.000Z');
  assert.equal(to.toISOString(), '2026-02-01T00:00:00.000Z');
});

test('rejects a malformed date, an inverted range, and a window over the max', () => {
  assert.throws(() => resolveAbcAnalysisWindow('not-a-date', undefined, undefined, 'UTC'), AbcAnalysisRangeError);
  assert.throws(() => resolveAbcAnalysisWindow('2026-06-01', '2026-01-01', undefined, 'UTC'), AbcAnalysisRangeError);
  assert.throws(
    () => resolveAbcAnalysisWindow('2020-01-01', '2026-01-01', undefined, 'UTC'),
    AbcAnalysisRangeError,
  );
});

// ─── summariseAbc ───────────────────────────────────────────────────────────
section('summariseAbc');

function row(overrides: Partial<AbcSourceRow> & { itemId: string }): AbcSourceRow {
  return {
    itemName: overrides.itemId,
    category: 'consumable',
    trackingType: 'QUANTITY',
    isActive: true,
    currentStock: 0,
    currentUnitCost: null,
    usageQuantity: 0,
    usageEventCount: 0,
    consumptionValue: 0,
    unpricedQuantity: 0,
    unpricedLines: 0,
    ...overrides,
  };
}

test('folds per-class counts, contribution, stock and current value', () => {
  const rows: (AbcSourceRow & { abcClass: AbcClass; contributionMetric: number })[] = [
    { ...row({ itemId: 'a1', currentStock: 5, currentUnitCost: 10 }), abcClass: 'A', contributionMetric: 800 },
    { ...row({ itemId: 'b1', currentStock: 2, currentUnitCost: 4 }), abcClass: 'B', contributionMetric: 150 },
    { ...row({ itemId: 'u1' }), abcClass: 'UNCLASSIFIED', contributionMetric: 0 },
  ];
  const summary = summariseAbc(rows);
  assert.equal(summary.totalItems, 3);
  assert.equal(summary.totalClassifiedItems, 2);
  assert.equal(summary.unclassifiedCount, 1);
  assert.equal(summary.byClass.A.count, 1);
  assert.equal(summary.byClass.A.contributionValue, 800);
  assert.equal(summary.byClass.A.currentValue, 50);
  assert.equal(summary.byClass.B.currentValue, 8);
  assert.equal(summary.byClass.C.count, 0);
});

// ─── Source regression: gates, mount, registry ─────────────────────────────
section('Source regression — wiring');

test('the route requires inventory.report.read and checks inventory.cost.read', () => {
  const routeSrc = src('../../../src/routes/inventoryAnalytics.ts');
  assert.ok(routeSrc.includes("requireInventoryProScope('inventory.report.read')"));
  assert.ok(routeSrc.includes("'inventory.cost.read'"));
  assert.ok(routeSrc.includes('INVENTORY_COST_READ_REQUIRED'));
});

test('the route never writes InventoryTransaction/InventoryBatch/InventoryItem/CustodyRecord', () => {
  const routeSrc = src('../../../src/routes/inventoryAnalytics.ts');
  const serviceSrc = src('../../../src/services/inventory/abcClassification.ts');
  for (const forbidden of ['.create(', '.update(', '.updateMany(', '.delete(', '.deleteMany(', '.upsert(', '$executeRaw']) {
    assert.ok(!routeSrc.includes(forbidden), `route must not call ${forbidden}`);
    assert.ok(!serviceSrc.includes(forbidden), `service must not call ${forbidden}`);
  }
});

test('the service reuses consumptionCostReport CLINICAL_CONSUMPTION_REASONS rather than redefining it', () => {
  const serviceSrc = src('../../../src/services/inventory/abcClassification.ts');
  assert.ok(serviceSrc.includes("import { CLINICAL_CONSUMPTION_REASONS } from './consumptionCostReport.js'"));
});

test('routes/index.ts imports and mounts the inventoryAnalytics router', () => {
  const indexSrc = src('../../../src/routes/index.ts');
  assert.ok(indexSrc.includes("import inventoryAnalyticsRoutes from './inventoryAnalytics.js';"));
  assert.ok(indexSrc.includes("['inventoryAnalytics', inventoryAnalyticsRoutes],"));
});

/* DROPPED (source-grep test; see report): the raw-SQL aggregate is registered in rawSqlAuditRegistry.ts */

test(
  "controller review round 1: the route only ranks FULLY_PRICED items — a PARTIALLY_PRICED item's " +
    'consumptionValue must never reach classifyAbc as a positive contributionMetric',
  () => {
    // EPIC-05-UX-CONV-001F: the assembly moved (verbatim) into assembleAbcReport()
    // so the screen and its export share one code path; the route must call it.
    const routeSrc = src('../../../src/services/inventory/abcClassification.ts');
    assert.ok(/assembleAbcReport\(sourceRows\)/.test(src('../../../src/routes/inventoryAnalytics.ts')), 'the route must use the shared assembler');
    assert.ok(
      /usageBasis\s*===\s*'FULLY_PRICED'\s*\?\s*row\.consumptionValue\s*:\s*0/.test(routeSrc),
      'expected an explicit FULLY_PRICED gate before consumptionValue reaches classifyAbc — found none',
    );
  },
);

