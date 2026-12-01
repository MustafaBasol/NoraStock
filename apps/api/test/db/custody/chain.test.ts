/**
 * Full custody chain against real PostgreSQL: WAREHOUSE → STAFF → (handover, pending acceptance) → PRACTITIONER → CONSUMED.
 * Accounting invariant under test: custody movement NEVER touches InventoryItem.currentStock / InventoryBatch.quantity; only CONSUME
 * (and an approved loss) does, with an explaining InventoryTransaction and outbox rows in the same transaction.
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase } from '../../support/db.js';
import { api } from './_app.js';
import { linkIntegration, makeBatch, makeCustody, makeItem, makeWorld, outboxOf, prisma, withSite, type World } from './_helpers.js';

let w: World;
let integrationLinked = false;

beforeAll(async () => {
  await resetDatabase();
});

beforeEach(async () => {
  await resetDatabase();
  w = await makeWorld();
  await linkIntegration(w.org.id);
  integrationLinked = true;
});

const post = (who: string, path: string, body: Record<string, unknown>) => api(w.m[who]!.token).post(path).set(withSite(w)).send(body);
const get = (who: string, path: string) => api(w.m[who]!.token).get(path).set(withSite(w));
const stock = async (itemId: string) => (await prisma.inventoryItem.findUniqueOrThrow({ where: { id: itemId } })).currentStock;

describe('custody chain WAREHOUSE → STAFF → PRACTITIONER → CONSUMED', () => {
  it('moves through every leg; currentStock changes ONLY on consume', async () => {
    expect(integrationLinked).toBe(true);
    const item = await makeItem(w, { currentStock: 10 });
    const batch = await makeBatch(w, item.id, { quantity: 10 });
    const rec = await makeCustody(w, item.id, { batchId: batch.id, quantity: 4 });

    // WAREHOUSE → STAFF (transfer by the warehouse manager to a warehouse staff user)
    let r = await post('whManager', '/inventory/custody/transfer', { custodyRecordIds: [rec.id], toCustodianUserId: w.m.staff!.user.id });
    expect(r.status).toBe(200);
    expect(r.body.results[0]).toMatchObject({ ok: true });
    let row = await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } });
    expect(row).toMatchObject({ location: 'STAFF', custodianUserId: w.m.staff!.user.id, isActive: true });
    expect(await stock(item.id)).toBe(10);

    // STAFF → handover (pending acceptance by the practitioner)
    r = await post('staff', '/inventory/custody/handover', { custodyRecordIds: [rec.id], toPractitionerUserId: w.m.dentist!.user.id });
    expect(r.status).toBe(200);
    row = await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } });
    expect(row).toMatchObject({ location: 'IN_TRANSIT', custodianUserId: w.m.dentist!.user.id, pendingAcceptanceForUserId: w.m.dentist!.user.id });
    expect(await stock(item.id)).toBe(10);

    // practitioner accepts
    r = await post('dentist', '/inventory/custody/accept', { custodyRecordIds: [rec.id] });
    expect(r.status).toBe(200);
    row = await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } });
    expect(row).toMatchObject({ location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id, pendingAcceptanceForUserId: null });
    expect(await stock(item.id)).toBe(10);

    // consume with opaque linkage
    r = await post('dentist', '/inventory/custody/consume', {
      custodyRecordIds: [rec.id],
      subjectRef: 'subj-token-1',
      externalSource: 'noramedi',
      externalRefType: 'treatment_procedure',
      externalRefId: 'proc-9',
      externalGroupRef: 'case-3',
      externalVisitRef: 'visit-5',
    });
    expect(r.status).toBe(200);
    expect(r.body.results[0].ok).toBe(true);
    row = await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } });
    expect(row).toMatchObject({ location: 'CONSUMED', isActive: false });
    expect(await stock(item.id)).toBe(6);
    expect((await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batch.id } })).quantity).toBe(6);

    // ledger row explains the decrement, with opaque external refs and a custody-event trace
    const tx = await prisma.inventoryTransaction.findMany({ where: { siteId: w.siteId, itemId: item.id } });
    expect(tx).toHaveLength(1);
    expect(tx[0]).toMatchObject({
      type: 'out',
      quantity: 4,
      reason: 'treatment_use',
      // A native (non-integration) session's externalSource is never written to the LEDGER row (M7: it would authorize integration reversal);
      // the opaque linkage stays on the custody event below.
      externalSource: null,
      writtenByIntegrationId: null,
      externalRefType: 'treatment_procedure',
      externalRefId: 'proc-9',
      externalGroupRef: 'case-3',
      referenceType: 'CUSTODY_EVENT',
      batchId: batch.id,
    });
    const consumeEvent = await prisma.inventoryCustodyEvent.findFirstOrThrow({ where: { custodyRecordId: rec.id, type: 'CONSUME' } });
    expect(tx[0]!.referenceId).toBe(consumeEvent.id);
    expect(consumeEvent).toMatchObject({ subjectRef: 'subj-token-1', externalVisitRef: 'visit-5', externalRefId: 'proc-9' });
    // chain history: TRANSFER, HANDOVER, HANDOVER(accept), CONSUME (events are immutable)
    const types = (await prisma.inventoryCustodyEvent.findMany({ where: { custodyRecordId: rec.id }, orderBy: { createdAt: 'asc' } })).map((e) => e.type);
    expect(types).toEqual(['TRANSFER', 'HANDOVER', 'HANDOVER', 'CONSUME']);

    // outbox: stock.movement.recorded + custody.consumed in the same tx; the custody payload carries NO subjectRef/linkage
    const moved = await outboxOf(w.org.id, 'stock.movement.recorded');
    expect(moved).toHaveLength(1);
    expect(moved[0]!.payload).toMatchObject({ movementId: tx[0]!.id, itemId: item.id, type: 'out', quantity: 4 });
    const consumed = await outboxOf(w.org.id, 'custody.consumed');
    expect(consumed).toHaveLength(1);
    expect(consumed[0]!.payload).toMatchObject({ custodyRecordId: rec.id, itemId: item.id, quantity: 4 });
    expect(JSON.stringify(consumed[0]!.payload)).not.toMatch(/subj-token-1|subjectRef|visit-5|proc-9|case-3/);
    expect(await outboxOf(w.org.id, 'custody.consumed')).toHaveLength(1);
  });

  it('a consumed unit is terminal: it cannot be returned, transferred or consumed again', async () => {
    const item = await makeItem(w, { currentStock: 3, trackingType: 'SERIALIZED' });
    const batch = await makeBatch(w, item.id, { quantity: 1, serialNo: 'SN-1', lotNo: null });
    const rec = await makeCustody(w, item.id, { batchId: batch.id, location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id });

    const ok = await post('dentist', '/inventory/custody/consume', { custodyRecordIds: [rec.id] });
    expect(ok.body.results[0].ok).toBe(true);
    expect(await stock(item.id)).toBe(2);

    for (const [who, path, body] of [
      ['dentist', '/inventory/custody/return', {}],
      ['whManager', '/inventory/custody/return/receive', {}],
      ['dentist', '/inventory/custody/consume', {}],
      ['whManager', '/inventory/custody/transfer', { toCustodianUserId: w.m.staff!.user.id }],
    ] as const) {
      const r = await post(who, path, { custodyRecordIds: [rec.id], ...body });
      expect(r.status, `${path}`).toBe(207);
      expect(r.body.results[0].ok).toBe(false);
    }
    // even a privileged override cannot take a consumed serialized unit back to the WAREHOUSE
    const forced = await post('manager', '/inventory/custody/return', { custodyRecordIds: [rec.id], isOverride: true, overrideReason: 'try to undo consume' });
    expect(forced.body.results[0].ok).toBe(false);
    const after = await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } });
    expect(after.location).toBe('CONSUMED');
    expect(await stock(item.id)).toBe(2);
  });

  it('return path: holder → RETURN_PENDING → warehouse confirms receipt; stock untouched', async () => {
    const item = await makeItem(w, { currentStock: 7 });
    const rec = await makeCustody(w, item.id, { location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id, quantity: 2 });

    let r = await post('dentist', '/inventory/custody/return', { custodyRecordIds: [rec.id], reason: 'unused' });
    expect(r.body.results[0].ok).toBe(true);
    let row = await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } });
    expect(row).toMatchObject({ location: 'RETURN_PENDING', custodianUserId: null });

    r = await post('whManager', '/inventory/custody/return/receive', { custodyRecordIds: [rec.id] });
    expect(r.body.results[0].ok).toBe(true);
    row = await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } });
    expect(row).toMatchObject({ location: 'WAREHOUSE', custodianUserId: null, isActive: true });
    expect(await stock(item.id)).toBe(7);
    expect(await prisma.inventoryTransaction.count({ where: { siteId: w.siteId } })).toBe(0);
  });

  it('handover is pending until the INTENDED recipient accepts; nobody else can accept it', async () => {
    const item = await makeItem(w);
    const rec = await makeCustody(w, item.id, { location: 'STAFF', custodianUserId: w.m.staff!.user.id });

    const h = await post('staff', '/inventory/custody/handover', { custodyRecordIds: [rec.id], toPractitionerUserId: w.m.dentist!.user.id });
    expect(h.body.results[0].ok).toBe(true);

    // another practitioner (holds handover.receive) is not the recipient
    const wrong = await post('dentist2', '/inventory/custody/accept', { custodyRecordIds: [rec.id] });
    expect(wrong.status).toBe(207);
    expect(wrong.body.results[0].ok).toBe(false);
    // the sending staff user cannot accept either (and lacks the permission)
    const sender = await post('staff', '/inventory/custody/accept', { custodyRecordIds: [rec.id] });
    expect(sender.status).toBe(403);
    expect(sender.body.code).toBe('INVENTORY_PERMISSION_DENIED');
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } })).location).toBe('IN_TRANSIT');

    // the intended recipient can
    const good = await post('dentist', '/inventory/custody/accept', { custodyRecordIds: [rec.id] });
    expect(good.body.results[0].ok).toBe(true);
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } })).location).toBe('PRACTITIONER');
  });

  it('handover recipient must be eligible (handover.receive) and a transfer must not target one', async () => {
    const item = await makeItem(w);
    const rec = await makeCustody(w, item.id, { location: 'STAFF', custodianUserId: w.m.staff!.user.id });
    const toStaff = await post('staff', '/inventory/custody/handover', { custodyRecordIds: [rec.id], toPractitionerUserId: w.m.staff2!.user.id });
    expect(toStaff.body.results[0]).toMatchObject({ ok: false, code: 'INVENTORY_HANDOVER_TARGET_NOT_ELIGIBLE' });

    const wh = await makeCustody(w, item.id, {});
    const toDentistViaTransfer = await post('whManager', '/inventory/custody/transfer', { custodyRecordIds: [wh.id], toCustodianUserId: w.m.dentist!.user.id });
    expect(toDentistViaTransfer.body.results[0]).toMatchObject({ ok: false, code: 'INVENTORY_TRANSFER_TARGET_NOT_ELIGIBLE' });
  });

  it('a WAREHOUSE parcel cannot be handed over directly (HANDOVER_REQUIRES_CUSTODIED_SOURCE)', async () => {
    const item = await makeItem(w);
    const rec = await makeCustody(w, item.id, {});
    const r = await post('manager', '/inventory/custody/handover', { custodyRecordIds: [rec.id], toPractitionerUserId: w.m.dentist!.user.id });
    expect(r.body.results[0].ok).toBe(false);
    expect(r.body.results[0].code).toBe('HANDOVER_REQUIRES_CUSTODIED_SOURCE');
  });

  it('split of a quantity parcel: partial transfer leaves the remainder and creates a new destination parcel with its own QR', async () => {
    const item = await makeItem(w, { currentStock: 10 });
    const rec = await makeCustody(w, item.id, { quantity: 5 });
    const r = await post('whManager', '/inventory/custody/transfer', {
      custodyRecordIds: [rec.id],
      toCustodianUserId: w.m.staff!.user.id,
      quantities: { [rec.id]: 2 },
    });
    expect(r.body.results[0].ok).toBe(true);
    const src = await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } });
    expect(src).toMatchObject({ location: 'WAREHOUSE', quantity: 3, isActive: true });
    const dest = await prisma.inventoryCustodyRecord.findFirstOrThrow({ where: { siteId: w.siteId, id: { not: rec.id } } });
    expect(dest).toMatchObject({ location: 'STAFF', custodianUserId: w.m.staff!.user.id, quantity: 2 });
    expect(dest.qrCode).not.toBe(rec.qrCode);
    // two events (source remainder + destination), total custody quantity conserved, stock untouched
    expect(await prisma.inventoryCustodyEvent.count({ where: { siteId: w.siteId } })).toBe(2);
    expect(src.quantity + dest.quantity).toBe(5);
    expect(await stock(item.id)).toBe(10);

    // over-asking is refused
    const over = await post('whManager', '/inventory/custody/transfer', { custodyRecordIds: [rec.id], toCustodianUserId: w.m.staff!.user.id, quantities: { [rec.id]: 99 } });
    expect(over.body.results[0]).toMatchObject({ ok: false, code: 'INVALID_TRANSFER_QUANTITY' });
  });

  it('a serialized unit cannot be partially transferred', async () => {
    const item = await makeItem(w, { trackingType: 'SERIALIZED' });
    const batch = await makeBatch(w, item.id, { serialNo: 'S-77', lotNo: null, quantity: 1 });
    const rec = await makeCustody(w, item.id, { batchId: batch.id, quantity: 2 });
    const r = await post('whManager', '/inventory/custody/transfer', { custodyRecordIds: [rec.id], toCustodianUserId: w.m.staff!.user.id, quantities: { [rec.id]: 1 } });
    expect(r.body.results[0]).toMatchObject({ ok: false, code: 'SERIALIZED_CUSTODY_NOT_SPLITTABLE' });
  });

  it('partial consume: only the split-off portion leaves stock', async () => {
    const item = await makeItem(w, { currentStock: 10 });
    const rec = await makeCustody(w, item.id, { location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id, quantity: 5 });
    const r = await post('dentist', '/inventory/custody/consume', { custodyRecordIds: [rec.id], quantities: { [rec.id]: 2 }, externalVisitRef: 'v1' });
    expect(r.body.results[0].ok).toBe(true);
    expect(await stock(item.id)).toBe(8);
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } })).quantity).toBe(3);
  });

  it('a consume without enough item stock fails atomically (no custody change, no ledger row)', async () => {
    const item = await makeItem(w, { currentStock: 1 });
    const rec = await makeCustody(w, item.id, { location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id, quantity: 3 });
    const r = await post('dentist', '/inventory/custody/consume', { custodyRecordIds: [rec.id] });
    expect(r.body.results[0]).toMatchObject({ ok: false, code: 'INSUFFICIENT_CUSTODY_QUANTITY' });
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } })).location).toBe('PRACTITIONER');
    expect(await stock(item.id)).toBe(1);
    expect(await prisma.inventoryTransaction.count({ where: { siteId: w.siteId } })).toBe(0);
    expect(await prisma.inventoryCustodyEvent.count({ where: { siteId: w.siteId } })).toBe(0);
  });

  it('linkage shape is validated (>200 chars refused before anything moves), clinical references are NOT looked up', async () => {
    const item = await makeItem(w);
    const rec = await makeCustody(w, item.id, { location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id });
    const bad = await post('dentist', '/inventory/custody/consume', { custodyRecordIds: [rec.id], subjectRef: 'x'.repeat(201) });
    expect(bad.status).toBe(207);
    expect(bad.body.results[0]).toMatchObject({ ok: false, code: 'CUSTODY_LINKAGE_INVALID' });
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } })).location).toBe('PRACTITIONER');
    // an unknown/foreign-looking external id is simply opaque and accepted
    const ok = await post('dentist', '/inventory/custody/consume', { custodyRecordIds: [rec.id], externalRefId: 'does-not-exist-anywhere' });
    expect(ok.body.results[0].ok).toBe(true);
  });

  it('subject linkage is visible in custody history only to roles that may view it (select-level gate)', async () => {
    const item = await makeItem(w);
    const rec = await makeCustody(w, item.id, { location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id });
    await post('dentist', '/inventory/custody/consume', { custodyRecordIds: [rec.id], subjectRef: 'secret-subject', externalVisitRef: 'v-1' });
    const asManager = await get('manager', `/inventory/custody/${rec.id}`);
    expect(asManager.status).toBe(200);
    expect(JSON.stringify(asManager.body)).toContain('secret-subject');
    for (const who of ['whManager', 'staff', 'assistant', 'viewer']) {
      const res = await get(who, `/inventory/custody/${rec.id}`);
      expect(res.status, who).toBe(200);
      expect(JSON.stringify(res.body), who).not.toMatch(/secret-subject|externalVisitRef|subjectRef/);
    }
  });
});

describe('quarantined / recalled / expired batches', () => {
  it('a quarantined batch cannot be consumed (BATCH_NOT_ASSIGNABLE); releasing re-opens it', async () => {
    const item = await makeItem(w, { currentStock: 5 });
    const batch = await makeBatch(w, item.id, { quantity: 5 });
    const rec = await makeCustody(w, item.id, { batchId: batch.id, location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id });

    const q = await api(w.m.manager!.token).patch(`/inventory/batches/${batch.id}/quarantine`).set(withSite(w)).send({ reason: 'suspect lot' });
    expect(q.status).toBe(200);
    expect(q.body.status).toBe('quarantined');
    const blocked = await post('dentist', '/inventory/custody/consume', { custodyRecordIds: [rec.id] });
    expect(blocked.body.results[0]).toMatchObject({ ok: false, code: 'BATCH_NOT_ASSIGNABLE' });
    expect(await stock(item.id)).toBe(5);

    const rel = await api(w.m.manager!.token).patch(`/inventory/batches/${batch.id}/release`).set(withSite(w)).send({ reason: 'cleared' });
    expect(rel.status).toBe(200);
    const ok = await post('dentist', '/inventory/custody/consume', { custodyRecordIds: [rec.id] });
    expect(ok.body.results[0].ok).toBe(true);

    const events = await outboxOf(w.org.id, 'batch.status_changed');
    expect(events.map((e) => (e.payload as { status: string }).status)).toEqual(['quarantined', 'active']);
  });

  // Staging defect: a quarantined/recalled lot's WAREHOUSE parcel could still be transferred to STAFF (200).
  it('a quarantined or recalled batch cannot be TRANSFERRED out of the warehouse (409 BATCH_NOT_ASSIGNABLE); an active one can', async () => {
    const item = await makeItem(w, { currentStock: 9 });
    const active = await makeBatch(w, item.id, { quantity: 3 });
    const quarantined = await makeBatch(w, item.id, { quantity: 3, status: 'quarantined' });
    const recalled = await makeBatch(w, item.id, { quantity: 3, status: 'recalled' });
    const recA = await makeCustody(w, item.id, { batchId: active.id, quantity: 3 });
    const recQ = await makeCustody(w, item.id, { batchId: quarantined.id, quantity: 3 });
    const recR = await makeCustody(w, item.id, { batchId: recalled.id, quantity: 3 });
    const to = w.m.staff!.user.id;

    const q = await post('whManager', '/inventory/custody/transfer', { custodyRecordIds: [recQ.id], toCustodianUserId: to });
    expect(q.body.results[0]).toMatchObject({ ok: false, code: 'BATCH_NOT_ASSIGNABLE' });
    expect(q.body.results[0].message ?? q.body.results[0].error ?? '').toMatch(/quarantined batch cannot be transferred into custody/);
    const rc = await post('whManager', '/inventory/custody/transfer', { custodyRecordIds: [recR.id], toCustodianUserId: to });
    expect(rc.body.results[0]).toMatchObject({ ok: false, code: 'BATCH_NOT_ASSIGNABLE' });
    // a partial (split) transfer is refused the same way, and an override does not bypass it
    const split = await post('whManager', '/inventory/custody/transfer', { custodyRecordIds: [recQ.id], toCustodianUserId: to, quantities: { [recQ.id]: 1 } });
    expect(split.body.results[0]).toMatchObject({ ok: false, code: 'BATCH_NOT_ASSIGNABLE' });
    const forced = await post('manager', '/inventory/custody/transfer', { custodyRecordIds: [recQ.id], toCustodianUserId: to, isOverride: true, overrideReason: 'try anyway' });
    expect(forced.body.results[0]).toMatchObject({ ok: false, code: 'BATCH_NOT_ASSIGNABLE' });
    for (const id of [recQ.id, recR.id]) {
      expect(await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id } })).toMatchObject({ location: 'WAREHOUSE', custodianUserId: null, quantity: 3 });
    }
    expect(await prisma.inventoryCustodyRecord.count({ where: { siteId: w.siteId, itemId: item.id } })).toBe(3);

    const ok = await post('whManager', '/inventory/custody/transfer', { custodyRecordIds: [recA.id], toCustodianUserId: to });
    expect(ok.status).toBe(200);
    expect(ok.body.results[0]).toMatchObject({ ok: true });
  });

  it('a parcel already issued before its lot was quarantined cannot be handed over onward, but RETURN to the warehouse still works', async () => {
    const item = await makeItem(w, { currentStock: 5 });
    const batch = await makeBatch(w, item.id, { quantity: 5 });
    const rec = await makeCustody(w, item.id, { batchId: batch.id, location: 'STAFF', custodianUserId: w.m.staff!.user.id, quantity: 5 });

    const q = await api(w.m.manager!.token).patch(`/inventory/batches/${batch.id}/quarantine`).set(withSite(w)).send({ reason: 'suspect lot' });
    expect(q.status).toBe(200);

    const handover = await post('staff', '/inventory/custody/handover', { custodyRecordIds: [rec.id], toPractitionerUserId: w.m.dentist!.user.id });
    expect(handover.body.results[0]).toMatchObject({ ok: false, code: 'BATCH_NOT_ASSIGNABLE' });
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } })).location).toBe('STAFF');

    // remediation path stays open: holder returns, warehouse receives
    let r = await post('staff', '/inventory/custody/return', { custodyRecordIds: [rec.id], reason: 'quarantined lot' });
    expect(r.body.results[0]).toMatchObject({ ok: true });
    r = await post('whManager', '/inventory/custody/return/receive', { custodyRecordIds: [rec.id] });
    expect(r.body.results[0]).toMatchObject({ ok: true });
    expect(await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } })).toMatchObject({ location: 'WAREHOUSE', custodianUserId: null });
    expect(await stock(item.id)).toBe(5);

    // ...and the (still quarantined) parcel cannot be re-issued, nor consumed
    const again = await post('whManager', '/inventory/custody/transfer', { custodyRecordIds: [rec.id], toCustodianUserId: w.m.staff!.user.id });
    expect(again.body.results[0]).toMatchObject({ ok: false, code: 'BATCH_NOT_ASSIGNABLE' });
  });

  it('an IN_TRANSIT parcel whose lot was quarantined cannot be accepted, but can be returned', async () => {
    const item = await makeItem(w, { currentStock: 2 });
    const batch = await makeBatch(w, item.id, { quantity: 2 });
    const rec = await makeCustody(w, item.id, { batchId: batch.id, location: 'IN_TRANSIT', custodianUserId: w.m.dentist!.user.id, pendingAcceptanceForUserId: w.m.dentist!.user.id, quantity: 2 });
    await api(w.m.manager!.token).patch(`/inventory/batches/${batch.id}/quarantine`).set(withSite(w)).send({ reason: 'suspect lot' });

    const accept = await post('dentist', '/inventory/custody/accept', { custodyRecordIds: [rec.id] });
    expect(accept.body.results[0]).toMatchObject({ ok: false, code: 'BATCH_NOT_ASSIGNABLE' });
    const ret = await post('dentist', '/inventory/custody/return', { custodyRecordIds: [rec.id], reason: 'quarantined lot' });
    expect(ret.body.results[0]).toMatchObject({ ok: true });
  });

  it('a recalled batch cannot be consumed or assigned from stock, and a recalled lot cannot be released', async () => {
    const item = await makeItem(w, { currentStock: 5 });
    const batch = await makeBatch(w, item.id, { quantity: 5, lotNo: 'RECALL-1' });
    const rec = await makeCustody(w, item.id, { batchId: batch.id, location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id });

    const reg = await api(w.m.manager!.token).post('/inventory/recall/register').set(withSite(w)).send({ batchId: batch.id, recallReference: 'FSN-2026-1', reason: 'manufacturer notice' });
    expect(reg.status).toBe(200);
    expect(reg.body.recalledBatchIds).toEqual([batch.id]);
    expect(reg.body.custodyEventsWritten).toBe(1);

    const blocked = await post('dentist', '/inventory/custody/consume', { custodyRecordIds: [rec.id] });
    expect(blocked.body.results[0]).toMatchObject({ ok: false, code: 'BATCH_NOT_ASSIGNABLE' });
    expect(await stock(item.id)).toBe(5);

    const assign = await post('whManager', '/inventory/custody/assign-from-stock', { itemId: item.id, quantity: 1, toCustodianUserId: w.m.staff!.user.id, batchId: batch.id });
    expect(assign.status).toBeGreaterThanOrEqual(400);

    const release = await api(w.m.manager!.token).patch(`/inventory/batches/${batch.id}/release`).set(withSite(w)).send({ reason: 'x' });
    expect(release.status).toBe(409);
    expect(release.body.code).toBe('INVENTORY_BATCH_NOT_QUARANTINED');
    const quarantine = await api(w.m.manager!.token).patch(`/inventory/batches/${batch.id}/quarantine`).set(withSite(w)).send({ reason: 'x' });
    expect(quarantine.status).toBe(409);
    expect(quarantine.body.code).toBe('INVENTORY_BATCH_ALREADY_RECALLED');

    // events: batch.recalled + status_changed(active→recalled); audit row for the recall
    const recalled = await outboxOf(w.org.id, 'batch.recalled');
    expect(recalled).toHaveLength(1);
    expect(recalled[0]!.payload).toMatchObject({ batchId: batch.id, itemId: item.id, recallReference: 'FSN-2026-1' });
    const changed = await outboxOf(w.org.id, 'batch.status_changed');
    expect(changed[0]!.payload).toMatchObject({ batchId: batch.id, previousStatus: 'active', status: 'recalled' });
    expect(await prisma.auditLog.count({ where: { organizationId: w.org.id, action: 'inventory_recall_registered' } })).toBe(1);
  });

  it('an expired batch cannot be consumed without inventory.expiry.override + a reason; an overriding manager is audited', async () => {
    const item = await makeItem(w, { currentStock: 5 });
    const batch = await makeBatch(w, item.id, { quantity: 5, expiryDate: new Date(Date.now() - 5 * 86_400_000) });
    const rec = await makeCustody(w, item.id, { batchId: batch.id, location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id });
    const denied = await post('dentist', '/inventory/custody/consume', { custodyRecordIds: [rec.id], overrideReason: 'please' });
    expect(denied.body.results[0]).toMatchObject({ ok: false, code: 'INVENTORY_BATCH_EXPIRED' });
    expect(await stock(item.id)).toBe(5);

    // the manager (override permission) takes custody and consumes with a reason
    const own = await makeCustody(w, item.id, { batchId: batch.id, location: 'PRACTITIONER', custodianUserId: w.m.manager!.user.id });
    const noReason = await post('manager', '/inventory/custody/consume', { custodyRecordIds: [own.id] });
    expect(noReason.body.results[0]).toMatchObject({ ok: false, code: 'INVENTORY_BATCH_EXPIRED' });
    const ok = await post('manager', '/inventory/custody/consume', { custodyRecordIds: [own.id], overrideReason: 'clinical emergency' });
    expect(ok.body.results[0].ok).toBe(true);
    expect(await stock(item.id)).toBe(4);
    const audit = await prisma.auditLog.findMany({ where: { organizationId: w.org.id, action: 'inventory_custody_override' } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ entityType: 'inventory_custody_record', entityId: own.id });
  });
});

describe('FEFO (as in NoraMedi)', () => {
  it('lists batches earliest-expiry first and recommends the earliest usable lot among the caller\'s own custody', async () => {
    const item = await makeItem(w, { currentStock: 30 });
    const late = await makeBatch(w, item.id, { lotNo: 'LATE', expiryDate: new Date(Date.now() + 300 * 86_400_000), quantity: 10 });
    const soon = await makeBatch(w, item.id, { lotNo: 'SOON', expiryDate: new Date(Date.now() + 30 * 86_400_000), quantity: 10 });
    const none = await makeBatch(w, item.id, { lotNo: 'NOEXP', expiryDate: null, quantity: 10 });
    const expired = await makeBatch(w, item.id, { lotNo: 'EXPIRED', expiryDate: new Date(Date.now() - 86_400_000), quantity: 10 });

    const list = await get('manager', `/inventory/items/${item.id}/batches`);
    expect(list.status).toBe(200);
    const order = list.body.map((b: { lotNo: string }) => b.lotNo);
    expect(order.indexOf('EXPIRED')).toBeLessThan(order.indexOf('SOON'));
    expect(order.indexOf('SOON')).toBeLessThan(order.indexOf('LATE'));
    expect(order[order.length - 1]).toBe('NOEXP');

    // the practitioner holds late + soon + expired parcels → the recommendation is SOON (expired is not usable)
    for (const b of [late, soon, expired]) await makeCustody(w, item.id, { batchId: b.id, location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id });
    const rec = await get('dentist', `/inventory/items/${item.id}/fefo-recommendation`);
    expect(rec.status).toBe(200);
    expect(rec.body.recommendation).toMatchObject({ batchId: soon.id, lotNo: 'SOON' });
    // someone who holds nothing gets no recommendation
    const empty = await get('dentist2', `/inventory/items/${item.id}/fefo-recommendation`);
    expect(empty.body.recommendation).toBeNull();
    void none;
  });
});
