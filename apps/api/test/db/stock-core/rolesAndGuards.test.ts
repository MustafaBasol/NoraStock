import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { createMember, createOrganization, createSite, createTenantWithRoles } from '../../support/factories.js';
import { ALL_ROLES, sapi, seedItem } from './support.js';

describe('stock-core: guards — roles, entitlement, tenant state', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  it('every role may read the catalogue, history is gated by inventory.movement.read, and the read surfaces answer for each role', async () => {
    const { org, site, members } = await createTenantWithRoles([...ALL_ROLES]);
    const item = await seedItem(org.id, site.id, { currentStock: 4, minimumStock: 5 });
    const movementReaders = new Set(['OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF', 'PRACTITIONER', 'FRONT_DESK', 'FINANCE', 'VIEWER']);
    for (const role of ALL_ROLES) {
      const t = members[role].token;
      for (const path of ['/inventory', '/inventory/alerts', '/inventory/supplier-names', `/inventory/${item.id}`]) {
        expect((await sapi(t).get(path).query({ siteId: site.id })).status, `${role} GET ${path}`).toBe(200);
      }
      const hist = await sapi(t).get(`/inventory/${item.id}/transactions`).query({ siteId: site.id });
      const feed = await sapi(t).get('/inventory/transactions').query({ siteId: site.id });
      expect(hist.status, `${role} item history`).toBe(movementReaders.has(role) ? 200 : 403);
      expect(feed.status, `${role} feed`).toBe(movementReaders.has(role) ? 200 : 403);
      if (!movementReaders.has(role)) expect(hist.body.code).toBe('INVENTORY_PERMISSION_DENIED');
    }
  });

  it('product mutation per role: only OWNER/ORG_ADMIN/SITE_MANAGER create; only product.manage roles update; everyone else 403 INVENTORY_PERMISSION_DENIED', async () => {
    const { org, site, members } = await createTenantWithRoles([...ALL_ROLES]);
    const item = await seedItem(org.id, site.id);
    const canCreate = new Set(['OWNER', 'ORG_ADMIN', 'SITE_MANAGER']);
    const canUpdate = new Set(['OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'WAREHOUSE_MANAGER']);
    for (const role of ALL_ROLES) {
      const c = await sapi(members[role].token).post('/inventory').query({ siteId: site.id }).send({ name: `n-${role}`, category: 'c', unit: 'p' });
      expect(c.status, `create ${role}`).toBe(canCreate.has(role) ? 201 : 403);
      if (!canCreate.has(role)) expect(c.body.code).toBe('INVENTORY_PERMISSION_DENIED');
      const u = await sapi(members[role].token).put(`/inventory/${item.id}`).query({ siteId: site.id }).send({ notes: role });
      expect(u.status, `update ${role}`).toBe(canUpdate.has(role) ? 200 : 403);
      if (!canUpdate.has(role)) expect(u.body.code).toBe('INVENTORY_PERMISSION_DENIED');
    }
  });

  it('cost visibility per role on every read surface: only cost.read holders see unitCost', async () => {
    const { org, site, members } = await createTenantWithRoles([...ALL_ROLES]);
    const item = await seedItem(org.id, site.id, { unitCost: 8, currentStock: 1, minimumStock: 5 });
    const costReaders = new Set(['OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'FINANCE']);
    for (const role of ALL_ROLES) {
      const t = members[role].token;
      const list = await sapi(t).get('/inventory').query({ siteId: site.id });
      const one = await sapi(t).get(`/inventory/${item.id}`).query({ siteId: site.id });
      const alerts = await sapi(t).get('/inventory/alerts').query({ siteId: site.id });
      for (const body of [list.body[0], one.body, alerts.body.items[0]]) {
        expect('unitCost' in body, `${role}`).toBe(costReaders.has(role));
      }
    }
  });

  it('feature not entitled: inventory module disabled -> 403 MODULE_NOT_ENTITLED on every stock-core route', async () => {
    const { org, site, members } = await createTenantWithRoles(['OWNER'], { features: { inventory: false } });
    const item = await seedItem(org.id, site.id, { currentStock: 3 });
    const t = members.OWNER.token;
    const q = { siteId: site.id };
    const calls = [
      sapi(t).get('/inventory').query(q),
      sapi(t).get('/inventory/alerts').query(q),
      sapi(t).get('/inventory/transactions').query(q),
      sapi(t).get(`/inventory/${item.id}`).query(q),
      sapi(t).get(`/inventory/${item.id}/transactions`).query(q),
      sapi(t).post('/inventory').query(q).send({ name: 'n', category: 'c', unit: 'p' }),
      sapi(t).put(`/inventory/${item.id}`).query(q).send({ name: 'n' }),
      sapi(t).post(`/inventory/${item.id}/transactions`).query(q).send({ type: 'out', quantity: 1 }),
      sapi(t).get('/inventory-units').query(q),
      sapi(t).post('/inventory-units').query(q).send({ name: 'n', abbreviation: 'n' }),
    ];
    for (const r of await Promise.all(calls)) {
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('MODULE_NOT_ENTITLED');
    }
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(3);
  });

  it('the starter/standalone plan keeps the core inventory feature (stock-core routes are core, not Pro)', async () => {
    const { org, site, members } = await createTenantWithRoles(['OWNER'], { planCode: 'starter' });
    const item = await seedItem(org.id, site.id, { currentStock: 3 });
    expect((await sapi(members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'out', quantity: 1, reason: 'usage' })).status).toBe(201);
  });

  it('suspended organization is read-only (423 on mutation, reads allowed); closed organization is 403', async () => {
    const { org, site, members } = await createTenantWithRoles(['OWNER']);
    const item = await seedItem(org.id, site.id, { currentStock: 3 });
    await prisma.organization.update({ where: { id: org.id }, data: { status: 'SUSPENDED' } });
    expect((await sapi(members.OWNER.token).get('/inventory').query({ siteId: site.id })).status).toBe(200);
    const mut = await sapi(members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'out', quantity: 1 });
    expect(mut.status).toBe(423);
    await prisma.organization.update({ where: { id: org.id }, data: { status: 'CLOSED' } });
    expect((await sapi(members.OWNER.token).get('/inventory').query({ siteId: site.id })).status).toBe(403);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(3);
  });

  it('site selection: a member of several sites without siteId gets 400 SITE_SELECTION_REQUIRED; a single-site member is defaulted', async () => {
    const org = await createOrganization();
    const s1 = await createSite(org.id, 'S1');
    const s2 = await createSite(org.id, 'S2');
    const multi = await createMember(org.id, { role: 'OWNER' });
    const one = await createMember(org.id, { role: 'SITE_MANAGER', sites: [{ siteId: s1.id }] });
    const noSite = await sapi(multi.token).get('/inventory');
    expect(noSite.status).toBe(400);
    expect(noSite.body.code).toBe('SITE_SELECTION_REQUIRED');
    expect((await sapi(multi.token).get('/inventory').query({ siteId: s2.id })).status).toBe(200);
    expect((await sapi(one.token).get('/inventory')).status).toBe(200);
  });
});
