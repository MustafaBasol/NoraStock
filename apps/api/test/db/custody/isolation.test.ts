/**
 * Tenant / site isolation, role gating and module entitlement for every mutating custody, batch, recall and location route.
 * A foreign id (other site, other organization) must behave exactly like an unknown id: no data, no mutation.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase } from '../../support/db.js';
import { createMember, createOrganization, createSite } from '../../support/factories.js';
import { api } from './_app.js';
import { makeBatch, makeCustody, makeItem, makeWorld, prisma, withSite, type World } from './_helpers.js';

let w: World;
let site2: { id: string };
let other: World; // a completely separate organization

beforeEach(async () => {
  await resetDatabase();
  w = await makeWorld();
  site2 = await createSite(w.org.id, 'Second site');
  other = await makeWorld();
});

const call = (token: string, siteId: string, method: 'get' | 'post' | 'patch', path: string, body?: Record<string, unknown>) => {
  const r = api(token)[method](path).set({ 'x-site-id': siteId });
  return body ? r.send(body) : r;
};

describe('cross-site (same organization) and cross-tenant ids behave like unknown ids', () => {
  it('custody mutations on a foreign parcel → ok:false CUSTODY_RECORD_NOT_FOUND, nothing changes', async () => {
    const foreignItem = await makeItem(other);
    const foreign = await makeCustody(other, foreignItem.id, { location: 'PRACTITIONER', custodianUserId: other.m.dentist!.user.id });
    const sibling = await makeItem({ org: w.org, site: site2 }, { currentStock: 5 });
    const siblingRec = await makeCustody({ site: site2 }, sibling.id, { location: 'PRACTITIONER', custodianUserId: w.m.dentist!.user.id });

    for (const rec of [foreign, siblingRec]) {
      for (const [who, path, body] of [
        ['whManager', '/inventory/custody/transfer', { toCustodianUserId: w.m.staff!.user.id }],
        ['dentist', '/inventory/custody/consume', {}],
        ['dentist', '/inventory/custody/return', {}],
        ['staff', '/inventory/custody/handover', { toPractitionerUserId: w.m.dentist!.user.id }],
        ['dentist', '/inventory/custody/accept', {}],
        ['staff', '/inventory/custody/loss', { reason: 'x' }],
        ['manager', '/inventory/custody/loss/approve', { reason: 'x' }],
      ] as const) {
        const r = await call(w.m[who]!.token, w.siteId, 'post', path, { custodyRecordIds: [rec.id], ...body });
        expect(r.status, `${path} ${rec.id}`).toBe(207);
        expect(r.body.results[0]).toMatchObject({ ok: false, code: 'CUSTODY_RECORD_NOT_FOUND' });
      }
    }
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: siblingRec.id } })).location).toBe('PRACTITIONER');
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: sibling.id } })).currentStock).toBe(5);
    expect(await prisma.inventoryCustodyEvent.count()).toBe(0);
    expect(await prisma.inventoryTransaction.count()).toBe(0);
  });

  it('custody reads of a foreign parcel → 404; lists never include foreign rows', async () => {
    const foreignItem = await makeItem(other);
    const foreign = await makeCustody(other, foreignItem.id, {});
    const siblingItem = await makeItem({ org: w.org, site: site2 });
    const siblingRec = await makeCustody({ site: site2 }, siblingItem.id, {});
    const own = await makeCustody(w, (await makeItem(w)).id, {});
    for (const id of [foreign.id, siblingRec.id]) {
      expect((await call(w.m.manager!.token, w.siteId, 'get', `/inventory/custody/${id}`)).status).toBe(404);
    }
    const list = await call(w.m.manager!.token, w.siteId, 'get', '/inventory/custody');
    expect(list.status).toBe(200);
    expect(list.body.map((r: { id: string }) => r.id)).toEqual([own.id]);
  });

  it('assign-from-stock / transfer-location with foreign item or location ids → 404, nothing created', async () => {
    const foreignItem = await makeItem(other, { currentStock: 9 });
    const siblingItem = await makeItem({ org: w.org, site: site2 }, { currentStock: 9 });
    for (const itemId of [foreignItem.id, siblingItem.id]) {
      const r = await call(w.m.whManager!.token, w.siteId, 'post', '/inventory/custody/assign-from-stock', { itemId, quantity: 1, toCustodianUserId: w.m.staff!.user.id });
      expect(r.status).toBe(404);
      expect(r.body.code).toBe('ITEM_NOT_FOUND');
    }
    const locHere = await prisma.inventoryLocation.create({ data: { siteId: w.siteId, name: 'Here', normalizedName: 'here' } });
    const locOther = await prisma.inventoryLocation.create({ data: { siteId: site2.id, name: 'There', normalizedName: 'there' } });
    const item = await makeItem(w);
    const rec = await makeCustody(w, item.id, { physicalLocationId: locHere.id });
    const tl = await call(w.m.whManager!.token, w.siteId, 'post', '/inventory/custody/transfer-location', { custodyRecordId: rec.id, fromLocationId: locHere.id, toLocationId: locOther.id });
    expect(tl.status).toBe(404);
    expect(tl.body.code).toBe('LOCATION_TRANSFER_DESTINATION_NOT_FOUND');
    expect(await prisma.inventoryCustodyRecord.count({ where: { siteId: w.siteId } })).toBe(1);
    expect(await prisma.inventoryCustodyEvent.count()).toBe(0);
  });

  it('a custodian from another site or another organization cannot be assigned custody', async () => {
    const item = await makeItem(w);
    const rec = await makeCustody(w, item.id, {});
    const siteTwoOnly = await createMember(w.org.id, { role: 'WAREHOUSE_STAFF', sites: [{ siteId: site2.id }] });
    for (const target of [siteTwoOnly.user.id, other.m.staff!.user.id]) {
      const r = await call(w.m.whManager!.token, w.siteId, 'post', '/inventory/custody/transfer', { custodyRecordIds: [rec.id], toCustodianUserId: target });
      expect(r.body.results[0]).toMatchObject({ ok: false, code: 'INVENTORY_CUSTODIAN_NOT_IN_CLINIC' });
      const a = await call(w.m.whManager!.token, w.siteId, 'post', '/inventory/custody/assign-from-stock', { itemId: item.id, quantity: 1, toCustodianUserId: target });
      expect(a.status).toBe(400);
      expect(a.body.code).toBe('INVENTORY_CUSTODIAN_NOT_IN_CLINIC');
    }
    expect((await prisma.inventoryCustodyRecord.findUniqueOrThrow({ where: { id: rec.id } })).location).toBe('WAREHOUSE');
    expect(await prisma.inventoryCustodyRecord.count({ where: { siteId: w.siteId } })).toBe(1);
  });

  it('quarantine / release / recall of a foreign batch → 404 / no match, nothing changes', async () => {
    const foreignItem = await makeItem(other);
    const foreignBatch = await makeBatch(other, foreignItem.id, { lotNo: 'FOREIGN-LOT' });
    const siblingItem = await makeItem({ org: w.org, site: site2 });
    const siblingBatch = await makeBatch({ site: site2 }, siblingItem.id, { lotNo: 'SIBLING-LOT' });
    for (const b of [foreignBatch, siblingBatch]) {
      expect((await call(w.m.manager!.token, w.siteId, 'patch', `/inventory/batches/${b.id}/quarantine`, { reason: 'x' })).status).toBe(404);
      expect((await call(w.m.manager!.token, w.siteId, 'patch', `/inventory/batches/${b.id}/release`, { reason: 'x' })).status).toBe(404);
      const rec = await call(w.m.manager!.token, w.siteId, 'post', '/inventory/recall/register', { batchId: b.id, recallReference: 'R-1' });
      expect(rec.status).toBe(404);
      expect((await call(w.m.manager!.token, w.siteId, 'get', `/inventory/recall/${b.id}/impact`)).status).toBe(404);
    }
    const byLot = await call(w.m.manager!.token, w.siteId, 'post', '/inventory/recall/lookup', { lotNo: 'FOREIGN-LOT' });
    expect(byLot.body.batches).toEqual([]);
    const bySiblingLot = await call(w.m.manager!.token, w.siteId, 'post', '/inventory/recall/lookup', { lotNo: 'SIBLING-LOT' });
    expect(bySiblingLot.body.batches).toEqual([]);
    expect((await prisma.inventoryBatch.findMany({ where: { id: { in: [foreignBatch.id, siblingBatch.id] } } })).every((b) => b.status === 'active')).toBe(true);
  });

  it('receiving a batch with a supplier from another site → 404 SUPPLIER_NOT_FOUND, no batch, no ledger row, no stock change', async () => {
    const item = await makeItem(w, { currentStock: 1 });
    const foreignSupplier = await prisma.supplier.create({ data: { siteId: site2.id, name: 'Foreign supplier' } });
    const r = await call(w.m.manager!.token, w.siteId, 'post', `/inventory/items/${item.id}/batches`, { lotNo: 'L1', quantity: 5, supplierId: foreignSupplier.id });
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('SUPPLIER_NOT_FOUND');
    expect(await prisma.inventoryBatch.count({ where: { siteId: w.siteId } })).toBe(0);
    expect(await prisma.inventoryTransaction.count()).toBe(0);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).currentStock).toBe(1);
  });

  it('locations: a foreign location id on PATCH / set-default → 404; listing shows only the site\'s own locations', async () => {
    const foreignLoc = await prisma.inventoryLocation.create({ data: { siteId: site2.id, name: 'Foreign', normalizedName: 'foreign' } });
    const p = await call(w.m.manager!.token, w.siteId, 'patch', `/inventory/locations/${foreignLoc.id}`, { name: 'Hijack' });
    expect(p.status).toBe(404);
    const d = await call(w.m.manager!.token, w.siteId, 'post', `/inventory/locations/${foreignLoc.id}/default`);
    expect(d.status).toBe(404);
    expect((await prisma.inventoryLocation.findUniqueOrThrow({ where: { id: foreignLoc.id } })).name).toBe('Foreign');
    const list = await call(w.m.manager!.token, w.siteId, 'get', '/inventory/locations?includeInactive=true');
    expect(list.body.map((l: { siteId: string }) => l.siteId).every((s: string) => s === w.siteId)).toBe(true);
  });

  it('a member of site 1 cannot address site 2 at all (403 SITE_ACCESS_DENIED), nor another organization\'s site', async () => {
    const r2 = await call(w.m.staff!.token, site2.id, 'get', '/inventory/custody');
    expect(r2.status).toBe(403);
    expect(r2.body.code).toBe('SITE_ACCESS_DENIED');
    const rOther = await call(w.m.manager!.token, other.siteId, 'get', '/inventory/custody');
    expect(rOther.status).toBe(403);
    expect(rOther.body.code).toBe('SITE_ACCESS_DENIED');
  });

  it('assigned-to-me is re-verified per site: a record at a site the caller lost access to is dropped, not leaked', async () => {
    const stray = await makeCustody({ site: site2 }, (await makeItem({ org: w.org, site: site2 })).id, { location: 'STAFF', custodianUserId: w.m.staff!.user.id });
    const mine = await makeCustody(w, (await makeItem(w)).id, { location: 'STAFF', custodianUserId: w.m.staff!.user.id });
    const list = await api(w.m.staff!.token).get('/inventory/custody/assigned-to-me');
    expect(list.status).toBe(200);
    expect(list.body.map((r: { id: string }) => r.id)).toEqual([mine.id]);
    expect((await api(w.m.staff!.token).get(`/inventory/custody/assigned-to-me/${stray.id}`)).status).toBe(403);
    expect((await api(w.m.staff!.token).get(`/inventory/custody/assigned-to-me/${mine.id}`)).status).toBe(200);
    // not the holder → 404, same as unknown
    expect((await api(w.m.staff2!.token).get(`/inventory/custody/assigned-to-me/${mine.id}`)).status).toBe(404);
  });
});

describe('role gating and module entitlement', () => {
  const MUTATIONS: Array<[string, string, string[]]> = [
    // [path, body-less description, roles that must be refused]
    ['/inventory/custody/transfer', 'transfer', ['assistant', 'dentist', 'frontDesk', 'viewer']],
    ['/inventory/custody/assign-from-stock', 'assign', ['assistant', 'dentist', 'frontDesk', 'viewer']],
    ['/inventory/custody/transfer-location', 'transfer-location', ['assistant', 'dentist', 'frontDesk', 'viewer']],
    ['/inventory/custody/handover', 'handover', ['dentist', 'frontDesk', 'viewer']],
    ['/inventory/custody/accept', 'accept', ['staff', 'whManager', 'frontDesk', 'viewer']],
    ['/inventory/custody/consume', 'consume', ['staff', 'whManager', 'assistant', 'frontDesk', 'viewer']],
    ['/inventory/custody/loss/approve', 'loss approve', ['staff', 'assistant', 'dentist', 'frontDesk', 'viewer']],
    ['/inventory/custody/return/receive', 'return receive', ['assistant', 'dentist', 'frontDesk', 'viewer']],
    ['/inventory/recall/register', 'recall register', ['staff', 'assistant', 'dentist', 'frontDesk', 'viewer']],
    ['/inventory/locations', 'location create', ['staff', 'assistant', 'dentist', 'frontDesk', 'viewer']],
  ];

  for (const [path, label, refused] of MUTATIONS) {
    it(`${label}: wrong roles get 403 INVENTORY_PERMISSION_DENIED`, async () => {
      for (const who of refused) {
        const r = await call(w.m[who]!.token, w.siteId, 'post', path, { custodyRecordIds: ['00000000-0000-0000-0000-000000000000'] });
        expect(r.status, `${who} ${path}`).toBe(403);
        expect(r.body.code, `${who} ${path}`).toBe('INVENTORY_PERMISSION_DENIED');
      }
    });
  }

  it('quarantine / release require inventory.product.manage', async () => {
    const item = await makeItem(w);
    const batch = await makeBatch(w, item.id);
    for (const who of ['staff', 'assistant', 'dentist', 'frontDesk', 'viewer']) {
      for (const action of ['quarantine', 'release']) {
        const r = await call(w.m[who]!.token, w.siteId, 'patch', `/inventory/batches/${batch.id}/${action}`, { reason: 'x' });
        expect(r.status, `${who} ${action}`).toBe(403);
      }
    }
    expect((await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe('active');
  });

  it('every custody / batch / recall / location route is refused with MODULE_NOT_ENTITLED when inventory.pro is off (starter plan)', async () => {
    const org = await createOrganization({ planCode: 'starter' });
    const site = await createSite(org.id);
    const owner = await createMember(org.id, { role: 'OWNER' });
    for (const [method, path] of [
      ['get', '/inventory/custody'],
      ['get', '/inventory/custody/mine'],
      ['post', '/inventory/custody/consume'],
      ['post', '/inventory/custody/transfer'],
      ['get', `/inventory/items/${site.id}/batches`],
      ['post', '/inventory/recall/lookup'],
      ['get', '/inventory/locations'],
      ['post', '/inventory/locations'],
    ] as const) {
      const r = await call(owner.token, site.id, method, path, method === 'post' ? {} : undefined);
      expect(r.status, `${method} ${path}`).toBe(403);
      expect(r.body.code, `${method} ${path}`).toBe('MODULE_NOT_ENTITLED');
    }
    // even the "ownership-scoped" assigned-to-me reads re-verify the entitlement for the record's own site
    const item = await makeItem({ org, site });
    const staff = await createMember(org.id, { role: 'WAREHOUSE_STAFF', sites: [{ siteId: site.id }] });
    const rec = await makeCustody({ site }, item.id, { location: 'STAFF', custodianUserId: staff.user.id });
    expect((await api(staff.token).get('/inventory/custody/assigned-to-me')).body).toEqual([]);
    expect((await api(staff.token).get(`/inventory/custody/assigned-to-me/${rec.id}`)).status).toBe(403);
  });

  it('a suspended organization is read-only; mutations are refused', async () => {
    await prisma.organization.update({ where: { id: w.org.id }, data: { status: 'SUSPENDED' } });
    expect((await call(w.m.manager!.token, w.siteId, 'get', '/inventory/custody')).status).toBe(200);
    const r = await call(w.m.manager!.token, w.siteId, 'post', '/inventory/locations', { name: 'X' });
    expect(r.status).toBe(423);
  });
});
