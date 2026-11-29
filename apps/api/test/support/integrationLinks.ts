import { randomUUID } from 'node:crypto';
import prisma from '../../src/db.js';

/**
 * Outbox fan-out of a site-scoped event only reaches integrations linked to THAT site, so tests that expect outbox rows
 * must link the sites too. Creates an IntegrationSiteLink for every site of the tenant link's organization.
 */
export async function linkAllSites(integrationId: string, tenantLinkId: string, organizationId: string): Promise<void> {
  const sites = await prisma.site.findMany({ where: { organizationId }, select: { id: true } });
  for (const s of sites) {
    await prisma.integrationSiteLink.create({ data: { integrationId, tenantLinkId, siteId: s.id, externalSiteId: `ext-site-${randomUUID().slice(0, 8)}` } });
  }
}
