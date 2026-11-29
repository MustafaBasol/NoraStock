import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { createMember } from '../../support/factories.js';
import { expireReservations } from '../../../src/services/consumption/reservations.js';
import { createIntegration, createItem, federatedToken, provisionTenant, type TestIntegration } from './helpers.js';

let integ: TestIntegration;
let t: Awaited<ReturnType<typeof provisionTenant>>;
let owner: string; // federated OWNER token
let dentist: string; // federated PRACTITIONER at s1 only
const ext = (refId = 'proc-1') => ({ source: 'noramedi', refType: 'treatment_procedure', refId, groupRef: 'case-1', serviceRef: 'svc-1' });
const key = () => `key-${randomUUID()}`;
const consume = (token: string, body: Record<string, unknown>) => api(token).post('/api/integration/v1/consume').send({ siteRef: 's1', external: ext(), ...body });
const stock = async (id: string) => (await prisma.inventoryItem.findUniqueOrThrow({ where: { id } })).currentStock;

beforeEach(async () => {
  await resetDatabase();
  integ = await createIntegration({ webhookUrl: 'http://127.0.0.1:9/hook', webhookSecret: 'whsec_test' });
  t = await provisionTenant(integ);
  owner = (await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'owner' })).token;
  dentist = (await federatedToken(integ, { org: t.extOrg, sub: 'dentist', siteRoles: [{ site: 's1', role: 'DENTIST' }] })).token;
});
afterAll(() => prisma.$disconnect());

const item = (over: Record<string, unknown> = {}, site = t.s1) => createItem(site, t.organizationId, over);

describe('POST /consume', () => {
  it('block mode: deducts, writes one out movement per item with external refs, outbox event, audit', async () => {
    const a = await item({ currentStock: 10 });
    const b = await item({ currentStock: 5, unitCost: 4 });
    const res = await consume(dentist, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 2 }, { itemId: a.id, quantity: 1 }, { itemId: b.id, quantity: 5 }] });
    expect(res.status).toBe(200);
    expect(res.body.replayed).toBe(false);
    expect(res.body.shortages).toEqual([]);
    expect(res.body.movements).toHaveLength(2); // lines aggregated per item
    expect(await stock(a.id)).toBe(7);
    expect(await stock(b.id)).toBe(0);
    const tx = await prisma.inventoryTransaction.findFirstOrThrow({ where: { itemId: a.id } });
    expect(tx).toMatchObject({ type: 'out', quantity: 3, unitCost: 2.5, reason: 'external_consumption', externalSource: 'noramedi', externalRefType: 'treatment_procedure', externalRefId: 'proc-1', externalGroupRef: 'case-1', externalServiceRef: 'svc-1', siteId: t.s1 });
    expect(tx.idempotencyKey).toBeTruthy();
    expect(await prisma.outboxEvent.count({ where: { eventType: 'stock.movement.recorded', integrationId: integ.id } })).toBe(2);
    expect(await prisma.auditLog.count({ where: { action: 'stock.consumed', actorType: 'INTEGRATION' } })).toBe(1);
    // b dropped to its (zero) minimum: low-stock event
    expect(await prisma.outboxEvent.count({ where: { eventType: 'stock.low' } })).toBe(1);
  });

  it('block mode: shortage → 409 INSUFFICIENT_STOCK with shortages, nothing written', async () => {
    const a = await item({ currentStock: 10 });
    const b = await item({ currentStock: 1, name: 'Short one' });
    const res = await consume(dentist, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 2 }, { itemId: b.id, quantity: 3 }] });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('INSUFFICIENT_STOCK');
    expect(res.body.shortages).toEqual([{ itemId: b.id, name: 'Short one', required: 3, available: 1, unit: 'adet' }]);
    expect(await stock(a.id)).toBe(10);
    expect(await prisma.inventoryTransaction.count()).toBe(0);
  });

  it('warn mode: short item may go negative, movement notes the shortage, response lists it', async () => {
    const a = await item({ currentStock: 10 });
    const b = await item({ currentStock: 1 });
    const res = await consume(dentist, { idempotencyKey: key(), insufficientStockMode: 'warn', lines: [{ itemId: a.id, quantity: 2 }, { itemId: b.id, quantity: 3 }] });
    expect(res.status).toBe(200);
    expect(res.body.shortages).toHaveLength(1);
    expect(await stock(b.id)).toBe(-2);
    expect(await stock(a.id)).toBe(8);
    const mv = res.body.movements.find((m: { itemId: string }) => m.itemId === b.id);
    expect(mv.shortage).toBe(true);
    expect((await prisma.inventoryTransaction.findUniqueOrThrow({ where: { id: mv.movementId } })).notes).toContain('[SHORTAGE');
    expect(res.body.movements.find((m: { itemId: string }) => m.itemId === a.id).shortage).toBe(false);
  });

  it('refuses LOT/SERIAL items with 422 in every mode, before any write', async () => {
    const plain = await item({ currentStock: 10 });
    const lot = await item({ currentStock: 10, trackingType: 'LOT', name: 'Lot item' });
    for (const mode of ['block', 'warn']) {
      const res = await consume(dentist, { idempotencyKey: key(), insufficientStockMode: mode, lines: [{ itemId: plain.id, quantity: 1 }, { itemId: lot.id, quantity: 1 }] });
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('TRACKED_ITEM_NOT_AUTO_CONSUMABLE');
      expect(res.body.items).toEqual([{ itemId: lot.id, name: 'Lot item', trackingType: 'LOT' }]);
    }
    expect(await stock(plain.id)).toBe(10);
  });

  it('unknown / other-site / other-tenant items are shortages, never data', async () => {
    const other = await item({ currentStock: 99 }, t.s2);
    const res = await consume(dentist, { idempotencyKey: key(), lines: [{ itemId: other.id, quantity: 1 }] });
    expect(res.status).toBe(409);
    expect(await stock(other.id)).toBe(99);
    const warn = await consume(dentist, { idempotencyKey: key(), insufficientStockMode: 'warn', lines: [{ itemId: other.id, quantity: 1 }, { itemId: randomUUID(), quantity: 1 }] });
    expect(warn.status).toBe(200);
    expect(warn.body.movements).toEqual([]);
    expect(await stock(other.id)).toBe(99);
  });

  it('kit expansion by externalKey × kitQuantity; unknown kit 404; lines+kit rejected', async () => {
    const a = await item({ currentStock: 10 });
    const b = await item({ currentStock: 10 });
    const kit = await prisma.consumptionKit.create({ data: { siteId: t.s1, name: 'Dolgu', externalKey: 'svc-77', lines: { create: [{ itemId: a.id, quantity: 2 }, { itemId: b.id, quantity: 0.5 }] } } });
    const res = await consume(dentist, { idempotencyKey: key(), kitExternalKey: 'svc-77', kitQuantity: 3 });
    expect(res.status).toBe(200);
    expect(await stock(a.id)).toBe(4);
    expect(await stock(b.id)).toBe(8.5);
    expect((await prisma.inventoryTransaction.findFirstOrThrow({ where: { itemId: a.id } })).kitId).toBe(kit.id);
    expect((await consume(dentist, { idempotencyKey: key(), kitExternalKey: 'nope' })).status).toBe(404);
    expect((await consume(dentist, { idempotencyKey: key(), kitExternalKey: 'svc-77', lines: [{ itemId: a.id, quantity: 1 }] })).status).toBe(400);
  });

  it('idempotency: replay returns the original with replayed:true and deducts once; reuse with another payload → 409', async () => {
    const a = await item({ currentStock: 10 });
    const k = key();
    const first = await consume(dentist, { idempotencyKey: k, lines: [{ itemId: a.id, quantity: 4 }] });
    const again = await consume(dentist, { idempotencyKey: k, lines: [{ itemId: a.id, quantity: 4 }] });
    expect(first.body.replayed).toBe(false);
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect(again.body.movements).toEqual(first.body.movements);
    expect(await stock(a.id)).toBe(6);
    const reuse = await consume(dentist, { idempotencyKey: k, lines: [{ itemId: a.id, quantity: 5 }] });
    expect(reuse.status).toBe(409);
    expect(reuse.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const reuseCtx = await consume(dentist, { idempotencyKey: k, external: ext('other-proc'), lines: [{ itemId: a.id, quantity: 4 }] });
    expect(reuseCtx.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await stock(a.id)).toBe(6);
    expect(await prisma.inventoryTransaction.count()).toBe(1);
  });

  it('parallel replays of the same key deduct exactly once', async () => {
    const a = await item({ currentStock: 10 });
    const k = key();
    const rs = await Promise.all([1, 2, 3, 4].map(() => consume(dentist, { idempotencyKey: k, lines: [{ itemId: a.id, quantity: 1 }] })));
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(rs.filter((r) => !r.body.replayed)).toHaveLength(1);
    expect(await stock(a.id)).toBe(9);
  });

  it('two parallel consumes of the last unit: exactly one succeeds', async () => {
    const a = await item({ currentStock: 1 });
    const rs = await Promise.all([consume(dentist, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 1 }] }), consume(dentist, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 1 }] })]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await stock(a.id)).toBe(0);
  });

  it('scope: unlinked site, other tenant, no-access site and forged siteRef are refused', async () => {
    const a = await item({ currentStock: 10 });
    const dentistS2 = await consume(dentist, { siteRef: 's2', idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 1 }] });
    expect(dentistS2.status).toBe(403);
    expect(dentistS2.body.code).toBe('SITE_ACCESS_DENIED');
    expect((await consume(dentist, { siteRef: 'does-not-exist', idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 1 }] })).body.code).toBe('SITE_NOT_LINKED');
    // another tenant of the same integration
    const t2 = await provisionTenant(integ, 'org-2', 'b-');
    expect((await consume(dentist, { siteRef: 's1', idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 1 }] })).status).toBe(200);
    const foreignItem = await createItem(t2.s1, t2.organizationId, { currentStock: 5 });
    // x-site-id header with a NoraStock site of another tenant: not linked for THIS tenant's user → denied
    const viaHeader = await api(dentist).post('/api/integration/v1/consume').set('x-site-id', t2.s1).send({ idempotencyKey: key(), external: ext(), lines: [{ itemId: foreignItem.id, quantity: 1 }] });
    expect(viaHeader.status).toBe(403);
    expect(await stock(foreignItem.id)).toBe(5);
    // another integration cannot use these sites at all
    const other = await createIntegration();
    const tOther = await provisionTenant(other, 'org-x');
    const otherTok = (await federatedToken(other, { org: tOther.extOrg, orgRole: 'OWNER', sub: 'o' })).token;
    const cross = await api(otherTok).post('/api/integration/v1/consume').send({ siteRef: 's1', idempotencyKey: key(), external: { ...ext(), source: 'partner' }, lines: [{ itemId: a.id, quantity: 1 }] });
    expect(cross.status).toBe(400); // wrong source
    const cross2 = await api(otherTok).post('/api/integration/v1/consume').set('x-site-id', t.s1).send({ idempotencyKey: key(), external: ext(), lines: [{ itemId: a.id, quantity: 1 }] });
    expect(cross2.status).toBe(403);
  });

  it('spoofing another source is refused; suspended link is refused', async () => {
    const a = await item({ currentStock: 10 });
    const r = await consume(dentist, { idempotencyKey: key(), external: { ...ext(), source: 'someone-else' }, lines: [{ itemId: a.id, quantity: 1 }] });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('EXTERNAL_SOURCE_MISMATCH');
    await prisma.integrationTenantLink.updateMany({ data: { status: 'SUSPENDED' } });
    const s = await consume(dentist, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 1 }] });
    expect(s.status).toBe(403);
    expect(s.body.code).toBe('TENANT_SUSPENDED');
  });

  it('feature gate: inventory entitlement off → MODULE_NOT_ENTITLED', async () => {
    const a = await item({ currentStock: 10 });
    await prisma.organizationEntitlement.update({ where: { organizationId_featureKey: { organizationId: t.organizationId, featureKey: 'inventory' } }, data: { enabled: false } });
    const r = await consume(owner, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 1 }] });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('MODULE_NOT_ENTITLED');
  });
});

describe('reservations', () => {
  const reserve = (token: string, body: Record<string, unknown>) => api(token).post('/api/integration/v1/reservations').send({ siteRef: 's1', external: ext(), ...body });
  const commit = (token: string, groupId: string, k = key()) => api(token).post(`/api/integration/v1/reservations/${groupId}/commit`).send({ idempotencyKey: k, siteRef: 's1' });

  it('reserve lowers availability but not currentStock; consume respects reservations; release frees', async () => {
    const a = await item({ currentStock: 10 });
    const r = await reserve(dentist, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 8 }] });
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('ACTIVE');
    expect(r.body.lines).toHaveLength(1);
    expect(await stock(a.id)).toBe(10);
    const items = await api(dentist).get('/api/integration/v1/items').query({ siteRef: 's1', ids: a.id });
    expect(items.body.items[0]).toMatchObject({ currentStock: 10, availableStock: 2, unitCost: null });
    const blocked = await consume(dentist, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 3 }] });
    expect(blocked.status).toBe(409);
    expect(blocked.body.shortages[0]).toMatchObject({ required: 3, available: 2 });
    const rel = await api(dentist).post(`/api/integration/v1/reservations/${r.body.reservationGroupId}/release`).send({ idempotencyKey: key(), siteRef: 's1' });
    expect(rel.status).toBe(200);
    expect(rel.body.status).toBe('RELEASED');
    expect((await consume(dentist, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 3 }] })).status).toBe(200);
    // committing a released group is refused
    expect((await commit(dentist, r.body.reservationGroupId)).status).toBe(409);
  });

  it('a replayed reserve reports the LIVE group status (released / expired), never a stale ACTIVE snapshot', async () => {
    const a = await createItem(t.s1, t.organizationId, { currentStock: 10 });
    const k = key();
    const first = await reserve(dentist, { idempotencyKey: k, lines: [{ itemId: a.id, quantity: 4 }] });
    expect(first.status).toBe(201);
    expect(first.body.status).toBe('ACTIVE');
    const replayActive = await reserve(dentist, { idempotencyKey: k, lines: [{ itemId: a.id, quantity: 4 }] });
    expect(replayActive.body).toMatchObject({ replayed: true, status: 'ACTIVE', reservationGroupId: first.body.reservationGroupId });
    await api(dentist).post(`/api/integration/v1/reservations/${first.body.reservationGroupId}/release`).send({ idempotencyKey: key(), siteRef: 's1' });
    const replayReleased = await reserve(dentist, { idempotencyKey: k, lines: [{ itemId: a.id, quantity: 4 }] });
    expect(replayReleased.body).toMatchObject({ replayed: true, status: 'RELEASED' });
    // expiry is reported even before the sweeper runs
    const k2 = key();
    const second = await reserve(dentist, { idempotencyKey: k2, lines: [{ itemId: a.id, quantity: 1 }] });
    await prisma.stockReservation.updateMany({ where: { groupId: second.body.reservationGroupId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await reserve(dentist, { idempotencyKey: k2, lines: [{ itemId: a.id, quantity: 1 }] })).body.status).toBe('EXPIRED');
  });

  it('concurrent reservations cannot oversubscribe', async () => {
    const a = await item({ currentStock: 10 });
    const rs = await Promise.all(Array.from({ length: 8 }, () => reserve(dentist, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 3 }] })));
    const ok = rs.filter((r) => r.status === 201);
    const refused = rs.filter((r) => r.status === 409);
    expect(ok).toHaveLength(3);
    expect(refused).toHaveLength(5);
    const reserved = await prisma.stockReservation.aggregate({ where: { itemId: a.id, status: 'ACTIVE' }, _sum: { quantity: true } });
    expect(reserved._sum.quantity).toBe(9);
  });

  it('multi-item concurrent reservations in opposite order do not deadlock or oversubscribe', async () => {
    const a = await item({ currentStock: 4 });
    const b = await item({ currentStock: 4 });
    const rs = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        reserve(dentist, { idempotencyKey: key(), lines: i % 2 ? [{ itemId: a.id, quantity: 2 }, { itemId: b.id, quantity: 2 }] : [{ itemId: b.id, quantity: 2 }, { itemId: a.id, quantity: 2 }] }),
      ),
    );
    expect(rs.filter((r) => r.status === 201)).toHaveLength(2);
    expect(rs.filter((r) => r.status === 409)).toHaveLength(4);
  });

  it('reserve is idempotent (replay) and key reuse with another payload is refused', async () => {
    const a = await item({ currentStock: 10 });
    const k = key();
    const one = await reserve(dentist, { idempotencyKey: k, lines: [{ itemId: a.id, quantity: 2 }] });
    const two = await reserve(dentist, { idempotencyKey: k, lines: [{ itemId: a.id, quantity: 2 }] });
    expect(two.body.replayed).toBe(true);
    expect(two.body.reservationGroupId).toBe(one.body.reservationGroupId);
    expect(await prisma.stockReservation.count()).toBe(1);
    expect((await reserve(dentist, { idempotencyKey: k, lines: [{ itemId: a.id, quantity: 3 }] })).body.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('commit consumes exactly once, also under concurrency; fulfilled group cannot be released', async () => {
    const a = await item({ currentStock: 10 });
    const b = await item({ currentStock: 10 });
    const r = await reserve(dentist, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 4 }, { itemId: b.id, quantity: 1 }] });
    const gid = r.body.reservationGroupId as string;
    const rs = await Promise.all([1, 2, 3, 4, 5].map(() => commit(dentist, gid)));
    expect(rs.every((x) => x.status === 200)).toBe(true);
    expect(rs.filter((x) => !x.body.replayed)).toHaveLength(1);
    for (const x of rs) expect(x.body.movements).toHaveLength(2);
    expect(await stock(a.id)).toBe(6);
    expect(await stock(b.id)).toBe(9);
    expect(await prisma.inventoryTransaction.count({ where: { referenceType: 'RESERVATION', referenceId: gid } })).toBe(2);
    expect(await prisma.stockReservation.count({ where: { groupId: gid, status: 'FULFILLED' } })).toBe(2);
    const rel = await api(dentist).post(`/api/integration/v1/reservations/${gid}/release`).send({ idempotencyKey: key(), siteRef: 's1' });
    expect(rel.status).toBe(409);
    // commit retried with the SAME key → replay; a different group with that key → reuse error
    const k = key();
    const c1 = await commit(dentist, gid, k);
    expect(c1.body.replayed).toBe(true);
    const r2 = await reserve(dentist, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 1 }] });
    expect((await commit(dentist, r2.body.reservationGroupId, k)).body.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('commit vs release race: exactly one outcome wins', async () => {
    const a = await item({ currentStock: 10 });
    const r = await reserve(dentist, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 4 }] });
    const gid = r.body.reservationGroupId as string;
    const [c, rel] = await Promise.all([commit(dentist, gid), api(dentist).post(`/api/integration/v1/reservations/${gid}/release`).send({ idempotencyKey: key(), siteRef: 's1' })]);
    const committed = c.status === 200 && !c.body.replayed;
    const released = rel.status === 200 && rel.body.status === 'RELEASED' && !rel.body.replayed;
    expect(committed !== released).toBe(true);
    expect(await stock(a.id)).toBe(committed ? 6 : 10);
  });

  it('expiry sweeper → EXPIRED, frees availability, commit refused', async () => {
    const a = await item({ currentStock: 10 });
    const r = await reserve(dentist, { idempotencyKey: key(), expiresInSeconds: 30, lines: [{ itemId: a.id, quantity: 9 }] });
    await prisma.stockReservation.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    // Even before the sweeper runs an expired reservation no longer holds stock back.
    expect((await consume(dentist, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 5 }] })).status).toBe(200);
    expect(await expireReservations()).toBe(1);
    expect((await prisma.stockReservation.findFirstOrThrow()).status).toBe('EXPIRED');
    const c = await commit(dentist, r.body.reservationGroupId);
    expect(c.status).toBe(409);
    expect(c.body.code).toBe('RESERVATION_NOT_ACTIVE');
    expect(await expireReservations()).toBe(0);
    // commit that races the expiry before the sweeper ran
    const r2 = await reserve(dentist, { idempotencyKey: key(), expiresInSeconds: 30, lines: [{ itemId: a.id, quantity: 1 }] });
    await prisma.stockReservation.updateMany({ where: { groupId: r2.body.reservationGroupId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const late = await commit(dentist, r2.body.reservationGroupId);
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('RESERVATION_EXPIRED');
  });

  it('reservation tracked-item refusal and other-source isolation', async () => {
    const lot = await item({ currentStock: 10, trackingType: 'SERIALIZED' });
    expect((await reserve(dentist, { idempotencyKey: key(), lines: [{ itemId: lot.id, quantity: 1 }] })).status).toBe(422);
    const a = await item({ currentStock: 10 });
    const native = await prisma.stockReservation.create({ data: { siteId: t.s1, itemId: a.id, quantity: 1, groupId: randomUUID(), createdById: (await prisma.user.findFirstOrThrow()).id } });
    expect((await commit(dentist, native.groupId)).status).toBe(404); // native reservations are not the integration's to commit
  });
});

describe('POST /reversals', () => {
  const reverse = (token: string, id: string, k = key()) => api(token).post('/api/integration/v1/reversals').send({ siteRef: 's1', idempotencyKey: k, originalMovementId: id, reason: 'procedure cancelled' });

  it('writes a compensating in movement once; second attempt → 409 ALREADY_REVERSED; parallel → one wins', async () => {
    const a = await item({ currentStock: 10 });
    const c = await consume(dentist, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 3 }] });
    const mid = c.body.movements[0].movementId as string;
    const rs = await Promise.all([reverse(dentist, mid), reverse(dentist, mid), reverse(dentist, mid)]);
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    expect(rs.filter((r) => r.status === 409 && r.body.code === 'ALREADY_REVERSED')).toHaveLength(2);
    expect(await stock(a.id)).toBe(10);
    const rev = await prisma.inventoryTransaction.findFirstOrThrow({ where: { referenceType: 'REVERSAL' } });
    expect(rev).toMatchObject({ type: 'in', quantity: 3, referenceId: mid, externalSource: 'noramedi', externalRefId: 'proc-1' });
    // same key replays
    const k = key();
    const b = await consume(dentist, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 1 }] });
    const first = await reverse(dentist, b.body.movements[0].movementId, k);
    const replay = await reverse(dentist, b.body.movements[0].movementId, k);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.reversalMovementId).toBe(first.body.reversalMovementId);
    expect(await stock(a.id)).toBe(10);
  });

  it('cannot reverse native movements, in movements, another site, or another integration\'s movements', async () => {
    const a = await item({ currentStock: 10 });
    const nativeOut = await prisma.inventoryTransaction.create({ data: { siteId: t.s1, itemId: a.id, type: 'out', quantity: 1, performedById: (await prisma.user.findFirstOrThrow()).id } });
    expect((await reverse(dentist, nativeOut.id)).status).toBe(404);
    const c = await consume(dentist, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 1 }] });
    const rev = await reverse(dentist, c.body.movements[0].movementId);
    expect((await reverse(dentist, rev.body.reversalMovementId)).status).toBe(409); // an 'in' row is NOT_REVERSIBLE
    // another site's movement through the other site's scope
    const b = await item({ currentStock: 5 }, t.s2);
    const c2 = await api(owner).post('/api/integration/v1/consume').send({ siteRef: 's2', idempotencyKey: key(), external: ext(), lines: [{ itemId: b.id, quantity: 1 }] });
    expect((await reverse(owner, c2.body.movements[0].movementId)).status).toBe(404); // scope is s1
    // another integration
    const other = await createIntegration();
    const to = await provisionTenant(other, 'org-o');
    const otherTok = (await federatedToken(other, { org: to.extOrg, orgRole: 'OWNER', sub: 'o' })).token;
    const x = await api(otherTok).post('/api/integration/v1/reversals').send({ siteRef: 's1', idempotencyKey: key(), originalMovementId: c2.body.movements[0].movementId, reason: 'x' });
    expect(x.status).toBe(404); // its own s1 is a different site
    const viaForeignSite = await api(otherTok).post('/api/integration/v1/reversals').set('x-site-id', t.s2).send({ idempotencyKey: key(), originalMovementId: c2.body.movements[0].movementId, reason: 'x' });
    expect(viaForeignSite.status).toBe(403);
    expect(await stock(b.id)).toBe(4);
  });
});

describe('GET /items and /movements', () => {
  it('items lookup: projected unitCost by role, availableStock, search, site scope', async () => {
    const a = await item({ name: 'Anestezi ampul', currentStock: 7, gtin: '08690000000017' });
    await item({ name: 'Other site item' }, t.s2);
    const asDentist = await api(dentist).get('/api/integration/v1/items').query({ siteRef: 's1', q: 'anestezi' });
    expect(asDentist.status).toBe(200);
    expect(asDentist.body.items).toHaveLength(1);
    expect(asDentist.body.items[0]).toMatchObject({ id: a.id, trackingType: 'QUANTITY', currentStock: 7, availableStock: 7, unitCost: null, gtin: '08690000000017' });
    const asOwner = await api(owner).get('/api/integration/v1/items').query({ siteRef: 's1', ids: a.id });
    expect(asOwner.body.items[0].unitCost).toBe(2.5);
    const s2 = await api(dentist).get('/api/integration/v1/items').query({ siteRef: 's2' });
    expect(s2.status).toBe(403);
  });

  it('movement feed: ordered, cursor paginates without gaps/dups, scoped to linked sites of the token org, external subject mapped', async () => {
    const a = await item({ currentStock: 100 });
    const b = await item({ currentStock: 100 }, t.s2);
    const native = await createMember(t.organizationId, { role: 'OWNER' });
    for (let i = 0; i < 5; i++) await consume(owner, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 1 }], external: ext(`p-${i}`) });
    await api(owner).post('/api/integration/v1/consume').send({ siteRef: 's2', idempotencyKey: key(), external: ext('s2-proc'), lines: [{ itemId: b.id, quantity: 1 }] });
    await prisma.inventoryTransaction.create({ data: { siteId: t.s1, itemId: a.id, type: 'in', quantity: 1, performedById: native.user.id, reason: 'native receipt' } });
    // Unlinked site of the same org and another tenant: invisible.
    const hidden = await prisma.site.create({ data: { organizationId: t.organizationId, name: 'Hidden' } });
    const hiddenItem = await createItem(hidden.id, t.organizationId);
    await prisma.inventoryTransaction.create({ data: { siteId: hidden.id, itemId: hiddenItem.id, type: 'in', quantity: 1, performedById: native.user.id } });
    const t2 = await provisionTenant(integ, 'org-2', 'b-');
    const foreign = await createItem(t2.s1, t2.organizationId);
    await prisma.inventoryTransaction.create({ data: { siteId: t2.s1, itemId: foreign.id, type: 'in', quantity: 1, performedById: native.user.id } });

    const all: Array<{ movementId: string; siteId: string; createdAt: string }> = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res: import('supertest').Response = await api(owner).get('/api/integration/v1/movements').query({ limit: 3, ...(cursor ? { cursor } : {}) });
      expect(res.status).toBe(200);
      all.push(...res.body.movements);
      cursor = res.body.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    expect(all).toHaveLength(7);
    expect(new Set(all.map((m) => m.movementId)).size).toBe(7);
    expect(all.every((m) => m.siteId === t.s1 || m.siteId === t.s2)).toBe(true);
    const times = all.map((m) => m.createdAt);
    expect([...times].sort()).toEqual(times);
    const first = all[0] as unknown as { performedByExternalSubject: string | null; externalSiteId: string; external: { source: string } };
    expect(first.performedByExternalSubject).toBe('owner');
    expect(first.externalSiteId).toBe('s1');
    expect(first.external.source).toBe('noramedi');
    const nativeRow = (all as unknown as Array<{ reason: string; performedByExternalSubject: string | null; external: unknown }>).find((m) => m.reason === 'native receipt')!;
    expect(nativeRow.performedByExternalSubject).toBeNull();
    expect(nativeRow.external).toBeNull();

    // Resume semantics: lastCursor is the resume point; hasMore mirrors nextCursor; an empty
    // page echoes the request cursor; overlapSeconds re-reads a window behind the cursor.
    const full = await api(owner).get('/api/integration/v1/movements').query({ limit: 500 });
    expect(full.body.hasMore).toBe(false);
    expect(full.body.nextCursor).toBeNull();
    expect(full.body.lastCursor).toEqual(expect.any(String));
    const empty = await api(owner).get('/api/integration/v1/movements').query({ cursor: full.body.lastCursor });
    expect(empty.body.movements).toHaveLength(0);
    expect(empty.body.lastCursor).toBe(full.body.lastCursor);
    const overlap = await api(owner).get('/api/integration/v1/movements').query({ cursor: full.body.lastCursor, overlapSeconds: 3600 });
    expect(overlap.body.movements.length).toBe(7);
    const p1 = await api(owner).get('/api/integration/v1/movements').query({ limit: 3 });
    expect(p1.body.hasMore).toBe(true);
    expect(p1.body.lastCursor).toBe(p1.body.nextCursor);

    // A site-scoped user only sees the sites they can access.
    const mine = await api(dentist).get('/api/integration/v1/movements').query({ limit: 100 });
    expect(mine.body.movements.every((m: { siteId: string }) => m.siteId === t.s1)).toBe(true);
    expect((await api(owner).get('/api/integration/v1/movements').query({ cursor: '!!!' })).status).toBe(400);
    // unitCost hidden for the practitioner
    expect(mine.body.movements.every((m: { unitCost: number | null }) => m.unitCost === null)).toBe(true);
    // x-organization-id of an org the user is not in
    const o = await prisma.organization.create({ data: { name: 'Foreign', slug: `foreign-${randomUUID()}` } });
    expect((await api(owner).get('/api/integration/v1/movements').set('x-organization-id', o.id)).status).toBe(403);
  });
});

describe('native kits and reservations routes', () => {
  it('kit CRUD (product.manage), consume (inventory.consume), reservations list/release', async () => {
    const org = await prisma.organization.findUniqueOrThrow({ where: { id: t.organizationId } });
    const manager = await createMember(org.id, { role: 'SITE_MANAGER', sites: [{ siteId: t.s1 }] });
    const warehouse = await createMember(org.id, { role: 'WAREHOUSE_STAFF', sites: [{ siteId: t.s1 }] });
    const prac = await createMember(org.id, { role: 'PRACTITIONER', sites: [{ siteId: t.s1 }] });
    const a = await item({ currentStock: 10 });
    const lot = await item({ currentStock: 10, trackingType: 'LOT' });
    const q = { siteId: t.s1 };
    const create = (tok: string, lines: unknown[]) => api(tok).post('/api/v1/inventory/kits').query(q).send({ name: `Kit ${randomUUID().slice(0, 4)}`, externalKey: `k-${randomUUID().slice(0, 4)}`, lines });
    expect((await create(warehouse.token, [{ itemId: a.id, quantity: 1 }])).status).toBe(403);
    expect((await create(prac.token, [{ itemId: a.id, quantity: 1 }])).status).toBe(403);
    expect((await create(manager.token, [{ itemId: lot.id, quantity: 1 }])).status).toBe(422);
    expect((await create(manager.token, [{ itemId: randomUUID(), quantity: 1 }])).status).toBe(400);
    const kit = await create(manager.token, [{ itemId: a.id, quantity: 2 }]);
    expect(kit.status).toBe(201);
    expect((await api(warehouse.token).get('/api/v1/inventory/kits').query(q)).body).toHaveLength(1);
    expect((await api(warehouse.token).post(`/api/v1/inventory/kits/${kit.body.id}/consume`).query(q).send({})).status).toBe(403);
    const used = await api(prac.token).post(`/api/v1/inventory/kits/${kit.body.id}/consume`).query(q).set('Idempotency-Key', 'native-key-0001').send({ kitQuantity: 2 });
    expect(used.status).toBe(200);
    expect(await stock(a.id)).toBe(6);
    const replay = await api(prac.token).post(`/api/v1/inventory/kits/${kit.body.id}/consume`).query(q).set('Idempotency-Key', 'native-key-0001').send({ kitQuantity: 2 });
    expect(replay.body.replayed).toBe(true);
    expect(await stock(a.id)).toBe(6);
    const tx = await prisma.inventoryTransaction.findFirstOrThrow({ where: { itemId: a.id } });
    expect(tx).toMatchObject({ externalSource: null, kitId: kit.body.id, type: 'out', quantity: 4 });
    const tooMuch = await api(prac.token).post(`/api/v1/inventory/kits/${kit.body.id}/consume`).query(q).send({ kitQuantity: 100 });
    expect(tooMuch.status).toBe(409);
    expect(tooMuch.body.code).toBe('INSUFFICIENT_STOCK');
    // used kit is deactivated, not deleted
    const del = await api(manager.token).delete(`/api/v1/inventory/kits/${kit.body.id}`).query(q);
    expect(del.body).toMatchObject({ deleted: false, deactivated: true });
    // other site cannot see it
    const s2mgr = await createMember(org.id, { role: 'SITE_MANAGER', sites: [{ siteId: t.s2 }] });
    expect((await api(s2mgr.token).get(`/api/v1/inventory/kits/${kit.body.id}`).query({ siteId: t.s2 })).status).toBe(404);

    // reservations list / release
    const r = await api(dentist).post('/api/integration/v1/reservations').send({ siteRef: 's1', idempotencyKey: key(), external: ext(), lines: [{ itemId: a.id, quantity: 2 }] });
    const list = await api(prac.token).get('/api/v1/inventory/reservations').query(q);
    expect(list.body).toHaveLength(1);
    expect((await api(prac.token).post(`/api/v1/inventory/reservations/${r.body.reservationGroupId}/release`).query(q).send({})).status).toBe(403);
    const rel = await api(manager.token).post(`/api/v1/inventory/reservations/${r.body.reservationGroupId}/release`).query(q).send({});
    expect(rel.body.status).toBe('RELEASED');
    expect((await api(s2mgr.token).post(`/api/v1/inventory/reservations/${r.body.reservationGroupId}/release`).query({ siteId: t.s2 }).send({})).status).toBe(404);
  });
});
