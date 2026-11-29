import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { createMember, createTenantWithRoles } from '../../support/factories.js';
import { purgeOrganization } from '../../../scripts/tenant/purgeOrganization.js';
import { seedTenantData } from './_data.js';

describe('tenant purge', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  async function setup() {
    const a = await createTenantWithRoles(['OWNER', 'VIEWER'], { features: { 'api.access': true } });
    const b = await createTenantWithRoles(['OWNER']);
    const seededA = await seedTenantData(a.org.id, a.site.id, a.members.OWNER.user.id, 'AAA');
    const seededB = await seedTenantData(b.org.id, b.site.id, b.members.OWNER.user.id, 'BBB');
    // KVKK free-text ownership markers (written by the UPDATE trigger) are tenant data too
    await prisma.inventoryItem.update({ where: { id: seededA.item.id }, data: { notes: 'AAA note' } });
    await prisma.inventoryItem.update({ where: { id: seededB.item.id }, data: { notes: 'BBB note' } });
    const svc = await prisma.user.create({ data: { email: 'apikey-x@service.norastock.invalid', name: 'svc' } });
    await prisma.apiKey.create({ data: { organizationId: a.org.id, name: 'k', prefix: 'nsk_xxxxxxxx', keyHash: 'h'.repeat(64), serviceUserId: svc.id, createdById: a.members.OWNER.user.id } });
    // a user who also belongs to org B must survive
    const shared = await createMember(b.org.id, { role: 'VIEWER', allSites: true });
    await prisma.membership.create({ data: { organizationId: a.org.id, userId: shared.user.id, role: 'VIEWER', allSites: true } });
    // platform admins survive
    await prisma.user.update({ where: { id: a.members.VIEWER.user.id }, data: { isPlatformAdmin: true } });
    return { a, b, shared };
  }

  const counts = async (orgId: string, siteId: string) => ({
    items: await prisma.inventoryItem.count({ where: { organizationId: orgId } }),
    tx: await prisma.inventoryTransaction.count({ where: { siteId } }),
    events: await prisma.inventoryCustodyEvent.count({ where: { siteId } }),
    audit: await prisma.auditLog.count({ where: { organizationId: orgId } }),
    memberships: await prisma.membership.count({ where: { organizationId: orgId } }),
    freeTextOwnership: await prisma.freeTextOwnership.count({ where: { siteId } }),
  });

  it('dry run counts rows and deletes nothing; confirm must match the slug', async () => {
    const { a } = await setup();
    const before = await counts(a.org.id, a.site.id);
    const dry = await purgeOrganization({ slug: a.org.slug });
    expect(dry.dryRun).toBe(true);
    expect(dry.counts).toMatchObject({ items: 1, movements: 1, custodyEvents: 1, batches: 1, organization: 1, sites: 1, apiKeys: 1, freeTextOwnership: 1 });
    expect(dry.total).toBeGreaterThan(20);
    expect(await counts(a.org.id, a.site.id)).toEqual(before);
    await expect(purgeOrganization({ slug: a.org.slug, confirm: 'other' })).rejects.toThrow(/confirm/);
    await expect(purgeOrganization({ slug: 'does-not-exist' })).rejects.toThrow(/not found/);
    expect(await prisma.organization.count({ where: { id: a.org.id } })).toBe(1);
  });

  it('confirm deletes the tenant (ledgers included), keeps other tenants, shared users and platform admins, writes a SYSTEM audit row', async () => {
    const { a, b, shared } = await setup();
    const bBefore = await counts(b.org.id, b.site.id);
    const dry = await purgeOrganization({ slug: a.org.slug });
    const res = await purgeOrganization({ slug: a.org.slug, confirm: a.org.slug });
    expect(res.dryRun).toBe(false);
    // dry-run and real counts agree
    expect(res.counts).toEqual(dry.counts);
    expect(await prisma.organization.count({ where: { id: a.org.id } })).toBe(0);
    expect(await prisma.site.count({ where: { organizationId: a.org.id } })).toBe(0);
    expect(await prisma.inventoryTransaction.count({ where: { siteId: a.site.id } })).toBe(0);
    expect(await prisma.inventoryCustodyEvent.count({ where: { siteId: a.site.id } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { organizationId: a.org.id } })).toBe(0);
    expect(await prisma.apiKey.count({ where: { organizationId: a.org.id } })).toBe(0);
    expect(await prisma.freeTextOwnership.count({ where: { siteId: a.site.id } })).toBe(0);
    expect(bBefore.freeTextOwnership).toBe(1);
    expect(await prisma.user.count({ where: { id: a.members.OWNER.user.id } })).toBe(0);
    expect(await prisma.user.count({ where: { email: 'apikey-x@service.norastock.invalid' } })).toBe(0);
    expect(await prisma.user.count({ where: { id: shared.user.id } })).toBe(1);
    expect(await prisma.user.count({ where: { id: a.members.VIEWER.user.id } })).toBe(1);
    expect(await counts(b.org.id, b.site.id)).toEqual(bBefore);
    const sys = await prisma.auditLog.findFirstOrThrow({ where: { action: 'tenant.purged' } });
    expect(sys).toMatchObject({ actorType: 'SYSTEM', organizationId: null, entityId: a.org.id });
    expect(JSON.stringify(sys.metadata)).not.toContain('@');
  });

  it('the ledger bypass is transaction-local: ledgers stay immutable afterwards', async () => {
    const { a, b } = await setup();
    await purgeOrganization({ slug: a.org.slug, confirm: a.org.slug });
    await expect(prisma.inventoryTransaction.deleteMany({ where: { siteId: b.site.id } })).rejects.toThrow(/NS_APPEND_ONLY/);
    await expect(prisma.freeTextOwnership.deleteMany({ where: { siteId: b.site.id } })).rejects.toThrow(/NS_APPEND_ONLY/);
  });
});
