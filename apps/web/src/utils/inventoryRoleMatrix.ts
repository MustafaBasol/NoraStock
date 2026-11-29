/**
 * Role -> inventory permission projection, mirroring the server matrix
 * (apps/api/src/permissions/inventoryPermissions.ts). Used ONLY as a fallback
 * when a session user carries no explicit `permissions` list (tests, previews).
 * In the running app the server-computed per-site permissions from
 * `GET /organizations/:id/context` are authoritative; hiding UI is a UX
 * affordance, never the access control.
 */
export type StockRole =
  | 'OWNER' | 'ORG_ADMIN' | 'SITE_MANAGER' | 'WAREHOUSE_MANAGER' | 'WAREHOUSE_STAFF'
  | 'PRACTITIONER' | 'ASSISTANT' | 'FRONT_DESK' | 'FINANCE' | 'VIEWER';

const STAFF = [
  'inventory.read', 'inventory.scan', 'inventory.receive', 'inventory.transfer.create', 'inventory.transfer.receive',
  'inventory.return.receive', 'inventory.return.create', 'inventory.handover.create', 'inventory.count',
  'inventory.location.read', 'inventory.expiry.read', 'inventory.movement.read', 'inventory.loss.write',
];
const MANAGER = [
  ...STAFF, 'inventory.product.manage', 'inventory.adjust', 'inventory.loss.approve', 'inventory.expiry.override',
  'inventory.report.read', 'inventory.count.approve', 'inventory.supplier.manage', 'inventory.purchase.manage',
  'inventory.cost.read', 'inventory.location.manage',
];
const FULL = [
  ...MANAGER, 'inventory.assigned.read', 'inventory.handover.receive', 'inventory.return.transport', 'inventory.consume',
];

export const ROLE_INVENTORY_PERMISSIONS: Readonly<Record<StockRole, ReadonlySet<string>>> = {
  OWNER: new Set(FULL),
  ORG_ADMIN: new Set(FULL),
  SITE_MANAGER: new Set(FULL),
  WAREHOUSE_MANAGER: new Set(MANAGER),
  WAREHOUSE_STAFF: new Set(STAFF),
  PRACTITIONER: new Set([
    'inventory.read', 'inventory.scan', 'inventory.assigned.read', 'inventory.handover.receive', 'inventory.consume',
    'inventory.return.create', 'inventory.location.read', 'inventory.expiry.read', 'inventory.movement.read',
  ]),
  ASSISTANT: new Set([
    'inventory.read', 'inventory.assigned.read', 'inventory.scan', 'inventory.handover.receive',
    'inventory.handover.create', 'inventory.return.transport', 'inventory.location.read',
  ]),
  FRONT_DESK: new Set(['inventory.read', 'inventory.movement.read', 'inventory.scan', 'inventory.receive']),
  FINANCE: new Set(['inventory.read', 'inventory.movement.read', 'inventory.cost.read', 'inventory.report.read']),
  VIEWER: new Set(['inventory.read', 'inventory.location.read', 'inventory.expiry.read', 'inventory.movement.read']),
};
