import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { createMember, createOrganization, createSite, createTenantWithRoles } from '../../support/factories.js';
import { sapi, seedItem, seedUnit } from './support.js';

describe('stock-core: tenant / site isolation', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  async function twoOrgs() {
    const a = await createTenantWithRoles(['OWNER', 'SITE_MANAGER']);
    const b = await createTenantWithRoles(['OWNER', 'SITE_MANAGER']);
    const itemA = await seedItem(a.org.id, a.site.id, { name: 'A-secret', currentStock: 10, unitCost: 9 });
    await prisma.inventoryTransaction.create({ data: { siteId: a.site.id, itemId: itemA.id, type: 'in', quantity: 10, performedById: a.members.OWNER.user.id } });
    return { a, b, itemA };
  }

  it('org B user: item of org A is 404 by id under B\'s own site (read, update, transact, history) and nothing changes', async () => {
    const { a, b, itemA } = await twoOrgs();
    const t = b.members.OWNER.token;
    const q = { siteId: b.site.id };
    expect((await sapi(t).get(`/inventory/${itemA.id}`).query(q)).status).toBe(404);
    expect((await sapi(t).get(`/inventory/${itemA.id}/transactions`).query(q)).status).toBe(404);
    const put = await sapi(t).put(`/inventory/${itemA.id}`).query(q).send({ name: 'pwned', unitCost: 0 });
    expect(put.status).toBe(404);
    const tx = await sapi(t).post(`/inventory/${itemA.id}/transactions`).query(q).send({ type: 'out', quantity: 5, reason: 'usage' });
    expect(tx.status).toBe(404);
    const row = await prisma.inventoryItem.findUniqueOrThrow({ where: { id: itemA.id } });
    expect(row).toMatchObject({ name: 'A-secret', currentStock: 10, unitCost: 9, siteId: a.site.id });
    expect(await prisma.inventoryTransaction.count({ where: { itemId: itemA.id } })).toBe(1);
  });

  it('org B user naming org A\'s siteId (query, body or header) is 403 on every route — never data', async () => {
    const { a, b, itemA } = await twoOrgs();
    const t = b.members.OWNER.token;
    const q = { siteId: a.site.id };
    const calls = [
      sapi(t).get('/inventory').query(q),
      sapi(t).get('/inventory/alerts').query(q),
      sapi(t).get('/inventory/supplier-names').query(q),
      sapi(t).get('/inventory/transactions').query(q),
      sapi(t).get(`/inventory/${itemA.id}`).query(q),
      sapi(t).get(`/inventory/${itemA.id}/transactions`).query(q),
      sapi(t).put(`/inventory/${itemA.id}`).query(q).send({ name: 'x' }),
      sapi(t).post(`/inventory/${itemA.id}/transactions`).query(q).send({ type: 'in', quantity: 1 }),
      sapi(t).post('/inventory').query(q).send({ name: 'n', category: 'c', unit: 'p' }),
      sapi(t).get('/inventory-units').query(q),
      sapi(t).post('/inventory-units').query(q).send({ name: 'n', abbreviation: 'n' }),
      sapi(t).post('/inventory').send({ siteId: a.site.id, name: 'n', category: 'c', unit: 'p' }),
      sapi(t).get('/inventory').set('x-site-id', a.site.id),
    ];
    for (const r of await Promise.all(calls)) {
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('SITE_ACCESS_DENIED');
      expect(JSON.stringify(r.body)).not.toContain('A-secret');
    }
    expect(await prisma.inventoryItem.count({ where: { siteId: a.site.id } })).toBe(1);
  });

  it('listing never mixes sites: each org sees only its own items', async () => {
    const { a, b } = await twoOrgs();
    await seedItem(b.org.id, b.site.id, { name: 'B-own' });
    const la = await sapi(a.members.OWNER.token).get('/inventory').query({ siteId: a.site.id });
    const lb = await sapi(b.members.OWNER.token).get('/inventory').query({ siteId: b.site.id });
    expect(la.body.map((i: { name: string }) => i.name)).toEqual(['A-secret']);
    expect(lb.body.map((i: { name: string }) => i.name)).toEqual(['B-own']);
    const feedB = await sapi(b.members.OWNER.token).get('/inventory/transactions').query({ siteId: b.site.id });
    expect(feedB.body).toHaveLength(0);
    // a foreign itemId / performedById filter can only narrow to zero rows
    const filt = await sapi(b.members.OWNER.token).get('/inventory/transactions').query({ siteId: b.site.id, itemId: (await prisma.inventoryItem.findFirstOrThrow({ where: { name: 'A-secret' } })).id });
    expect(filt.status).toBe(200);
    expect(filt.body).toHaveLength(0);
  });

  it('same org, other site: a member scoped to site 1 gets 403 for site 2 and 404 for site 2\'s item id under site 1', async () => {
    const org = await createOrganization();
    const s1 = await createSite(org.id, 'S1');
    const s2 = await createSite(org.id, 'S2');
    const m = await createMember(org.id, { role: 'SITE_MANAGER', sites: [{ siteId: s1.id }] });
    const item2 = await seedItem(org.id, s2.id, { name: 'S2-item', currentStock: 3 });
    const q2 = { siteId: s2.id };
    expect((await sapi(m.token).get('/inventory').query(q2)).status).toBe(403);
    expect((await sapi(m.token).post(`/inventory/${item2.id}/transactions`).query(q2).send({ type: 'out', quantity: 1 })).status).toBe(403);
    expect((await sapi(m.token).get(`/inventory/${item2.id}`).query({ siteId: s1.id })).status).toBe(404);
    expect((await sapi(m.token).put(`/inventory/${item2.id}`).query({ siteId: s1.id }).send({ name: 'x' })).status).toBe(404);
    expect((await sapi(m.token).post(`/inventory/${item2.id}/transactions`).query({ siteId: s1.id }).send({ type: 'out', quantity: 1 })).status).toBe(404);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item2.id } })).currentStock).toBe(3);
  });

  it('role is per site: SITE_MANAGER at S1 only reads at S2 as granted; an org-wide OWNER can act on both', async () => {
    const org = await createOrganization();
    const s1 = await createSite(org.id, 'S1');
    const s2 = await createSite(org.id, 'S2');
    const owner = await createMember(org.id, { role: 'OWNER' });
    const mixed = await createMember(org.id, { role: 'VIEWER', sites: [{ siteId: s1.id, role: 'SITE_MANAGER' }, { siteId: s2.id, role: 'VIEWER' }] });
    const i1 = await seedItem(org.id, s1.id, { currentStock: 5 });
    const i2 = await seedItem(org.id, s2.id, { currentStock: 5 });
    expect((await sapi(mixed.token).post(`/inventory/${i1.id}/transactions`).query({ siteId: s1.id }).send({ type: 'out', quantity: 1, reason: 'usage' })).status).toBe(201);
    expect((await sapi(mixed.token).post(`/inventory/${i2.id}/transactions`).query({ siteId: s2.id }).send({ type: 'out', quantity: 1, reason: 'usage' })).status).toBe(403);
    expect((await sapi(owner.token).post(`/inventory/${i2.id}/transactions`).query({ siteId: s2.id }).send({ type: 'out', quantity: 1, reason: 'usage' })).status).toBe(201);
  });

  it('cross-site references are rejected: unit of another site cannot be attached to an item or movement, even for an org-wide owner', async () => {
    const org = await createOrganization();
    const s1 = await createSite(org.id, 'S1');
    const s2 = await createSite(org.id, 'S2');
    const owner = await createMember(org.id, { role: 'OWNER' });
    const foreign = await seedUnit(s2.id, 'Koli', 'kl');
    const item = await seedItem(org.id, s1.id, { currentStock: 5 });
    const put = await sapi(owner.token).put(`/inventory/${item.id}`).query({ siteId: s1.id }).send({ purchaseUnitId: foreign.id, consumptionUnitId: foreign.id, conversionFactor: 1 });
    expect(put.status).toBe(400);
    expect(put.body.code).toBe('INVENTORY_UNIT_CROSS_SITE');
    const tx = await sapi(owner.token).post(`/inventory/${item.id}/transactions`).query({ siteId: s1.id }).send({ type: 'in', quantity: 1, unitId: foreign.id });
    expect(tx.status).toBe(400);
    expect(tx.body.code).toBe('INVENTORY_UNIT_CROSS_SITE');
  });

  it('unauthenticated and malformed-token requests are 401', async () => {
    const { a } = await twoOrgs();
    expect((await sapi().get('/inventory').query({ siteId: a.site.id })).status).toBe(401);
    expect((await sapi('garbage').get('/inventory').query({ siteId: a.site.id })).status).toBe(401);
  });
});
