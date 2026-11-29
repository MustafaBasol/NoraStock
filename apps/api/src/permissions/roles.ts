import type { StockRole as PrismaStockRole } from '@prisma/client';

export type StockRole = PrismaStockRole;

export const STOCK_ROLES = [
  'OWNER',
  'ORG_ADMIN',
  'SITE_MANAGER',
  'WAREHOUSE_MANAGER',
  'WAREHOUSE_STAFF',
  'PRACTITIONER',
  'ASSISTANT',
  'FRONT_DESK',
  'FINANCE',
  'VIEWER',
] as const satisfies readonly StockRole[];

/** Roles whose membership applies to every site of the organization. */
export const ORG_WIDE_ROLES: ReadonlySet<StockRole> = new Set<StockRole>(['OWNER', 'ORG_ADMIN']);

/** Roles allowed to administer organization settings, members and sites. */
export const ORG_ADMIN_ROLES: ReadonlySet<StockRole> = new Set<StockRole>(['OWNER', 'ORG_ADMIN']);

/**
 * Management rank: a member may only grant/modify roles strictly below their
 * own rank (OWNER may grant ORG_ADMIN; nobody but OWNER may grant OWNER).
 */
export const ROLE_RANK: Readonly<Record<StockRole, number>> = Object.freeze({
  OWNER: 100,
  ORG_ADMIN: 90,
  SITE_MANAGER: 70,
  WAREHOUSE_MANAGER: 60,
  FINANCE: 40,
  WAREHOUSE_STAFF: 30,
  PRACTITIONER: 30,
  FRONT_DESK: 20,
  ASSISTANT: 20,
  VIEWER: 10,
});

export function canGrantRole(actor: StockRole, target: StockRole): boolean {
  if (actor === 'OWNER') return true;
  return ROLE_RANK[actor] > ROLE_RANK[target] && ORG_ADMIN_ROLES.has(actor);
}

export function isStockRole(value: unknown): value is StockRole {
  return typeof value === 'string' && (STOCK_ROLES as readonly string[]).includes(value);
}

/**
 * NoraMedi canonical role → NoraStock role. Used ONLY by the NoraMedi
 * integration, applied to a role asserted in a signature-verified assertion.
 * Unknown roles map to null (no access) — never to a default.
 */
export const NORAMEDI_ROLE_MAP: Readonly<Record<string, StockRole>> = Object.freeze({
  OWNER: 'OWNER',
  ORG_ADMIN: 'ORG_ADMIN',
  CLINIC_MANAGER: 'SITE_MANAGER',
  WAREHOUSE_MANAGER: 'WAREHOUSE_MANAGER',
  WAREHOUSE_STAFF: 'WAREHOUSE_STAFF',
  DENTIST: 'PRACTITIONER',
  ASSISTANT: 'ASSISTANT',
  RECEPTIONIST: 'FRONT_DESK',
  BILLING: 'FINANCE',
});

export function mapNoraMediRole(role: string): StockRole | null {
  return Object.prototype.hasOwnProperty.call(NORAMEDI_ROLE_MAP, role) ? NORAMEDI_ROLE_MAP[role]! : null;
}
