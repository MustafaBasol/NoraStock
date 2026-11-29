/**
 * inventoryDiscoverability.test.ts — EPIC-05-UX-CONV-001C + 001E.
 *
 * Before this task three built, routed, permission-gated inventory pages were
 * effectively invisible:
 *
 *   /inventory/scan                 reachable ONLY from one quick action on
 *                                   the Pro dashboard; deliberately excluded
 *                                   from the sidebar
 *   /inventory/purchase-suggestions no sidebar entry; dashboard links only
 *   /inventory/consumption-report   no link ANYWHERE in src/ — its own header
 *                                   comment called it "the drill-down target
 *                                   for the Pro dashboard's consumption
 *                                   charts", but that drill-down was never
 *                                   wired. The URL bar was the only way in.
 *
 * This suite is the regression guard: every /inventory route declared in
 * App.tsx must be reachable from a real navigation surface, or be listed here
 * as deliberately deep-link-only with a stated reason. A future page that is
 * routed but never linked fails this test instead of silently shipping dark.
 *
 * Run with: tsx src/pages/__tests__/inventoryDiscoverability.test.ts
 */

import { it as __vitestIt, expect as __vitestExpect } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildStockProNavItems } from '../../utils/stockNavigation';
import {
  canViewInventory,
  canViewInventoryDashboard,
  canViewInventoryLots,
  canScanInventory,
  canViewInventoryCustody,
  canManageInventoryProcurement,
  canViewInventoryCostReports,
} from '../../utils/permissions';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(() => fn())
    .then(() => { console.log(`  ✓ ${name}`); passed++; })
    .catch((err: unknown) => {
      console.error(`  ✗ ${name}`);
      console.error(`      ${err instanceof Error ? err.message : String(err)}`);
      failed++;
    });
}

function section(title: string) {
  console.log(`\n${title}`);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '../..');
const appSrc = fs.readFileSync(path.join(srcRoot, 'routes/inventoryRoutes.tsx'), 'utf8');

const ALL_ROLES = ['OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF', 'PRACTITIONER', 'FRONT_DESK', 'FINANCE', 'ASSISTANT'];

/** Every route path declared in App.tsx that lives under /inventory. */
function declaredInventoryRoutes(): string[] {
  return [...appSrc.matchAll(/path:\s*'(\/inventory[^']*)'/g)]
    .map((m) => m[1])
    .filter((p, i, a) => a.indexOf(p) === i);
}

/** Union of the converged sidebar items across every canonical role. */
function sidebarReachablePaths(): Set<string> {
  const reachable = new Set<string>();
  for (const role of ALL_ROLES) {
    const user = { role };
    for (const item of buildStockProNavItems({
      canViewDashboard: canViewInventoryDashboard(user),
      canViewStock: canViewInventory(user),
      canViewLots: canViewInventoryLots(user),
      canScan: canScanInventory(user),
      canViewCustody: canViewInventoryCustody(user),
      canManageProcurement: canManageInventoryProcurement(user),
      canViewCostReports: canViewInventoryCostReports(user),
    })) {
      reachable.add(item.path);
    }
  }
  return reachable;
}

/**
 * Every `to="/inventory..."` (JSX attribute) / `to: '/inventory...'`
 * (a quick-action table entry, e.g. proQuickActions.ts — object-literal
 * property, colon not equals) / `navigate('/inventory...')` target anywhere
 * in src/. EPIC-05-INV-WAREHOUSE-001 controller review round 1 remediation:
 * the colon form was missing here, so `manageLocations`'s
 * `to: '/inventory/locations'` (the ONLY quick action whose destination
 * carries no ALSO-sidebar-reachable path — every other quick-action target
 * already has its own sidebar entry) was invisible to this scanner and
 * `/inventory/locations` false-positived as orphaned, even though it IS
 * linked, from ProDashboard.tsx's quick-action table.
 */
function linkedPaths(): Set<string> {
  const found = new Set<string>();
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__tests__' || entry.name === 'node_modules' || entry.name === 'locales') continue;
        walk(full);
        continue;
      }
      if (!/\.(ts|tsx)$/.test(entry.name)) continue;
      if (entry.name === 'App.tsx') continue; // route declarations are not links
      const text = fs.readFileSync(full, 'utf8');
      for (const m of text.matchAll(/(?:to[:=]|navigate\()\s*["'`](\/inventory[^"'`?]*)/g)) {
        found.add(m[1]);
      }
    }
  };
  walk(srcRoot);
  return found;
}

/**
 * Routes that are deliberately NOT navigation targets. Each needs a reason —
 * adding a page here is a conscious decision, not an oversight.
 */
const INTENTIONALLY_DEEP_LINK_ONLY: Record<string, string> = {
  '/inventory/pro-upsell': 'the locked upsell page; linked only from the module-OFF sidebar branch, which buildStockProNavItems never emits',
  '/inventory/my-custody': 'kept mounted for bookmark/deep-link backward compatibility; the sidebar points at the consolidated /inventory/custody hub whose "mine" tab renders the same page',
  '/inventory/purchase-invoices/:id': 'a detail route reached by clicking a row on the purchase invoices list',
  '/inventory/custody/assigned-to-me/:id': 'EPIC-05-UX-CONV-001 PR #555 review — reached only via a custody-assignment notification link for a recipient (FRONT_DESK/FINANCE) with no inventory.* permission; deliberately not sidebar-navigable or linked from any page, since there is no list this role could browse it from',
  '/inventory/count/:sessionId': 'EPIC-05-INV-CYCLE-001 — a count-workspace detail route reached only by clicking a session row on /inventory/count (PhysicalCount.tsx navigates with a template-literal path, which this scanner cannot statically resolve), same pattern as /inventory/purchase-invoices/:id above',
};

async function main() {
  section('Route inventory');

  const routes = declaredInventoryRoutes();
  const sidebar = sidebarReachablePaths();
  const links = linkedPaths();

  await test('App.tsx declares the expected set of /inventory routes', () => {
    assert.ok(routes.length >= 12, `expected at least 12 inventory routes, found ${routes.length}: ${routes.join(', ')}`);
    for (const expected of ['/inventory', '/inventory/scan', '/inventory/purchase-suggestions', '/inventory/consumption-report']) {
      assert.ok(routes.includes(expected), `App.tsx no longer declares ${expected}`);
    }
  });

  section('No routed inventory page is orphaned');

  await test('every declared /inventory route is sidebar-reachable, linked from a page, or explicitly deep-link-only', () => {
    const orphans = routes.filter(
      (r) => !sidebar.has(r) && !links.has(r) && !(r in INTENTIONALLY_DEEP_LINK_ONLY),
    );
    assert.deepEqual(
      orphans,
      [],
      `these routed pages have no navigation surface at all:\n  ${orphans.join('\n  ')}\n` +
        'Add a sidebar item, link them from a page, or record them in INTENTIONALLY_DEEP_LINK_ONLY with a reason.',
    );
  });

  await test('every deep-link-only exemption carries a stated reason and is a real route', () => {
    for (const [route, reason] of Object.entries(INTENTIONALLY_DEEP_LINK_ONLY)) {
      assert.ok(reason.trim().length > 20, `${route} needs a real reason, not "${reason}"`);
      assert.ok(routes.includes(route), `${route} is exempted but no longer declared in App.tsx — drop the exemption`);
    }
  });

  section('001C — QR / barcode discoverability');

  await test('the scan workspace is now a first-class sidebar entry, not a dashboard-only quick action', () => {
    assert.ok(sidebar.has('/inventory/scan'), '/inventory/scan is not reachable from the sidebar for any role');
  });

  await test('every role holding inventory.scan gets the sidebar scan entry', () => {
    for (const role of ALL_ROLES) {
      const user = { role };
      const paths = buildStockProNavItems({
        canViewDashboard: canViewInventoryDashboard(user),
        canViewStock: canViewInventory(user),
        canViewLots: canViewInventoryLots(user),
        canScan: canScanInventory(user),
        canViewCustody: canViewInventoryCustody(user),
        canManageProcurement: canManageInventoryProcurement(user),
        canViewCostReports: canViewInventoryCostReports(user),
      }).map((i) => i.path);
      assert.equal(
        paths.includes('/inventory/scan'),
        canScanInventory(user),
        `${role}: sidebar scan entry does not match canScanInventory`,
      );
    }
  });

  await test('a contextual scan entry point exists on the custody board, where a user physically holds a parcel', () => {
    const board = fs.readFileSync(path.join(srcRoot, 'pages/inventory/CustodyBoard.tsx'), 'utf8');
    assert.match(board, /to="\/inventory\/scan"/);
    assert.match(board, /\{canScan && \(/, 'the contextual scan link must be permission-gated');
  });

  await test('scan surfaces all reuse the single existing route — no second scanner was introduced', () => {
    const scanLinks = [...links].filter((p) => p.includes('scan'));
    assert.deepEqual(scanLinks, ['/inventory/scan'], `unexpected scan routes: ${scanLinks.join(', ')}`);
    const workspaceRoutes = routes.filter((r) => r.includes('scan'));
    assert.deepEqual(workspaceRoutes, ['/inventory/scan']);
  });

  section('001E — lot / procurement / reporting discoverability');

  await test('purchase suggestions is reachable from the sidebar, under the procurement group', () => {
    assert.ok(sidebar.has('/inventory/purchase-suggestions'));
  });

  await test('purchase suggestions is offered to exactly the roles that hold the procurement verbs', () => {
    for (const role of ALL_ROLES) {
      const user = { role };
      const paths = buildStockProNavItems({
        canViewDashboard: canViewInventoryDashboard(user),
        canViewStock: canViewInventory(user),
        canViewLots: canViewInventoryLots(user),
        canScan: canScanInventory(user),
        canViewCustody: canViewInventoryCustody(user),
        canManageProcurement: canManageInventoryProcurement(user),
        canViewCostReports: canViewInventoryCostReports(user),
      }).map((i) => i.path);
      assert.equal(paths.includes('/inventory/purchase-suggestions'), canManageInventoryProcurement(user), role);
    }
  });

  await test('the consumption report is reachable from the sidebar AND from the dashboard chart it documents itself as drilling down from', () => {
    assert.ok(sidebar.has('/inventory/consumption-report'), 'no sidebar entry');
    assert.ok(links.has('/inventory/consumption-report'), 'still no in-app link anywhere in src/');
    const dash = fs.readFileSync(path.join(srcRoot, 'pages/inventory/ProDashboard.tsx'), 'utf8');
    const chartIdx = dash.indexOf('proDashboard.charts.consumptionTrend.title');
    assert.ok(chartIdx >= 0);
    const around = dash.slice(Math.max(0, chartIdx - 900), chartIdx + 900);
    assert.ok(around.includes('/inventory/consumption-report'), 'the drill-down link is not next to the consumption chart');
    assert.ok(around.includes('canViewInventoryCostReports(user)'), 'the drill-down link must be permission-gated');
  });

  await test('lot / SKT is a single surface — /inventory/lot-alerts — not two competing systems', () => {
    const lotRoutes = routes.filter((r) => /lot|expiry|skt/i.test(r));
    assert.deepEqual(lotRoutes, ['/inventory/lot-alerts'], `competing lot surfaces: ${lotRoutes.join(', ')}`);
    assert.ok(sidebar.has('/inventory/lot-alerts'));
  });

  await test('cost/profitability surfaces are offered to exactly the roles holding inventory.report.read', () => {
    for (const role of ALL_ROLES) {
      const user = { role };
      const paths = buildStockProNavItems({
        canViewDashboard: canViewInventoryDashboard(user),
        canViewStock: canViewInventory(user),
        canViewLots: canViewInventoryLots(user),
        canScan: canScanInventory(user),
        canViewCustody: canViewInventoryCustody(user),
        canManageProcurement: canManageInventoryProcurement(user),
        canViewCostReports: canViewInventoryCostReports(user),
      }).map((i) => i.path);
      for (const p of ['/inventory/service-costing', '/inventory/consumption-report']) {
        assert.equal(paths.includes(p), canViewInventoryCostReports(user), `${role} / ${p}`);
      }
    }
  });

  section('Backward compatibility — old deep links still resolve');

  await test('every pre-convergence deep link is still a declared route', () => {
    for (const legacy of [
      '/inventory',
      '/inventory/pro',
      '/inventory/my-custody',
      '/inventory/custody',
      '/inventory/suppliers',
      '/inventory/purchase-invoices',
      '/inventory/service-costing',
      '/inventory/lot-alerts',
      '/inventory/scan',
      '/inventory/purchase-suggestions',
      '/inventory/consumption-report',
      '/inventory/pro-upsell',
    ]) {
      assert.ok(routes.includes(legacy), `deep link ${legacy} is no longer routed`);
    }
  });

  console.log('\n' + '─'.repeat(60));
  console.log(`inventoryDiscoverability: ${passed} passed, ${failed} failed`);
  if (failed > 0) throw new Error(`${failed} assertion group(s) failed`);
}

__vitestIt('runs every assertion', async () => { await main(); }, 60_000);
