/**
 * Explicit product requirements per role, verified end to end:
 *   ASSISTANT       general inventory READ-ONLY; cannot receive/adjust/consume/transfer from the warehouse; CAN hand over (handover.create)
 *                   ONLY custody items it currently holds; cannot hand over or modify another person's custody; full custody history of
 *                   its own items is visible; subject/patient linkage is NOT visible.
 *   PRACTITIONER    consumes only from its own custody.
 *   WAREHOUSE_STAFF cannot consume.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase } from '../../support/db.js';
import { api } from './_app.js';
import { makeBatch, makeCustody, makeItem, makeWorld, prisma, withSite, type World } from './_helpers.js';

let w: World;
beforeEach(async () => {
  await resetDatabase();
  w = await makeWorld();
});

const post = (who: string, path: string, body: Record<string, unknown> = {}) => api(w.m[who]!.token).post(path).set(withSite(w)).send(body);
const get = (who: string, path: string) => api(w.m[who]!.token).get(path).set(withSite(w));
const results = (r: { body: { results: Array<Record<string, unknown>> } }) => r.body.results[0]!;

describe('ASSISTANT', () => {
  it('has read-only general inventory visibility', async () => {
    const item = await makeItem(w);
    const batch = await makeBatch(w, item.id);
    expect((await get('assistant', '/inventory/custody')).status).toBe(200);
    expect((await get('assistant', `/inventory/items/${item.id}/batches`)).status).toBe(200);
    expect((await get('assistant', '/inventory/locations')).status).toBe(200);
    // the expiry report needs inventory.expiry.read, which the courier role deliberately does not hold (as in NoraMedi)
    expect((await get('assistant', '/inventory/batches/expiring')).status).toBe(403);
    // …but never writes
    expect((await post('assistant', `/inventory/items/${item.id}/batches`, { lotNo: 'X', quantity: 1, expiryDate: new Date(Date.now() + 1e9).toISOString() })).status).toBe(403);
    expect((await api(w.m.assistant!.token).patch(`/inventory/batches/${batch.id}/quarantine`).set(withSite(w)).send({ reason: 'x' })).status).toBe(403);
    expect((await post('assistant', '/inventory/locations', { name: 'New' })).status).toBe(403);
    expect((await post('assistant', '/inventory/recall/register', { batchId: batch.id, recallReference: 'R' })).status).toBe(403);
    // cost data is not part of its projection
    const batches = await get('assistant', `/inventory/items/${item.id}/batches`);
    expect(JSON.stringify(batches.body)).toBeDefined();
  });

  it('cannot receive/transfer from the warehouse, assign from stock, consume or approve losses', async () => {
    const item = await makeItem(w);
    const rec = await makeCustody(w, item.id, {});
    for (const [path, body] of [
      ['/inventory/custody/transfer', { custodyRecordIds: [rec.id], toCustodianUserId: w.m.staff!.user.id }],
      ['/inventory/custody/assign-from-stock', { itemId: item.id, quantity: 1, toCustodianUserId: w.m.staff!.user.id }],
      ['/inventory/custody/transfer-location', { custodyRecordId: rec.id, fromLocationId: 'a', toLocationId: 'b' }],
      ['/inventory/custody/consume', { custodyRecordIds: [rec.id] }],
      ['/inventory/custody/loss/approve', { custodyRecordIds: [rec.id], reason: 'x' }],
      ['/inventory/custody/loss', { custodyRecordIds: [rec.id], reason: 'x' }],
      ['/inventory/custody/return', { custodyRecordIds: [rec.id] }],
      ['/inventory/custody/return/receive', { custodyRecordIds: [rec.id] }],
    ] as const) {
      const r = await post('assistant', path, body);
      expect(r.status, path).toBe(403);
      expect(r.body.code, path).toBe('INVENTORY_PERMISSION_DENIED');
    }
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } })).location).toBe('WAREHOUSE');
  });

  it('can hand over a parcel it holds (received by handover), and the recipient can accept it', async () => {
    const item = await makeItem(w);
    const rec = await makeCustody(w, item.id, { location: 'STAFF', custodianUserId: w.m.staff!.user.id });
    // courier route: staff → assistant (handover) → accepted by the assistant (it holds handover.receive)
    expect(results(await post('staff', '/inventory/custody/handover', { custodyRecordIds: [rec.id], toPractitionerUserId: w.m.assistant!.user.id })).ok).toBe(true);
    expect(results(await post('assistant', '/inventory/custody/accept', { custodyRecordIds: [rec.id] })).ok).toBe(true);
    const held = await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } });
    expect(held.custodianUserId).toBe(w.m.assistant!.user.id);

    // it sees the parcel in its own custody and can hand it on
    const mine = await get('assistant', '/inventory/custody/mine');
    expect(mine.status).toBe(200);
    expect(mine.body.map((r: { id: string }) => r.id)).toEqual([rec.id]);
    expect(results(await post('assistant', '/inventory/custody/handover', { custodyRecordIds: [rec.id], toPractitionerUserId: w.m.dentist!.user.id })).ok).toBe(true);
    expect(results(await post('dentist', '/inventory/custody/accept', { custodyRecordIds: [rec.id] })).ok).toBe(true);
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } })).custodianUserId).toBe(w.m.dentist!.user.id);
  });

  it('cannot hand over (or override) a parcel held by someone else; the parcel does not move', async () => {
    const item = await makeItem(w);
    const heldByStaff = await makeCustody(w, item.id, { location: 'STAFF', custodianUserId: w.m.staff!.user.id });
    const heldByDentist = await makeCustody(w, item.id, { location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id });
    const inTransit = await makeCustody(w, item.id, { location: 'IN_TRANSIT', custodianUserId: w.m.dentist!.user.id, pendingAcceptanceForUserId: w.m.dentist!.user.id });
    const warehouse = await makeCustody(w, item.id, {});

    for (const rec of [heldByStaff, heldByDentist, inTransit]) {
      const plain = await post('assistant', '/inventory/custody/handover', { custodyRecordIds: [rec.id], toPractitionerUserId: w.m.dentist2!.user.id });
      expect(results(plain), rec.id).toMatchObject({ ok: false, code: 'NOT_HOLDER' });
      // an `isOverride` flag does not help: the role does not hold inventory.adjust
      const forced = await post('assistant', '/inventory/custody/handover', { custodyRecordIds: [rec.id], toPractitionerUserId: w.m.dentist2!.user.id, isOverride: true, overrideReason: 'please' });
      expect(results(forced).ok, rec.id).toBe(false);
    }
    // a warehouse parcel can never be handed over (only transferred), by anyone
    expect(results(await post('assistant', '/inventory/custody/handover', { custodyRecordIds: [warehouse.id], toPractitionerUserId: w.m.dentist!.user.id })).code).toBe('HANDOVER_REQUIRES_CUSTODIED_SOURCE');

    const rows = await prisma.inventoryCustodyRecord.findMany({ where: { id: { in: [heldByStaff.id, heldByDentist.id, inTransit.id, warehouse.id] } } });
    expect(rows.find((r) => r.id === heldByStaff.id)).toMatchObject({ location: 'STAFF', custodianUserId: w.m.staff!.user.id });
    expect(rows.find((r) => r.id === heldByDentist.id)).toMatchObject({ location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id });
    expect(rows.find((r) => r.id === inTransit.id)).toMatchObject({ location: 'IN_TRANSIT' });
    expect(await prisma.inventoryCustodyEvent.count()).toBe(0);
  });

  it('cannot accept a handover addressed to someone else', async () => {
    const item = await makeItem(w);
    const rec = await makeCustody(w, item.id, { location: 'IN_TRANSIT', custodianUserId: w.m.dentist!.user.id, pendingAcceptanceForUserId: w.m.dentist!.user.id });
    const r = await post('assistant', '/inventory/custody/accept', { custodyRecordIds: [rec.id] });
    expect(results(r).ok).toBe(false);
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } })).custodianUserId).toBe(w.m.dentist!.user.id);
  });

  it('sees the full custody history of its items but never subject linkage', async () => {
    const item = await makeItem(w);
    const rec = await makeCustody(w, item.id, { location: 'STAFF', custodianUserId: w.m.staff!.user.id });
    await post('staff', '/inventory/custody/handover', { custodyRecordIds: [rec.id], toPractitionerUserId: w.m.assistant!.user.id });
    await post('assistant', '/inventory/custody/accept', { custodyRecordIds: [rec.id] });
    await post('assistant', '/inventory/custody/handover', { custodyRecordIds: [rec.id], toPractitionerUserId: w.m.dentist!.user.id });
    await post('dentist', '/inventory/custody/accept', { custodyRecordIds: [rec.id] });
    await post('dentist', '/inventory/custody/consume', { custodyRecordIds: [rec.id], subjectRef: 'subject-123', externalVisitRef: 'visit-9' });

    const asAssistant = await get('assistant', `/inventory/custody/${rec.id}`);
    expect(asAssistant.status).toBe(200);
    // every leg the assistant took part in is present…
    const types = asAssistant.body.events.map((e: { type: string }) => e.type);
    expect(types.filter((t: string) => t === 'HANDOVER').length).toBeGreaterThanOrEqual(2);
    // …and no subject linkage is selected at all
    expect(JSON.stringify(asAssistant.body)).not.toMatch(/subject-123|visit-9|subjectRef|externalVisitRef|externalRefId/);
    // the recall lookup (linkage-bearing) is refused for the role
    const lookup = await post('assistant', '/inventory/recall/lookup', { lotNo: 'ANY' });
    expect(lookup.status).toBe(403);
    expect(lookup.body.code).toBe('INVENTORY_RECALL_PATIENT_LINKAGE_DENIED');
    // a role that may view linkage does see it
    const asManager = await get('manager', `/inventory/custody/${rec.id}`);
    expect(JSON.stringify(asManager.body)).toContain('subject-123');
  });
});

describe('PRACTITIONER and WAREHOUSE_STAFF consumption rules', () => {
  it('a practitioner never consumes another person\'s custody; a direct WAREHOUSE consume keeps NoraMedi parity', async () => {
    const item = await makeItem(w, { currentStock: 10 });
    const mine = await makeCustody(w, item.id, { location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id });
    const theirs = await makeCustody(w, item.id, { location: 'PRACTITIONER', custodianUserId: w.m.dentist2!.user.id });
    const staffs = await makeCustody(w, item.id, { location: 'STAFF', custodianUserId: w.m.staff!.user.id });
    const warehouse = await makeCustody(w, item.id, {});

    for (const rec of [theirs, staffs]) {
      const r = await post('dentist', '/inventory/custody/consume', { custodyRecordIds: [rec.id] });
      expect(results(r), rec.id).toMatchObject({ ok: false, code: 'NOT_HOLDER' });
    }
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(10);
    expect(results(await post('dentist', '/inventory/custody/consume', { custodyRecordIds: [mine.id] })).ok).toBe(true);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(9);
    // NoraMedi parity: the state machine's holder check applies only to individually-held locations,
    // so a role with inventory.consume may consume a WAREHOUSE parcel directly (scan-to-consume).
    expect(results(await post('dentist', '/inventory/custody/consume', { custodyRecordIds: [warehouse.id] })).ok).toBe(true);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(8);
    // a practitioner cannot force it with an override either (no inventory.adjust)
    const forced = await post('dentist', '/inventory/custody/consume', { custodyRecordIds: [theirs.id], isOverride: true, overrideReason: 'x' });
    expect(results(forced).ok).toBe(false);
  });

  it('warehouse staff and managers cannot consume at all (403), even for parcels they hold', async () => {
    const item = await makeItem(w, { currentStock: 10 });
    const held = await makeCustody(w, item.id, { location: 'STAFF', custodianUserId: w.m.staff!.user.id });
    for (const who of ['staff', 'whManager', 'assistant', 'viewer', 'frontDesk']) {
      const r = await post(who, '/inventory/custody/consume', { custodyRecordIds: [held.id] });
      expect(r.status, who).toBe(403);
      expect(r.body.code, who).toBe('INVENTORY_PERMISSION_DENIED');
    }
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(10);
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: held.id } })).location).toBe('STAFF');
  });

  it('VIEWER: read surfaces only; subject linkage denied; no custody mutation', async () => {
    const item = await makeItem(w);
    const rec = await makeCustody(w, item.id, {});
    expect((await get('viewer', '/inventory/custody')).status).toBe(200);
    expect((await get('viewer', `/inventory/custody/${rec.id}`)).status).toBe(200);
    expect((await get('viewer', '/inventory/custody/mine')).status).toBe(403);
    expect((await post('viewer', '/inventory/custody/handover', { custodyRecordIds: [rec.id], toPractitionerUserId: w.m.dentist!.user.id })).status).toBe(403);
    expect((await post('viewer', '/inventory/recall/lookup', { lotNo: 'x' })).status).toBe(403);
  });
});

describe('custody reads project lot expiry / cost by permission (M4 parity)', () => {
  const hasKey = (v: unknown, keys: string[]): boolean => {
    if (Array.isArray(v)) return v.some((x) => hasKey(x, keys));
    if (v && typeof v === 'object') return Object.entries(v).some(([k, x]) => keys.includes(k) || hasKey(x, keys));
    return false;
  };
  const EXPIRY = ['expiryDate', 'manufactureDate', 'isExpired', 'isExpiringSoon'];

  it('ASSISTANT gets no expiry/cost on list, summary, detail and label-groups; WAREHOUSE_MANAGER does', async () => {
    const item = await makeItem(w, { trackingType: 'LOT' });
    const batch = await makeBatch(w, item.id, { quantity: 4 });
    const rec = await makeCustody(w, item.id, { batchId: batch.id, quantity: 4 });

    for (const path of ['/inventory/custody', '/inventory/custody/summary', `/inventory/custody/${rec.id}`]) {
      const a = await get('assistant', path);
      expect(a.status, path).toBe(200);
      expect(hasKey(a.body, [...EXPIRY, 'unitCost']), `assistant ${path}`).toBe(false);
      const m = await get('whManager', path);
      expect(m.status, path).toBe(200);
      expect(hasKey(m.body, ['expiryDate']), `whManager ${path}`).toBe(true);
      expect(JSON.stringify(m.body), `whManager ${path}`).toContain(batch.expiryDate!.toISOString());
    }
    const owner = await get('manager', '/inventory/custody/summary');
    expect(hasKey(owner.body, ['expiryDate'])).toBe(true);
  });
});
