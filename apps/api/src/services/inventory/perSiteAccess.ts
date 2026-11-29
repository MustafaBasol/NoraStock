// Ported from NoraMedi server/src/services/inventory/perClinicAccess.ts @35fe2b53 — clinic scope → organization/site scope resolved
// from Membership/SiteAccess via tenancy/context.accessibleSites (same decision: per-site EFFECTIVE role, permitted subset only).
/**
 * perSiteAccess.ts — the entitlement-aware, PER-SITE effective-role resolution
 * behind org-wide ("all sites") inventory collection reads and the central
 * report export, so the SAME decision runs for every site instead of resolving
 * one role and applying it to every row.
 *
 * Given an organization (and optionally a requested subset of site ids) it
 * returns the concrete candidate site ids the caller can reach, the caller's
 * EFFECTIVE role in each one (a site-level SiteAccess role can differ per
 * site), and the subset whose role holds `permission`. A site whose role does
 * not hold it is simply absent from `permittedSiteIds` — the caller must never
 * read rows from, count, or name it. Sites outside the caller's access (or
 * another organization's ids) never become candidates.
 */

import { accessibleSites } from '../../tenancy/context.js';
import { hasFeature } from '../../entitlements/entitlements.js';
import { hasInventoryPermission, type InventoryPermission } from '../../permissions/inventoryPermissions.js';
import type { AuthPrincipal } from '../../auth/types.js';
import type { StockRole } from '../../permissions/roles.js';

export interface PerSiteInventoryAccess {
  candidateSiteIds: string[];
  roleBySite: Map<string, StockRole | null>;
  permittedSiteIds: string[];
}

export interface SiteScope {
  organizationId: string;
  /** Optional narrowing; ids the caller cannot reach are silently dropped. */
  siteIds?: readonly string[] | null;
}

export async function resolvePerSiteInventoryAccess(
  siteScope: SiteScope,
  user: AuthPrincipal,
  permission: InventoryPermission,
): Promise<PerSiteInventoryAccess> {
  // Entitlement-free in NoraMedi's legacy path; here the core `inventory` feature is the floor.
  if (!(await hasFeature(siteScope.organizationId, 'inventory'))) {
    return { candidateSiteIds: [], roleBySite: new Map(), permittedSiteIds: [] };
  }
  const requested = siteScope.siteIds && siteScope.siteIds.length > 0 ? new Set(siteScope.siteIds) : null;
  const reachable = (await accessibleSites(user, siteScope.organizationId)).filter((s) => s.isActive && (!requested || requested.has(s.siteId)));
  const candidateSiteIds = reachable.map((s) => s.siteId);
  const roleBySite = new Map<string, StockRole | null>(reachable.map((s) => [s.siteId, s.role]));
  const permittedSiteIds = candidateSiteIds.filter((id) => {
    const role = roleBySite.get(id);
    return role != null && hasInventoryPermission(role, permission);
  });
  return { candidateSiteIds, roleBySite, permittedSiteIds };
}
