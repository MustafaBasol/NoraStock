/**
 * Concurrency + idempotency guards of the custody chain (row locks, guarded updateMany, requestId uniqueness) against real PostgreSQL.
 * Every race is fired as truly parallel HTTP requests; exactly one must win and nothing may be double-applied.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase } from '../../support/db.js';
import { api } from './_app.js';
import { linkIntegration, makeBatch, makeCustody, makeItem, makeWorld, outboxOf, prisma, withSite, type World } from './_helpers.js';

let w: World;
beforeEach(async () => {
  await resetDatabase();
  w = await makeWorld();
  await linkIntegration(w.org.id);
});

const post = (who: string, path: string, body: Record<string, unknown>) => api(w.m[who]!.token).post(path).set(withSite(w)).send(body);
const stock = async (itemId: string) => (await prisma.inventoryItem.findUniqueOrThrow({ where: { id: itemId } })).currentStock;
const okCount = (rs: Array<{ body: { results?: Array<{ ok: boolean }> } }>) => rs.filter((r) => r.body.results?.[0]?.ok === true).length;

describe('parallel mutations of the same parcel: exactly one wins', () => {
  it('two parallel consumes of one parcel → one consume, one decrement, one ledger row, one custody.consumed', async () => {
    const item = await makeItem(w, { currentStock: 10 });
    const batch = await makeBatch(w, item.id, { quantity: 10 });
    const rec = await makeCustody(w, item.id, { batchId: batch.id, location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id, quantity: 3 });

    const rs = await Promise.all([1, 2, 3, 4].map(() => post('dentist', '/inventory/custody/consume', { custodyRecordIds: [rec.id] })));
    expect(okCount(rs)).toBe(1);
    expect(await stock(item.id)).toBe(7);
    expect((await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batch.id } })).quantity).toBe(7);
    expect(await prisma.inventoryTransaction.count({ where: { siteId: w.siteId, itemId: item.id } })).toBe(1);
    expect(await prisma.inventoryCustodyEvent.count({ where: { custodyRecordId: rec.id, type: 'CONSUME' } })).toBe(1);
    expect(await outboxOf(w.org.id, 'custody.consumed')).toHaveLength(1);
    expect(await outboxOf(w.org.id, 'stock.movement.recorded')).toHaveLength(1);
  });

  it('two parcels competing for the LAST unit of item stock → exactly one consume succeeds; stock never goes negative', async () => {
    const item = await makeItem(w, { currentStock: 1 });
    const a = await makeCustody(w, item.id, { location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id, quantity: 1 });
    const b = await makeCustody(w, item.id, { location: 'PRACTITIONER', custodianUserId: w.m.dentist2!.user.id, quantity: 1 });
    const rs = await Promise.all([post('dentist', '/inventory/custody/consume', { custodyRecordIds: [a.id] }), post('dentist2', '/inventory/custody/consume', { custodyRecordIds: [b.id] })]);
    expect(okCount(rs)).toBe(1);
    expect(await stock(item.id)).toBe(0);
    expect(await prisma.inventoryTransaction.count({ where: { siteId: w.siteId } })).toBe(1);
    const loser = rs.find((r) => r.body.results[0].ok === false)!;
    expect(loser.body.results[0].code).toBe('INSUFFICIENT_CUSTODY_QUANTITY');
  });

  it('parallel handovers of the same held parcel to two different practitioners → one wins, the other is refused', async () => {
    const item = await makeItem(w);
    const rec = await makeCustody(w, item.id, { location: 'STAFF', custodianUserId: w.m.staff!.user.id });
    const rs = await Promise.all([
      post('staff', '/inventory/custody/handover', { custodyRecordIds: [rec.id], toPractitionerUserId: w.m.dentist!.user.id }),
      post('staff', '/inventory/custody/handover', { custodyRecordIds: [rec.id], toPractitionerUserId: w.m.dentist2!.user.id }),
    ]);
    expect(okCount(rs)).toBe(1);
    const row = await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } });
    expect(row.location).toBe('IN_TRANSIT');
    expect(row.pendingAcceptanceForUserId).toBe(row.custodianUserId);
    expect(await prisma.inventoryCustodyEvent.count({ where: { custodyRecordId: rec.id, type: 'HANDOVER' } })).toBe(1);
  });

  it('parallel warehouse transfers of one parcel to two staff users → one wins', async () => {
    const item = await makeItem(w);
    const rec = await makeCustody(w, item.id, {});
    const rs = await Promise.all([
      post('whManager', '/inventory/custody/transfer', { custodyRecordIds: [rec.id], toCustodianUserId: w.m.staff!.user.id }),
      post('manager', '/inventory/custody/transfer', { custodyRecordIds: [rec.id], toCustodianUserId: w.m.staff2!.user.id }),
    ]);
    expect(okCount(rs)).toBe(1);
    expect(await prisma.inventoryCustodyEvent.count({ where: { custodyRecordId: rec.id, type: 'TRANSFER' } })).toBe(1);
  });

  it('parallel PARTIAL transfers can never move more than the parcel holds', async () => {
    const item = await makeItem(w);
    const rec = await makeCustody(w, item.id, { quantity: 5 });
    const rs = await Promise.all(
      [w.m.staff!.user.id, w.m.staff2!.user.id, w.m.staff!.user.id].map((to) =>
        post('whManager', '/inventory/custody/transfer', { custodyRecordIds: [rec.id], toCustodianUserId: to, quantities: { [rec.id]: 3 } }),
      ),
    );
    expect(okCount(rs)).toBe(1); // 3 + 3 > 5: the second sees the 2 left and is refused
    const all = await prisma.inventoryCustodyRecord.findMany({ where: { siteId: w.siteId } });
    expect(all.reduce((s, r) => s + r.quantity, 0)).toBe(5);
    expect(all.every((r) => r.quantity >= 0)).toBe(true);
  });
});

describe('idempotent replay (same requestId → same result, no double effect)', () => {
  it('assign-from-stock: replay returns the same custody record with replayed:true; parallel duplicates collapse to one', async () => {
    const item = await makeItem(w, { currentStock: 10 });
    const body = { itemId: item.id, quantity: 4, toCustodianUserId: w.m.staff!.user.id, requestId: 'req-assign-0001' };

    const first = await post('whManager', '/inventory/custody/assign-from-stock', body);
    expect(first.status).toBe(200);
    expect(first.body.replayed).toBe(false);
    const again = await post('whManager', '/inventory/custody/assign-from-stock', body);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ custodyRecordId: first.body.custodyRecordId, replayed: true, quantity: 4 });

    // parallel burst on a fresh key
    const burst = await Promise.all([1, 2, 3, 4].map(() => post('whManager', '/inventory/custody/assign-from-stock', { ...body, requestId: 'req-assign-0002' })));
    expect(burst.map((r) => [r.status, r.body.code ?? r.body.replayed])).toEqual([[200, expect.anything()], [200, expect.anything()], [200, expect.anything()], [200, expect.anything()]]);
    expect(new Set(burst.map((r) => r.body.custodyRecordId)).size).toBe(1);
    expect(burst.filter((r) => r.body.replayed === false)).toHaveLength(1);

    expect(await prisma.inventoryCustodyRecord.count({ where: { siteId: w.siteId } })).toBe(2);
    expect(await stock(item.id)).toBe(10); // assignment is custody, never stock
    expect(await prisma.inventoryTransaction.count({ where: { siteId: w.siteId } })).toBe(0);
  });

  it('assign-from-stock: a requestId reused with a different quantity/recipient/item is a conflict, not a silent replay', async () => {
    const item = await makeItem(w, { currentStock: 10 });
    const other = await makeItem(w, { currentStock: 10 });
    const body = { itemId: item.id, quantity: 2, toCustodianUserId: w.m.staff!.user.id, requestId: 'req-assign-0003' };
    expect((await post('whManager', '/inventory/custody/assign-from-stock', body)).status).toBe(200);
    const diffQty = await post('whManager', '/inventory/custody/assign-from-stock', { ...body, quantity: 3 });
    expect(diffQty.status).toBe(409);
    expect(diffQty.body.code).toBe('ASSIGNMENT_REQUEST_ID_CONFLICT');
    const diffItem = await post('whManager', '/inventory/custody/assign-from-stock', { ...body, itemId: other.id });
    expect(diffItem.status).toBe(409);
    expect(diffItem.body.code).toBe('ASSIGNMENT_REQUEST_ID_CONFLICT');
    expect(await prisma.inventoryCustodyRecord.count({ where: { siteId: w.siteId } })).toBe(1);
  });

  it('assign-from-stock never allocates more than the unmaterialized warehouse stock, even in parallel', async () => {
    const item = await makeItem(w, { currentStock: 5 });
    const rs = await Promise.all(
      [1, 2, 3, 4].map((i) => post('whManager', '/inventory/custody/assign-from-stock', { itemId: item.id, quantity: 2, toCustodianUserId: w.m.staff!.user.id, requestId: `req-race-000${i}` })),
    );
    expect(rs.filter((r) => r.status === 200)).toHaveLength(2); // 2 + 2 ≤ 5 < 6
    const held = await prisma.inventoryCustodyRecord.aggregate({ where: { siteId: w.siteId }, _sum: { quantity: true } });
    expect(held._sum.quantity).toBe(4);
  });

  it('transfer-location: same requestId replays the same event, no second movement; a different payload is a conflict', async () => {
    const a = await prisma.inventoryLocation.create({ data: { siteId: w.siteId, name: 'Shelf A', normalizedName: 'shelf a' } });
    const b = await prisma.inventoryLocation.create({ data: { siteId: w.siteId, name: 'Shelf B', normalizedName: 'shelf b' } });
    const item = await makeItem(w);
    const rec = await makeCustody(w, item.id, { quantity: 6, physicalLocationId: a.id });
    const body = { custodyRecordId: rec.id, fromLocationId: a.id, toLocationId: b.id, quantity: 2, requestId: 'req-loc-00001' };

    const first = await post('whManager', '/inventory/custody/transfer-location', body);
    expect(first.status).toBe(200);
    expect(first.body.replayed).toBe(false);
    const again = await post('whManager', '/inventory/custody/transfer-location', body);
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect(again.body.eventId).toBe(first.body.eventId);

    const rows = await prisma.inventoryCustodyRecord.findMany({ where: { siteId: w.siteId } });
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === rec.id)!.quantity).toBe(4);
    expect(rows.find((r) => r.id !== rec.id)).toMatchObject({ quantity: 2, physicalLocationId: b.id, location: 'WAREHOUSE' });

    const conflict = await post('whManager', '/inventory/custody/transfer-location', { ...body, quantity: 3 });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('LOCATION_TRANSFER_REQUEST_ID_CONFLICT');
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } })).quantity).toBe(4);

    // location transfer never changes accounting stock
    expect(await stock(item.id)).toBe(10);
    expect(await prisma.inventoryTransaction.count({ where: { siteId: w.siteId } })).toBe(0);
  });

  it('(custodyRecordId, requestId) is unique at the database level', async () => {
    const item = await makeItem(w);
    const rec = await makeCustody(w, item.id, {});
    const data = {
      siteId: w.siteId,
      custodyRecordId: rec.id,
      itemId: item.id,
      type: 'TRANSFER',
      toLocation: 'STAFF',
      quantity: 1,
      requestId: 'dup-request-1',
      actorUserId: w.m.manager!.user.id,
    };
    await prisma.inventoryCustodyEvent.create({ data });
    await expect(prisma.inventoryCustodyEvent.create({ data })).rejects.toMatchObject({ code: 'P2002' });
  });
});

describe('custody events are append-only', () => {
  it('UPDATE / DELETE of a custody event is rejected by the database', async () => {
    const item = await makeItem(w);
    const rec = await makeCustody(w, item.id, {});
    await post('whManager', '/inventory/custody/transfer', { custodyRecordIds: [rec.id], toCustodianUserId: w.m.staff!.user.id });
    const ev = await prisma.inventoryCustodyEvent.findFirstOrThrow({ where: { custodyRecordId: rec.id } });
    await expect(prisma.inventoryCustodyEvent.update({ where: { id: ev.id }, data: { reason: 'tamper' } })).rejects.toThrow(/NS_APPEND_ONLY|immutable/);
    await expect(prisma.inventoryCustodyEvent.delete({ where: { id: ev.id } })).rejects.toThrow(/NS_APPEND_ONLY|immutable/);
  });
});
