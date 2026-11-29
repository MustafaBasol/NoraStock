/**
 * Excel import — DB verification (NoraStock): dry-run vs commit, validation errors, idempotent re-import
 * (SKIP_DUPLICATE parcels never double stock), site scoping, permissions and entitlement.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { randomUUID } from 'node:crypto';
import { prisma, resetDatabase } from '../../support/db.js';
import { createMember, createOrganization, createSite, createTenantWithRoles } from '../../support/factories.js';
import { api } from './_app.js';
import { linkAllSites } from '../../support/integrationLinks.js';

const BASE = '/api/v1/inventory/import';
const HEADERS = ['name', 'category', 'unit', 'trackingType', 'openingStock', 'minimumStock', 'unitCost', 'supplier', 'barcode', 'gtin', 'lotNumber', 'manufactureDate', 'expiryDate', 'serialNumber', 'notes'];

async function workbook(rows: Array<Record<string, string | number>>, headers = HEADERS): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Stok');
  ws.addRow(headers);
  for (const r of rows) ws.addRow(headers.map((h) => r[h] ?? ''));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

const upload = (token: string, path: 'preview' | 'confirm', siteId: string, buf: Buffer, filename = 'stok.xlsx') =>
  api(token).post(`${BASE}/${path}`).query({ siteId }).attach('file', buf, filename);

describe('inventory import', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  async function tenant() {
    const t = await createTenantWithRoles(['WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF', 'SITE_MANAGER']);
    return { ...t, siteId: t.site.id, orgId: t.org.id, mgr: t.members.WAREHOUSE_MANAGER.token, staff: t.members.WAREHOUSE_STAFF.token };
  }

  it('template download is an xlsx with the documented columns', async () => {
    const t = await tenant();
    const res = await api(t.mgr).get(`${BASE}/template`).query({ siteId: t.siteId }).buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body as Parameters<typeof wb.xlsx.load>[0]);
    const header = wb.worksheets[0].getRow(1).values as unknown[];
    expect(String(header[1])).toContain('name');
  });

  it('permissions: staff (no inventory.product.manage) is 403 on all three routes; starter plan is 403 MODULE_NOT_ENTITLED', async () => {
    const t = await tenant();
    const buf = await workbook([{ name: 'X', category: 'consumable', unit: 'piece', openingStock: 1 }]);
    for (const res of [
      await api(t.staff).get(`${BASE}/template`).query({ siteId: t.siteId }),
      await upload(t.staff, 'preview', t.siteId, buf),
      await upload(t.staff, 'confirm', t.siteId, buf),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('INVENTORY_PERMISSION_DENIED');
    }
    expect(await prisma.inventoryItem.count()).toBe(0);

    const starter = await createTenantWithRoles(['WAREHOUSE_MANAGER'], { planCode: 'starter' });
    const ne = await upload(starter.members.WAREHOUSE_MANAGER.token, 'confirm', starter.site.id, buf);
    expect(ne.status).toBe(403);
    expect(ne.body.code).toBe('MODULE_NOT_ENTITLED');
  });

  it('dry-run (preview) validates and reports rows with ZERO database writes', async () => {
    const t = await tenant();
    const buf = await workbook([
      { name: 'Gloves', category: 'consumable', unit: 'box', trackingType: 'QUANTITY', openingStock: 10 },
      { name: '', category: 'consumable', unit: 'box', openingStock: 1 },
      { name: 'Lot item', category: 'consumable', unit: 'piece', trackingType: 'LOT', openingStock: 5 },
    ]);
    const res = await upload(t.mgr, 'preview', t.siteId, buf);
    expect(res.status).toBe(200);
    expect(res.body.totalRows).toBe(3);
    expect(res.body.validRows).toBe(1);
    expect(res.body.invalidRows).toBe(2);
    const invalid = res.body.rows.filter((r: { status: string }) => r.status === 'invalid');
    expect(invalid.every((r: { errors: string[] }) => r.errors.length > 0)).toBe(true);
    expect(await prisma.inventoryItem.count()).toBe(0);
    expect(await prisma.inventoryTransaction.count()).toBe(0);
    expect(await prisma.inventoryBatch.count()).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: 'inventory_import' } })).toBe(0);
  });

  it('commit applies valid rows only: item + opening movement (typed reference, outbox, audit), invalid rows are skipped and reported', async () => {
    const t = await tenant();
    const integration = await prisma.integrationClient.create({
      data: { kind: 'NORAMEDI', name: 'nm', issuer: `iss-${randomUUID()}`, status: 'ACTIVE', webhookUrl: 'https://example.invalid/hook' },
    });
    const tl = await prisma.integrationTenantLink.create({ data: { integrationId: integration.id, externalOrganizationId: 'x', organizationId: t.orgId, status: 'ACTIVE' } });
    await linkAllSites(integration.id, tl.id, t.orgId);

    const buf = await workbook([
      { name: 'Gloves', category: 'consumable', unit: 'box', trackingType: 'QUANTITY', openingStock: 10, minimumStock: 2, unitCost: 15, supplier: 'ACME' },
      { name: 'Implant X', category: 'implant', unit: 'piece', trackingType: 'LOT', openingStock: 4, lotNumber: 'LOT-1', expiryDate: '2030-01-31', unitCost: 100 },
      { name: '', category: 'consumable', unit: 'box', openingStock: 1 },
    ]);
    const res = await upload(t.mgr, 'confirm', t.siteId, buf);
    expect(res.status).toBe(200);
    expect(res.body.imported).toBe(2);
    expect(res.body.skipped).toBe(1);
    expect(res.body.skippedRows[0].rowNumber).toBe(4);

    const gloves = await prisma.inventoryItem.findFirstOrThrow({ where: { name: 'Gloves' } });
    expect(gloves).toMatchObject({ siteId: t.siteId, organizationId: t.orgId, currentStock: 10, minimumStock: 2, unitCost: 15, trackingType: 'QUANTITY' });
    const implant = await prisma.inventoryItem.findFirstOrThrow({ where: { name: 'Implant X' } });
    expect(implant.currentStock).toBe(4);
    const batch = await prisma.inventoryBatch.findFirstOrThrow({ where: { itemId: implant.id } });
    expect(batch).toMatchObject({ siteId: t.siteId, lotNo: 'LOT-1', quantity: 4, receivedQuantity: 4 });
    const txs = await prisma.inventoryTransaction.findMany({ where: { siteId: t.siteId }, orderBy: { createdAt: 'asc' } });
    expect(txs).toHaveLength(2);
    expect(txs.every((x) => x.type === 'in' && x.referenceType === 'INVENTORY_IMPORT')).toBe(true);
    expect(txs.find((x) => x.itemId === implant.id)?.batchId).toBe(batch.id);
    expect(await prisma.outboxEvent.count({ where: { eventType: 'stock.movement.recorded', siteId: t.siteId } })).toBe(2);
    const audit = await prisma.auditLog.findFirst({ where: { action: 'inventory_import' } });
    expect(audit).toMatchObject({ siteId: t.siteId, organizationId: t.orgId, actorUserId: t.members.WAREHOUSE_MANAGER.user.id });
    expect(audit?.metadata).toMatchObject({ imported: 2, skipped: 1 });
  });

  it('idempotent re-import: a lot parcel already registered is SKIP_DUPLICATE — stock is not doubled, nothing new is written', async () => {
    const t = await tenant();
    const buf = await workbook([{ name: 'Implant X', category: 'implant', unit: 'piece', trackingType: 'LOT', openingStock: 4, lotNumber: 'LOT-1', expiryDate: '2030-01-31' }]);
    const first = await upload(t.mgr, 'confirm', t.siteId, buf);
    expect(first.body.imported).toBe(1);
    const preview = await upload(t.mgr, 'preview', t.siteId, buf);
    expect(preview.body.rows[0].data.action).toBe('SKIP_DUPLICATE');
    const second = await upload(t.mgr, 'confirm', t.siteId, buf);
    expect(second.status).toBe(200);
    expect(second.body.imported).toBe(0);
    expect(second.body.skipped).toBe(1);
    expect(second.body.skippedRows[0].errors[0]).toContain('SKIP_DUPLICATE');
    const item = await prisma.inventoryItem.findFirstOrThrow({ where: { name: 'Implant X' } });
    expect(item.currentStock).toBe(4);
    expect(await prisma.inventoryItem.count()).toBe(1);
    expect(await prisma.inventoryBatch.count()).toBe(1);
    expect(await prisma.inventoryTransaction.count()).toBe(1);

    // A NEW lot of the same product attaches to the existing product and increments stock exactly once.
    const third = await upload(t.mgr, 'confirm', t.siteId, await workbook([{ name: 'Implant X', category: 'implant', unit: 'piece', trackingType: 'LOT', openingStock: 6, lotNumber: 'LOT-2', expiryDate: '2031-01-31' }]));
    expect(third.body.imported).toBe(1);
    expect(await prisma.inventoryItem.count()).toBe(1);
    expect((await prisma.inventoryItem.findFirstOrThrow({ where: { name: 'Implant X' } })).currentStock).toBe(10);
    expect(await prisma.inventoryBatch.count()).toBe(2);
  });

  it('tenant scope: the workbook never selects the site; products of another site are never matched or modified', async () => {
    const t = await tenant();
    const otherSite = await createSite(t.orgId);
    const foreign = await prisma.inventoryItem.create({ data: { siteId: otherSite.id, organizationId: t.orgId, name: 'Shared Name', currentStock: 50 } });
    // A workbook carrying a siteId column must not be able to redirect the import.
    const buf = await workbook([{ name: 'Shared Name', category: 'consumable', unit: 'box', trackingType: 'QUANTITY', openingStock: 3, siteId: otherSite.id } as never], [...HEADERS, 'siteId']);
    const res = await upload(t.mgr, 'confirm', t.siteId, buf);
    expect(res.status).toBe(200);
    expect(res.body.imported).toBe(1);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: foreign.id } })).currentStock).toBe(50);
    const mine = await prisma.inventoryItem.findMany({ where: { name: 'Shared Name', siteId: t.siteId } });
    expect(mine).toHaveLength(1);
    expect(mine[0].currentStock).toBe(3);
    expect(await prisma.inventoryTransaction.count({ where: { siteId: otherSite.id } })).toBe(0);

    // A manager of the other organization cannot import into this site.
    const org2 = await createOrganization();
    const intruder = await createMember(org2.id, { role: 'OWNER' });
    const denied = await upload(intruder.token, 'confirm', t.siteId, buf);
    expect([401, 403, 404]).toContain(denied.status);
  });

  it('file validation: missing file 400, non-xlsx 400, empty sheet 400, corrupt xlsx rejected with SPREADSHEET_REJECTED or 500-free error', async () => {
    const t = await tenant();
    const none = await api(t.mgr).post(`${BASE}/preview`).query({ siteId: t.siteId });
    expect(none.status).toBe(400);
    const txt = await api(t.mgr).post(`${BASE}/preview`).query({ siteId: t.siteId }).attach('file', Buffer.from('a,b'), { filename: 'x.csv', contentType: 'text/csv' });
    expect(txt.status).toBe(400);
    const empty = await upload(t.mgr, 'preview', t.siteId, await workbook([]));
    expect(empty.status).toBe(400);
    const corrupt = await upload(t.mgr, 'preview', t.siteId, Buffer.from('this is not a zip archive'));
    expect([400, 413]).toContain(corrupt.status);
    expect(corrupt.body.code).toBe('SPREADSHEET_REJECTED');
    expect(await prisma.inventoryItem.count()).toBe(0);
  });
});
