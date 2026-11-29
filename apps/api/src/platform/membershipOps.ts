/** Membership / SiteAccess writes shared by members.ts and invitations.ts. */
import type { StockRole } from '@prisma/client';
import type { Tx } from '../db.js';
import { badRequest, forbidden } from '../http/errors.js';
import { canGrantRole, ORG_WIDE_ROLES } from '../permissions/roles.js';

export type SiteGrant = { siteId: string; role?: StockRole };

export function isOrgWideRole(role: StockRole): boolean {
  return ORG_WIDE_ROLES.has(role);
}

/** Every referenced site must belong to the organization. */
export async function assertSitesInOrganization(tx: Tx, organizationId: string, siteIds: readonly string[]): Promise<void> {
  const unique = [...new Set(siteIds)];
  if (unique.length === 0) return;
  const count = await tx.site.count({ where: { organizationId, id: { in: unique } } });
  if (count !== unique.length) throw badRequest('SITE_NOT_IN_ORGANIZATION', 'One or more sites do not belong to this organization');
}

/** Per-site roles may never be org-wide roles and must be grantable by the actor. */
export function assertGrantableSiteRoles(actor: StockRole, defaultRole: StockRole, sites: readonly SiteGrant[]): void {
  for (const s of sites) {
    const r = s.role ?? defaultRole;
    if (isOrgWideRole(r)) throw badRequest('SITE_ROLE_NOT_ALLOWED', 'OWNER/ORG_ADMIN apply to the whole organization, not to a single site');
    if (!canGrantRole(actor, r)) throw forbidden('ROLE_NOT_GRANTABLE', 'You cannot grant this role');
  }
}

/** Serialise membership-changing operations of one organization (last-owner invariant). */
export async function lockOrganization(tx: Tx, organizationId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${organizationId} FOR UPDATE`;
}

/** Replace the SiteAccess rows of a membership. */
export async function replaceSiteAccess(
  tx: Tx,
  m: { id: string; organizationId: string; userId: string },
  defaultRole: StockRole,
  sites: readonly SiteGrant[],
): Promise<void> {
  await tx.siteAccess.deleteMany({ where: { membershipId: m.id } });
  const seen = new Set<string>();
  for (const s of sites) {
    if (seen.has(s.siteId)) continue;
    seen.add(s.siteId);
    await tx.siteAccess.create({
      data: { membershipId: m.id, organizationId: m.organizationId, siteId: s.siteId, userId: m.userId, role: s.role ?? defaultRole },
    });
  }
}
