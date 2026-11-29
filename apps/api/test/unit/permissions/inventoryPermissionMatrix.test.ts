// Ported from NoraMedi server/src/tests/inventoryPermissionMatrix.test.ts @35fe2b53 — node:assert script → vitest. Roles renamed (CLINIC_MANAGER→SITE_MANAGER, DENTIST→PRACTITIONER, RECEPTIONIST→FRONT_DESK, BILLING→FINANCE), VIEWER added.
// Kept: part 1 (exact allow+deny sets per role), part 2 (pure fail-order simulation), projectInventoryCost, canRecordInventoryTransactionType matrix. The source-regression parts (readFileSync of routes/inventory.ts, inventoryUnits.ts, inventoryAuth.ts, inventoryCount.ts) are replaced by behavioural per-role route tests in test/db/stock-core/rolesAndGuards.test.ts.
import { it } from 'vitest';
import assert from 'node:assert/strict';
import {
  INVENTORY_PERMISSIONS,
  ROLE_INVENTORY_PERMISSIONS,
  hasInventoryPermission,
  mayViewSubjectLinkage,
  projectInventoryCost,
  canRecordInventoryTransactionType,
  type InventoryPermission,
} from '../../../src/permissions/inventoryPermissions.js';
import type { StockRole } from '../../../src/permissions/roles.js';

let currentSection = '';
const section = (title: string) => { currentSection = title; };
const test = (name: string, fn: () => void | Promise<void>): void => {
  it(currentSection ? `${currentSection} :: ${name}` : name, fn);
};

const ALL_PERMISSIONS: InventoryPermission[] = [...INVENTORY_PERMISSIONS];

/**
 * Asserts a role's permission set is EXACTLY `expected` — every permission in
 * `expected` is present, and every permission in the full 26-permission
 * vocabulary that is NOT in `expected` is absent. This is what makes
 * "widening a role silently" impossible: adding a permission to the role's
 * Set in inventoryPermissions.ts without updating `expected` here fails the
 * absence half; removing one without updating `expected` fails the presence
 * half.
 */
function assertExactPermissionSet(role: StockRole, expected: InventoryPermission[]) {
  const expectedSet = new Set(expected);
  for (const permission of expected) {
    assert.ok(
      hasInventoryPermission(role, permission),
      `${role} must hold ${permission}`,
    );
  }
  for (const permission of ALL_PERMISSIONS) {
    if (expectedSet.has(permission)) continue;
    assert.equal(
      hasInventoryPermission(role, permission),
      false,
      `${role} must NOT hold ${permission}`,
    );
  }
  // Cross-check against the exported Set directly too, not just the
  // predicate function, so a bug in hasInventoryPermission() itself can't
  // mask a matrix error.
  const actual = ROLE_INVENTORY_PERMISSIONS[role];
  assert.equal(actual.size, expectedSet.size, `${role} permission count mismatch`);
}

section('── Full permission vocabulary sanity ──────────────────────────────────');

await test('INVENTORY_PERMISSIONS declares exactly 27 permissions (documents the full vocabulary size so a silent addition/removal is visible)', () => {
  assert.equal(ALL_PERMISSIONS.length, 27);
});

await test('ROLE_INVENTORY_PERMISSIONS has an entry for every StockRole used in the app', () => {
  const roles: StockRole[] = [
    'OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'PRACTITIONER', 'FRONT_DESK',
    'FINANCE', 'ASSISTANT', 'WAREHOUSE_STAFF', 'WAREHOUSE_MANAGER', 'VIEWER',
  ];
  for (const role of roles) {
    assert.ok(ROLE_INVENTORY_PERMISSIONS[role], `missing matrix entry for ${role}`);
  }
});

section('── OWNER / ORG_ADMIN / SITE_MANAGER — full module access ────────────');

await test('OWNER holds every inventory permission', () => {
  assertExactPermissionSet('OWNER', ALL_PERMISSIONS);
});

await test('ORG_ADMIN holds every inventory permission', () => {
  assertExactPermissionSet('ORG_ADMIN', ALL_PERMISSIONS);
});

await test('SITE_MANAGER holds every inventory permission', () => {
  assertExactPermissionSet('SITE_MANAGER', ALL_PERMISSIONS);
});

section('── WAREHOUSE_STAFF — exact allow list, explicit deny list ─────────────');

const WAREHOUSE_STAFF_EXPECTED: InventoryPermission[] = [
  'inventory.read',
  'inventory.scan',
  'inventory.receive',
  'inventory.transfer.create',
  'inventory.transfer.receive',
  'inventory.return.receive',
  // EPIC-05-UX-CONV-001 (custody-chain operational-flow correction): once a
  // WAREHOUSE_STAFF user legitimately holds STAFF custody (assertCustodianInClinic
  // has no role check), the documented WAREHOUSE -> STAFF -> PRACTITIONER chain
  // requires this role to be able to both hand that custody onward to a
  // practitioner AND give it back to the warehouse pool — see
  // inventoryPermissions.ts's own header comment on WAREHOUSE_STAFF_PERMISSIONS
  // for the full rationale.
  'inventory.return.create',
  'inventory.handover.create',
  'inventory.count',
  'inventory.location.read',
  'inventory.expiry.read',
  'inventory.movement.read',
  // Staff may flag a parcel into the approval queue but never finalize it —
  // see the loss.approve deny assertion below.
  'inventory.loss.write',
];

await test('WAREHOUSE_STAFF holds exactly the US-05.5 allow list plus the EPIC-05-UX-CONV-001 custody-chain additions', () => {
  assertExactPermissionSet('WAREHOUSE_STAFF', WAREHOUSE_STAFF_EXPECTED);
});

await test('WAREHOUSE_STAFF explicitly does NOT hold consume, adjust, expiry.override, loss.approve, product.manage, assigned.read, or handover.receive', () => {
  for (const forbidden of [
    'inventory.consume', 'inventory.adjust', 'inventory.expiry.override',
    'inventory.loss.approve', 'inventory.product.manage',
    'inventory.assigned.read', 'inventory.handover.receive',
  ] as InventoryPermission[]) {
    assert.equal(hasInventoryPermission('WAREHOUSE_STAFF', forbidden), false, `WAREHOUSE_STAFF must not hold ${forbidden}`);
  }
});

await test('WAREHOUSE_STAFF holds nothing financial (cost.read, report.read, supplier.manage, purchase.manage)', () => {
  for (const financial of [
    'inventory.cost.read', 'inventory.report.read', 'inventory.supplier.manage', 'inventory.purchase.manage',
  ] as InventoryPermission[]) {
    assert.equal(hasInventoryPermission('WAREHOUSE_STAFF', financial), false, `WAREHOUSE_STAFF must not hold ${financial}`);
  }
});

section('── WAREHOUSE_MANAGER — strict superset of WAREHOUSE_STAFF ─────────────');

const WAREHOUSE_MANAGER_ADDITIONS: InventoryPermission[] = [
  'inventory.product.manage',
  'inventory.adjust',
  'inventory.loss.approve',
  'inventory.expiry.override',
  'inventory.report.read',
  'inventory.count.approve',
  'inventory.supplier.manage',
  'inventory.purchase.manage',
  'inventory.cost.read',
  // EPIC-05-INV-WAREHOUSE-001
  'inventory.location.manage',
];

await test('WAREHOUSE_MANAGER holds exactly staff + the manager/approval/financial additions', () => {
  assertExactPermissionSet('WAREHOUSE_MANAGER', [...WAREHOUSE_STAFF_EXPECTED, ...WAREHOUSE_MANAGER_ADDITIONS]);
});

await test('WAREHOUSE_MANAGER is a strict superset of WAREHOUSE_STAFF (every staff permission is also a manager permission)', () => {
  const staffSet = ROLE_INVENTORY_PERMISSIONS.WAREHOUSE_STAFF;
  const managerSet = ROLE_INVENTORY_PERMISSIONS.WAREHOUSE_MANAGER;
  for (const permission of staffSet) {
    assert.ok(managerSet.has(permission), `WAREHOUSE_MANAGER is missing staff permission ${permission}`);
  }
  assert.ok(managerSet.size > staffSet.size, 'WAREHOUSE_MANAGER must hold strictly more permissions than WAREHOUSE_STAFF');
});

section('── EPIC-05-INV-CYCLE-001 approve-count gate — inventory.adjust required (controller review round 1 §2) ──');

await test('matrix invariant: every canonical role holding inventory.count.approve also holds inventory.adjust', () => {
  for (const role of Object.keys(ROLE_INVENTORY_PERMISSIONS) as StockRole[]) {
    if (hasInventoryPermission(role, 'inventory.count.approve')) {
      assert.equal(
        hasInventoryPermission(role, 'inventory.adjust'),
        true,
        `${role} holds inventory.count.approve without inventory.adjust`,
      );
    }
  }
});

await test('APPROVE_REQUIRED_PERMISSIONS (the exact array the live approve route passes to requireInventoryPermission) includes inventory.adjust', async () => {
  const { APPROVE_REQUIRED_PERMISSIONS } = await import('../../../src/routes/inventoryCount.js');
  assert.ok(APPROVE_REQUIRED_PERMISSIONS.includes('inventory.adjust'));
  assert.ok(APPROVE_REQUIRED_PERMISSIONS.includes('inventory.count'));
  assert.ok(APPROVE_REQUIRED_PERMISSIONS.includes('inventory.count.approve'));
});

section('── PRACTITIONER — consuming end of the custody chain ───────────────────────');

await test('PRACTITIONER holds exactly its US-05.5 allow list (as shipped in inventoryPermissions.ts)', () => {
  assertExactPermissionSet('PRACTITIONER', [
    'inventory.read',
    'inventory.scan',
    'inventory.assigned.read',
    'inventory.handover.receive',
    'inventory.consume',
    'inventory.return.create',
    'inventory.location.read',
    'inventory.expiry.read',
    'inventory.movement.read',
  ]);
});

await test('PRACTITIONER cannot receive into the warehouse, adjust stock, or override an expiry', () => {
  for (const forbidden of [
    'inventory.receive', 'inventory.adjust', 'inventory.expiry.override', 'inventory.product.manage',
  ] as InventoryPermission[]) {
    assert.equal(hasInventoryPermission('PRACTITIONER', forbidden), false, `PRACTITIONER must not hold ${forbidden}`);
  }
});

section('── ASSISTANT — courier minimum, FRONT_DESK/FINANCE — unwidened ──────');

// EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section B): 'inventory.read' added.
// Production observed ASSISTANT landing on the stock area with an empty tab
// (GET /inventory's route gate never included it) — the required behaviour is
// clinic-scoped READ-ONLY visibility, not the custody-only assigned.read this
// role already held. This is a deliberate, documented widening, not scope
// creep: ASSISTANT still holds none of the custody/consume/approval verbs
// (asserted below) and inventory.cost.read stays absent, so
// projectInventoryCost() keeps stripping unitCost from whatever this now lets
// it read.
await test('ASSISTANT holds exactly the courier minimum plus clinic-scoped read', () => {
  assertExactPermissionSet('ASSISTANT', [
    'inventory.read',
    'inventory.assigned.read',
    'inventory.scan',
    'inventory.handover.receive',
    'inventory.handover.create',
    'inventory.return.transport',
    'inventory.location.read',
  ]);
});

await test('FRONT_DESK holds exactly what it can do today: read, movement.read, scan, receive — nothing else', () => {
  assertExactPermissionSet('FRONT_DESK', [
    'inventory.read',
    'inventory.movement.read',
    'inventory.scan',
    'inventory.receive',
  ]);
});

await test('FINANCE holds exactly what it can do today: read, movement.read, cost.read, report.read — nothing else', () => {
  assertExactPermissionSet('FINANCE', [
    'inventory.read',
    'inventory.movement.read',
    'inventory.cost.read',
    'inventory.report.read',
  ]);
});

await test('FRONT_DESK, FINANCE, and ASSISTANT hold none of the custody/consume/approval verbs (this epic must not widen them into warehouse operations)', () => {
  const guardedVerbs: InventoryPermission[] = [
    'inventory.consume', 'inventory.adjust', 'inventory.loss.approve', 'inventory.loss.write',
    'inventory.expiry.override', 'inventory.product.manage', 'inventory.count.approve',
    'inventory.supplier.manage', 'inventory.purchase.manage',
    // EPIC-05-INV-WAREHOUSE-001 — controller rule: ASSISTANT must not
    // administer warehouses (read-only location visibility only).
    'inventory.location.manage',
  ];
  for (const role of ['FRONT_DESK', 'FINANCE', 'ASSISTANT'] as StockRole[]) {
    for (const verb of guardedVerbs) {
      assert.equal(hasInventoryPermission(role, verb), false, `${role} must not hold ${verb}`);
    }
  }
});

section('── mayViewSubjectLinkage() — minimum-necessary patient data ────────────');

await test('mayViewSubjectLinkage is false for WAREHOUSE_STAFF, WAREHOUSE_MANAGER, and ASSISTANT', () => {
  assert.equal(mayViewSubjectLinkage('WAREHOUSE_STAFF'), false);
  assert.equal(mayViewSubjectLinkage('WAREHOUSE_MANAGER'), false);
  assert.equal(mayViewSubjectLinkage('ASSISTANT'), false);
});

await test('mayViewSubjectLinkage is true for roles that already hold patient access (OWNER, ORG_ADMIN, SITE_MANAGER, PRACTITIONER)', () => {
  assert.equal(mayViewSubjectLinkage('OWNER'), true);
  assert.equal(mayViewSubjectLinkage('ORG_ADMIN'), true);
  assert.equal(mayViewSubjectLinkage('SITE_MANAGER'), true);
  assert.equal(mayViewSubjectLinkage('PRACTITIONER'), true);
});

await test('mayViewSubjectLinkage is true for FRONT_DESK and FINANCE (not warehouse/courier roles)', () => {
  assert.equal(mayViewSubjectLinkage('FRONT_DESK'), true);
  assert.equal(mayViewSubjectLinkage('FINANCE'), true);
});

// ─── requireInventoryPermission ordering (in-memory simulation) ────────────

section('── requireInventoryPermission fail-order (in-memory simulation) ───────');

/**
 * Mirrors the exact control flow in middleware/inventoryAuth.ts:
 *   1. tenant (site access)  -> 403, no code, before anything else leaks
 *   2. module entitlement      -> 403 MODULE_NOT_ENTITLED
 *   3. role permission         -> 403 INVENTORY_PERMISSION_DENIED
 *   else -> 200
 * A source-regression test below locks this same ORDER in the real file.
 */
function simRequireInventoryPermission(input: {
  hasSiteAccess: boolean;
  moduleEnabled: boolean;
  rolePermissions: ReadonlySet<InventoryPermission>;
  required: InventoryPermission[];
}): { status: number; code?: string } {
  if (!input.hasSiteAccess) {
    return { status: 403 };
  }
  if (!input.moduleEnabled) {
    return { status: 403, code: 'MODULE_NOT_ENTITLED' };
  }
  const missing = input.required.filter((p) => !input.rolePermissions.has(p));
  if (missing.length > 0) {
    return { status: 403, code: 'INVENTORY_PERMISSION_DENIED' };
  }
  return { status: 200 };
}

await test('no site access denies with no code, even when the module is also disabled and the permission is also missing (nothing about the tenant leaks)', () => {
  const result = simRequireInventoryPermission({
    hasSiteAccess: false,
    moduleEnabled: false,
    rolePermissions: new Set(),
    required: ['inventory.read'],
  });
  assert.equal(result.status, 403);
  assert.equal(result.code, undefined, 'a caller with no site access must not learn the module or permission state');
});

await test('site access granted but module disabled denies with MODULE_NOT_ENTITLED, even when the role also lacks the permission', () => {
  const result = simRequireInventoryPermission({
    hasSiteAccess: true,
    moduleEnabled: false,
    rolePermissions: new Set(),
    required: ['inventory.consume'],
  });
  assert.equal(result.status, 403);
  assert.equal(result.code, 'MODULE_NOT_ENTITLED');
});

await test('site access granted and module enabled but permission missing denies with INVENTORY_PERMISSION_DENIED', () => {
  const result = simRequireInventoryPermission({
    hasSiteAccess: true,
    moduleEnabled: true,
    rolePermissions: ROLE_INVENTORY_PERMISSIONS.WAREHOUSE_STAFF,
    required: ['inventory.consume'],
  });
  assert.equal(result.status, 403);
  assert.equal(result.code, 'INVENTORY_PERMISSION_DENIED');
});

await test('all three checks pass -> 200', () => {
  const result = simRequireInventoryPermission({
    hasSiteAccess: true,
    moduleEnabled: true,
    rolePermissions: ROLE_INVENTORY_PERMISSIONS.WAREHOUSE_STAFF,
    required: ['inventory.receive'],
  });
  assert.equal(result.status, 200);
});

await test('requireInventoryPermission requires ALL listed permissions, not any one of them', () => {
  const result = simRequireInventoryPermission({
    hasSiteAccess: true,
    moduleEnabled: true,
    // WAREHOUSE_MANAGER holds count.approve but not consume.
    rolePermissions: ROLE_INVENTORY_PERMISSIONS.WAREHOUSE_MANAGER,
    required: ['inventory.count.approve', 'inventory.consume'],
  });
  assert.equal(result.status, 403);
  assert.equal(result.code, 'INVENTORY_PERMISSION_DENIED');
});


section('── projectInventoryCost() — unitCost stripped iff inventory.cost.read is absent ──');

await test('projectInventoryCost strips unitCost for WAREHOUSE_STAFF (holds inventory.read, not inventory.cost.read)', () => {
  const row = { id: 'item-1', name: 'Gloves', unitCost: 12.5, currentStock: 10 };
  const projected = projectInventoryCost(row, 'WAREHOUSE_STAFF');
  assert.equal('unitCost' in projected, false);
  assert.equal(projected.currentStock, 10, 'non-financial fields are preserved');
});

await test('projectInventoryCost passes a row through unchanged for WAREHOUSE_MANAGER (holds inventory.cost.read)', () => {
  const row = { id: 'item-1', name: 'Gloves', unitCost: 12.5, currentStock: 10 };
  const projected = projectInventoryCost(row, 'WAREHOUSE_MANAGER');
  assert.equal(projected.unitCost, 12.5);
  assert.equal(projected, row, 'same reference — no copy for an already-authorized role');
});

await test('projectInventoryCost passes a row through unchanged for every other cost.read holder (OWNER, ORG_ADMIN, SITE_MANAGER, FINANCE)', () => {
  for (const role of ['OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'FINANCE'] as const) {
    const row = { unitCost: 3 };
    assert.equal(projectInventoryCost(row, role).unitCost, 3, `${role} must keep unitCost`);
  }
});

await test('projectInventoryCost strips unitCost for every role lacking inventory.cost.read (PRACTITIONER, FRONT_DESK, ASSISTANT)', () => {
  for (const role of ['PRACTITIONER', 'FRONT_DESK', 'ASSISTANT'] as const) {
    const row = { unitCost: 3 };
    assert.equal('unitCost' in projectInventoryCost(row, role), false, `${role} must not receive unitCost`);
  }
});


await test('canRecordInventoryTransactionType matches the controller-frozen matrix: in/out admit WAREHOUSE_MANAGER, adjustment does not', () => {
  assert.equal(canRecordInventoryTransactionType('WAREHOUSE_MANAGER', 'in'), true);
  assert.equal(canRecordInventoryTransactionType('WAREHOUSE_MANAGER', 'out'), true);
  assert.equal(canRecordInventoryTransactionType('WAREHOUSE_MANAGER', 'adjustment'), false);
  assert.equal(canRecordInventoryTransactionType('FRONT_DESK', 'in'), true);
  assert.equal(canRecordInventoryTransactionType('FRONT_DESK', 'out'), true);
  assert.equal(canRecordInventoryTransactionType('FRONT_DESK', 'adjustment'), false);
  for (const role of ['OWNER', 'ORG_ADMIN', 'SITE_MANAGER'] as StockRole[]) {
    assert.equal(canRecordInventoryTransactionType(role, 'in'), true, role);
    assert.equal(canRecordInventoryTransactionType(role, 'out'), true, role);
    assert.equal(canRecordInventoryTransactionType(role, 'adjustment'), true, role);
  }
  for (const role of ['WAREHOUSE_STAFF', 'PRACTITIONER', 'ASSISTANT', 'FINANCE'] as StockRole[]) {
    assert.equal(canRecordInventoryTransactionType(role, 'in'), false, role);
    assert.equal(canRecordInventoryTransactionType(role, 'out'), false, role);
    assert.equal(canRecordInventoryTransactionType(role, 'adjustment'), false, role);
  }
});

await test('the type-specific check is NOT derived from inventory.adjust (WAREHOUSE_MANAGER holds inventory.adjust for the custody-override decision but must not gain Düzeltme)', () => {
  assert.equal(hasInventoryPermission('WAREHOUSE_MANAGER', 'inventory.adjust'), true, 'sanity: WAREHOUSE_MANAGER still holds inventory.adjust for its OTHER purpose (custody-state-machine override)');
  assert.equal(canRecordInventoryTransactionType('WAREHOUSE_MANAGER', 'adjustment'), false, 'yet the route-level Düzeltme verb must still be denied');
});


// ─── NoraStock additions: VIEWER and the explicit per-role transaction-type table ───

section('── VIEWER — read-only role (NoraStock-only) ───────────────────────────');

const VIEWER_EXPECTED: InventoryPermission[] = [
  'inventory.read',
  'inventory.location.read',
  'inventory.expiry.read',
  'inventory.movement.read',
];

await test('VIEWER holds exactly read, location.read, expiry.read, movement.read — every other permission is denied', () => {
  assertExactPermissionSet('VIEWER', VIEWER_EXPECTED);
});

await test('VIEWER holds no mutation, cost, report, custody, procurement or approval verb', () => {
  for (const p of ALL_PERMISSIONS) {
    if (VIEWER_EXPECTED.includes(p)) continue;
    assert.equal(hasInventoryPermission('VIEWER', p), false, `VIEWER must NOT hold ${p}`);
  }
});

await test('VIEWER may not view subject linkage and gets unitCost stripped', () => {
  assert.equal(mayViewSubjectLinkage('VIEWER'), false);
  const projected = projectInventoryCost({ id: 'i1', unitCost: 12.5, currentStock: 3 }, 'VIEWER') as Record<string, unknown>;
  assert.equal('unitCost' in projected, false);
  assert.equal(projected.currentStock, 3);
});

section('── canRecordInventoryTransactionType — explicit per-role x type table ───');

await test('every role x {in,out,adjustment} decision is asserted (allow AND deny)', () => {
  const ALLOWED: Record<StockRole, { in: boolean; out: boolean; adjustment: boolean }> = {
    OWNER: { in: true, out: true, adjustment: true },
    ORG_ADMIN: { in: true, out: true, adjustment: true },
    SITE_MANAGER: { in: true, out: true, adjustment: true },
    WAREHOUSE_MANAGER: { in: true, out: true, adjustment: false },
    FRONT_DESK: { in: true, out: true, adjustment: false },
    WAREHOUSE_STAFF: { in: false, out: false, adjustment: false },
    PRACTITIONER: { in: false, out: false, adjustment: false },
    ASSISTANT: { in: false, out: false, adjustment: false },
    FINANCE: { in: false, out: false, adjustment: false },
    VIEWER: { in: false, out: false, adjustment: false },
  };
  assert.deepEqual(Object.keys(ALLOWED).sort(), (Object.keys(ROLE_INVENTORY_PERMISSIONS) as StockRole[]).sort(), 'table must cover every role');
  for (const [role, row] of Object.entries(ALLOWED) as Array<[StockRole, (typeof ALLOWED)[StockRole]]>) {
    for (const type of ['in', 'out', 'adjustment'] as const) {
      assert.equal(canRecordInventoryTransactionType(role, type), row[type], `${role} ${type}`);
    }
  }
});

await test('every role allowed to record in/out holds inventory.receive (the guard permission of POST /inventory/:id/transactions)', () => {
  for (const role of Object.keys(ROLE_INVENTORY_PERMISSIONS) as StockRole[]) {
    for (const type of ['in', 'out', 'adjustment'] as const) {
      if (canRecordInventoryTransactionType(role, type)) {
        assert.equal(hasInventoryPermission(role, 'inventory.receive'), true, `${role} ${type}`);
      }
    }
  }
});

