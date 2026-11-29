/**
 * Accounting review 2026-11 regression tests: M4 quantity bounds, M5 unit precision, M6 reservation-aware depletion,
 * M7 externalSource spoof / integration-identity reversal, L8 split-off terminal custody, Low cost projection.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { createMember } from '../../support/factories.js';
import { createIntegration, createItem, federatedToken, provisionTenant, serviceToken, type TestIntegration } from './helpers.js';

const B = '/api/integration/v1';
const key = () => `key-${randomUUID()}`;
const ext = (r = 'p') => ({ source: 'noramedi', refType: 'proc', refId: r });

let integ: TestIntegration;
let t: Awaited<ReturnType<typeof provisionTenant>>;
let tok: string;
let owner: Awaited<ReturnType<typeof createMember>>;
const stock = async (id: string) => (await prisma.inventoryItem.findUniqueOrThrow({ where: { id } })).currentStock;
const consume = (body: Record<string, unknown>, token = tok) => api(token).post(`${B}/consume`).send({ siteRef: 's1', external: ext(), idempotencyKey: key(), ...body });
const reserve = (body: Record<string, unknown>) => api(tok).post(`${B}/reservations`).send({ siteRef: 's1', external: ext(), idempotencyKey: key(), ...body });
const commit = (g: string) => api(tok).post(`${B}/reservations/${g}/commit`).send({ siteRef: 's1', idempotencyKey: key() });

beforeEach(async () => {
  await resetDatabase();
  integ = await createIntegration();
  t = await provisionTenant(integ);
  const fed = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'owner' });
  tok = fed.token;
  for (const f of ['procurement', 'inventory.pro']) {
    const n = await prisma.organizationEntitlement.updateMany({ where: { organizationId: t.organizationId, featureKey: f }, data: { enabled: true } });
    if (!n.count) await prisma.organizationEntitlement.create({ data: { organizationId: t.organizationId, featureKey: f, enabled: true, source: 'MANUAL' } });
  }
  owner = await createMember(t.organizationId, { role: 'OWNER' });
});
afterAll(() => prisma.$disconnect());

describe('M4/M5 integration quantity bounds and unit precision', () => {
  it('rejects out-of-range quantities on consume / reserve / kit even in warn mode (no -1e300 ledger row)', async () => {
    const item = await createItem(t.s1, t.organizationId, { currentStock: 5 });
    for (const q of [1e300, 2e9, 1e-12, 1e-320, 0, -1]) {
      const c = await consume({ insufficientStockMode: 'warn', lines: [{ itemId: item.id, quantity: q }] });
      expect(c.status, `consume ${q}`).toBe(400);
      const r = await reserve({ insufficientStockMode: 'warn', lines: [{ itemId: item.id, quantity: q }] });
      expect(r.status, `reserve ${q}`).toBe(400);
    }
    expect(await stock(item.id)).toBe(5);
    expect(await prisma.inventoryTransaction.count({ where: { itemId: item.id } })).toBe(0);
    // per-item SUM of lines is bounded as well, and so is a huge kit multiplier
    const sum = await consume({ insufficientStockMode: 'warn', lines: [{ itemId: item.id, quantity: 6e8 }, { itemId: item.id, quantity: 6e8 }] });
    expect(sum.status).toBe(400);
    expect(sum.body.code).toBe('INVENTORY_QUANTITY_INVALID');
    await prisma.consumptionKit.create({ data: { siteId: t.s1, name: 'k', externalKey: 'svc', isActive: true, lines: { create: [{ itemId: item.id, quantity: 100 }] } } });
    const kit = await consume({ insufficientStockMode: 'warn', kitExternalKey: 'svc', kitQuantity: 1e8 });
    expect(kit.status).toBe(400);
    expect(await stock(item.id)).toBe(5);
    // boundary values still work
    expect((await consume({ lines: [{ itemId: item.id, quantity: 1e-6 }] })).status).toBe(200);
  });

  it('applies the native unit-precision rule: an integer-only unit refuses fractional integration quantities', async () => {
    const piece = await createItem(t.s1, t.organizationId, { currentStock: 10, unit: 'piece' });
    const ml = await createItem(t.s1, t.organizationId, { currentStock: 10, unit: 'ml' });
    const c = await consume({ lines: [{ itemId: piece.id, quantity: 0.5 }] });
    expect(c.status).toBe(400);
    expect(c.body.code).toBe('INVENTORY_QUANTITY_PRECISION_INVALID');
    expect((await reserve({ lines: [{ itemId: piece.id, quantity: 1.5 }] })).status).toBe(400);
    expect(await stock(piece.id)).toBe(10);
    expect((await consume({ lines: [{ itemId: piece.id, quantity: 2 }] })).status).toBe(200);
    expect((await consume({ lines: [{ itemId: ml.id, quantity: 0.25 }] })).status).toBe(200);
    // a consumption unit that forbids fractions governs over the legacy unit enum
    const cu = await prisma.inventoryUnit.create({ data: { siteId: t.s1, name: 'Pc', abbreviation: 'pc', allowsFractionalQuantity: false } as never });
    const whole = await createItem(t.s1, t.organizationId, { currentStock: 10, unit: 'ml', consumptionUnitId: cu.id });
    expect((await consume({ lines: [{ itemId: whole.id, quantity: 0.5 }] })).status).toBe(400);
  });
});

describe('M6 reservations reduce availability for every non-override stock reduction', () => {
  async function reservedItem() {
    const item = await createItem(t.s1, t.organizationId, { currentStock: 5 });
    const r = await reserve({ lines: [{ itemId: item.id, quantity: 5 }] });
    expect(r.status).toBe(201);
    const N = api(owner.token);
    const as = await N.post('/api/v1/inventory/custody/assign-from-stock').query({ siteId: t.s1 }).send({ itemId: item.id, quantity: 3, toCustodianUserId: owner.user.id });
    expect(as.status).toBeLessThan(300);
    return { item, group: r.body.reservationGroupId as string, rid: as.body.custodyRecordId as string, N };
  }

  it('custody consume of reserved stock is refused (INVENTORY_STOCK_RESERVED) and the commit stays valid', async () => {
    const { item, group, rid, N } = await reservedItem();
    const cons = await N.post('/api/v1/inventory/custody/consume').query({ siteId: t.s1 }).send({ custodyRecordIds: [rid], reason: 'usage' });
    expect(JSON.stringify(cons.body)).toContain('INVENTORY_STOCK_RESERVED');
    expect(await stock(item.id)).toBe(5);
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rid } })).location).not.toBe('CONSUMED');
    const c = await commit(group);
    expect(c.status).toBe(200);
    expect(c.body.movements[0]).toMatchObject({ quantity: 5, shortage: false });
    expect(await stock(item.id)).toBe(0);
  });

  it('custody consume of the UNreserved part still works (practitioners consume directly)', async () => {
    const item = await createItem(t.s1, t.organizationId, { currentStock: 5 });
    expect((await reserve({ lines: [{ itemId: item.id, quantity: 2 }] })).status).toBe(201);
    const N = api(owner.token);
    const as = await N.post('/api/v1/inventory/custody/assign-from-stock').query({ siteId: t.s1 }).send({ itemId: item.id, quantity: 3, toCustodianUserId: owner.user.id });
    const cons = await N.post('/api/v1/inventory/custody/consume').query({ siteId: t.s1 }).send({ custodyRecordIds: [as.body.custodyRecordId], reason: 'usage' });
    expect(cons.status).toBe(200);
    expect(await stock(item.id)).toBe(2);
  });

  it('loss approval cannot write off reserved stock; it succeeds once the reservation is released', async () => {
    const { item, group, rid, N } = await reservedItem();
    expect((await N.post('/api/v1/inventory/custody/loss').query({ siteId: t.s1 }).send({ custodyRecordIds: [rid], reason: 'lost', type: 'LOST' })).status).toBeLessThan(300);
    const appr = await N.post('/api/v1/inventory/custody/loss/approve').query({ siteId: t.s1 }).send({ custodyRecordIds: [rid], reason: 'ok' });
    expect(JSON.stringify(appr.body)).toContain('INVENTORY_STOCK_RESERVED');
    expect(await stock(item.id)).toBe(5);
    expect((await api(tok).post(`${B}/reservations/${group}/release`).send({ siteRef: 's1', idempotencyKey: key() })).status).toBe(200);
    const again = await N.post('/api/v1/inventory/custody/loss/approve').query({ siteId: t.s1 }).send({ custodyRecordIds: [rid], reason: 'ok' });
    expect(again.status).toBe(200);
    expect(await stock(item.id)).toBe(2);
  });

  it('purchase-invoice cancellation cannot remove reserved stock (409 INVENTORY_STOCK_RESERVED)', async () => {
    const item = await createItem(t.s1, t.organizationId, { currentStock: 0 });
    const supplier = await prisma.supplier.create({ data: { siteId: t.s1, name: 'S' } });
    const N = api(owner.token);
    const q = { siteId: t.s1 };
    const inv = await N.post('/api/v1/purchase-invoices').query(q).send({ supplierId: supplier.id, invoiceNo: `I-${randomUUID().slice(0, 6)}`, invoiceDate: '2026-06-01', items: [{ inventoryItemId: item.id, quantity: 5, unitPrice: 10, vatRate: 0.1 }] });
    expect((await N.post(`/api/v1/purchase-invoices/${inv.body.id}/approve`).query(q).send({})).status).toBe(200);
    expect((await reserve({ lines: [{ itemId: item.id, quantity: 4 }] })).status).toBe(201);
    const cancel = await N.post(`/api/v1/purchase-invoices/${inv.body.id}/cancel`).query(q).send({ reason: 'x' });
    expect(cancel.status).toBe(409);
    expect(cancel.body.code).toBe('INVENTORY_STOCK_RESERVED');
    expect(await stock(item.id)).toBe(5);
  });
});

describe('M7 externalSource spoof / integration identity', () => {
  async function parcel(warehouse = false) {
    const item = await createItem(t.s1, t.organizationId, { currentStock: 5 });
    const N = api(owner.token);
    if (warehouse) {
      // A WAREHOUSE parcel may be consumed directly by any role holding inventory.consume (decisions.md row 10).
      const rec = await prisma.inventoryCustodyRecord.create({ data: { siteId: t.s1, itemId: item.id, qrCode: `NM-${randomUUID().slice(0, 8)}`, location: 'WAREHOUSE', quantity: 3 } });
      return { item, N, rid: rec.id };
    }
    const as = await N.post('/api/v1/inventory/custody/assign-from-stock').query({ siteId: t.s1 }).send({ itemId: item.id, quantity: 3, toCustodianUserId: owner.user.id });
    expect(as.status, JSON.stringify(as.body)).toBeLessThan(300);
    return { item, N, rid: as.body.custodyRecordId as string };
  }

  it('a native caller supplying externalSource gets NO integration identity on the ledger row and cannot be reversed by an integration', async () => {
    const { item, N, rid } = await parcel();
    const r = await N.post('/api/v1/inventory/custody/consume').query({ siteId: t.s1 }).send({ custodyRecordIds: [rid], reason: 'usage', externalSource: 'noramedi', externalRefType: 'x', externalRefId: 'y' });
    expect(r.status).toBe(200);
    expect(await stock(item.id)).toBe(2);
    const mv = await prisma.inventoryTransaction.findFirstOrThrow({ where: { itemId: item.id, type: 'out' } });
    expect([mv.externalSource, mv.writtenByIntegrationId]).toEqual([null, null]);
    expect(mv).toMatchObject({ externalRefType: 'x', externalRefId: 'y', reason: 'treatment_use' }); // opaque linkage kept
    const ev = await prisma.inventoryCustodyEvent.findFirstOrThrow({ where: { custodyRecordId: rid, type: 'CONSUME' } });
    expect(ev.externalSource).toBe('noramedi'); // informational linkage on the custody event (recall lookup) is unchanged
    const rv = await api(tok).post(`${B}/reversals`).send({ siteRef: 's1', idempotencyKey: key(), originalMovementId: mv.id, reason: 'x' });
    expect(rv.status).toBe(404);
    expect(await stock(item.id)).toBe(2);
  });

  it('an integration session writes its own source and identity; a foreign source is not recorded', async () => {
    const wrongP = await parcel(true);
    const I = api(tok);
    const wrong = await I.post('/api/v1/inventory/custody/consume').query({ siteId: t.s1 }).send({ custodyRecordIds: [wrongP.rid], reason: 'usage', externalSource: 'partner-deadbeef', externalRefType: 'x', externalRefId: 'y' });
    expect(wrong.status).toBe(200);
    const wmv = await prisma.inventoryTransaction.findFirstOrThrow({ where: { itemId: wrongP.item.id, type: 'out' } });
    expect([wmv.externalSource, wmv.writtenByIntegrationId]).toEqual([null, null]);

    const { item, rid } = await parcel(true);
    const ok = await I.post('/api/v1/inventory/custody/consume').query({ siteId: t.s1 }).send({ custodyRecordIds: [rid], reason: 'usage', externalSource: 'noramedi', externalRefType: 'x', externalRefId: 'y' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const mv = await prisma.inventoryTransaction.findFirstOrThrow({ where: { itemId: item.id, type: 'out' } });
    expect([mv.externalSource, mv.writtenByIntegrationId]).toEqual(['noramedi', integ.id]);
    const rv = await api(tok).post(`${B}/reversals`).send({ siteRef: 's1', idempotencyKey: key(), originalMovementId: mv.id, reason: 'cancelled' });
    expect(rv.status).toBe(200);
  });

  it('reversal authorization is tied to the integration identity, not just the source string', async () => {
    const item = await createItem(t.s1, t.organizationId, { currentStock: 10 });
    const c = await consume({ lines: [{ itemId: item.id, quantity: 2 }] });
    const id = c.body.movements[0].movementId as string;
    expect((await prisma.inventoryTransaction.findUniqueOrThrow({ where: { id } })).writtenByIntegrationId).toBe(integ.id);
    // Same source string, written by a DIFFERENT integration: not reversible by this one (indistinguishable from missing).
    const other = await prisma.integrationClient.create({ data: { kind: 'NORAMEDI', name: 'Other', issuer: `https://other.test/${randomUUID()}` } });
    await prisma.$executeRawUnsafe('ALTER TABLE "InventoryTransaction" DISABLE TRIGGER ns_append_only_tx');
    try {
      await prisma.$executeRawUnsafe(`UPDATE "InventoryTransaction" SET "writtenByIntegrationId" = '${other.id}' WHERE id = '${id}'`);
    } finally {
      await prisma.$executeRawUnsafe('ALTER TABLE "InventoryTransaction" ENABLE TRIGGER ns_append_only_tx');
    }
    const denied = await api(tok).post(`${B}/reversals`).send({ siteRef: 's1', idempotencyKey: key(), originalMovementId: id, reason: 'x' });
    expect(denied.status).toBe(404);
    expect(await stock(item.id)).toBe(8);
  });
});

describe('L8 split-off terminal custody records are not active', () => {
  it('a partial custody consume stores the CONSUMED destination with isActive=false', async () => {
    const item = await createItem(t.s1, t.organizationId, { currentStock: 10 });
    const N = api(owner.token);
    const as = await N.post('/api/v1/inventory/custody/assign-from-stock').query({ siteId: t.s1 }).send({ itemId: item.id, quantity: 6, toCustodianUserId: owner.user.id });
    const rid = as.body.custodyRecordId as string;
    const r = await N.post('/api/v1/inventory/custody/consume').query({ siteId: t.s1 }).send({ custodyRecordIds: [rid], reason: 'usage', quantities: { [rid]: 2 } });
    expect(r.status).toBe(200);
    const recs = await prisma.inventoryCustodyRecord.findMany({ where: { itemId: item.id } });
    const consumed = recs.filter((x) => x.location === 'CONSUMED');
    expect(consumed).toHaveLength(1);
    expect(consumed[0]).toMatchObject({ quantity: 2, isActive: false });
    expect(recs.find((x) => x.id === rid)).toMatchObject({ quantity: 4, isActive: true });
  });
});

describe('Low: cost projection on consume / commit responses', () => {
  it('SERVICE sessions see unitCost only with stock.cost.read (consume and commit, also on idempotent replay)', async () => {
    const item = await createItem(t.s1, t.organizationId, { currentStock: 20, unitCost: 7 });
    const plain = await serviceToken(integ, { org: t.extOrg });
    const costed = await serviceToken(integ, { org: t.extOrg, scopes: ['stock.consume', 'stock.commit', 'stock.cost.read'] });
    const k = key();
    const a = await consume({ idempotencyKey: k, lines: [{ itemId: item.id, quantity: 1 }] }, plain.token);
    expect(a.status).toBe(200);
    expect(a.body.movements[0].unitCost).toBeNull();
    const replayToCosted = await consume({ idempotencyKey: k, lines: [{ itemId: item.id, quantity: 1 }] }, costed.token);
    expect(replayToCosted.body.replayed).toBe(true);
    expect(replayToCosted.body.movements[0].unitCost).toBe(7);
    const replayToPlain = await consume({ idempotencyKey: k, lines: [{ itemId: item.id, quantity: 1 }] }, plain.token);
    expect(replayToPlain.body.movements[0].unitCost).toBeNull();

    // reservations are not offered to SERVICE sessions: reserve as the delegated user, commit as the service
    const r = await api(tok).post(`${B}/reservations`).send({ siteRef: 's1', external: ext('c'), idempotencyKey: key(), lines: [{ itemId: item.id, quantity: 2 }] });
    const cm = await api(plain.token).post(`${B}/reservations/${r.body.reservationGroupId}/commit`).send({ siteRef: 's1', idempotencyKey: key() });
    expect(cm.status).toBe(200);
    expect(cm.body.movements[0].unitCost).toBeNull();
    const cmReplay = await api(costed.token).post(`${B}/reservations/${r.body.reservationGroupId}/commit`).send({ siteRef: 's1', idempotencyKey: key() });
    expect(cmReplay.body.movements[0].unitCost).toBe(7);
  });

  it('DELEGATED sessions follow the role: OWNER sees the cost, a role without inventory.cost.read does not', async () => {
    const item = await createItem(t.s1, t.organizationId, { currentStock: 20, unitCost: 7 });
    const withCost = await consume({ lines: [{ itemId: item.id, quantity: 1 }] });
    expect(withCost.body.movements[0].unitCost).toBe(7);
    const viewer = (await federatedToken(integ, { org: t.extOrg, siteRoles: [{ site: 's1', role: 'WAREHOUSE_STAFF' }], sub: 'wstaff' })).token;
    const noCost = await consume({ lines: [{ itemId: item.id, quantity: 1 }] }, viewer);
    expect(noCost.status).toBe(200);
    expect(noCost.body.movements[0].unitCost).toBeNull();
  });
});
