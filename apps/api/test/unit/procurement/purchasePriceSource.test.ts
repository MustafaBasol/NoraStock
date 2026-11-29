// Ported from NoraMedi server/src/tests/inventoryListQueryContract.test.ts @35fe2b53 — section 5 (purchase price source guards); the other sections belong to workstream A.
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

const PRICE_SERVICE = src('../../../src/services/inventory/purchasePriceSource.ts');
const PRICE_SERVICE_CODE = stripComments(PRICE_SERVICE);
const PURCHASE_ROUTE = src('../../../src/routes/purchaseInvoices.ts');
import { hasInventoryPermission } from '../../../src/permissions/inventoryPermissions.js';

// ══════════════════════════════════════════════════════════════════════════
section('5. Purchase price auto-fill: the source, and what it refuses');

test('5.1 the service NEVER reads the item\'s own unitCost — it is a weighted average per BASE unit, not a purchase price', () => {
  // purchasing.ts recomputes InventoryItem.unitCost as
  //   weightedAverageCost(existing stock, received) per CONSUMPTION unit,
  // while an invoice line's unitPrice is entered in the LINE's unit (often
  // the purchase unit). Prefilling one from the other is a
  // conversion-factor-sized financial error.
  // `inventoryItemId` (an FK on the invoice LINE) is fine and necessary; what
  // must never appear is a query against the ITEM model, or a read of any
  // `unitCost` column. Matched precisely so the FK does not mask the check.
  assert.ok(
    !/\b(?:prisma|tx)\.inventoryItem\b/.test(PRICE_SERVICE_CODE),
    'purchasePriceSource must not query the InventoryItem model at all',
  );
  assert.ok(
    !/\binventoryItem\s*:/.test(PRICE_SERVICE_CODE),
    'purchasePriceSource must not join or select through the inventoryItem relation',
  );
  assert.ok(
    !/\bunitCost\b/.test(PRICE_SERVICE_CODE),
    'purchasePriceSource must not read any unitCost column',
  );
  assert.match(PRICE_SERVICE_CODE, /purchaseInvoiceItem\.findFirst/);
  assert.match(PRICE_SERVICE_CODE, /unitPrice: true/);
});

test('5.2 only an APPROVED invoice is evidence of what this site pays', () => {
  assert.match(
    PRICE_SERVICE_CODE,
    /invoice: \{ siteId: params\.siteId, status: 'approved' \}/,
    'a draft is an unverified intention and a cancelled invoice was repudiated',
  );
});

test('5.3 the price carries its own unitId, so the caller can refuse a unit mismatch instead of converting', () => {
  assert.match(PRICE_SERVICE_CODE, /unitId: true/);
  assert.match(PRICE_SERVICE_CODE, /unitId: line\.unitId/);
  // A price per koli is never divided into a price per adet here.
  assert.ok(
    !/conversionFactor/.test(PRICE_SERVICE_CODE),
    'converting the price would present a derived number as an observed one',
  );
});

test('5.4 the site is pinned on BOTH the line and its parent invoice', () => {
  assert.match(PRICE_SERVICE_CODE, /siteId: params\.siteId,\s*\n\s*inventoryItemId,/);
  assert.match(PRICE_SERVICE_CODE, /invoice: \{ siteId: params\.siteId/);
});

test('5.5 the lookup is per-item and bounded — never one shared row budget across items', () => {
  // A shared `take` was tried and is WRONG: one item with a long purchase
  // history fills the window and the items behind it come back as "no price
  // on record" — a silent false negative in a financial field.
  assert.match(PRICE_SERVICE_CODE, /findFirst/);
  assert.match(PRICE_SERVICE_CODE, /MAX_PRICE_LOOKUP_ITEMS/);
  assert.match(PRICE_SERVICE_CODE, /PRICE_LOOKUP_CONCURRENCY/);
  assert.ok(
    !/take: ids\.length/.test(PRICE_SERVICE_CODE),
    'a shared row budget across items reintroduces the false-negative bug',
  );
});

test('5.6 the endpoint is gated on inventory.cost.read — its whole payload is money', () => {
  const code = stripComments(PURCHASE_ROUTE);
  assert.match(
    code,
    /router\.get\('\/purchase-invoices\/last-prices', requireProcurementPermission\('inventory\.cost\.read'\)/,
  );
  // Every role that can create a purchase invoice also holds cost.read, so
  // the form is unaffected; WAREHOUSE_STAFF holds neither and is refused.
  for (const role of ['OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'WAREHOUSE_MANAGER'] as const) {
    assert.equal(hasInventoryPermission(role, 'inventory.purchase.manage'), true, `${role} should manage purchases`);
    assert.equal(hasInventoryPermission(role, 'inventory.cost.read'), true, `${role} must also hold cost.read`);
  }
  assert.equal(hasInventoryPermission('WAREHOUSE_STAFF', 'inventory.cost.read'), false);
});

test('5.7 last-prices is registered BEFORE the /purchase-invoices/:id catch-all, or it would 404', () => {
  const code = stripComments(PURCHASE_ROUTE);
  const literal = code.indexOf("router.get('/purchase-invoices/last-prices'");
  const catchAll = code.indexOf("router.get('/purchase-invoices/:id'");
  assert.ok(literal >= 0, 'last-prices route not found');
  assert.ok(catchAll >= 0, 'the :id route not found');
  assert.ok(
    literal < catchAll,
    'Express matches in registration order — /:id would answer "an invoice whose id is last-prices"',
  );
});

// 5.8 (/inventory/supplier-names vs /inventory/:id ordering) belongs to routes/inventory.ts — workstream A.
