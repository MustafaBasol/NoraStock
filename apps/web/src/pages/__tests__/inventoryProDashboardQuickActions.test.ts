/**
 * inventoryProDashboardQuickActions.test.ts — EPIC-05-UX-CONV-001B, extended
 * by EPIC-05-UX-CONV-002.
 *
 * The Pro dashboard's quick-action row is the "fastest way to perform an
 * action" surface. Two contracts live here:
 *
 *  1. VISIBILITY (EPIC-05-UX-CONV-001B). Before that task the row rendered
 *     several actions UNGATED: every role that could open /inventory/pro was
 *     offered "Yeni Alış Faturası", "Yeni Tedarikçi" and "Kritik Stoğu
 *     İncele" regardless of whether it held inventory.purchase.manage. A
 *     PRACTITIONER or WAREHOUSE_STAFF clicking those landed on a page it could
 *     not use. Every per-role assertion from that task is preserved below,
 *     unchanged.
 *
 *  2. ROUTING (EPIC-05-UX-CONV-002). Four of the eight actions used to be
 *     `<Link to="/inventory?action=new-item">`-style links, so ONE CLICK
 *     BOTH navigated away from the Overview AND opened a modal on the page
 *     it landed on. Closing that modal then left the operator on the stock
 *     list, with a back button that had to undo a navigation they never
 *     intended. An action is now EITHER a modal or a navigation, and the
 *     type system enforces it: a modal action has no `to` field to put a
 *     destination in.
 *
 * The action table itself lives in pages/inventory/proQuickActions.ts and is
 * imported here rather than re-declared, so this suite cannot drift from the
 * component's own source of truth. The source regressions at the end prove
 * the COMPONENT really renders that table the way this file claims.
 *
 * Frontend gating is NOT the access control: each destination re-enforces its
 * own backend gate (requireInventoryPermission), and each dialog's underlying
 * POST is gated independently. Hiding an action the caller cannot complete is
 * a usability contract; the security boundary is asserted server-side by the
 * inventory permission matrix suites.
 *
 * Run with: tsx src/pages/__tests__/inventoryProDashboardQuickActions.test.ts
 */

import { it as __vitestIt, expect as __vitestExpect } from 'vitest';
import assert from 'node:assert/strict';
import { ROLE_INVENTORY_PERMISSIONS } from '../../utils/inventoryRoleMatrix';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  canManageInventory,
  canImportInventoryStock,
  canScanInventory,
  canViewInventoryCustody,
  canTransferInventoryCustody,
  canManageInventoryProcurement,
  canPrintInventoryLabels,
  canManageInventoryLocations,
  canCountInventory,
  canViewInventoryCostReports,
} from '../../utils/permissions';
import {
  PRO_QUICK_ACTIONS,
  visibleProQuickActions,
  KPI_DRILL_DOWNS,
  consumptionCostDrillDown,
} from '../inventory/proQuickActions';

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

type User = import('../../utils/permissions').PermissionUser;

function visibleActions(user: User): string[] {
  return visibleProQuickActions(user).map((a) => a.id);
}

const ALL_ROLES = ['OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF', 'PRACTITIONER', 'FRONT_DESK', 'FINANCE', 'ASSISTANT'];

const here = path.dirname(fileURLToPath(import.meta.url));
const dashboardPath = path.resolve(here, '../inventory/ProDashboard.tsx');
const src = fs.readFileSync(dashboardPath, 'utf8').replace(/\r\n/g, '\n');

async function main() {
  section('The contracted quick actions exist, in canonical order');

  await test('the action set is the contracted thirteen — nothing was dropped, and each addition is deliberate', () => {
    // Order changed deliberately (the CREATE group leads, with the primary
    // action first). The SET grew by five beyond the original seven:
    // EPIC-05-TRACE-UNIT-001-R1 added `printLabels` (the Overview entry
    // point to the EXISTING custody label system, production finding E),
    // EPIC-05-INV-WAREHOUSE-001 added `manageLocations` (the entry point to
    // the new standalone warehouse/location management page),
    // EPIC-05-INV-CYCLE-001 added `physicalCount` (the entry point to the
    // new physical inventory count & reconciliation workspace),
    // EPIC-05-INV-TRANSFER-001 added `locationTransfer` (the entry point to
    // the new physical InventoryLocation -> InventoryLocation transfer
    // workspace), and EPIC-05-INV-RISK-001 added `riskAnalysis` (the entry
    // point to the new unified dead-stock/expiry/inventory-risk analytics
    // screen). All five are navigate/modal actions that reuse an existing
    // backend surface rather than minting a new one.
    assert.deepEqual([...PRO_QUICK_ACTIONS.map((a) => a.id)].sort(), [
      'custodyOverview',
      'custodyTransfer',
      'importExcel',
      'locationTransfer',
      'manageLocations',
      'newItem',
      'newPurchaseInvoice',
      'newSupplier',
      'physicalCount',
      'printLabels',
      'reviewCriticalStock',
      'riskAnalysis',
      'scan',
    ]);
  });

  await test('the row renders CREATE first, then OPERATIONS — the groups are contiguous, never interleaved', () => {
    const groups = PRO_QUICK_ACTIONS.map((a) => a.group);
    const firstOperations = groups.indexOf('operations');
    assert.ok(firstOperations > 0, 'expected at least one create action before the operations group');
    assert.ok(
      groups.slice(0, firstOperations).every((g) => g === 'create'),
      'the create group must be contiguous',
    );
    assert.ok(
      groups.slice(firstOperations).every((g) => g === 'operations'),
      'the operations group must be contiguous — otherwise the single divider between them is meaningless',
    );
  });

  await test('custodyTransfer and custodyOverview are mutually exclusive, and together cover every canViewInventoryCustody role exactly once', () => {
    for (const role of ALL_ROLES) {
      const u = { role };
      const transfer = canTransferInventoryCustody(u);
      const view = canViewInventoryCustody(u);
      const visible = visibleActions(u);
      const overview = visible.includes('custodyOverview');
      assert.ok(!(visible.includes('custodyTransfer') && overview), `${role} was offered both custody slot variants`);
      if (view) assert.ok(transfer || overview, `${role} holds canViewInventoryCustody but neither custody action would show`);
    }
  });

  section('Routing: a click never both opens a modal AND navigates (EPIC-05-UX-CONV-002)');

  await test('a modal action has NO destination at all — the defect is unrepresentable, not merely avoided', () => {
    for (const action of PRO_QUICK_ACTIONS) {
      if (action.kind !== 'modal') continue;
      assert.ok(
        !('to' in action),
        `"${action.id}" is a modal action but carries a destination; one click would navigate as well as open the dialog`,
      );
      assert.ok(action.modal, `"${action.id}" must name the dialog the Overview mounts`);
    }
  });

  await test('a navigation action names an existing /inventory route, and no query-string modal handoff', () => {
    for (const action of PRO_QUICK_ACTIONS) {
      if (action.kind !== 'navigate') continue;
      assert.ok(
        action.to === '/inventory' || action.to.startsWith('/inventory/'),
        `"${action.id}" points outside the inventory module: ${action.to}`,
      );
      // `?action=` was the old mechanism that made a link ALSO open a modal.
      // A quick action must never use it again.
      assert.ok(
        !action.to.includes('action='),
        `"${action.id}" still deep-links with ?action=, which is exactly the open-a-modal-AND-navigate defect`,
      );
    }
  });

  await test('the four create/import actions really are modals, and the three workflows really are navigations', () => {
    const byId = Object.fromEntries(PRO_QUICK_ACTIONS.map((a) => [a.id, a]));
    for (const id of ['newItem', 'newPurchaseInvoice', 'newSupplier', 'importExcel', 'printLabels']) {
      assert.equal(byId[id].kind, 'modal', `${id} must complete in a dialog on the Overview`);
    }
    for (const id of ['scan', 'custodyTransfer', 'locationTransfer', 'custodyOverview', 'reviewCriticalStock', 'manageLocations', 'riskAnalysis']) {
      assert.equal(byId[id].kind, 'navigate', `${id} is a page workflow and must navigate`);
    }
  });

  section('Visual hierarchy: restrained, not a colour chart');

  await test('exactly ONE primary and exactly ONE warning action exist; everything else is neutral', () => {
    const primary = PRO_QUICK_ACTIONS.filter((a) => a.emphasis === 'primary');
    const warning = PRO_QUICK_ACTIONS.filter((a) => a.emphasis === 'warning');
    assert.equal(primary.length, 1, `expected one primary action, found ${primary.map((a) => a.id).join(',')}`);
    assert.equal(warning.length, 1, `expected one warning action, found ${warning.map((a) => a.id).join(',')}`);
    assert.equal(primary[0].emphasis === 'primary' && primary[0].group, 'create', 'the primary action must be a creation action');
    assert.equal(warning[0].id, 'reviewCriticalStock', 'the warning treatment belongs to the action that exists because something is wrong');
    for (const action of PRO_QUICK_ACTIONS) {
      if (action.id === primary[0].id || action.id === warning[0].id) continue;
      assert.equal(action.emphasis, 'neutral', `"${action.id}" must stay low-emphasis`);
    }
  });

  await test('the component defines exactly three emphasis treatments, and no per-action colour', () => {
    const emphasisBlock = src.slice(src.indexOf('const EMPHASIS_CLASSES'), src.indexOf('const QUICK_ACTION_BASE'));
    assert.ok(emphasisBlock.includes('primary:'), 'no primary treatment');
    assert.ok(emphasisBlock.includes('warning:'), 'no warning treatment');
    assert.ok(emphasisBlock.includes('neutral:'), 'no neutral treatment');
    // Colour lives ONLY in that table. A colour class next to a quick action
    // id anywhere else would be a per-action colour creeping back in.
    const iconBlock = src.slice(src.indexOf('const QUICK_ACTION_ICONS'), src.indexOf('export default function ProDashboard'));
    assert.ok(
      !/bg-(red|green|purple|indigo|teal|pink|orange)-/.test(iconBlock),
      'quick-action icons must not carry their own colours',
    );
  });

  section('Per-role visible action set (unchanged from EPIC-05-UX-CONV-001B)');

  await test('management (OWNER/ORG_ADMIN/SITE_MANAGER) sees all twelve — custodyTransfer, never custodyOverview', () => {
    // Seven before EPIC-05-TRACE-UNIT-001-R1 added printLabels (all three
    // management roles hold canPrintInventoryLabels, mirroring
    // `inventory.location.read`, which they already have), then eight
    // before EPIC-05-INV-WAREHOUSE-001 added manageLocations (all three also
    // hold `inventory.location.manage`), then nine before
    // EPIC-05-INV-CYCLE-001 added physicalCount (all three hold
    // `inventory.count` via FULL_PERMISSIONS), then ten before
    // EPIC-05-INV-TRANSFER-001 added locationTransfer (all three hold
    // `inventory.transfer.create` via FULL_PERMISSIONS), then eleven before
    // EPIC-05-INV-RISK-001 added riskAnalysis (all three hold
    // `inventory.report.read` via FULL_PERMISSIONS).
    for (const role of ['OWNER', 'ORG_ADMIN', 'SITE_MANAGER']) {
      const visible = visibleActions({ role });
      assert.equal(visible.length, 12, role);
      assert.ok(!visible.includes('custodyOverview'), `${role} should get the transfer-capable action, not the view-only one`);
    }
  });

  await test('WAREHOUSE_MANAGER sees import + scan + custody + location transfer + all three procurement actions + locations + risk analysis, but not the legacy create-item action', () => {
    // canManageInventory()'s bare-role fallback matches the LEGACY
    // routes/inventory.ts create gate, which does not include
    // WAREHOUSE_MANAGER; the Excel import path is gated by
    // inventory.product.manage, which it does hold. That asymmetry is
    // pre-existing and deliberate (see canImportInventoryStock's own
    // comment) — pinned here so it cannot drift silently.
    assert.deepEqual(new Set(visibleActions({ role: 'WAREHOUSE_MANAGER' })), new Set([
      'importExcel', 'scan', 'custodyTransfer', 'newPurchaseInvoice', 'newSupplier', 'reviewCriticalStock',
      // EPIC-05-TRACE-UNIT-001-R1 — a warehouse manager holds
      // inventory.location.read, which is exactly the label route's gate.
      'printLabels',
      // EPIC-05-INV-WAREHOUSE-001 — a warehouse manager also holds
      // inventory.location.manage.
      'manageLocations',
      // EPIC-05-INV-CYCLE-001 — a warehouse manager also holds
      // inventory.count.
      'physicalCount',
      // EPIC-05-INV-TRANSFER-001 — a warehouse manager also holds
      // inventory.transfer.create (inherited from WAREHOUSE_STAFF).
      'locationTransfer',
      // EPIC-05-INV-RISK-001 — a warehouse manager also holds
      // inventory.report.read (WAREHOUSE_MANAGER_PERMISSIONS).
      'riskAnalysis',
    ]));
    assert.deepEqual(
      new Set(visibleActions({ role: 'WAREHOUSE_MANAGER', permissions: [...ROLE_INVENTORY_PERMISSIONS.WAREHOUSE_MANAGER] })),
      new Set(['newItem', 'importExcel', 'scan', 'custodyTransfer', 'newPurchaseInvoice', 'newSupplier', 'reviewCriticalStock', 'printLabels', 'manageLocations', 'physicalCount', 'locationTransfer', 'riskAnalysis']),
      'with the server permission list (inventory.product.manage) the create action appears too',
    );
  });

  await test('WAREHOUSE_STAFF sees only scan + custody + location transfer + labels + physical count — no create, no import, no procurement', () => {
    assert.deepEqual(new Set(visibleActions({ role: 'WAREHOUSE_STAFF' })), new Set(['scan', 'custodyTransfer', 'locationTransfer', 'printLabels', 'physicalCount']));
  });

  await test('PRACTITIONER sees scan + the view-only custody history link, NOT the transfer action it cannot complete', () => {
    assert.deepEqual(new Set(visibleActions({ role: 'PRACTITIONER' })), new Set(['scan', 'custodyOverview', 'printLabels']));
  });

  await test('ASSISTANT sees scan + the view-only custody history link, NOT the transfer action it cannot complete', () => {
    assert.deepEqual(new Set(visibleActions({ role: 'ASSISTANT' })), new Set(['scan', 'custodyOverview', 'printLabels']));
  });

  await test('the label action is offered EXACTLY to the roles the label route admits — never wider', () => {
    // canPrintInventoryLabels is the frontend mirror of the label route's
    // `inventory.location.read`. Deliberately NOT canViewInventoryCustody,
    // which answers "location.read OR assigned.read": collapsing the two
    // would silently widen printing the moment either backend gate moved.
    for (const role of ALL_ROLES) {
      assert.equal(
        visibleActions({ role }).includes('printLabels'),
        canPrintInventoryLabels({ role }),
        `${role}: the label action must track canPrintInventoryLabels exactly`,
      );
    }
    // FRONT_DESK and FINANCE hold no location.read, so they never see it.
    assert.ok(!visibleActions({ role: 'FRONT_DESK' }).includes('printLabels'));
    assert.ok(!visibleActions({ role: 'FINANCE' }).includes('printLabels'));
  });

  await test('FRONT_DESK sees only scan (holds inventory.scan, but no custody read)', () => {
    assert.deepEqual(visibleActions({ role: 'FRONT_DESK' }), ['scan']);
  });

  await test('FINANCE sees exactly riskAnalysis — its first-ever quick action, since it holds inventory.report.read', () => {
    // Before EPIC-05-INV-RISK-001, FINANCE held cost/report reads but not a
    // single action verb, so the quick-action row was empty for it. Adding
    // riskAnalysis (gated on canViewInventoryCostReports, which FINANCE has
    // always held via BILLING_PERMISSIONS) is a deliberate, real widening —
    // the same access FINANCE already has to /inventory/abc-classification
    // and /inventory/consumption-report via the sidebar, now also reachable
    // from the Overview's quick-action row.
    assert.deepEqual(visibleActions({ role: 'FINANCE' }), ['riskAnalysis']);
  });

  await test('no role is offered an action whose gate it fails (the whole point of the change)', () => {
    for (const role of ALL_ROLES) {
      for (const action of visibleProQuickActions({ role })) {
        assert.equal(action.gate({ role }), true, `${role} was offered "${action.id}"`);
      }
    }
  });

  await test('the three procurement actions are all-or-nothing per role — they share one verb pair', () => {
    for (const role of ALL_ROLES) {
      const v = visibleActions({ role });
      const proc = ['newPurchaseInvoice', 'newSupplier', 'reviewCriticalStock'].filter((id) => v.includes(id));
      assert.ok(proc.length === 0 || proc.length === 3, `${role} got a partial procurement action set: ${proc.join(',')}`);
    }
  });

  await test('each gate in the table is the predicate its name claims — the table cannot lie about itself', () => {
    const byName: Record<string, (u: User) => boolean> = {
      canManageInventory,
      canImportInventoryStock,
      canScanInventory,
      canTransferInventoryCustody,
      canManageInventoryProcurement,
      canManageInventoryLocations,
      canCountInventory,
      canViewInventoryCostReports,
    };
    for (const action of PRO_QUICK_ACTIONS) {
      const named = byName[action.gateName];
      if (!named) continue; // custodyOverview is a composite; covered by its own case above
      for (const role of ALL_ROLES) {
        assert.equal(
          action.gate({ role }),
          named({ role }),
          `"${action.id}" claims gate ${action.gateName} but behaves differently for ${role}`,
        );
      }
    }
  });

  section('KPI drill-downs');

  await test('every drill-down destination is an existing inventory route carrying a real filter', () => {
    for (const [kpi, drill] of Object.entries(KPI_DRILL_DOWNS)) {
      assert.ok(drill.to.startsWith('/inventory'), `${kpi} points outside the module: ${drill.to}`);
      assert.ok(drill.requires, `${kpi} must declare which permission its destination needs`);
    }
  });

  await test('the critical-stock card drills into the SAME predicate the card counted', () => {
    // The card's number is counted server-side as
    // `minimumStock > 0 AND currentStock <= minimumStock`
    // (routes/inventoryDashboard.ts), and `?stockStatus=critical` resolves to
    // exactly that (services/inventory/listQuery.ts#stockStatusWhere). If
    // these two ever diverge, the card becomes a link to a different number.
    assert.equal(KPI_DRILL_DOWNS.criticalStockItemCount.to, '/inventory?stockStatus=critical');
    const listQuery = fs.readFileSync(
      path.resolve(here, '../../../../api/src/services/inventory/listQuery.ts'),
      'utf8',
    );
    assert.match(
      listQuery,
      /case 'critical':\s*\n\s*return \{ minimumStock: \{ gt: 0 \}, currentStock: \{ lte: minimumStockField \} \};/,
      "the backend's `critical` lens no longer matches the dashboard KPI it is the drill-down for",
    );
  });

  await test('the expiring-lots card drills into the same 60-day window it counted', () => {
    assert.equal(KPI_DRILL_DOWNS.expiringLotsWithin60Days.to, '/inventory/lot-alerts?expiry=60');
  });

  await test('total inventory value is deliberately NOT a drill-down — an unfiltered link teaches nothing', () => {
    assert.equal(KPI_DRILL_DOWNS.totalInventoryValue, undefined);
  });

  await test('the consumption-cost drill-down is computed at click time and covers this month to date', () => {
    const url = consumptionCostDrillDown(new Date(2026, 7, 17));
    assert.ok(url.startsWith('/inventory/consumption-report?'), url);
    assert.ok(url.includes('from=2026-08-01'), url);
    assert.ok(url.includes('to=2026-08-17'), url);
    // Built from LOCAL calendar fields, so a user at 01:30 in a UTC+3 clinic
    // is not silently sent to last month.
    const newYear = consumptionCostDrillDown(new Date(2027, 0, 1));
    assert.ok(newYear.includes('from=2027-01-01') && newYear.includes('to=2027-01-01'), newYear);
  });

  section('ProDashboard.tsx source regression — the component must render this table');

  await test('the component renders the table, not a hand-written list of actions', () => {
    assert.match(src, /visibleActions\.map\(/, 'the row must be derived from PRO_QUICK_ACTIONS');
    assert.match(src, /PRO_QUICK_ACTIONS\.filter\(\(action\) => action\.gate\(user\)\)/);
    // No literal <QuickAction .../> per action any more: a hard-coded list is
    // exactly what let four of them drift into being links.
    assert.ok(
      !/<QuickAction\b(?!Link|Button)/.test(src),
      'the component must not hand-render individual quick actions',
    );
  });

  await test('a modal action renders a <button>, a navigation action renders a <Link> — decided by kind, not by hand', () => {
    assert.match(src, /action\.kind === 'modal' \? \(\s*<QuickActionButton/);
    assert.match(src, /<QuickActionLink[\s\S]{0,400}to=\{action\.to\}/);
    // The modal button element itself must never take a destination.
    const buttonComponent = src.slice(src.indexOf('function QuickActionButton'), src.indexOf('/** Icon per action id'));
    assert.ok(!/\bto=/.test(buttonComponent), 'QuickActionButton must not be able to navigate');
    assert.match(buttonComponent, /<button type="button"/);
  });

  await test('opening a dialog changes component state only — never the route', () => {
    const rowBlock = src.slice(src.indexOf('{visibleActions.map('), src.indexOf('{flash &&'));
    assert.match(rowBlock, /setOpenModal\(action\.modal\)/);
    for (const forbidden of ['navigate(', 'setSearchParams', 'window.location']) {
      assert.ok(!rowBlock.includes(forbidden), `opening a quick-action dialog must not call ${forbidden}`);
    }
  });

  await test('every dialog the table can name is actually mounted by the component', () => {
    for (const action of PRO_QUICK_ACTIONS) {
      if (action.kind !== 'modal') continue;
      assert.ok(
        src.includes(`openModal === '${action.modal}'`),
        `the Overview never mounts the "${action.modal}" dialog, so its quick action would do nothing`,
      );
    }
  });

  await test('each dialog closes back to the Overview — every close handler only clears state', () => {
    const mountBlock = src.slice(src.indexOf("{openModal === 'newItem'"), src.lastIndexOf('</div>'));
    const closes = [...mountBlock.matchAll(/onClose=\{\(\) => ([^}]+)\}/g)].map((m) => m[1].trim());
    assert.ok(closes.length >= 4, `expected a close handler per dialog, found ${closes.length}`);
    for (const handler of closes) {
      assert.equal(handler, 'setOpenModal(null)', `a dialog closes with "${handler}" instead of just clearing state`);
    }
  });

  await test('a locked (null) KPI is never a link, and neither is one the role cannot open', () => {
    const kpiLink = src.slice(src.indexOf('const kpiLink = useCallback'), src.indexOf('if (moduleDisabled)'));
    assert.match(kpiLink, /if \(value === null \|\| value === undefined\) return null;/);
    assert.match(kpiLink, /if \(!drill \|\| !canOpenDrillDown\(drill\)\) return null;/);
  });

  await test('the two /inventory deep links are STILL consumed and stripped by Inventory.tsx — the scan handoff depends on them', () => {
    // The dashboard stopped using ?action=, but the scan workspace's
    // "unknown barcode" result still hands off that way, and that one really
    // IS a navigation. Removing the consumer would break it silently.
    const inventoryPath = path.resolve(here, '../Inventory.tsx');
    const inv = fs.readFileSync(inventoryPath, 'utf8');
    assert.match(inv, /searchParams\.get\('action'\)/, 'Inventory.tsx does not read the ?action param');
    assert.match(inv, /action === 'new-item' && isAdmin/, 'the new-item deep link must re-check isAdmin');
    assert.match(inv, /action === 'import' && inventoryModuleEnabled && canImportStock/, 'the import deep link must re-check entitlement + canImportStock');
    assert.match(inv, /next\.delete\('action'\)/, 'the action param must be stripped so a refresh does not reopen the modal');
  });

  await test('all four locales define a label for every quick action', () => {
    const localesDir = path.resolve(here, '../../locales');
    for (const locale of ['tr', 'en', 'fr', 'de']) {
      const json = JSON.parse(fs.readFileSync(path.join(localesDir, locale, 'inventory.json'), 'utf8'));
      const labels = json?.proDashboard?.quickActions ?? {};
      for (const a of PRO_QUICK_ACTIONS) {
        assert.ok(typeof labels[a.id] === 'string' && labels[a.id].trim().length > 0, `${locale} is missing quickActions.${a.id}`);
      }
      assert.deepEqual(
        Object.keys(labels).sort(),
        PRO_QUICK_ACTIONS.map((a) => a.id).sort(),
        `${locale} quickActions keys drifted from the action set`,
      );
    }
  });

  await test('every in-place creation has a confirmation string in all four locales', () => {
    const localesDir = path.resolve(here, '../../locales');
    for (const locale of ['tr', 'en', 'fr', 'de']) {
      const json = JSON.parse(fs.readFileSync(path.join(localesDir, locale, 'inventory.json'), 'utf8'));
      const created = json?.proDashboard?.created ?? {};
      for (const key of ['item', 'supplier', 'purchaseInvoice', 'import']) {
        assert.ok(
          typeof created[key] === 'string' && created[key].trim().length > 0,
          `${locale} is missing proDashboard.created.${key} — a dialog would close with no feedback`,
        );
      }
    }
  });

  console.log('\n' + '─'.repeat(60));
  console.log(`inventoryProDashboardQuickActions: ${passed} passed, ${failed} failed`);
  if (failed > 0) throw new Error(`${failed} assertion group(s) failed`);
}

__vitestIt('runs every assertion', async () => { await main(); }, 60_000);
