/* Ported from NoraMedi server/src/utils/inventoryPermissions.ts @35fe2b53 with
 * neutral role names (CLINIC_MANAGER→SITE_MANAGER, DENTIST→PRACTITIONER,
 * RECEPTIONIST→FRONT_DESK, BILLING→FINANCE) and the NoraStock-only VIEWER.
 * Permission sets are unchanged; test/permissions/inventoryPermissionMatrix.test.ts
 * asserts every allow and deny. 'patient linkage' is 'subject linkage'. */
/**
 * inventoryPermissions.ts — EPIC-05 inventory permission matrix.
 *
 * NoraMedi's RBAC is role-based: authorize(['OWNER', ...]) against a canonical
 * role from utils/roles.ts. This file does NOT introduce a parallel
 * authorization system — it is a role-to-permission projection layered on the
 * SAME canonical roles, because the inventory module needs finer verbs than a
 * role list can express (a warehouse user may receive stock but must never
 * consume it on a practitioner's behalf; a dentist may consume but only from
 * their own custody).
 *
 * Permissions are derived from the role, never stored per user. There is no
 * per-user grant table, so there is no way for a permission to be granted out
 * of band, and the matrix below is the complete, auditable answer to "what can
 * this role do to inventory".
 *
 * The matrix is normative from ClickUp US-05.5; the deny lists there are
 * requirements, not defaults. tests/inventoryPermissionMatrix.test.ts asserts
 * every allow AND every explicit deny, so widening a role silently is not
 * possible.
 */

import type { StockRole as CanonicalRole } from './roles.js';

export const INVENTORY_PERMISSIONS = [
  // Read surfaces
  'inventory.read',
  'inventory.location.read',
  'inventory.expiry.read',
  // EPIC-05-INV-WAREHOUSE-001 — administer the clinic's physical warehouse/
  // location master data (create, rename, activate/deactivate, change
  // default). Deliberately separate from inventory.location.read (which
  // this file's pre-existing custody-visibility routes already grant
  // broadly, including to ASSISTANT and DENTIST): being able to SEE where
  // stock is must never imply being able to reconfigure the clinic's
  // physical location list. See ROLE_INVENTORY_PERMISSIONS below — held
  // only by WAREHOUSE_MANAGER and the full-access roles.
  'inventory.location.manage',
  'inventory.movement.read',
  'inventory.assigned.read',
  'inventory.report.read',
  'inventory.cost.read',
  // Scanning
  'inventory.scan',
  // Warehouse operations
  'inventory.receive',
  'inventory.transfer.create',
  'inventory.transfer.receive',
  'inventory.return.receive',
  'inventory.count',
  // Custody chain
  'inventory.handover.create',
  'inventory.handover.receive',
  'inventory.return.create',
  'inventory.return.transport',
  'inventory.consume',
  // Privileged / approval
  'inventory.adjust',
  'inventory.count.approve',
  'inventory.loss.write',
  'inventory.loss.approve',
  'inventory.expiry.override',
  'inventory.product.manage',
  // Procurement
  'inventory.supplier.manage',
  'inventory.purchase.manage',
] as const;

export type InventoryPermission = (typeof INVENTORY_PERMISSIONS)[number];

function set(...permissions: InventoryPermission[]): ReadonlySet<InventoryPermission> {
  return Object.freeze(new Set(permissions)) as ReadonlySet<InventoryPermission>;
}

/**
 * WAREHOUSE_STAFF — Depo Görevlisi.
 *
 * The US-05.5 baseline allow list, plus two verbs added by
 * EPIC-05-UX-CONV-001's custody-chain operational-flow correction (see that
 * task's evidence doc §"WAREHOUSE_STAFF permission change" for the full
 * rationale — summarized here since this is the normative matrix):
 *
 * - `inventory.handover.create`: the static US-05.5 matrix modeled
 *   WAREHOUSE_STAFF as purely a warehouse-to-staff assigner, never
 *   contemplating that it could ALSO legitimately end up holding STAFF
 *   custody itself (assertCustodianInClinic has no role check, so a transfer
 *   or a holder-to-staff transfer can already name a WAREHOUSE_STAFF user as
 *   `toCustodianUserId`). Once holding custody, the documented operational
 *   chain (WAREHOUSE -> STAFF -> PRACTITIONER) requires SOMEONE to initiate
 *   the STAFF -> PRACTITIONER handover leg; without this verb that leg was
 *   unreachable for the role that most commonly performs it.
 * - `inventory.return.create`: for the same reason — a WAREHOUSE_STAFF
 *   holder who no longer needs their held custody has no verb to give it
 *   back to the warehouse pool (TRANSFER's only destination is a person, not
 *   WAREHOUSE) without this. Held custody with no way back to the warehouse
 *   is an operational dead end this task's own goal ("make the custody
 *   chain operationally coherent") explicitly requires closing.
 *
 * Still, by requirement, absent: consume (cannot mark stock used on a
 * practitioner's behalf), adjust (no free-hand stock correction),
 * expiry.override, loss.approve, product.manage, assigned.read (see
 * custodyService.ts#listAssignedCustodyRecordsForRecipient for the
 * ownership-scoped alternative this role uses instead), handover.receive (no
 * evidence this role should ever be a handover TARGET), and everything
 * financial. It also holds no permission outside this module — the
 * canonical role is absent from every existing authorize() list, so
 * patients, treatment plans, payments and clinic settings are closed to it
 * by construction rather than by an explicit deny.
 */
const WAREHOUSE_STAFF_PERMISSIONS = set(
  'inventory.read',
  'inventory.scan',
  'inventory.receive',
  'inventory.transfer.create',
  'inventory.transfer.receive',
  'inventory.return.receive',
  'inventory.return.create',
  'inventory.handover.create',
  'inventory.count',
  'inventory.location.read',
  'inventory.expiry.read',
  'inventory.movement.read',
  // Reporting a loss is not the same as approving one: staff may flag a parcel
  // as lost/damaged into the approval queue (loss.write), but only a manager
  // can finalize it (loss.approve). US-05.5: "tek başına kayıp/fire
  // kesinleştiremez; onay akışına gönderebilir".
  'inventory.loss.write',
);

/**
 * WAREHOUSE_MANAGER — Depo Sorumlusu. Staff plus the approval and
 * configuration verbs. Every privileged verb here is audited at the call site.
 */
const WAREHOUSE_MANAGER_PERMISSIONS = set(
  ...WAREHOUSE_STAFF_PERMISSIONS,
  'inventory.product.manage',
  'inventory.adjust',
  'inventory.loss.approve',
  'inventory.expiry.override',
  'inventory.report.read',
  'inventory.count.approve',
  'inventory.supplier.manage',
  'inventory.purchase.manage',
  'inventory.cost.read',
  // EPIC-05-INV-WAREHOUSE-001 — configuring the clinic's physical location
  // list is a manager-level setup task, not a day-to-day staff action.
  'inventory.location.manage',
);

/**
 * DENTIST — the consuming end of the custody chain. Sees what is in their own
 * custody, accepts a handover, consumes it against a patient/procedure, and
 * returns what they did not use. Cannot receive into the warehouse, cannot
 * adjust, cannot override an expiry.
 */
const PRACTITIONER_PERMISSIONS = set(
  'inventory.read',
  'inventory.scan',
  'inventory.assigned.read',
  'inventory.handover.receive',
  'inventory.consume',
  'inventory.return.create',
  'inventory.location.read',
  'inventory.expiry.read',
  'inventory.movement.read',
);

/**
 * ASSISTANT — the transport/courier role today. US-05.5 allows either adding
 * these verbs to a suitable existing clinic role or defining INVENTORY_COURIER
 * later; ASSISTANT is the existing role whose job this is, and the permission
 * set is exactly the courier minimum from that task. Operations are further
 * restricted to parcels the user actually holds by the custody state machine.
 *
 * `inventory.read` was added by EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section B):
 * production observed ASSISTANT landing on the stock/inventory area with an
 * empty tab because the courier-minimum matrix never granted general clinic
 * inventory visibility, only `assigned.read` (their own custody). The
 * required behaviour is clinic-scoped READ-ONLY visibility, not custody
 * visibility — this permission grants exactly that read surface and nothing
 * more: it does not appear in `INVENTORY_TRANSACTION_TYPE_ROLES`, no
 * mutation route's authorize() list includes ASSISTANT, and
 * `hasInventoryPermission('ASSISTANT', 'inventory.cost.read')` stays false
 * (see `mayViewPatientLinkage` and `projectInventoryCost` below), so
 * financial fields keep being stripped from whatever this permission now
 * lets ASSISTANT read.
 */
const ASSISTANT_PERMISSIONS = set(
  'inventory.read',
  'inventory.assigned.read',
  'inventory.scan',
  'inventory.handover.receive',
  'inventory.handover.create',
  'inventory.return.transport',
  'inventory.location.read',
);

/** Full module access for clinic and organization management roles. */
const FULL_PERMISSIONS = set(...INVENTORY_PERMISSIONS);

/**
 * RECEPTIONIST / BILLING keep only what they can already do today. This epic
 * must not widen a role that was not asking to be widened: receptionists can
 * currently list stock and record stock movements, and billing can read stock
 * for cost purposes. Neither gains custody or approval verbs.
 */
const FRONT_DESK_PERMISSIONS = set(
  'inventory.read',
  'inventory.movement.read',
  'inventory.scan',
  'inventory.receive',
);

const FINANCE_PERMISSIONS = set(
  'inventory.read',
  'inventory.movement.read',
  'inventory.cost.read',
  'inventory.report.read',
);

/**
 * VIEWER — NoraStock-only read-only role (no NoraMedi equivalent). Sees the
 * catalogue, locations, expiry and movement history; never costs, reports,
 * or any mutation.
 */
const VIEWER_PERMISSIONS = set(
  'inventory.read',
  'inventory.location.read',
  'inventory.expiry.read',
  'inventory.movement.read',
);

export const ROLE_INVENTORY_PERMISSIONS: Readonly<
  Record<CanonicalRole, ReadonlySet<InventoryPermission>>
> = Object.freeze({
  OWNER: FULL_PERMISSIONS,
  ORG_ADMIN: FULL_PERMISSIONS,
  SITE_MANAGER: FULL_PERMISSIONS,
  WAREHOUSE_MANAGER: WAREHOUSE_MANAGER_PERMISSIONS,
  WAREHOUSE_STAFF: WAREHOUSE_STAFF_PERMISSIONS,
  PRACTITIONER: PRACTITIONER_PERMISSIONS,
  FRONT_DESK: FRONT_DESK_PERMISSIONS,
  FINANCE: FINANCE_PERMISSIONS,
  ASSISTANT: ASSISTANT_PERMISSIONS,
  VIEWER: VIEWER_PERMISSIONS,
});

export function hasInventoryPermission(
  role: CanonicalRole,
  permission: InventoryPermission,
): boolean {
  return ROLE_INVENTORY_PERMISSIONS[role]?.has(permission) === true;
}

export function inventoryPermissionsForRole(
  role: CanonicalRole,
): ReadonlySet<InventoryPermission> {
  return ROLE_INVENTORY_PERMISSIONS[role] ?? set();
}

/**
 * EPIC-05-TRACE-UNIT-001-R6-R2 — which manual movement TYPES a role may
 * record through `POST /inventory/:id/transactions`. Controller-frozen
 * matrix, checked against the actor's per-clinic EFFECTIVE role exactly the
 * way the R6 labeled-unit terminal permission already is.
 *
 * Deliberately NOT derived from `inventory.adjust` in ROLE_INVENTORY_PERMISSIONS
 * above: that permission guards a DIFFERENT decision (an isOverride
 * custody-state-machine transition, and the R6 negative-Düzeltme LABELED-unit
 * terminal — custodyStateMachine.ts, manualStockOutReconciliation.ts) which
 * WAREHOUSE_MANAGER legitimately holds. Reusing it here would silently open
 * this route's Düzeltme (absolute-target stock correction) verb to
 * WAREHOUSE_MANAGER, which the controller explicitly forbids — hence a
 * separate, route-specific matrix.
 *
 * Not exported: `canRecordInventoryTransactionType()` below is the only
 * intended external surface — callers/tests must go through it rather than
 * depending on (or mutating) this Set structure directly.
 */
const INVENTORY_TRANSACTION_TYPE_ROLES: Readonly<
  Record<'in' | 'out' | 'adjustment', ReadonlySet<CanonicalRole>>
> = Object.freeze({
  in: new Set<CanonicalRole>(['OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'FRONT_DESK', 'WAREHOUSE_MANAGER']),
  out: new Set<CanonicalRole>(['OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'FRONT_DESK', 'WAREHOUSE_MANAGER']),
  adjustment: new Set<CanonicalRole>(['OWNER', 'ORG_ADMIN', 'SITE_MANAGER']),
});

export function canRecordInventoryTransactionType(
  role: CanonicalRole,
  type: 'in' | 'out' | 'adjustment',
): boolean {
  return INVENTORY_TRANSACTION_TYPE_ROLES[type]?.has(role) === true;
}

/**
 * Roles that must never be shown patient identity through an inventory
 * surface. A warehouse user links a consumption to a procedure by scanning,
 * never by browsing patients — US-05.5: "Depo görevlisi görevini tamamlamak
 * için gereken minimum hasta bilgisinden fazlasını görememeli".
 */
export function mayViewSubjectLinkage(role: CanonicalRole): boolean {
  return role !== 'WAREHOUSE_STAFF' && role !== 'WAREHOUSE_MANAGER' && role !== 'ASSISTANT' && role !== 'VIEWER';
}

/**
 * Financial fields present on InventoryItem/InventoryTransaction rows.
 * `unitCost` is the only one either model has (prisma/schema.prisma) — kept
 * as a list, not a single field name, so a future cost-bearing column is one
 * addition here rather than a new projection function.
 */
const INVENTORY_COST_FIELDS = ['unitCost'] as const;

/**
 * Strips financial fields from a plain InventoryItem/InventoryTransaction row
 * for a role lacking `inventory.cost.read` — e.g. WAREHOUSE_STAFF may see
 * quantities, locations, and movement history but never acquisition/
 * consumption cost (EPIC-05-RBAC-002 R3: the legacy `routes/inventory.ts`
 * read surfaces spread whole rows onto the wire, which leaked `unitCost` to
 * a role that never held `inventory.cost.read`). Byte-for-byte pass-through
 * (same reference) for a role that DOES hold the permission — e.g.
 * WAREHOUSE_MANAGER — so callers can apply it unconditionally without
 * special-casing which roles are allowed.
 */
export function projectInventoryCost<T extends Record<string, unknown>>(
  row: T,
  role: CanonicalRole,
): T {
  if (hasInventoryPermission(role, 'inventory.cost.read')) return row;
  const projected: Record<string, unknown> = { ...row };
  for (const field of INVENTORY_COST_FIELDS) {
    delete projected[field];
  }
  return projected as T;
}

/**
 * SEC (staging finding, NoraMedi M4 parity) — permission-based field projection for custody READ responses.
 *
 * Custody reads embed lot data (flat `expiryDate`/`isExpired` on summary/label/out-source rows, nested `batch: { expiryDate }` on
 * records and history). NoraMedi's M4 hotfix rule: a caller without `inventory.expiry.read` must not receive
 * expiryDate/manufactureDate/isExpired/isExpiringSoon, and without `inventory.cost.read` no unitCost. The caller's permission set is
 * the per-site set resolved from the effective (possibly federated) role, so user sessions and federated/service sessions acting for
 * a NoraMedi user are treated identically.
 *
 * Walks arrays and plain objects only (Date and other class instances are left untouched) and removes the keys at every depth, so a
 * nested `batch` object is projected as well as flat rows. Byte-for-byte pass-through (same reference) when both permissions are held.
 */
const CUSTODY_COST_FIELDS = new Set<string>(['unitCost']);
const CUSTODY_EXPIRY_FIELDS = new Set<string>(['expiryDate', 'manufactureDate', 'isExpired', 'isExpiringSoon']);

export function projectCustodyBatchFields<T>(value: T, permissions: ReadonlySet<InventoryPermission>): T {
  const canCost = permissions.has('inventory.cost.read');
  const canExpiry = permissions.has('inventory.expiry.read');
  if (canCost && canExpiry) return value;
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === 'object') {
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) return v;
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (!canCost && CUSTODY_COST_FIELDS.has(k)) continue;
        if (!canExpiry && CUSTODY_EXPIRY_FIELDS.has(k)) continue;
        out[k] = walk(val);
      }
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

/** Back-compat alias for ported code. */
export const mayViewPatientLinkage = mayViewSubjectLinkage;
