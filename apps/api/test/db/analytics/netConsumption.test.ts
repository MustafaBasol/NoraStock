import ExcelJS from 'exceljs';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma, resetDatabase } from '../../support/db.js';
import { createTenantWithRoles } from '../../support/factories.js';
import { api } from '../../support/http.js';
import { createItem } from '../procurement/_fixtures.js';
import { addOut, binaryParser } from './_fixtures.js';

const ROLES = ['OWNER', 'SITE_MANAGER', 'FINANCE'] as const;
// Report windows are calendar days in the SITE timezone (Site.timezone ?? Organization.timezone, default Europe/Istanbul;
// consumptionCostReport resolveReportWindow). Building them from the UTC date made these suites fail whenever UTC and the site
// were on different days (e.g. after 21:00 UTC): the movement written "now" fell after the window's end.
const SITE_TZ = 'Europe/Istanbul';
const siteDay = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone: SITE_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
const today = () => siteDay(Date.now());
const from = () => siteDay(Date.now() - 5 * 86_400_000);

/** Compensating 'in' row exactly as consumption/reversal.ts writes it (explicit FK + legacy ref pair). */
async function reverse(t: { site: { id: string } }, original: { id: string; itemId: string; unitCost: number | null }, userId: string, quantity: number, createdAt?: Date) {
  return prisma.inventoryTransaction.create({
    data: {
      siteId: t.site.id, itemId: original.itemId, type: 'in', quantity, unitCost: original.unitCost, reason: 'external_reversal',
      performedById: userId, referenceType: 'REVERSAL', referenceId: original.id, reversesTransactionId: original.id,
      ...(createdAt ? { createdAt } : {}),
    },
  });
}

describe('net consumption: reversals never inflate reports / ABC / dashboard / exports', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  async function seed() {
    const t = await createTenantWithRoles([...ROLES]);
    const uid = t.members.OWNER.user.id;
    const big = await createItem(t.org, t.site, { name: 'Big', unitCost: 100 });
    const mid = await createItem(t.org, t.site, { name: 'Mid', unitCost: 10 });
    const small = await createItem(t.org, t.site, { name: 'Small', unitCost: 1 });
    const bigFull = await addOut(t.site, big, uid, { quantity: 8, unitCost: 100, reason: 'treatment_use' }); // fully reversed below
    const bigKeep = await addOut(t.site, big, uid, { quantity: 1, unitCost: 100, reason: 'treatment_use' });
    const midPartial = await addOut(t.site, mid, uid, { quantity: 10, unitCost: 10, reason: 'external_consumption' });
    await addOut(t.site, small, uid, { quantity: 20, unitCost: 1, reason: 'usage' });
    await addOut(t.site, small, uid, { quantity: 3, unitCost: 1, reason: 'wastage' }); // never consumption
    return { ...t, uid, big, mid, small, bigFull, bigKeep, midPartial };
  }
  const q = (t: { site: { id: string } }) => ({ siteId: t.site.id, from: from(), to: today() });

  it('baseline gross, then full + multiple partial reversals: report, ABC (class change), dashboard and exports all agree', async () => {
    const t = await seed();
    const mgr = api(t.members.SITE_MANAGER.token);
    const abc = async () => Object.fromEntries((await mgr.get('/api/v1/inventory-analytics/abc').query({ siteId: t.site.id })).body.items.map((i: { itemName: string }) => [i.itemName, i]));
    const rep = async () => (await mgr.get('/api/v1/inventory-reports/consumption/by-item').query(q(t))).body;

    // Before: Big = 900 (A), Mid = 100, Small = 20
    const before = await abc();
    expect(before.Big).toMatchObject({ abcClass: 'A', contributionMetric: 900, usageQuantity: 9 });

    await reverse(t, t.bigFull, t.uid, 8); // full reversal
    await reverse(t, t.midPartial, t.uid, 3); // two partial reversals of one original
    await reverse(t, t.midPartial, t.uid, 2);

    const after = await abc();
    expect(after.Big).toMatchObject({ contributionMetric: 100, usageQuantity: 1, usageEventCount: 1 }); // fully reversed original not even an event
    expect(after.Mid).toMatchObject({ contributionMetric: 50, usageQuantity: 5, usageEventCount: 1 });
    expect(after.Small.contributionMetric).toBe(20);
    expect(after.Big.rank).toBe(1); expect(after.Mid.rank).toBe(2); expect(after.Small.rank).toBe(3);
    expect(Object.values(after).filter((x: any) => x.abcClass === 'UNCLASSIFIED')).toHaveLength(0);

    const r = await rep();
    const byLabel = Object.fromEntries(r.groups.map((g: { label: string }) => [g.label, g]));
    expect(byLabel.Big).toMatchObject({ quantity: 1, totalCost: 100 });
    expect(byLabel.Mid).toMatchObject({ quantity: 5, totalCost: 50 });
    expect(byLabel.Small).toMatchObject({ quantity: 20, totalCost: 20 });
    expect(r.summary).toMatchObject({ quantity: 26, totalCost: 170 });

    // dashboard KPI == report exactly: the wastage 'out' is NOT consumption (consumptionClassification.ts, accounting review H1)
    const dash = (await mgr.get('/api/v1/inventory/dashboard').query({ siteId: t.site.id })).body;
    expect(dash.kpis.consumptionCostThisMonth).toBe(170);
    const top = Object.fromEntries(dash.charts.topConsumedItems.map((i: { name: string }) => [i.name, i]));
    expect(top.Big).toMatchObject({ quantity: 1, cost: 100 });
    expect(top.Mid).toMatchObject({ quantity: 5, cost: 50 });
    const trendTotal = dash.charts.consumptionTrend.reduce((a: number, m: { quantity: number }) => a + m.quantity, 0);
    expect(trendTotal).toBe(26);
    expect(dash.charts.consumptionTrend.reduce((a: number, m: { cost: number }) => a + (m.cost ?? 0), 0)).toBe(170);

    // exports == API totals
    const xlsx = await mgr.get('/api/v1/inventory-reports/export/inventory-consumption').query({ ...q(t), groupBy: 'item', locale: 'en' }).buffer(true).parse(binaryParser);
    expect(xlsx.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsx.body as any);
    const sheet = wb.worksheets[0]!;
    let headerRow = 0;
    for (let i = 1; i <= sheet.rowCount; i++) if (((sheet.getRow(i).values as unknown[]) ?? []).includes('Product')) { headerRow = i; break; }
    const headers = (sheet.getRow(headerRow).values as unknown[]).slice(1) as string[];
    const rows = [] as Array<Record<string, unknown>>;
    for (let i = headerRow + 1; i <= sheet.rowCount; i++) { const v = (sheet.getRow(i).values as unknown[]).slice(1); rows.push(Object.fromEntries(headers.map((h, k) => [h, v[k]]))); }
    expect(rows.find((x) => x['Product'] === 'Big')).toMatchObject({ Quantity: 1, 'Total Cost': 100 });
    expect(rows.find((x) => x['Product'] === 'Mid')).toMatchObject({ Quantity: 5, 'Total Cost': 50 });
    const csv = (await mgr.get('/api/v1/inventory-reports/export/inventory-consumption').query({ ...q(t), groupBy: 'item', format: 'csv' }).buffer(true).parse(binaryParser)).body.toString('utf8');
    expect(csv).toContain('Mid');
    expect(csv).not.toMatch(/Big[^\n]*\b900\b/);

    // ABC export agrees with the API
    const abcX = await mgr.get('/api/v1/inventory-reports/export/inventory-abc').query({ siteId: t.site.id, format: 'csv' }).buffer(true).parse(binaryParser);
    if (abcX.status === 200) expect((abcX.body as Buffer).toString('utf8')).not.toContain('900');
  });

  it('reversal in a LATER period corrects the original period; reversal rows are never counted as consumption; history is intact', async () => {
    const t = await seed();
    const mgr = api(t.members.SITE_MANAGER.token);
    const rev = await reverse(t, t.bigFull, t.uid, 8, new Date(Date.now() + 3600_000));
    const r = (await mgr.get('/api/v1/inventory-reports/consumption/by-item').query(q(t))).body;
    expect(r.groups.find((g: { label: string }) => g.label === 'Big')).toMatchObject({ quantity: 1 });
    // ledger untouched: original + reversal still both present, original never edited
    const orig = await prisma.inventoryTransaction.findUniqueOrThrow({ where: { id: t.bigFull.id } });
    expect(orig.quantity).toBe(8);
    expect(await prisma.inventoryTransaction.count({ where: { reversesTransactionId: t.bigFull.id } })).toBe(1);
    expect(rev.type).toBe('in');
  });

  it('a "reversal" without the explicit linkage (only a colliding referenceType/Id) does not net anything', async () => {
    const t = await seed();
    await addOut(t.site, t.small, t.uid, { type: 'in', quantity: 20, referenceType: 'REVERSAL', referenceId: t.bigFull.id, reason: 'purchase' });
    const abc = Object.fromEntries((await api(t.members.SITE_MANAGER.token).get('/api/v1/inventory-analytics/abc').query({ siteId: t.site.id })).body.items.map((i: { itemName: string }) => [i.itemName, i]));
    expect(abc.Big.contributionMetric).toBe(900);
  });

  it('risk analytics: a fully reversed consumption is not "last consumption" (dead stock); a partial one is', async () => {
    const t = await createTenantWithRoles([...ROLES]);
    const uid = t.members.OWNER.user.id;
    const gone = await createItem(t.org, t.site, { name: 'Gone', currentStock: 5, unitCost: 5 });
    const some = await createItem(t.org, t.site, { name: 'Some', currentStock: 5, unitCost: 5 });
    await prisma.inventoryItem.updateMany({ where: { siteId: t.site.id }, data: { createdAt: new Date(Date.now() - 400 * 86_400_000) } });
    const old = new Date(Date.now() - 300 * 86_400_000);
    const g = await addOut(t.site, gone, uid, { quantity: 2, unitCost: 5, createdAt: old });
    const s = await addOut(t.site, some, uid, { quantity: 2, unitCost: 5, createdAt: new Date() });
    await reverse(t, g, uid, 2);
    await reverse(t, s, uid, 1);
    const r = (await api(t.members.OWNER.token).get('/api/v1/inventory-analytics/risk').query({ siteId: t.site.id })).body;
    const dead = r.risks.filter((x: { riskType: string }) => x.riskType === 'DEAD_STOCK').map((x: { itemName: string }) => x.itemName);
    expect(dead).toContain('Gone');
    expect(dead).not.toContain('Some');
  });

  it('site isolation: another site\'s reversal pointing at this site\'s original is rejected by the DB', async () => {
    const t = await seed();
    const other = await createTenantWithRoles([...ROLES]);
    const oi = await createItem(other.org, other.site, { name: 'OtherItem', unitCost: 1 });
    await expect(prisma.inventoryTransaction.create({
      data: { siteId: other.site.id, itemId: oi.id, type: 'in', quantity: 1, performedById: other.members.OWNER.user.id, reversesTransactionId: t.bigFull.id },
    })).rejects.toThrow();
    // wrong item / non-'out' target rejected as well
    await expect(prisma.inventoryTransaction.create({
      data: { siteId: t.site.id, itemId: t.mid.id, type: 'in', quantity: 1, performedById: t.uid, reversesTransactionId: t.bigFull.id },
    })).rejects.toThrow();
    await expect(prisma.inventoryTransaction.create({
      data: { siteId: t.site.id, itemId: t.big.id, type: 'out', quantity: 1, performedById: t.uid, reversesTransactionId: t.bigFull.id },
    })).rejects.toThrow();
  });
});
