import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { createTenantWithRoles } from '../../support/factories.js';
import { sapi, seedItem, seedUnit } from './support.js';

describe('stock-core: inventory units & unit conversion on transactions', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  const tenant = () => createTenantWithRoles(['OWNER', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF', 'FRONT_DESK', 'PRACTITIONER', 'ASSISTANT', 'FINANCE', 'VIEWER']);

  it('unit CRUD: create (201 + audit), duplicate name/abbreviation 409, validation 400, update, deactivate hides from default list', async () => {
    const { site, members } = await tenant();
    const t = members.SITE_MANAGER.token;
    const created = await sapi(t).post('/inventory-units').query({ siteId: site.id }).send({ name: ' Koli ', abbreviation: 'kl', allowsFractionalQuantity: false });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'Koli', abbreviation: 'kl', allowsFractionalQuantity: false, siteId: site.id, isActive: true });
    expect(await prisma.auditLog.count({ where: { action: 'inventory_unit_created', entityId: created.body.id } })).toBe(1);

    expect((await sapi(t).post('/inventory-units').query({ siteId: site.id }).send({ name: 'Koli', abbreviation: 'x' })).status).toBe(409);
    expect((await sapi(t).post('/inventory-units').query({ siteId: site.id }).send({ name: 'Y', abbreviation: 'kl' })).body.code).toBe('INVENTORY_UNIT_DUPLICATE');
    expect((await sapi(t).post('/inventory-units').query({ siteId: site.id }).send({ name: '  ', abbreviation: 'z' })).body.code).toBe('INVENTORY_UNIT_FIELDS_REQUIRED');

    const upd = await sapi(t).put(`/inventory-units/${created.body.id}`).query({ siteId: site.id }).send({ name: 'Koli2', isActive: false });
    expect(upd.status).toBe(200);
    expect(upd.body).toMatchObject({ name: 'Koli2', isActive: false });
    expect(await prisma.auditLog.count({ where: { action: 'inventory_unit_deactivated', entityId: created.body.id } })).toBe(1);
    expect((await sapi(t).put(`/inventory-units/${created.body.id}`).query({ siteId: site.id }).send({ name: '' })).body.code).toBe('INVENTORY_UNIT_FIELDS_REQUIRED');

    expect((await sapi(t).get('/inventory-units').query({ siteId: site.id })).body).toHaveLength(0);
    expect((await sapi(t).get('/inventory-units').query({ siteId: site.id, includeInactive: 'true' })).body).toHaveLength(1);
  });

  it('unit permissions: read audience (incl. VIEWER) vs manage audience, WAREHOUSE_STAFF/ASSISTANT denied entirely', async () => {
    const { site, members } = await tenant();
    const unit = await seedUnit(site.id, 'Adet', 'ad');
    const read = ['OWNER', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'FINANCE', 'PRACTITIONER', 'FRONT_DESK', 'VIEWER'] as const;
    for (const role of read) {
      expect((await sapi(members[role].token).get('/inventory-units').query({ siteId: site.id })).status, `read ${role}`).toBe(200);
    }
    for (const role of ['WAREHOUSE_STAFF', 'ASSISTANT'] as const) {
      const r = await sapi(members[role].token).get('/inventory-units').query({ siteId: site.id });
      expect(r.status, `read ${role}`).toBe(403);
      expect(r.body.code).toBe('INVENTORY_PERMISSION_DENIED');
    }
    for (const role of ['OWNER', 'SITE_MANAGER', 'WAREHOUSE_MANAGER'] as const) {
      const r = await sapi(members[role].token).post('/inventory-units').query({ siteId: site.id }).send({ name: `U-${role}`, abbreviation: role.slice(0, 4) });
      expect(r.status, `create ${role}`).toBe(201);
    }
    for (const role of ['WAREHOUSE_STAFF', 'ASSISTANT', 'FRONT_DESK', 'FINANCE', 'PRACTITIONER', 'VIEWER'] as const) {
      const c = await sapi(members[role].token).post('/inventory-units').query({ siteId: site.id }).send({ name: `X-${role}`, abbreviation: 'xx' });
      expect(c.status, `create ${role}`).toBe(403);
      const u = await sapi(members[role].token).put(`/inventory-units/${unit.id}`).query({ siteId: site.id }).send({ name: 'Hacked' });
      expect(u.status, `update ${role}`).toBe(403);
    }
    expect((await prisma.inventoryUnit.findUniqueOrThrow({ where: { id: unit.id } })).name).toBe('Adet');
  });

  it('unit isolation: another site/org unit id is 404 on update and invisible on list', async () => {
    const a = await tenant();
    const b = await tenant();
    const unitA = await seedUnit(a.site.id, 'Adet', 'ad');
    const upd = await sapi(b.members.OWNER.token).put(`/inventory-units/${unitA.id}`).query({ siteId: b.site.id }).send({ name: 'Mine' });
    expect(upd.status).toBe(404);
    expect(upd.body.code).toBe('INVENTORY_UNIT_NOT_FOUND');
    expect((await sapi(b.members.OWNER.token).get('/inventory-units').query({ siteId: b.site.id })).body).toHaveLength(0);
    const cross = await sapi(b.members.OWNER.token).get('/inventory-units').query({ siteId: a.site.id });
    expect(cross.status).toBe(403);
    expect((await prisma.inventoryUnit.findUniqueOrThrow({ where: { id: unitA.id } })).name).toBe('Adet');
  });

  async function convItem() {
    const t = await tenant();
    const koli = await seedUnit(t.site.id, 'Koli', 'kl', false);
    const adet = await seedUnit(t.site.id, 'Adet', 'ad', false);
    const item = await seedItem(t.org.id, t.site.id, { unit: 'piece', currentStock: 0, purchaseUnitId: koli.id, consumptionUnitId: adet.id, conversionFactor: 10 });
    return { ...t, koli, adet, item };
  }

  it('purchase-unit stock-in is converted to base units (2 koli x10 = 20), ledger keeps entered qty + quantityInBaseUnit', async () => {
    const { site, members, koli, adet, item } = await convItem();
    const t = members.SITE_MANAGER.token;
    const inRes = await sapi(t).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'in', quantity: 2, unitId: koli.id, unitCost: 3 });
    expect(inRes.status).toBe(201);
    expect(inRes.body.newStock).toBe(20);
    expect(inRes.body.transaction).toMatchObject({ quantity: 2, quantityInBaseUnit: 20, unitId: koli.id, unitCost: 3 });

    const baseIn = await sapi(t).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'in', quantity: 5, unitId: adet.id });
    expect(baseIn.body.transaction).toMatchObject({ quantity: 5, quantityInBaseUnit: 5 });
    expect(baseIn.body.newStock).toBe(25);

    const out = await sapi(t).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'out', quantity: 1, unitId: koli.id, reason: 'usage' });
    expect(out.status).toBe(201);
    expect(out.body.newStock).toBe(15);
    expect(out.body.transaction.quantityInBaseUnit).toBe(10);
  });

  it('adjustment in the purchase unit is refused; adjustment in the base unit sets the absolute target', async () => {
    const { site, members, koli, adet, item } = await convItem();
    const t = members.SITE_MANAGER.token;
    await sapi(t).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'in', quantity: 30, unitId: adet.id });
    const bad = await sapi(t).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'adjustment', quantity: 2, unitId: koli.id });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('INVENTORY_ADJUSTMENT_UNIT_UNSUPPORTED');
    const ok = await sapi(t).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'adjustment', quantity: 12, unitId: adet.id, reason: 'count_correction' });
    expect(ok.status).toBe(201);
    expect(ok.body.newStock).toBe(12);
  });

  it('unit reference validation: foreign-site and inactive units are 400; unrelated unit is an unsupported role', async () => {
    const { org, site, members, item } = await convItem();
    const t = members.SITE_MANAGER.token;
    const otherSite = await prisma.site.create({ data: { organizationId: org.id, name: 'Other' } });
    const foreign = await seedUnit(otherSite.id, 'Box', 'bx');
    const r1 = await sapi(t).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'in', quantity: 1, unitId: foreign.id });
    expect(r1.status).toBe(400);
    expect(r1.body.code).toBe('INVENTORY_UNIT_CROSS_SITE');
    const inactive = await prisma.inventoryUnit.create({ data: { siteId: site.id, name: 'Old', abbreviation: 'old', isActive: false } });
    expect((await sapi(t).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'in', quantity: 1, unitId: inactive.id })).body.code).toBe('INVENTORY_UNIT_INACTIVE');
    const stranger = await seedUnit(site.id, 'Paket', 'pk');
    const r3 = await sapi(t).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'in', quantity: 1, unitId: stranger.id });
    expect(r3.status).toBe(400);
    expect(r3.body.code).toBeTruthy();
    expect(await prisma.inventoryTransaction.count({ where: { itemId: item.id } })).toBe(0);
  });

  it('quantity precision: integer-only unit rejects fractions (400) on in/out, accepts whole numbers', async () => {
    const { site, members, adet, item } = await convItem();
    const t = members.SITE_MANAGER.token;
    const frac = await sapi(t).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'in', quantity: 1.5, unitId: adet.id });
    expect(frac.status).toBe(400);
    expect(frac.body.code).toBeTruthy();
    expect(await prisma.inventoryTransaction.count({ where: { itemId: item.id } })).toBe(0);
    expect((await sapi(t).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'in', quantity: 2, unitId: adet.id })).status).toBe(201);
  });

  it('unit config locks: conversionFactor change blocked after purchase-unit movements (409), consumption unit locked once stock exists (409), incomplete config 400', async () => {
    const { site, members, koli, adet, item } = await convItem();
    const t = members.SITE_MANAGER.token;
    await sapi(t).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'in', quantity: 1, unitId: koli.id });
    const factor = await sapi(t).put(`/inventory/${item.id}`).query({ siteId: site.id }).send({ conversionFactor: 12 });
    expect(factor.status).toBe(409);
    expect(factor.body.code).toBe('INVENTORY_CONVERSION_FACTOR_LOCKED');
    const other = await seedUnit(site.id, 'Kutu', 'kt', false);
    const locked = await sapi(t).put(`/inventory/${item.id}`).query({ siteId: site.id }).send({ consumptionUnitId: other.id });
    expect(locked.status).toBe(409);
    expect(locked.body.code).toBe('INVENTORY_CONSUMPTION_UNIT_LOCKED');
    const incomplete = await sapi(t).put(`/inventory/${item.id}`).query({ siteId: site.id }).send({ purchaseUnitId: null });
    expect(incomplete.status).toBe(400);
    expect(incomplete.body.code).toBe('INVENTORY_UNIT_CONFIG_INCOMPLETE');
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).conversionFactor).toBe(10);
    expect(adet.id).toBeTruthy();
  });
});
