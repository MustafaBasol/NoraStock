import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { createTenantWithRoles } from '../../support/factories.js';
import { sapi, seedItem, seedUnit } from './support.js';

describe('stock-core: item CRUD, validation, listing', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  async function tenant() {
    return createTenantWithRoles(['OWNER', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF', 'FINANCE', 'VIEWER', 'FRONT_DESK']);
  }

  it('creates an item (201) with maximumStock, opening stock ledger row, audit row — and no outbox row without an integration link', async () => {
    const { org, site, members } = await tenant();
    const res = await sapi(members.SITE_MANAGER.token)
      .post('/inventory')
      .query({ siteId: site.id })
      .send({ name: 'Gloves', category: 'consumable', unit: 'piece', currentStock: 20, minimumStock: 5, maximumStock: 100, unitCost: 2.5, supplier: 'Acme', barcode: '123' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ name: 'Gloves', siteId: site.id, organizationId: org.id, currentStock: 20, minimumStock: 5, maximumStock: 100, unitCost: 2.5, trackingType: 'QUANTITY' });

    const txs = await prisma.inventoryTransaction.findMany({ where: { itemId: res.body.id } });
    expect(txs).toHaveLength(1);
    expect(txs[0]).toMatchObject({ type: 'in', quantity: 20, siteId: site.id, performedById: members.SITE_MANAGER.user.id });
    const audit = await prisma.auditLog.findMany({ where: { entityType: 'inventory_item', entityId: res.body.id } });
    expect(audit.map((a) => a.action)).toEqual(['inventory_item_created']);
    expect(audit[0]!.siteId).toBe(site.id);
    expect(await prisma.outboxEvent.count()).toBe(0);
  });

  it('create without opening stock writes no ledger row; maximumStock is optional (null)', async () => {
    const { site, members } = await tenant();
    const res = await sapi(members.OWNER.token).post('/inventory').query({ siteId: site.id }).send({ name: 'Mask', category: 'consumable', unit: 'piece' });
    expect(res.status).toBe(201);
    expect(res.body.maximumStock).toBeNull();
    expect(await prisma.inventoryTransaction.count({ where: { itemId: res.body.id } })).toBe(0);
  });

  it('create validation: required fields, trackingType, gtin, maximumStock, unit config, opening stock on tracked item', async () => {
    const { site, members } = await tenant();
    const post = (body: Record<string, unknown>) => sapi(members.SITE_MANAGER.token).post('/inventory').query({ siteId: site.id }).send(body);
    const base = { name: 'X', category: 'c', unit: 'piece' };

    expect((await post({ category: 'c', unit: 'piece' })).body.code).toBe('INVENTORY_ITEM_FIELDS_REQUIRED');
    const badTracking = await post({ ...base, trackingType: 'NOPE' });
    expect(badTracking.status).toBe(400);
    expect(badTracking.body.code).toBe('INVENTORY_TRACKING_TYPE_INVALID');
    expect((await post({ ...base, gtin: '1234' })).body.code).toBe('INVENTORY_GTIN_INVALID');
    expect((await post({ ...base, maximumStock: -1 })).body.code).toBe('INVENTORY_MAXIMUM_STOCK_INVALID');
    expect((await post({ ...base, minimumStock: 10, maximumStock: 5 })).body.code).toBe('INVENTORY_MAXIMUM_STOCK_INVALID');
    expect((await post({ ...base, conversionFactor: 10 })).body.code).toBe('INVENTORY_UNIT_CONFIG_INCOMPLETE');
    const lotOpening = await post({ ...base, trackingType: 'LOT', currentStock: 5 });
    expect(lotOpening.status).toBe(400);
    expect(lotOpening.body.code).toBe('INVENTORY_TRACKING_TYPE_OPENING_STOCK_UNSUPPORTED');
    const batchOnQuantity = await post({ ...base, openingBatch: { quantity: 1, lotNumber: 'L1' } });
    expect(batchOnQuantity.body.code).toBe('INVENTORY_OPENING_BATCH_TRACKING_TYPE_INVALID');
    expect(await prisma.inventoryItem.count()).toBe(0);
  });

  it('create: valid GTIN is canonicalised and a second item with the same GTIN in the site is 409', async () => {
    const { site, members } = await tenant();
    const post = () => sapi(members.OWNER.token).post('/inventory').query({ siteId: site.id }).send({ name: 'G', category: 'c', unit: 'piece', gtin: '4006381333931' });
    const first = await post();
    expect(first.status).toBe(201);
    expect(first.body.gtin).toBe('04006381333931');
    const second = await post();
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('INVENTORY_GTIN_ALREADY_MAPPED');
  });

  it('create: body.siteId and query.siteId must match; unit from another site is rejected', async () => {
    const { org, site, members } = await tenant();
    const otherSite = await prisma.site.create({ data: { organizationId: org.id, name: 'Other' } });
    const foreignUnit = await seedUnit(otherSite.id, 'Box', 'bx');
    const mismatch = await sapi(members.OWNER.token).post('/inventory').query({ siteId: site.id }).send({ name: 'A', category: 'c', unit: 'p', siteId: otherSite.id });
    expect(mismatch.body.code).toBe('INVENTORY_SITE_MISMATCH');
    const cross = await sapi(members.OWNER.token).post('/inventory').query({ siteId: site.id })
      .send({ name: 'A', category: 'c', unit: 'p', purchaseUnitId: foreignUnit.id, consumptionUnitId: foreignUnit.id, conversionFactor: 1 });
    expect(cross.status).toBe(400);
    expect(cross.body.code).toBe('INVENTORY_UNIT_CROSS_SITE');
  });

  it('create with an opening LOT batch writes item + batch + ledger row atomically', async () => {
    const { site, members } = await tenant();
    const res = await sapi(members.OWNER.token).post('/inventory').query({ siteId: site.id })
      .send({ name: 'Implant lot', category: 'implant', unit: 'piece', trackingType: 'LOT', openingBatch: { quantity: 4, lotNumber: 'LOT-1', expiryDate: '2030-01-31' } });
    expect(res.status).toBe(201);
    expect(res.body.currentStock).toBe(4);
    const batch = await prisma.inventoryBatch.findFirst({ where: { itemId: res.body.id } });
    expect(batch).toMatchObject({ lotNo: 'LOT-1', quantity: 4, siteId: site.id });
    const tx = await prisma.inventoryTransaction.findFirst({ where: { itemId: res.body.id } });
    expect(tx?.batchId).toBe(batch!.id);
  });

  it('update: changes fields (incl. maximumStock set/clear), writes an audit row, and only product managers may do it', async () => {
    const { site, org, members } = await tenant();
    const item = await seedItem(org.id, site.id, { name: 'Old', minimumStock: 2 });
    const put = (token: string, body: Record<string, unknown>) => sapi(token).put(`/inventory/${item.id}`).query({ siteId: site.id }).send(body);

    const ok = await put(members.WAREHOUSE_MANAGER.token, { name: 'New', minimumStock: 4, maximumStock: 50, unitCost: 7, notes: 'n' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ name: 'New', minimumStock: 4, maximumStock: 50, unitCost: 7, notes: 'n' });
    const cleared = await put(members.SITE_MANAGER.token, { maximumStock: null });
    expect(cleared.body.maximumStock).toBeNull();
    expect((await put(members.SITE_MANAGER.token, { maximumStock: 1 })).body.code).toBe('INVENTORY_MAXIMUM_STOCK_INVALID');

    for (const role of ['WAREHOUSE_STAFF', 'FINANCE', 'VIEWER', 'FRONT_DESK'] as const) {
      const denied = await put(members[role].token, { name: 'Hack' });
      expect(denied.status, role).toBe(403);
      expect(denied.body.code).toBe('INVENTORY_PERMISSION_DENIED');
    }
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).name).toBe('New');
    const audits = await prisma.auditLog.findMany({ where: { entityId: item.id, action: 'inventory_item_updated' }, orderBy: { createdAt: 'asc' } });
    expect(audits).toHaveLength(2); // the refused PUT (maximumStock < minimumStock) wrote nothing
    expect((audits[0]!.metadata as { changedFields: string[] }).changedFields).toEqual(expect.arrayContaining(['name', 'minimumStock', 'maximumStock']));
  });

  it('update validation: isActive must be boolean; unknown item and non-existent id are 404', async () => {
    const { site, org, members } = await tenant();
    const item = await seedItem(org.id, site.id);
    const bad = await sapi(members.OWNER.token).put(`/inventory/${item.id}`).query({ siteId: site.id }).send({ isActive: 'false' });
    expect(bad.body.code).toBe('INVENTORY_ITEM_ACTIVE_INVALID');
    const nf = await sapi(members.OWNER.token).put('/inventory/00000000-0000-4000-8000-000000000000').query({ siteId: site.id }).send({ name: 'x' });
    expect(nf.status).toBe(404);
    expect(nf.body.code).toBe('INVENTORY_ITEM_NOT_FOUND');
  });

  it('deactivate/reactivate is audited with the stock on hand; inactive item takes no stock-in but allows out', async () => {
    const { site, org, members } = await tenant();
    const item = await seedItem(org.id, site.id, { currentStock: 10 });
    const off = await sapi(members.OWNER.token).put(`/inventory/${item.id}`).query({ siteId: site.id }).send({ isActive: false });
    expect(off.status).toBe(200);
    expect(off.body.currentStock).toBe(10);
    const audit = await prisma.auditLog.findFirst({ where: { entityId: item.id, action: 'inventory_item_deactivated' } });
    expect(audit?.metadata).toMatchObject({ previousStatus: 'ACTIVE', newStatus: 'INACTIVE', currentStock: 10, actorRole: 'OWNER' });
    // re-sending the same value is not a transition
    await sapi(members.OWNER.token).put(`/inventory/${item.id}`).query({ siteId: site.id }).send({ isActive: false });
    expect(await prisma.auditLog.count({ where: { entityId: item.id, action: 'inventory_item_deactivated' } })).toBe(1);

    const inRes = await sapi(members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'in', quantity: 1 });
    expect(inRes.status).toBe(409);
    expect(inRes.body.code).toBe('INVENTORY_ITEM_INACTIVE');
    const outRes = await sapi(members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'out', quantity: 1 });
    expect(outRes.status).toBe(201);

    await sapi(members.OWNER.token).put(`/inventory/${item.id}`).query({ siteId: site.id }).send({ isActive: true });
    expect(await prisma.auditLog.count({ where: { entityId: item.id, action: 'inventory_item_reactivated' } })).toBe(1);
  });

  it('tracking-type transition: refused (409) once stock/history exists, allowed on a brand-new item', async () => {
    const { site, org, members } = await tenant();
    const used = await seedItem(org.id, site.id, { currentStock: 3 });
    const refused = await sapi(members.OWNER.token).put(`/inventory/${used.id}`).query({ siteId: site.id }).send({ trackingType: 'LOT' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('INVENTORY_TRACKING_TYPE_TRANSITION_BLOCKED');
    const fresh = await seedItem(org.id, site.id, { currentStock: 0 });
    const ok = await sapi(members.OWNER.token).put(`/inventory/${fresh.id}`).query({ siteId: site.id }).send({ trackingType: 'LOT' });
    expect(ok.status).toBe(200);
    expect(ok.body.trackingType).toBe('LOT');
    // a tracked item refuses generic movements
    const mv = await sapi(members.OWNER.token).post(`/inventory/${fresh.id}/transactions`).query({ siteId: site.id }).send({ type: 'in', quantity: 1 });
    expect(mv.status).toBe(400);
    expect(mv.body.code).toBe('INVENTORY_TRACKED_ITEM_REQUIRES_BATCH_MOVEMENT');
  });

  it('list: filters (category/search/stockStatus/lowStock/isActive), sort, paging headers, isLowStock, warehouseAvailableStock', async () => {
    const { site, org, members } = await tenant();
    const a = await seedItem(org.id, site.id, { name: 'Alpha', category: 'cat1', currentStock: 1, minimumStock: 5, supplier: 'Acme' });
    await seedItem(org.id, site.id, { name: 'Beta', category: 'cat2', currentStock: 50, minimumStock: 5, supplier: 'Zed' });
    await seedItem(org.id, site.id, { name: 'Gamma', category: 'cat1', currentStock: 0, minimumStock: 0, isActive: false });
    await prisma.inventoryCustodyRecord.create({ data: { siteId: site.id, itemId: a.id, qrCode: 'NS-TEST-1', location: 'STAFF', quantity: 1, isActive: true } }).catch(() => null);

    const q = (query: Record<string, string>) => sapi(members.OWNER.token).get('/inventory').query({ siteId: site.id, ...query });
    const all = await q({});
    expect(all.status).toBe(200);
    expect(all.headers['x-total-count']).toBe('2');
    expect(all.body.map((i: { name: string }) => i.name)).toEqual(['Alpha', 'Beta']);
    expect(all.body[0].isLowStock).toBe(true);
    expect(all.body[1].isLowStock).toBe(false);
    expect(all.body[0]).toHaveProperty('warehouseAvailableStock');
    expect((await q({ isActive: 'all' })).headers['x-total-count']).toBe('3');
    expect((await q({ isActive: 'false' })).body.map((i: { name: string }) => i.name)).toEqual(['Gamma']);
    expect((await q({ category: 'cat2' })).body).toHaveLength(1);
    expect((await q({ search: 'alp' })).body).toHaveLength(1);
    expect((await q({ supplier: 'zed' })).body).toHaveLength(1);
    expect((await q({ lowStock: 'true' })).body.map((i: { name: string }) => i.name)).toEqual(['Alpha']);
    expect((await q({ stockStatus: 'normal' })).body.map((i: { name: string }) => i.name)).toEqual(['Beta']);
    const sorted = await q({ sort: 'currentStock', order: 'desc' });
    expect(sorted.headers['x-applied-sort']).toBe('currentStock');
    expect(sorted.body.map((i: { name: string }) => i.name)).toEqual(['Beta', 'Alpha']);
    const page = await q({ limit: '1', offset: '1' });
    expect(page.body).toHaveLength(1);
    expect(page.headers['x-total-count']).toBe('2');
  });

  it('warehouseAvailableStock subtracts active custody held outside the warehouse (currentStock untouched)', async () => {
    const { site, org, members } = await tenant();
    const item = await seedItem(org.id, site.id, { name: 'Held', currentStock: 80 });
    await prisma.inventoryCustodyRecord.create({ data: { siteId: site.id, itemId: item.id, qrCode: 'NS-HELD-1', location: 'STAFF', quantity: 20, isActive: true } });
    const res = await sapi(members.OWNER.token).get('/inventory').query({ siteId: site.id });
    const row = res.body.find((i: { id: string }) => i.id === item.id);
    expect(row.currentStock).toBe(80);
    expect(row.warehouseAvailableStock).toBe(60);
    expect(row.isLowStock).toBe(false);
  });

  it('get by id returns item with units and embedded history; supplier-names and alerts work and respect site scope', async () => {
    const { site, org, members } = await tenant();
    const item = await seedItem(org.id, site.id, { name: 'Low', currentStock: 1, minimumStock: 3, supplier: 'Acme' });
    await seedItem(org.id, site.id, { name: 'Fine', currentStock: 10, minimumStock: 3, supplier: 'Acme' });
    const get = await sapi(members.OWNER.token).get(`/inventory/${item.id}`).query({ siteId: site.id });
    expect(get.status).toBe(200);
    expect(get.body).toMatchObject({ id: item.id, name: 'Low', isLowStock: true });
    expect(Array.isArray(get.body.transactions)).toBe(true);
    const sup = await sapi(members.OWNER.token).get('/inventory/supplier-names').query({ siteId: site.id });
    expect(sup.body).toEqual({ suppliers: ['Acme'], truncated: false });
    const alerts = await sapi(members.OWNER.token).get('/inventory/alerts').query({ siteId: site.id });
    expect(alerts.body).toMatchObject({ total: 2, lowStockCount: 1 });
    expect(alerts.body.items[0].name).toBe('Low');
    expect((await sapi(members.OWNER.token).get('/inventory/00000000-0000-4000-8000-000000000000').query({ siteId: site.id })).status).toBe(404);
  });

  it('VIEWER and FINANCE visibility: VIEWER sees no unitCost anywhere and cannot mutate; FINANCE sees unitCost', async () => {
    const { site, org, members } = await tenant();
    const item = await seedItem(org.id, site.id, { currentStock: 5, minimumStock: 9, unitCost: 12.5 });
    await prisma.inventoryTransaction.create({ data: { siteId: site.id, itemId: item.id, type: 'in', quantity: 5, unitCost: 12.5, performedById: members.OWNER.user.id } });
    const v = members.VIEWER.token;
    const list = await sapi(v).get('/inventory').query({ siteId: site.id });
    expect(list.status).toBe(200);
    expect(list.body[0]).not.toHaveProperty('unitCost');
    const one = await sapi(v).get(`/inventory/${item.id}`).query({ siteId: site.id });
    expect(one.body).not.toHaveProperty('unitCost');
    expect(one.body.transactions[0]).not.toHaveProperty('unitCost');
    expect((await sapi(v).get('/inventory/alerts').query({ siteId: site.id })).body.items[0]).not.toHaveProperty('unitCost');
    expect((await sapi(v).get(`/inventory/${item.id}/transactions`).query({ siteId: site.id })).body[0]).not.toHaveProperty('unitCost');
    expect((await sapi(v).get('/inventory/transactions').query({ siteId: site.id })).body[0]).not.toHaveProperty('unitCost');
    // sorting by cost is not honoured for a role that cannot see it
    expect((await sapi(v).get('/inventory').query({ siteId: site.id, sort: 'unitCost' })).headers['x-applied-sort']).toBeUndefined();

    expect((await sapi(members.FINANCE.token).get('/inventory').query({ siteId: site.id })).body[0].unitCost).toBe(12.5);

    expect((await sapi(v).post('/inventory').query({ siteId: site.id }).send({ name: 'n', category: 'c', unit: 'p' })).status).toBe(403);
    expect((await sapi(v).put(`/inventory/${item.id}`).query({ siteId: site.id }).send({ name: 'n' })).status).toBe(403);
    expect((await sapi(v).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'in', quantity: 1 })).status).toBe(403);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(5);
  });

  it('create is restricted to OWNER/ORG_ADMIN/SITE_MANAGER even though WAREHOUSE_MANAGER holds product.manage (NoraMedi parity)', async () => {
    const { site, members } = await tenant();
    const wm = await sapi(members.WAREHOUSE_MANAGER.token).post('/inventory').query({ siteId: site.id }).send({ name: 'n', category: 'c', unit: 'p' });
    expect(wm.status).toBe(403);
    expect(wm.body.code).toBe('INVENTORY_PERMISSION_DENIED');
    const staff = await sapi(members.WAREHOUSE_STAFF.token).post('/inventory').query({ siteId: site.id }).send({ name: 'n', category: 'c', unit: 'p' });
    expect(staff.status).toBe(403);
  });
});
