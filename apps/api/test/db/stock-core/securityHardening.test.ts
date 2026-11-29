/**
 * Security/integrity review fixes (H3a, H3b, H1, M4, M7, M8, L5, L6) against real PostgreSQL through the full app.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { createMember, createOrganization, createSite } from '../../support/factories.js';
import { reserveStock } from '../../../src/services/consumption/reservations.js';
import { hashSubjectRef } from '../../../src/integration/subjectErasure.js';

// The erasure backing store is owned elsewhere; the readers only depend on the exported contract.
vi.mock('../../../src/integration/subjectErasure.js', async (orig) => {
  const actual = await orig<typeof import('../../../src/integration/subjectErasure.js')>();
  return { ...actual, loadErasedSubjectHashes: async () => new Set([actual.hashSubjectRef('subj-erased')]) };
});

type W = Awaited<ReturnType<typeof world>>;
async function world() {
  const org = await createOrganization({ planCode: 'enterprise' });
  const site = await createSite(org.id);
  const mk = (role: Parameters<typeof createMember>[1]['role'], name: string) => createMember(org.id, { role, sites: [{ siteId: site.id }], name });
  const m = {
    manager: await mk('SITE_MANAGER', 'manager'),
    whManager: await mk('WAREHOUSE_MANAGER', 'whManager'),
    staff: await mk('WAREHOUSE_STAFF', 'staff'),
    dentist: await mk('PRACTITIONER', 'dentist'),
    dentist2: await mk('PRACTITIONER', 'dentist2'),
    assistant: await mk('ASSISTANT', 'assistant'),
  };
  return { org, site, m };
}
let w: W;
const h = (x: W) => ({ 'x-site-id': x.site.id });
const post = (who: keyof W['m'], url: string, body: Record<string, unknown> = {}) => api(w.m[who].token).post(`/api/v1${url}`).set(h(w)).send(body);
const get = (who: keyof W['m'], url: string) => api(w.m[who].token).get(`/api/v1${url}`).set(h(w));
const item = (over: Record<string, unknown> = {}) =>
  prisma.inventoryItem.create({ data: { siteId: w.site.id, organizationId: w.org.id, name: `I-${randomUUID().slice(0, 6)}`, category: 'c', unit: 'piece', currentStock: 10, unitCost: 5, ...over } as never });
const custody = (itemId: string, over: Record<string, unknown>) =>
  prisma.inventoryCustodyRecord.create({ data: { siteId: w.site.id, itemId, qrCode: `QR-${randomUUID()}`, quantity: 1, isActive: true, location: 'WAREHOUSE', ...over } as never });
const stock = async (id: string) => (await prisma.inventoryItem.findUniqueOrThrow({ where: { id } })).currentStock;

beforeEach(async () => {
  await resetDatabase();
  w = await world();
});
afterAll(() => prisma.$disconnect());

describe('H3a acceptHandover: only the intended recipient of an IN_TRANSIT parcel', () => {
  it('a RETURN_PENDING parcel can never be accepted as a handover', async () => {
    const it1 = await item();
    const rec = await custody(it1.id, { location: 'RETURN_PENDING', custodianUserId: null });
    const r = await post('dentist', '/inventory/custody/accept', { custodyRecordIds: [rec.id] });
    expect(r.body.results[0]).toMatchObject({ ok: false, code: 'NOT_HOLDER' });
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } })).location).toBe('RETURN_PENDING');
  });

  it('another handover-capable user cannot accept; the named recipient can', async () => {
    const it1 = await item();
    const rec = await custody(it1.id, { location: 'IN_TRANSIT', custodianUserId: w.m.dentist.user.id, pendingAcceptanceForUserId: w.m.dentist.user.id });
    const other = await post('dentist2', '/inventory/custody/accept', { custodyRecordIds: [rec.id] });
    expect(other.body.results[0]).toMatchObject({ ok: false, code: 'NOT_HOLDER' });
    const ok = await post('dentist', '/inventory/custody/accept', { custodyRecordIds: [rec.id] });
    expect(ok.body.results[0]).toMatchObject({ ok: true });
    expect(await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } })).toMatchObject({ location: 'PRACTITIONER', custodianUserId: w.m.dentist.user.id });
  });

  it('a parcel already held (not awaiting acceptance) cannot be "accepted"', async () => {
    const it1 = await item();
    const rec = await custody(it1.id, { location: 'PRACTITIONER', custodianUserId: w.m.dentist.user.id });
    const r = await post('dentist', '/inventory/custody/accept', { custodyRecordIds: [rec.id] });
    expect(r.body.results[0]).toMatchObject({ ok: false, code: 'NOT_HOLDER' });
  });
});

describe('H3b return legs are authorised from the service', () => {
  it('receipt leg needs inventory.return.receive even through /return; warehouse staff can still receive', async () => {
    const it1 = await item();
    const rec = await custody(it1.id, { location: 'PRACTITIONER', custodianUserId: w.m.dentist.user.id });
    const first = await post('dentist', '/inventory/custody/return', { custodyRecordIds: [rec.id] });
    expect(first.body.results[0]).toMatchObject({ ok: true });
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } })).location).toBe('RETURN_PENDING');

    // practitioner holds return.create but not return.receive: cannot self-complete the return
    const self = await post('dentist', '/inventory/custody/return', { custodyRecordIds: [rec.id] });
    expect(self.body.results[0]).toMatchObject({ ok: false, code: 'INSUFFICIENT_PERMISSION' });
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } })).location).toBe('RETURN_PENDING');
    expect((await post('dentist', '/inventory/custody/return/receive', { custodyRecordIds: [rec.id] })).status).toBe(403);

    const recv = await post('staff', '/inventory/custody/return/receive', { custodyRecordIds: [rec.id] });
    expect(recv.body.results[0]).toMatchObject({ ok: true });
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } })).location).toBe('WAREHOUSE');
  });

  it('the first leg through /return/receive still needs return.create (a receive-only caller cannot start a return)', async () => {
    const it1 = await item();
    const rec = await custody(it1.id, { location: 'PRACTITIONER', custodianUserId: w.m.dentist.user.id });
    // assistant holds neither
    const r = await post('assistant', '/inventory/custody/return', { custodyRecordIds: [rec.id] });
    expect(r.status).toBe(403);
  });
});

describe('H1 subject erasure on readers', () => {
  async function consumed() {
    const it1 = await item({ trackingType: 'LOT' });
    const batch = await prisma.inventoryBatch.create({ data: { siteId: w.site.id, itemId: it1.id, lotNo: 'L-1', quantity: 5, receivedQuantity: 5, expiryDate: new Date(Date.now() + 1e10) } as never });
    const rec = await custody(it1.id, { location: 'CONSUMED', isActive: false, batchId: batch.id });
    for (const ref of ['subj-erased', 'subj-live']) {
      await prisma.inventoryCustodyEvent.create({
        data: { siteId: w.site.id, custodyRecordId: rec.id, itemId: it1.id, batchId: batch.id, type: 'CONSUME', fromLocation: 'PRACTITIONER', toLocation: 'CONSUMED', quantity: 1, actorUserId: w.m.dentist.user.id, subjectRef: ref, externalRefId: `x-${ref}` } as never,
      });
    }
    return { rec };
  }

  it('recall lookup withholds erased subjects and counts them', async () => {
    await consumed();
    const r = await post('manager', '/inventory/recall/lookup', { lotNo: 'L-1' });
    expect(r.status).toBe(200);
    expect(r.body.affectedSubjects.map((s: { subjectRef: string }) => s.subjectRef)).toEqual(['subj-live']);
    expect(r.body.withheldSubjectLinkageCount).toBe(1);
    expect(JSON.stringify(r.body)).not.toContain('subj-erased');
  });

  it('custody history (locate) nulls every linkage field of an erased subject', async () => {
    const { rec } = await consumed();
    const r = await get('manager', `/inventory/custody/${rec.id}`);
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toContain('subj-erased');
    expect(JSON.stringify(r.body)).not.toContain('x-subj-erased');
    expect(r.body.events.map((e: { subjectRef: string | null }) => e.subjectRef).sort()).toEqual([null, 'subj-live']);
    expect(hashSubjectRef('subj-erased')).toHaveLength(64);
  });
});

describe('M4 cost / expiry projection', () => {
  it('purchase invoice list + detail hide money from roles without inventory.cost.read', async () => {
    const it1 = await item();
    const supplier = await prisma.supplier.create({ data: { siteId: w.site.id, name: 'S' } });
    const inv = await prisma.purchaseInvoice.create({
      data: {
        siteId: w.site.id, supplierId: supplier.id, invoiceNo: 'A1', invoiceDate: new Date(), subtotal: 100, vatAmount: 10, total: 110, createdById: w.m.manager.user.id,
        items: { create: [{ siteId: w.site.id, inventoryItemId: it1.id, quantity: 2, unitPrice: 50, lineTotal: 100 }] },
      },
    });
    const staffList = await get('staff', '/purchase-invoices');
    expect(staffList.status).toBe(200);
    for (const f of ['subtotal', 'vatAmount', 'total']) expect(staffList.body[0]).not.toHaveProperty(f);
    const staffDetail = await get('staff', `/purchase-invoices/${inv.id}`);
    expect(staffDetail.status).toBe(200);
    for (const f of ['subtotal', 'vatAmount', 'total']) expect(staffDetail.body).not.toHaveProperty(f);
    for (const f of ['unitPrice', 'lineTotal']) expect(staffDetail.body.items[0]).not.toHaveProperty(f);
    // cost oracles are inert for staff: amount filter ignored, sort by total falls back
    expect((await get('staff', '/purchase-invoices?amountMin=9999')).body).toHaveLength(1);

    const mgrDetail = await get('whManager', `/purchase-invoices/${inv.id}`);
    expect(mgrDetail.body).toMatchObject({ total: 110, subtotal: 100, vatAmount: 10 });
    expect(mgrDetail.body.items[0]).toMatchObject({ unitPrice: 50, lineTotal: 100 });
    expect((await get('whManager', '/purchase-invoices')).body[0].total).toBe(110);
    expect((await get('whManager', '/purchase-invoices?amountMin=9999')).body).toHaveLength(0);
  });

  it('GET /inventory/items/:id/batches: unitCost needs cost.read, expiry needs expiry.read', async () => {
    const it1 = await item({ trackingType: 'LOT' });
    await prisma.inventoryBatch.create({ data: { siteId: w.site.id, itemId: it1.id, lotNo: 'L-9', quantity: 3, receivedQuantity: 3, unitCost: 7, expiryDate: new Date(Date.now() + 86_400_000) } as never });
    const a = await get('assistant', `/inventory/items/${it1.id}/batches`);
    expect(a.status).toBe(200);
    expect(a.body[0]).toMatchObject({ lotNo: 'L-9' });
    for (const f of ['unitCost', 'expiryDate', 'manufactureDate', 'isExpired', 'isExpiringSoon']) expect(a.body[0]).not.toHaveProperty(f);
    const s = await get('staff', `/inventory/items/${it1.id}/batches`); // expiry yes, cost no
    expect(s.body[0]).toHaveProperty('expiryDate');
    expect(s.body[0]).not.toHaveProperty('unitCost');
    const m = await get('whManager', `/inventory/items/${it1.id}/batches`);
    expect(m.body[0]).toMatchObject({ unitCost: 7 });
    expect(m.body[0]).toHaveProperty('expiryDate');
  });
});

describe('M7 / L5 / L6 kit consume and item creation', () => {
  async function kit(itemId: string, qty = 1) {
    return prisma.consumptionKit.create({ data: { siteId: w.site.id, name: `K-${randomUUID().slice(0, 4)}`, lines: { create: [{ itemId, quantity: qty }] } } });
  }

  it('warn needs inventory.adjust; kitQuantity is capped; native keys use their own idempotency scope', async () => {
    const it1 = await item({ currentStock: 2 });
    const k = await kit(it1.id);
    const warn = await post('dentist', `/inventory/kits/${k.id}/consume`, { kitQuantity: 5, insufficientStockMode: 'warn' });
    expect(warn.status).toBe(403);
    expect(await stock(it1.id)).toBe(2);
    expect((await post('dentist', `/inventory/kits/${k.id}/consume`, { kitQuantity: 1001 })).status).toBe(400);
    expect((await post('dentist', `/inventory/kits/${k.id}/consume`, { kitQuantity: 5 })).status).toBe(409);
    expect((await post('manager', `/inventory/kits/${k.id}/consume`, { kitQuantity: 5, insufficientStockMode: 'warn' })).status).toBe(200);

    const key = 'native-key-12345';
    const it2 = await item({ currentStock: 5 });
    const k2 = await kit(it2.id);
    const okRes = await api(w.m.dentist.token).post(`/api/v1/inventory/kits/${k2.id}/consume`).set(h(w)).set('Idempotency-Key', key).send({ kitQuantity: 1 });
    expect(okRes.status).toBe(200);
    const rec = await prisma.idempotencyRecord.findFirstOrThrow({ where: { organizationId: w.org.id, key } });
    expect(rec.scope).toBe(`native-consume:${w.site.id}`);
  });

  it('POST /inventory rejects negative / absurd opening stock and writes the opening ledger row', async () => {
    const base = { name: 'N', category: 'c', unit: 'piece' };
    expect((await post('manager', '/inventory', { ...base, currentStock: -5 })).status).toBe(400);
    expect((await post('manager', '/inventory', { ...base, currentStock: 1e12 })).status).toBe(400);
    expect((await post('manager', '/inventory', { ...base, currentStock: 1, unitCost: -1 })).status).toBe(400);
    const ok = await post('manager', '/inventory', { ...base, currentStock: 4, unitCost: 2 });
    expect(ok.status).toBe(201);
    const ledger = await prisma.inventoryTransaction.findMany({ where: { itemId: ok.body.id } });
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ type: 'in', quantity: 4 });
  });

  it('movement quantity and unitCost bounds', async () => {
    const it1 = await item();
    expect((await post('manager', `/inventory/${it1.id}/transactions`, { type: 'in', quantity: 1e10 })).status).toBe(400);
    expect((await post('manager', `/inventory/${it1.id}/transactions`, { type: 'in', quantity: 1, unitCost: -3 })).status).toBe(400);
    expect((await post('manager', `/inventory/${it1.id}/transactions`, { type: 'in', quantity: 1, unitCost: 3 })).status).toBe(201);
  });
});

describe('M8 native out vs reservations', () => {
  async function reserve(itemId: string, qty: number) {
    return reserveStock({
      organizationId: w.org.id, siteId: w.site.id, actor: { userId: w.m.manager.user.id, actorType: 'USER' },
      idempotencyKey: `rsv-${randomUUID()}`, lines: [{ itemId, quantity: qty }], external: null, mode: 'block', expiresInSeconds: 3600,
    });
  }

  it('out beyond (currentStock - reserved) is refused with INVENTORY_STOCK_RESERVED; within available succeeds; adjustment stays allowed', async () => {
    const it1 = await item({ currentStock: 10 });
    await reserve(it1.id, 8);
    const over = await post('manager', `/inventory/${it1.id}/transactions`, { type: 'out', quantity: 3, reason: 'usage' });
    expect(over.status).toBe(400);
    expect(over.body.code).toBe('INVENTORY_STOCK_RESERVED');
    expect(await stock(it1.id)).toBe(10);
    expect((await post('manager', `/inventory/${it1.id}/transactions`, { type: 'out', quantity: 2, reason: 'usage' })).status).toBe(201);
    expect(await stock(it1.id)).toBe(8);
    // true shortage (beyond total stock) keeps the existing code
    const short = await post('manager', `/inventory/${it1.id}/transactions`, { type: 'out', quantity: 50, reason: 'usage' });
    expect(short.body.code).toBe('INVENTORY_INSUFFICIENT_STOCK');
    expect((await post('manager', `/inventory/${it1.id}/transactions`, { type: 'adjustment', quantity: 6, reason: 'count' })).status).toBe(201);
  });

  it('an expired reservation no longer blocks; kit consume honours reservations', async () => {
    const it1 = await item({ currentStock: 10 });
    await reserve(it1.id, 9);
    await prisma.stockReservation.updateMany({ where: { itemId: it1.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await post('manager', `/inventory/${it1.id}/transactions`, { type: 'out', quantity: 10, reason: 'usage' })).status).toBe(201);
    const it2 = await item({ currentStock: 10 });
    await reserve(it2.id, 9);
    const k = await prisma.consumptionKit.create({ data: { siteId: w.site.id, name: 'K2', lines: { create: [{ itemId: it2.id, quantity: 2 }] } } });
    const r = await post('dentist', `/inventory/kits/${k.id}/consume`, { kitQuantity: 1 });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('INSUFFICIENT_STOCK');
  });
});
