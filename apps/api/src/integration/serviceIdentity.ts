/**
 * Service identity: a verified SERVICE assertion → a narrowly scoped, non-human principal.
 *
 * Rules:
 *  - The product is identified ONLY by the verified issuer/kid (IntegrationClient + IntegrationKey). The tenant comes ONLY from
 *    IntegrationTenantLink (ACTIVE, `serviceAccessEnabled`), the sites ONLY from IntegrationSiteLink rows of that very link;
 *    one unlinked/foreign site rejects the whole exchange (no silent widening, no information about other tenants).
 *  - No human is impersonated. The session resolves to a per-(integration, organization) NON-LOGIN service user (no password,
 *    synthetic non-routable e-mail, no membership → not listable as a member, no roles assignable through the UI). It exists
 *    only because the ledger's performedById/createdById are foreign keys to User.
 *  - Granted scopes = requested ∩ SERVICE_SCOPES ∩ (client.scopes when the client restricts them). Reservation creation, admin,
 *    members, exports, API keys and every native route are not part of any scope.
 *  - A SUSPENDED organization still gets a token (reads work); writes are refused with 423 at call time so the product parks
 *    and retries. CLOSED organization / suspended link / disabled access / disabled client → 403/401, permanent.
 *  - The originating human (`act`) is stored opaquely on the session and copied to InventoryTransaction.externalActorRef and the
 *    audit metadata ("<integration> service on behalf of <ref>"); it is never resolved to a NoraStock user.
 */
import type { IntegrationClient, IntegrationTenantLink, Prisma } from '@prisma/client';
import { ALL_SERVICE_SCOPES, type ServiceAssertionClaims } from '@norastock/contracts';
import prisma, { type Tx } from '../db.js';
import { forbidden } from '../http/errors.js';
import { logger } from '../logger.js';
import { writeAuditLogInTx } from '../audit/auditLog.js';
import { SERVICE_EMAIL_DOMAIN } from '../platform/helpers.js';
import { sha256 } from '../lib/crypto.js';
import { verifyServiceAssertion } from './assertions.js';
import { resolveActiveTenantLink } from './federation.js';
import { suspendedSiteIds } from './remoteState.js';

export type ServiceResolution = {
  client: IntegrationClient;
  serviceUserId: string;
  organizationId: string;
  tenantLinkId: string;
  siteIds: string[];
  scopes: string[];
  actorRef: string | null;
  /** kid of the key that signed the assertion. */
  kid: string;
  /** Primary NoraStock site (first asserted) — convenience for single-clinic callers. */
  siteId: string;
};

export function serviceUserEmail(integrationId: string, organizationId: string): string {
  return `svc-${sha256(`${integrationId}|${organizationId}`).slice(0, 24)}@${SERVICE_EMAIL_DOMAIN}`;
}

export async function ensureServiceUser(tx: Tx, client: IntegrationClient, organizationId: string): Promise<string> {
  const existing = await tx.integrationServiceUser.findUnique({ where: { integrationId_organizationId: { integrationId: client.id, organizationId } } });
  if (existing) {
    const u = await tx.user.findUnique({ where: { id: existing.userId }, select: { isActive: true } });
    if (!u?.isActive) throw forbidden('SERVICE_USER_DISABLED', 'The service identity is disabled');
    return existing.userId;
  }
  const user = await tx.user.create({
    data: { email: serviceUserEmail(client.id, organizationId), name: `${client.name} (service)`, passwordHash: null, isActive: true },
  });
  await tx.integrationServiceUser.create({ data: { integrationId: client.id, organizationId, userId: user.id } });
  return user.id;
}

/** Link state gate shared by the exchange and every service request. */
export function assertServiceLinkUsable(link: Pick<IntegrationTenantLink, 'status' | 'serviceAccessEnabled'>): void {
  if (link.status !== 'ACTIVE') throw forbidden('TENANT_SUSPENDED', 'The integration link for this organization is suspended');
  if (!link.serviceAccessEnabled) throw forbidden('SERVICE_ACCESS_DISABLED', 'Service access is disabled for this organization');
}

/**
 * Granted = requested ∩ SERVICE_SCOPES ∩ client.scopes. `client.scopes` is an EXPLICIT allowlist: empty means NO service scope.
 * Legacy exception (deprecated): a NORAMEDI client with EMPTY scopes keeps the full set (the first-party product registered
 * before scopes were enforced); set explicit scopes on it, the exception will be removed.
 */
export function grantedServiceScopes(client: Pick<IntegrationClient, 'scopes'> & Partial<Pick<IntegrationClient, 'kind'>>, requested: readonly string[]): string[] {
  const legacyFirstParty = client.scopes.length === 0 && client.kind === 'NORAMEDI';
  const allowedByClient = legacyFirstParty ? null : new Set(client.scopes);
  return [...new Set(requested)].filter((s) => (ALL_SERVICE_SCOPES as readonly string[]).includes(s) && (!allowedByClient || allowedByClient.has(s)));
}

export async function authenticateServiceAssertion(token: string): Promise<ServiceResolution> {
  const { client, claims, kid } = await verifyServiceAssertion(token);
  const link = await resolveActiveTenantLink(client.id, claims.org);
  assertServiceLinkUsable(link);
  const org = await prisma.organization.findUnique({ where: { id: link.organizationId } });
  if (!org || org.status === 'CLOSED') throw forbidden('ORGANIZATION_CLOSED', 'Organization is closed');

  const externalSites = [...new Set(claims.sites)];
  const siteLinks = await prisma.integrationSiteLink.findMany({ where: { integrationId: client.id, tenantLinkId: link.id, externalSiteId: { in: externalSites } } });
  if (siteLinks.length !== externalSites.length) throw forbidden('SITE_NOT_LINKED', 'A site is not linked to this integration');
  const byExternal = new Map(siteLinks.map((l) => [l.externalSiteId, l.siteId]));
  const siteIds = externalSites.map((e) => byExternal.get(e)!);
  // NoraMedi-managed site state (contract 1.4.0): NoraMedi asserts one clinic per exchange; a suspended one gets no token.
  if ((await suspendedSiteIds(client.id, siteIds)).size > 0) throw forbidden('SITE_SUSPENDED', 'The site is suspended by the integration');

  if (client.kind === 'NORAMEDI' && client.scopes.length === 0) logger.warn({ integrationId: client.id }, 'NORAMEDI integration client has empty scopes (legacy: full service scope set); set explicit scopes');
  const scopes = grantedServiceScopes(client, claims.scopes);
  if (scopes.length === 0) throw forbidden('SERVICE_SCOPE_DENIED', 'No requested scope is permitted for this integration');

  // NORASTOCK-012: the per-exchange audit row is gone. Creating the service IDENTITY (once per integration x organization) is
  // authorization-relevant and stays in the append-only AuditLog; "a session was established" is a high-frequency technical event
  // written to OperationalAuditEvent by issueServiceSession() (retention-managed). Rejections keep their protected AuditLog rows.
  const serviceUserId = await prisma.$transaction(async (tx) => {
    const existed = await tx.integrationServiceUser.findUnique({ where: { integrationId_organizationId: { integrationId: client.id, organizationId: link.organizationId } }, select: { userId: true } });
    const userId = await ensureServiceUser(tx, client, link.organizationId);
    if (!existed) {
      await writeAuditLogInTx(tx, {
        organizationId: link.organizationId,
        siteId: siteIds[0] ?? null,
        actorUserId: userId,
        actorType: 'INTEGRATION_SERVICE',
        integrationId: client.id,
        action: 'integration.service.identity.created',
        entityType: 'IntegrationTenantLink',
        entityId: link.id,
        metadata: { scopes, sites: siteIds.length } as Prisma.InputJsonValue,
      });
    }
    return userId;
  }).catch(async (e) => {
    // Two concurrent first exchanges for the same (integration, organization): the loser re-reads the winner's row.
    if ((e as { code?: string }).code === 'P2002') {
      const row = await prisma.integrationServiceUser.findUnique({ where: { integrationId_organizationId: { integrationId: client.id, organizationId: link.organizationId } } });
      if (row) return row.userId; // the winner's transaction audited the identity creation
    }
    throw e;
  });
  return { client, serviceUserId, organizationId: link.organizationId, tenantLinkId: link.id, siteIds, scopes, actorRef: claims.act ?? null, kid, siteId: siteIds[0]! };
}

export type { ServiceAssertionClaims };
