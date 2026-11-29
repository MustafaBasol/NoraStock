/**
 * stockNavigation.ts — pure decision logic for the converged inventory sidebar
 * group. Returns i18n KEYS and route paths, never JSX — MainLayout.tsx resolves
 * each key to an icon + translated label at render time. Kept pure and separate
 * from MainLayout.tsx (same rationale as custodyLabels.ts /
 * custodyStateMachine.ts: role-visibility decisions are exhaustively
 * unit-testable without rendering React).
 *
 * EPIC-05-UX-CONV-001A — this module used to describe an "advanced Pro" group
 * that sat BESIDE a separate always-on "Stok Takibi" group holding the single
 * `/inventory` link. That split made one module look like two competing stock
 * systems. When the inventory module is entitled, MainLayout.tsx now renders a
 * SINGLE group built entirely from this function, with `/inventory` as its
 * "Stok Yönetimi" item (key `stock`). When the module is NOT entitled,
 * MainLayout.tsx keeps rendering the legacy standalone "Stok Takibi" group
 * untouched — basic inventory is never gated behind the Pro module.
 *
 * The menu MIRRORS the backend permission matrix
 * (server/src/utils/inventoryPermissions.ts) — it never widens it. Frontend
 * hiding is a UX affordance, NOT the access control: every route below is
 * independently enforced server-side. Each param maps to the backend verb the
 * item's primary surface actually requires:
 *
 *   canViewDashboard    inventory.read           -> /inventory/pro
 *   canViewStock        (legacy, un-entitled)    -> /inventory
 *   canViewLots         inventory.expiry.read    -> /inventory/lot-alerts
 *   canScan             inventory.scan           -> /inventory/scan
 *   canViewCustody      inventory.location.read
 *                       OR inventory.assigned.read -> /inventory/custody
 *   canManageProcurement inventory.supplier.manage
 *                       + inventory.purchase.manage -> /inventory/suppliers,
 *                          /inventory/purchase-invoices,
 *                          /inventory/purchase-suggestions
 *   canViewCostReports  inventory.report.read    -> /inventory/consumption-report,
 *                          /inventory/abc-classification (EPIC-05-INV-ABC-001),
 *                          /inventory/risk-analysis (EPIC-05-INV-RISK-001)
 */

export type StockProNavItemKey =
  | 'overview'
  | 'stock'
  | 'kits'
  | 'reservations'
  | 'lots'
  | 'scan'
  | 'custody'
  | 'suppliers'
  | 'purchaseInvoices'
  | 'purchaseSuggestions'
  | 'consumptionReport'
  | 'abcClassification'
  | 'riskAnalysis';

export interface StockProNavItem {
  key: StockProNavItemKey;
  path: string;
}

const OVERVIEW: StockProNavItem = { key: 'overview', path: '/inventory/pro' };
const STOCK: StockProNavItem = { key: 'stock', path: '/inventory' };
const KITS: StockProNavItem = { key: 'kits', path: '/inventory/kits' };
const RESERVATIONS: StockProNavItem = { key: 'reservations', path: '/inventory/reservations' };
const LOTS: StockProNavItem = { key: 'lots', path: '/inventory/lot-alerts' };
const SCAN: StockProNavItem = { key: 'scan', path: '/inventory/scan' };
const CUSTODY: StockProNavItem = { key: 'custody', path: '/inventory/custody' };
const SUPPLIERS: StockProNavItem = { key: 'suppliers', path: '/inventory/suppliers' };
const PURCHASE_INVOICES: StockProNavItem = { key: 'purchaseInvoices', path: '/inventory/purchase-invoices' };
const PURCHASE_SUGGESTIONS: StockProNavItem = { key: 'purchaseSuggestions', path: '/inventory/purchase-suggestions' };
const CONSUMPTION_REPORT: StockProNavItem = { key: 'consumptionReport', path: '/inventory/consumption-report' };
const ABC_CLASSIFICATION: StockProNavItem = { key: 'abcClassification', path: '/inventory/abc-classification' };
const RISK_ANALYSIS: StockProNavItem = { key: 'riskAnalysis', path: '/inventory/risk-analysis' };

export interface StockProNavParams {
  /** Backend `inventory.read` — the Pro dashboard at /inventory/pro. */
  canViewDashboard: boolean;
  /** Legacy /inventory stock management. Never gated behind the Pro module. */
  canViewStock: boolean;
  /** Backend `inventory.expiry.read` — /inventory/lot-alerts. */
  canViewLots: boolean;
  /** Backend `inventory.scan` — the QR/barcode workspace at /inventory/scan. */
  canScan: boolean;
  /** Backend `inventory.location.read` OR `inventory.assigned.read`. */
  canViewCustody: boolean;
  /** Backend `inventory.supplier.manage` + `inventory.purchase.manage`. */
  canManageProcurement: boolean;
  /** Backend `inventory.report.read` — costing + consumption reporting. */
  canViewCostReports: boolean;
}

/**
 * The converged inventory group's items, in the canonical information
 * architecture order agreed for EPIC-05-UX-CONV-001:
 *
 *   1. Genel Bakış          2. Stok Yönetimi        3. Lot / Seri / SKT
 *   4. QR / Barkod          5. Zimmet & Depo        6. Tedarikçiler
 *   7. Satın Alma (+ öneriler)                      8. Maliyet & Kârlılık
 *      (+ tüketim raporu)
 *
 * The sidebar renders one flat list, so a sub-capability sits immediately
 * after its parent (purchase suggestions after purchase invoices; consumption
 * report after service costing) rather than in a nested submenu.
 *
 * Returns [] when the role can see none of it — the caller should then omit
 * the whole nav group, exactly like every other collapsible group in
 * MainLayout.tsx already does when its item list is empty.
 */
export function buildStockProNavItems(params: StockProNavParams): StockProNavItem[] {
  const items: StockProNavItem[] = [];
  if (params.canViewDashboard) {
    items.push(OVERVIEW);
  }
  if (params.canViewStock) {
    items.push(STOCK);
  }
  if (params.canViewStock) {
    // Core `inventory.read` surfaces (kits = bill of materials, reservations = promised stock).
    items.push(KITS, RESERVATIONS);
  }
  if (params.canViewLots) {
    items.push(LOTS);
  }
  if (params.canScan) {
    items.push(SCAN);
  }
  if (params.canViewCustody) {
    items.push(CUSTODY);
  }
  if (params.canManageProcurement) {
    items.push(SUPPLIERS, PURCHASE_INVOICES, PURCHASE_SUGGESTIONS);
  }
  if (params.canViewCostReports) {
    items.push(CONSUMPTION_REPORT, ABC_CLASSIFICATION, RISK_ANALYSIS);
  }
  return items;
}
