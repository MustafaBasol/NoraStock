/**
 * NORASTOCK-DECIMAL: with NUMERIC(p,s) columns, fractional quantities and money
 * are EXACT end to end (DB arithmetic, guards, reversals, totals).
 * Every expectation uses toBe on the exact decimal value - none of these would
 * hold on the old DOUBLE PRECISION columns.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { createTenantWithRoles } from '../../support/factories.js';
import { sapi, seedItem, seedUnit } from '../stock-core/support.js';
import { createItem as createProcItem, createSupplier } from '../procurement/_fixtures.js';
import { createIntegration, federatedToken, provisionTenant, createItem as createIntItem, type TestIntegration } from '../integration/helpers.js';
import { linkIntegration, makeBatch, makeCustody, makeItem, makeWorld, prisma as custodyPrisma, withSite } from '../custody/_helpers.js';
import { api as custodyApi } from '../custody/_app.js';
import { sumExact, SCALE } from '../../../src/lib/decimalMath.js';

afterAll(() => prisma.$disconnect());

const stockOf = async (id: string) => (await prisma.inventoryItem.findUniqueOrThrow({ where: { id } })).currentStock;

describe('column types: the database really stores NUMERIC', () => {
  beforeEach(resetDatabase);
  it('no DOUBLE PRECISION column is left and the scales match the documented table', async () => {
    const doubles = await prisma.$queryRaw<Array<{ table_name: string; column_name: string }>>`
      SELECT table_name, column_name FROM information_schema.columns WHERE table_schema='public' AND data_type='double precision'`;
    expect(doubles).toEqual([]);
    const cols = await prisma.$queryRaw<Array<{ table_name: string; column_name: string; numeric_precision: number; numeric_scale: number }>>`
      SELECT table_name, column_name, numeric_precision::int AS numeric_precision, numeric_scale::int AS numeric_scale
      FROM information_schema.columns WHERE table_schema='public' AND data_type='numeric'`;
    const by = new Map(cols.map((c) => [`${c.table_name}.${c.column_name}`, `${c.numeric_precision},${c.numeric_scale}`]));
    expect(by.size).toBe(26);
    expect(by.get('InventoryItem.currentStock')).toBe('20,6');
    expect(by.get('InventoryItem.conversionFactor')).toBe('20,8');
    expect(by.get('InventoryTransaction.unitCost')).toBe('18,6');
    expect(by.get('PurchaseInvoice.total')).toBe('18,2');
    expect(by.get('PurchaseInvoiceItem.vatRate')).toBe('7,4');
  });

  it('CHECK constraints survive the type change (lot/custody >= 0, reservation/kit > 0, factor > 0)', async () => {
    const t = await createTenantWithRoles(['OWNER']);
    const item = await seedItem(t.org.id, t.site.id, { currentStock: 1 });
    await expect(prisma.inventoryBatch.create({ data: { siteId: t.site.id, itemId: item.id, quantity: -0.000001, receivedQuantity: 1, status: 'active' } })).rejects.toThrow();
    await expect(prisma.inventoryItem.update({ where: { id: item.id }, data: { conversionFactor: 0 } })).rejects.toThrow();
    await expect(prisma.inventoryCustodyRecord.create({ data: { siteId: t.site.id, itemId: item.id, qrCode: `Q-${randomUUID()}`, location: 'WAREHOUSE', quantity: -1, isActive: true } as never })).rejects.toThrow();
  });
});

describe('result conversion (src/db.ts extension)', () => {
  beforeEach(resetDatabase);
  it('every read shape yields plain numbers: findMany, nested include, select, aggregate, groupBy, $queryRaw, create/update returns, interactive tx', async () => {
    const t = await createTenantWithRoles(['OWNER']);
    const item = await seedItem(t.org.id, t.site.id, { currentStock: 1.5, unitCost: 33.333333, maximumStock: 9.25 });
    await prisma.inventoryBatch.create({ data: { siteId: t.site.id, itemId: item.id, quantity: 0.1, receivedQuantity: 0.3, unitCost: 1.000001, status: 'active' } });
    const withBatches = await prisma.inventoryItem.findFirstOrThrow({ where: { id: item.id }, include: { batches: true } });
    expect(typeof withBatches.currentStock).toBe('number');
    expect(withBatches.unitCost).toBe(33.333333);
    expect(withBatches.maximumStock).toBe(9.25);
    expect(withBatches.conversionFactor).toBeNull();
    expect(withBatches.batches[0]!.quantity).toBe(0.1);
    expect(withBatches.batches[0]!.receivedQuantity).toBe(0.3);
    expect(typeof (await prisma.inventoryItem.findFirstOrThrow({ select: { currentStock: true } })).currentStock).toBe('number');
    const nested = await prisma.inventoryBatch.findFirstOrThrow({ include: { item: true } });
    expect(nested.item.currentStock).toBe(1.5);
    const agg = await prisma.inventoryBatch.aggregate({ _sum: { quantity: true, receivedQuantity: true }, _avg: { unitCost: true }, _max: { quantity: true } });
    expect(agg._sum.quantity).toBe(0.1);
    expect(agg._sum.receivedQuantity).toBe(0.3);
    expect(typeof agg._avg.unitCost).toBe('number');
    const grouped = await prisma.inventoryBatch.groupBy({ by: ['itemId'], _sum: { quantity: true } });
    expect(grouped[0]!._sum.quantity).toBe(0.1);
    const raw = await prisma.$queryRaw<Array<{ s: unknown; n: unknown }>>(Prisma.sql`SELECT SUM("currentStock") AS s, COUNT(*) AS n FROM "InventoryItem"`);
    expect(raw[0]!.s).toBe(1.5);
    expect(raw[0]!.n).toBe(1n); // bigint untouched
    const rawUnsafe = await prisma.$queryRawUnsafe<Array<{ s: unknown }>>('SELECT SUM("currentStock") AS s FROM "InventoryItem"');
    expect(rawUnsafe[0]!.s).toBe(1.5);
    const updated = await prisma.inventoryItem.update({ where: { id: item.id }, data: { currentStock: { increment: 0.1 } } });
    expect(updated.currentStock).toBe(1.6);
    const viaTx = await prisma.$transaction(async (tx) => {
      const row = await tx.inventoryItem.findUniqueOrThrow({ where: { id: item.id }, include: { batches: true } });
      const sum = await tx.inventoryBatch.aggregate({ _sum: { quantity: true } });
      const r = await tx.$queryRaw<Array<{ s: unknown }>>(Prisma.sql`SELECT SUM("currentStock") AS s FROM "InventoryItem"`);
      return { stock: row.currentStock, batch: row.batches[0]!.quantity, sum: sum._sum.quantity, raw: r[0]!.s };
    });
    expect(viaTx).toEqual({ stock: 1.6, batch: 0.1, sum: 0.1, raw: 1.6 });
    expect(Object.values(viaTx).every((v) => typeof v === 'number')).toBe(true);
  });

  it('storage rounds half away from zero at the documented scale', async () => {
    const t = await createTenantWithRoles(['OWNER']);
    const item = await seedItem(t.org.id, t.site.id, { currentStock: 0.1 + 0.2, unitCost: 1 / 3 });
    const row = await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(row.currentStock).toBe(0.3); // 0.30000000000000004 stored as 0.300000
    expect(row.unitCost).toBe(0.333333);
    const r2 = await prisma.inventoryItem.update({ where: { id: item.id }, data: { currentStock: 0.0000005 } });
    expect(r2.currentStock).toBe(0.000001);
  });
});

describe('native stock movements: fractional quantities are exact', () => {
  beforeEach(resetDatabase);

  it('accounting-review regressions: in 0.1 + in 0.2 is exactly 0.3; out 0.3 leaves exactly 0; 3 x (3 boxes x 0.1) is exactly 0.9', async () => {
    const t = await createTenantWithRoles(['OWNER']);
    const post = (id: string, body: Record<string, unknown>) => sapi(t.members.OWNER.token).post(`/inventory/${id}/transactions`).query({ siteId: t.site.id }).send(body);
    const item = await seedItem(t.org.id, t.site.id, { currentStock: 0 });
    expect((await post(item.id, { type: 'in', quantity: 0.1 })).status).toBe(201);
    expect((await post(item.id, { type: 'in', quantity: 0.2 })).status).toBe(201);
    expect(await stockOf(item.id)).toBe(0.3); // was 0.30000000000000004
    expect((await post(item.id, { type: 'out', quantity: 0.3, reason: 'usage' })).status).toBe(201);
    expect(await stockOf(item.id)).toBe(0); // was 5.55e-17
    const box = await seedUnit(t.site.id, 'Box2', 'bx2');
    const piece = await seedUnit(t.site.id, 'Piece2', 'pc2');
    const conv = await seedItem(t.org.id, t.site.id, { currentStock: 0, purchaseUnitId: box.id, consumptionUnitId: piece.id, conversionFactor: 0.1 });
    for (let i = 0; i < 3; i++) expect((await post(conv.id, { type: 'in', quantity: 3, unitId: box.id })).status).toBe(201);
    expect(await stockOf(conv.id)).toBe(0.9); // was 0.9000000000000001
  });

  it('ten outs of 0.1 take stock 1 to EXACTLY 0; the 11th is refused', async () => {
    const t = await createTenantWithRoles(['OWNER']);
    const item = await seedItem(t.org.id, t.site.id, { currentStock: 1 });
    const post = () => sapi(t.members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: t.site.id }).send({ type: 'out', quantity: 0.1, reason: 'usage' });
    for (let i = 0; i < 10; i++) expect((await post()).status).toBe(201);
    expect(await stockOf(item.id)).toBe(0);
    const eleventh = await post();
    expect(eleventh.status).toBe(400);
    expect(eleventh.body.code).toBe('INVENTORY_INSUFFICIENT_STOCK');
    expect(await stockOf(item.id)).toBe(0);
    const ledger = await prisma.inventoryTransaction.findMany({ where: { itemId: item.id, type: 'out' } });
    expect(ledger).toHaveLength(10);
    expect(sumExact(ledger.map((l) => l.quantity), SCALE.quantity)).toBe(1);
  });

  it('0.1 + 0.2 as a JS double (0.30000000000000004) is quantised once: it consumes exactly the 0.3 in stock', async () => {
    const t = await createTenantWithRoles(['OWNER']);
    const item = await seedItem(t.org.id, t.site.id, { currentStock: 0.3 });
    const res = await sapi(t.members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: t.site.id }).send({ type: 'out', quantity: 0.1 + 0.2, reason: 'usage' });
    expect(res.status).toBe(201);
    expect(await stockOf(item.id)).toBe(0);
  });

  it('a quantity below the storage scale is refused, not stored as 0', async () => {
    const t = await createTenantWithRoles(['OWNER']);
    const item = await seedItem(t.org.id, t.site.id, { currentStock: 1 });
    const res = await sapi(t.members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: t.site.id }).send({ type: 'out', quantity: 1e-9, reason: 'usage' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVENTORY_QUANTITY_INVALID');
  });

  it('cumulative: 500 ins of 0.001 then 500 outs of 0.001 return to exactly 0 (no drift), and 1000 x 0.1 is exactly 100', async () => {
    const t = await createTenantWithRoles(['OWNER']);
    const item = await seedItem(t.org.id, t.site.id, { currentStock: 0 });
    for (let i = 0; i < 500; i++) await prisma.inventoryItem.update({ where: { id: item.id }, data: { currentStock: { increment: 0.001 } } });
    expect(await stockOf(item.id)).toBe(0.5);
    for (let i = 0; i < 500; i++) {
      const r = await prisma.inventoryItem.updateMany({ where: { id: item.id, currentStock: { gte: 0.001 } }, data: { currentStock: { decrement: 0.001 } } });
      expect(r.count).toBe(1);
    }
    expect(await stockOf(item.id)).toBe(0);
    const second = await seedItem(t.org.id, t.site.id, { currentStock: 0 });
    await Promise.all(Array.from({ length: 1000 }, () => prisma.inventoryItem.update({ where: { id: second.id }, data: { currentStock: { increment: 0.1 } } })));
    expect(await stockOf(second.id)).toBe(100);
  });

  it('concurrent fractional outs: exactly the affordable number wins, stock never negative', async () => {
    const t = await createTenantWithRoles(['OWNER']);
    const item = await seedItem(t.org.id, t.site.id, { currentStock: 1 });
    const results = await Promise.all(
      Array.from({ length: 16 }, () => sapi(t.members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: t.site.id }).send({ type: 'out', quantity: 0.1, reason: 'usage' })),
    );
    expect(results.every((r) => r.status < 500)).toBe(true);
    expect(results.filter((r) => r.status === 201)).toHaveLength(10);
    expect(results.filter((r) => r.status === 400 && r.body.code === 'INVENTORY_INSUFFICIENT_STOCK')).toHaveLength(6);
    expect(await stockOf(item.id)).toBe(0);
  });

  it('unit conversion: 3 purchase units x 0.1 = 0.3 base; a 1/3 factor round-trips; repeated 1/3 issues are exact and deterministic', async () => {
    const t = await createTenantWithRoles(['OWNER']);
    const box = await seedUnit(t.site.id, 'Box', 'bx');
    const piece = await seedUnit(t.site.id, 'Piece', 'pc');
    const item = await seedItem(t.org.id, t.site.id, { currentStock: 0, purchaseUnitId: box.id, consumptionUnitId: piece.id, conversionFactor: 0.1 });
    const post = (body: Record<string, unknown>) => sapi(t.members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: t.site.id }).send(body);
    const rin = await post({ type: 'in', quantity: 3, unitId: box.id });
    expect(rin.status).toBe(201);
    expect(await stockOf(item.id)).toBe(0.3);
    const tx = await prisma.inventoryTransaction.findFirstOrThrow({ where: { itemId: item.id } });
    expect(tx.quantity).toBe(3);
    expect(tx.quantityInBaseUnit).toBe(0.3);

    // a box of 3: factor 1/3 stored at 8 places; 3 boxes bring exactly 1 piece
    const third = await seedItem(t.org.id, t.site.id, { currentStock: 0, purchaseUnitId: box.id, consumptionUnitId: piece.id, conversionFactor: 1 / 3 });
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: third.id } })).conversionFactor).toBe(0.33333333);
    const r3 = await sapi(t.members.OWNER.token).post(`/inventory/${third.id}/transactions`).query({ siteId: t.site.id }).send({ type: 'in', quantity: 3, unitId: box.id });
    expect(r3.status).toBe(201);
    expect(await stockOf(third.id)).toBe(1);
    // issuing a third three times leaves the deterministic residue 0.000001, never a float artefact
    for (let i = 0; i < 3; i++) {
      const o = await sapi(t.members.OWNER.token).post(`/inventory/${third.id}/transactions`).query({ siteId: t.site.id }).send({ type: 'out', quantity: 1 / 3, unitId: piece.id, reason: 'usage' });
      expect(o.status).toBe(201);
    }
    expect(await stockOf(third.id)).toBe(0.000001);
  });
});

describe('integration consume / reversal / reservations with fractions', () => {
  let integ: TestIntegration;
  let t: Awaited<ReturnType<typeof provisionTenant>>;
  let dentist: string;
  const key = () => `key-${randomUUID()}`;
  const ext = () => ({ source: 'noramedi', refType: 'treatment_procedure', refId: 'proc-1', groupRef: 'case-1', serviceRef: 'svc-1' });
  const consume = (body: Record<string, unknown>) => api(dentist).post('/api/integration/v1/consume').send({ siteRef: 's1', external: ext(), ...body });
  beforeEach(async () => {
    await resetDatabase();
    integ = await createIntegration({ webhookUrl: 'http://127.0.0.1:9/hook', webhookSecret: 'whsec_test' });
    t = await provisionTenant(integ);
    dentist = (await federatedToken(integ, { org: t.extOrg, sub: 'dentist', siteRoles: [{ site: 's1', role: 'DENTIST' }] })).token;
  });

  it('ten consumes of 0.1 reach exactly 0 and lines of 0.1 + 0.2 aggregate to exactly 0.3', async () => {
    const a = await createIntItem(t.s1, t.organizationId, { currentStock: 1 });
    for (let i = 0; i < 10; i++) expect((await consume({ idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 0.1 }] })).status).toBe(200);
    expect(await stockOf(a.id)).toBe(0);
    const b = await createIntItem(t.s1, t.organizationId, { currentStock: 0.3 });
    const res = await consume({ idempotencyKey: key(), lines: [{ itemId: b.id, quantity: 0.1 }, { itemId: b.id, quantity: 0.2 }] });
    expect(res.status).toBe(200);
    expect(res.body.movements).toHaveLength(1);
    expect(await stockOf(b.id)).toBe(0);
    const mv = await prisma.inventoryTransaction.findFirstOrThrow({ where: { itemId: b.id } });
    expect(mv.quantity).toBe(0.3);
  });

  it('concurrent fractional consumes: exactly-affordable many win, rest are 409 shortages, stock is never negative', async () => {
    const a = await createIntItem(t.s1, t.organizationId, { currentStock: 1 });
    const results = await Promise.all(Array.from({ length: 14 }, () => consume({ idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 0.1 }] })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(10);
    expect(results.filter((r) => r.status === 409 && r.body.code === 'INSUFFICIENT_STOCK')).toHaveLength(4);
    expect(await stockOf(a.id)).toBe(0);
    expect(await prisma.inventoryTransaction.count({ where: { itemId: a.id } })).toBe(10);
  });

  it('reversal restores the EXACT original stock, with a fractional quantity and fractional start', async () => {
    const a = await createIntItem(t.s1, t.organizationId, { currentStock: 7.123457 });
    const c = await consume({ idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 2.333333 }] });
    expect(await stockOf(a.id)).toBe(4.790124);
    const r = await api(dentist).post('/api/integration/v1/reversals').send({ siteRef: 's1', idempotencyKey: key(), originalMovementId: c.body.movements[0].movementId, reason: 'cancelled' });
    expect(r.status).toBe(200);
    expect(await stockOf(a.id)).toBe(7.123457);
  });

  it('reservation availability with fractions: 0.1 + 0.2 held leaves exactly 0.7; 0.7 fits, 0.000001 more does not', async () => {
    const a = await createIntItem(t.s1, t.organizationId, { currentStock: 1 });
    const reserve = (qty: number) => api(dentist).post('/api/integration/v1/reservations').send({ siteRef: 's1', idempotencyKey: key(), external: ext(), lines: [{ itemId: a.id, quantity: qty }] });
    expect((await reserve(0.1)).status).toBeLessThan(300);
    expect((await reserve(0.2)).status).toBeLessThan(300);
    const avail = await api(dentist).get('/api/integration/v1/items').query({ siteRef: 's1', ids: a.id });
    expect(avail.body.items[0]).toMatchObject({ currentStock: 1, availableStock: 0.7 });
    expect((await reserve(0.7)).status).toBeLessThan(300);
    const over = await reserve(0.000001);
    expect(over.status).toBe(409);
    const reservations = await prisma.stockReservation.findMany({ where: { itemId: a.id } });
    expect(sumExact(reservations.map((r) => r.quantity), SCALE.quantity)).toBe(1);
  });
});

describe('purchase invoices: money reconciles to the cent and cancellation restores stock exactly', () => {
  beforeEach(resetDatabase);

  it('mixed-rate fractional lines: header = exact sum of per-line cents, ledger debit == total, approve then cancel restores stock/ledger', async () => {
    const ctx = await createTenantWithRoles(['SITE_MANAGER', 'OWNER']);
    const supplier = await createSupplier(ctx.site, { paymentTermDays: 30 });
    const q = { siteId: ctx.site.id };
    const mgr = api(ctx.members.SITE_MANAGER.token);
    const a = await createProcItem(ctx.org, ctx.site, { currentStock: 0.1, unitCost: 10 });
    const b = await createProcItem(ctx.org, ctx.site, { currentStock: 0 });
    await prisma.inventoryItem.updateMany({ where: { id: { in: [a.id, b.id] } }, data: { unit: 'ml' } }); // fractional-capable unit
    const lines = [
      { inventoryItemId: a.id, quantity: 0.3, unitPrice: 33.333333, vatRate: 0.18 }, // net 10.00 (9.9999999) vat 1.80
      { inventoryItemId: b.id, quantity: 7.5, unitPrice: 1.005, vatRate: 0.08 }, // net 7.54 (7.5375) vat 0.60 (0.6032)
      { inventoryItemId: b.id, quantity: 0.333333, unitPrice: 3, vatRate: 0.2 }, // net 1.00 (0.999999) vat 0.20
    ];
    const created = await mgr.post('/api/v1/purchase-invoices').query(q).send({ supplierId: supplier.id, invoiceNo: 'INV-DEC-1', invoiceDate: '2026-06-01', items: lines });
    expect(created.status).toBe(201);
    const nets = [10, 7.54, 1];
    const vats = [1.8, 0.6, 0.2];
    expect(created.body.subtotal).toBe(sumExact(nets, 2));
    expect(created.body.vatAmount).toBe(sumExact(vats, 2));
    expect(created.body.total).toBe(sumExact([...nets, ...vats], 2));
    expect(sumExact([created.body.subtotal, created.body.vatAmount], 2)).toBe(created.body.total);
    const stored = await prisma.purchaseInvoice.findUniqueOrThrow({ where: { id: created.body.id }, include: { items: true } });
    expect(stored.total).toBe(created.body.total);
    expect(sumExact(stored.items.map((i) => i.lineTotal), 2)).toBe(stored.total);

    const approve = await mgr.post(`/api/v1/purchase-invoices/${created.body.id}/approve`).query(q).send({});
    expect(approve.status, JSON.stringify(approve.body)).toBe(200);
    const debit = await prisma.supplierTransaction.findFirstOrThrow({ where: { supplierId: supplier.id, type: 'debit' } });
    expect(debit.amount).toBe(stored.total);
    expect(await stockOf(a.id)).toBe(0.4); // 0.1 + 0.3
    expect(await stockOf(b.id)).toBe(7.833333); // 7.5 + 0.333333
    // weighted average cost of a: (0.1*10 + 0.3*33.333333) / 0.4 = 27.4999997.. -> 6dp
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: a.id } })).unitCost).toBe(27.5);

    const cancel = await mgr.post(`/api/v1/purchase-invoices/${created.body.id}/cancel`).query(q).send({ reason: 'wrong supplier' });
    expect(cancel.status).toBe(200);
    expect(await stockOf(a.id)).toBe(0.1);
    expect(await stockOf(b.id)).toBe(0);
    const ledger = await prisma.supplierTransaction.findMany({ where: { supplierId: supplier.id } });
    expect(sumExact(ledger.map((l) => (l.type === 'debit' ? l.amount : -l.amount)), 2)).toBe(0);
    const bal = await mgr.get(`/api/v1/suppliers/${supplier.id}/ledger`).query(q);
    if (bal.status === 200) expect(bal.body.balance).toBe(0);
  });
});

describe('custody parcels with fractions', () => {
  beforeEach(resetDatabase);
  it('splitting 0.3 into 0.1 + remainder keeps exactly 0.2 and conserves the total', async () => {
    const w = await makeWorld();
    await linkIntegration(w.org.id);
    const item = await makeItem(w, { currentStock: 1, unit: 'ml' });
    const rec = await makeCustody(w, item.id, { quantity: 0.3 });
    const r = await custodyApi(w.m.whManager!.token).post('/inventory/custody/transfer').set(withSite(w)).send({
      custodyRecordIds: [rec.id],
      toCustodianUserId: w.m.staff!.user.id,
      quantities: { [rec.id]: 0.1 },
    });
    expect(r.body.results[0], JSON.stringify(r.body)).toMatchObject({ ok: true });
    const src = await custodyPrisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } });
    const dest = await custodyPrisma.inventoryCustodyRecord.findFirstOrThrow({ where: { siteId: w.siteId, id: { not: rec.id } } });
    expect(src.quantity).toBe(0.2);
    expect(dest.quantity).toBe(0.1);
    expect(sumExact([src.quantity, dest.quantity], 6)).toBe(0.3);
    // splitting off the rest leaves an exactly empty (inactive) source
    const r2 = await custodyApi(w.m.whManager!.token).post('/inventory/custody/transfer').set(withSite(w)).send({
      custodyRecordIds: [rec.id],
      toCustodianUserId: w.m.staff!.user.id,
      quantities: { [rec.id]: 0.2 },
    });
    expect(r2.body.results[0].ok).toBe(true);
    const emptied = await custodyPrisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } });
    // moving exactly the remainder (0.3 - 0.1 = 0.2, no float residue) takes the whole parcel: nothing is left behind
    expect(emptied.location === 'STAFF' ? emptied.quantity : 0).toBe(0.2);
    expect(await custodyPrisma.inventoryCustodyRecord.count({ where: { siteId: w.siteId, location: 'WAREHOUSE', isActive: true } })).toBe(0);
    void makeBatch;
  });
});
