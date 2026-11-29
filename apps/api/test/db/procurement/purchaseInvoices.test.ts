import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma, resetDatabase } from '../../support/db.js';
import { createMember, createOrganization, createSite, createTenantWithRoles } from '../../support/factories.js';
import { api } from '../../support/http.js';
import { createItem, createSupplier, linkIntegration, type LineBody } from './_fixtures.js';

const ROLES = ['OWNER', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF', 'FINANCE', 'FRONT_DESK', 'VIEWER'] as const;

async function setup() {
  const t = await createTenantWithRoles([...ROLES]);
  const supplier = await createSupplier(t.site, { paymentTermDays: 30 });
  const q = { siteId: t.site.id };
  const mgr = api(t.members.SITE_MANAGER.token);
  return { ...t, supplier, q, mgr };
}

async function draft(
  ctx: Awaited<ReturnType<typeof setup>>,
  items: LineBody[],
  extra: Record<string, unknown> = {},
) {
  const res = await ctx.mgr.post('/api/v1/purchase-invoices').query(ctx.q).send({
    supplierId: ctx.supplier.id,
    invoiceNo: `INV-${Math.random().toString(36).slice(2, 8)}`,
    invoiceDate: '2026-06-01',
    items,
    ...extra,
  });
  return res;
}

describe('purchase invoices: draft → approve → cancel (financial integrity)', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  it('draft totals are server-computed per line (cents-rounded VAT, subtotal + vat === total) and ignore client totals', async () => {
    const ctx = await setup();
    const a = await createItem(ctx.org, ctx.site);
    const b = await createItem(ctx.org, ctx.site);
    const res = await draft(
      ctx,
      [
        { inventoryItemId: a.id, quantity: 3, unitPrice: 33.33, vatRate: 0.2 }, // net 99.99, vat 20.00 (19.998)
        { inventoryItemId: b.id, quantity: 2, unitPrice: 10.1, vatRate: 0.08 }, // net 20.20, vat 1.62 (1.616)
      ],
      { subtotal: 1, vatAmount: 1, total: 1 },
    );
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('draft');
    expect(res.body.subtotal).toBe(120.19);
    expect(res.body.vatAmount).toBe(21.62);
    expect(res.body.total).toBe(141.81);
    expect(res.body.subtotal + res.body.vatAmount).toBeCloseTo(res.body.total, 10);
    const lineTotals = (res.body.items as Array<{ lineTotal: number }>).map((l) => l.lineTotal).sort((x, y) => x - y);
    expect(lineTotals).toEqual([21.82, 119.99]);
    // a draft touches nothing
    expect(await prisma.supplierTransaction.count()).toBe(0);
    expect(await prisma.inventoryTransaction.count()).toBe(0);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: a.id } })).currentStock).toBe(0);
  });

  it('approve posts stock + weighted-average cost + batch + custody RECEIVE + ledger debit + movements in ONE transaction (audited, outbox per movement)', async () => {
    const ctx = await setup();
    const integration = await linkIntegration(ctx.org.id);
    const plain = await createItem(ctx.org, ctx.site, { currentStock: 10, unitCost: 5 });
    const lot = await createItem(ctx.org, ctx.site, { trackingType: 'LOT' });
    const created = await draft(ctx, [
      { inventoryItemId: plain.id, quantity: 10, unitPrice: 15, vatRate: 0.1 }, // net 150, vat 15
      { inventoryItemId: lot.id, quantity: 4, unitPrice: 25, vatRate: 0.2, batchLotNo: 'LOT-77', expiryDate: '2027-12-31' }, // net 100, vat 20
    ]);
    expect(created.status).toBe(201);
    expect(created.body.total).toBe(285);

    const res = await ctx.mgr.post(`/api/v1/purchase-invoices/${created.body.id}/approve`).query(ctx.q).send({});
    expect(res.status).toBe(200);
    expect(res.body.invoiceId).toBe(created.body.id);
    expect(res.body.batchIds).toHaveLength(1);

    const inv = await prisma.purchaseInvoice.findUniqueOrThrow({ where: { id: created.body.id } });
    expect(inv.status).toBe('approved');
    expect(inv.approvedById).toBe(ctx.members.SITE_MANAGER.user.id);
    expect(inv.approvedAt).not.toBeNull();

    // stock + weighted average cost: (10*5 + 10*15) / 20 = 10
    const p = await prisma.inventoryItem.findUniqueOrThrow({ where: { id: plain.id } });
    expect(p.currentStock).toBe(20);
    expect(p.unitCost).toBeCloseTo(10, 10);
    const l = await prisma.inventoryItem.findUniqueOrThrow({ where: { id: lot.id } });
    expect(l.currentStock).toBe(4);
    expect(l.unitCost).toBe(25);

    // batch for the LOT item
    const batch = await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: res.body.batchIds[0] } });
    expect(batch).toMatchObject({ itemId: lot.id, siteId: ctx.site.id, lotNo: 'LOT-77', quantity: 4, receivedQuantity: 4, unitCost: 25, supplierId: ctx.supplier.id });

    // supplier ledger: ONE debit for the invoice total, due = invoiceDate + paymentTermDays
    const ledger = await prisma.supplierTransaction.findMany({ where: { supplierId: ctx.supplier.id } });
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ type: 'debit', amount: 285, referenceType: 'purchase_invoice', referenceId: inv.id, siteId: ctx.site.id });
    expect(ledger[0]!.dueDate!.toISOString().slice(0, 10)).toBe('2026-07-01');

    // movements: one 'in' per line, typed reference, base-unit quantity
    const txs = await prisma.inventoryTransaction.findMany({ where: { referenceType: 'PURCHASE_INVOICE', referenceId: inv.id }, orderBy: { quantity: 'asc' } });
    expect(txs.map((t) => [t.type, t.quantity, t.unitCost, t.reason])).toEqual([
      ['in', 4, 25, 'purchase'],
      ['in', 10, 15, 'purchase'],
    ]);

    // custody: WAREHOUSE record + RECEIVE event per received parcel (purchase_invoice provenance)
    const events = await prisma.inventoryCustodyEvent.findMany({ where: { type: 'RECEIVE' } });
    expect(events).toHaveLength(2);
    expect(events.every((e) => e.reason === `purchase_invoice:${inv.id}`)).toBe(true);
    const records = await prisma.inventoryCustodyRecord.findMany();
    expect(records.every((r) => r.location === 'WAREHOUSE' && r.isActive && r.physicalLocationId !== null)).toBe(true);
    expect(records.reduce((s, r) => s + r.quantity, 0)).toBe(14);

    // audit + outbox (same transaction): one stock.movement.recorded per movement, ids only
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'purchase_invoice.approve', entityId: inv.id } });
    expect(audit.actorUserId).toBe(ctx.members.SITE_MANAGER.user.id);
    expect(audit.siteId).toBe(ctx.site.id);
    const outbox = await prisma.outboxEvent.findMany({ where: { eventType: 'stock.movement.recorded', integrationId: integration.id } });
    expect(outbox).toHaveLength(2);
    expect(outbox.map((o) => o.aggregateId).sort()).toEqual(txs.map((t) => t.id).sort());
    for (const o of outbox) {
      expect(Object.keys(o.payload as object).sort()).toEqual(['itemId', 'movementId', 'quantity', 'type']);
      expect((o.payload as { type: string }).type).toBe('in');
    }
  });

  it('cancel reverses stock, batch, custody and ledger with compensating rows (originals untouched); balance returns to zero', async () => {
    const ctx = await setup();
    const integration = await linkIntegration(ctx.org.id);
    const item = await createItem(ctx.org, ctx.site, { trackingType: 'LOT' });
    const created = await draft(ctx, [{ inventoryItemId: item.id, quantity: 6, unitPrice: 10, vatRate: 0.2, batchLotNo: 'L1' }]);
    const approve = await ctx.mgr.post(`/api/v1/purchase-invoices/${created.body.id}/approve`).query(ctx.q).send({});
    expect(approve.status).toBe(200);

    const noReason = await ctx.mgr.post(`/api/v1/purchase-invoices/${created.body.id}/cancel`).query(ctx.q).send({});
    expect(noReason.status).toBe(400);
    expect(noReason.body.code).toBe('PURCHASE_INVOICE_CANCEL_REASON_REQUIRED');

    const cancel = await ctx.mgr.post(`/api/v1/purchase-invoices/${created.body.id}/cancel`).query(ctx.q).send({ reason: 'wrong supplier' });
    expect(cancel.status).toBe(200);
    expect(cancel.body).toEqual({ invoiceId: created.body.id, status: 'cancelled' });

    const inv = await prisma.purchaseInvoice.findUniqueOrThrow({ where: { id: created.body.id } });
    expect(inv).toMatchObject({ status: 'cancelled', cancellationReason: 'wrong supplier', cancelledById: ctx.members.SITE_MANAGER.user.id });
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(0);
    expect((await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: approve.body.batchIds[0] } })).quantity).toBe(0);

    const ledger = await prisma.supplierTransaction.findMany({ where: { supplierId: ctx.supplier.id }, orderBy: { createdAt: 'asc' } });
    expect(ledger.map((l) => [l.type, l.amount, l.referenceType])).toEqual([
      ['debit', 72, 'purchase_invoice'],
      ['credit', 72, 'purchase_invoice_cancellation'],
    ]);
    const balance = await ctx.mgr.get(`/api/v1/suppliers/${ctx.supplier.id}/ledger`).query(ctx.q);
    expect(balance.status).toBe(200);
    expect(balance.body.balance).toBe(0);
    expect(balance.body.transactions).toHaveLength(2);

    const txs = await prisma.inventoryTransaction.findMany({ where: { referenceId: created.body.id }, orderBy: { createdAt: 'asc' } });
    expect(txs.map((t) => [t.type, t.quantity, t.reason])).toEqual([
      ['in', 6, 'purchase'],
      ['out', 6, 'purchase_invoice_cancellation'],
    ]);
    const rec = await prisma.inventoryCustodyRecord.findFirstOrThrow({ where: { batchId: approve.body.batchIds[0] } });
    expect(rec).toMatchObject({ quantity: 0, isActive: false });
    const adj = await prisma.inventoryCustodyEvent.findFirstOrThrow({ where: { custodyRecordId: rec.id, type: 'ADJUSTMENT' } });
    expect(adj).toMatchObject({ isOverride: true, overrideReason: 'wrong supplier', quantity: 6 });

    expect(await prisma.auditLog.count({ where: { action: 'purchase_invoice.cancel', entityId: created.body.id } })).toBe(1);
    expect(await prisma.outboxEvent.count({ where: { eventType: 'stock.movement.recorded', integrationId: integration.id } })).toBe(2); // in + out

    // terminal states: cancel again / approve after cancel are refused (409), nothing changes
    const again = await ctx.mgr.post(`/api/v1/purchase-invoices/${created.body.id}/cancel`).query(ctx.q).send({ reason: 'again' });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('PURCHASE_INVOICE_ALREADY_CANCELLED');
    const reapprove = await ctx.mgr.post(`/api/v1/purchase-invoices/${created.body.id}/approve`).query(ctx.q).send({});
    expect(reapprove.status).toBe(409);
    expect(reapprove.body.code).toBe('PURCHASE_INVOICE_NOT_DRAFT');
    expect(await prisma.supplierTransaction.count()).toBe(2);
    expect(await prisma.inventoryTransaction.count()).toBe(2);
  });

  it('cancelling a draft posts nothing; cancelling an approved invoice whose stock was already consumed is refused and rolls back completely', async () => {
    const ctx = await setup();
    const item = await createItem(ctx.org, ctx.site);
    const d = await draft(ctx, [{ inventoryItemId: item.id, quantity: 5, unitPrice: 2 }]);
    const cancelDraft = await ctx.mgr.post(`/api/v1/purchase-invoices/${d.body.id}/cancel`).query(ctx.q).send({ reason: 'not needed' });
    expect(cancelDraft.status).toBe(200);
    expect(await prisma.supplierTransaction.count()).toBe(0);
    expect(await prisma.inventoryTransaction.count()).toBe(0);

    const d2 = await draft(ctx, [{ inventoryItemId: item.id, quantity: 5, unitPrice: 2 }]);
    expect((await ctx.mgr.post(`/api/v1/purchase-invoices/${d2.body.id}/approve`).query(ctx.q).send({})).status).toBe(200);
    // 3 of the 5 received units were consumed meanwhile (canonical movement writes currentStock)
    await prisma.inventoryItem.update({ where: { id: item.id }, data: { currentStock: 2 } });
    const refused = await ctx.mgr.post(`/api/v1/purchase-invoices/${d2.body.id}/cancel`).query(ctx.q).send({ reason: 'late' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('PURCHASE_INVOICE_CANCELLATION_STOCK_SHORTFALL');
    // full rollback: still approved, stock untouched, no credit row, no reversal movement
    expect((await prisma.purchaseInvoice.findUniqueOrThrow({ where: { id: d2.body.id } })).status).toBe('approved');
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(2);
    expect(await prisma.supplierTransaction.count({ where: { type: 'credit' } })).toBe(0);
    expect(await prisma.inventoryTransaction.count({ where: { type: 'out' } })).toBe(0);
  });

  it('approve refusals are atomic: a LOT line without a lot number aborts the whole approval (no ledger row, no stock, still draft)', async () => {
    const ctx = await setup();
    const ok = await createItem(ctx.org, ctx.site);
    const lot = await createItem(ctx.org, ctx.site, { trackingType: 'LOT' });
    const d = await draft(ctx, [
      { inventoryItemId: ok.id, quantity: 1, unitPrice: 1 },
      { inventoryItemId: lot.id, quantity: 2, unitPrice: 1 },
    ]);
    const res = await ctx.mgr.post(`/api/v1/purchase-invoices/${d.body.id}/approve`).query(ctx.q).send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('PURCHASE_INVOICE_LOT_NUMBER_REQUIRED');
    expect(res.body.lineId).toBeTruthy();
    expect((await prisma.purchaseInvoice.findUniqueOrThrow({ where: { id: d.body.id } })).status).toBe('draft');
    expect(await prisma.supplierTransaction.count()).toBe(0);
    expect(await prisma.inventoryTransaction.count()).toBe(0);
    expect(await prisma.inventoryCustodyRecord.count()).toBe(0);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: ok.id } })).currentStock).toBe(0);
  });

  it('SERIALIZED line: N units → N batches/parcels/movements of 1; wrong serial count is refused atomically', async () => {
    const ctx = await setup();
    const imp = await createItem(ctx.org, ctx.site, { trackingType: 'SERIALIZED' });
    const bad = await draft(ctx, [{ inventoryItemId: imp.id, quantity: 3, unitPrice: 100, serialNumbers: ['A', 'B'] }]);
    const refused = await ctx.mgr.post(`/api/v1/purchase-invoices/${bad.body.id}/approve`).query(ctx.q).send({});
    expect(refused.status).toBe(400);
    expect(await prisma.inventoryBatch.count()).toBe(0);

    const good = await draft(ctx, [{ inventoryItemId: imp.id, quantity: 3, unitPrice: 100, serialNumbers: ['S1', 'S2', 'S3'] }]);
    const ok = await ctx.mgr.post(`/api/v1/purchase-invoices/${good.body.id}/approve`).query(ctx.q).send({});
    expect(ok.status).toBe(200);
    expect(ok.body.batchIds).toHaveLength(3);
    expect((await prisma.inventoryBatch.findMany({ where: { itemId: imp.id } })).map((b) => [b.serialNo, b.quantity]).sort()).toEqual([['S1', 1], ['S2', 1], ['S3', 1]]);
    expect(await prisma.inventoryTransaction.count({ where: { itemId: imp.id, type: 'in' } })).toBe(3);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: imp.id } })).currentStock).toBe(3);
    // cancellation reverses all N units
    expect((await ctx.mgr.post(`/api/v1/purchase-invoices/${good.body.id}/cancel`).query(ctx.q).send({ reason: 'r' })).status).toBe(200);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: imp.id } })).currentStock).toBe(0);
    expect(await prisma.inventoryTransaction.count({ where: { itemId: imp.id, type: 'out' } })).toBe(3);
  });

  it('CONCURRENCY: two parallel approvals of the same draft → exactly one succeeds; stock, ledger and movements post once', async () => {
    const ctx = await setup();
    const item = await createItem(ctx.org, ctx.site);
    const d = await draft(ctx, [{ inventoryItemId: item.id, quantity: 7, unitPrice: 3, vatRate: 0.1 }]);
    const results = await Promise.all(
      [1, 2, 3].map(() => ctx.mgr.post(`/api/v1/purchase-invoices/${d.body.id}/approve`).query(ctx.q).send({})),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409, 409]);
    expect(results.filter((r) => r.status === 409).every((r) => r.body.code === 'PURCHASE_INVOICE_NOT_DRAFT')).toBe(true);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(7);
    expect(await prisma.supplierTransaction.count({ where: { type: 'debit' } })).toBe(1);
    expect(await prisma.inventoryTransaction.count({ where: { type: 'in' } })).toBe(1);
    expect(await prisma.inventoryCustodyRecord.count()).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: 'purchase_invoice.approve' } })).toBe(1);
  });

  it('CONCURRENCY: two parallel cancellations of an approved invoice → exactly one succeeds; one credit, one reversal', async () => {
    const ctx = await setup();
    const item = await createItem(ctx.org, ctx.site);
    const d = await draft(ctx, [{ inventoryItemId: item.id, quantity: 4, unitPrice: 5 }]);
    expect((await ctx.mgr.post(`/api/v1/purchase-invoices/${d.body.id}/approve`).query(ctx.q).send({})).status).toBe(200);
    const results = await Promise.all(
      [1, 2].map(() => ctx.mgr.post(`/api/v1/purchase-invoices/${d.body.id}/cancel`).query(ctx.q).send({ reason: 'dup' })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await prisma.supplierTransaction.count({ where: { type: 'credit' } })).toBe(1);
    expect(await prisma.inventoryTransaction.count({ where: { type: 'out' } })).toBe(1);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(0);
  });

  it('draft editing: only drafts are editable; line replacement recomputes totals; approved invoices are immutable', async () => {
    const ctx = await setup();
    const item = await createItem(ctx.org, ctx.site);
    const d = await draft(ctx, [{ inventoryItemId: item.id, quantity: 1, unitPrice: 100, vatRate: 0.2 }]);
    const upd = await ctx.mgr.put(`/api/v1/purchase-invoices/${d.body.id}`).query(ctx.q).send({ items: [{ inventoryItemId: item.id, quantity: 2, unitPrice: 50, vatRate: 0.1 }], notes: 'n' });
    expect(upd.status).toBe(200);
    expect(upd.body).toMatchObject({ subtotal: 100, vatAmount: 10, total: 110, notes: 'n' });
    expect(upd.body.items).toHaveLength(1);
    expect(await prisma.auditLog.count({ where: { action: 'purchase_invoice.update', entityId: d.body.id } })).toBe(1);
    expect((await ctx.mgr.post(`/api/v1/purchase-invoices/${d.body.id}/approve`).query(ctx.q).send({})).status).toBe(200);
    const after = await ctx.mgr.put(`/api/v1/purchase-invoices/${d.body.id}`).query(ctx.q).send({ notes: 'x' });
    expect(after.status).toBe(409);
    expect(after.body.code).toBe('PURCHASE_INVOICE_NOT_DRAFT');
  });

  it('input validation: vatRate bounds, duplicate invoice number per supplier, inactive product, unsafe document key', async () => {
    const ctx = await setup();
    const item = await createItem(ctx.org, ctx.site);
    const inactive = await createItem(ctx.org, ctx.site, { isActive: false });
    const bad = await draft(ctx, [{ inventoryItemId: item.id, quantity: 1, unitPrice: 1, vatRate: 20 }]);
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('PURCHASE_INVOICE_LINE_INVALID');
    expect((await draft(ctx, [{ inventoryItemId: inactive.id, quantity: 1, unitPrice: 1 }])).body.code).toBe('PURCHASE_INVOICE_ITEM_INACTIVE');
    expect((await draft(ctx, [{ inventoryItemId: item.id, quantity: 1, unitPrice: 1 }], { documentKey: '../etc/passwd' })).body.code).toBe('PURCHASE_INVOICE_DOCUMENT_KEY_INVALID');
    expect((await draft(ctx, [{ inventoryItemId: item.id, quantity: 1, unitPrice: 1 }], { documentKey: `${ctx.site.id}/inv.pdf` })).status).toBe(201);
    expect((await draft(ctx, [{ inventoryItemId: item.id, quantity: 1, unitPrice: 1 }], { invoiceNo: 'SAME' })).status).toBe(201);
    const dup = await draft(ctx, [{ inventoryItemId: item.id, quantity: 1, unitPrice: 1 }], { invoiceNo: 'SAME' });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('PURCHASE_INVOICE_NUMBER_DUPLICATE');
    // a product deactivated AFTER it was drafted blocks approval, naming the line
    const d = await draft(ctx, [{ inventoryItemId: item.id, quantity: 1, unitPrice: 1 }]);
    await prisma.inventoryItem.update({ where: { id: item.id }, data: { isActive: false } });
    const blocked = await ctx.mgr.post(`/api/v1/purchase-invoices/${d.body.id}/approve`).query(ctx.q).send({});
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('PURCHASE_INVOICE_ITEM_INACTIVE');
    expect(blocked.body.lineId).toBeTruthy();
  });

  it('permission boundaries incl. cost visibility: only purchase.manage roles write; last-prices needs cost.read; FINANCE reads', async () => {
    const ctx = await setup();
    const item = await createItem(ctx.org, ctx.site);
    const d = await draft(ctx, [{ inventoryItemId: item.id, quantity: 2, unitPrice: 9 }]);
    expect((await ctx.mgr.post(`/api/v1/purchase-invoices/${d.body.id}/approve`).query(ctx.q).send({})).status).toBe(200);
    const draft2 = await draft(ctx, [{ inventoryItemId: item.id, quantity: 1, unitPrice: 1 }]);

    for (const role of ['WAREHOUSE_STAFF', 'FINANCE', 'FRONT_DESK', 'VIEWER'] as const) {
      const c = api(ctx.members[role].token);
      for (const [method, url, body] of [
        ['post', '/api/v1/purchase-invoices', { supplierId: ctx.supplier.id, invoiceNo: 'X', invoiceDate: '2026-06-01', items: [{ inventoryItemId: item.id, quantity: 1, unitPrice: 1 }] }],
        ['put', `/api/v1/purchase-invoices/${draft2.body.id}`, { notes: 'x' }],
        ['post', `/api/v1/purchase-invoices/${draft2.body.id}/approve`, {}],
        ['post', `/api/v1/purchase-invoices/${draft2.body.id}/cancel`, { reason: 'x' }],
      ] as const) {
        const r = await c[method](url).query(ctx.q).send(body);
        expect(r.status, `${role} ${method} ${url}`).toBe(403);
        expect(r.body.code).toBe('INVENTORY_PERMISSION_DENIED');
      }
    }
    expect((await prisma.purchaseInvoice.findUniqueOrThrow({ where: { id: draft2.body.id } })).status).toBe('draft');

    // reads: everyone holds inventory.read
    for (const role of ROLES) {
      const r = await api(ctx.members[role].token).get('/api/v1/purchase-invoices').query(ctx.q);
      expect(r.status, role).toBe(200);
      expect(r.body.length).toBe(2);
    }
    // last-prices (money payload) needs cost.read
    const lp = `/api/v1/purchase-invoices/last-prices`;
    for (const role of ['OWNER', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'FINANCE'] as const) {
      const r = await api(ctx.members[role].token).get(lp).query({ ...ctx.q, inventoryItemIds: item.id });
      expect(r.status, role).toBe(200);
      expect(r.body.prices).toHaveLength(1);
      expect(r.body.prices[0]).toMatchObject({ inventoryItemId: item.id, unitPrice: 9, source: 'APPROVED_PURCHASE_INVOICE' });
    }
    for (const role of ['WAREHOUSE_STAFF', 'FRONT_DESK', 'VIEWER'] as const) {
      const r = await api(ctx.members[role].token).get(lp).query({ ...ctx.q, inventoryItemIds: item.id });
      expect(r.status, role).toBe(403);
    }
    // a draft/cancelled invoice is never price evidence
    const none = await ctx.mgr.get(lp).query({ ...ctx.q, inventoryItemIds: (await createItem(ctx.org, ctx.site)).id });
    expect(none.body.prices).toEqual([]);
    expect((await ctx.mgr.get(lp).query(ctx.q)).body.code).toBe('PURCHASE_PRICE_ITEMS_REQUIRED');
  });

  it('feature gate: procurement not entitled → 403 MODULE_NOT_ENTITLED on every purchase-invoice route', async () => {
    const t = await createTenantWithRoles(['OWNER'], { features: { procurement: false } });
    for (const [m, u] of [['get', '/api/v1/purchase-invoices'], ['post', '/api/v1/purchase-invoices']] as const) {
      const r = await api(t.members.OWNER.token)[m](u).query({ siteId: t.site.id }).send({});
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('MODULE_NOT_ENTITLED');
    }
  });

  it('cross-site / cross-tenant isolation: foreign supplier/item/invoice ids are refused or invisible, nothing is posted', async () => {
    const orgA = await createOrganization();
    const s1 = await createSite(orgA.id);
    const s2 = await createSite(orgA.id);
    const owner = await createMember(orgA.id, { role: 'OWNER' });
    const orgB = await createOrganization();
    const sB = await createSite(orgB.id);
    const ownerB = await createMember(orgB.id, { role: 'OWNER' });

    const sup1 = await createSupplier(s1);
    const sup2 = await createSupplier(s2);
    const supB = await createSupplier(sB);
    const item1 = await createItem(orgA, s1);
    const item2 = await createItem(orgA, s2);
    const itemB = await createItem(orgB, sB);
    const q1 = { siteId: s1.id };
    const body = (supplierId: string, itemId: string) => ({ supplierId, invoiceNo: `I-${Math.random()}`, invoiceDate: '2026-06-01', items: [{ inventoryItemId: itemId, quantity: 1, unitPrice: 1 }] });

    const o = api(owner.token);
    const r1 = await o.post('/api/v1/purchase-invoices').query(q1).send(body(sup2.id, item1.id));
    expect(r1.status).toBe(400);
    expect(r1.body.code).toBe('PURCHASE_INVOICE_SUPPLIER_CROSS_CLINIC');
    expect((await o.post('/api/v1/purchase-invoices').query(q1).send(body(supB.id, item1.id))).body.code).toBe('PURCHASE_INVOICE_SUPPLIER_CROSS_CLINIC');
    expect((await o.post('/api/v1/purchase-invoices').query(q1).send(body(sup1.id, item2.id))).body.code).toBe('PURCHASE_INVOICE_ITEM_CROSS_CLINIC');
    expect((await o.post('/api/v1/purchase-invoices').query(q1).send(body(sup1.id, itemB.id))).body.code).toBe('PURCHASE_INVOICE_ITEM_CROSS_CLINIC');
    expect(await prisma.purchaseInvoice.count()).toBe(0);

    // an invoice of site 2: invisible / unapprovable / uncancellable through site 1
    const inv2 = await o.post('/api/v1/purchase-invoices').query({ siteId: s2.id }).send(body(sup2.id, item2.id));
    expect(inv2.status).toBe(201);
    expect((await o.get(`/api/v1/purchase-invoices/${inv2.body.id}`).query(q1)).status).toBe(404);
    expect((await o.get('/api/v1/purchase-invoices').query(q1)).body).toHaveLength(0);
    expect((await o.put(`/api/v1/purchase-invoices/${inv2.body.id}`).query(q1).send({ notes: 'x' })).status).toBe(404);
    const appr = await o.post(`/api/v1/purchase-invoices/${inv2.body.id}/approve`).query(q1).send({});
    expect(appr.status).toBe(404);
    expect(appr.body.code).toBe('PURCHASE_INVOICE_NOT_FOUND');
    expect((await o.post(`/api/v1/purchase-invoices/${inv2.body.id}/cancel`).query(q1).send({ reason: 'x' })).status).toBe(404);
    expect((await prisma.purchaseInvoice.findUniqueOrThrow({ where: { id: inv2.body.id } })).status).toBe('draft');
    expect(await prisma.supplierTransaction.count()).toBe(0);

    // another organization's user cannot touch org A's site or invoice at all
    const b = api(ownerB.token);
    expect((await b.get('/api/v1/purchase-invoices').query(q1)).status).toBe(403);
    expect((await b.post(`/api/v1/purchase-invoices/${inv2.body.id}/approve`).query(q1).send({})).status).toBe(403);
    expect((await b.get(`/api/v1/purchase-invoices/${inv2.body.id}`).query({ siteId: sB.id })).status).toBe(404);
    expect((await b.post(`/api/v1/purchase-invoices/${inv2.body.id}/approve`).query({ siteId: sB.id }).send({})).status).toBe(404);
    expect((await prisma.purchaseInvoice.findUniqueOrThrow({ where: { id: inv2.body.id } })).status).toBe('draft');
  });
  it('semantic error codes: required fields, empty lines, unknown invoice, inactive/foreign receiving location, unexpected failure stays generic (no leak)', async () => {
    const ctx = await setup();
    const item = await createItem(ctx.org, ctx.site);
    const post = (body: Record<string, unknown>) => ctx.mgr.post('/api/v1/purchase-invoices').query(ctx.q).send(body);
    expect((await post({ invoiceNo: 'x' })).body.code).toBe('PURCHASE_INVOICE_FIELDS_REQUIRED');
    const noLines = await post({ supplierId: ctx.supplier.id, invoiceNo: 'x', invoiceDate: '2026-06-01', items: [] });
    expect(noLines.status).toBe(400);
    expect(noLines.body.code).toBe('PURCHASE_INVOICE_LINE_INVALID');
    const badDate = await post({ supplierId: ctx.supplier.id, invoiceNo: 'x', invoiceDate: '2026-06-01', items: [{ inventoryItemId: item.id, quantity: 1, unitPrice: 1, expiryDate: 'not-a-date' }] });
    expect(badDate.body.code).toBe('PURCHASE_INVOICE_LINE_TRACEABILITY_INVALID');
    expect(badDate.body.lineIndex).toBe(0);
    const unknown = '00000000-0000-0000-0000-000000000000';
    expect((await ctx.mgr.get(`/api/v1/purchase-invoices/${unknown}`).query(ctx.q)).body.code).toBe('PURCHASE_INVOICE_NOT_FOUND');
    expect((await ctx.mgr.post(`/api/v1/purchase-invoices/${unknown}/approve`).query(ctx.q).send({})).body.code).toBe('PURCHASE_INVOICE_NOT_FOUND');

    // receiving location: foreign / inactive refused at draft time and re-checked at approval
    const foreignSite = await createSite(ctx.org.id);
    const foreignLoc = await prisma.inventoryLocation.create({ data: { siteId: foreignSite.id, name: 'F', normalizedName: 'f' } });
    const own = await prisma.inventoryLocation.create({ data: { siteId: ctx.site.id, name: 'Shelf', normalizedName: 'shelf', isDefault: true } });
    const foreign = await draft(ctx, [{ inventoryItemId: item.id, quantity: 1, unitPrice: 1 }], { locationId: foreignLoc.id });
    expect(foreign.status).toBe(404);
    const withLoc = await draft(ctx, [{ inventoryItemId: item.id, quantity: 1, unitPrice: 1 }], { locationId: own.id });
    expect(withLoc.status).toBe(201);
    await prisma.inventoryLocation.update({ where: { id: own.id }, data: { isActive: false, isDefault: false } });
    const approveInactive = await ctx.mgr.post(`/api/v1/purchase-invoices/${withLoc.body.id}/approve`).query(ctx.q).send({});
    expect(approveInactive.status).toBe(409);
    expect(approveInactive.body.code).toBe('LOCATION_INACTIVE');
    expect((await prisma.purchaseInvoice.findUniqueOrThrow({ where: { id: withLoc.body.id } })).status).toBe('draft');
    expect(await prisma.supplierTransaction.count()).toBe(0);

    // unexpected failure: generic 500, no semantic code, no internal detail
    const d = await draft(ctx, [{ inventoryItemId: item.id, quantity: 1, unitPrice: 1 }]);
    const spy = vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('deadlock on relation secret_table'));
    const boom = await ctx.mgr.post(`/api/v1/purchase-invoices/${d.body.id}/approve`).query(ctx.q).send({});
    spy.mockRestore();
    expect(boom.status).toBe(500);
    expect(boom.body).toEqual({ error: 'Purchase invoice operation failed' });
    expect(JSON.stringify(boom.body)).not.toMatch(/deadlock|secret_table/);
  });
});
