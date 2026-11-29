/**
 * Physical identity (unit materialization) and warehouse label reconciliation, replay-safe by requestId.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase } from '../../support/db.js';
import { api } from './_app.js';
import { makeCustody, makeItem, makeWorld, outboxOf, prisma, withSite, type World } from './_helpers.js';

let w: World;
beforeEach(async () => {
  await resetDatabase();
  w = await makeWorld();
});

const post = (who: string, path: string, body: Record<string, unknown> = {}) => api(w.m[who]!.token).post(path).set(withSite(w)).send(body);
const get = (who: string, path: string) => api(w.m[who]!.token).get(path).set(withSite(w));

describe('materialize units', () => {
  it('splits an aggregate parcel into unit identities; replay returns the same units with no second effect; stock untouched', async () => {
    const item = await makeItem(w, { currentStock: 5 });
    const src = await makeCustody(w, item.id, { quantity: 5 });
    const body = { quantity: 3, requestId: 'mat-request-0001' };
    const first = await post('whManager', `/inventory/custody/${src.id}/materialize-units`, body);
    expect(first.status).toBe(200);
    expect(first.body.replayed).toBe(false);
    expect(first.body.createdRecords).toHaveLength(3);
    const units = await prisma.inventoryCustodyRecord.findMany({ where: { siteId: w.siteId, id: { not: src.id } } });
    expect(units).toHaveLength(3);
    expect(units.every((u) => u.quantity === 1 && u.location === 'WAREHOUSE')).toBe(true);
    expect(new Set(units.map((u) => u.qrCode)).size).toBe(3);
    const remaining = await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: src.id } });
    expect(remaining.quantity).toBe(2);

    const again = await post('whManager', `/inventory/custody/${src.id}/materialize-units`, body);
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect(again.body.createdRecords.map((r: { id: string }) => r.id).sort()).toEqual(first.body.createdRecords.map((r: { id: string }) => r.id).sort());
    expect(await prisma.inventoryCustodyRecord.count({ where: { siteId: w.siteId } })).toBe(4);

    const burst = await Promise.all([1, 2, 3].map(() => post('whManager', `/inventory/custody/${src.id}/materialize-units`, { quantity: 1, requestId: 'mat-request-0002' })));
    expect(burst.every((r) => r.status === 200)).toBe(true);
    expect(burst.filter((r) => r.body.replayed === false)).toHaveLength(1);
    expect(await prisma.inventoryCustodyRecord.count({ where: { siteId: w.siteId } })).toBe(5);

    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(5);
    expect(await prisma.inventoryTransaction.count({ where: { siteId: w.siteId } })).toBe(0);
    expect(await outboxOf(w.org.id)).toHaveLength(0);
  });

  it('refuses a requestId reused with another quantity, a bad requestId, and roles without transfer.create', async () => {
    const item = await makeItem(w, { currentStock: 5 });
    const src = await makeCustody(w, item.id, { quantity: 5 });
    await post('whManager', `/inventory/custody/${src.id}/materialize-units`, { quantity: 2, requestId: 'mat-request-0003' });
    const conflict = await post('whManager', `/inventory/custody/${src.id}/materialize-units`, { quantity: 3, requestId: 'mat-request-0003' });
    expect(conflict.status).toBe(409);
    const bad = await post('whManager', `/inventory/custody/${src.id}/materialize-units`, { quantity: 1, requestId: 'x' });
    expect(bad.status).toBe(400);
    expect((await post('dentist', `/inventory/custody/${src.id}/materialize-units`, { quantity: 1, requestId: 'mat-request-0004' })).status).toBe(403);
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: src.id } })).quantity).toBe(3);
  });
});

describe('warehouse label groups', () => {
  it('lists labeled/unlabeled reconciliation per product from currentStock vs custody rows (site-scoped)', async () => {
    const item = await makeItem(w, { currentStock: 6, name: 'Gloves' });
    // two single-unit parcels = two physical identities (an aggregate row of quantity > 1 is NOT labeled)
    await makeCustody(w, item.id, { quantity: 1 });
    await makeCustody(w, item.id, { quantity: 1 });
    const foreign = await makeWorld();
    await makeCustody(foreign, (await makeItem(foreign)).id, { quantity: 1 });
    const r = await get('whManager', '/inventory/custody/label-groups');
    expect(r.status).toBe(200);
    const group = (r.body.groups ?? r.body).find((g: { itemId: string }) => g.itemId === item.id);
    expect(group).toBeDefined();
    expect(group.labeledQuantity).toBe(2);
    expect(group.unlabeledQuantity).toBe(4);
    expect((await get('dentist', '/inventory/custody/label-groups')).status).toBe(200);
    expect((await get('frontDesk', '/inventory/custody/label-groups')).status).toBe(403);
  });
});
