import type { StockRoleName } from '@norastock/contracts';

export const STOCK_ROLES: readonly StockRoleName[] = [
  'OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF',
  'PRACTITIONER', 'ASSISTANT', 'FRONT_DESK', 'FINANCE', 'VIEWER',
];

/** Mirror of the server's management rank (the server enforces it regardless). */
export const ROLE_RANK: Readonly<Record<StockRoleName, number>> = {
  OWNER: 100, ORG_ADMIN: 90, SITE_MANAGER: 70, WAREHOUSE_MANAGER: 60, FINANCE: 40,
  WAREHOUSE_STAFF: 30, PRACTITIONER: 30, FRONT_DESK: 20, ASSISTANT: 20, VIEWER: 10,
};

export const ORG_WIDE_ROLES: ReadonlySet<StockRoleName> = new Set<StockRoleName>(['OWNER', 'ORG_ADMIN']);

export function canGrantRole(actor: StockRoleName | null | undefined, target: StockRoleName): boolean {
  if (!actor) return false;
  if (actor === 'OWNER') return true;
  return actor === 'ORG_ADMIN' && ROLE_RANK[actor] > ROLE_RANK[target];
}

/** Roles the actor may assign (ORG_ADMIN cannot grant OWNER / ORG_ADMIN). */
export function grantableRoles(actor: StockRoleName | null | undefined): StockRoleName[] {
  return STOCK_ROLES.filter((r) => canGrantRole(actor, r));
}

/** Whether the actor may modify/remove a member currently holding `target` (never federated ones). */
export function canManageMember(actor: StockRoleName | null | undefined, target: StockRoleName, federated: boolean): boolean {
  if (federated) return false;
  return canGrantRole(actor, target);
}

export const INDUSTRIES = ['GENERIC', 'HEALTHCARE', 'DENTAL', 'LABORATORY', 'BEAUTY', 'TECHNICAL_SERVICE', 'RETAIL', 'WAREHOUSE'] as const;
export const LOCALES = ['tr', 'en', 'fr', 'de'] as const;
