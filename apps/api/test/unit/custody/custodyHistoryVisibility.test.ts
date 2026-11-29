/**
 * inventoryCustodyHistoryAuthorization.test.ts — EPIC-05-UX-CONV-001D.
 *
 * `GET /api/inventory/custody/:id` returns a parcel's append-only
 * InventoryCustodyEvent chain. Before this task it returned the LAST 100
 * EVENTS OF ANY RECORD in the caller's site to ANY holder of
 * `inventory.location.read` — a verb every operational role holds. A dentist
 * who carried one implant for ten minutes could therefore read the entire
 * subsequent chain of that parcel: who else held it, who consumed it, and (if
 * they hold patient linkage) on which patient.
 *
 * This suite pins the fix in services/inventory/custodyHistoryVisibility.ts:
 * exhaustive unit coverage of the pure policy, plus source regressions that
 * the service and route really apply it — the same two-layer technique
 * inventoryCustodyFlow.test.ts uses, because custodyService.ts imports a live
 * PrismaClient at module scope and cannot be imported without a database.
 *
 * The DB-backed proof that the WHERE clause really excludes those rows in
 * Postgres lives in dbVerification/inventoryCustodyHistoryDb.test.ts.
 *
 * Run with: tsx src/tests/inventoryCustodyHistoryAuthorization.test.ts
 */
// Ported from NoraMedi server/src/tests/inventoryCustodyHistoryAuthorization.test.ts @35fe2b53 — tsx/node:assert script → vitest (every assertion kept; clinic/role names mapped).
import { test } from 'vitest';
const section = (_title: string): void => {};

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CUSTODY_HISTORY_SCOPES,
  custodyHistoryScopeForRole,
  custodyHistoryWhere,
  filterCustodyHistory,
  isCustodyParticipant,
  type CustodyHistoryScope,
} from '../../../src/services/inventory/custodyHistoryVisibility.js';
import { ROLE_INVENTORY_PERMISSIONS, mayViewSubjectLinkage } from '../../../src/permissions/inventoryPermissions.js';
import type { StockRole } from '../../../src/permissions/roles.js';






const ALL_ROLES: StockRole[] = [
  'OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF',
  'PRACTITIONER', 'FRONT_DESK', 'FINANCE', 'ASSISTANT',
];

const WAREHOUSE = 'user-warehouse';
const COURIER = 'user-courier';
const DENTIST_A = 'user-dentist-a';
const DENTIST_B = 'user-dentist-b';
const MANAGER = 'user-manager';

/**
 * A realistic full chain for one parcel: received into the warehouse,
 * transferred to a courier, handed over to dentist A, returned by A to the
 * warehouse, then re-issued to dentist B who consumes it on a patient.
 *
 * Dentist A leaves custody at event 4. Everything from event 5 onward is the
 * "later unrelated chain" A must never see.
 */
const CHAIN = [
  { id: 'e1', type: 'RECEIVE', fromCustodianUserId: null, toCustodianUserId: null, actorUserId: WAREHOUSE },
  { id: 'e2', type: 'TRANSFER', fromCustodianUserId: null, toCustodianUserId: COURIER, actorUserId: WAREHOUSE },
  { id: 'e3', type: 'HANDOVER', fromCustodianUserId: COURIER, toCustodianUserId: DENTIST_A, actorUserId: COURIER },
  { id: 'e4', type: 'RETURN', fromCustodianUserId: DENTIST_A, toCustodianUserId: null, actorUserId: DENTIST_A },
  { id: 'e5', type: 'TRANSFER', fromCustodianUserId: null, toCustodianUserId: COURIER, actorUserId: WAREHOUSE },
  { id: 'e6', type: 'HANDOVER', fromCustodianUserId: COURIER, toCustodianUserId: DENTIST_B, actorUserId: COURIER },
  { id: 'e7', type: 'CONSUME', fromCustodianUserId: DENTIST_B, toCustodianUserId: null, actorUserId: DENTIST_B },
];

const idsVisibleTo = (scope: CustodyHistoryScope, viewer: string) =>
  filterCustodyHistory(CHAIN, scope, viewer).map((e) => e.id);

async function main() {
  section('Scope assignment per role');

  test('management roles get the broad site-scoped view', () => {
    for (const role of ['OWNER', 'ORG_ADMIN', 'SITE_MANAGER'] as StockRole[]) {
      assert.equal(custodyHistoryScopeForRole(role), 'FULL_SITE', role);
    }
  });

  test('warehouse roles get the operational chain', () => {
    for (const role of ['WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF'] as StockRole[]) {
      assert.equal(custodyHistoryScopeForRole(role), 'OPERATIONAL', role);
    }
  });

  test('practitioner and transport roles are participant-only', () => {
    for (const role of ['PRACTITIONER', 'ASSISTANT'] as StockRole[]) {
      assert.equal(custodyHistoryScopeForRole(role), 'PARTICIPANT_ONLY', role);
    }
  });

  test('roles that hold neither location.read nor assigned.read get NONE (fails closed)', () => {
    for (const role of ['FRONT_DESK', 'FINANCE'] as StockRole[]) {
      assert.equal(custodyHistoryScopeForRole(role), 'NONE', role);
      const perms = ROLE_INVENTORY_PERMISSIONS[role];
      assert.ok(!perms.has('inventory.location.read'), `${role} unexpectedly holds location.read`);
      assert.ok(!perms.has('inventory.assigned.read'), `${role} unexpectedly holds assigned.read`);
    }
  });

  test('the scope function is total over every canonical role and returns a declared scope', () => {
    for (const role of ALL_ROLES) {
      const scope = custodyHistoryScopeForRole(role);
      assert.ok(CUSTODY_HISTORY_SCOPES.includes(scope), `${role} -> ${scope}`);
    }
  });

  test('an unknown/garbage role falls through to NONE rather than a wide scope', () => {
    assert.equal(custodyHistoryScopeForRole('SOMETHING_NEW' as StockRole), 'NONE');
    assert.equal(custodyHistoryScopeForRole('' as StockRole), 'NONE');
  });

  test('every role granted a non-NONE scope actually holds a custody read verb', () => {
    for (const role of ALL_ROLES) {
      if (custodyHistoryScopeForRole(role) === 'NONE') continue;
      const perms = ROLE_INVENTORY_PERMISSIONS[role];
      assert.ok(
        perms.has('inventory.location.read') || perms.has('inventory.assigned.read'),
        `${role} was granted history scope without holding a custody read verb`,
      );
    }
  });

  section('A past holder cannot see the later chain (the core requirement)');

  test('dentist A sees ONLY the two legs they took part in — not the re-issue, not the consumption', () => {
    assert.deepEqual(idsVisibleTo('PARTICIPANT_ONLY', DENTIST_A), ['e3', 'e4']);
  });

  test('dentist A cannot see who held the parcel after them, nor that it was consumed at all', () => {
    const visible = idsVisibleTo('PARTICIPANT_ONLY', DENTIST_A);
    for (const later of ['e5', 'e6', 'e7']) {
      assert.ok(!visible.includes(later), `dentist A leaked later event ${later}`);
    }
  });

  test('dentist B — the later holder — cannot see the earlier chain either; visibility is symmetric', () => {
    assert.deepEqual(idsVisibleTo('PARTICIPANT_ONLY', DENTIST_B), ['e6', 'e7']);
  });

  test('the courier (transport) sees exactly the legs it moved, in both directions', () => {
    assert.deepEqual(idsVisibleTo('PARTICIPANT_ONLY', COURIER), ['e2', 'e3', 'e5', 'e6']);
  });

  test('a participant-only user with NO participation in this parcel sees an empty chain', () => {
    assert.deepEqual(idsVisibleTo('PARTICIPANT_ONLY', 'user-uninvolved'), []);
  });

  // The tests above pass a scope literal. These go role -> scope -> filter, so
  // that widening a role's mapping (say PRACTITIONER to OPERATIONAL) breaks a
  // BEHAVIOUR assertion about leaked events, not merely a mapping assertion.
  test('BY ROLE: a PRACTITIONER reading this parcel sees only their own two legs', () => {
    const scope = custodyHistoryScopeForRole('PRACTITIONER');
    assert.deepEqual(filterCustodyHistory(CHAIN, scope, DENTIST_A).map((e) => e.id), ['e3', 'e4']);
  });

  test('BY ROLE: a PRACTITIONER never sees the consumption another dentist performed later', () => {
    const scope = custodyHistoryScopeForRole('PRACTITIONER');
    const visible = filterCustodyHistory(CHAIN, scope, DENTIST_A).map((e) => e.id);
    assert.ok(!visible.includes('e7'), 'a past holder leaked a later CONSUME event');
    assert.ok(!visible.includes('e6'), 'a past holder leaked a later HANDOVER to someone else');
  });

  test('BY ROLE: an ASSISTANT (transport) reading this parcel sees only the legs it moved', () => {
    const scope = custodyHistoryScopeForRole('ASSISTANT');
    assert.deepEqual(filterCustodyHistory(CHAIN, scope, COURIER).map((e) => e.id), ['e2', 'e3', 'e5', 'e6']);
  });

  test('BY ROLE: an uninvolved PRACTITIONER in the same site gets nothing at all from a guessed record id', () => {
    const scope = custodyHistoryScopeForRole('PRACTITIONER');
    assert.deepEqual(filterCustodyHistory(CHAIN, scope, 'user-uninvolved'), []);
  });

  test('BY ROLE: FRONT_DESK/FINANCE get nothing even if their user id appears in the chain', () => {
    for (const role of ['FRONT_DESK', 'FINANCE'] as StockRole[]) {
      const scope = custodyHistoryScopeForRole(role);
      assert.deepEqual(filterCustodyHistory(CHAIN, scope, WAREHOUSE), [], role);
    }
  });

  test('BY ROLE: only the two warehouse roles and the three management roles ever see the whole chain', () => {
    const full = CHAIN.map((e) => e.id);
    const seesEverything = ALL_ROLES.filter(
      (role) => filterCustodyHistory(CHAIN, custodyHistoryScopeForRole(role), 'user-uninvolved').map((e) => e.id).join() === full.join(),
    );
    assert.deepEqual(seesEverything.sort(), [
      'SITE_MANAGER', 'ORG_ADMIN', 'OWNER', 'WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF',
    ].sort());
  });

  test('participation counts as previous holder, new holder, OR actor — all three, no others', () => {
    assert.equal(isCustodyParticipant({ fromCustodianUserId: 'u1' }, 'u1'), true);
    assert.equal(isCustodyParticipant({ toCustodianUserId: 'u1' }, 'u1'), true);
    assert.equal(isCustodyParticipant({ actorUserId: 'u1' }, 'u1'), true);
    assert.equal(isCustodyParticipant({ fromCustodianUserId: 'u2', toCustodianUserId: 'u3', actorUserId: 'u4' }, 'u1'), false);
  });

  test('a null participation field never matches a caller, and an empty viewer id never matches anything', () => {
    assert.equal(isCustodyParticipant({ fromCustodianUserId: null, toCustodianUserId: null, actorUserId: null }, ''), false);
    // A warehouse RECEIVE has both custodian fields null; an empty viewer id
    // must not be treated as "equal to null" and match it.
    assert.equal(isCustodyParticipant({ fromCustodianUserId: null, toCustodianUserId: null, actorUserId: WAREHOUSE }, ''), false);
    assert.deepEqual(idsVisibleTo('PARTICIPANT_ONLY', ''), []);
  });

  section('Wider scopes and fail-closed behaviour');

  test('warehouse roles see the whole operational chain for the record', () => {
    assert.deepEqual(idsVisibleTo('OPERATIONAL', WAREHOUSE), CHAIN.map((e) => e.id));
  });

  test('management sees the whole chain', () => {
    assert.deepEqual(idsVisibleTo('FULL_SITE', MANAGER), CHAIN.map((e) => e.id));
  });

  test('NONE yields an empty chain regardless of participation — a FRONT_DESK who somehow reached the handler sees nothing', () => {
    assert.deepEqual(idsVisibleTo('NONE', WAREHOUSE), []);
    assert.deepEqual(idsVisibleTo('NONE', DENTIST_A), []);
  });

  section('The Prisma predicate and the in-memory filter must agree');

  test('FULL_SITE / OPERATIONAL add no WHERE restriction', () => {
    assert.equal(custodyHistoryWhere('FULL_SITE', MANAGER), null);
    assert.equal(custodyHistoryWhere('OPERATIONAL', WAREHOUSE), null);
  });

  test('NONE returns false — the caller must short-circuit to an empty list, never query unrestricted', () => {
    assert.equal(custodyHistoryWhere('NONE', WAREHOUSE), false);
  });

  test('PARTICIPANT_ONLY returns an OR over exactly the three participation columns', () => {
    const where = custodyHistoryWhere('PARTICIPANT_ONLY', DENTIST_A);
    assert.notEqual(where, false);
    assert.notEqual(where, null);
    assert.deepEqual(where, {
      OR: [
        { fromCustodianUserId: DENTIST_A },
        { toCustodianUserId: DENTIST_A },
        { actorUserId: DENTIST_A },
      ],
    });
  });

  test('PARTICIPANT_ONLY with an empty viewer id fails closed to false, never to an unrestricted query', () => {
    assert.equal(custodyHistoryWhere('PARTICIPANT_ONLY', ''), false);
  });

  test('evaluating the WHERE predicate by hand reproduces filterCustodyHistory exactly, for every viewer', () => {
    for (const viewer of [WAREHOUSE, COURIER, DENTIST_A, DENTIST_B, 'user-uninvolved']) {
      const where = custodyHistoryWhere('PARTICIPANT_ONLY', viewer);
      assert.ok(where !== false && where !== null, `${viewer} unexpectedly produced no OR predicate`);
      const clauses = (where as { OR: Array<Record<string, string>> }).OR;
      const byWhere = CHAIN.filter((e) =>
        clauses.some((clause) => {
          const [[column, value]] = Object.entries(clause);
          return (e as unknown as Record<string, unknown>)[column] === value;
        }),
      ).map((e) => e.id);
      assert.deepEqual(byWhere, idsVisibleTo('PARTICIPANT_ONLY', viewer), viewer);
    }
  });

  section('Patient linkage and cost are NOT widened by any history scope');

  test('warehouse roles keep their patient-identity exclusion regardless of the wide OPERATIONAL scope', () => {
    for (const role of ['WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF'] as StockRole[]) {
      assert.equal(custodyHistoryScopeForRole(role), 'OPERATIONAL', role);
      assert.equal(mayViewSubjectLinkage(role), false, `${role} must never see patient identity on a custody read`);
    }
  });

  test('ASSISTANT (transport) also never sees patient identity', () => {
    assert.equal(mayViewSubjectLinkage('ASSISTANT'), false);
  });

  section('Source regression — custodyService.ts really applies the policy');

  const here = path.dirname(fileURLToPath(import.meta.url));
  const servicePath = path.resolve(here, '../../../src/services/inventory/custodyService.ts');
  const serviceSrc = fs.readFileSync(servicePath, 'utf8');
  const routePath = path.resolve(here, '../../../src/routes/inventoryCustody.ts');
  const routeSrc = fs.readFileSync(routePath, 'utf8');

  test('locateParcel takes a historyScope and a viewerUserId', () => {
    const idx = serviceSrc.indexOf('export async function locateParcel(');
    assert.ok(idx >= 0, 'locateParcel not found');
    const sig = serviceSrc.slice(idx, idx + 400);
    assert.match(sig, /historyScope:\s*CustodyHistoryScope/);
    assert.match(sig, /viewerUserId:\s*string/);
  });

  test('the scope is applied as a Prisma WHERE clause, not as a post-fetch filter', () => {
    const idx = serviceSrc.indexOf('export async function locateParcel(');
    const body = serviceSrc.slice(idx, idx + 2600);
    assert.match(body, /custodyHistoryWhere\(args\.historyScope,\s*args\.viewerUserId\)/);
    assert.match(
      body,
      /where:\s*\{\s*custodyRecordId:\s*record\.id,\s*siteId:\s*args\.siteId,\s*\.\.\.\(scopeWhere \?\? \{\}\)\s*\}/,
      'the scope predicate must be spread into the findMany where clause',
    );
  });

  test('a false predicate short-circuits to an empty chain BEFORE any event query runs', () => {
    const idx = serviceSrc.indexOf('const scopeWhere = custodyHistoryWhere(');
    assert.ok(idx >= 0);
    const findManyIdx = serviceSrc.indexOf('prisma.inventoryCustodyEvent.findMany', idx);
    const between = serviceSrc.slice(idx, findManyIdx);
    assert.match(between, /if \(scopeWhere === false\)/);
    assert.match(between, /events:\s*\[\]/);
    assert.ok(between.indexOf('return') < between.length, 'the short-circuit must return before the query');
  });

  test('locateParcel still scopes the record itself to the caller site (cross-site reads stay 404)', () => {
    const idx = serviceSrc.indexOf('export async function locateParcel(');
    const body = serviceSrc.slice(idx, idx + 1200);
    assert.match(body, /findFirst\(\{\s*where:\s*\{\s*id:\s*args\.custodyRecordId,\s*siteId:\s*args\.siteId\s*\}/);
    assert.match(body, /if \(!record\) return null;/);
  });

  test('the event query stays site-scoped as well — the scope predicate never replaces tenant scoping', () => {
    const idx = serviceSrc.indexOf('prisma.inventoryCustodyEvent.findMany');
    const body = serviceSrc.slice(idx, idx + 400);
    assert.match(body, /siteId:\s*args\.siteId/);
  });

  test('no cost field is selected anywhere in locateParcel — a custody read cannot become a cost back door', () => {
    const idx = serviceSrc.indexOf('export async function locateParcel(');
    const end = serviceSrc.indexOf('\n}', serviceSrc.indexOf('return { record, events };', idx));
    const body = serviceSrc.slice(idx, end);
    for (const forbidden of ['unitCost', 'totalCost', 'costPerUnit', 'purchasePrice', 'unitPrice']) {
      assert.ok(!body.includes(forbidden), `locateParcel selects a cost field: ${forbidden}`);
    }
  });

  test('patient linkage is still SELECTED conditionally, not selected-then-stripped', () => {
    const idx = serviceSrc.indexOf('export async function locateParcel(');
    const body = serviceSrc.slice(idx, idx + 2600);
    assert.match(body, /\.\.\.\(args\.includeSubjectLinkage/);
  });

  section('Source regression — the route wires the caller identity through');

  test('the route computes the scope from the CLINIC-EFFECTIVE role, not the raw user role', () => {
    assert.match(routeSrc, /const \{ siteId, role \} = inventoryContext\(req\);/);
    assert.match(routeSrc, /historyScope:\s*custodyHistoryScopeForRole\(role\)/);
  });

  test('the route passes the authenticated caller id as the viewer — never a client-supplied value', () => {
    const idx = routeSrc.indexOf('historyScope: custodyHistoryScopeForRole(role)');
    const body = routeSrc.slice(idx, idx + 200);
    assert.match(body, /viewerUserId:\s*req\.user!\.id/);
    assert.ok(!/viewerUserId:\s*(req\.query|req\.body|req\.params)/.test(routeSrc), 'viewer id must not come from the request payload');
  });

  test('the detail route is still gated on inventory.location.read — the scope narrows, it never replaces the gate', () => {
    assert.match(
      routeSrc,
      /router\.get\('\/inventory\/custody\/:id',\s*requireInventoryProPermission\('inventory\.location\.read'\)/,
    );
  });

  test('a missing record still 404s — the same response an id from another site produces (no enumeration oracle)', () => {
    const idx = routeSrc.indexOf("router.get('/inventory/custody/:id'");
    const body = routeSrc.slice(idx, idx + 1200);
    assert.match(body, /if \(!result\) return res\.status\(404\)/);
  });

  test('custodyHistoryVisibility.ts imports no Prisma client — it stays pure and DB-free', () => {
    const policyPath = path.resolve(here, '../../../src/services/inventory/custodyHistoryVisibility.ts');
    const policySrc = fs.readFileSync(policyPath, 'utf8');
    assert.ok(!policySrc.includes('@prisma/client'), 'policy module must not import the Prisma client');
    assert.ok(!/from '\.\.\/\.\.\/db\.js'/.test(policySrc), 'policy module must not import the db singleton');
  });

}

main();
