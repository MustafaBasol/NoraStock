/**
 * inventoryCustodyAnalytics.test.ts — EPIC-05-INV-CUSTODY-UX-RBAC-001-R2
 * (Section F). "Zimmet Panosu" manager analytics.
 *
 * Run with: cd server && npx tsx src/tests/inventoryCustodyAnalytics.test.ts
 *
 * Two parts:
 *  1. REAL execution of the pure services/inventory/custodyAnalytics.ts
 *     functions (no mocking needed — they take plain arrays and are directly
 *     importable, per that file's own "pure module" header).
 *  2. Source regression over routes/inventoryCustody.ts's two new routes —
 *     same technique the rest of this task's non-DB suites use (no live
 *     Postgres available in this environment).
 */
// Ported from NoraMedi server/src/tests/inventoryCustodyAnalytics.test.ts @35fe2b53 — tsx/node:assert script → vitest (every assertion kept; clinic/role names mapped).
import { test } from 'vitest';
const section = (_title: string): void => {};

/** NoraMedi tests addressed sources relative to server/src/tests; map to the NoraStock layout. */
function mapSrc(rel: string): string {
  return rel
    .replace(/^\.\.\/\.\.\/prisma\//, '../../../prisma/')
    .replace(/^\.\.\/utils\/inventoryPermissions\.ts$/, '../../../src/permissions/inventoryPermissions.ts')
    .replace(/^\.\.\/(services|routes)\//, '../../../src/$1/');
}

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  computeCustodyComposition,
  rankCustodians,
  type CompositionRecordInput,
  type CustodianRecordInput,
} from '../../../src/services/inventory/custodyAnalytics.js';






function src(relPath: string) {
  return readFileSync(fileURLToPath(new URL(mapSrc(relPath), import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
}

// ═══════════════════════════════════════════════════════════════════════════
// Part 1 — computeCustodyComposition (Chart 1)
// ═══════════════════════════════════════════════════════════════════════════

section('── computeCustodyComposition — zero-state ──────────────────────────');

test('no records at all -> every bucket zero', () => {
  const result = computeCustodyComposition([]);
  assert.deepEqual(result, { depoda: 0, zimmette: 0, karantinada: 0, total: 0 });
});

section('── computeCustodyComposition — aggregation correctness ─────────────');

test('a mix of WAREHOUSE, held, and quarantined records buckets correctly', () => {
  const records: CompositionRecordInput[] = [
    { location: 'WAREHOUSE', batchStatus: null }, // Depoda (QUANTITY item, no batch)
    { location: 'WAREHOUSE', batchStatus: 'active' }, // Depoda (LOT item, active batch)
    { location: 'STAFF', batchStatus: null }, // Zimmette (QUANTITY item)
    { location: 'PRACTITIONER', batchStatus: 'active' }, // Zimmette (LOT item)
    { location: 'IN_TRANSIT', batchStatus: null }, // Zimmette
    { location: 'RETURN_PENDING', batchStatus: null }, // Zimmette
    { location: 'WAREHOUSE', batchStatus: 'quarantined' }, // Karantinada
    { location: 'STAFF', batchStatus: 'quarantined' }, // Karantinada — location ignored
    { location: 'WAREHOUSE', batchStatus: 'recalled' }, // Karantinada
  ];
  const result = computeCustodyComposition(records);
  assert.deepEqual(result, { depoda: 2, zimmette: 4, karantinada: 3, total: 9 });
});

section('── computeCustodyComposition — no double-counting ───────────────────');

test('every record lands in EXACTLY ONE bucket: depoda + zimmette + karantinada === total === records.length', () => {
  const records: CompositionRecordInput[] = [
    { location: 'WAREHOUSE', batchStatus: 'quarantined' },
    { location: 'WAREHOUSE', batchStatus: null },
    { location: 'STAFF', batchStatus: 'recalled' },
    { location: 'PRACTITIONER', batchStatus: null },
    { location: 'IN_TRANSIT', batchStatus: 'recalled' },
  ];
  const result = computeCustodyComposition(records);
  assert.equal(result.depoda + result.zimmette + result.karantinada, records.length);
  assert.equal(result.total, records.length);
});

test('a quarantined batch sitting physically in WAREHOUSE counts ONLY toward karantinada, never toward depoda too', () => {
  const result = computeCustodyComposition([{ location: 'WAREHOUSE', batchStatus: 'quarantined' }]);
  assert.equal(result.karantinada, 1);
  assert.equal(result.depoda, 0);
  assert.equal(result.total, 1);
});

test('a quarantined batch held by a person counts ONLY toward karantinada, never toward zimmette too', () => {
  const result = computeCustodyComposition([{ location: 'STAFF', batchStatus: 'quarantined' }]);
  assert.equal(result.karantinada, 1);
  assert.equal(result.zimmette, 0);
  assert.equal(result.total, 1);
});

section('── computeCustodyComposition — QUANTITY / LOT / SERIALIZED fixtures ─');

test('QUANTITY item custody (no batch) can never land in karantinada, matching the domain rule that only a batch can be quarantined', () => {
  const records: CompositionRecordInput[] = [
    { location: 'WAREHOUSE', batchStatus: null },
    { location: 'STAFF', batchStatus: null },
  ];
  const result = computeCustodyComposition(records);
  assert.equal(result.karantinada, 0);
  assert.equal(result.depoda + result.zimmette, 2);
});

test('a LOT batch (quantity > 1 worth of physical identity, one custody row) and a SERIALIZED unit (quantity 1, its own row) are both simply one record each — the metric never inspects quantity', () => {
  const records: CompositionRecordInput[] = [
    { location: 'WAREHOUSE', batchStatus: 'active' }, // LOT aggregate parcel
    { location: 'STAFF', batchStatus: 'active' }, // SERIALIZED unit
  ];
  const result = computeCustodyComposition(records);
  assert.equal(result.total, 2);
  assert.equal(result.depoda, 1);
  assert.equal(result.zimmette, 1);
});

test('a terminal location (e.g. CONSUMED) is never counted in any bucket, even if it slipped through the caller\'s isActive filter', () => {
  const result = computeCustodyComposition([{ location: 'CONSUMED', batchStatus: null }]);
  assert.deepEqual(result, { depoda: 0, zimmette: 0, karantinada: 0, total: 0 });
});

// ═══════════════════════════════════════════════════════════════════════════
// Part 2 — rankCustodians (Chart 2)
// ═══════════════════════════════════════════════════════════════════════════

section('── rankCustodians — zero-state ──────────────────────────────────────');

test('no records at all -> empty ranking', () => {
  const result = rankCustodians([]);
  assert.deepEqual(result, { top: [], otherCount: 0, otherCustodianCount: 0, totalCustodians: 0, totalRecords: 0 });
});

test('only WAREHOUSE (null-custodian) records -> empty ranking, none counted', () => {
  const records: CustodianRecordInput[] = [{ custodianUserId: null }, { custodianUserId: null }];
  const result = rankCustodians(records);
  assert.deepEqual(result, { top: [], otherCount: 0, otherCustodianCount: 0, totalCustodians: 0, totalRecords: 0 });
});

section('── rankCustodians — top-N + others correctness ─────────────────────');

test('7 custodians, topN=5 -> top 5 by count, remaining 2 summed into otherCount/otherCustodianCount', () => {
  const records: CustodianRecordInput[] = [
    ...Array(10).fill({ custodianUserId: 'u1' }),
    ...Array(8).fill({ custodianUserId: 'u2' }),
    ...Array(6).fill({ custodianUserId: 'u3' }),
    ...Array(5).fill({ custodianUserId: 'u4' }),
    ...Array(4).fill({ custodianUserId: 'u5' }),
    ...Array(3).fill({ custodianUserId: 'u6' }),
    ...Array(1).fill({ custodianUserId: 'u7' }),
  ];
  const result = rankCustodians(records, 5);
  assert.deepEqual(
    result.top.map((r) => r.custodianUserId),
    ['u1', 'u2', 'u3', 'u4', 'u5'],
  );
  assert.deepEqual(
    result.top.map((r) => r.count),
    [10, 8, 6, 5, 4],
  );
  assert.equal(result.otherCount, 3 + 1);
  assert.equal(result.otherCustodianCount, 2);
  assert.equal(result.totalCustodians, 7);
  assert.equal(result.totalRecords, records.length);
});

test('fewer than topN custodians -> everyone is in `top`, otherCount/otherCustodianCount are zero', () => {
  const records: CustodianRecordInput[] = [{ custodianUserId: 'u1' }, { custodianUserId: 'u2' }];
  const result = rankCustodians(records, 5);
  assert.equal(result.top.length, 2);
  assert.equal(result.otherCount, 0);
  assert.equal(result.otherCustodianCount, 0);
});

section('── rankCustodians — deterministic ranking ───────────────────────────');

test('a count tie is broken by custodianUserId ascending, deterministically, regardless of input order', () => {
  const recordsA: CustodianRecordInput[] = [{ custodianUserId: 'zzz' }, { custodianUserId: 'aaa' }];
  const recordsB: CustodianRecordInput[] = [{ custodianUserId: 'aaa' }, { custodianUserId: 'zzz' }];
  const resultA = rankCustodians(recordsA);
  const resultB = rankCustodians(recordsB);
  assert.deepEqual(
    resultA.top.map((r) => r.custodianUserId),
    ['aaa', 'zzz'],
  );
  assert.deepEqual(resultA.top, resultB.top);
});

test('ranking is strictly by count DESC when counts differ, irrespective of custodianUserId ordering', () => {
  const records: CustodianRecordInput[] = [
    { custodianUserId: 'aaa' },
    { custodianUserId: 'zzz' },
    { custodianUserId: 'zzz' },
    { custodianUserId: 'zzz' },
  ];
  const result = rankCustodians(records);
  assert.deepEqual(
    result.top.map((r) => r.custodianUserId),
    ['zzz', 'aaa'],
  );
});

// ═══════════════════════════════════════════════════════════════════════════
// Part 3 — routes/inventoryCustody.ts source regression
// ═══════════════════════════════════════════════════════════════════════════

const custodySrc = src('../routes/inventoryCustody.ts');

function routeBlock(fileSrc: string, startMarker: string, endMarker?: string) {
  const start = fileSrc.indexOf(startMarker);
  assert.ok(start >= 0, `marker not found: ${startMarker}`);
  const end = endMarker ? fileSrc.indexOf(endMarker, start + startMarker.length) : undefined;
  return end && end > start ? fileSrc.slice(start, end) : fileSrc.slice(start);
}

section('── inventoryCustody.ts — analytics routes (source regression) ──────');

test("GET /inventory/custody/analytics/composition requires 'inventory.product.manage'", () => {
  const block = routeBlock(
    custodySrc,
    "'/inventory/custody/analytics/composition'",
    "'/inventory/custody/analytics/custodians'",
  );
  assert.match(block, /requireInventoryProPermission\('inventory\.product\.manage'\)/);
  assert.match(block, /getCustodyCompositionAnalytics\(\{\s*siteId\s*\}\)/);
});

test("GET /inventory/custody/analytics/custodians requires 'inventory.product.manage'", () => {
  const block = routeBlock(
    custodySrc,
    "'/inventory/custody/analytics/custodians'",
    "'/inventory/custody/label-groups'",
  );
  assert.match(block, /requireInventoryProPermission\('inventory\.product\.manage'\)/);
  assert.match(block, /getTopCustodianAnalytics\(\{\s*siteId,\s*topN:\s*5\s*\}\)/);
});

test('both analytics routes are registered before the literal-path-free /:id route, and read siteId only from inventoryContext(req)', () => {
  const compositionIdx = custodySrc.indexOf("'/inventory/custody/analytics/composition'");
  const custodiansIdx = custodySrc.indexOf("'/inventory/custody/analytics/custodians'");
  const idRouteIdx = custodySrc.indexOf("'/inventory/custody/:id'");
  assert.ok(compositionIdx >= 0 && compositionIdx < idRouteIdx);
  assert.ok(custodiansIdx >= 0 && custodiansIdx < idRouteIdx);

  const block = routeBlock(
    custodySrc,
    "'/inventory/custody/analytics/composition'",
    "'/inventory/custody/label-groups'",
  );
  assert.match(block, /const \{ siteId \} = inventoryContext\(req\)/);
  assert.equal(/req\.(body|query)\.siteId/.test(block), false);
});

section('── custodyService.ts — analytics query functions (source regression) ─');

const serviceSrc = src('../services/inventory/custodyService.ts');

test('getCustodyCompositionAnalytics selects only location + batch.status, never cost/patient fields', () => {
  const block = routeBlock(
    serviceSrc,
    'export async function getCustodyCompositionAnalytics',
    'export async function getTopCustodianAnalytics',
  );
  assert.match(block, /select:\s*\{\s*location:\s*true,\s*batch:\s*\{\s*select:\s*\{\s*status:\s*true\s*\}\s*\}\s*\}/);
  assert.doesNotMatch(block, /unitCost/);
  assert.doesNotMatch(block, /patientId/);
});

test('getTopCustodianAnalytics filters custodianUserId not null and selects only display names for the top slice', () => {
  const block = routeBlock(serviceSrc, 'export async function getTopCustodianAnalytics');
  assert.match(block, /custodianUserId:\s*\{\s*not:\s*null\s*\}/);
  assert.match(block, /select:\s*\{\s*id:\s*true,\s*name:\s*true\s*\}/);
  assert.doesNotMatch(block, /unitCost/);
});

