/**
 * Pure sidebar model for NoraStock. Decides WHICH items exist for a session;
 * the layout only renders it. Mirrors the server permission verbs through
 * utils/permissions.ts and never widens them (hiding is UX, not access control).
 */
import { buildStockProNavItems, type StockProNavItemKey } from '../utils/stockNavigation';
import {
  canManageInventory,
  canManageInventoryProcurement,
  canScanInventory,
  canViewInventory,
  canViewInventoryCostReports,
  canViewInventoryCustody,
  canViewInventoryLots,
  type PermissionUser,
} from '../utils/permissions';

export interface NavItemModel { id: string; path: string; labelKey: string; iconKey: string }
export interface NavGroupModel { id: 'stock' | 'stockPro'; labelKey: string; items: NavItemModel[] }
export interface SettingsLinkModel { id: string; path: string; labelKey: string; adminOnly: boolean }

export interface NavContext {
  user: PermissionUser | null;
  hasPro: boolean;
  hasProcurement: boolean;
  isOrgAdmin: boolean;
  isPlatformAdmin: boolean;
}

const ICON_BY_KEY: Record<StockProNavItemKey, string> = {
  overview: 'layout-dashboard',
  stock: 'package',
  kits: 'boxes',
  reservations: 'bookmark',
  lots: 'layers',
  scan: 'scan-line',
  custody: 'users',
  suppliers: 'truck',
  purchaseInvoices: 'receipt',
  purchaseSuggestions: 'shopping-cart',
  consumptionReport: 'bar-chart',
  abcClassification: 'pie-chart',
  riskAnalysis: 'shield-alert',
};

export function buildNavGroups(ctx: NavContext): NavGroupModel[] {
  const { user } = ctx;
  if (!canViewInventory(user)) return [];
  if (!ctx.hasPro) {
    // Base module: the single stock page. Pro areas are reached via the locked upsell entry.
    return [{
      id: 'stock',
      labelKey: 'common:navGroups.stock',
      items: [{ id: 'inventory.stock', path: '/inventory', labelKey: 'common:stockTracking', iconKey: 'package' }],
    }];
  }
  const items = buildStockProNavItems({
    canViewDashboard: canViewInventory(user),
    canViewStock: canViewInventory(user),
    canViewLots: canViewInventoryLots(user),
    canScan: canScanInventory(user),
    canViewCustody: canViewInventoryCustody(user),
    canManageProcurement: ctx.hasProcurement && canManageInventoryProcurement(user),
    canViewCostReports: canViewInventoryCostReports(user),
  });
  return [{
    id: 'stockPro',
    labelKey: 'common:navGroups.stockPro',
    items: items.map((i) => ({ id: `inventory.${i.key}`, path: i.path, labelKey: `inventory:nav.pro.${i.key}`, iconKey: ICON_BY_KEY[i.key] })),
  }];
}

/** Management roles on a base (non-Pro) plan see ONE locked entry pointing at the upsell page. */
export function shouldShowProUpsell(ctx: Pick<NavContext, 'user' | 'hasPro'>): boolean {
  return !ctx.hasPro && canManageInventory(ctx.user);
}

export function buildSettingsLinks(ctx: Pick<NavContext, 'isOrgAdmin'>): SettingsLinkModel[] {
  const all: SettingsLinkModel[] = [
    { id: 'profile', path: '/settings/profile', labelKey: 'common:settingsNav.profile', adminOnly: false },
    { id: 'organization', path: '/settings/organization', labelKey: 'common:settingsNav.organization', adminOnly: true },
    { id: 'members', path: '/settings/members', labelKey: 'common:settingsNav.members', adminOnly: true },
    { id: 'sites', path: '/settings/sites', labelKey: 'common:settingsNav.sites', adminOnly: true },
    { id: 'invitations', path: '/settings/invitations', labelKey: 'common:settingsNav.invitations', adminOnly: true },
    { id: 'api-keys', path: '/settings/api-keys', labelKey: 'common:settingsNav.apiKeys', adminOnly: true },
    { id: 'integrations', path: '/settings/integrations', labelKey: 'common:settingsNav.integrations', adminOnly: true },
  ];
  return all.filter((l) => !l.adminOnly || ctx.isOrgAdmin);
}

/** Landing route after sign-in / at `/`. */
export function homeRoute(hasPro: boolean, canView: boolean): string {
  if (!canView) return '/settings/profile';
  return hasPro ? '/inventory/pro' : '/inventory';
}
