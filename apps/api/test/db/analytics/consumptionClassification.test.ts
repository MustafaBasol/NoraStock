/**
 * Accounting review 2026-11 — H1/H2/M3: ONE consumption predicate and BASE-unit arithmetic across the report, ABC, risk analytics,
 * dashboard and netConsumption (src/services/inventory/consumptionClassification.ts).
 */
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { createMember } from '../../support/factories.js';
import { consumptionPredicateSql, isConsumptionRow } from '../../../src/services/inventory/consumptionClassification.js';
import { createIntegration, createItem, federatedToken, provisionTenant } from '../integration/helpers.js';

const B = '/api/integration/v1';
const key = () => `key-${randomUUID()}`;
const ext = (r: string) => ({ source: 'noramedi', refType: 'proc', refId: r });
const win = () => ({
  from: new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10),
  to: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
});

let t: Awaited<ReturnType<typeof provisionTenant>>;
let tok: string;
let owner: Awaited<ReturnType<typeof createMember>>;

beforeEach(async () => {
  await resetDatabase();
  const integ = await createIntegration();
  t = await provisionTenant(integ);
  tok = (await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'owner' })).token;
  for (const f of ['procurement', 'inventory.pro']) {
    const n = await prisma.organizationEntitlement.updateMany({ where: { organizationId: t.organizationId, featureKey: f }, data: { enabled: true } });
    if (!n.count) await prisma.organizationEntitlement.create({ data: { organizationId: t.organizationId, featureKey: f, enabled: true, source: 'MANUAL' } });
  }
  owner = await createMember(t.organizationId, { role: 'OWNER' });
});
afterAll(() => prisma.$disconnect());

/** Ledger row written directly (append-only table; INSERT allowed). */
const row = (itemId: string, over: Record<string, unknown> = {}) =>
  prisma.inventoryTransaction.create({
    data: { siteId: t.s1, itemId, type: 'out', quantity: 1, unitCost: 10, reason: 'usage', performedById: owner.user.id, ...over } as never,
  });

async function views() {
  const N = api(owner.token);
  const q = { siteId: t.s1, ...win() };
  const rep = await N.get('/api/v1/inventory-reports/consumption/by-item').query(q);
  const abc = await N.get('/api/v1/inventory-analytics/abc').query({ siteId: t.s1 });
  const dash = await N.get('/api/v1/inventory/dashboard').query({ siteId: t.s1 });
  expect(rep.status).toBe(200);
  expect(abc.status).toBe(200);
  expect(dash.status).toBe(200);
  const byName = (list: Array<Record<string, unknown>>, nameKey: string, qtyKey: string) =>
    Object.fromEntries(list.map((g) => [String(g[nameKey]), Number(g[qtyKey])] as [string, number]).filter(([, v]) => v > 0));
  return {
    report: byName(rep.body.groups, 'label', 'quantity'),
    reportCost: Number(rep.body.summary.totalCost),
    abc: byName(abc.body.items, 'itemName', 'usageQuantity'),
    dashboard: byName(dash.body.charts.topConsumedItems, 'name', 'quantity'),
    dashboardCost: Number(dash.body.kpis.consumptionCostThisMonth),
  };
}

describe('H1 one consumption predicate: report == ABC == dashboard', () => {
  it('counts reservation commits, integration consumption with a free reason and kit rows; never wastage, manual outs or invoice-cancellation outs', async () => {
    const mk = (name: string) => createItem(t.s1, t.organizationId, { name, currentStock: 100, unitCost: 10 });
    const [alpha, beta, gamma, delta, waste, manual, cancel, intWaste] = await Promise.all(
      ['Alpha', 'Beta', 'Gamma', 'Delta', 'Waste', 'Manual', 'Cancel', 'IntWaste'].map(mk),
    );
    // Alpha: integration consume, default reason. Beta: reserve + commit ('reservation_committed'). Gamma: free integration reason.
    await api(tok).post(`${B}/consume`).send({ siteRef: 's1', external: ext('1'), idempotencyKey: key(), lines: [{ itemId: alpha!.id, quantity: 2 }] });
    const r = await api(tok).post(`${B}/reservations`).send({ siteRef: 's1', external: ext('2'), idempotencyKey: key(), lines: [{ itemId: beta!.id, quantity: 3 }] });
    expect((await api(tok).post(`${B}/reservations/${r.body.reservationGroupId}/commit`).send({ siteRef: 's1', idempotencyKey: key() })).status).toBe(200);
    await api(tok).post(`${B}/consume`).send({ siteRef: 's1', external: ext('3'), idempotencyKey: key(), reason: 'treatment_done', lines: [{ itemId: gamma!.id, quantity: 4 }] });
    // Delta: native clinical usage.
    await row(delta!.id, { quantity: 1, reason: 'usage' });
    // NOT consumption: native wastage, a native manual out with a non-clinical reason, an invoice-cancellation out, integration wastage.
    await row(waste!.id, { quantity: 50, reason: 'wastage' });
    await row(manual!.id, { quantity: 40, reason: 'sample_to_lab' });
    await row(cancel!.id, { quantity: 30, reason: 'purchase_invoice_cancellation', referenceType: 'PURCHASE_INVOICE', referenceId: randomUUID() });
    await row(intWaste!.id, { quantity: 20, reason: 'wastage', externalSource: 'noramedi', externalRefType: 'p', externalRefId: 'w' });

    const v = await views();
    const expected = { Alpha: 2, Beta: 3, Gamma: 4, Delta: 1 };
    expect(v.report).toEqual(expected);
    expect(v.abc).toEqual(expected);
    expect(v.dashboard).toEqual(expected);
    expect(v.reportCost).toBe(100);
    expect(v.dashboardCost).toBe(100);
  });

  it('M3: a REAL purchase-invoice cancellation never inflates consumption', async () => {
    const item = await createItem(t.s1, t.organizationId, { name: 'Invoiced', currentStock: 0, unitCost: 10 });
    const supplier = await prisma.supplier.create({ data: { siteId: t.s1, name: 'S' } });
    const N = api(owner.token);
    const q = { siteId: t.s1 };
    const inv = await N.post('/api/v1/purchase-invoices').query(q).send({ supplierId: supplier.id, invoiceNo: `I-${randomUUID().slice(0, 6)}`, invoiceDate: '2026-06-01', items: [{ inventoryItemId: item.id, quantity: 5, unitPrice: 10, vatRate: 0.1 }] });
    expect(inv.status).toBe(201);
    expect((await N.post(`/api/v1/purchase-invoices/${inv.body.id}/approve`).query(q).send({})).status).toBe(200);
    expect((await N.post(`/api/v1/purchase-invoices/${inv.body.id}/cancel`).query(q).send({ reason: 'wrong supplier' })).status).toBe(200);
    expect(await prisma.inventoryTransaction.count({ where: { itemId: item.id, type: 'out', reason: 'purchase_invoice_cancellation' } })).toBe(1);
    const v = await views();
    expect(v.report).toEqual({});
    expect(v.abc).toEqual({});
    expect(v.dashboard).toEqual({});
    expect(v.dashboardCost).toBe(0);
  });

  it('the TypeScript twin and the SQL predicate classify every (reason, source, kit) combination identically', async () => {
    const item = await createItem(t.s1, t.organizationId, { currentStock: 1000 });
    const kit = await prisma.consumptionKit.create({ data: { siteId: t.s1, name: 'k', externalKey: 'k1', isActive: true, lines: { create: [{ itemId: item.id, quantity: 1 }] } } });
    const reasons = [null, 'usage', 'treatment_use', 'external_consumption', 'reservation_committed', 'kit_consumption', 'wastage', 'purchase_invoice_cancellation', 'inventory_count', 'treatment_done', 'sample_to_lab'];
    for (const type of ['out', 'in']) {
      for (const reason of reasons) {
        for (const externalSource of [null, 'noramedi']) {
          for (const kitId of [null, kit.id]) {
            await row(item.id, { type, reason, externalSource, kitId });
          }
        }
      }
    }
    const all = await prisma.inventoryTransaction.findMany({ where: { itemId: item.id } });
    const sql = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT t.id FROM "InventoryTransaction" t WHERE t."itemId" = ${item.id} AND ${consumptionPredicateSql('t')}`);
    const sqlIds = new Set(sql.map((r) => r.id));
    expect(all.length).toBe(2 * reasons.length * 4);
    for (const r of all) expect(sqlIds.has(r.id), `${r.type}/${r.reason}/${r.externalSource}/${r.kitId}`).toBe(isConsumptionRow(r));
    expect(sqlIds.size).toBeGreaterThan(0);
  });
});

describe('H2 base units: quantity = COALESCE(quantityInBaseUnit, quantity), cost = baseQty x unitCost', () => {
  it('a purchase-unit manual out (2 boxes x 6) reports 12 base units and cost 120 in report, ABC and dashboard; reversals net in base units', async () => {
    const pu = await prisma.inventoryUnit.create({ data: { siteId: t.s1, name: 'Box', abbreviation: 'bx' } as never });
    const cu = await prisma.inventoryUnit.create({ data: { siteId: t.s1, name: 'Pc', abbreviation: 'pc' } as never });
    const item = await createItem(t.s1, t.organizationId, { name: 'Boxed', currentStock: 100, unit: 'piece', unitCost: 10, purchaseUnitId: pu.id, consumptionUnitId: cu.id, conversionFactor: 6 });
    const N = api(owner.token);
    const out = await N.post(`/api/v1/inventory/${item.id}/transactions`).query({ siteId: t.s1 }).send({ type: 'out', quantity: 2, unitId: pu.id, reason: 'usage' });
    expect(out.status).toBe(201);
    const ledger = await prisma.inventoryTransaction.findFirstOrThrow({ where: { itemId: item.id, type: 'out' } });
    expect([ledger.quantity, ledger.quantityInBaseUnit]).toEqual([2, 12]);

    let v = await views();
    expect(v.report).toEqual({ Boxed: 12 });
    expect(v.abc).toEqual({ Boxed: 12 });
    expect(v.dashboard).toEqual({ Boxed: 12 });
    expect(v.reportCost).toBe(120);
    expect(v.dashboardCost).toBe(120);

    // Partial reversal of 5 BASE units (entered in the same unit as base for the compensating row): capped arithmetic stays in base.
    await prisma.inventoryTransaction.create({
      data: { siteId: t.s1, itemId: item.id, type: 'in', quantity: 5, quantityInBaseUnit: 5, reason: 'external_reversal', performedById: owner.user.id, reversesTransactionId: ledger.id, referenceType: 'REVERSAL', referenceId: ledger.id },
    });
    v = await views();
    expect(v.report).toEqual({ Boxed: 7 });
    expect(v.abc).toEqual({ Boxed: 7 });
    expect(v.dashboard).toEqual({ Boxed: 7 });
    expect(v.reportCost).toBe(70);
    expect(v.dashboardCost).toBe(70);

    // Over-reversal (a reversal larger than the original, in base units) is capped: never negative, fully reversed vanishes.
    await prisma.inventoryTransaction.create({
      data: { siteId: t.s1, itemId: item.id, type: 'in', quantity: 99, quantityInBaseUnit: 99, reason: 'external_reversal', performedById: owner.user.id, reversesTransactionId: ledger.id, referenceType: 'REVERSAL', referenceId: ledger.id, idempotencyKey: `x-${randomUUID()}` },
    });
    v = await views();
    expect(v.report).toEqual({});
    expect(v.dashboard).toEqual({});
    expect(v.dashboardCost).toBe(0);
  });

  it('an integration reversal of a base-unit row restores the base quantity to stock and nets the report to zero', async () => {
    const item = await createItem(t.s1, t.organizationId, { name: 'Rev', currentStock: 10, unitCost: 10 });
    const c = await api(tok).post(`${B}/consume`).send({ siteRef: 's1', external: ext('r'), idempotencyKey: key(), lines: [{ itemId: item.id, quantity: 4 }] });
    expect((await views()).report).toEqual({ Rev: 4 });
    const rv = await api(tok).post(`${B}/reversals`).send({ siteRef: 's1', idempotencyKey: key(), originalMovementId: c.body.movements[0].movementId, reason: 'cancelled' });
    expect(rv.status).toBe(200);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(10);
    const v = await views();
    expect(v.report).toEqual({});
    expect(v.dashboard).toEqual({});
  });
});
