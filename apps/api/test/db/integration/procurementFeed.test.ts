// GET /api/integration/v1/procurement (contract v1.3.0) — keyset feed of suppliers / locations / purchaseInvoices per linked site.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { createMember } from '../../support/factories.js';
import { createIntegration, createItem, federatedToken, provisionTenant, serviceToken, type TestIntegration } from './helpers.js';

let integ: TestIntegration;
let t: Awaited<ReturnType<typeof provisionTenant>>;
let owner: { token: string; userId: string }; // federated OWNER (DELEGATED), cost-capable
let dentist: string; // federated PRACTITIONER at s1 only (inventory.read, no inventory.cost.read)

const PATH = '/api/integration/v1/procurement';
const SECRET = 'KVKK-SECRET-FREE-TEXT';
const feed = (token: string, q: Record<string, unknown>) => api(token).get(PATH).query(q);

const SUPPLIER_KEYS = ['address', 'contactName', 'createdAt', 'email', 'id', 'isActive', 'name', 'paymentTermDays', 'phone', 'taxNumber', 'taxOffice', 'updatedAt'];
const LOCATION_KEYS = ['createdAt', 'id', 'isActive', 'isDefault', 'name', 'normalizedName', 'updatedAt'];
const INVOICE_KEYS = [
  'approvedAt', 'approvedById', 'cancelledAt', 'cancelledById', 'changedAt', 'createdAt', 'createdById', 'currency', 'dueDate', 'id', 'invoiceDate',
  'invoiceNo', 'items', 'receivingLocationId', 'status', 'subtotal', 'supplierId', 'total', 'updatedAt', 'vatAmount',
];
const ITEM_KEYS = [
  'batchLotNo', 'createdAt', 'description', 'expiryDate', 'id', 'inventoryItemId', 'lineTotal', 'manufactureDate', 'quantity', 'quantityInBaseUnit',
  'serialNo', 'serialNumbers', 'unitId', 'unitPrice', 'updatedAt', 'vatRate',
];

beforeEach(async () => {
  await resetDatabase();
  integ = await createIntegration({ webhookUrl: 'http://127.0.0.1:9/hook', webhookSecret: 'whsec_test' });
  t = await provisionTenant(integ);
  const o = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'owner' });
  owner = { token: o.token, userId: o.userId };
  dentist = (await federatedToken(integ, { org: t.extOrg, sub: 'dentist', siteRoles: [{ site: 's1', role: 'DENTIST' }] })).token;
});
afterAll(() => prisma.$disconnect());

const supplier = (siteId = t.s1, over: Record<string, unknown> = {}) =>
  prisma.supplier.create({ data: { siteId, name: `Sup ${randomUUID().slice(0, 8)}`, taxNumber: '1234567890', notes: SECRET, paymentTermDays: 30, ...over } });
const location = (siteId = t.s1, name = `Loc ${randomUUID().slice(0, 8)}`) =>
  prisma.inventoryLocation.create({ data: { siteId, name, normalizedName: name.toLowerCase() } });

const UNIT_KEYS = ['abbreviation', 'allowsFractionalQuantity', 'createdAt', 'id', 'isActive', 'name', 'updatedAt'];
const CUSTODY_KEYS = ['batchId', 'createdAt', 'custodianUserId', 'id', 'isActive', 'itemId', 'lastEventAt', 'location', 'pendingAcceptanceForUserId', 'physicalLocationId', 'qrCode', 'quantity', 'updatedAt'];
const SESSION_KEYS = ['approvedAt', 'approvedById', 'category', 'changedAt', 'createdAt', 'id', 'lines', 'locationId', 'scopeType', 'startedById', 'status', 'submittedAt', 'updatedAt'];
const LINE_KEYS = ['adjustmentTransactionId', 'batchId', 'countedQuantity', 'createdAt', 'expectedQuantity', 'id', 'itemId', 'updatedAt'];
const ALL_ENTITIES = ['suppliers', 'locations', 'purchaseInvoices', 'units', 'countSessions', 'custodyRecords'] as const;

const unit = (siteId = t.s1) => {
  const n = randomUUID().slice(0, 8);
  return prisma.inventoryUnit.create({ data: { siteId, name: `Unit ${n}`, abbreviation: `u${n}` } });
};
async function custody(siteId = t.s1, over: Record<string, unknown> = {}) {
  const orgId = siteId === t.s1 || siteId === t.s2 ? t.organizationId : (await prisma.site.findUniqueOrThrow({ where: { id: siteId } })).organizationId;
  const item = await createItem(siteId, orgId);
  return prisma.inventoryCustodyRecord.create({ data: { siteId, itemId: item.id, qrCode: `QR-${randomUUID()}`, quantity: 1.5, ...over } });
}
async function countSession(opts: { siteId?: string; status?: string; lines?: number } = {}) {
  const siteId = opts.siteId ?? t.s1;
  const orgId = siteId === t.s1 || siteId === t.s2 ? t.organizationId : (await prisma.site.findUniqueOrThrow({ where: { id: siteId } })).organizationId;
  const item = await createItem(siteId, orgId);
  const status = opts.status ?? 'approved';
  return prisma.inventoryCountSession.create({
    data: {
      siteId,
      status,
      notes: SECRET,
      reconciliationReason: SECRET,
      startedById: owner.userId,
      ...(status !== 'open' ? { submittedAt: new Date() } : {}),
      ...(status === 'approved' ? { approvedAt: new Date(), approvedById: owner.userId } : {}),
      lines: {
        create: Array.from({ length: opts.lines ?? 1 }, () => ({ siteId, itemId: item.id, expectedQuantity: 10, countedQuantity: 8.25, note: SECRET })),
      },
    },
    include: { lines: true },
  });
}

async function invoice(opts: { siteId?: string; status?: string; lines?: number } = {}) {
  const siteId = opts.siteId ?? t.s1;
  const orgId = siteId === t.s1 || siteId === t.s2 ? t.organizationId : (await prisma.site.findUniqueOrThrow({ where: { id: siteId } })).organizationId;
  const sup = await supplier(siteId);
  const item = await createItem(siteId, orgId);
  const status = opts.status ?? 'approved';
  return prisma.purchaseInvoice.create({
    data: {
      siteId,
      supplierId: sup.id,
      invoiceNo: `INV-${randomUUID().slice(0, 8)}`,
      invoiceDate: new Date('2026-06-01T00:00:00.000Z'),
      subtotal: 100.1,
      vatAmount: 20.02,
      total: 120.12,
      status,
      notes: SECRET,
      documentKey: `docs/${SECRET}.pdf`,
      createdById: owner.userId,
      ...(status === 'approved' ? { approvedAt: new Date(), approvedById: owner.userId } : {}),
      items: {
        create: Array.from({ length: opts.lines ?? 1 }, (_, i) => ({
          siteId,
          inventoryItemId: item.id,
          description: `line ${i}`,
          quantity: 2.5,
          unitPrice: 40.04,
          vatRate: 0.2,
          lineTotal: 120.12,
          batchLotNo: `LOT-${i}`,
        })),
      },
    },
    include: { items: true },
  });
}

async function setUpdatedAt(table: 'Supplier' | 'InventoryLocation' | 'PurchaseInvoice' | 'PurchaseInvoiceItem' | 'InventoryUnit' | 'InventoryCountSession' | 'InventoryCountLine' | 'InventoryCustodyRecord', ids: string[], at: Date) {
  await prisma.$executeRaw`UPDATE ${Prisma.raw(`"${table}"`)} SET "updatedAt" = (${at.toISOString()}::timestamptz AT TIME ZONE 'UTC') WHERE id = ANY(${ids}::text[])`;
}

type Page = { entity: string; rows: Array<Record<string, unknown> & { id: string }>; nextCursor: string | null; hasMore: boolean };
async function readAll(token: string, q: Record<string, unknown>, limit: number) {
  const rows: Page['rows'] = [];
  let cursor: string | null = null;
  let pages = 0;
  let last: Page;
  for (;;) {
    const res: import('supertest').Response = await feed(token, { ...q, limit, ...(cursor ? { cursor } : {}) });
    expect(res.status).toBe(200);
    last = res.body as Page;
    expect(last.rows.length).toBeLessThanOrEqual(limit);
    rows.push(...last.rows);
    pages++;
    if (!last.hasMore) break;
    expect(last.rows.length).toBe(limit);
    cursor = last.nextCursor;
    if (pages > 50) throw new Error('feed did not terminate');
  }
  return { rows, pages, finalCursor: last.nextCursor };
}
const keyOf = (r: Record<string, unknown>, entity: string) => [String(entity === 'purchaseInvoices' || entity === 'countSessions' ? r.changedAt : r.updatedAt), String(r.id)] as const;
function expectStrictlyAscending(rows: Page['rows'], entity: string) {
  for (let i = 1; i < rows.length; i++) {
    const [ta, ia] = keyOf(rows[i - 1]!, entity);
    const [tb, ib] = keyOf(rows[i]!, entity);
    expect(ta < tb || (ta === tb && ia < ib), `row ${i} out of order`).toBe(true);
  }
}
const decode = (c: string) => JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as { t: string; i: string };

describe('suppliers / locations: keyset pagination', () => {
  it('pages ascending by (updatedAt, id) across equal timestamps, completely, without duplicates; site-scoped; no notes', async () => {
    const T0 = new Date('2026-07-01T10:00:00.000Z');
    const sameTs = await Promise.all(Array.from({ length: 5 }, () => supplier()));
    const later = await Promise.all(Array.from({ length: 3 }, () => supplier()));
    await setUpdatedAt('Supplier', sameTs.map((s) => s.id), T0);
    for (const [i, s] of later.entries()) await setUpdatedAt('Supplier', [s.id], new Date(T0.getTime() + (i + 1) * 1000));
    // other site of the same tenant + another tenant: never in the s1 feed
    await supplier(t.s2);
    const t2 = await provisionTenant(integ, 'org-2', 'b-');
    await supplier(t2.s1);

    for (const limit of [1, 2, 3, 200]) {
      const { rows, finalCursor } = await readAll(owner.token, { siteRef: 's1', entity: 'suppliers' }, limit);
      expect(rows).toHaveLength(8);
      expect(new Set(rows.map((r) => r.id)).size).toBe(8);
      expect(new Set(rows.map((r) => r.id))).toEqual(new Set([...sameTs, ...later].map((s) => s.id)));
      expectStrictlyAscending(rows, 'suppliers');
      expect(rows.slice(0, 5).every((r) => r.updatedAt === T0.toISOString())).toBe(true);
      expect(decode(finalCursor!)).toEqual({ t: rows[7]!.updatedAt, i: rows[7]!.id });
    }
    const { rows } = await readAll(owner.token, { siteRef: 's1', entity: 'suppliers' }, 200);
    for (const r of rows) expect(Object.keys(r).sort()).toEqual(SUPPLIER_KEYS);
    expect(JSON.stringify(rows)).not.toContain(SECRET);
    expect(rows[0]).toMatchObject({ taxNumber: '1234567890', paymentTermDays: 30, isActive: true });
    // the other site has its own feed
    const s2 = await feed(owner.token, { siteRef: 's2', entity: 'suppliers' });
    expect(s2.body.rows).toHaveLength(1);
  });

  it('exclusive cursor: an empty page echoes the input cursor; overlapSeconds re-delivers the window behind it; an update re-surfaces a row', async () => {
    const a = await supplier();
    const b = await supplier();
    const full = await readAll(owner.token, { siteRef: 's1', entity: 'suppliers' }, 200);
    expect(full.rows).toHaveLength(2);
    const cursor = full.finalCursor!;
    const empty = await feed(owner.token, { siteRef: 's1', entity: 'suppliers', cursor });
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ entity: 'suppliers', rows: [], nextCursor: cursor, hasMore: false });
    // no cursor + nothing at all → nextCursor null
    expect((await feed(owner.token, { siteRef: 's2', entity: 'suppliers' })).body).toEqual({ entity: 'suppliers', rows: [], nextCursor: null, hasMore: false });

    // A row committed "behind" the cursor (late transaction): invisible without overlap, re-delivered with it.
    const late = await supplier();
    const behind = new Date(new Date(decode(cursor).t).getTime() - 10_000);
    await setUpdatedAt('Supplier', [late.id], behind);
    expect((await feed(owner.token, { siteRef: 's1', entity: 'suppliers', cursor })).body.rows).toHaveLength(0);
    const overlap = await feed(owner.token, { siteRef: 's1', entity: 'suppliers', cursor, overlapSeconds: 60 });
    expect(overlap.status).toBe(200);
    expect(new Set(overlap.body.rows.map((r: { id: string }) => r.id))).toEqual(new Set([a.id, b.id, late.id]));
    const small = await feed(owner.token, { siteRef: 's1', entity: 'suppliers', cursor, overlapSeconds: 5 });
    expect(new Set(small.body.rows.map((r: { id: string }) => r.id))).toEqual(new Set([a.id, b.id])); // window [t-5s, …): `late` is older

    // An update moves the row past the cursor.
    await prisma.supplier.update({ where: { id: a.id }, data: { phone: '+90 555 000 00 00' } });
    const changed = await feed(owner.token, { siteRef: 's1', entity: 'suppliers', cursor });
    expect(changed.body.rows.map((r: { id: string }) => r.id)).toEqual([a.id]);
    expect(changed.body.rows[0].phone).toBe('+90 555 000 00 00');
  });

  it('locations: same keyset contract, exact row shape, rename re-surfaces', async () => {
    const before = await prisma.inventoryLocation.count({ where: { siteId: t.s1 } });
    const locs = await Promise.all(Array.from({ length: 4 }, () => location()));
    await setUpdatedAt('InventoryLocation', locs.slice(0, 3).map((l) => l.id), new Date('2026-07-01T10:00:00.000Z'));
    await location(t.s2);
    const { rows, finalCursor } = await readAll(owner.token, { siteRef: 's1', entity: 'locations' }, 2);
    expect(rows).toHaveLength(before + 4);
    expect(new Set(rows.map((r) => r.id)).size).toBe(before + 4);
    expectStrictlyAscending(rows, 'locations');
    for (const r of rows) expect(Object.keys(r).sort()).toEqual(LOCATION_KEYS);
    await prisma.inventoryLocation.update({ where: { id: locs[0]!.id }, data: { name: 'Depo 2', normalizedName: 'depo 2' } });
    const next = await feed(owner.token, { siteRef: 's1', entity: 'locations', cursor: finalCursor });
    expect(next.body.rows).toEqual([expect.objectContaining({ id: locs[0]!.id, name: 'Depo 2', normalizedName: 'depo 2' })]);
  });
});

describe('purchaseInvoices', () => {
  it('pages by changedAt = GREATEST(invoice.updatedAt, max(item.updatedAt)) across equal timestamps; drafts excluded; exact shape; numbers', async () => {
    const T0 = new Date('2026-07-01T10:00:00.000Z');
    const eq = await Promise.all(Array.from({ length: 4 }, () => invoice({ lines: 2 })));
    for (const inv of eq) {
      await setUpdatedAt('PurchaseInvoice', [inv.id], T0);
      await setUpdatedAt('PurchaseInvoiceItem', inv.items.map((i) => i.id), new Date(T0.getTime() - 60_000));
    }
    // invoice row older, but one line newer → changedAt = the line's updatedAt
    const lineNewer = await invoice({ lines: 2 });
    await setUpdatedAt('PurchaseInvoice', [lineNewer.id], new Date(T0.getTime() - 3_600_000));
    await setUpdatedAt('PurchaseInvoiceItem', [lineNewer.items[0]!.id], new Date(T0.getTime() - 3_600_000));
    await setUpdatedAt('PurchaseInvoiceItem', [lineNewer.items[1]!.id], new Date(T0.getTime() + 5_000));
    const cancelled = await invoice({ status: 'cancelled' });
    await setUpdatedAt('PurchaseInvoice', [cancelled.id], new Date(T0.getTime() + 10_000));
    await setUpdatedAt('PurchaseInvoiceItem', cancelled.items.map((i) => i.id), new Date(T0.getTime() + 10_000));
    const draft = await invoice({ status: 'draft' });
    await invoice({ siteId: t.s2 });

    for (const limit of [1, 3, 200]) {
      const { rows } = await readAll(owner.token, { siteRef: 's1', entity: 'purchaseInvoices' }, limit);
      expect(rows).toHaveLength(6);
      expect(new Set(rows.map((r) => r.id)).size).toBe(6);
      expect(rows.some((r) => r.id === draft.id)).toBe(false);
      expectStrictlyAscending(rows, 'purchaseInvoices');
      expect(rows.slice(0, 4).every((r) => r.changedAt === T0.toISOString())).toBe(true);
      expect(rows[4]).toMatchObject({ id: lineNewer.id, changedAt: new Date(T0.getTime() + 5_000).toISOString(), updatedAt: new Date(T0.getTime() - 3_600_000).toISOString() });
      expect(rows[5]).toMatchObject({ id: cancelled.id, status: 'cancelled' });
    }
    const { rows } = await readAll(owner.token, { siteRef: 's1', entity: 'purchaseInvoices' }, 200);
    for (const r of rows) {
      expect(Object.keys(r).sort()).toEqual(INVOICE_KEYS);
      for (const it of r.items as Array<Record<string, unknown>>) expect(Object.keys(it).sort()).toEqual(ITEM_KEYS);
    }
    expect(JSON.stringify(rows)).not.toContain(SECRET);
    const one = rows.find((r) => r.id === eq[0]!.id)!;
    expect(one).toMatchObject({ subtotal: 100.1, vatAmount: 20.02, total: 120.12, currency: 'TRY', status: 'approved', createdById: owner.userId, invoiceDate: '2026-06-01T00:00:00.000Z' });
    expect((one.items as Array<Record<string, unknown>>)[0]).toMatchObject({ quantity: 2.5, unitPrice: 40.04, vatRate: 0.2, lineTotal: 120.12, serialNumbers: [] });
    expect(typeof one.total).toBe('number');
  });

  it('a line change re-surfaces the invoice even though the invoice row itself is untouched', async () => {
    const inv = await invoice({ lines: 2 });
    const { finalCursor } = await readAll(owner.token, { siteRef: 's1', entity: 'purchaseInvoices' }, 200);
    expect((await feed(owner.token, { siteRef: 's1', entity: 'purchaseInvoices', cursor: finalCursor })).body.rows).toHaveLength(0);
    const invUpdatedAt = (await prisma.purchaseInvoice.findUniqueOrThrow({ where: { id: inv.id } })).updatedAt;
    await new Promise((r) => setTimeout(r, 5));
    const line = await prisma.purchaseInvoiceItem.update({ where: { id: inv.items[1]!.id }, data: { batchLotNo: 'LOT-CORRECTED' } });
    expect((await prisma.purchaseInvoice.findUniqueOrThrow({ where: { id: inv.id } })).updatedAt).toEqual(invUpdatedAt); // not bumped by Prisma
    const res = await feed(owner.token, { siteRef: 's1', entity: 'purchaseInvoices', cursor: finalCursor });
    expect(res.body.rows).toHaveLength(1);
    expect(res.body.rows[0]).toMatchObject({ id: inv.id, changedAt: line.updatedAt.toISOString(), updatedAt: invUpdatedAt.toISOString() });
    expect(res.body.rows[0].items.find((i: { id: string }) => i.id === line.id).batchLotNo).toBe('LOT-CORRECTED');
    expect(decode(res.body.nextCursor)).toEqual({ t: line.updatedAt.toISOString(), i: inv.id });
  });

  it('native lifecycle: draft (and draft line edits) never projected; appears once approved; cancel re-surfaces as cancelled without the reason', async () => {
    // Provisioning stores the procurement entitlement as disabled (assertion entitlements); enable it so the native lifecycle routes run.
    await prisma.organizationEntitlement.update({ where: { organizationId_featureKey: { organizationId: t.organizationId, featureKey: 'procurement' } }, data: { enabled: true } });
    const native = await createMember(t.organizationId, { role: 'OWNER' });
    const mgr = api(native.token);
    const q = { siteId: t.s1 };
    const sup = await supplier();
    const a = await createItem(t.s1, t.organizationId);
    const created = await mgr.post('/api/v1/purchase-invoices').query(q).send({
      supplierId: sup.id, invoiceNo: 'INV-LIFE-1', invoiceDate: '2026-06-01', notes: SECRET, items: [{ inventoryItemId: a.id, quantity: 2, unitPrice: 10, vatRate: 0.2 }],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.id as string;
    expect((await feed(owner.token, { siteRef: 's1', entity: 'purchaseInvoices' })).body.rows).toHaveLength(0);

    // Verified: editing a draft's lines (PUT replaces them) DOES bump the invoice row's updatedAt as well.
    const before = (await prisma.purchaseInvoice.findUniqueOrThrow({ where: { id } })).updatedAt;
    await new Promise((r) => setTimeout(r, 5));
    const edited = await mgr.put(`/api/v1/purchase-invoices/${id}`).query(q).send({ items: [{ inventoryItemId: a.id, quantity: 3, unitPrice: 10, vatRate: 0.2 }] });
    expect(edited.status).toBe(200);
    const afterEdit = await prisma.purchaseInvoice.findUniqueOrThrow({ where: { id }, include: { items: true } });
    expect(afterEdit.updatedAt.getTime()).toBeGreaterThan(before.getTime());
    expect((await feed(owner.token, { siteRef: 's1', entity: 'purchaseInvoices' })).body.rows).toHaveLength(0); // still a draft

    expect((await mgr.post(`/api/v1/purchase-invoices/${id}/approve`).query(q).send({})).status).toBe(200);
    const p1 = await readAll(owner.token, { siteRef: 's1', entity: 'purchaseInvoices' }, 200);
    expect(p1.rows).toHaveLength(1);
    expect(p1.rows[0]).toMatchObject({ id, status: 'approved', approvedById: native.user.id, total: 36, subtotal: 30, vatAmount: 6 });
    expect((p1.rows[0]!.items as Array<{ quantity: number; quantityInBaseUnit: number }>)[0]).toMatchObject({ quantity: 3, quantityInBaseUnit: 3 });
    expect((await feed(owner.token, { siteRef: 's1', entity: 'purchaseInvoices', cursor: p1.finalCursor })).body.rows).toHaveLength(0); // once

    const cancel = await mgr.post(`/api/v1/purchase-invoices/${id}/cancel`).query(q).send({ reason: SECRET });
    expect(cancel.status).toBe(200);
    const p2 = await feed(owner.token, { siteRef: 's1', entity: 'purchaseInvoices', cursor: p1.finalCursor });
    expect(p2.body.rows).toHaveLength(1);
    expect(p2.body.rows[0]).toMatchObject({ id, status: 'cancelled', cancelledById: native.user.id });
    expect(p2.body.rows[0].cancelledAt).toEqual(expect.any(String));
    expect(Object.keys(p2.body.rows[0]).sort()).toEqual(INVOICE_KEYS);
    expect(JSON.stringify(p2.body)).not.toContain(SECRET);
  });

  it('money fields follow the cost permission exactly like the movement feed (null without it)', async () => {
    await invoice();
    const prac = await feed(dentist, { siteRef: 's1', entity: 'purchaseInvoices' });
    expect(prac.status).toBe(200);
    expect(prac.body.rows[0]).toMatchObject({ subtotal: null, vatAmount: null, total: null });
    expect(prac.body.rows[0].items[0]).toMatchObject({ unitPrice: null, lineTotal: null, quantity: 2.5, vatRate: 0.2 });
    const noCost = await serviceToken(integ, { org: t.extOrg, scopes: ['stock.read'] });
    expect((await feed(noCost.token, { siteRef: 's1', entity: 'purchaseInvoices' })).body.rows[0].total).toBeNull();
    const cost = await serviceToken(integ, { org: t.extOrg, scopes: ['stock.read', 'stock.cost.read'] });
    expect((await feed(cost.token, { siteRef: 's1', entity: 'purchaseInvoices' })).body.rows[0].total).toBe(120.12);
  });
});

describe('units / countSessions / custodyRecords', () => {
  it('units: keyset across equal timestamps, exact shape, site-scoped, overlap, update re-surfaces', async () => {
    const T0 = new Date('2026-07-01T10:00:00.000Z');
    const before = await prisma.inventoryUnit.count({ where: { siteId: t.s1 } });
    const same = await Promise.all(Array.from({ length: 4 }, () => unit()));
    await setUpdatedAt('InventoryUnit', same.map((u) => u.id), T0);
    const fresh = await unit();
    await unit(t.s2);
    const t2 = await provisionTenant(integ, 'org-2', 'b-');
    await unit(t2.s1);
    for (const limit of [1, 3, 200]) {
      const { rows } = await readAll(owner.token, { siteRef: 's1', entity: 'units' }, limit);
      expect(rows).toHaveLength(before + 5);
      expect(new Set(rows.map((r) => r.id)).size).toBe(before + 5);
      expectStrictlyAscending(rows, 'units');
      for (const r of rows) expect(Object.keys(r).sort()).toEqual(UNIT_KEYS);
    }
    const all = await readAll(owner.token, { siteRef: 's1', entity: 'units' }, 200);
    expect(all.rows.at(-1)).toMatchObject({ id: fresh.id, isActive: true, allowsFractionalQuantity: true });
    const cursor = all.finalCursor!;
    expect((await feed(owner.token, { siteRef: 's1', entity: 'units', cursor })).body).toEqual({ entity: 'units', rows: [], nextCursor: cursor, hasMore: false });
    expect((await feed(owner.token, { siteRef: 's1', entity: 'units', cursor, overlapSeconds: 300 })).body.rows.map((r: { id: string }) => r.id)).toContain(fresh.id);
    await prisma.inventoryUnit.update({ where: { id: same[0]!.id }, data: { isActive: false } });
    const next = await feed(owner.token, { siteRef: 's1', entity: 'units', cursor });
    expect(next.body.rows).toEqual([expect.objectContaining({ id: same[0]!.id, isActive: false })]);
  });

  it('custodyRecords: active and inactive, exact shape, equal timestamps, deactivation re-surfaces, quantities as numbers', async () => {
    const T0 = new Date('2026-07-01T10:00:00.000Z');
    const loc = await location();
    const recs = await Promise.all(Array.from({ length: 3 }, () => custody(t.s1, { physicalLocationId: loc.id })));
    const staff = await custody(t.s1, { location: 'STAFF', custodianUserId: owner.userId, pendingAcceptanceForUserId: owner.userId });
    const gone = await custody(t.s1, { location: 'CONSUMED', isActive: false });
    await setUpdatedAt('InventoryCustodyRecord', recs.map((r) => r.id), T0);
    await custody(t.s2);
    for (const limit of [1, 2, 200]) {
      const { rows } = await readAll(owner.token, { siteRef: 's1', entity: 'custodyRecords' }, limit);
      expect(rows).toHaveLength(5);
      expect(new Set(rows.map((r) => r.id))).toEqual(new Set([...recs, staff, gone].map((r) => r.id)));
      expectStrictlyAscending(rows, 'custodyRecords');
      for (const r of rows) expect(Object.keys(r).sort()).toEqual(CUSTODY_KEYS);
    }
    const { rows, finalCursor } = await readAll(owner.token, { siteRef: 's1', entity: 'custodyRecords' }, 200);
    expect(rows.find((r) => r.id === recs[0]!.id)).toMatchObject({ location: 'WAREHOUSE', physicalLocationId: loc.id, quantity: 1.5, isActive: true, qrCode: recs[0]!.qrCode });
    expect(rows.find((r) => r.id === staff.id)).toMatchObject({ location: 'STAFF', custodianUserId: owner.userId, pendingAcceptanceForUserId: owner.userId });
    expect(rows.find((r) => r.id === gone.id)).toMatchObject({ location: 'CONSUMED', isActive: false });
    expect(typeof rows[0]!.quantity).toBe('number');
    await prisma.inventoryCustodyRecord.update({ where: { id: recs[1]!.id }, data: { isActive: false, location: 'CONSUMED', lastEventAt: new Date() } });
    const next = await feed(owner.token, { siteRef: 's1', entity: 'custodyRecords', cursor: finalCursor });
    expect(next.body.rows).toEqual([expect.objectContaining({ id: recs[1]!.id, isActive: false, location: 'CONSUMED' })]);
  });

  it('countSessions: only approved ones, ordered by GREATEST(session, lines) across equal timestamps, exact shape, no free text', async () => {
    const T0 = new Date('2026-07-01T10:00:00.000Z');
    const eq = await Promise.all(Array.from({ length: 3 }, () => countSession({ lines: 2 })));
    for (const s of eq) {
      await setUpdatedAt('InventoryCountSession', [s.id], T0);
      await setUpdatedAt('InventoryCountLine', s.lines.map((l) => l.id), new Date(T0.getTime() - 60_000));
    }
    const lineNewer = await countSession({ lines: 2 });
    await setUpdatedAt('InventoryCountSession', [lineNewer.id], new Date(T0.getTime() - 3_600_000));
    await setUpdatedAt('InventoryCountLine', [lineNewer.lines[0]!.id], new Date(T0.getTime() - 3_600_000));
    await setUpdatedAt('InventoryCountLine', [lineNewer.lines[1]!.id], new Date(T0.getTime() + 5_000));
    const open = await countSession({ status: 'open' });
    const submitted = await countSession({ status: 'submitted' });
    const cancelled = await countSession({ status: 'cancelled' });
    await countSession({ siteId: t.s2 });
    for (const limit of [1, 2, 200]) {
      const { rows } = await readAll(owner.token, { siteRef: 's1', entity: 'countSessions' }, limit);
      expect(rows.map((r) => r.id)).toHaveLength(4);
      expect(new Set(rows.map((r) => r.id))).toEqual(new Set([...eq, lineNewer].map((s) => s.id)));
      expectStrictlyAscending(rows, 'countSessions');
      expect(rows.slice(0, 3).every((r) => r.changedAt === T0.toISOString())).toBe(true);
      expect(rows[3]).toMatchObject({ id: lineNewer.id, changedAt: new Date(T0.getTime() + 5_000).toISOString(), updatedAt: new Date(T0.getTime() - 3_600_000).toISOString() });
    }
    const { rows } = await readAll(owner.token, { siteRef: 's1', entity: 'countSessions' }, 200);
    for (const r of rows) {
      expect(Object.keys(r).sort()).toEqual(SESSION_KEYS);
      expect(r.status).toBe('approved');
      for (const l of r.lines as Array<Record<string, unknown>>) expect(Object.keys(l).sort()).toEqual(LINE_KEYS);
    }
    expect(JSON.stringify(rows)).not.toContain(SECRET);
    expect(rows.some((r) => [open.id, submitted.id, cancelled.id].includes(r.id))).toBe(false);
    expect((rows[0]!.lines as Array<Record<string, unknown>>)[0]).toMatchObject({ expectedQuantity: 10, countedQuantity: 8.25, adjustmentTransactionId: null, batchId: null });
    expect(rows[0]).toMatchObject({ scopeType: 'SITE', startedById: owner.userId, approvedById: owner.userId, locationId: null, category: null });
  });

  it('countSessions: a session appears once it is approved; a later line change re-surfaces it with the header untouched', async () => {
    const s = await countSession({ status: 'submitted', lines: 2 });
    const first = await readAll(owner.token, { siteRef: 's1', entity: 'countSessions' }, 200);
    expect(first.rows).toHaveLength(0);
    expect(first.finalCursor).toBeNull();
    await prisma.inventoryCountSession.update({ where: { id: s.id }, data: { status: 'approved', approvedAt: new Date(), approvedById: owner.userId } });
    const p1 = await readAll(owner.token, { siteRef: 's1', entity: 'countSessions' }, 200);
    expect(p1.rows.map((r) => r.id)).toEqual([s.id]);
    expect((await feed(owner.token, { siteRef: 's1', entity: 'countSessions', cursor: p1.finalCursor })).body.rows).toHaveLength(0);
    const headerAt = (await prisma.inventoryCountSession.findUniqueOrThrow({ where: { id: s.id } })).updatedAt;
    await new Promise((r) => setTimeout(r, 5));
    const line = await prisma.inventoryCountLine.update({ where: { id: s.lines[0]!.id }, data: { countedQuantity: 9 } });
    expect((await prisma.inventoryCountSession.findUniqueOrThrow({ where: { id: s.id } })).updatedAt).toEqual(headerAt);
    const p2 = await feed(owner.token, { siteRef: 's1', entity: 'countSessions', cursor: p1.finalCursor });
    expect(p2.body.rows).toHaveLength(1);
    expect(p2.body.rows[0]).toMatchObject({ id: s.id, changedAt: line.updatedAt.toISOString(), updatedAt: headerAt.toISOString() });
    expect(p2.body.rows[0].lines.find((l: { id: string }) => l.id === line.id).countedQuantity).toBe(9);
    // overlap re-delivers it again (at-least-once)
    expect((await feed(owner.token, { siteRef: 's1', entity: 'countSessions', cursor: p2.body.nextCursor, overlapSeconds: 60 })).body.rows.map((r: { id: string }) => r.id)).toEqual([s.id]);
  });
});

describe('auth and isolation (mirrors /movements)', () => {
  it('a DELEGATED user token and a SERVICE token with the same reach get identical pages', async () => {
    await supplier();
    await location();
    await invoice({ lines: 2 });
    await unit();
    await countSession({ lines: 2 });
    await custody();
    const svc = await serviceToken(integ, { org: t.extOrg, scopes: ['stock.read', 'stock.cost.read'] });
    for (const entity of ALL_ENTITIES) {
      const u = await feed(owner.token, { siteRef: 's1', entity, limit: 1 });
      const s = await feed(svc.token, { siteRef: 's1', entity, limit: 1 });
      expect(u.status).toBe(200);
      expect(s.status).toBe(200);
      expect(u.body.rows.length, entity).toBe(1);
      expect(s.body).toEqual(u.body);
    }
  });

  it('same guard answers as /movements: 401 anonymous, 403 native session, 403 SERVICE_SCOPE_DENIED without stock.read, 403 closed org', async () => {
    const q = { siteRef: 's1', entity: 'suppliers' };
    const same = async (token: string | undefined, status: number, code?: string) => {
      const p = await api(token).get(PATH).query(q);
      const m = await api(token).get('/api/integration/v1/movements');
      expect(p.status).toBe(status);
      expect(m.status).toBe(status);
      if (code) {
        expect(p.body.code).toBe(code);
        expect(m.body.code).toBe(code);
      }
    };
    await same(undefined, 401);
    const nativeOwner = await createMember(t.organizationId, { role: 'OWNER' });
    await same(nativeOwner.token, 403, 'INTEGRATION_SESSION_REQUIRED');
    const noRead = await serviceToken(integ, { org: t.extOrg, scopes: ['stock.consume'] });
    await same(noRead.token, 403, 'SERVICE_SCOPE_DENIED');
    const svc = await serviceToken(integ, { org: t.extOrg });
    await same(svc.token, 200);
    await same(owner.token, 200);
    await prisma.organization.update({ where: { id: t.organizationId }, data: { status: 'CLOSED' } });
    await same(owner.token, 403, 'ORGANIZATION_CLOSED');
    await same(svc.token, 403, 'ORGANIZATION_CLOSED');
  });

  it('cross-tenant and cross-site: a siteRef outside the token\'s readable linked sites is 403 SITE_NOT_LINKED; never another site\'s rows', async () => {
    const t2 = await provisionTenant(integ, 'org-2', 'b-');
    await supplier(t2.s1);
    await invoice({ siteId: t2.s1 });
    const other = await createIntegration();
    const t3 = await provisionTenant(other, 'org-3', 'c-');
    await supplier(t3.s1);
    await supplier(t.s2);

    const svcS1 = await serviceToken(integ, { org: t.extOrg, scopes: ['stock.read'] });
    for (const [token, siteRef] of [
      [owner.token, 'b-s1'], // another tenant of the same integration
      [owner.token, 'c-s1'], // another integration's tenant
      [owner.token, 'nope'], // unknown
      [dentist, 's2'], // own tenant, site not accessible to the user
      [svcS1.token, 's2'], // own tenant, site not asserted in the service session
      [svcS1.token, 'b-s1'],
    ] as const) {
      for (const entity of ALL_ENTITIES) {
        const r = await feed(token, { siteRef, entity });
        expect(r.status, `${siteRef}/${entity}`).toBe(403);
        expect(r.body.code).toBe('SITE_NOT_LINKED');
      }
    }
    // x-organization-id selecting another tenant of this integration: /movements answers an EMPTY feed (no site of that tenant is
    // readable by this user); /procurement has no readable site to resolve siteRef against → 403 SITE_NOT_LINKED. Neither leaks rows.
    const movOther = await api(owner.token).get('/api/integration/v1/movements').set('x-organization-id', t2.organizationId);
    expect(movOther.status).toBe(200);
    expect(movOther.body.movements).toHaveLength(0);
    for (const siteRef of ['s1', 'b-s1']) {
      const r = await feed(owner.token, { siteRef, entity: 'suppliers' }).set('x-organization-id', t2.organizationId);
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('SITE_NOT_LINKED');
    }
    // x-organization-id of an organization not linked to this integration → 403 TENANT_NOT_LINKED on both.
    const foreign = await prisma.organization.create({ data: { name: 'Foreign', slug: `foreign-${randomUUID()}` } });
    for (const r of [await feed(owner.token, { siteRef: 's1', entity: 'suppliers' }).set('x-organization-id', foreign.id), await api(owner.token).get('/api/integration/v1/movements').set('x-organization-id', foreign.id)]) {
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('TENANT_NOT_LINKED');
    }
    // the service session ignores the organization selector (its tenant is the session's own link).
    const ignored = await feed(svcS1.token, { siteRef: 's1', entity: 'suppliers' }).set('x-organization-id', t2.organizationId);
    expect(ignored.status).toBe(200);
    expect(ignored.body.rows).toHaveLength(0);
    // the other tenant's own token sees only its rows
    const o2 = await federatedToken(integ, { org: 'org-2', orgRole: 'OWNER', sub: 'o2' });
    expect((await feed(o2.token, { siteRef: 'b-s1', entity: 'suppliers' })).body.rows).toHaveLength(2); // standalone + invoice supplier
    expect((await feed(o2.token, { siteRef: 's1', entity: 'suppliers' })).status).toBe(403);
    // dentist reads its own site
    expect((await feed(dentist, { siteRef: 's1', entity: 'suppliers' })).status).toBe(200);
  });
});

describe('validation', () => {
  it('entity, limit, overlapSeconds, cursor and siteRef are validated (400)', async () => {
    const bad = async (q: Record<string, unknown>, code: string) => {
      const r = await feed(owner.token, q);
      expect(r.status, JSON.stringify(q)).toBe(400);
      expect(r.body.code).toBe(code);
    };
    const ok = { siteRef: 's1', entity: 'suppliers' };
    await bad({ siteRef: 's1' }, 'VALIDATION_ERROR');
    await bad({ siteRef: 's1', entity: 'movements' }, 'VALIDATION_ERROR');
    await bad({ siteRef: 's1', entity: 'Suppliers' }, 'VALIDATION_ERROR');
    await bad({ siteRef: 's1', entity: 'countLines' }, 'VALIDATION_ERROR');
    for (const entity of ALL_ENTITIES) expect((await feed(owner.token, { siteRef: 's1', entity })).status, entity).toBe(200);
    for (const limit of ['0', '201', '-1', '1.5', 'abc', '']) await bad({ ...ok, limit }, 'VALIDATION_ERROR');
    for (const overlapSeconds of ['-1', '301', '2.5', 'x']) await bad({ ...ok, overlapSeconds }, 'VALIDATION_ERROR');
    const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    for (const cursor of ['!!!', 'bm90LWpzb24', enc(['2026-07-01T10:00:00.000Z', 'x']), enc({ t: 'yesterday', i: 'x' }), enc({ t: '2026-07-01T10:00:00.000Z' }), enc({ t: '2026-07-01T10:00:00.000Z', i: '' }), enc({ t: '2026-13-45T10:00:00.000Z', i: 'x' })]) {
      await bad({ ...ok, cursor }, 'INVALID_CURSOR');
    }
    await bad({ entity: 'suppliers' }, 'SITE_SELECTION_REQUIRED');
    for (const limit of ['1', '200']) expect((await feed(owner.token, { ...ok, limit })).status).toBe(200);
    for (const overlapSeconds of ['0', '300']) expect((await feed(owner.token, { ...ok, overlapSeconds })).status).toBe(200);
    expect((await feed(owner.token, { ...ok, cursor: enc({ t: '2026-07-01T10:00:00.000Z', i: 'x' }) })).status).toBe(200);
  });
});

describe('GET /items: structural unit / stock-level / identifier fields (v1.3.0, additive)', () => {
  const ITEM_LOOKUP_KEYS = [
    'availableStock', 'barcode', 'category', 'consumptionUnitId', 'conversionFactor', 'currentStock', 'gtin', 'id', 'isActive', 'maximumStock',
    'minimumStock', 'name', 'productIdScheme', 'productIdValue', 'purchaseUnitId', 'trackingType', 'unit', 'unitCost',
  ];

  it('carries purchaseUnitId / consumptionUnitId / conversionFactor / minimumStock / maximumStock / barcode / productId*, no free text; scope unchanged', async () => {
    const box = await unit();
    const piece = await unit();
    const a = await createItem(t.s1, t.organizationId, {
      purchaseUnitId: box.id, consumptionUnitId: piece.id, conversionFactor: 12.5, minimumStock: 2, maximumStock: 50.25,
      barcode: '8690000000024', gtin: '08690000000017', productIdScheme: 'GS1', productIdValue: '08690000000017', notes: SECRET, supplier: SECRET,
    });
    const plain = await createItem(t.s1, t.organizationId);
    const other = await createItem(t.s2, t.organizationId);
    const t2 = await provisionTenant(integ, 'org-2', 'b-');
    const foreign = await createItem(t2.s1, t2.organizationId);
    const svc = await serviceToken(integ, { org: t.extOrg, scopes: ['stock.read', 'stock.cost.read'] });

    const byOwner = await api(owner.token).get('/api/integration/v1/items').query({ siteRef: 's1', ids: [a.id, plain.id, other.id, foreign.id].join(',') });
    expect(byOwner.status).toBe(200);
    expect(byOwner.body.items.map((i: { id: string }) => i.id).sort()).toEqual([a.id, plain.id].sort()); // other site / tenant absent
    for (const i of byOwner.body.items) expect(Object.keys(i).sort()).toEqual(ITEM_LOOKUP_KEYS);
    expect(JSON.stringify(byOwner.body)).not.toContain(SECRET);
    const ra = byOwner.body.items.find((i: { id: string }) => i.id === a.id);
    expect(ra).toMatchObject({
      purchaseUnitId: box.id, consumptionUnitId: piece.id, conversionFactor: 12.5, minimumStock: 2, maximumStock: 50.25,
      barcode: '8690000000024', gtin: '08690000000017', productIdScheme: 'GS1', productIdValue: '08690000000017', unitCost: 2.5,
    });
    expect(byOwner.body.items.find((i: { id: string }) => i.id === plain.id)).toMatchObject({
      purchaseUnitId: null, consumptionUnitId: null, conversionFactor: null, minimumStock: 0, maximumStock: null, barcode: null, productIdScheme: null, productIdValue: null,
    });
    // SERVICE token: same fields and values
    const bySvc = await api(svc.token).get('/api/integration/v1/items').query({ siteRef: 's1', ids: [a.id, plain.id].join(',') });
    expect(bySvc.status).toBe(200);
    expect(bySvc.body).toEqual(byOwner.body);
    // the unit ids resolve through the procurement feed of the same site
    const units = await readAll(svc.token, { siteRef: 's1', entity: 'units' }, 200);
    expect(units.rows.map((u) => u.id)).toEqual(expect.arrayContaining([box.id, piece.id]));
    // practitioner: structural fields present, cost still hidden; site scope unchanged
    const byDentist = await api(dentist).get('/api/integration/v1/items').query({ siteRef: 's1', ids: a.id });
    expect(byDentist.body.items[0]).toMatchObject({ consumptionUnitId: piece.id, conversionFactor: 12.5, unitCost: null });
    expect((await api(dentist).get('/api/integration/v1/items').query({ siteRef: 's2' })).status).toBe(403);
    expect((await api(svc.token).get('/api/integration/v1/items').query({ siteRef: 's2' })).status).toBe(403);
    expect((await api(owner.token).get('/api/integration/v1/items').query({ siteRef: 'b-s1' })).status).toBe(403);
  });
});
