import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { createTenantWithRoles } from '../../support/factories.js';
import { sapi, seedItem } from './support.js';

describe('stock-core: in / out / adjustment transactions, history, ledger', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  const tenant = () => createTenantWithRoles(['OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF', 'FRONT_DESK', 'PRACTITIONER', 'ASSISTANT', 'FINANCE', 'VIEWER']);

  const MATRIX = {
    OWNER: { in: true, out: true, adjustment: true },
    ORG_ADMIN: { in: true, out: true, adjustment: true },
    SITE_MANAGER: { in: true, out: true, adjustment: true },
    WAREHOUSE_MANAGER: { in: true, out: true, adjustment: false },
    FRONT_DESK: { in: true, out: true, adjustment: false },
    WAREHOUSE_STAFF: { in: false, out: false, adjustment: false },
    PRACTITIONER: { in: false, out: false, adjustment: false },
    ASSISTANT: { in: false, out: false, adjustment: false },
    FINANCE: { in: false, out: false, adjustment: false },
    VIEWER: { in: false, out: false, adjustment: false },
  } as const;

  it('every role x type: allowed roles get 201 (stock moves exactly), denied roles get 403 with a stable code and NOTHING is written', async () => {
    const { org, site, members } = await tenant();
    for (const [role, row] of Object.entries(MATRIX) as Array<[keyof typeof MATRIX, (typeof MATRIX)[keyof typeof MATRIX]]>) {
      for (const type of ['in', 'out', 'adjustment'] as const) {
        const item = await seedItem(org.id, site.id, { currentStock: 10 });
        const before = await prisma.inventoryTransaction.count();
        const auditBefore = await prisma.auditLog.count();
        const res = await sapi(members[role].token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type, quantity: 4, reason: type === 'out' ? 'usage' : type === 'adjustment' ? 'count_correction' : 'purchase' });
        const stock = (await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock;
        if (row[type]) {
          expect(res.status, `${role} ${type}`).toBe(201);
          expect(stock, `${role} ${type}`).toBe(type === 'in' ? 14 : type === 'out' ? 6 : 4);
          expect(res.body.newStock).toBe(stock);
          expect(await prisma.inventoryTransaction.count()).toBe(before + 1);
        } else {
          expect(res.status, `${role} ${type}`).toBe(403);
          expect(['INVENTORY_PERMISSION_DENIED', 'INVENTORY_TRANSACTION_TYPE_PERMISSION_DENIED']).toContain(res.body.code);
          expect(stock).toBe(10);
          expect(await prisma.inventoryTransaction.count()).toBe(before);
          expect(await prisma.auditLog.count()).toBe(auditBefore);
        }
      }
    }
  });

  it('role split code: WAREHOUSE_STAFF passes the guard but is stopped by the type matrix; PRACTITIONER by the guard', async () => {
    const { org, site, members } = await tenant();
    const item = await seedItem(org.id, site.id, { currentStock: 10 });
    const staff = await sapi(members.WAREHOUSE_STAFF.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'out', quantity: 1 });
    expect(staff.body.code).toBe('INVENTORY_TRANSACTION_TYPE_PERMISSION_DENIED');
    const prac = await sapi(members.PRACTITIONER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'out', quantity: 1 });
    expect(prac.body.code).toBe('INVENTORY_PERMISSION_DENIED');
    const wm = await sapi(members.WAREHOUSE_MANAGER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'adjustment', quantity: 1 });
    expect(wm.body.code).toBe('INVENTORY_TRANSACTION_TYPE_PERMISSION_DENIED');
  });

  it('request shape validation: missing fields, bad type, non-positive quantity, bad external refs — all 400 before any write', async () => {
    const { org, site, members } = await tenant();
    const item = await seedItem(org.id, site.id, { currentStock: 10 });
    const post = (body: Record<string, unknown>) => sapi(members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send(body);
    expect((await post({ type: 'in' })).body.code).toBe('INVENTORY_TRANSACTION_FIELDS_REQUIRED');
    expect((await post({ type: 'move', quantity: 1 })).body.code).toBe('INVENTORY_TRANSACTION_TYPE_INVALID');
    expect((await post({ type: 'in', quantity: -1 })).body.code).toBe('INVENTORY_QUANTITY_INVALID');
    expect((await post({ type: 'in', quantity: 'abc' })).body.code).toBe('INVENTORY_QUANTITY_INVALID');
    expect((await post({ type: 'out', quantity: 1, externalGroupRef: 'x'.repeat(201) })).body.code).toBe('INVENTORY_EXTERNAL_REF_INVALID');
    expect((await post({ type: 'out', quantity: 1, externalRefType: 'treatment_procedure' })).body.code).toBe('INVENTORY_EXTERNAL_REF_INVALID');
    expect((await post({ type: 'in', quantity: 1, requestId: 'short' })).body.code).toBe('INVENTORY_REQUEST_ID_INVALID');
    expect((await post({ type: 'in', quantity: 1, custodyRecordIds: ['x'] })).body.code).toBe('INVENTORY_SOURCE_SELECTION_NOT_APPLICABLE');
    expect(await prisma.inventoryTransaction.count()).toBe(0);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(10);
  });

  it('insufficient stock: out > stock is 400 INVENTORY_INSUFFICIENT_STOCK, stock and ledger untouched; out == stock succeeds to exactly 0', async () => {
    const { org, site, members } = await tenant();
    const item = await seedItem(org.id, site.id, { currentStock: 5 });
    const post = (q: number) => sapi(members.SITE_MANAGER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'out', quantity: q, reason: 'usage' });
    const over = await post(6);
    expect(over.status).toBe(400);
    expect(over.body.code).toBe('INVENTORY_INSUFFICIENT_STOCK');
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(5);
    expect(await prisma.inventoryTransaction.count()).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: 'inventory_manual_stock_movement' } })).toBe(0);
    const exact = await post(5);
    expect(exact.status).toBe(201);
    expect(exact.body.newStock).toBe(0);
  });

  it('ledger semantics: out snapshots the item cost (caller cost ignored), in keeps the caller cost; external refs stored opaquely; audit + outbox-free without link', async () => {
    const { org, site, members } = await tenant();
    const item = await seedItem(org.id, site.id, { currentStock: 10, unitCost: 4 });
    const t = members.OWNER.token;
    const out = await sapi(t).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id })
      .send({ type: 'out', quantity: 2, unitCost: 999, reason: 'treatment_use', notes: 'n', externalGroupRef: 'case-42', externalRefType: 'treatment_procedure', externalRefId: 'proc-7' });
    expect(out.status).toBe(201);
    expect(out.body.transaction).toMatchObject({ unitCost: 4, reason: 'treatment_use', externalGroupRef: 'case-42', externalRefType: 'treatment_procedure', externalRefId: 'proc-7', externalSource: null, performedById: members.OWNER.user.id, siteId: site.id });
    const inn = await sapi(t).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'in', quantity: 1, unitCost: 6.5 });
    expect(inn.body.transaction.unitCost).toBe(6.5);
    // a negative movement writes the reconciliation audit row
    const audit = await prisma.auditLog.findFirst({ where: { action: 'inventory_manual_stock_movement', entityId: out.body.transaction.id } });
    expect(audit?.metadata).toMatchObject({ movementType: 'out', previousStock: 10, resultingStock: 8, removedQuantity: 2, actorRole: 'OWNER', unlabeledQuantityConsumed: 2 });
    expect(audit?.siteId).toBe(site.id);
    expect(await prisma.outboxEvent.count()).toBe(0);
  });

  it('adjustment: absolute target, audited (inventory_adjustment) for both upward and downward corrections', async () => {
    const { org, site, members } = await tenant();
    const item = await seedItem(org.id, site.id, { currentStock: 10 });
    const t = members.SITE_MANAGER.token;
    const down = await sapi(t).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'adjustment', quantity: 3, reason: 'count_correction' });
    expect(down.status).toBe(201);
    expect(down.body.newStock).toBe(3);
    const up = await sapi(t).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'adjustment', quantity: 8, reason: 'count_correction' });
    expect(up.body.newStock).toBe(8);
    const audits = await prisma.auditLog.findMany({ where: { action: 'inventory_adjustment' }, orderBy: { createdAt: 'asc' } });
    expect(audits).toHaveLength(2);
    expect(audits[0]!.metadata).toMatchObject({ previousStock: 10, resultingStock: 3, actorRole: 'SITE_MANAGER' });
    expect(audits[1]!.metadata).toMatchObject({ previousStock: 3, resultingStock: 8 });
    // a plain 'in' / 'out' is not an adjustment audit
    await sapi(t).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'in', quantity: 1 });
    expect(await prisma.auditLog.count({ where: { action: 'inventory_adjustment' } })).toBe(2);
  });

  it('requestId makes a retry idempotent (200 replayed, one ledger row, one decrement); reuse for a different command is 409', async () => {
    const { org, site, members } = await tenant();
    const item = await seedItem(org.id, site.id, { currentStock: 10 });
    const body = { type: 'out', quantity: 3, reason: 'usage', requestId: 'req-abcdef-1' };
    const post = (b: Record<string, unknown>) => sapi(members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send(b);
    const first = await post(body);
    expect(first.status).toBe(201);
    expect(first.body.replayed).toBe(false);
    const second = await post(body);
    expect(second.status).toBe(200);
    expect(second.body.replayed).toBe(true);
    expect(second.body.transaction.id).toBe(first.body.transaction.id);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(7);
    expect(await prisma.inventoryTransaction.count()).toBe(1);
    const conflict = await post({ ...body, quantity: 4 });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('INVENTORY_REQUEST_ID_CONFLICT');
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(7);
  });

  it('history: per-item and site-wide feeds — newest first, filters, paging header, role-gated; external refs hidden from roles without subject linkage', async () => {
    const { org, site, members } = await tenant();
    const a = await seedItem(org.id, site.id, { name: 'A', currentStock: 20 });
    const b = await seedItem(org.id, site.id, { name: 'B', currentStock: 20 });
    const t = members.OWNER.token;
    const mk = (id: string, body: Record<string, unknown>) => sapi(t).post(`/inventory/${id}/transactions`).query({ siteId: site.id }).send(body);
    await mk(a.id, { type: 'out', quantity: 1, reason: 'usage', externalGroupRef: 'case-1' });
    await mk(b.id, { type: 'in', quantity: 2, reason: 'purchase' });
    await mk(a.id, { type: 'out', quantity: 3, reason: 'wastage' });

    const perItem = await sapi(t).get(`/inventory/${a.id}/transactions`).query({ siteId: site.id });
    expect(perItem.status).toBe(200);
    expect(perItem.body).toHaveLength(2);
    expect(perItem.body[0].quantity).toBe(3);
    expect(perItem.body[0].performedBy).toMatchObject({ id: members.OWNER.user.id });

    const feed = await sapi(t).get('/inventory/transactions').query({ siteId: site.id });
    expect(feed.headers['x-total-count']).toBe('3');
    expect(feed.body).toHaveLength(3);
    expect(feed.body[0].item.name).toBe('A');
    const filtered = await sapi(t).get('/inventory/transactions').query({ siteId: site.id, type: 'in' });
    expect(filtered.body).toHaveLength(1);
    expect((await sapi(t).get('/inventory/transactions').query({ siteId: site.id, itemId: a.id, reason: 'wastage' })).body).toHaveLength(1);
    expect((await sapi(t).get('/inventory/transactions').query({ siteId: site.id, search: 'B' })).body.length).toBeGreaterThan(0);
    expect((await sapi(t).get('/inventory/transactions').query({ siteId: site.id, limit: '1', offset: '2' })).body).toHaveLength(1);
    const bad = await sapi(t).get('/inventory/transactions').query({ siteId: site.id, from: '01/02/2026' });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('INVENTORY_HISTORY_INVALID_FILTER');
    const sorted = await sapi(t).get('/inventory/transactions').query({ siteId: site.id, sort: 'quantity', order: 'asc' });
    expect(sorted.body.map((x: { quantity: number }) => x.quantity)).toEqual([1, 2, 3]);

    // subject-linkage minimisation: WAREHOUSE_MANAGER sees movements, but not the external refs
    const wm = await sapi(members.WAREHOUSE_MANAGER.token).get(`/inventory/${a.id}/transactions`).query({ siteId: site.id });
    expect(wm.status).toBe(200);
    expect(wm.body.every((x: Record<string, unknown>) => !('externalGroupRef' in x))).toBe(true);
    const owner = perItem.body.find((x: { externalGroupRef: string | null }) => x.externalGroupRef === 'case-1');
    expect(owner).toBeTruthy();
    const wmItem = await sapi(members.WAREHOUSE_MANAGER.token).get(`/inventory/${a.id}`).query({ siteId: site.id });
    expect(wmItem.body.transactions.every((x: Record<string, unknown>) => !('externalGroupRef' in x))).toBe(true);
    // ASSISTANT lacks inventory.movement.read
    for (const path of [`/inventory/${a.id}/transactions`, '/inventory/transactions']) {
      const r = await sapi(members.ASSISTANT.token).get(path).query({ siteId: site.id });
      expect(r.status, path).toBe(403);
    }
  });

  it('ledger rows are immutable: UPDATE and DELETE are rejected by the database', async () => {
    const { org, site, members } = await tenant();
    const item = await seedItem(org.id, site.id, { currentStock: 10 });
    const res = await sapi(members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'out', quantity: 2, reason: 'usage' });
    const id = res.body.transaction.id as string;
    await expect(prisma.inventoryTransaction.update({ where: { id }, data: { quantity: 99 } })).rejects.toThrow(/NS_APPEND_ONLY/);
    await expect(prisma.inventoryTransaction.delete({ where: { id } })).rejects.toThrow(/NS_APPEND_ONLY/);
    await expect(prisma.inventoryTransaction.updateMany({ data: { reason: 'tampered' } })).rejects.toThrow(/NS_APPEND_ONLY/);
    expect((await prisma.inventoryTransaction.findUniqueOrThrow({ where: { id } })).quantity).toBe(2);
  });

  it('low-stock: an out that crosses the minimum notifies stock managers (in-app) once per movement', async () => {
    const { org, site, members } = await tenant();
    const item = await seedItem(org.id, site.id, { name: 'Gauze', currentStock: 6, minimumStock: 5 });
    await sapi(members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'out', quantity: 3, reason: 'usage' });
    const notes = await prisma.notification.findMany({ where: { type: 'inventory.low_stock' } });
    const recipients = new Set(notes.map((n) => n.userId));
    expect(recipients.has(members.OWNER.user.id)).toBe(true);
    expect(recipients.has(members.SITE_MANAGER.user.id)).toBe(true);
    expect(recipients.has(members.WAREHOUSE_MANAGER.user.id)).toBe(true);
    expect(recipients.has(members.VIEWER.user.id)).toBe(false);
    expect(notes[0]!.siteId).toBe(site.id);
    // not low: nothing sent
    await prisma.notification.deleteMany();
    const fine = await seedItem(org.id, site.id, { currentStock: 100, minimumStock: 5 });
    await sapi(members.OWNER.token).post(`/inventory/${fine.id}/transactions`).query({ siteId: site.id }).send({ type: 'out', quantity: 1, reason: 'usage' });
    expect(await prisma.notification.count()).toBe(0);
  });
});

describe('stock-core: manual out bound to a physical (labeled) unit — R6 reconciliation', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  it('out with custodyRecordIds retires exactly that identity, decrements stock once, audits the identity; unlabeled overflow and role limits are refused', async () => {
    const { org, site, members } = await createTenantWithRoles(['OWNER', 'WAREHOUSE_MANAGER', 'FRONT_DESK']);
    const item = await seedItem(org.id, site.id, { currentStock: 5 });
    const rec = await prisma.inventoryCustodyRecord.create({ data: { siteId: site.id, itemId: item.id, qrCode: 'NS-UNIT-0001', location: 'WAREHOUSE', quantity: 1, isActive: true } });
    const post = (token: string, body: Record<string, unknown>) => sapi(token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send(body);

    // FRONT_DESK holds no inventory.consume: refused closed, nothing written
    const denied = await post(members.FRONT_DESK.token, { type: 'out', quantity: 1, reason: 'usage', custodyRecordIds: [rec.id] });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('INVENTORY_OUT_SOURCE_PERMISSION_DENIED');
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(5);

    // selection must add up to the removed quantity
    const mismatch = await post(members.OWNER.token, { type: 'out', quantity: 2, reason: 'usage', custodyRecordIds: [rec.id] });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.code).toBe('INVENTORY_OUT_SELECTION_MISMATCH');

    const ok = await post(members.OWNER.token, { type: 'out', quantity: 1, reason: 'usage', custodyRecordIds: [rec.id] });
    expect(ok.status).toBe(201);
    expect(ok.body.newStock).toBe(4);
    expect(ok.body.reconciliation.custodyRecordIds).toEqual([rec.id]);
    expect(ok.body.reconciliation.qrCodes).toEqual(['NS-UNIT-0001']);
    const after = await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } });
    expect(after.location).toBe('CONSUMED');
    expect(after.isActive).toBe(false);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'inventory_manual_stock_movement', entityId: ok.body.transaction.id } });
    expect(audit.metadata).toMatchObject({ custodyRecordIds: [rec.id], qrCodes: ['NS-UNIT-0001'], unlabeledQuantityConsumed: 0, resultingStock: 4 });

    // the same identity cannot be removed twice
    const again = await post(members.OWNER.token, { type: 'out', quantity: 1, reason: 'usage', custodyRecordIds: [rec.id] });
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(again.status).toBeLessThan(500);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(4);

    // unlabeled outs are bounded by the stock that has no physical identity (4 left, none labeled now)
    const over = await post(members.WAREHOUSE_MANAGER.token, { type: 'out', quantity: 5, reason: 'usage' });
    expect(over.body.code).toBe('INVENTORY_INSUFFICIENT_STOCK');
  });
});
