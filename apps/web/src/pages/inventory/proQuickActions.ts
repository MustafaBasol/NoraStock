/**
 * proQuickActions.ts — EPIC-05-UX-CONV-002. The Pro dashboard's quick-action
 * contract: what each action IS, who may see it, and — the thing this module
 * exists for — whether it opens a modal or navigates.
 *
 * ── THE DEFECT THIS FIXES ────────────────────────────────────────────────
 * Four of the eight actions were `<Link to="/inventory?action=new-item">`
 * style links. One click therefore did BOTH things at once: it left the
 * Overview AND opened a modal on whatever page it landed on. Closing that
 * modal then left the operator on the stock list, or the supplier directory,
 * with no memory of having asked to go there — and the browser's back button
 * had to undo a navigation the user never intended to make.
 *
 * The rule now: an action is EITHER a modal or a navigation, never both.
 *   kind: 'modal'    -> renders a <button>, opens the form ON the Overview,
 *                       leaves the route untouched, and closing it leaves the
 *                       operator exactly where they were.
 *   kind: 'navigate' -> renders a <Link>, and really is a page workflow
 *                       (scanning, assigning custody, reviewing critical
 *                       stock — none of which fit in a dialog).
 *
 * A `to` therefore exists ONLY on a navigate action, which makes the
 * either/or a type-level property rather than a convention: a modal action
 * has nowhere to put a destination.
 *
 * ── VISUAL HIERARCHY ─────────────────────────────────────────────────────
 * Exactly one PRIMARY, exactly one WARNING, everything else neutral. Eight
 * differently-coloured buttons is not a hierarchy, it is a colour chart —
 * and it leaves the operator to guess which action matters.
 *
 *   PRIMARY  newPurchaseInvoice. This dashboard is the procurement control
 *            centre: three of its six KPI cards (open supplier payable,
 *            pending invoices, consumption cost) and two of its four charts
 *            are about purchasing, and receiving goods is the recurring daily
 *            act. Creating a stock ITEM is master data — done once per
 *            product, usually at setup — so making it the primary call to
 *            action would emphasise the rarest creation on the page.
 *   WARNING  reviewCriticalStock. It is the only action that exists because
 *            something is wrong, so a subtle amber treatment is information,
 *            not decoration.
 *   NEUTRAL  everything else.
 *
 * ── GATING IS NOT ACCESS CONTROL ─────────────────────────────────────────
 * Each `gate` mirrors the backend verb its destination enforces, so a role is
 * never offered an action it cannot complete. Every destination re-enforces
 * its own gate server-side (requireInventoryPermission), and the modals'
 * underlying POSTs are gated independently. Hiding an action here is a
 * usability contract, not a security boundary.
 */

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
  type PermissionUser,
} from '../../utils/permissions';

export type QuickActionKind = 'modal' | 'navigate';
export type QuickActionEmphasis = 'primary' | 'warning' | 'neutral';

/**
 * CREATE actions bring something new into existence; OPERATIONS act on what
 * already exists. The row renders the two groups with a divider between them,
 * which is the whole of the grouping — no headings, no cards, no colour.
 */
export type QuickActionGroup = 'create' | 'operations';

type GateUser = PermissionUser | null | undefined;

interface BaseAction {
  id: string;
  emphasis: QuickActionEmphasis;
  group: QuickActionGroup;
  gate: (user: GateUser) => boolean;
  /** Name of the predicate, so a test can pin the component to this table. */
  gateName: string;
}

/** Opens a form on the Overview. Has no destination, by construction. */
export interface ModalQuickAction extends BaseAction {
  kind: 'modal';
  /** Which dialog the Overview mounts. */
  modal: 'newItem' | 'newPurchaseInvoice' | 'newSupplier' | 'importExcel' | 'printLabels';
}

/** A genuine page workflow. */
export interface NavigateQuickAction extends BaseAction {
  kind: 'navigate';
  to: string;
}

export type ProQuickAction = ModalQuickAction | NavigateQuickAction;

/**
 * The canonical action list, in render order: the CREATE group first (the
 * primary action leading it), then OPERATIONS.
 *
 * `custodyTransfer` and `custodyOverview` remain mutually exclusive per role
 * (EPIC-05-UX-CONV-001): a role that can actually START a transfer gets the
 * transfer-capable scan workspace; a role that only VIEWS custody gets an
 * honestly-named history link instead. Never both, never neither for a role
 * holding either verb.
 */
export const PRO_QUICK_ACTIONS: readonly ProQuickAction[] = [
  {
    id: 'newPurchaseInvoice',
    kind: 'modal',
    modal: 'newPurchaseInvoice',
    emphasis: 'primary',
    group: 'create',
    gate: canManageInventoryProcurement,
    gateName: 'canManageInventoryProcurement',
  },
  {
    id: 'newItem',
    kind: 'modal',
    modal: 'newItem',
    emphasis: 'neutral',
    group: 'create',
    gate: canManageInventory,
    gateName: 'canManageInventory',
  },
  {
    id: 'newSupplier',
    kind: 'modal',
    modal: 'newSupplier',
    emphasis: 'neutral',
    group: 'create',
    gate: canManageInventoryProcurement,
    gateName: 'canManageInventoryProcurement',
  },
  {
    id: 'scan',
    kind: 'navigate',
    to: '/inventory/scan',
    emphasis: 'neutral',
    group: 'operations',
    gate: canScanInventory,
    gateName: 'canScanInventory',
  },
  {
    id: 'custodyTransfer',
    kind: 'navigate',
    to: '/inventory/scan',
    emphasis: 'neutral',
    group: 'operations',
    gate: canTransferInventoryCustody,
    gateName: 'canTransferInventoryCustody',
  },
  {
    // EPIC-05-INV-TRANSFER-001 — entry point to the physical
    // InventoryLocation -> InventoryLocation move (warehouse shelf A -> shelf
    // B), a DIFFERENT verb from custodyTransfer above (which assigns custody
    // to a PERSON). Same gate: both share the backend `inventory.transfer.create`
    // permission, so WAREHOUSE_STAFF/WAREHOUSE_MANAGER/the three full-access
    // roles see both, and no role sees one without the other.
    id: 'locationTransfer',
    kind: 'navigate',
    to: '/inventory/location-transfer',
    emphasis: 'neutral',
    group: 'operations',
    gate: canTransferInventoryCustody,
    gateName: 'canTransferInventoryCustody',
  },
  {
    id: 'custodyOverview',
    kind: 'navigate',
    to: '/inventory/custody',
    emphasis: 'neutral',
    group: 'operations',
    gate: (user) => canViewInventoryCustody(user) && !canTransferInventoryCustody(user),
    gateName: 'canViewInventoryCustody',
  },
  {
    id: 'importExcel',
    kind: 'modal',
    modal: 'importExcel',
    emphasis: 'neutral',
    group: 'operations',
    gate: canImportInventoryStock,
    gateName: 'canImportInventoryStock',
  },
  {
    // EPIC-05-TRACE-UNIT-001-R1, production finding E — an entry point to the
    // EXISTING custody label system, not a second one. It is a MODAL because
    // printing labels is an errand rather than a destination: the operator
    // picks parcels, gets a sheet, and is still on the Overview afterwards.
    // The dialog reads GET /inventory/custody and posts to the one canonical
    // POST /inventory/custody/labels; it has no renderer and no generator of
    // its own, so it cannot mint an identifier.
    //
    // Gated on canPrintInventoryLabels — the frontend mirror of the label
    // route's `inventory.location.read`, kept deliberately separate from
    // canViewInventoryCustody (which answers "location.read OR assigned.read")
    // so printing cannot silently widen if either backend gate moves.
    id: 'printLabels',
    kind: 'modal',
    modal: 'printLabels',
    emphasis: 'neutral',
    group: 'operations',
    gate: canPrintInventoryLabels,
    gateName: 'canPrintInventoryLabels',
  },
  {
    id: 'reviewCriticalStock',
    kind: 'navigate',
    to: '/inventory/purchase-suggestions',
    emphasis: 'warning',
    group: 'operations',
    gate: canManageInventoryProcurement,
    gateName: 'canManageInventoryProcurement',
  },
  {
    // EPIC-05-INV-RISK-001 — entry point to the unified dead-stock/expiry/
    // inventory-risk analytics screen. Gated on the same
    // canViewInventoryCostReports mirror the ABC classification and
    // consumption-report links already use — the backend route shares their
    // `inventory.report.read` gate (routes/inventoryAnalytics.ts).
    id: 'riskAnalysis',
    kind: 'navigate',
    to: '/inventory/risk-analysis',
    emphasis: 'neutral',
    group: 'operations',
    gate: canViewInventoryCostReports,
    gateName: 'canViewInventoryCostReports',
  },
  {
    // EPIC-05-INV-CYCLE-001 — entry point to the physical inventory count
    // workspace. Gated on canCountInventory (backend `inventory.count`) —
    // WAREHOUSE_STAFF may open and run a count from here; only
    // WAREHOUSE_MANAGER/OWNER/ORG_ADMIN/CLINIC_MANAGER additionally see the
    // Approve action once inside a submitted session (canApproveInventoryCount).
    id: 'physicalCount',
    kind: 'navigate',
    to: '/inventory/count',
    emphasis: 'neutral',
    group: 'operations',
    gate: canCountInventory,
    gateName: 'canCountInventory',
  },
  {
    // EPIC-05-INV-WAREHOUSE-001 — entry point to the new standalone
    // warehouse/location management page. Gated on the manage permission,
    // not the read one: a read-only role (WAREHOUSE_STAFF) can already see
    // locations wherever they're surfaced elsewhere (e.g. as a picker); this
    // quick action is specifically "define/rename/deactivate a location",
    // which only the management roles + WAREHOUSE_MANAGER may do.
    id: 'manageLocations',
    kind: 'navigate',
    to: '/inventory/locations',
    emphasis: 'neutral',
    group: 'operations',
    gate: canManageInventoryLocations,
    gateName: 'canManageInventoryLocations',
  },
];

/** The actions this user may see, in canonical order. */
export function visibleProQuickActions(user: GateUser): ProQuickAction[] {
  return PRO_QUICK_ACTIONS.filter((action) => action.gate(user));
}

/**
 * The Overview's KPI drill-downs.
 *
 * Each destination is an EXISTING inventory page plus the filter that makes
 * the list it shows equal to the number on the card. That equality is the
 * whole contract: `criticalStockItemCount` is counted server-side as
 * `minimumStock > 0 AND currentStock <= minimumStock`
 * (routes/inventoryDashboard.ts), and `?stockStatus=critical` resolves to
 * exactly that predicate (services/inventory/listQuery.ts#stockStatusWhere).
 * A drill-down that landed on a differently-filtered list would make the card
 * a lie.
 *
 * `requires` names the frontend predicate mirroring the destination's own
 * backend gate. A card whose destination the role cannot open is rendered as
 * a plain card rather than a link — and a card whose VALUE is null (the
 * permission matrix withheld the figure) is never a link either, since there
 * is nothing to drill into.
 */
export type KpiDrillDown = {
  /** Route + query string. */
  to: string;
  /** Frontend mirror of the destination's backend gate. */
  requires: 'stock' | 'lots' | 'custody' | 'procurement' | 'costReports';
};

export const KPI_DRILL_DOWNS: Record<string, KpiDrillDown> = {
  // The card counts items at or below their minimum; the list filters on the
  // identical predicate. Same number, both places.
  criticalStockItemCount: { to: '/inventory?stockStatus=critical', requires: 'stock' },
  // The card counts batches expiring within the 60-day warning window
  // (DEFAULT_EXPIRY_WARNING_DAYS); `?expiry=60` is that same window.
  expiringLotsWithin60Days: { to: '/inventory/lot-alerts?expiry=60', requires: 'lots' },
  // The payable is the running balance of supplier transactions, which are
  // written by invoice APPROVAL — so the approved invoices are the documents
  // the figure is made of, and that is where the drill-down lands.
  openSupplierPayable: { to: '/inventory/purchase-invoices?status=approved', requires: 'procurement' },
  activeCustodyCount: { to: '/inventory/custody', requires: 'custody' },
  // Deliberately absent: totalInventoryValue. It is a valuation of the whole
  // catalogue, so "the list behind it" is just the unfiltered stock list —
  // a link that filters nothing teaches the operator that KPI links do
  // nothing in particular.
};

/**
 * `consumptionCostThisMonth` drills into the consumption report for THIS
 * clinic month. The range is computed at click time rather than stored here,
 * because "this month" is a moving target and a constant would be wrong the
 * moment the month rolled over.
 */
export function consumptionCostDrillDown(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const first = new Date(now.getFullYear(), now.getMonth(), 1);
  const day = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return `/inventory/consumption-report?from=${day(first)}&to=${day(now)}`;
}
