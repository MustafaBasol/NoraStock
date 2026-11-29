/**
 * permissions.ts — inventory UI gates for NoraStock.
 *
 * Each helper mirrors a server permission verb (see apps/api/src/permissions).
 * They accept the session user built by `useAuth()` (`{ role, permissions }`);
 * when `permissions` is absent the role projection in inventoryRoleMatrix.ts is
 * used. The optional `clinicId`/site argument of the NoraMedi originals is kept
 * for call-site compatibility and ignored: the selected site already scopes the
 * session's permissions.
 */
import { ROLE_INVENTORY_PERMISSIONS, type StockRole } from './inventoryRoleMatrix';

export type { StockRole };

export interface PermissionUser {
  role?: string | null;
  permissions?: ReadonlySet<string> | readonly string[] | Record<string, boolean> | null;
  isAdmin?: boolean;
}
type U = PermissionUser | null | undefined;

const EMPTY: ReadonlySet<string> = new Set();

export function getRole(user: U): string | null {
  return user?.role ? (normalizeRole(String(user.role)) ?? String(user.role).toUpperCase()) : null;
}

function verbs(user: U): ReadonlySet<string> {
  if (!user) return EMPTY;
  const p = user.permissions;
  if (p instanceof Set) return p;
  if (Array.isArray(p)) return new Set(p as readonly string[]);
  const role = getRole(user) as StockRole | null;
  return (role && ROLE_INVENTORY_PERMISSIONS[role]) || EMPTY;
}

const has = (user: U, ...needed: string[]) => {
  const v = verbs(user);
  return needed.every((n) => v.has(n));
};
const hasAny = (user: U, ...needed: string[]) => {
  const v = verbs(user);
  return needed.some((n) => v.has(n));
};
const roleIn = (user: U, roles: readonly string[]) => {
  const r = getRole(user);
  return r !== null && roles.includes(r);
};

const FULL_ACCESS = ['OWNER', 'ORG_ADMIN', 'SITE_MANAGER'] as const;

/** Normalizes legacy/alias role spellings to the NoraStock role names. */
export function normalizeRole(userRole: string | null | undefined, _legacyCanAccessAll?: boolean): StockRole | null {
  if (!userRole) return null;
  const key = userRole.toUpperCase();
  const alias: Record<string, StockRole> = {
    CLINIC_MANAGER: 'SITE_MANAGER', DENTIST: 'PRACTITIONER', DOCTOR: 'PRACTITIONER',
    RECEPTIONIST: 'FRONT_DESK', BILLING: 'FINANCE', ADMIN: 'ORG_ADMIN',
  };
  const mapped = alias[key] ?? key;
  return mapped in ROLE_INVENTORY_PERMISSIONS ? (mapped as StockRole) : null;
}

export function canViewInventory(user: U, _siteId?: string): boolean {
  return has(user, 'inventory.read');
}
export function canViewInventoryLots(user: U): boolean {
  return has(user, 'inventory.expiry.read');
}
export function canScanInventory(user: U): boolean {
  return has(user, 'inventory.scan');
}
export function canViewInventoryCustody(user: U): boolean {
  return hasAny(user, 'inventory.location.read', 'inventory.assigned.read');
}
export function canViewMyCustody(user: U): boolean {
  return has(user, 'inventory.assigned.read');
}
export function canViewWarehouseSelfCustody(user: U): boolean {
  return roleIn(user, ['WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF']);
}
export function canTransferInventoryCustody(user: U): boolean {
  return has(user, 'inventory.transfer.create');
}
export function canInitiateInventoryHandover(user: U): boolean {
  return has(user, 'inventory.handover.create');
}
export function canReceiveCustodyReturn(user: U): boolean {
  return has(user, 'inventory.return.receive');
}
export function canReturnHeldCustody(user: U): boolean {
  return has(user, 'inventory.return.create');
}
export function canCountInventory(user: U): boolean {
  return has(user, 'inventory.count');
}
export function canApproveInventoryCount(user: U): boolean {
  return has(user, 'inventory.count.approve');
}
export function canImportInventoryStock(user: U): boolean {
  return has(user, 'inventory.product.manage');
}
export function canManageInventoryProduct(user: U, _siteId?: string): boolean {
  return has(user, 'inventory.product.manage');
}
export function canManageInventoryUnits(user: U, _siteId?: string): boolean {
  return has(user, 'inventory.product.manage');
}
export function canManageInventoryProcurement(user: U): boolean {
  return has(user, 'inventory.supplier.manage', 'inventory.purchase.manage');
}
export function canManageInventoryLocations(user: U): boolean {
  return has(user, 'inventory.location.manage');
}
export function canViewInventoryCostReports(user: U): boolean {
  return has(user, 'inventory.cost.read');
}
export function canReceiveInventoryBatch(user: U, _siteId?: string): boolean {
  return has(user, 'inventory.receive');
}
export function canViewInventoryUnits(user: U, _siteId?: string): boolean {
  return has(user, 'inventory.read') && !roleIn(user, ['WAREHOUSE_STAFF', 'ASSISTANT', 'VIEWER']);
}
export function canPrintInventoryLabels(user: U): boolean {
  return roleIn(user, [...FULL_ACCESS, 'WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF', 'PRACTITIONER', 'ASSISTANT']);
}

/** Free-hand stock correction (server: adjustment transactions are full-access roles only). */
export function canAdjustInventoryStock(user: U, _siteId?: string): boolean {
  return roleIn(user, FULL_ACCESS);
}
/**
 * Create/administer stock items. With the server-computed verb list this is `inventory.product.manage`; with a bare role
 * (no permission list) only the full-access roles qualify.
 */
export function canManageInventory(user: U): boolean {
  if (user?.permissions instanceof Set || Array.isArray(user?.permissions)) return has(user, 'inventory.product.manage');
  return roleIn(user, FULL_ACCESS);
}
/** Manual IN/OUT movements (server transaction-type matrix). */
export function canRecordInventoryStockIn(user: U, _siteId?: string): boolean {
  return roleIn(user, [...FULL_ACCESS, 'FRONT_DESK', 'WAREHOUSE_MANAGER']);
}
export function canRecordInventoryStockOut(user: U, siteId?: string): boolean {
  return canRecordInventoryStockIn(user, siteId);
}
export function canRecordInventoryTransaction(user: U, siteId?: string): boolean {
  return canRecordInventoryStockIn(user, siteId) || canAdjustInventoryStock(user, siteId);
}

/** Backend `inventory.read` — the overview dashboard. */
export function canViewInventoryDashboard(user: U): boolean {
  return has(user, 'inventory.read');
}

/** Consumption kits: create / edit / deactivate (server: `inventory.product.manage`). */
export function canManageConsumptionKits(user: U): boolean {
  return has(user, 'inventory.product.manage');
}
/** Consume a kit (server: `inventory.consume` — the practitioner/manager verb, not the warehouse roles). */
export function canConsumeKit(user: U): boolean {
  return has(user, 'inventory.consume');
}
/** Release a stock reservation (server: `inventory.adjust`). */
export function canReleaseReservations(user: U): boolean {
  return has(user, 'inventory.adjust');
}
