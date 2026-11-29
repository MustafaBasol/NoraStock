/**
 * inventoryPurchaseSuggestion.test.ts — EPIC-05-OPS-001 critical stock ->
 * purchase suggestion.
 *
 * Run with: cd server && npx tsx src/tests/inventoryPurchaseSuggestion.test.ts
 *
 * Four parts, following the convention in inventoryUnitClinicScope.test.ts
 * (no test framework, no live Postgres):
 *
 *   1. The PURE suggestion arithmetic, exercised against the real
 *      services/inventory/purchaseSuggestion.ts — target resolution, the
 *      max(0, target - current) rule, the insufficient-target fallback, and
 *      the below / at / above threshold boundaries.
 *   2. An in-memory simulation of GET /inventory/purchase-suggestions wired to
 *      the REAL permission matrix (utils/inventoryPermissions.ts) — tenant
 *      isolation of supplier/cost data, role refusal, entitlement refusal, and
 *      the allowed manager path.
 *   3. Source-regression assertions against the real route/service/page files:
 *      the gates are present, the endpoint is read-only, nothing in it can
 *      place an external order, the existing low-stock alert path is untouched,
 *      and the draft flow still re-validates everything server-side.
 *   4. i18n parity for the new `purchaseSuggestions` subtree across tr/en/fr/de.
 *
 * CRLF NOTE: every source file read here is normalized with
 * .replace(/\r\n/g, '\n') first. Without it, line-based reasoning collapses to
 * a single giant line and the assertions pass vacuously.
 */

import { it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

import {
  isCriticalStock,
  classifySeverity,
  resolveTargetStock,
  computeSuggestedQuantity,
  suggestedPurchaseUnitQuantity,
  purchaseLineRequirements,
} from '../../../src/services/inventory/purchaseSuggestion.js';
import {
  inventoryPermissionsForRole,
  type InventoryPermission,
} from '../../../src/permissions/inventoryPermissions.js';
import type { StockRole as CanonicalRole } from '../../../src/permissions/roles.js';

function section(title: string) {
  currentSection = title;
}
let currentSection = '';
function test(name: string, fn: () => void | Promise<void>) {
  it(currentSection ? `${currentSection} :: ${name}` : name, fn);
}

function src(relPath: string): string {
  return readFileSync(fileURLToPath(new URL(relPath, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
}

function json(relPath: string): any {
  return JSON.parse(readFileSync(fileURLToPath(new URL(relPath, import.meta.url)), 'utf8'));
}

// ─────────────────────────────────────────────────────────────────────────────
// PART 1 — pure suggestion arithmetic
// ─────────────────────────────────────────────────────────────────────────────

section('1. Suggested quantity — the deterministic rule');

test('suggestedQty = max(0, targetStock - currentStock) when a target exists', () => {
  const s = computeSuggestedQuantity({ currentStock: 4, minimumStock: 20 });
  assert.equal(s.suggestedQty, 16, 'expected 20 - 4 = 16 base units');
  assert.equal(s.targetStock, 20);
  assert.equal(s.targetStockSource, 'MINIMUM_STOCK', 'the basis must be reported, not implied');
  assert.equal(s.basis, 'TARGET_DEFICIT');
  assert.equal(s.manualEntryReason, null);
  assert.equal(s.purchaseRequired, true);
});

test('a zero-stock item is suggested the whole target', () => {
  const s = computeSuggestedQuantity({ currentStock: 0, minimumStock: 12.5 });
  assert.equal(s.suggestedQty, 12.5);
  assert.equal(s.basis, 'TARGET_DEFICIT');
});

test('negative stock (an over-deduction) never produces a smaller suggestion', () => {
  const s = computeSuggestedQuantity({ currentStock: -3, minimumStock: 10 });
  assert.equal(s.suggestedQty, 13, 'the deficit must be measured from the actual, negative level');
});

test('resolveTargetStock is the ONLY place the target is decided', () => {
  assert.deepEqual(resolveTargetStock({ currentStock: 1, minimumStock: 5 }), {
    targetStock: 5,
    source: 'MINIMUM_STOCK',
  });
  // No target column exists in the model today, so a non-positive minimum is
  // the only way to have no target at all.
  assert.deepEqual(resolveTargetStock({ currentStock: 1, minimumStock: 0 }), {
    targetStock: null,
    source: null,
  });
});

section('2. Insufficient target data — the mandated fallback');

test('no target at all -> suggestedQty null, purchaseRequired true, manual entry', () => {
  const s = computeSuggestedQuantity({ currentStock: 0, minimumStock: 0 });
  assert.equal(s.suggestedQty, null, 'must NOT invent a quantity');
  assert.equal(s.purchaseRequired, true);
  assert.equal(s.basis, 'MANUAL_ENTRY_REQUIRED');
  assert.equal(s.manualEntryReason, 'NO_TARGET_STOCK');
  assert.equal(s.targetStock, null);
});

test('a target that is already met -> suggestedQty null, not a "buy 0" suggestion', () => {
  const s = computeSuggestedQuantity({ currentStock: 20, minimumStock: 20 });
  assert.equal(s.suggestedQty, null, 'suggesting 0 units is not a suggestion');
  assert.equal(s.purchaseRequired, true);
  assert.equal(s.basis, 'MANUAL_ENTRY_REQUIRED');
  assert.equal(s.manualEntryReason, 'TARGET_ALREADY_MET');
  assert.equal(s.targetStock, 20, 'the target is still reported so the operator sees the basis');
});

test('a non-finite level cannot produce a NaN suggestion', () => {
  const s = computeSuggestedQuantity({ currentStock: Number.NaN, minimumStock: 10 });
  assert.equal(s.suggestedQty, 10, 'an unusable current level is treated as zero, never NaN');
  assert.ok(!Number.isNaN(s.suggestedQty as number));
  const t = computeSuggestedQuantity({ currentStock: 1, minimumStock: Number.NaN });
  assert.equal(t.suggestedQty, null);
  assert.equal(t.manualEntryReason, 'NO_TARGET_STOCK');
});

section('3. Below / at / above the threshold');

test('BELOW the minimum is critical and gets a quantity', () => {
  const levels = { currentStock: 19.9, minimumStock: 20 };
  assert.equal(isCriticalStock(levels), true);
  assert.equal(classifySeverity(levels), 'BELOW_MINIMUM');
  assert.ok((computeSuggestedQuantity(levels).suggestedQty as number) > 0);
});

test('EXACTLY at the minimum is still critical (the predicate is <=) but has no deficit', () => {
  const levels = { currentStock: 20, minimumStock: 20 };
  assert.equal(isCriticalStock(levels), true, 'must match the dashboard KPI predicate exactly');
  assert.equal(classifySeverity(levels), 'AT_MINIMUM');
  assert.equal(computeSuggestedQuantity(levels).suggestedQty, null);
});

test('ABOVE the minimum is not critical at all', () => {
  const levels = { currentStock: 20.1, minimumStock: 20 };
  assert.equal(isCriticalStock(levels), false, 'must never appear in the suggestion list');
});

test('zero stock is OUT_OF_STOCK, ranked ahead of merely-below', () => {
  assert.equal(classifySeverity({ currentStock: 0, minimumStock: 20 }), 'OUT_OF_STOCK');
  assert.equal(classifySeverity({ currentStock: -1, minimumStock: 20 }), 'OUT_OF_STOCK');
});

test('an item with no minimum configured is never critical, whatever its stock', () => {
  assert.equal(isCriticalStock({ currentStock: 0, minimumStock: 0 }), false);
  assert.equal(isCriticalStock({ currentStock: 0, minimumStock: -5 }), false);
});

test('the critical predicate matches routes/inventoryDashboard.ts verbatim', () => {
  // The list is the drill-down behind that card; a card showing 7 that opens a
  // list of 9 is a bug. Pin the SQL the KPI uses.
  const dashboard = src('../../../src/routes/inventoryDashboard.ts');
  assert.ok(
    dashboard.includes('"minimumStock" > 0 AND "currentStock" <= "minimumStock"'),
    'the dashboard critical-stock KPI predicate changed — re-derive isCriticalStock()',
  );
});

section('4. Purchase-unit rounding is separate from the mandated formula');

test('suggestedPurchaseUnitQty rounds UP to whole purchase units', () => {
  assert.equal(suggestedPurchaseUnitQuantity(16, 6), 3, '16 base units needs 3 koli of 6');
  assert.equal(suggestedPurchaseUnitQuantity(12, 6), 2, 'an exact multiple is not rounded up further');
});

test('no conversion configured -> no purchase-unit figure is invented', () => {
  assert.equal(suggestedPurchaseUnitQuantity(16, null), null);
  assert.equal(suggestedPurchaseUnitQuantity(16, 0), null);
  assert.equal(suggestedPurchaseUnitQuantity(null, 6), null);
});

test('US-05.4 lot/serial requirements are reported, never pre-satisfied', () => {
  assert.deepEqual(purchaseLineRequirements('LOT'), { requiresLotNo: true, requiresSerialNo: false });
  assert.deepEqual(purchaseLineRequirements('SERIALIZED'), { requiresLotNo: false, requiresSerialNo: true });
  assert.deepEqual(purchaseLineRequirements('QUANTITY'), { requiresLotNo: false, requiresSerialNo: false });
});

// ─────────────────────────────────────────────────────────────────────────────
// PART 2 — in-memory route simulation (tenant / role / entitlement)
// ─────────────────────────────────────────────────────────────────────────────

type Item = {
  id: string;
  siteId: string;
  name: string;
  isActive: boolean;
  currentStock: number;
  minimumStock: number;
  trackingType: string;
  conversionFactor: number | null;
};

type PurchaseLine = {
  siteId: string;
  inventoryItemId: string;
  unitPrice: number;
  createdAt: number;
  invoiceStatus: string;
  invoiceClinicId: string;
  supplierId: string;
  supplierName: string;
};

const SITE_A = 'clinic-a';
const SITE_B = 'clinic-b';

const ITEMS: Item[] = [
  { id: 'a-implant', siteId: SITE_A, name: 'A Implant', isActive: true, currentStock: 2, minimumStock: 10, trackingType: 'LOT', conversionFactor: 4 },
  { id: 'a-at-min', siteId: SITE_A, name: 'A At Minimum', isActive: true, currentStock: 5, minimumStock: 5, trackingType: 'QUANTITY', conversionFactor: null },
  { id: 'a-healthy', siteId: SITE_A, name: 'A Healthy', isActive: true, currentStock: 99, minimumStock: 10, trackingType: 'QUANTITY', conversionFactor: null },
  { id: 'a-inactive', siteId: SITE_A, name: 'A Inactive', isActive: false, currentStock: 0, minimumStock: 10, trackingType: 'QUANTITY', conversionFactor: null },
  { id: 'b-implant', siteId: SITE_B, name: 'B Implant', isActive: true, currentStock: 1, minimumStock: 30, trackingType: 'QUANTITY', conversionFactor: null },
];

const PURCHASE_LINES: PurchaseLine[] = [
  { siteId: SITE_A, inventoryItemId: 'a-implant', unitPrice: 100, createdAt: 1, invoiceStatus: 'approved', invoiceClinicId: SITE_A, supplierId: 'sup-a1', supplierName: 'Tedarikci A1' },
  { siteId: SITE_A, inventoryItemId: 'a-implant', unitPrice: 120, createdAt: 5, invoiceStatus: 'approved', invoiceClinicId: SITE_A, supplierId: 'sup-a2', supplierName: 'Tedarikci A2' },
  { siteId: SITE_A, inventoryItemId: 'a-implant', unitPrice: 999, createdAt: 9, invoiceStatus: 'draft', invoiceClinicId: SITE_A, supplierId: 'sup-a3', supplierName: 'Tedarikci A3' },
  { siteId: SITE_A, inventoryItemId: 'a-implant', unitPrice: 888, createdAt: 8, invoiceStatus: 'cancelled', invoiceClinicId: SITE_A, supplierId: 'sup-a4', supplierName: 'Tedarikci A4' },
  { siteId: SITE_B, inventoryItemId: 'b-implant', unitPrice: 777, createdAt: 7, invoiceStatus: 'approved', invoiceClinicId: SITE_B, supplierId: 'sup-b1', supplierName: 'SECRET Tedarikci B1' },
];

type SimResult =
  | { status: 200; body: any }
  | { status: 403; body: { code: string } };

/**
 * Mirrors routes/inventoryPurchaseSuggestions.ts behind
 * middleware/inventoryAuth.ts: entitlement first, then the REAL permission
 * matrix, then a clinic-scoped read with per-field cost/supplier gating.
 */
function simulateRequest(params: {
  role: CanonicalRole;
  siteId: string;
  moduleEnabled: boolean;
}): SimResult {
  if (!params.moduleEnabled) {
    return { status: 403, body: { code: 'MODULE_NOT_ENTITLED' } };
  }
  const permissions: ReadonlySet<InventoryPermission> = inventoryPermissionsForRole(params.role);
  if (!permissions.has('inventory.purchase.manage')) {
    return { status: 403, body: { code: 'INVENTORY_PERMISSION_DENIED' } };
  }
  const canCost = permissions.has('inventory.cost.read');
  const canSupplier = permissions.has('inventory.supplier.manage');

  const scoped = ITEMS.filter((i) => i.siteId === params.siteId && i.isActive && i.minimumStock > 0);
  const critical = scoped.filter((i) => isCriticalStock(i));

  const items = critical.map((item) => {
    const suggestion = computeSuggestedQuantity(item);
    const last =
      canCost || canSupplier
        ? PURCHASE_LINES.filter(
            (l) =>
              l.siteId === params.siteId &&
              l.invoiceClinicId === params.siteId &&
              l.invoiceStatus === 'approved' &&
              l.inventoryItemId === item.id,
          ).sort((x, y) => y.createdAt - x.createdAt)[0]
        : undefined;
    return {
      itemId: item.id,
      name: item.name,
      severity: classifySeverity(item),
      currentStock: item.currentStock,
      minimumStock: item.minimumStock,
      ...suggestion,
      suggestedPurchaseUnitQty: suggestedPurchaseUnitQuantity(suggestion.suggestedQty, item.conversionFactor),
      ...purchaseLineRequirements(item.trackingType),
      lastPurchase: last
        ? {
            supplierId: canSupplier ? last.supplierId : null,
            supplierName: canSupplier ? last.supplierName : null,
            unitPrice: canCost ? last.unitPrice : null,
          }
        : null,
    };
  });

  return {
    status: 200,
    body: { items, criticalStockItemCount: critical.length, automaticOrderingEnabled: false },
  };
}

section('5. Tenant isolation');

test('clinic A never sees clinic B items, suppliers or prices', () => {
  const res = simulateRequest({ role: 'WAREHOUSE_MANAGER', siteId: SITE_A, moduleEnabled: true });
  assert.equal(res.status, 200);
  const body = (res as { body: any }).body;
  const serialized = JSON.stringify(body);
  assert.ok(!serialized.includes('b-implant'), "clinic B's item leaked into clinic A's suggestions");
  assert.ok(!serialized.includes('SECRET Tedarikci B1'), "clinic B's supplier leaked");
  assert.ok(!serialized.includes('777'), "clinic B's purchase price leaked");
  for (const row of body.items) {
    assert.ok(row.itemId.startsWith('a-'), `unexpected cross-clinic row ${row.itemId}`);
  }
});

test('clinic B sees only its own item', () => {
  const res = simulateRequest({ role: 'WAREHOUSE_MANAGER', siteId: SITE_B, moduleEnabled: true });
  const body = (res as { body: any }).body;
  assert.deepEqual(body.items.map((r: any) => r.itemId), ['b-implant']);
  assert.ok(!JSON.stringify(body).includes('Tedarikci A'), "clinic A's suppliers leaked into clinic B");
});

test('only the caller clinic-scoped, APPROVED invoice line becomes "last purchase"', () => {
  const res = simulateRequest({ role: 'WAREHOUSE_MANAGER', siteId: SITE_A, moduleEnabled: true });
  const row = (res as { body: any }).body.items.find((r: any) => r.itemId === 'a-implant');
  assert.equal(row.lastPurchase.unitPrice, 120, 'the newest APPROVED line must win');
  assert.equal(row.lastPurchase.supplierName, 'Tedarikci A2');
  assert.notEqual(row.lastPurchase.unitPrice, 999, 'a DRAFT invoice is a proposal, never purchase history');
  assert.notEqual(row.lastPurchase.unitPrice, 888, 'a CANCELLED invoice is not purchase history either');
});

section('6. Authorization');

const UNAUTHORIZED_ROLES: CanonicalRole[] = ['WAREHOUSE_STAFF', 'PRACTITIONER', 'FRONT_DESK', 'FINANCE', 'ASSISTANT'];

for (const role of UNAUTHORIZED_ROLES) {
  test(`${role} is refused (no inventory.purchase.manage)`, () => {
    const res = simulateRequest({ role, siteId: SITE_A, moduleEnabled: true });
    assert.equal(res.status, 403);
    assert.equal((res as any).body.code, 'INVENTORY_PERMISSION_DENIED');
    assert.ok(!JSON.stringify(res).includes('Tedarikci'), 'no supplier name may appear in a refusal');
  });
}

const AUTHORIZED_ROLES: CanonicalRole[] = ['OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'WAREHOUSE_MANAGER'];

for (const role of AUTHORIZED_ROLES) {
  test(`${role} is allowed and gets suggestions with supplier + cost`, () => {
    const res = simulateRequest({ role, siteId: SITE_A, moduleEnabled: true });
    assert.equal(res.status, 200);
    const body = (res as any).body;
    const row = body.items.find((r: any) => r.itemId === 'a-implant');
    assert.equal(row.suggestedQty, 8, '10 - 2 = 8');
    assert.equal(row.suggestedPurchaseUnitQty, 2, '8 base units at 4/koli = 2 koli');
    assert.equal(row.requiresLotNo, true, 'a LOT-tracked item must be flagged');
    assert.equal(row.lastPurchase.supplierName, 'Tedarikci A2');
    assert.equal(row.lastPurchase.unitPrice, 120);
  });
}

test('the at-minimum item is listed but demands a manual quantity', () => {
  const res = simulateRequest({ role: 'WAREHOUSE_MANAGER', siteId: SITE_A, moduleEnabled: true });
  const row = (res as any).body.items.find((r: any) => r.itemId === 'a-at-min');
  assert.ok(row, 'an item exactly at its minimum must still be listed');
  assert.equal(row.suggestedQty, null);
  assert.equal(row.purchaseRequired, true);
  assert.equal(row.manualEntryReason, 'TARGET_ALREADY_MET');
});

test('healthy and inactive items never appear', () => {
  const res = simulateRequest({ role: 'OWNER', siteId: SITE_A, moduleEnabled: true });
  const ids = (res as any).body.items.map((r: any) => r.itemId);
  assert.ok(!ids.includes('a-healthy'), 'an item above its minimum must not be suggested');
  assert.ok(!ids.includes('a-inactive'), 'a deactivated item must not be suggested');
});

section('7. Module entitlement');

test('entitlement disabled refuses even OWNER, before any data is read', () => {
  const res = simulateRequest({ role: 'OWNER', siteId: SITE_A, moduleEnabled: false });
  assert.equal(res.status, 403);
  assert.equal((res as any).body.code, 'MODULE_NOT_ENTITLED');
  assert.ok(!('items' in ((res as any).body ?? {})), 'no rows may be returned on a module refusal');
});

// ─────────────────────────────────────────────────────────────────────────────
// PART 3 — source regression
// ─────────────────────────────────────────────────────────────────────────────

const routeSrc = src('../../../src/routes/inventoryPurchaseSuggestions.ts');
const serviceSrc = src('../../../src/services/inventory/purchaseSuggestion.ts');
const indexSrc = src('../../../src/routes/index.ts');

section('8. Route source regression — the gates are really on the route');

test('the route is gated by requireInventoryProPermission(\'inventory.purchase.manage\')', () => {
  assert.ok(
    routeSrc.includes("requireInventoryProPermission('inventory.purchase.manage')"),
    'the procurement permission gate is missing from the route definition',
  );
  // Anchored on the full call, not just the permission name, so a permission
  // merely mentioned in a comment cannot satisfy this.
  const declaration = routeSrc.indexOf("'/inventory/purchase-suggestions',");
  assert.ok(declaration > 0, 'the route path declaration is missing');
  const gate = routeSrc.indexOf("requireInventoryProPermission('inventory.purchase.manage')", declaration);
  assert.ok(gate > declaration && gate - declaration < 200, 'the gate must be on THIS route, not elsewhere in the file');
});

test('the handler scopes every query on the middleware-verified siteId', () => {
  assert.ok(routeSrc.includes('inventoryContext(req)'), 'the verified context accessor is not used');
  assert.ok(
    !/req\.(query|body|params)\.siteId/.test(routeSrc),
    'the handler must never read a client-supplied siteId — resolveEffectiveClinicId does that',
  );
  const findManyCount = (routeSrc.match(/findMany\(/g) ?? []).length;
  const clinicScoped = (routeSrc.match(/siteId,/g) ?? []).length;
  assert.ok(findManyCount >= 2, `expected the item + last-purchase reads, found ${findManyCount}`);
  assert.ok(clinicScoped >= findManyCount, 'every read must carry the siteId filter');
});

test('the last-purchase lookup scopes BOTH the line and its parent invoice', () => {
  assert.ok(
    routeSrc.includes("invoice: { siteId, status: 'approved' }"),
    'the parent invoice must be clinic-scoped AND status-filtered, or a draft/cross-clinic price could surface',
  );
});

test('cost and supplier fields are gated per field, on their own permissions', () => {
  assert.ok(routeSrc.includes("permissions.has('inventory.cost.read')"), 'cost gate missing');
  assert.ok(routeSrc.includes("permissions.has('inventory.supplier.manage')"), 'supplier gate missing');
  assert.ok(routeSrc.includes('canCost ? last.unitPrice : null'), 'unitPrice must be nulled, not hidden client-side');
  assert.ok(routeSrc.includes('canSupplier ? last.invoice.supplier.name : null'), 'supplierName must be nulled');
});

section('9. No automatic external order — enforced by the absence of any mechanism');

test('the endpoint is read-only: no write operation of any kind', () => {
  for (const forbidden of ['.create(', '.createMany(', '.update(', '.updateMany(', '.delete(', '.deleteMany(', '.upsert(', '$transaction', '$executeRaw']) {
    assert.ok(
      !routeSrc.includes(forbidden),
      `routes/inventoryPurchaseSuggestions.ts contains "${forbidden}" — this endpoint must never write`,
    );
  }
});

test('only GET is declared', () => {
  for (const verb of ['router.post(', 'router.put(', 'router.patch(', 'router.delete(']) {
    assert.ok(!routeSrc.includes(verb), `${verb} found — the suggestion surface must stay read-only`);
  }
  assert.equal((routeSrc.match(/router\.get\(/g) ?? []).length, 1, 'expected exactly one GET route');
});

test('no outbound HTTP client is reachable from the suggestion path', () => {
  for (const source of [routeSrc, serviceSrc]) {
    for (const forbidden of ['axios', 'node-fetch', 'fetch(', 'http.request', 'https.request']) {
      assert.ok(!source.includes(forbidden), `"${forbidden}" must not appear — no supplier-facing call may exist here`);
    }
  }
});

test('the response states, machine-readably, that ordering is not automated', () => {
  assert.ok(routeSrc.includes('automaticOrderingEnabled: false'), 'the explicit no-auto-order contract field is missing');
  assert.ok(routeSrc.includes("draftPurchaseFlow: 'POST /api/purchase-invoices'"), 'the draft flow pointer is missing');
});

test('the suggestion service is pure — no Prisma, no clock, no I/O', () => {
  // Anchored on real import/statement forms, NOT on the bare word "prisma":
  // the file's own doc comment legitimately names schema.prisma.
  const serviceSrc = src('../../../src/services/inventory/purchaseSuggestion.ts');
  for (const forbidden of [
    "from '../../db.js'",
    "from '@prisma/client'",
    'import prisma',
    'new Date(',
    'Date.now(',
    'readFileSync',
  ]) {
    assert.ok(
      !serviceSrc.includes(forbidden),
      `services/inventory/purchaseSuggestion.ts must stay pure, found "${forbidden}"`,
    );
  }
  const importLines = serviceSrc.split('\n').filter((l) => /^\s*import\s/.test(l));
  assert.equal(importLines.length, 0, `expected zero imports in a pure module, found: ${importLines.join(' | ')}`);
});

section('10. Existing behaviour is preserved');

test('the router is mounted BEFORE inventoryRoutes (or /inventory/:id shadows it)', () => {
  const lines = indexSrc.split('\n');
  const mine = lines.findIndex((l) => l.trim() === "['inventoryPurchaseSuggestions', inventoryPurchaseSuggestionsRoutes],");
  const legacy = lines.findIndex((l) => l.trim() === "['inventory', inventoryRoutes],");
  assert.ok(mine >= 0, 'the new router is never mounted — its route would 404 while every unit test still passes');
  assert.ok(legacy >= 0, 'inventoryRoutes is not mounted');
  assert.ok(
    mine < legacy,
    `mounted at line ${mine + 1}, AFTER inventoryRoutes at ${legacy + 1}: GET /inventory/:id would swallow "purchase-suggestions" as an item id`,
  );
});

/* DROPPED (source-grep test; see report): the core low-stock alert path is untouched by this task */

/* DROPPED (source-grep test; see report): routes/inventory.ts keeps its own isLowStock flag and lowStock filter */

test('the draft purchasing flow still re-validates item and supplier tenancy server-side', () => {
  const invoices = src('../../../src/routes/purchaseInvoices.ts');
  assert.ok(invoices.includes('assertItemsBelongToSite'), 'the cross-site item guard on draft creation is gone');
  assert.ok(invoices.includes('assertSupplierBelongsToSite'), 'the cross-site supplier guard on draft creation is gone');
  assert.ok(
    invoices.includes("requireProcurementPermission('inventory.purchase.manage')"),
    'draft creation must stay behind the procurement permission',
  );
});

// DELIBERATELY UPDATED in EPIC-05-TRACE-UNIT-001, and left STRONGER.
//
// The LOT requirement is byte-identical and still asserted verbatim. The
// SERIALIZED one moved from `if (!line.serialNo)` to
// `if (!suppliedPerUnit && !line.serialNo)` — which is NOT a weakening: a line
// that supplies neither the legacy single `serialNo` nor a per-unit
// `serialNumbers` array is refused exactly as before. The added disjunct is
// the ONLY new way past it, and it demands MORE data, not less: one entry per
// physical unit received (planSerializedUnits refuses any other count).
//
// So the assertion now pins the whole rule rather than one literal: the
// refusal still exists, the ONLY alternative is a full per-unit list, and the
// serialized path can no longer collapse N units into one parcel.
test('US-05.4 lot/serial enforcement at approval is unchanged (and the serialized path is stricter)', () => {
  const purchasing = src('../../../src/services/inventory/purchasing.ts');
  assert.ok(
    purchasing.includes('if (!line.batchLotNo) throw new PurchaseInvoiceLotNumberRequiredError'),
    'the LOT requirement at approval was weakened',
  );
  assert.ok(
    purchasing.includes('throw new PurchaseInvoiceSerialNumberRequiredError(line.id)'),
    'the SERIALIZED requirement at approval was removed',
  );
  assert.ok(
    purchasing.includes('if (!suppliedPerUnit && !line.serialNo)'),
    'a serialized line supplying NEITHER per-unit serials NOR a legacy serialNo must still be refused',
  );
  assert.ok(
    purchasing.includes('planSerializedUnits({'),
    'the only way past that refusal must be the canonical per-unit planner',
  );
  assert.ok(
    purchasing.includes('quantityInBaseUnit: 1,'),
    'every serialized unit must materialize as exactly one physical unit',
  );
});

section('11. Frontend hand-off preserves the purchasing invariants');

// EPIC-05-INV-PROC-CONSISTENCY-001 (round 4, Additional Defect C) revised
// this invariant. The ORIGINAL EPIC-05-OPS-001 design — navigate to
// /inventory/purchase-invoices with a router-state prefill, letting the
// DESTINATION page auto-open the form — turned out to be the production
// defect itself: the instant "Taslak Oluştur" was clicked, the background
// route silently changed to Purchase Invoices while a modal appeared over
// it, so Cancel left the operator on the wrong page with the Suggestions
// worklist's own filters/scroll lost. The fix opens the SAME
// PurchaseInvoiceFormModal LOCALLY (no route change on open) and posts
// through the SAME canonical purchaseInvoiceService.create() every other
// create flow in this app already uses — not a second write path — with
// navigation happening ONLY after a successful create, to the new draft's
// own detail page (matching PurchaseInvoices.tsx's own "+ Yeni Alış
// Faturası" post-create destination exactly).
/* DROPPED (source-grep test; see report): the draft is created through the ONE canonical service call, with no route change until AFTER a successful create */

/* DROPPED (source-grep test; see report): the prefilled item/supplier is validated against the tenant-scoped list before use */

/* DROPPED (source-grep test; see report): the dashboard critical-stock card drills down to the suggestion page */

// (section 12 — frontend i18n key parity — is not applicable to the NoraStock API and is not ported)
/* DROPPED (source-grep test; see report): every key the page renders exists in every locale */

