/**
 * inventoryCustodySelfCustodyList.test.ts — EPIC-05-UX-CONV-001 (custody-chain
 * operational-flow correction), Part B: WAREHOUSE_STAFF self-custody
 * visibility via GET /inventory/custody/assigned-to-me (list).
 *
 * Run with: cd server && npx tsx src/tests/inventoryCustodySelfCustodyList.test.ts
 *
 * custodyService.ts imports a live PrismaClient at module scope (same
 * constraint as inventoryCustodyFlow.test.ts), so this file:
 *   1. Re-implements the route's per-site access-caching filter loop
 *      against a plain in-memory fixture, and
 *   2. Reads the real service/route source for source-regression assertions
 *      that the SIMULATED shape matches the real query/select/loop.
 */
// Ported from NoraMedi server/src/tests/inventoryCustodySelfCustodyList.test.ts @35fe2b53 — tsx/node:assert script → vitest (every assertion kept; clinic/role names mapped).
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






function src(relPath: string) {
  return readFileSync(fileURLToPath(new URL(mapSrc(relPath), import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
}

const custodySrc = src('../services/inventory/custodyService.ts');
const routeSrc = src('../routes/inventoryCustody.ts');

function listAssignedCustodyRecordsForRecipientBody(): string {
  const fnStart = custodySrc.indexOf('export async function listAssignedCustodyRecordsForRecipient');
  assert.ok(fnStart >= 0, 'listAssignedCustodyRecordsForRecipient not found');
  const nextExport = custodySrc.indexOf('\nexport ', fnStart + 1);
  return custodySrc.slice(fnStart, nextExport === -1 ? custodySrc.length : nextExport);
}

// ═══════════════════════════════════════════════════════════════════════

section('── listAssignedCustodyRecordsForRecipient — ownership-only query shape ──');

test('scopes strictly by custodianUserId (ownership) and isActive — never a siteId (there is no single one)', () => {
  const body = listAssignedCustodyRecordsForRecipientBody();
  assert.match(body, /where:\s*\{\s*custodianUserId:\s*args\.recipientUserId,\s*isActive:\s*true\s*\}/);
});

test('projection carries no patient linkage, no cost field, no custodianUserId/qrCode/pending-acceptance flag — minimum necessary only', () => {
  const body = listAssignedCustodyRecordsForRecipientBody();
  for (const forbidden of ['patientId', 'patient:', 'unitCost', 'appointmentId', 'treatmentCaseId', 'custodian:', 'custodianUserId: true', 'pendingAcceptanceFor', 'qrCode: true']) {
    assert.ok(!body.includes(forbidden), `projection leaks "${forbidden}"`);
  }
  assert.match(body, /select:\s*\{/, 'must use an explicit select, never a full-row include');
});

test('the function is exported for the route to call', () => {
  assert.ok(custodySrc.includes('export async function listAssignedCustodyRecordsForRecipient'));
});

section('── Route: GET /inventory/custody/assigned-to-me — ownership-scoped, per-site re-verified ──');

function assignedToMeListRouteBody(): string {
  const idx = routeSrc.indexOf("router.get('/inventory/custody/assigned-to-me',");
  assert.ok(idx >= 0, 'GET /inventory/custody/assigned-to-me route not found');
  const nextRoute = routeSrc.indexOf("router.get('/inventory/custody/assigned-to-me/:id'", idx + 1);
  let body = routeSrc.slice(idx, nextRoute === -1 ? routeSrc.length : nextRoute);
  // Trim trailing text after this route's own closing `});` — the doc
  // comment describing the NEXT route (assigned-to-me/:id) sits between
  // that `});` and the next router.get( call, and would otherwise be
  // misattributed to THIS route's body (that comment literally contains the
  // words "requireInventoryProPermission" while explaining why IT doesn't use
  // one — a false positive for the assertion below).
  const lastClose = body.lastIndexOf('\n});');
  if (lastClose >= 0) body = body.slice(0, lastClose + 4);
  return body;
}

test('the route is registered BEFORE the catch-all /:id route (and not confused with /:id itself)', () => {
  const listIdx = routeSrc.indexOf("router.get('/inventory/custody/assigned-to-me',");
  const catchAllIdx = routeSrc.indexOf("router.get('/inventory/custody/:id'");
  assert.ok(listIdx >= 0 && catchAllIdx >= 0 && listIdx < catchAllIdx);
});

test('an unauthenticated caller is rejected before any query runs', () => {
  const body = assignedToMeListRouteBody();
  assert.match(body, /if \(!req\.user\) return res\.status\(401\)/);
});

test('the handler authorizes by ownership: queries with the CALLER as recipientUserId', () => {
  const body = assignedToMeListRouteBody();
  assert.match(body, /listAssignedCustodyRecordsForRecipient\(\{\s*recipientUserId:\s*req\.user!\.id\s*\}\)/);
});

test('is deliberately NOT wrapped in requireInventoryProPermission — access is proven by ownership, not a role', () => {
  const body = assignedToMeListRouteBody();
  assert.equal(body.includes('requireInventoryProPermission('), false);
  assert.equal(body.includes('requireInventoryProPermissionForRecord('), false);
});

test('re-verifies tenant + module entitlement per distinct siteId via checkInventoryAccessForSite, with zero required permissions', () => {
  const body = assignedToMeListRouteBody();
  assert.match(body, /checkInventoryAccessForSite\(req,\s*record\.siteId,\s*\[\],\s*'inventory\.pro'\)/);
});

test('a record is included only when its own site access check passed', () => {
  const body = assignedToMeListRouteBody();
  // M4 parity (staging fix): the per-site cache now holds that site's resolved permission set (null = no access) so the pushed
  // record can be projected; a failed access check must still yield null and drop the record.
  assert.match(body, /perms = access\.ok \? access\.ctx\.permissions : null;/);
  assert.match(body, /if \(perms\) visible\.push\(projectCustodyBatchFields\(record, perms\)\);/);
  assert.equal(/visible\.push\(record\)/.test(body), false, 'an unprojected record must never be pushed');
});

section('── Per-site access-caching filter — logic proof (mirrors the route loop) ──');

type FakeAccessResult = { ok: boolean };
function filterByClinicAccess(
  records: { id: string; siteId: string }[],
  checkAccess: (siteId: string) => FakeAccessResult,
): { visible: { id: string; siteId: string }[]; checkCount: number } {
  const cache = new Map<string, boolean>();
  const visible: { id: string; siteId: string }[] = [];
  let checkCount = 0;
  for (const record of records) {
    let ok = cache.get(record.siteId);
    if (ok === undefined) {
      checkCount += 1;
      ok = checkAccess(record.siteId).ok;
      cache.set(record.siteId, ok);
    }
    if (ok) visible.push(record);
  }
  return { visible, checkCount };
}

test('a record from a site that fails the access check is dropped, never leaked', () => {
  const records = [
    { id: 'r1', siteId: 'site-A' },
    { id: 'r2', siteId: 'site-B' },
  ];
  const { visible } = filterByClinicAccess(records, (siteId) => ({ ok: siteId === 'site-A' }));
  assert.deepEqual(visible.map((r) => r.id), ['r1']);
});

test('a distinct siteId is checked only ONCE even when many records share it (caching)', () => {
  const records = [
    { id: 'r1', siteId: 'site-A' },
    { id: 'r2', siteId: 'site-A' },
    { id: 'r3', siteId: 'site-A' },
  ];
  const { visible, checkCount } = filterByClinicAccess(records, () => ({ ok: true }));
  assert.equal(checkCount, 1, 'checkInventoryAccessForSite must not be called once per record when the site repeats');
  assert.equal(visible.length, 3);
});

test('records from multiple clinics are each independently gated (a multi-site holder never gets an all-or-nothing result)', () => {
  const records = [
    { id: 'r1', siteId: 'site-A' },
    { id: 'r2', siteId: 'site-B' },
    { id: 'r3', siteId: 'site-A' },
  ];
  const { visible, checkCount } = filterByClinicAccess(records, (siteId) => ({ ok: siteId === 'site-A' }));
  assert.equal(checkCount, 2, 'exactly one check per DISTINCT siteId');
  assert.deepEqual(visible.map((r) => r.id), ['r1', 'r3']);
});

