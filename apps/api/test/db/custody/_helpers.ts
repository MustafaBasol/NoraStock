import { randomUUID } from 'node:crypto';
import type { StockRole } from '@prisma/client';
import prisma from '../../../src/db.js';
import { createMember, createOrganization, createSite } from '../../support/factories.js';
import { createIntegration } from '../integration/helpers.js';
import { linkAllSites } from '../../support/integrationLinks.js';

export { prisma };

export type Member = Awaited<ReturnType<typeof createMember>>;

export type World = {
  org: { id: string };
  site: { id: string };
  m: Record<string, Member>;
  /** x-site-id header value for every request of this world */
  siteId: string;
};

/** One org, one site, one member per label ("manager", "staff", "staff2", "dentist", "dentist2", "assistant", …). */
export async function makeWorld(extra: Record<string, StockRole> = {}): Promise<World> {
  const org = await createOrganization({ planCode: 'enterprise' });
  const site = await createSite(org.id);
  const roles: Record<string, StockRole> = {
    manager: 'SITE_MANAGER',
    whManager: 'WAREHOUSE_MANAGER',
    staff: 'WAREHOUSE_STAFF',
    staff2: 'WAREHOUSE_STAFF',
    dentist: 'PRACTITIONER',
    dentist2: 'PRACTITIONER',
    assistant: 'ASSISTANT',
    assistant2: 'ASSISTANT',
    frontDesk: 'FRONT_DESK',
    viewer: 'VIEWER',
    ...extra,
  };
  const m: Record<string, Member> = {};
  for (const [label, role] of Object.entries(roles)) {
    m[label] = await createMember(org.id, { role, sites: [{ siteId: site.id }], name: label });
  }
  return { org, site, m, siteId: site.id };
}

export async function makeItem(w: { org: { id: string }; site: { id: string } }, over: Record<string, unknown> = {}) {
  return prisma.inventoryItem.create({
    data: {
      siteId: w.site.id,
      organizationId: w.org.id,
      name: `Item ${randomUUID().slice(0, 6)}`,
      unit: 'piece',
      currentStock: 10,
      unitCost: 5,
      trackingType: 'QUANTITY',
      ...over,
    } as never,
  });
}

export async function makeBatch(
  w: { site: { id: string } },
  itemId: string,
  over: Record<string, unknown> = {},
) {
  return prisma.inventoryBatch.create({
    data: {
      siteId: w.site.id,
      itemId,
      lotNo: `LOT-${randomUUID().slice(0, 6)}`,
      quantity: 10,
      receivedQuantity: 10,
      expiryDate: new Date(Date.now() + 365 * 86_400_000),
      ...over,
    } as never,
  });
}

/** A custody record directly in the DB (the way a receipt/bridge would leave one). */
export async function makeCustody(
  w: { site: { id: string } },
  itemId: string,
  over: Record<string, unknown> = {},
) {
  return prisma.inventoryCustodyRecord.create({
    data: {
      siteId: w.site.id,
      itemId,
      qrCode: `QR-${randomUUID()}`,
      location: 'WAREHOUSE',
      quantity: 1,
      isActive: true,
      ...over,
    } as never,
  });
}

export const withSite = (w: World) => ({ 'x-site-id': w.siteId });

/** Links an ACTIVE integration (with a webhook URL) to the org so outbox rows are produced. */
export async function linkIntegration(orgId: string) {
  const integ = await createIntegration({ webhookUrl: 'https://noramedi.test/hook', webhookSecret: 'secret' });
  const tl = await prisma.integrationTenantLink.create({
    data: { integrationId: integ.id, organizationId: orgId, externalOrganizationId: `ext-${randomUUID().slice(0, 8)}`, status: 'ACTIVE' } as never,
  });
  await linkAllSites(integ.id, tl.id, orgId);
  return integ;
}

export async function outboxOf(orgId: string, eventType?: string) {
  return prisma.outboxEvent.findMany({ where: { organizationId: orgId, ...(eventType ? { eventType } : {}) }, orderBy: { createdAt: 'asc' } });
}
