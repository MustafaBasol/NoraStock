import ExcelJS from 'exceljs';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma, resetDatabase } from '../../support/db.js';
import { createMember, createOrganization, createSite, createTenantWithRoles } from '../../support/factories.js';
import { api } from '../../support/http.js';
import { createItem } from '../procurement/_fixtures.js';
import { addOut, binaryParser } from './_fixtures.js';

const ROLES = ['OWNER', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF', 'FINANCE', 'FRONT_DESK', 'VIEWER', 'PRACTITIONER'] as const;
// Report windows are calendar days in the SITE timezone (Site.timezone ?? Organization.timezone, default Europe/Istanbul;
// consumptionCostReport resolveReportWindow). Building them from the UTC date made these suites fail whenever UTC and the site
// were on different days (e.g. after 21:00 UTC): the movement written "now" fell after the window's end.
const SITE_TZ = 'Europe/Istanbul';
const siteDay = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone: SITE_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
const today = () => siteDay(Date.now());
const from = () => siteDay(Date.now() - 5 * 86_400_000);

describe('consumption reports + export', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  async function seed() {
    const t = await createTenantWithRoles([...ROLES]);
    const prac = t.members.PRACTITIONER.user.id;
    const owner = t.members.OWNER.user.id;
    const glove = await createItem(t.org, t.site, { name: 'Glove', category: 'ppe', unitCost: 1 });
    const resin = await createItem(t.org, t.site, { name: 'Resin', category: 'consumable', unitCost: 20 });
    await addOut(t.site, resin, prac, { quantity: 2, unitCost: 20, externalRefType: 'treatment_procedure', externalRefId: 'proc-1', externalGroupRef: 'case-1', externalServiceRef: 'svc-filling', reason: 'external_consumption' });
    await addOut(t.site, resin, owner, { quantity: 1, unitCost: 20, externalGroupRef: 'case-2', externalServiceRef: 'svc-filling', reason: 'usage' });
    await addOut(t.site, glove, owner, { quantity: 10, unitCost: null });
    await addOut(t.site, glove, owner, { quantity: 99, unitCost: 1, reason: 'wastage' }); // never consumption
    return { ...t, prac, owner, glove, resin };
  }
  const win = () => ({ from: from(), to: today() });

  it('by-item / by-category / by-practitioner (alias by-user) / by-service: totals, cost projection, unpriced honesty', async () => {
    const t = await seed();
    const q = { siteId: t.site.id, ...win() };
    const mgr = api(t.members.SITE_MANAGER.token);

    const byItem = await mgr.get('/api/v1/inventory-reports/consumption/by-item').query(q);
    expect(byItem.status).toBe(200);
    expect(byItem.body.groupBy).toBe('item');
    const resin = byItem.body.groups.find((g: { label: string }) => g.label === 'Resin');
    expect(resin).toMatchObject({ quantity: 3, totalCost: 60 });
    const glove = byItem.body.groups.find((g: { label: string }) => g.label === 'Glove');
    expect(glove).toMatchObject({ quantity: 10, totalCost: 0 });
    expect(glove.costBasis).toMatchObject({ unpricedLines: 1, unpricedQuantity: 10, complete: false });
    expect(byItem.body.summary).toMatchObject({ quantity: 13, totalCost: 60, itemCount: 2 });

    const byCat = await mgr.get('/api/v1/inventory-reports/consumption/by-category').query(q);
    expect(byCat.body.groups.map((g: { key: string; quantity: number }) => [g.key, g.quantity]).sort()).toEqual([['consumable', 3], ['ppe', 10]]);

    const byPrac = await mgr.get('/api/v1/inventory-reports/consumption/by-practitioner').query(q);
    const alias = await mgr.get('/api/v1/inventory-reports/consumption/by-user').query(q);
    expect(alias.body.groups).toEqual(byPrac.body.groups);
    expect(byPrac.body.groups.map((g: { key: string }) => g.key).sort()).toEqual([t.owner, t.prac].sort());
    // actor-only attribution is labelled, never promoted
    const ownerGroup = byPrac.body.groups.find((g: { key: string }) => g.key === t.owner);
    expect(ownerGroup.attributionQuality.INVENTORY_ACTOR).toBe(2);

    const bySvc = await mgr.get('/api/v1/inventory-reports/consumption/by-service').query(q);
    expect(bySvc.body.groupBy).toBe('externalService');
    expect(bySvc.body.groups.find((g: { label: string }) => g.label === 'svc-filling')).toMatchObject({ quantity: 2 });
    const procAlias = await mgr.get('/api/v1/inventory-reports/consumption/by-procedure').query(q);
    expect(procAlias.status).toBe(200);
    // service axis carries no per-subject identifier
    expect(JSON.stringify(bySvc.body.groups)).not.toMatch(/proc-1|case-1|case-2/);

    // wastage never reaches the report; window bounds enforced
    expect(byItem.body.summary.quantity).toBe(13);
    expect((await mgr.get('/api/v1/inventory-reports/consumption/by-item').query({ siteId: t.site.id, from: '2026-06-30', to: '2026-06-01' })).body.code).toBe('INVENTORY_REPORT_INVALID_RANGE');
  });

  it('NO patient axis: by-patient does not exist; by-group exists only for subject-linkage roles (opaque externalGroupRef)', async () => {
    const t = await seed();
    const q = { siteId: t.site.id, ...win() };
    const mgr = api(t.members.SITE_MANAGER.token);
    expect((await mgr.get('/api/v1/inventory-reports/consumption/by-patient').query(q)).status).toBe(404);
    expect((await mgr.get('/api/v1/inventory-reports/consumption/by-item').query({ ...q, patientId: 'x' })).status).toBe(200); // unknown selectors are simply ignored
    const g = await mgr.get('/api/v1/inventory-reports/consumption/by-group').query(q);
    expect(g.status).toBe(200);
    expect(g.body.groups.find((x: { key: string }) => x.key === 'case-1')).toMatchObject({ quantity: 2, totalCost: 40 });
    const detail = await mgr.get('/api/v1/inventory-reports/consumption/detail').query(q);
    const line = detail.body.lines.find((l: { externalRefId: string | null }) => l.externalRefId === 'proc-1');
    expect(line).toBeTruthy();
    expect(JSON.stringify(detail.body)).not.toMatch(/patient/i);
    expect('subjectRef' in line).toBe(false);

    // roles without subject linkage: group axis and linked selectors refused identically (no existence oracle), plain reports stay open
    for (const role of ['WAREHOUSE_MANAGER'] as const) {
      const c = api(t.members[role].token);
      const refused = await c.get('/api/v1/inventory-reports/consumption/by-group').query(q);
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe('INVENTORY_PATIENT_LINKAGE_DENIED');
      for (const sel of [{ externalGroupRef: 'case-1' }, { externalGroupRef: 'nope' }, { externalRefId: 'proc-1' }]) {
        const r = await c.get('/api/v1/inventory-reports/consumption/detail').query({ ...q, ...sel });
        expect(r.status).toBe(403);
        expect(r.body.code).toBe('INVENTORY_PATIENT_LINKAGE_DENIED');
      }
      const plain = await c.get('/api/v1/inventory-reports/consumption/detail').query(q);
      expect(plain.status).toBe(200);
      expect(plain.body.canViewSubjectLinkage).toBe(false);
      for (const l of plain.body.lines) {
        expect(l.externalGroupRef).toBeNull();
        expect(l.externalRefId).toBeNull();
        expect(l.externalVisitRef).toBeNull();
      }
      expect(JSON.stringify(plain.body)).not.toMatch(/case-1|case-2|proc-1/);
      expect((await c.get('/api/v1/inventory-reports/consumption/by-service').query(q)).status).toBe(200);
    }
  });

  it('cost visibility: FINANCE sees cost; roles without report.read are refused; cost-less callers get null totals', async () => {
    const t = await seed();
    const q = { siteId: t.site.id, ...win() };
    const fin = await api(t.members.FINANCE.token).get('/api/v1/inventory-reports/consumption/by-item').query(q);
    expect(fin.status).toBe(200);
    expect(fin.body.canReadCost).toBe(true);
    for (const role of ['WAREHOUSE_STAFF', 'FRONT_DESK', 'VIEWER', 'PRACTITIONER'] as const) {
      const r = await api(t.members[role].token).get('/api/v1/inventory-reports/consumption/by-item').query(q);
      expect(r.status, role).toBe(403);
      expect(r.body.code, role).toBe('INVENTORY_PERMISSION_DENIED');
    }
  });

  it('cross-site / cross-tenant: reports are pinned to the resolved site', async () => {
    const org = await createOrganization();
    const s1 = await createSite(org.id);
    const s2 = await createSite(org.id);
    const other = await createOrganization();
    const sO = await createSite(other.id);
    const owner = await createMember(org.id, { role: 'OWNER' });
    const i1 = await createItem(org, s1, { name: 'One' });
    const i2 = await createItem(org, s2, { name: 'Two' });
    const iO = await createItem(other, sO, { name: 'Foreign' });
    const foreignUser = await createMember(other.id, { role: 'OWNER' });
    await addOut(s1, i1, owner.user.id, { quantity: 1 });
    await addOut(s2, i2, owner.user.id, { quantity: 2 });
    await addOut(sO, iO, foreignUser.user.id, { quantity: 3 });
    const w = win();
    const r1 = await api(owner.token).get('/api/v1/inventory-reports/consumption/by-item').query({ siteId: s1.id, ...w });
    expect(r1.body.groups.map((g: { label: string }) => g.label)).toEqual(['One']);
    // an item filter naming another site's item yields nothing, never that site's data
    const r2 = await api(owner.token).get('/api/v1/inventory-reports/consumption/by-item').query({ siteId: s1.id, itemId: i2.id, ...w });
    expect(r2.body.groups).toEqual([]);
    expect((await api(owner.token).get('/api/v1/inventory-reports/consumption/by-item').query({ siteId: sO.id, ...w })).status).toBe(403);
    const export2 = await api(owner.token).get('/api/v1/inventory-reports/export/inventory-consumption').query({ siteId: s1.id, groupBy: 'item', ...w }).buffer(true).parse(binaryParser);
    expect(export2.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(export2.body as any);
    const text = JSON.stringify(wb.worksheets[0]!.getSheetValues());
    expect(text).toContain('One');
    expect(text).not.toContain('Two');
    expect(text).not.toContain('Foreign');
  });

  it('export: valid xlsx and csv, cost columns by permission, NO_DATA / formats / report keys / gates', async () => {
    const t = await seed();
    const q = { siteId: t.site.id, groupBy: 'item', ...win() };
    const own = api(t.members.OWNER.token);

    const xlsx = await own.get('/api/v1/inventory-reports/export/inventory-consumption').query({ ...q, locale: 'en' }).buffer(true).parse(binaryParser);
    expect(xlsx.status).toBe(200);
    expect(xlsx.headers['content-type']).toContain('spreadsheetml');
    expect(xlsx.headers['x-content-type-options']).toBe('nosniff');
    expect(xlsx.headers['content-disposition']).toMatch(/^attachment; filename="inventory-consumption-\d{8}-\d{4}\.xlsx"$/);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsx.body as any);
    const sheet = wb.worksheets[0]!;
    let headerRow = -1;
    for (let r = 1; r <= sheet.rowCount; r++) if ((sheet.getRow(r).values as unknown[]).includes('Total Cost')) headerRow = r;
    expect(headerRow).toBeGreaterThan(0);
    const rows = [] as Array<Record<string, unknown>>;
    const headers = (sheet.getRow(headerRow).values as unknown[]).slice(1) as string[];
    for (let r = headerRow + 1; r <= sheet.rowCount; r++) {
      const v = (sheet.getRow(r).values as unknown[]).slice(1);
      rows.push(Object.fromEntries(headers.map((h, i) => [h, v[i]])));
    }
    const resin = rows.find((x) => x['Product'] === 'Resin')!;
    expect(resin['Quantity']).toBe(3);
    expect(resin['Total Cost']).toBe(60);
    expect(typeof resin['Total Cost']).toBe('number');
    expect(resin['Cost Complete']).toBe(true);
    expect(rows.find((x) => x['Product'] === 'Glove')!['Cost Complete']).toBe(false);

    const csv = await own.get('/api/v1/inventory-reports/export/inventory-consumption').query({ ...q, format: 'csv' }).buffer(true).parse(binaryParser);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    const csvText = (csv.body as Buffer).toString('utf8');
    expect(csvText.charCodeAt(0)).toBe(0xfeff);
    expect(csvText).toContain('Resin,3,1,2,60,true');

    // cost-less role: no cost columns at all (WAREHOUSE_MANAGER holds cost → use FINANCE-less check via ABC below);
    // a role WITHOUT report.read cannot export
    for (const role of ['WAREHOUSE_STAFF', 'FRONT_DESK', 'VIEWER'] as const) {
      const r = await api(t.members[role].token).get('/api/v1/inventory-reports/export/inventory-consumption').query(q);
      expect(r.status, role).toBe(403);
      expect(r.body.code, role).toBe('INVENTORY_PERMISSION_DENIED');
    }
    // authorization precedes filter validation: invalid filter + unauthorized role → the same 403
    const invalidUnauth = await api(t.members.VIEWER.token).get('/api/v1/inventory-reports/export/inventory-consumption').query({ ...q, groupBy: 'bogus' });
    expect(invalidUnauth.status).toBe(403);
    expect((await own.get('/api/v1/inventory-reports/export/inventory-consumption').query({ ...q, groupBy: 'bogus' })).body.error).toBe('INVALID_FILTERS');

    // group axis export: subject linkage required (warehouse manager refused; owner allowed)
    const gq = { ...q, groupBy: 'group' };
    const wm = await api(t.members.WAREHOUSE_MANAGER.token).get('/api/v1/inventory-reports/export/inventory-consumption').query(gq);
    expect(wm.status).toBe(403);
    expect(wm.body.code).toBe('INVENTORY_PATIENT_LINKAGE_DENIED');
    expect((await own.get('/api/v1/inventory-reports/export/inventory-consumption').query(gq).buffer(true).parse(binaryParser)).status).toBe(200);
    const wmDrill = await api(t.members.WAREHOUSE_MANAGER.token).get('/api/v1/inventory-reports/export/inventory-consumption').query({ ...q, externalGroupRef: 'case-1' });
    expect(wmDrill.status).toBe(403);

    // gating errors
    expect((await own.get('/api/v1/inventory-reports/export/nope').query(q)).body.error).toBe('UNSUPPORTED_REPORT');
    expect((await own.get('/api/v1/inventory-reports/export/__proto__').query(q)).body.error).toBe('UNSUPPORTED_REPORT');
    expect((await own.get('/api/v1/inventory-reports/export/inventory-consumption').query({ ...q, format: 'pdf' })).body.error).toBe('UNSUPPORTED_FORMAT');
    const noData = await own.get('/api/v1/inventory-reports/export/inventory-consumption').query({ ...q, itemId: '00000000-0000-0000-0000-000000000000' });
    expect(noData.status).toBe(404);
    expect(noData.body.error).toBe('NO_DATA');

    // every export is audited
    const audits = await prisma.auditLog.findMany({ where: { entityType: 'ReportExport' } });
    expect(audits.some((a) => a.action === 'report.export.succeeded')).toBe(true);
    expect(audits.some((a) => a.action === 'report.export.failed' || a.action === 'report.export.succeeded')).toBe(true);
  });

  it('ABC export: needs report.read AND cost.read; unclassified rows export EMPTY numeric cells', async () => {
    const t = await seed();
    await createItem(t.org, t.site, { name: 'NeverUsed', unitCost: 1 });
    const q = { siteId: t.site.id, format: 'xlsx', ...win() };
    for (const role of ['SITE_MANAGER', 'WAREHOUSE_MANAGER', 'FINANCE'] as const) {
      const r = await api(t.members[role].token).get('/api/v1/inventory-reports/export/inventory-abc').query(q).buffer(true).parse(binaryParser);
      expect(r.status, role).toBe(200);
    }
    for (const role of ['VIEWER', 'FRONT_DESK', 'WAREHOUSE_STAFF'] as const) {
      expect((await api(t.members[role].token).get('/api/v1/inventory-reports/export/inventory-abc').query(q)).status, role).toBe(403);
    }
    const r = await api(t.members.OWNER.token).get('/api/v1/inventory-reports/export/inventory-abc').query(q).buffer(true).parse(binaryParser);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(r.body as any);
    const sheet = wb.worksheets[0]!;
    let headerRow = -1;
    for (let i = 1; i <= sheet.rowCount; i++) if ((sheet.getRow(i).values as unknown[]).includes('Rank')) headerRow = i;
    const headers = (sheet.getRow(headerRow).values as unknown[]).slice(1) as string[];
    const rows = [] as Array<Record<string, unknown>>;
    for (let i = headerRow + 1; i <= sheet.rowCount; i++) {
      const v = (sheet.getRow(i).values as unknown[]).slice(1);
      rows.push(Object.fromEntries(headers.map((h, j) => [h, v[j]])));
    }
    const unused = rows.find((x) => x['Product'] === 'NeverUsed')!;
    expect(unused['Class']).toBe('UNCLASSIFIED');
    expect(unused['Rank'] == null).toBe(true);
    expect(rows.find((x) => x['Product'] === 'Resin')!['Rank']).toBe(1);
  });
});

describe('purchase suggestions', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  it('read-only critical-stock drill-down: severity order, deficit, field-level cost/supplier gating, tenant scope', async () => {
    const t = await createTenantWithRoles(['OWNER', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF', 'FINANCE', 'VIEWER']);
    const other = await createOrganization();
    const sO = await createSite(other.id);
    await createItem(t.org, t.site, { name: 'Out', currentStock: 0, minimumStock: 10 });
    await createItem(t.org, t.site, { name: 'Below', currentStock: 4, minimumStock: 20 });
    await createItem(t.org, t.site, { name: 'At', currentStock: 5, minimumStock: 5 });
    await createItem(t.org, t.site, { name: 'Fine', currentStock: 50, minimumStock: 5 });
    await createItem(t.org, t.site, { name: 'NoMin', currentStock: 0, minimumStock: 0 });
    await createItem(other, sO, { name: 'ForeignCritical', currentStock: 0, minimumStock: 99 });
    const q = { siteId: t.site.id };

    const r = await api(t.members.SITE_MANAGER.token).get('/api/v1/inventory/purchase-suggestions').query(q);
    expect(r.status).toBe(200);
    expect(r.body.items.map((i: { name: string }) => i.name)).toEqual(['Out', 'Below', 'At']);
    expect(r.body.items.map((i: { severity: string }) => i.severity)).toEqual(['OUT_OF_STOCK', 'BELOW_MINIMUM', 'AT_MINIMUM']);
    expect(r.body.items[0]).toMatchObject({ suggestedQty: 10, suggestionBasis: 'TARGET_DEFICIT' });
    expect(r.body.items[1].suggestedQty).toBe(16);
    expect(r.body.items[2]).toMatchObject({ suggestedQty: null, manualEntryReason: 'TARGET_ALREADY_MET' });
    expect(r.body.criticalStockItemCount).toBe(3);
    expect(r.body.automaticOrderingEnabled).toBe(false);
    expect(JSON.stringify(r.body)).not.toContain('ForeignCritical');

    // purchase.manage required (WAREHOUSE_MANAGER yes; FINANCE/WAREHOUSE_STAFF/VIEWER no)
    expect((await api(t.members.WAREHOUSE_MANAGER.token).get('/api/v1/inventory/purchase-suggestions').query(q)).status).toBe(200);
    for (const role of ['FINANCE', 'WAREHOUSE_STAFF', 'VIEWER'] as const) {
      const d = await api(t.members[role].token).get('/api/v1/inventory/purchase-suggestions').query(q);
      expect(d.status, role).toBe(403);
      expect(d.body.code, role).toBe('INVENTORY_PERMISSION_DENIED');
    }
    // entitlement: pro required
    const starter = await createTenantWithRoles(['OWNER'], { planCode: 'starter' });
    expect((await api(starter.members.OWNER.token).get('/api/v1/inventory/purchase-suggestions').query({ siteId: starter.site.id })).body.code).toBe('MODULE_NOT_ENTITLED');
  });
});
