/**
 * Lots/batches (receive, replay, expiry reports), recall lookup/impact, loss approval, storage locations and label PDFs.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase } from '../../support/db.js';
import { createMember, createOrganization, createSite } from '../../support/factories.js';
import { api } from './_app.js';
import { linkIntegration, makeBatch, makeCustody, makeItem, makeWorld, outboxOf, prisma, withSite, type World } from './_helpers.js';

let w: World;
beforeEach(async () => {
  await resetDatabase();
  w = await makeWorld();
  await linkIntegration(w.org.id);
});

const post = (who: string, path: string, body: Record<string, unknown> = {}) => api(w.m[who]!.token).post(path).set(withSite(w)).send(body);
const patch = (who: string, path: string, body: Record<string, unknown> = {}) => api(w.m[who]!.token).patch(path).set(withSite(w)).send(body);
const get = (who: string, path: string) => api(w.m[who]!.token).get(path).set(withSite(w));
const future = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const stock = async (itemId: string) => (await prisma.inventoryItem.findUniqueOrThrow({ where: { id: itemId } })).currentStock;

describe('batch receipt', () => {
  it('receives a lot: batch + ledger row + stock increment + stock.movement.recorded, atomically', async () => {
    const item = await makeItem(w, { currentStock: 2, trackingType: 'LOT', unitCost: null });
    const r = await post('manager', `/inventory/items/${item.id}/batches`, { lotNo: 'L-100', expiryDate: future(200), quantity: 8, unitCost: 3 });
    expect(r.status).toBe(201);
    expect(r.body.replayed).toBe(false);
    expect(r.body.newStock).toBe(10);
    expect(await stock(item.id)).toBe(10);
    const tx = await prisma.inventoryTransaction.findMany({ where: { siteId: w.siteId } });
    expect(tx).toHaveLength(1);
    expect(tx[0]).toMatchObject({ type: 'in', quantity: 8, batchId: r.body.batch.id, reason: 'purchase' });
    const ev = await outboxOf(w.org.id, 'stock.movement.recorded');
    expect(ev).toHaveLength(1);
    expect(ev[0]!.payload).toMatchObject({ movementId: tx[0]!.id, itemId: item.id, type: 'in', quantity: 8 });
  });

  it('enforces lot/serial data per tracking type and rejects a duplicate serial', async () => {
    const lotItem = await makeItem(w, { trackingType: 'LOT' });
    const noLot = await post('manager', `/inventory/items/${lotItem.id}/batches`, { quantity: 1 });
    expect(noLot.status).toBe(400);
    expect(noLot.body.code).toBe('INVENTORY_BATCH_LOT_DATA_REQUIRED');

    const serialItem = await makeItem(w, { trackingType: 'SERIALIZED' });
    const noSerial = await post('manager', `/inventory/items/${serialItem.id}/batches`, { quantity: 1, expiryDate: future(10) });
    expect(noSerial.status).toBe(400);
    const ok = await post('manager', `/inventory/items/${serialItem.id}/batches`, { serialNo: 'S-1', quantity: 1 });
    expect(ok.status).toBe(201);
    const dup = await post('manager', `/inventory/items/${serialItem.id}/batches`, { serialNo: 'S-1', quantity: 1 });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('INVENTORY_BATCH_DUPLICATE_SERIAL');
    const wrongQty = await post('manager', `/inventory/items/${serialItem.id}/batches`, { serialNo: 'S-2', quantity: 2 });
    expect(wrongQty.status).toBe(400);
  });

  it('requestId: replay answers 200 with the same receipt and no second effect; parallel duplicates collapse; a different payload conflicts', async () => {
    const item = await makeItem(w, { currentStock: 0, trackingType: 'LOT' });
    const body = { lotNo: 'L-RQ', expiryDate: future(100), quantity: 5, requestId: 'rcpt-request-01' };
    const first = await post('manager', `/inventory/items/${item.id}/batches`, body);
    expect(first.status).toBe(201);
    const second = await post('manager', `/inventory/items/${item.id}/batches`, body);
    expect(second.status).toBe(200);
    expect(second.body.replayed).toBe(true);
    expect(second.body.batch.id).toBe(first.body.batch.id);

    const burst = await Promise.all([1, 2, 3, 4].map(() => post('manager', `/inventory/items/${item.id}/batches`, { ...body, requestId: 'rcpt-request-02', lotNo: 'L-RQ2' })));
    expect(burst.every((r) => r.status === 200 || r.status === 201)).toBe(true);
    expect(burst.filter((r) => r.status === 201)).toHaveLength(1);
    expect(new Set(burst.map((r) => r.body.batch.id)).size).toBe(1);

    expect(await stock(item.id)).toBe(10); // 5 + 5, never 25
    expect(await prisma.inventoryBatch.count({ where: { siteId: w.siteId } })).toBe(2);
    expect(await prisma.inventoryTransaction.count({ where: { siteId: w.siteId } })).toBe(2);
    expect(await outboxOf(w.org.id, 'stock.movement.recorded')).toHaveLength(2);

    const conflict = await post('manager', `/inventory/items/${item.id}/batches`, { ...body, quantity: 6 });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('INVENTORY_REQUEST_ID_CONFLICT');
    expect(await stock(item.id)).toBe(10);
  });

  it('an inactive product cannot receive new stock', async () => {
    const item = await makeItem(w, { isActive: false });
    const r = await post('manager', `/inventory/items/${item.id}/batches`, { quantity: 1 });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('INVENTORY_ITEM_INACTIVE');
  });

  it('expiring / expired reports and search; organization scope aggregates only readable sites', async () => {
    const item = await makeItem(w, { trackingType: 'LOT' });
    await makeBatch(w, item.id, { lotNo: 'SOON', expiryDate: new Date(Date.now() + 10 * 86_400_000) });
    await makeBatch(w, item.id, { lotNo: 'LATE', expiryDate: new Date(Date.now() + 500 * 86_400_000) });
    await makeBatch(w, item.id, { lotNo: 'GONE', expiryDate: new Date(Date.now() - 86_400_000) });

    const soon = await get('manager', '/inventory/batches/expiring?withinDays=30');
    expect(soon.body.batches.map((b: { lotNo: string }) => b.lotNo)).toEqual(['SOON']);
    const expired = await get('manager', '/inventory/batches/expired');
    expect(expired.body.batches.map((b: { lotNo: string }) => b.lotNo)).toEqual(['GONE']);
    const search = await get('manager', '/inventory/batches/search?search=LAT');
    expect(search.body.batches.map((b: { lotNo: string }) => b.lotNo)).toEqual(['LATE']);

    // organization-wide: a second site the caller can read is included; a site they cannot is not
    const site2 = await createSite(w.org.id, 'S2');
    const site3 = await createSite(w.org.id, 'S3');
    const owner = await createMember(w.org.id, { role: 'OWNER' });
    const item2 = await makeItem({ org: w.org, site: site2 }, { trackingType: 'LOT' });
    await makeBatch({ site: site2 }, item2.id, { lotNo: 'S2-SOON', expiryDate: new Date(Date.now() + 5 * 86_400_000) });
    const item3 = await makeItem({ org: w.org, site: site3 }, { trackingType: 'LOT' });
    await makeBatch({ site: site3 }, item3.id, { lotNo: 'S3-SOON', expiryDate: new Date(Date.now() + 5 * 86_400_000) });
    const limited = await createMember(w.org.id, { role: 'SITE_MANAGER', sites: [{ siteId: w.siteId }, { siteId: site2.id }] });
    const agg = await api(limited.token).get('/inventory/batches/expiring?withinDays=30&scope=organization');
    expect(agg.status).toBe(200);
    expect(agg.body.batches.map((b: { lotNo: string }) => b.lotNo).sort()).toEqual(['S2-SOON', 'SOON']);
    const all = await api(owner.token).get('/inventory/batches/expiring?withinDays=30&scope=organization').set('x-organization-id', w.org.id);
    expect(all.body.batches.map((b: { lotNo: string }) => b.lotNo).sort()).toEqual(['S2-SOON', 'S3-SOON', 'SOON']);
  });
});

describe('recall lookup and impact', () => {
  it('lookup returns opaque linkage to roles that may view it, nothing to others', async () => {
    const item = await makeItem(w, { trackingType: 'LOT', currentStock: 5 });
    const batch = await makeBatch(w, item.id, { lotNo: 'IMPLANT-7', quantity: 5 });
    const rec = await makeCustody(w, item.id, { batchId: batch.id, location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id, quantity: 2 });
    await post('dentist', '/inventory/custody/consume', { custodyRecordIds: [rec.id], subjectRef: 'patient-token-A', externalSource: 'noramedi', externalRefType: 'treatment_procedure', externalRefId: 'proc-1', externalVisitRef: 'visit-1' });
    // a consume without any linkage is not an "affected subject" row
    const rec2 = await makeCustody(w, item.id, { batchId: batch.id, location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id });
    await post('dentist', '/inventory/custody/consume', { custodyRecordIds: [rec2.id] });

    const r = await post('manager', '/inventory/recall/lookup', { lotNo: 'IMPLANT-7' });
    expect(r.status).toBe(200);
    expect(r.body.batches).toHaveLength(1);
    expect(r.body.affectedSubjects).toHaveLength(1);
    expect(r.body.affectedSubjects[0]).toMatchObject({ subjectRef: 'patient-token-A', externalSource: 'noramedi', externalRefId: 'proc-1', externalVisitRef: 'visit-1', quantity: 2, lotNo: 'IMPLANT-7' });
    expect(r.body.withheldSubjectLinkageCount).toBe(0);
    expect((await post('dentist', '/inventory/recall/lookup', { lotNo: 'IMPLANT-7' })).status).toBe(200);
    for (const who of ['whManager', 'staff', 'assistant', 'viewer']) {
      const denied = await post(who, '/inventory/recall/lookup', { lotNo: 'IMPLANT-7' });
      expect(denied.status, who).toBe(403);
      expect(denied.body.code, who).toBe('INVENTORY_RECALL_PATIENT_LINKAGE_DENIED');
    }
    expect((await post('manager', '/inventory/recall/lookup', {})).status).toBe(400);
  });

  it('register recall writes RECALL custody events for every active parcel, audits, and impact reports quantities', async () => {
    const item = await makeItem(w, { trackingType: 'LOT', currentStock: 9 });
    const batch = await makeBatch(w, item.id, { lotNo: 'R-LOT', quantity: 9, receivedQuantity: 12 });
    const held = await makeCustody(w, item.id, { batchId: batch.id, location: 'STAFF', custodianUserId: w.m.staff!.user.id, quantity: 4 });
    const wh = await makeCustody(w, item.id, { batchId: batch.id, quantity: 3 });
    const used = await makeCustody(w, item.id, { batchId: batch.id, location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id, quantity: 2 });
    await post('dentist', '/inventory/custody/consume', { custodyRecordIds: [used.id] });

    const reg = await post('manager', '/inventory/recall/register', { itemId: item.id, lotNo: 'R-LOT', recallReference: 'REF-9', reason: 'contamination' });
    expect(reg.status).toBe(200);
    expect(reg.body.custodyEventsWritten).toBe(2); // held + warehouse parcel; the consumed one is no longer active
    const events = await prisma.inventoryCustodyEvent.findMany({ where: { type: 'RECALL' } });
    expect(events.map((e) => e.custodyRecordId).sort()).toEqual([held.id, wh.id].sort());
    // parcels did not move
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: held.id } })).location).toBe('STAFF');
    const b = await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batch.id } });
    expect(b).toMatchObject({ status: 'recalled', recallReference: 'REF-9' });
    expect(b.recalledAt).not.toBeNull();

    const impact = await get('manager', `/inventory/recall/${batch.id}/impact`);
    expect(impact.status).toBe(200);
    expect(impact.body).toMatchObject({ status: 'recalled', consumedQuantity: 2, inCirculationQuantity: 7, remainingQuantity: 7 });
    expect((await get('staff', `/inventory/recall/${batch.id}/impact`)).status).toBe(403);
    expect((await post('manager', '/inventory/recall/register', { batchId: batch.id })).status).toBe(400);
  });
});

describe('loss / damage approval', () => {
  it('staff report (no stock effect) → manager approval writes the wastage ledger row, decrements stock, audits, announces', async () => {
    const item = await makeItem(w, { currentStock: 6 });
    const batch = await makeBatch(w, item.id, { quantity: 6 });
    const rec = await makeCustody(w, item.id, { batchId: batch.id, location: 'STAFF', custodianUserId: w.m.staff!.user.id, quantity: 2 });

    const noReason = await post('staff', '/inventory/custody/loss', { custodyRecordIds: [rec.id] });
    expect(noReason.status).toBe(400);
    const report = await post('staff', '/inventory/custody/loss', { custodyRecordIds: [rec.id], reason: 'dropped', type: 'DAMAGED' });
    expect(report.body.results[0].ok).toBe(true);
    expect(await stock(item.id)).toBe(6);
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } })).location).toBe('DAMAGED');

    expect((await post('staff', '/inventory/custody/loss/approve', { custodyRecordIds: [rec.id], reason: 'ok' })).status).toBe(403);
    const approve = await post('whManager', '/inventory/custody/loss/approve', { custodyRecordIds: [rec.id], reason: 'confirmed damaged' });
    expect(approve.status).toBe(200);
    expect(approve.body.results[0].ok).toBe(true);
    expect(await stock(item.id)).toBe(4);
    expect((await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batch.id } })).quantity).toBe(4);
    const tx = await prisma.inventoryTransaction.findMany({ where: { siteId: w.siteId } });
    expect(tx).toHaveLength(1);
    expect(tx[0]).toMatchObject({ type: 'out', reason: 'wastage', quantity: 2 });
    expect((await outboxOf(w.org.id, 'stock.movement.recorded')).map((e) => e.aggregateId)).toEqual([tx[0]!.id]);
    expect(await prisma.auditLog.count({ where: { organizationId: w.org.id, action: 'inventory_custody_override' } })).toBe(1);

    // approving again (or something that is not a loss report) writes nothing more
    const again = await post('whManager', '/inventory/custody/loss/approve', { custodyRecordIds: [rec.id], reason: 'again' });
    expect(again.body.results[0].ok).toBe(false);
    expect(await stock(item.id)).toBe(4);
    const notLoss = await makeCustody(w, item.id, {});
    const nl = await post('whManager', '/inventory/custody/loss/approve', { custodyRecordIds: [notLoss.id], reason: 'x' });
    expect(nl.body.results[0]).toMatchObject({ ok: false, code: 'NOT_A_LOSS_REPORT' });
  });
});

describe('storage locations', () => {
  it('self-heals a default location, creates, renames, deactivates and swaps the default; every admin action is audited', async () => {
    const list0 = await get('staff', '/inventory/locations');
    expect(list0.status).toBe(200);
    expect(list0.body).toHaveLength(1);
    expect(list0.body[0]).toMatchObject({ isDefault: true, isActive: true });

    const created = await post('whManager', '/inventory/locations', { name: 'Cold Room' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'Cold Room', isDefault: false });
    const dup = await post('whManager', '/inventory/locations', { name: '  cold ROOM ' });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('LOCATION_NAME_DUPLICATE');
    expect((await post('whManager', '/inventory/locations', { name: '   ' })).body.code).toBe('LOCATION_NAME_REQUIRED');

    const renamed = await patch('whManager', `/inventory/locations/${created.body.id}`, { name: 'Cold Store' });
    expect(renamed.body.name).toBe('Cold Store');
    const defaultId = list0.body[0].id;
    const cantDeactivate = await patch('whManager', `/inventory/locations/${defaultId}`, { isActive: false });
    expect(cantDeactivate.status).toBe(409);
    expect(cantDeactivate.body.code).toBe('LOCATION_CANNOT_DEACTIVATE_DEFAULT');

    const swap = await post('whManager', `/inventory/locations/${created.body.id}/default`);
    expect(swap.status).toBe(200);
    expect(swap.body.isDefault).toBe(true);
    const defaults = await prisma.inventoryLocation.findMany({ where: { siteId: w.siteId, isDefault: true } });
    expect(defaults.map((d) => d.id)).toEqual([created.body.id]);
    const off = await patch('whManager', `/inventory/locations/${defaultId}`, { isActive: false });
    expect(off.status).toBe(200);
    expect((await get('staff', '/inventory/locations')).body.map((l: { id: string }) => l.id)).toEqual([created.body.id]);
    expect((await get('staff', '/inventory/locations?includeInactive=true')).body).toHaveLength(2);

    // an inactive location cannot receive a transfer
    const item = await makeItem(w);
    const rec = await makeCustody(w, item.id, { physicalLocationId: created.body.id });
    const toInactive = await post('whManager', '/inventory/custody/transfer-location', { custodyRecordId: rec.id, fromLocationId: created.body.id, toLocationId: defaultId });
    expect(toInactive.status).toBe(409);
    expect(toInactive.body.code).toBe('LOCATION_TRANSFER_DESTINATION_INACTIVE');

    const actions = (await prisma.auditLog.findMany({ where: { organizationId: w.org.id, entityType: 'inventory_location' }, orderBy: { createdAt: 'asc' } })).map((a) => a.action);
    expect(actions).toEqual(['inventory_location_created', 'inventory_location_updated', 'inventory_location_default_changed', 'inventory_location_deactivated']);
  });

  it('only location.manage roles may write; read roles may list', async () => {
    for (const who of ['staff', 'dentist', 'assistant', 'viewer', 'frontDesk']) {
      const r = await post(who, '/inventory/locations', { name: `X-${who}` });
      expect(r.status, who).toBe(403);
    }
    for (const who of ['staff', 'dentist', 'assistant', 'viewer']) expect((await get(who, '/inventory/locations')).status, who).toBe(200);
    expect((await get('frontDesk', '/inventory/locations')).status).toBe(403);
    expect((await post('manager', '/inventory/locations', { name: 'Manager shelf' })).status).toBe(201);
  });

  it('LOCATION_TRANSFER moves a whole parcel between shelves without touching custody state or stock', async () => {
    const a = await prisma.inventoryLocation.create({ data: { siteId: w.siteId, name: 'A', normalizedName: 'a' } });
    const b = await prisma.inventoryLocation.create({ data: { siteId: w.siteId, name: 'B', normalizedName: 'b' } });
    const item = await makeItem(w, { currentStock: 4 });
    const rec = await makeCustody(w, item.id, { quantity: 4, physicalLocationId: a.id });
    const r = await post('whManager', '/inventory/custody/transfer-location', { custodyRecordId: rec.id, fromLocationId: a.id, toLocationId: b.id });
    expect(r.status).toBe(200);
    const row = await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } });
    expect(row).toMatchObject({ location: 'WAREHOUSE', physicalLocationId: b.id, quantity: 4 });
    expect((await prisma.inventoryCustodyEvent.findFirstOrThrow({ where: { custodyRecordId: rec.id } })).type).toBe('LOCATION_TRANSFER');
    expect(await stock(item.id)).toBe(4);
    // wrong "from" is refused
    const stale = await post('whManager', '/inventory/custody/transfer-location', { custodyRecordId: rec.id, fromLocationId: a.id, toLocationId: b.id });
    expect(stale.status).toBeGreaterThanOrEqual(400);
    const same = await post('whManager', '/inventory/custody/transfer-location', { custodyRecordId: rec.id, fromLocationId: b.id, toLocationId: b.id });
    expect(same.body.code).toBe('LOCATION_TRANSFER_SAME_LOCATION');
  });
});

describe('labels and read models', () => {
  it('prints a PDF label sheet (norastock brand, audited) for records the caller can see; foreign ids are not printed', async () => {
    const item = await makeItem(w);
    const rec = await makeCustody(w, item.id, { quantity: 1 });
    const foreignOrg = await createOrganization();
    const foreignSite = await createSite(foreignOrg.id);
    const foreignItem = await makeItem({ org: foreignOrg, site: foreignSite });
    const foreignRec = await makeCustody({ site: foreignSite }, foreignItem.id, {});

    const res = await api(w.m.whManager!.token).post('/inventory/custody/labels').set(withSite(w)).send({ custodyRecordIds: [rec.id] }).buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.headers['content-disposition']).toContain('norastock-inventory-labels.pdf');
    expect(res.headers['x-norastock-label-count']).toBe('1');
    expect((res.body as Buffer).subarray(0, 4).toString()).toBe('%PDF');
    const audit = await prisma.auditLog.findMany({ where: { organizationId: w.org.id, action: 'inventory_custody_labels_generated' } });
    expect(audit).toHaveLength(1);

    const foreign = await post('whManager', '/inventory/custody/labels', { custodyRecordIds: [foreignRec.id] });
    expect(foreign.status).toBe(404);
    expect(await prisma.auditLog.count({ where: { action: 'inventory_custody_labels_generated' } })).toBe(1);
  });

  it('board, summary, mine and analytics reads are site-scoped and permission-gated', async () => {
    const item = await makeItem(w, { currentStock: 8 });
    await makeCustody(w, item.id, { quantity: 3 });
    await makeCustody(w, item.id, { location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id, quantity: 2 });
    const summary = await get('whManager', '/inventory/custody/summary');
    expect(summary.status).toBe(200);
    expect(JSON.stringify(summary.body)).not.toMatch(/unitCost|subjectRef/);
    const mine = await get('dentist', '/inventory/custody/mine');
    expect(mine.body).toHaveLength(1);
    expect((await get('whManager', '/inventory/custody/analytics/composition')).status).toBe(200);
    expect((await get('whManager', '/inventory/custody/analytics/custodians')).status).toBe(200);
    expect((await get('staff', '/inventory/custody/analytics/composition')).status).toBe(403);
    // (custody:list) never exposes cost
    const board = await get('whManager', '/inventory/custody');
    expect(JSON.stringify(board.body)).not.toMatch(/unitCost/);
  });
});
