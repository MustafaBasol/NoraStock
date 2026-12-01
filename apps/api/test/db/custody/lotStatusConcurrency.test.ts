/**
 * NORASTOCK-008 — lot-status serialization against real PostgreSQL (src/services/inventory/lotStatusLock.ts).
 *
 * Linearization contract under test, per (site, lot):
 *   (1) a quarantine / release / recall that is IN FLIGHT (uncommitted) is never "missed" by a custody decision: the decision refuses
 *       with the retryable 409 BATCH_STATUS_CHANGING and changes nothing (it does not decide on the pre-change 'active');
 *   (2) a custody decision that already holds the lot (shared) is never overtaken: the status writer WAITS for it to commit;
 *   (3) after the writer commits, decisions read the committed status (BATCH_NOT_ASSIGNABLE for quarantined / recalled);
 *   (4) the remediation path (RETURN) is not gated and keeps working while a status change is in flight;
 *   (5) mixed parallel traffic (recall + consume + transfer + handover + write-off on one lot) completes without a deadlock or 5xx.
 *
 * The in-flight writer is a real interactive transaction holding the same lock + status update the routes take; (2) drives the REAL
 * quarantine route, so the routes are proven to take the exclusive lock, not only the helper.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase } from '../../support/db.js';
import { api } from './_app.js';
import { linkIntegration, makeBatch, makeCustody, makeItem, makeWorld, prisma, withSite, type World } from './_helpers.js';
import { lockLotStatusForChange, tryHoldLotStatusForDecision } from '../../../src/services/inventory/lotStatusLock.js';
import { readManualOutUnlabeledCapacityInTx } from '../../../src/services/inventory/custodyService.js';

let w: World;
beforeEach(async () => {
  await resetDatabase();
  w = await makeWorld();
  await linkIntegration(w.org.id);
});

const post = (who: string, path: string, body: Record<string, unknown>) => api(w.m[who]!.token).post(path).set(withSite(w)).send(body);
const row = (id: string) => prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id } });
const snap = async (id: string) => {
  const r = await row(id);
  return { location: r.location, custodianUserId: r.custodianUserId, quantity: r.quantity, isActive: r.isActive, events: await prisma.inventoryCustodyEvent.count({ where: { custodyRecordId: id } }) };
};

/** Open a lot-status-changing transaction (exactly what the routes do: exclusive lot lock first, then the status write) and keep it uncommitted. */
async function inFlightStatusChange(batchIds: string[], status: 'quarantined' | 'recalled' | 'active') {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let ready!: () => void;
  const started = new Promise<void>((r) => (ready = r));
  const done = prisma.$transaction(
    async (tx) => {
      await lockLotStatusForChange(tx, w.siteId, batchIds);
      await tx.inventoryBatch.updateMany({ where: { id: { in: batchIds }, siteId: w.siteId }, data: { status } });
      ready();
      await gate;
    },
    { timeout: 30_000 },
  );
  await started;
  return { commit: async () => { release(); await done; } };
}

describe('(1)+(3) an uncommitted quarantine / recall is never decided past', () => {
  it('TRANSFER (full and partial split) during an uncommitted quarantine → BATCH_STATUS_CHANGING, nothing moves; after commit → BATCH_NOT_ASSIGNABLE', async () => {
    const item = await makeItem(w, { currentStock: 4 });
    const batch = await makeBatch(w, item.id, { quantity: 4 });
    const rec = await makeCustody(w, item.id, { batchId: batch.id, quantity: 4 });
    const before = await snap(rec.id);
    const q = await inFlightStatusChange([batch.id], 'quarantined');
    const full = await post('whManager', '/inventory/custody/transfer', { custodyRecordIds: [rec.id], toCustodianUserId: w.m.staff!.user.id });
    const split = await post('whManager', '/inventory/custody/transfer', { custodyRecordIds: [rec.id], toCustodianUserId: w.m.staff!.user.id, quantities: { [rec.id]: 1 } });
    await q.commit();
    expect(full.body.results[0]).toMatchObject({ ok: false, code: 'BATCH_STATUS_CHANGING' });
    expect(split.body.results[0]).toMatchObject({ ok: false, code: 'BATCH_STATUS_CHANGING' });
    expect(await snap(rec.id)).toEqual(before);
    expect(await prisma.inventoryCustodyRecord.count({ where: { siteId: w.siteId, itemId: item.id } })).toBe(1);
    const after = await post('whManager', '/inventory/custody/transfer', { custodyRecordIds: [rec.id], toCustodianUserId: w.m.staff!.user.id });
    expect(after.body.results[0]).toMatchObject({ ok: false, code: 'BATCH_NOT_ASSIGNABLE' });
  });

  it('HANDOVER initiate and ACCEPT during an uncommitted recall → BATCH_STATUS_CHANGING; nothing moves', async () => {
    const item = await makeItem(w, { currentStock: 4 });
    const batch = await makeBatch(w, item.id, { quantity: 4 });
    const held = await makeCustody(w, item.id, { batchId: batch.id, location: 'STAFF', custodianUserId: w.m.staff!.user.id, quantity: 2 });
    const transit = await makeCustody(w, item.id, { batchId: batch.id, location: 'IN_TRANSIT', custodianUserId: w.m.dentist!.user.id, pendingAcceptanceForUserId: w.m.dentist!.user.id, quantity: 2 });
    const b1 = await snap(held.id);
    const b2 = await snap(transit.id);
    const r = await inFlightStatusChange([batch.id], 'recalled');
    const h = await post('staff', '/inventory/custody/handover', { custodyRecordIds: [held.id], toPractitionerUserId: w.m.dentist2!.user.id });
    const a = await post('dentist', '/inventory/custody/accept', { custodyRecordIds: [transit.id] });
    await r.commit();
    expect(h.body.results[0]).toMatchObject({ ok: false, code: 'BATCH_STATUS_CHANGING' });
    expect(a.body.results[0]).toMatchObject({ ok: false, code: 'BATCH_STATUS_CHANGING' });
    expect(await snap(held.id)).toEqual(b1);
    expect(await snap(transit.id)).toEqual(b2);
  });

  it('CONSUME, ASSIGN-FROM-STOCK and loss APPROVAL during an uncommitted quarantine → refused, no stock / lot quantity change', async () => {
    const item = await makeItem(w, { currentStock: 10, trackingType: 'LOT' });
    const batch = await makeBatch(w, item.id, { quantity: 10 });
    const practitionerParcel = await makeCustody(w, item.id, { batchId: batch.id, location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id, quantity: 2 });
    const staffParcel = await makeCustody(w, item.id, { batchId: batch.id, location: 'STAFF', custodianUserId: w.m.staff!.user.id, quantity: 2 });
    const reported = await post('staff', '/inventory/custody/loss', { custodyRecordIds: [staffParcel.id], reason: 'lost on the way', type: 'LOST' });
    expect(reported.status).toBeLessThan(300);
    const stockBefore = (await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock;

    const q = await inFlightStatusChange([batch.id], 'quarantined');
    const consume = await post('dentist', '/inventory/custody/consume', { custodyRecordIds: [practitionerParcel.id] });
    const assign = await post('whManager', '/inventory/custody/assign-from-stock', { itemId: item.id, quantity: 1, toCustodianUserId: w.m.staff!.user.id, batchId: batch.id });
    const approve = await post('manager', '/inventory/custody/loss/approve', { custodyRecordIds: [staffParcel.id], reason: 'ok' });
    await q.commit();

    expect(consume.body.results[0]).toMatchObject({ ok: false, code: 'BATCH_STATUS_CHANGING' });
    expect(assign.status).toBe(409);
    expect(assign.body.code).toBe('BATCH_STATUS_CHANGING');
    expect(approve.body.results[0]).toMatchObject({ ok: false, code: 'BATCH_STATUS_CHANGING' });
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(stockBefore);
    expect((await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batch.id } })).quantity).toBe(10);
    expect(await prisma.inventoryCustodyRecord.count({ where: { siteId: w.siteId, itemId: item.id } })).toBe(2);
    expect((await row(practitionerParcel.id)).location).toBe('PRACTITIONER');

    // committed quarantine: consume / assign are the established BATCH_NOT_ASSIGNABLE; the write-off is a corrective path and proceeds
    expect((await post('dentist', '/inventory/custody/consume', { custodyRecordIds: [practitionerParcel.id] })).body.results[0]).toMatchObject({ ok: false, code: 'BATCH_NOT_ASSIGNABLE' });
    const assign2 = await post('whManager', '/inventory/custody/assign-from-stock', { itemId: item.id, quantity: 1, toCustodianUserId: w.m.staff!.user.id, batchId: batch.id });
    expect(assign2.body.code).toBe('BATCH_NOT_ASSIGNABLE');
    expect((await post('manager', '/inventory/custody/loss/approve', { custodyRecordIds: [staffParcel.id], reason: 'ok' })).body.results[0]).toMatchObject({ ok: true });
  });

  it('manual OUT of a named lot (service path) during an uncommitted recall → BATCH_STATUS_CHANGING', async () => {
    const item = await makeItem(w, { currentStock: 5, trackingType: 'LOT' });
    const batch = await makeBatch(w, item.id, { quantity: 5 });
    const r = await inFlightStatusChange([batch.id], 'recalled');
    const attempt = prisma.$transaction((tx) =>
      readManualOutUnlabeledCapacityInTx(tx, { siteId: w.siteId, itemId: item.id, currentStock: 5, trackingType: 'LOT', batchId: batch.id }),
    );
    await expect(attempt).rejects.toMatchObject({ code: 'BATCH_STATUS_CHANGING', statusCode: 409 });
    await r.commit();
  });

  it('a RELEASE in flight refuses transiently (not BATCH_NOT_ASSIGNABLE); after it commits the transfer succeeds', async () => {
    const item = await makeItem(w, { currentStock: 2 });
    const batch = await makeBatch(w, item.id, { quantity: 2, status: 'quarantined' });
    const rec = await makeCustody(w, item.id, { batchId: batch.id, quantity: 2 });
    const rel = await inFlightStatusChange([batch.id], 'active');
    const during = await post('whManager', '/inventory/custody/transfer', { custodyRecordIds: [rec.id], toCustodianUserId: w.m.staff!.user.id });
    await rel.commit();
    expect(during.body.results[0]).toMatchObject({ ok: false, code: 'BATCH_STATUS_CHANGING' });
    const after = await post('whManager', '/inventory/custody/transfer', { custodyRecordIds: [rec.id], toCustodianUserId: w.m.staff!.user.id });
    expect(after.body.results[0]).toMatchObject({ ok: true });
  });
});

describe('(4) remediation is never blocked by an in-flight status change', () => {
  it('RETURN of a held parcel proceeds while its lot is being quarantined', async () => {
    const item = await makeItem(w, { currentStock: 2 });
    const batch = await makeBatch(w, item.id, { quantity: 2 });
    const rec = await makeCustody(w, item.id, { batchId: batch.id, location: 'STAFF', custodianUserId: w.m.staff!.user.id, quantity: 2 });
    const q = await inFlightStatusChange([batch.id], 'quarantined');
    const ret = await post('staff', '/inventory/custody/return', { custodyRecordIds: [rec.id], reason: 'suspect lot' });
    await q.commit();
    expect(ret.body.results[0]).toMatchObject({ ok: true });
    expect((await row(rec.id)).location).toBe('RETURN_PENDING');
  });
});

describe('(2) the real status-changing routes wait for a decision that already holds the lot', () => {
  for (const kind of ['quarantine', 'recall'] as const) {
    it(`${kind} route waits for an in-flight custody decision on the lot, then applies`, async () => {
      const item = await makeItem(w, { currentStock: 2 });
      const batch = await makeBatch(w, item.id, { quantity: 2 });
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let held!: (v: boolean) => void;
      const holding = new Promise<boolean>((r) => (held = r));
      const decision = prisma.$transaction(
        async (tx) => {
          held(await tryHoldLotStatusForDecision(tx, w.siteId, batch.id));
          await gate;
        },
        { timeout: 30_000 },
      );
      expect(await holding).toBe(true);
      const writer =
        kind === 'quarantine'
          ? api(w.m.manager!.token).patch(`/inventory/batches/${batch.id}/quarantine`).set(withSite(w)).send({ reason: 'suspect lot' }).then((r) => r)
          : post('manager', '/inventory/recall/register', { batchId: batch.id, recallReference: 'RC-1', reason: 'manufacturer recall' }).then((r) => r);
      const early = await Promise.race([writer.then(() => 'finished'), new Promise<string>((r) => setTimeout(() => r('waiting'), 1_000))]);
      expect((await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe('active');
      release();
      await decision;
      const res = await writer;
      expect(early).toBe('waiting');
      expect(res.status).toBe(200);
      expect((await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe(kind === 'quarantine' ? 'quarantined' : 'recalled');
    });
  }
});

describe('(5) mixed parallel traffic on one lot: no deadlock, no 5xx, invariants hold', () => {
  it('recall + consume + transfer + handover + loss approval fired together (10 rounds)', async () => {
    for (let round = 0; round < 10; round++) {
      const item = await makeItem(w, { currentStock: 20 });
      const batch = await makeBatch(w, item.id, { quantity: 20 });
      const p = await makeCustody(w, item.id, { batchId: batch.id, location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id, quantity: 2 });
      const s = await makeCustody(w, item.id, { batchId: batch.id, location: 'STAFF', custodianUserId: w.m.staff!.user.id, quantity: 2 });
      const h = await makeCustody(w, item.id, { batchId: batch.id, location: 'STAFF', custodianUserId: w.m.staff2!.user.id, quantity: 2 });
      const wh = await makeCustody(w, item.id, { batchId: batch.id, quantity: 2 });
      await post('staff', '/inventory/custody/loss', { custodyRecordIds: [s.id], reason: 'lost', type: 'LOST' });
      const rs = await Promise.all([
        post('manager', '/inventory/recall/register', { batchId: batch.id, recallReference: `RC-${round}`, reason: 'recall' }),
        post('dentist', '/inventory/custody/consume', { custodyRecordIds: [p.id] }),
        post('whManager', '/inventory/custody/transfer', { custodyRecordIds: [wh.id], toCustodianUserId: w.m.staff!.user.id }),
        post('staff2', '/inventory/custody/handover', { custodyRecordIds: [h.id], toPractitionerUserId: w.m.dentist2!.user.id }),
        post('manager', '/inventory/custody/loss/approve', { custodyRecordIds: [s.id], reason: 'ok' }),
      ]);
      for (const r of rs) expect(r.status, JSON.stringify(r.body)).toBeLessThan(500);
      expect((await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe('recalled');
      // stock and lot quantity moved together (consume / write-off decrement both or neither)
      const it2 = await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } });
      const b2 = await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batch.id } });
      expect(20 - it2.currentStock).toBe(20 - b2.quantity);
      // Linearization: a parcel that moved did so BEFORE the recall (the recall waited for it), so the recall's snapshot of every
      // parcel is its final state - nothing moved after the RECALL event was written (createdAt is the transaction START time in
      // PostgreSQL, so it cannot order these; the snapshot can).
      for (const id of [wh.id, h.id]) {
        const recallEvent = await prisma.inventoryCustodyEvent.findFirst({ where: { custodyRecordId: id, type: 'RECALL' } });
        expect(recallEvent, `recall must see parcel ${id}`).not.toBeNull();
        const now = await row(id);
        expect({ location: now.location, custodianUserId: now.custodianUserId }).toEqual({ location: recallEvent!.toLocation, custodianUserId: recallEvent!.toCustodianUserId });
      }
    }
  }, 120_000);
});
