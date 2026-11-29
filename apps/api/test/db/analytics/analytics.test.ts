import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma, resetDatabase } from '../../support/db.js';
import { createMember, createOrganization, createSite, createTenantWithRoles } from '../../support/factories.js';
import { api } from '../../support/http.js';
import { createItem } from '../procurement/_fixtures.js';
import { addBatch, addOut, daysFromNow } from './_fixtures.js';

const ROLES = ['OWNER', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF', 'FINANCE', 'FRONT_DESK', 'VIEWER'] as const;

describe('inventory analytics: ABC + risk', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  async function seed() {
    const t = await createTenantWithRoles([...ROLES]);
    const uid = t.members.OWNER.user.id;
    const big = await createItem(t.org, t.site, { name: 'Implant', currentStock: 5, unitCost: 100, category: 'implant' });
    const mid = await createItem(t.org, t.site, { name: 'Composite', currentStock: 5, unitCost: 10 });
    const small = await createItem(t.org, t.site, { name: 'Gloves', currentStock: 5, unitCost: 1 });
    const idle = await createItem(t.org, t.site, { name: 'Idle', currentStock: 3, unitCost: 7 });
    await addOut(t.site, big, uid, { quantity: 8, unitCost: 100 }); // 800
    await addOut(t.site, mid, uid, { quantity: 10, unitCost: 10 }); // 100
    await addOut(t.site, small, uid, { quantity: 100, unitCost: 1 }); // 100 -> sums 1000
    await addOut(t.site, big, uid, { quantity: 1, unitCost: 100, reason: 'wastage' }); // not clinical consumption
    return { ...t, uid, big, mid, small, idle };
  }

  it('ABC: classification, cost gate, report.read gate, pro entitlement', async () => {
    const t = await seed();
    const q = { siteId: t.site.id };
    const r = await api(t.members.SITE_MANAGER.token).get('/api/v1/inventory-analytics/abc').query(q);
    expect(r.status).toBe(200);
    const byName = Object.fromEntries(r.body.items.map((i: { itemName: string }) => [i.itemName, i]));
    expect(byName.Implant).toMatchObject({ abcClass: 'A', rank: 1, contributionMetric: 800 });
    expect(r.body.items.find((i: { itemName: string }) => i.itemName === 'Idle').abcClass).toBe('UNCLASSIFIED');
    expect(r.body.window.siteId).toBe(t.site.id);
    expect(r.body.thresholds).toEqual({ A: 0.8, B: 0.95 });

    for (const role of ['OWNER', 'WAREHOUSE_MANAGER', 'FINANCE'] as const) {
      expect((await api(t.members[role].token).get('/api/v1/inventory-analytics/abc').query(q)).status, role).toBe(200);
    }
    for (const role of ['WAREHOUSE_STAFF', 'FRONT_DESK', 'VIEWER'] as const) {
      const d = await api(t.members[role].token).get('/api/v1/inventory-analytics/abc').query(q);
      expect(d.status, role).toBe(403);
      expect(d.body.code, role).toBe('INVENTORY_PERMISSION_DENIED');
    }
    const bad = await api(t.members.OWNER.token).get('/api/v1/inventory-analytics/abc').query({ ...q, from: '2026-13-99x' });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('INVENTORY_ABC_INVALID_RANGE');

    const starter = await createTenantWithRoles(['OWNER'], { planCode: 'starter' });
    const ne = await api(starter.members.OWNER.token).get('/api/v1/inventory-analytics/abc').query({ siteId: starter.site.id });
    expect(ne.status).toBe(403);
    expect(ne.body.code).toBe('MODULE_NOT_ENTITLED');
  });

  it('risk: expired / expiring / dead stock; cost + expiry fields are OMITTED per permission', async () => {
    const t = await seed();
    // Idle never moved and was created long ago → dead stock (anchor = item creation date when no ledger row exists)
    await prisma.inventoryItem.update({ where: { id: t.idle.id }, data: { createdAt: daysFromNow(-300) } });
    await addBatch(t.site, t.mid, { lotNo: 'OLD', expiryDate: daysFromNow(-5), quantity: 2, unitCost: 10 });
    await addBatch(t.site, t.mid, { lotNo: 'SOON', expiryDate: daysFromNow(20), quantity: 3, unitCost: 10 });
    const q = { siteId: t.site.id };

    const owner = await api(t.members.OWNER.token).get('/api/v1/inventory-analytics/risk').query(q);
    expect(owner.status).toBe(200);
    const types = owner.body.risks.map((x: { riskType: string }) => x.riskType);
    expect(types).toContain('EXPIRED');
    expect(types).toContain('EXPIRING_SOON');
    expect(types).toContain('DEAD_STOCK'); // Idle never consumed
    const expired = owner.body.risks.find((x: { riskType: string }) => x.riskType === 'EXPIRED');
    expect(expired).toMatchObject({ itemName: 'Composite', lotNo: 'OLD', severity: 'CRITICAL', exposureValue: 20 });
    expect(expired.expiryDate).toBeTruthy();
    expect(owner.body.risks[0].riskType).toBe('EXPIRED'); // CRITICAL first

    // FINANCE: report.read + cost.read but NO expiry.read → expiry dates omitted, cost kept
    const fin = await api(t.members.FINANCE.token).get('/api/v1/inventory-analytics/risk').query(q);
    const finExpired = fin.body.risks.find((x: { riskType: string }) => x.riskType === 'EXPIRED');
    expect(finExpired).toBeTruthy();
    expect('expiryDate' in finExpired).toBe(false);
    expect('daysToExpiry' in finExpired).toBe(false);
    expect(finExpired.exposureValue).toBe(20);

    // riskType filter does not change the summary (always the FULL set)
    const filtered = await api(t.members.OWNER.token).get('/api/v1/inventory-analytics/risk').query({ ...q, riskType: 'EXPIRED' });
    expect(filtered.body.risks.every((x: { riskType: string }) => x.riskType === 'EXPIRED')).toBe(true);
    expect(filtered.body.summary).toEqual(owner.body.summary);

    // WAREHOUSE_MANAGER: report.read + cost.read + expiry.read
    expect((await api(t.members.WAREHOUSE_MANAGER.token).get('/api/v1/inventory-analytics/risk').query(q)).status).toBe(200);
    expect((await api(t.members.WAREHOUSE_STAFF.token).get('/api/v1/inventory-analytics/risk').query(q)).status).toBe(403);
  });

  it('cross-site / cross-tenant isolation + multi-site aggregate returns ONLY accessible sites', async () => {
    const org = await createOrganization();
    const s1 = await createSite(org.id);
    const s2 = await createSite(org.id);
    const s3 = await createSite(org.id);
    const other = await createOrganization();
    const sOther = await createSite(other.id);
    const owner = await createMember(org.id, { role: 'OWNER' });
    const uid = owner.user.id;
    const i1 = await createItem(org, s1, { name: 'S1-item', currentStock: 1, unitCost: 2 });
    const i2 = await createItem(org, s2, { name: 'S2-item', currentStock: 1, unitCost: 2 });
    const i3 = await createItem(org, s3, { name: 'S3-item', currentStock: 1, unitCost: 2 });
    const iX = await createItem(other, sOther, { name: 'OTHER-item', currentStock: 1, unitCost: 2 });
    for (const [s, i] of [[s1, i1], [s2, i2], [s3, i3]] as const) await addOut(s, i, uid, { quantity: 5, unitCost: 2 });
    await addOut(sOther, iX, uid, { quantity: 50, unitCost: 2 });
    await addBatch(s1, i1, { lotNo: 'X1', expiryDate: daysFromNow(-1) });
    await addBatch(s3, i3, { lotNo: 'X3', expiryDate: daysFromNow(-1) });

    const names = (b: { items: Array<{ itemName: string }> }) => b.items.map((i) => i.itemName).sort();
    // single site
    const one = await api(owner.token).get('/api/v1/inventory-analytics/abc').query({ siteId: s1.id });
    expect(names(one.body)).toEqual(['S1-item']);
    expect((await api(owner.token).get('/api/v1/inventory-analytics/abc').query({ siteId: sOther.id })).status).toBe(403);

    // aggregate for a manager of s1+s2 only
    const mgr = await createMember(org.id, { role: 'SITE_MANAGER', sites: [{ siteId: s1.id }, { siteId: s2.id }] });
    const agg = await api(mgr.token).get('/api/v1/inventory-analytics/abc').query({ scope: 'organization' }).set('x-organization-id', org.id);
    expect(agg.status).toBe(200);
    expect(names(agg.body)).toEqual(['S1-item', 'S2-item']);
    expect(agg.body.window.aggregate).toBe(true);
    expect(agg.body.window.siteIds.sort()).toEqual([s1.id, s2.id].sort());
    expect(new Set(agg.body.items.map((i: { siteId: string }) => i.siteId))).toEqual(new Set([s1.id, s2.id]));
    expect(JSON.stringify(agg.body)).not.toContain(s3.id);
    expect(JSON.stringify(agg.body)).not.toContain('OTHER-item');

    // org owner: all three of ITS sites, never the other organization's
    const all = await api(owner.token).get('/api/v1/inventory-analytics/abc').query({ scope: 'organization' }).set('x-organization-id', org.id);
    expect(names(all.body)).toEqual(['S1-item', 'S2-item', 'S3-item']);

    // ABC aggregate drops a site where the caller lacks cost.read (never serves it degraded)
    const mixed = await createMember(org.id, { role: 'SITE_MANAGER', sites: [{ siteId: s1.id }, { siteId: s2.id, role: 'VIEWER' }, { siteId: s3.id, role: 'WAREHOUSE_STAFF' }] });
    const mixedAbc = await api(mixed.token).get('/api/v1/inventory-analytics/abc').query({ scope: 'organization' }).set('x-organization-id', org.id);
    // report.read held only at s1 (VIEWER/WAREHOUSE_STAFF lack it) → only s1 is included
    expect(names(mixedAbc.body)).toEqual(['S1-item']);

    // risk aggregate: rows tagged with their site; unreachable site absent
    const risk = await api(mgr.token).get('/api/v1/inventory-analytics/risk').query({ scope: 'organization' }).set('x-organization-id', org.id);
    expect(risk.status).toBe(200);
    const riskSites = new Set(risk.body.risks.map((r: { siteId: string }) => r.siteId));
    expect(riskSites.has(s1.id)).toBe(true);
    expect(riskSites.has(s3.id)).toBe(false);
    expect(JSON.stringify(risk.body)).not.toContain('S3-item');

    // aggregate with no readable site at all → 403
    const nobody = await createMember(org.id, { role: 'FRONT_DESK', sites: [{ siteId: s1.id }] });
    expect((await api(nobody.token).get('/api/v1/inventory-analytics/abc').query({ scope: 'organization' }).set('x-organization-id', org.id)).status).toBe(403);
    // foreign organization header
    const stranger = await createMember(other.id, { role: 'OWNER' });
    const sx = await api(stranger.token).get('/api/v1/inventory-analytics/abc').query({ scope: 'organization' }).set('x-organization-id', org.id);
    expect(sx.status).toBe(403);
  });
});
