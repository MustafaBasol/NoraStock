/**
 * Idempotent tenant provisioning for an integration (POST /provision).
 *
 * Trust: `externalOrganizationId`/`externalSiteId` are only LABELS recorded in
 * IntegrationTenantLink/IntegrationSiteLink under the verified issuer. A link
 * can never point at a site of another organization (checked here AND by the
 * ns_site_link_tenant trigger), and an external organization id can be bound
 * to exactly one NoraStock organization per integration.
 */
import { randomBytes } from 'node:crypto';
import type { IntegrationClient, Prisma } from '@prisma/client';
import type { ProvisionRequest, ProvisionResponse } from '@norastock/contracts';
import prisma, { type Tx } from '../db.js';
import { sha256 } from '../lib/crypto.js';
import { conflict, forbidden, HttpError } from '../http/errors.js';
import { writeAuditLogInTx } from '../audit/auditLog.js';

export const INTEGRATION_PLAN_CODE = 'noramedi';

function slugify(name: string): string {
  const base = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'org';
  return `${base}-${randomBytes(3).toString('hex')}`;
}

/** Entitlements of source INTEGRATION; rows with another source (MANUAL/PLAN) are never overwritten. */
export async function upsertIntegrationEntitlements(tx: Tx, organizationId: string, flags: Record<string, boolean>): Promise<void> {
  for (const [featureKey, enabled] of Object.entries(flags)) {
    const existing = await tx.organizationEntitlement.findUnique({ where: { organizationId_featureKey: { organizationId, featureKey } } });
    if (!existing) {
      await tx.organizationEntitlement.create({ data: { organizationId, featureKey, enabled, source: 'INTEGRATION' } });
    } else if (existing.source === 'INTEGRATION' && existing.enabled !== enabled) {
      await tx.organizationEntitlement.update({ where: { id: existing.id }, data: { enabled } });
    }
  }
}

/**
 * SERVICE (background) access is OPT-IN per link (DB default false; the organization owner switches it on for a partner).
 * Exception: a NoraMedi link is enabled explicitly at creation, because NoraMedi's durable operations (outbox consumption,
 * reservation commit/release, reversals) authenticate as the product's SERVICE identity and would otherwise stop working.
 */
function defaultServiceAccess(client: Pick<IntegrationClient, 'kind'>): boolean {
  return client.kind === 'NORAMEDI';
}

async function provisionOnce(client: IntegrationClient, req: ProvisionRequest): Promise<ProvisionResponse> {
  return prisma.$transaction(async (tx) => {
    let created = false;
    let link = await tx.integrationTenantLink.findUnique({
      where: { integrationId_externalOrganizationId: { integrationId: client.id, externalOrganizationId: req.externalOrganizationId } },
    });
    let viaLinkCode = false;

    if (link && link.status !== 'ACTIVE') throw forbidden('TENANT_SUSPENDED', 'Tenant link is suspended');

    if (req.linkCode) {
      const code = await tx.integrationLinkCode.findUnique({ where: { codeHash: sha256(req.linkCode) } });
      const now = new Date();
      if (link && code && link.organizationId === code.organizationId && code.usedByIntegrationId === client.id && code.usedAt) {
        viaLinkCode = true; // retry of an already-completed link: idempotent
      } else {
        if (!code || code.usedAt || code.expiresAt <= now) throw forbidden('LINK_CODE_INVALID', 'Link code is invalid, used or expired');
        if (link && link.organizationId !== code.organizationId) {
          throw conflict('EXTERNAL_ORGANIZATION_ALREADY_LINKED', 'externalOrganizationId is already linked to a different organization');
        }
        const org = await tx.organization.findUnique({ where: { id: code.organizationId } });
        if (!org || org.status === 'CLOSED') throw forbidden('LINK_CODE_INVALID', 'Link code is invalid, used or expired');
        const claimed = await tx.integrationLinkCode.updateMany({
          where: { id: code.id, usedAt: null, expiresAt: { gt: now } },
          data: { usedAt: now, usedByIntegrationId: client.id },
        });
        if (claimed.count !== 1) throw forbidden('LINK_CODE_INVALID', 'Link code is invalid, used or expired');
        viaLinkCode = true;
        if (!link) {
          const other = await tx.integrationTenantLink.findUnique({
            where: { integrationId_organizationId: { integrationId: client.id, organizationId: org.id } },
          });
          if (other) throw conflict('ORGANIZATION_ALREADY_LINKED', 'Organization is already linked to this integration under another external id');
          link = await tx.integrationTenantLink.create({
            data: { integrationId: client.id, externalOrganizationId: req.externalOrganizationId, organizationId: org.id, serviceAccessEnabled: defaultServiceAccess(client) },
          });
        }
      }
    } else if (!link) {
      const org = await tx.organization.create({
        data: {
          name: req.organizationName,
          slug: slugify(req.organizationName),
          industry: req.industry,
          defaultLocale: req.defaultLocale,
          currency: req.currency,
          timezone: req.timezone,
        },
      });
      await tx.organizationSubscription.create({ data: { organizationId: org.id, planCode: INTEGRATION_PLAN_CODE, status: 'ACTIVE' } });
      await upsertIntegrationEntitlements(tx, org.id, { inventory: true, 'integration.noramedi': true });
      link = await tx.integrationTenantLink.create({
        data: { integrationId: client.id, externalOrganizationId: req.externalOrganizationId, organizationId: org.id, serviceAccessEnabled: defaultServiceAccess(client) },
      });
      created = true;
    }
    if (!link) throw new HttpError(500, 'INTERNAL_ERROR');

    const org = await tx.organization.findUniqueOrThrow({ where: { id: link.organizationId }, include: { subscription: true } });
    if (org.status === 'CLOSED') throw forbidden('ORGANIZATION_CLOSED', 'Organization is closed');
    const integrationOwned = org.subscription?.planCode === INTEGRATION_PLAN_CODE;

    if (viaLinkCode) {
      await upsertIntegrationEntitlements(tx, org.id, { 'integration.noramedi': true });
    }
    if (!created && integrationOwned && org.name !== req.organizationName) {
      await tx.organization.update({ where: { id: org.id }, data: { name: req.organizationName } });
    }

    const sites: ProvisionResponse['sites'] = [];
    for (const s of req.sites) {
      const existing = await tx.integrationSiteLink.findUnique({
        where: { integrationId_externalSiteId: { integrationId: client.id, externalSiteId: s.externalSiteId } },
      });
      if (existing) {
        if (existing.tenantLinkId !== link.id) throw conflict('EXTERNAL_SITE_ALREADY_LINKED', 'externalSiteId is already linked to a different organization');
        if (integrationOwned) await tx.site.updateMany({ where: { id: existing.siteId, organizationId: org.id, name: { not: s.name } }, data: { name: s.name } });
        sites.push({ externalSiteId: s.externalSiteId, siteId: existing.siteId });
        continue;
      }
      // A natively created organization (plan != 'noramedi') is only extended by an owner-issued link code, never by a
      // bare provision call: otherwise the integration could add sites to a tenant it does not own.
      if (!viaLinkCode && !integrationOwned) {
        throw conflict('NATIVE_ORGANIZATION_REQUIRES_LINK_CODE', 'This organization was created in NoraStock; adding sites requires a link code issued by its owner');
      }
      let siteId: string | null = null;
      if (viaLinkCode && !created) {
        // Linking an existing organization: adopt an existing, not-yet-linked site of the SAME organization with the same name.
        const candidate = await tx.site.findFirst({
          where: { organizationId: org.id, name: { equals: s.name, mode: 'insensitive' }, siteLinks: { none: { integrationId: client.id } } },
          orderBy: { createdAt: 'asc' },
        });
        siteId = candidate?.id ?? null;
      }
      if (!siteId) siteId = (await tx.site.create({ data: { organizationId: org.id, name: s.name } })).id;
      // Same-organization is guaranteed above; the ns_site_link_tenant trigger re-asserts it.
      await tx.integrationSiteLink.create({ data: { integrationId: client.id, tenantLinkId: link.id, externalSiteId: s.externalSiteId, siteId } });
      sites.push({ externalSiteId: s.externalSiteId, siteId });
    }

    await writeAuditLogInTx(tx, {
      organizationId: org.id,
      actorType: 'INTEGRATION',
      integrationId: client.id,
      action: viaLinkCode ? 'integration.tenant.linked' : 'integration.tenant.provisioned',
      entityType: 'IntegrationTenantLink',
      entityId: link.id,
      metadata: { created, sites: sites.length } as Prisma.InputJsonValue,
    });
    return { organizationId: org.id, sites, created };
  });
}

export async function provisionTenant(client: IntegrationClient, req: ProvisionRequest): Promise<ProvisionResponse> {
  try {
    return await provisionOnce(client, req);
  } catch (e) {
    // Two concurrent provisions of the same external id: the loser re-runs and takes the update path.
    if ((e as { code?: string }).code === 'P2002') return provisionOnce(client, req);
    throw e;
  }
}
