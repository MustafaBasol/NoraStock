import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { createTenantWithRoles } from '../../support/factories.js';
import { sapi, seedItem } from './support.js';

describe('stock-core: concurrency of stock movements', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  it('N parallel outs that together exceed stock: decremented total never exceeds stock, failures are clean 400 INVENTORY_INSUFFICIENT_STOCK, no 5xx', async () => {
    const { org, site, members } = await createTenantWithRoles(['OWNER']);
    const STOCK = 10;
    const PER = 3;
    const N = 8; // 24 requested vs 10 in stock -> at most 3 can win
    const item = await seedItem(org.id, site.id, { currentStock: STOCK });
    const results = await Promise.all(
      Array.from({ length: N }, () =>
        sapi(members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'out', quantity: PER, reason: 'usage' }),
      ),
    );
    const ok = results.filter((r) => r.status === 201);
    const failed = results.filter((r) => r.status !== 201);
    expect(results.every((r) => r.status < 500)).toBe(true);
    expect(ok).toHaveLength(Math.floor(STOCK / PER));
    expect(failed).toHaveLength(N - ok.length);
    for (const r of failed) {
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('INVENTORY_INSUFFICIENT_STOCK');
    }
    const finalStock = (await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock;
    expect(finalStock).toBe(STOCK - ok.length * PER);
    expect(finalStock).toBeGreaterThanOrEqual(0);
    const ledger = await prisma.inventoryTransaction.findMany({ where: { itemId: item.id, type: 'out' } });
    expect(ledger).toHaveLength(ok.length);
    expect(ledger.reduce((s, t) => s + t.quantity, 0)).toBe(STOCK - finalStock);
    expect(await prisma.auditLog.count({ where: { action: 'inventory_manual_stock_movement' } })).toBe(ok.length);
  });

  it('two parallel outs of the last unit: exactly one succeeds', async () => {
    const { org, site, members } = await createTenantWithRoles(['OWNER']);
    const item = await seedItem(org.id, site.id, { currentStock: 1 });
    const results = await Promise.all(
      [0, 1].map(() => sapi(members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'out', quantity: 1, reason: 'usage' })),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 400 && r.body.code === 'INVENTORY_INSUFFICIENT_STOCK')).toHaveLength(1);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(0);
  });

  it('parallel ins are all applied (atomic increment, no lost update)', async () => {
    const { org, site, members } = await createTenantWithRoles(['OWNER']);
    const item = await seedItem(org.id, site.id, { currentStock: 0 });
    const N = 10;
    const results = await Promise.all(
      Array.from({ length: N }, () => sapi(members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'in', quantity: 2 })),
    );
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(N * 2);
    expect(await prisma.inventoryTransaction.count({ where: { itemId: item.id } })).toBe(N);
  });

  it('parallel retries with the same requestId consume stock exactly once', async () => {
    const { org, site, members } = await createTenantWithRoles(['OWNER']);
    const item = await seedItem(org.id, site.id, { currentStock: 10 });
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        sapi(members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'out', quantity: 4, reason: 'usage', requestId: 'same-request-1' }),
      ),
    );
    expect(results.every((r) => r.status === 201 || r.status === 200)).toBe(true);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(new Set(results.map((r) => r.body.transaction.id)).size).toBe(1);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(6);
  });

  it('a transaction racing a unit reconfiguration serializes on the item lock (no torn state)', async () => {
    const { org, site, members } = await createTenantWithRoles(['OWNER']);
    const item = await seedItem(org.id, site.id, { currentStock: 5 });
    const [a, b] = await Promise.all([
      sapi(members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'out', quantity: 2, reason: 'usage' }),
      sapi(members.OWNER.token).put(`/inventory/${item.id}`).query({ siteId: site.id }).send({ name: 'Renamed', minimumStock: 1 }),
    ]);
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    const row = await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(row).toMatchObject({ name: 'Renamed', minimumStock: 1, currentStock: 3 });
  });
});
