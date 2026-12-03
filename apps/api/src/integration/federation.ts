/**
 * Federated identity resolution: a verified user assertion → local user,
 * membership, site access and INTEGRATION entitlements.
 *
 * Rules:
 *  - The tenant is resolved ONLY through IntegrationTenantLink bound to the
 *    verified issuer; sites ONLY through IntegrationSiteLink of that tenant
 *    link. Claimed org/site ids never reach a query on their own.
 *  - Users are matched ONLY by ExternalIdentity(integration, sub) — never by
 *    the (unverified) email claim — so a native user can never be hijacked or
 *    modified through an assertion. The synthetic email is non-routable and
 *    the user has no password, so it cannot log in natively.
 *  - Access is exactly what the assertion says (mapped through the fixed role
 *    table): unknown roles → no access; site-level OWNER/ORG_ADMIN are not
 *    honoured (org-wide roles come only from `orgRole`); SiteAccess rows of
 *    LINKED sites that are no longer asserted are removed. Memberships and
 *    SiteAccess on sites not linked to this integration are never touched.
 */
import type { IntegrationClient, IntegrationTenantLink, Prisma, StockRole } from '@prisma/client';
import type { UserAssertionClaims } from '@norastock/contracts';
import prisma, { type Tx } from '../db.js';
import { sha256 } from '../lib/crypto.js';
import { forbidden } from '../http/errors.js';
import { mapNoraMediRole, ORG_WIDE_ROLES, ROLE_RANK } from '../permissions/roles.js';
import { writeAuditLogInTx } from '../audit/auditLog.js';
import { INTEGRATION_PLAN_CODE, upsertIntegrationEntitlements } from './provisioning.js';
import { verifyUserAssertion } from './assertions.js';
import { reactivateIfSuspendedByIntegration } from './linkLifecycle.js';
import { isSubjectDisabledByRef, suspendedSiteIds } from './remoteState.js';

export type FederatedResolution = {
  client: IntegrationClient;
  userId: string;
  organizationId: string;
  siteId: string | null;
  tenantLinkId: string;
  /** kid of the key that signed the verified assertion. */
  kid: string;
};

export function syntheticEmail(issuer: string, subject: string, integrationId: string): string {
  return `${sha256(`${issuer}|${subject}`).slice(0, 24)}@${integrationId.slice(0, 8)}.federated.invalid`;
}

/** Tenant link for an active integration; unknown → 403 TENANT_NOT_LINKED, suspended → 403 TENANT_SUSPENDED. */
export async function resolveActiveTenantLink(integrationId: string, externalOrganizationId: string): Promise<IntegrationTenantLink> {
  const link = await prisma.integrationTenantLink.findUnique({
    where: { integrationId_externalOrganizationId: { integrationId, externalOrganizationId } },
  });
  if (!link) throw forbidden('TENANT_NOT_LINKED', 'Organization is not linked to this integration');
  if (link.status !== 'ACTIVE') throw forbidden('TENANT_SUSPENDED', 'The integration link for this organization is suspended');
  return link;
}

async function ensureUser(tx: Tx, client: IntegrationClient, claims: UserAssertionClaims, organizationId: string) {
  const identity = await tx.externalIdentity.findUnique({
    where: { integrationId_externalSubject: { integrationId: client.id, externalSubject: claims.sub } },
    include: { user: true },
  });
  if (identity) {
    if (!identity.user.isActive) throw forbidden('USER_DISABLED', 'User is disabled');
    const user = await tx.user.update({
      where: { id: identity.userId },
      data: { name: claims.name, ...(claims.locale ? { locale: claims.locale } : {}), lastLoginAt: new Date() },
    });
    await tx.externalIdentity.update({ where: { id: identity.id }, data: { lastSeenAt: new Date(), organizationId } });
    return user;
  }
  // UX-PARITY BFF: a NoraMedi-federated user keeps the id of the integrated product's user whenever that id is free (the migration importer does
  // the same), so holders / performedBy / createdBy ids of NoraStock answers ARE the NoraMedi user ids and the BFF needs no id translation.
  // Only a well-formed subject is used, and only when no user (native or federated) already owns that id: it can never take over a user.
  // Restricted to NORAMEDI-kind clients: a partner integration can never pre-claim user ids.
  const preferredId = client.kind === 'NORAMEDI' && /^[A-Za-z0-9_-]{8,64}$/.test(claims.sub) && !(await tx.user.findUnique({ where: { id: claims.sub }, select: { id: true } })) ? claims.sub : undefined;
  const user = await tx.user.create({
    data: {
      ...(preferredId ? { id: preferredId } : {}),
      email: syntheticEmail(client.issuer, claims.sub, client.id),
      passwordHash: null,
      name: claims.name,
      locale: claims.locale ?? 'tr',
      lastLoginAt: new Date(),
    },
  });
  await tx.externalIdentity.create({ data: { integrationId: client.id, externalSubject: claims.sub, userId: user.id, organizationId } });
  return user;
}

async function syncMembership(tx: Tx, link: IntegrationTenantLink, userId: string, claims: UserAssertionClaims) {
  const mappedOrgRole = claims.orgRole ? mapNoraMediRole(claims.orgRole) : null;
  const orgWide = mappedOrgRole !== null && ORG_WIDE_ROLES.has(mappedOrgRole);

  const existing = await tx.membership.findUnique({ where: { organizationId_userId: { organizationId: link.organizationId, userId } } });
  // The tenant link is ACTIVE here (resolveActiveTenantLink). A membership disabled BY a suspension of this link is
  // reactivated (audited); one disabled by an administrator / removal stays disabled.
  if (existing && existing.status !== 'ACTIVE' && !(await reactivateIfSuspendedByIntegration(tx, existing, link.integrationId))) {
    throw forbidden('MEMBERSHIP_DISABLED', 'Membership is disabled');
  }
  const role: StockRole = orgWide ? mappedOrgRole! : 'VIEWER';
  const membership = existing
    ? await tx.membership.update({ where: { id: existing.id }, data: { role, allSites: orgWide } })
    : await tx.membership.create({ data: { organizationId: link.organizationId, userId, role, allSites: orgWide } });

  const siteLinks = await tx.integrationSiteLink.findMany({ where: { tenantLinkId: link.id } });
  const siteByExternal = new Map(siteLinks.map((l) => [l.externalSiteId, l.siteId]));
  const linkedSiteIds = siteLinks.map((l) => l.siteId);

  // Desired per-site roles (highest asserted role wins; unknown roles and org-wide roles at site level are ignored).
  const desired = new Map<string, StockRole>();
  if (!orgWide) {
    for (const sr of claims.siteRoles) {
      const siteId = siteByExternal.get(sr.site);
      const mapped = mapNoraMediRole(sr.role);
      if (!siteId || !mapped || ORG_WIDE_ROLES.has(mapped)) continue;
      const cur = desired.get(siteId);
      if (!cur || ROLE_RANK[mapped] > ROLE_RANK[cur]) desired.set(siteId, mapped);
    }
    await tx.siteAccess.deleteMany({
      where: { membershipId: membership.id, siteId: { in: linkedSiteIds.filter((id) => !desired.has(id)) } },
    });
    for (const [siteId, siteRole] of desired) {
      await tx.siteAccess.upsert({
        where: { membershipId_siteId: { membershipId: membership.id, siteId } },
        create: { membershipId: membership.id, organizationId: link.organizationId, siteId, userId, role: siteRole },
        update: { role: siteRole },
      });
    }
  }
  return { orgWide, desired, siteByExternal };
}

/**
 * Asserted entitlements are honoured ONLY from a NORAMEDI integration and ONLY for organizations NoraMedi provisioned
 * (subscription planCode 'noramedi'). For a natively created organization that was linked afterwards, entitlements are
 * owned by its native subscription/plan: no row is written, so an assertion can neither grant nor revoke (an
 * `enabled=false` row would silently override the plan defaults).
 */
export async function syncEntitlementsFromClaims(tx: Tx, client: Pick<IntegrationClient, 'kind'>, organizationId: string, claims: UserAssertionClaims): Promise<void> {
  if (client.kind !== 'NORAMEDI') return;
  const sub = await tx.organizationSubscription.findUnique({ where: { organizationId }, select: { planCode: true } });
  if (sub?.planCode !== INTEGRATION_PLAN_CODE) return;
  const pro = claims.entitlements?.inventoryPro ?? false;
  const procurement = claims.entitlements?.procurement ?? pro;
  await upsertIntegrationEntitlements(tx, organizationId, {
    inventory: true,
    'integration.noramedi': true,
    'inventory.pro': pro,
    procurement,
  });
}

/** Verify the assertion and (re)provision user/membership/entitlements. Audits every exchange. */
export async function authenticateAssertion(token: string, action: 'integration.token.exchange' | 'integration.launch'): Promise<FederatedResolution> {
  const { client, claims, kid } = await verifyUserAssertion(token);
  const link = await resolveActiveTenantLink(client.id, claims.org);
  const org = await prisma.organization.findUnique({ where: { id: link.organizationId } });
  if (!org || org.status === 'CLOSED') throw forbidden('ORGANIZATION_CLOSED', 'Organization is closed');
  // NoraMedi-managed subject state (contract 1.4.0): refused BEFORE ensureUser / syncMembership write anything.
  if (await isSubjectDisabledByRef(client.id, claims.sub)) throw forbidden('USER_DISABLED', 'User is disabled');

  const result = await prisma.$transaction(async (tx) => {
    const user = await ensureUser(tx, client, claims, link.organizationId);
    const m = await syncMembership(tx, link, user.id, claims);
    await syncEntitlementsFromClaims(tx, client, link.organizationId, claims);

    let siteId: string | null = null;
    if (claims.site) {
      const candidate = m.siteByExternal.get(claims.site) ?? null;
      // A site NoraMedi suspended is never selected (siteId null); the exchange itself still works for the user's other sites.
      if (candidate && (m.orgWide || m.desired.has(candidate)) && !(await suspendedSiteIds(client.id, [candidate], tx)).has(candidate)) siteId = candidate;
    }
    await writeAuditLogInTx(tx, {
      organizationId: link.organizationId,
      siteId,
      actorUserId: user.id,
      actorType: 'INTEGRATION',
      integrationId: client.id,
      action,
      entityType: 'User',
      entityId: user.id,
      metadata: { orgWide: m.orgWide, sites: m.desired.size } as Prisma.InputJsonValue,
    });
    return { userId: user.id, siteId };
  });
  return { client, userId: result.userId, organizationId: link.organizationId, siteId: result.siteId, tenantLinkId: link.id, kid };
}
