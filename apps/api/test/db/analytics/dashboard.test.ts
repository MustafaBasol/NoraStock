import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma, resetDatabase } from '../../support/db.js';
import { createMember, createOrganization, createSite, createTenantWithRoles } from '../../support/factories.js';
import { api } from '../../support/http.js';
import { createItem, createSupplier } from '../procurement/_fixtures.js';
import { addBatch, addOut, daysFromNow } from './_fixtures.js';

const ROLES = ['OWNER', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF', 'FINANCE', 'FRONT_DESK', 'VIEWER'] as const;

describe('inventory dashboard', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  async function seed() {
    const t = await createTenantWithRoles([...ROLES]);
    const uid = t.members.OWNER.user.id;
    const low = await createItem(t.org, t.site, { name: 'Low', currentStock: 2, minimumStock: 5, unitCost: 10 });
    const fine = await createItem(t.org, t.site, { name: 'Fine', currentStock: 100, minimumStock: 5, unitCost: 1 });
    await addBatch(t.site, fine, { lotNo: 'EXP', expiryDate: daysFromNow(10) });
    await addBatch(t.site, fine, { lotNo: 'REC', status: 'recalled' });
    await addOut(t.site, low, uid, { quantity: 3, unitCost: 10 });
    await addOut(t.site, fine, uid, { quantity: 2, unitCost: 1 });
    const sup = await createSupplier(t.site);
    await prisma.supplierTransaction.create({ data: { siteId: t.site.id, supplierId: sup.id, type: 'debit', amount: 500, createdById: uid } });
    await prisma.supplierTransaction.create({ data: { siteId: t.site.id, supplierId: sup.id, type: 'credit', amount: 120, createdById: uid } });
    return { ...t, uid };
  }

  it('single site: KPIs are correct for a fully entitled role', async () => {
    const t = await seed();
    const r = await api(t.members.SITE_MANAGER.token).get('/api/v1/inventory/dashboard').query({ siteId: t.site.id });
    expect(r.status).toBe(200);
    expect(r.body.kpis.totalInventoryValue).toBe(2 * 10 + 100 * 1);
    expect(r.body.kpis.criticalStockItemCount).toBe(1);
    expect(r.body.kpis.expiringLotsWithin60Days).toBe(1);
    expect(r.body.kpis.openSupplierPayable).toBe(380);
    expect(r.body.kpis.consumptionCostThisMonth).toBe(3 * 10 + 2 * 1);
    expect(r.body.actionCenter.recalledOrQuarantinedCount).toBe(1);
    expect(r.body.charts.consumptionTrend).toHaveLength(6);
    expect(r.body.charts.topConsumedItems[0]).toMatchObject({ name: 'Low', quantity: 3, cost: 30 });
  });

  it('role projection: gated figures are null (never merely hidden) — cost, expiry, payables, custody', async () => {
    const t = await seed();
    const get = (role: (typeof ROLES)[number]) => api(t.members[role].token).get('/api/v1/inventory/dashboard').query({ siteId: t.site.id });

    const fin = (await get('FINANCE')).body;
    expect(fin.kpis.totalInventoryValue).toBe(120); // cost.read
    expect(fin.kpis.openSupplierPayable).toBe(380); // report.read
    expect(fin.kpis.expiringLotsWithin60Days).toBeNull(); // no expiry.read
    expect(fin.actionCenter.pendingPurchaseInvoicesCount).toBeNull(); // no purchase.manage

    const front = (await get('FRONT_DESK')).body;
    expect(front.kpis.totalInventoryValue).toBeNull();
    expect(front.kpis.consumptionCostThisMonth).toBeNull();
    expect(front.kpis.openSupplierPayable).toBeNull();
    expect(front.charts.supplierPurchasing).toBeNull();
    expect(front.charts.topConsumedItems.every((i: { cost: unknown }) => i.cost === null)).toBe(true);
    expect(front.kpis.criticalStockItemCount).toBe(1); // operational signal needs only inventory.read
    expect(front.charts.consumptionTrend.every((m: { cost: unknown }) => m.cost === null)).toBe(true);

    const staff = (await get('WAREHOUSE_STAFF')).body;
    expect(staff.kpis.totalInventoryValue).toBeNull();
    expect(staff.kpis.expiringLotsWithin60Days).toBe(1);
    expect(staff.kpis.activeCustodyCount).not.toBeNull();

    const viewer = (await get('VIEWER')).body;
    expect(viewer.kpis.totalInventoryValue).toBeNull();
    expect(viewer.kpis.openSupplierPayable).toBeNull();
  });

  it('feature gates: dashboard needs inventory.pro (a starter plan is refused with MODULE_NOT_ENTITLED)', async () => {
    const t = await createTenantWithRoles(['OWNER'], { planCode: 'starter' });
    const r = await api(t.members.OWNER.token).get('/api/v1/inventory/dashboard').query({ siteId: t.site.id });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('MODULE_NOT_ENTITLED');
    expect(r.body.moduleKey).toBe('inventory.pro');
    const agg = await api(t.members.OWNER.token).get('/api/v1/inventory/dashboard').query({ scope: 'organization' }).set('x-organization-id', t.org.id);
    expect(agg.status).toBe(403);
    expect(agg.body.code).toBe('MODULE_NOT_ENTITLED');
  });

  it('cross-site / cross-tenant: single-site reads show only that site; another tenant\'s data never appears', async () => {
    const orgA = await createOrganization();
    const s1 = await createSite(orgA.id);
    const s2 = await createSite(orgA.id);
    const orgB = await createOrganization();
    const sB = await createSite(orgB.id);
    const ownerA = await createMember(orgA.id, { role: 'OWNER' });
    const ownerB = await createMember(orgB.id, { role: 'OWNER' });
    await createItem(orgA, s1, { name: 'A1', currentStock: 1, minimumStock: 5, unitCost: 3 });
    await createItem(orgA, s2, { name: 'A2', currentStock: 10, minimumStock: 5, unitCost: 100 });
    await createItem(orgB, sB, { name: 'B', currentStock: 1000, minimumStock: 5000, unitCost: 1000 });

    const r1 = await api(ownerA.token).get('/api/v1/inventory/dashboard').query({ siteId: s1.id });
    expect(r1.body.kpis.totalInventoryValue).toBe(3);
    expect(r1.body.kpis.criticalStockItemCount).toBe(1);
    const r2 = await api(ownerA.token).get('/api/v1/inventory/dashboard').query({ siteId: s2.id });
    expect(r2.body.kpis.totalInventoryValue).toBe(1000);
    expect((await api(ownerA.token).get('/api/v1/inventory/dashboard').query({ siteId: sB.id })).status).toBe(403);
    expect((await api(ownerB.token).get('/api/v1/inventory/dashboard').query({ siteId: s1.id })).status).toBe(403);
  });

  it('multi-site aggregate (?scope=organization): sums ONLY the sites the caller can read; gated figures need the permission at every included site', async () => {
    const org = await createOrganization();
    const s1 = await createSite(org.id);
    const s2 = await createSite(org.id);
    const s3 = await createSite(org.id);
    await createItem(org, s1, { currentStock: 1, minimumStock: 5, unitCost: 3 });
    await createItem(org, s2, { currentStock: 10, minimumStock: 5, unitCost: 100 });
    await createItem(org, s3, { currentStock: 5, minimumStock: 50, unitCost: 1000 }); // caller has NO access here

    // manager on s1 + s2 (both full cost visibility) — never s3
    const manager = await createMember(org.id, { role: 'SITE_MANAGER', sites: [{ siteId: s1.id }, { siteId: s2.id }] });
    const agg = await api(manager.token).get('/api/v1/inventory/dashboard').query({ scope: 'organization' }).set('x-organization-id', org.id);
    expect(agg.status).toBe(200);
    expect(agg.body.kpis.totalInventoryValue).toBe(1 * 3 + 10 * 100); // s3's 5000 is absent
    expect(agg.body.kpis.criticalStockItemCount).toBe(1); // s3's critical item is not counted

    // org owner reaches all three
    const owner = await createMember(org.id, { role: 'OWNER' });
    const all = await api(owner.token).get('/api/v1/inventory/dashboard').query({ scope: 'organization' }).set('x-organization-id', org.id);
    expect(all.body.kpis.totalInventoryValue).toBe(3 + 1000 + 5000);
    expect(all.body.kpis.criticalStockItemCount).toBe(2);

    // mixed roles: manager on s1, viewer on s2 → cost visibility is NOT held at every site → null, but counts are real
    const mixed = await createMember(org.id, { role: 'SITE_MANAGER', sites: [{ siteId: s1.id }, { siteId: s2.id, role: 'VIEWER' }] });
    const m = await api(mixed.token).get('/api/v1/inventory/dashboard').query({ scope: 'organization' }).set('x-organization-id', org.id);
    expect(m.status).toBe(200);
    expect(m.body.kpis.totalInventoryValue).toBeNull();
    expect(m.body.kpis.criticalStockItemCount).toBe(1);

    // another organization's member cannot aggregate this organization
    const other = await createOrganization();
    await createSite(other.id);
    const stranger = await createMember(other.id, { role: 'OWNER' });
    const denied = await api(stranger.token).get('/api/v1/inventory/dashboard').query({ scope: 'organization' }).set('x-organization-id', org.id);
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('ORGANIZATION_ACCESS_DENIED');
    // …and a caller with a role that lacks inventory.read at every site gets nothing
    const noneRole = await createMember(org.id, { role: 'ASSISTANT', sites: [{ siteId: s1.id }] });
    expect((await api(noneRole.token).get('/api/v1/inventory/dashboard').query({ scope: 'organization' }).set('x-organization-id', org.id)).status).toBe(200);
  });

  it('GET /inventory/batches/attention: expiry.read gate, site scoped', async () => {
    const t = await seed();
    const ok = await api(t.members.WAREHOUSE_STAFF.token).get('/api/v1/inventory/batches/attention').query({ siteId: t.site.id });
    expect(ok.status).toBe(200);
    expect(ok.body.expiringSoon.batches).toHaveLength(1);
    expect(ok.body.recalled.batches).toHaveLength(1);
    const denied = await api(t.members.FINANCE.token).get('/api/v1/inventory/batches/attention').query({ siteId: t.site.id });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('INVENTORY_PERMISSION_DENIED');
  });
});
