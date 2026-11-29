// Workstream C DB-test fixtures (not a test file). Items/batches/transactions are created directly through
// Prisma so procurement/analytics tests do not depend on other workstreams' routes.
import { randomUUID } from 'node:crypto';
import prisma from '../../../src/db.js';
import { linkAllSites } from '../../support/integrationLinks.js';

export async function createItem(
  org: { id: string },
  site: { id: string },
  opts: Partial<{
    name: string;
    category: string;
    trackingType: string;
    currentStock: number;
    minimumStock: number;
    unitCost: number | null;
    isActive: boolean;
  }> = {},
) {
  return prisma.inventoryItem.create({
    data: {
      siteId: site.id,
      organizationId: org.id,
      name: opts.name ?? `Item ${randomUUID().slice(0, 6)}`,
      category: opts.category ?? 'consumable',
      unit: 'piece',
      currentStock: opts.currentStock ?? 0,
      minimumStock: opts.minimumStock ?? 0,
      unitCost: opts.unitCost === undefined ? null : opts.unitCost,
      trackingType: opts.trackingType ?? 'QUANTITY',
      isActive: opts.isActive ?? true,
    },
  });
}

export async function createSupplier(site: { id: string }, opts: Partial<{ name: string; paymentTermDays: number | null }> = {}) {
  return prisma.supplier.create({
    data: { siteId: site.id, name: opts.name ?? `Supplier ${randomUUID().slice(0, 6)}`, paymentTermDays: opts.paymentTermDays ?? null },
  });
}

export async function linkIntegration(organizationId: string) {
  const client = await prisma.integrationClient.create({
    data: { kind: 'NORAMEDI', name: 'test', issuer: `iss-${randomUUID()}`, webhookUrl: 'https://example.invalid/hook', webhookSecretEnc: 'x', scopes: [] },
  });
  const tl = await prisma.integrationTenantLink.create({
    data: { integrationId: client.id, externalOrganizationId: `ext-${randomUUID()}`, organizationId },
  });
  await linkAllSites(client.id, tl.id, organizationId);
  return client;
}

export type LineBody = {
  inventoryItemId: string;
  quantity: number;
  unitPrice: number;
  vatRate?: number;
  batchLotNo?: string;
  expiryDate?: string;
  serialNumbers?: string[];
};
