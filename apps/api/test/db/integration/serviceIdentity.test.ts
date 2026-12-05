import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { createMember } from '../../support/factories.js';
import { createIntegration, createItem, exchangeService, federatedToken, mintService, mintUser, provisionTenant, serviceToken, type TestIntegration } from './helpers.js';

let integ: TestIntegration;
let t: Awaited<ReturnType<typeof provisionTenant>>;
const ext = (refId = 'proc-1') => ({ source: 'noramedi', refType: 'treatment_procedure', refId, groupRef: 'case-1', serviceRef: 'svc-1' });
const key = () => `key-${randomUUID()}`;
const nowSec = () => Math.floor(Date.now() / 1000);
const svc = (token: string) => api(token);
const consume = (token: string, body: Record<string, unknown>) => svc(token).post('/api/integration/v1/consume').send({ siteRef: 's1', external: ext(), ...body });
const item = (over: Record<string, unknown> = {}, site = t.s1) => createItem(site, t.organizationId, over);
const post = (assertion: string) => api().post('/api/integration/v1/token').send({ assertion });
async function lastRejection(action = 'integration.service.token.rejected'): Promise<string | undefined> {
  const row = await prisma.auditLog.findFirst({ where: { action }, orderBy: { createdAt: 'desc' } });
  return (row?.metadata as { reason?: string } | null)?.reason;
}

beforeEach(async () => {
  await resetDatabase();
  integ = await createIntegration({ webhookUrl: 'http://127.0.0.1:9/hook', webhookSecret: 'whsec_test' });
  t = await provisionTenant(integ);
});
afterAll(() => prisma.$disconnect());

describe('service assertion exchange', () => {
  it('issues a SERVICE session: 15 min max, not refreshable, non-login service user, no membership, scoped response', async () => {
    const res = await exchangeService(integ, { org: t.extOrg, act: 'noramedi-user-7' });
    expect(res.status).toBe(200);
    expect(res.body.tokenKind).toBe('service');
    expect(res.body.organizationId).toBe(t.organizationId);
    expect(res.body.scopes).toEqual(['stock.consume', 'stock.commit', 'stock.release', 'stock.reverse', 'stock.read']);
    expect(res.body.expiresIn).toBeLessThanOrEqual(900);
    const session = await prisma.authSession.findFirstOrThrow({ where: { userId: res.body.userId } });
    expect(session).toMatchObject({ kind: 'SERVICE', integrationId: integ.id, serviceSiteIds: [t.s1], actorRef: 'noramedi-user-7' });
    expect(session.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(15 * 60_000 + 2000);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: res.body.userId } });
    expect(user.passwordHash).toBeNull();
    expect(user.email.endsWith('@service.norastock.invalid')).toBe(true);
    expect(user.isPlatformAdmin).toBe(false);
    expect(await prisma.membership.count({ where: { userId: user.id } })).toBe(0);
    expect(await prisma.siteAccess.count({ where: { userId: user.id } })).toBe(0);
    expect(await prisma.externalIdentity.count({ where: { userId: user.id } })).toBe(0);
    // reuse of the per-(client, organization) user
    const res2 = await exchangeService(integ, { org: t.extOrg });
    expect(res2.body.userId).toBe(res.body.userId);
    expect(await prisma.integrationServiceUser.count()).toBe(1);
    // no password login / refresh possible
    const login = await api().post('/api/v1/auth/login').send({ email: user.email, password: 'x'.repeat(12) });
    expect([400, 401]).toContain(login.status);
    // NORASTOCK-012: the two exchanges carry different actor references -> two sessions -> two OPERATIONAL events (not protected AuditLog
    // rows); the service identity creation (once) stays protected evidence.
    expect(await prisma.operationalAuditEvent.count({ where: { action: 'integration.service.session.established', integrationId: integ.id } })).toBe(2);
    expect(await prisma.auditLog.count({ where: { action: 'integration.service.token.exchange' } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: 'integration.service.identity.created', actorType: 'INTEGRATION_SERVICE' } })).toBe(1);
  });

  it('a human exchange and its DELEGATED flow are unchanged', async () => {
    const owner = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'owner' });
    const a = await item({ currentStock: 5 });
    const res = await consume(owner.token, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 1 }] });
    expect(res.status).toBe(200);
    const tx = await prisma.inventoryTransaction.findFirstOrThrow({ where: { itemId: a.id } });
    expect(tx.externalActorRef).toBeNull();
    expect(tx.performedById).toBe(owner.userId);
  });

  const cases: Array<[string, () => string, string]> = [
    ['bad signature', () => mintService(integ, { org: t.extOrg }, { key: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey }), 'BAD_SIGNATURE'],
    ['expired', () => mintService(integ, { org: t.extOrg, iat: nowSec() - 100, exp: nowSec() - 10 }), 'EXPIRED'],
    ['lifetime > 120 s', () => mintService(integ, { org: t.extOrg, exp: nowSec() + 600 }), 'LIFETIME_TOO_LONG'],
    ['unknown kid', () => mintService(integ, { org: t.extOrg }, { kid: 'nope' }), 'UNKNOWN_KEY'],
    ['unknown issuer', () => mintService(integ, { org: t.extOrg, iss: 'https://evil.example' }), 'UNKNOWN_ISSUER'],
    ['sub other than service', () => mintService(integ, { org: t.extOrg, sub: 'user-1' }), 'BAD_CLAIMS'],
    ['unknown scope', () => mintService(integ, { org: t.extOrg, scopes: ['stock.admin'] }), 'BAD_CLAIMS'],
    ['no sites', () => mintService(integ, { org: t.extOrg, sites: [] }), 'BAD_CLAIMS'],
  ];
  for (const [name, make, reason] of cases) {
    it(`rejects: ${name}`, async () => {
      const res = await post(make());
      expect(res.status).toBe(401);
      // L5: an unknown issuer is not attributable to any integration -> log only, no audit row.
      if (reason === 'UNKNOWN_ISSUER') expect(await prisma.auditLog.count({ where: { action: { endsWith: '.rejected' } } })).toBe(0);
      else expect(await lastRejection()).toBe(reason);
      expect(await prisma.authSession.count({ where: { kind: 'SERVICE' } })).toBe(0);
    });
  }

  it('a user assertion never works as a service assertion and vice versa', async () => {
    const userJws = mintUser(integ, { org: t.extOrg, orgRole: 'OWNER' });
    // routed to the user verifier -> works as before
    expect((await post(userJws)).status).toBe(200);
    // a service assertion is not a launch assertion
    const launch = await api().post('/api/integration/v1/launch').send({ assertion: mintService(integ, { org: t.extOrg }) });
    expect(launch.status).toBe(401);
  });

  it('a replayed jti is refused (single use)', async () => {
    const jws = mintService(integ, { org: t.extOrg });
    expect((await post(jws)).status).toBe(200);
    const again = await post(jws);
    expect(again.status).toBe(401);
    expect(again.body.code).toBe('ASSERTION_REPLAYED');
  });

  it('a retired key and a disabled client are refused', async () => {
    await prisma.integrationKey.updateMany({ where: { integrationId: integ.id }, data: { status: 'RETIRED' } });
    expect((await exchangeService(integ, { org: t.extOrg })).status).toBe(401);
    expect(await lastRejection()).toBe('UNKNOWN_KEY');
    await prisma.integrationKey.updateMany({ where: { integrationId: integ.id }, data: { status: 'ACTIVE' } });
    // key rotation: a NEW kid works, the old one is retired
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    await prisma.integrationKey.updateMany({ where: { integrationId: integ.id }, data: { status: 'RETIRED' } });
    await prisma.integrationKey.create({ data: { integrationId: integ.id, kid: 'k2', publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() } });
    expect((await exchangeService(integ, { org: t.extOrg }, { kid: 'k2', key: privateKey })).status).toBe(200);
    expect((await exchangeService(integ, { org: t.extOrg })).status).toBe(401); // old kid retired
    await prisma.integrationClient.update({ where: { id: integ.id }, data: { status: 'DISABLED' } });
    expect((await exchangeService(integ, { org: t.extOrg }, { kid: 'k2', key: privateKey })).status).toBe(401);
    expect(await lastRejection()).toBe('INTEGRATION_DISABLED');
  });

  it('unknown organization, unlinked site and a site of another organization are refused (403), nothing is created', async () => {
    expect((await exchangeService(integ, { org: 'nope' })).body.code).toBe('TENANT_NOT_LINKED');
    expect((await exchangeService(integ, { org: t.extOrg, sites: ['s1', 'ghost'] })).body.code).toBe('SITE_NOT_LINKED');
    const other = await provisionTenant(integ, undefined, 'o-');
    // other.extOrg's site 'o-s1' asserted under THIS org
    const cross = await exchangeService(integ, { org: t.extOrg, sites: ['o-s1'] });
    expect(cross.status).toBe(403);
    expect(cross.body.code).toBe('SITE_NOT_LINKED');
    expect(await prisma.authSession.count({ where: { kind: 'SERVICE' } })).toBe(0);
    expect(other.organizationId).not.toBe(t.organizationId);
  });

  it('scopes are intersected with the client restriction; empty grant is refused', async () => {
    await prisma.integrationClient.update({ where: { id: integ.id }, data: { scopes: ['stock.read'] } });
    const res = await exchangeService(integ, { org: t.extOrg, scopes: ['stock.consume', 'stock.read'] });
    expect(res.body.scopes).toEqual(['stock.read']);
    const none = await exchangeService(integ, { org: t.extOrg, scopes: ['stock.consume'] });
    expect(none.status).toBe(403);
    expect(none.body.code).toBe('SERVICE_SCOPE_DENIED');
  });

  it('link suspended / revoked service access / closed org refuse the exchange', async () => {
    await prisma.integrationTenantLink.updateMany({ data: { serviceAccessEnabled: false } });
    expect((await exchangeService(integ, { org: t.extOrg })).body.code).toBe('SERVICE_ACCESS_DISABLED');
    await prisma.integrationTenantLink.updateMany({ data: { serviceAccessEnabled: true, status: 'SUSPENDED' } });
    expect((await exchangeService(integ, { org: t.extOrg })).body.code).toBe('TENANT_SUSPENDED');
    await prisma.integrationTenantLink.updateMany({ data: { status: 'ACTIVE' } });
    await prisma.organization.update({ where: { id: t.organizationId }, data: { status: 'CLOSED' } });
    expect((await exchangeService(integ, { org: t.extOrg })).body.code).toBe('ORGANIZATION_CLOSED');
  });
});

describe('service session calls', () => {
  it('consume writes as the service user with the originating human attributed (ledger + audit + feed)', async () => {
    const { token, userId } = await serviceToken(integ, { org: t.extOrg, act: 'noramedi-user-7' });
    const a = await item({ currentStock: 10 });
    const res = await consume(token, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 3 }] });
    expect(res.status).toBe(200);
    const tx = await prisma.inventoryTransaction.findFirstOrThrow({ where: { itemId: a.id } });
    expect(tx).toMatchObject({ performedById: userId, externalActorRef: 'noramedi-user-7', externalSource: 'noramedi' });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'stock.consumed' } });
    expect(audit).toMatchObject({ actorType: 'INTEGRATION_SERVICE', actorUserId: userId, integrationId: integ.id });
    expect(audit.metadata).toMatchObject({ service: true, onBehalfOf: 'noramedi-user-7' });
    const feed = await svc(token).get('/api/integration/v1/movements');
    expect(feed.status).toBe(200);
    expect(feed.body.movements).toHaveLength(1);
    expect(feed.body.movements[0].performedByExternalSubject).toBe('noramedi-user-7');
    // v1.2 feed actor: the human (act), never the service user; NoraStock's own notes, unit and base quantity as stored
    expect(feed.body.movements[0]).toMatchObject({ actorExternalSubject: 'noramedi-user-7', notes: tx.notes, unitId: tx.unitId, quantityInBaseUnit: 3 });
    expect(feed.body.movements[0].actorExternalSubject).not.toBe(userId);
    expect(feed.body.movements[0].unitCost).toBeNull(); // no stock.cost.read
  });

  it('commit / release / reverse work with the matching scopes and attribute the originating human', async () => {
    const owner = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'owner' });
    const a = await item({ currentStock: 10 });
    const r1 = await svc(owner.token).post('/api/integration/v1/reservations').send({ siteRef: 's1', idempotencyKey: key(), external: ext('p-res'), lines: [{ itemId: a.id, quantity: 2 }] });
    expect(r1.status).toBe(201);
    const { token } = await serviceToken(integ, { org: t.extOrg, act: 'u-9' });
    const c = await svc(token).post(`/api/integration/v1/reservations/${r1.body.reservationGroupId}/commit?siteRef=s1`).send({ idempotencyKey: key() });
    expect(c.status).toBe(200);
    const mv = await prisma.inventoryTransaction.findUniqueOrThrow({ where: { id: c.body.movements[0].movementId } });
    expect(mv.externalActorRef).toBe('u-9');
    const rev = await svc(token).post('/api/integration/v1/reversals?siteRef=s1').send({ idempotencyKey: key(), originalMovementId: mv.id, reason: 'correction' });
    expect(rev.status).toBe(200);
    expect((await prisma.inventoryTransaction.findUniqueOrThrow({ where: { id: rev.body.reversalMovementId } })).externalActorRef).toBe('u-9');
    const r2 = await svc(owner.token).post('/api/integration/v1/reservations').send({ siteRef: 's1', idempotencyKey: key(), external: ext('p-res2'), lines: [{ itemId: a.id, quantity: 1 }] });
    const rel = await svc(token).post(`/api/integration/v1/reservations/${r2.body.reservationGroupId}/release?siteRef=s1`).send({ idempotencyKey: key() });
    expect(rel.status).toBe(200);
    expect((await prisma.auditLog.findFirstOrThrow({ where: { action: 'stock.reservation.released', actorType: 'INTEGRATION_SERVICE' } })).metadata).toMatchObject({ onBehalfOf: 'u-9' });
  });

  it('items lookup honours stock.cost.read', async () => {
    const a = await item({ currentStock: 4, unitCost: 3 });
    const plain = await serviceToken(integ, { org: t.extOrg });
    expect((await svc(plain.token).get('/api/integration/v1/items').query({ siteRef: 's1', ids: a.id })).body.items[0].unitCost).toBeNull();
    const costed = await serviceToken(integ, { org: t.extOrg, scopes: ['stock.read', 'stock.cost.read'] });
    expect((await svc(costed.token).get('/api/integration/v1/items').query({ siteRef: 's1', ids: a.id })).body.items[0].unitCost).toBe(3);
  });

  it('scope violations: reservation creation (humans only) and missing per-endpoint scopes are 403', async () => {
    const a = await item({ currentStock: 10 });
    const readOnly = await serviceToken(integ, { org: t.extOrg, scopes: ['stock.read'] });
    expect((await consume(readOnly.token, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 1 }] })).body.code).toBe('SERVICE_SCOPE_DENIED');
    const full = await serviceToken(integ, { org: t.extOrg });
    const reserve = await svc(full.token).post('/api/integration/v1/reservations').send({ siteRef: 's1', idempotencyKey: key(), external: ext(), lines: [{ itemId: a.id, quantity: 1 }] });
    expect(reserve.status).toBe(403);
    expect(reserve.body.code).toBe('SERVICE_SCOPE_DENIED');
    const noReverse = await serviceToken(integ, { org: t.extOrg, scopes: ['stock.consume'] });
    expect((await svc(noReverse.token).post('/api/integration/v1/reversals?siteRef=s1').send({ idempotencyKey: key(), originalMovementId: randomUUID(), reason: 'x' })).status).toBe(403);
    expect(await prisma.inventoryTransaction.count()).toBe(0);
  });

  it('a service session is refused on every native route (admin, members, API keys, exports, inventory UI)', async () => {
    const { token } = await serviceToken(integ, { org: t.extOrg });
    for (const [method, url] of [
      ['get', '/api/v1/auth/me'],
      ['get', `/api/v1/organizations/${t.organizationId}/members`],
      ['get', `/api/v1/organizations/${t.organizationId}/api-keys`],
      ['post', `/api/v1/organizations/${t.organizationId}/api-keys`],
      ['get', `/api/v1/organizations/${t.organizationId}/integrations`],
      ['get', `/api/v1/inventory/items?siteId=${t.s1}`],
      ['get', '/api/v1/platform/organizations'],
    ] as const) {
      const res = await api(token)[method](url);
      expect(res.status, `${method} ${url}`).toBe(403);
      expect(res.body.code, `${method} ${url}`).toBe('SERVICE_SESSION_SCOPE_DENIED');
    }
    expect((await api(token).post('/api/v1/auth/refresh').send({})).status).toBeGreaterThanOrEqual(400);
  });

  it('cross-tenant and unlinked sites: a service session for org A can never touch org B or a site it did not assert', async () => {
    const b = await provisionTenant(integ, undefined, 'b-');
    const bItem = await createItem(b.s1, b.organizationId, { currentStock: 5 });
    const { token } = await serviceToken(integ, { org: t.extOrg });
    // org B's site by external ref and by header
    const byRef = await consume(token, { siteRef: 'b-s1', idempotencyKey: key(), lines: [{ itemId: bItem.id, quantity: 1 }] });
    expect(byRef.status).toBe(403);
    expect(byRef.body.code).toBe('SITE_NOT_LINKED');
    const byHeader = await svc(token).post('/api/integration/v1/consume').set('x-site-id', b.s1).send({ external: ext(), idempotencyKey: key(), lines: [{ itemId: bItem.id, quantity: 1 }] });
    expect(byHeader.status).toBe(403);
    // own org, site not asserted in this session (s2 linked but not in the assertion)
    const own2 = await item({ currentStock: 5 }, t.s2);
    const notAsserted = await consume(token, { siteRef: 's2', idempotencyKey: key(), lines: [{ itemId: own2.id, quantity: 1 }] });
    expect(notAsserted.status).toBe(403);
    expect(notAsserted.body.code).toBe('SITE_NOT_LINKED');
    // an item of another site passed under the allowed site: untouched
    const crossItem = await consume(token, { idempotencyKey: key(), lines: [{ itemId: bItem.id, quantity: 1 }], insufficientStockMode: 'warn' });
    expect(crossItem.status).not.toBe(500);
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: bItem.id } })).currentStock).toBe(5);
    // feed: only own org + asserted site; org selector ignored
    const feed = await svc(token).get('/api/integration/v1/movements').set('x-organization-id', b.organizationId);
    expect(feed.status).toBe(200);
    expect(feed.body.movements.every((m: { siteId: string }) => m.siteId === t.s1)).toBe(true);
  });

  it('feed only covers the asserted sites', async () => {
    const o1 = await item({ currentStock: 5 });
    const o2 = await item({ currentStock: 5 }, t.s2);
    const owner = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'owner' });
    await svc(owner.token).post('/api/integration/v1/consume').send({ siteRef: 's1', external: ext('a'), idempotencyKey: key(), lines: [{ itemId: o1.id, quantity: 1 }] });
    await svc(owner.token).post('/api/integration/v1/consume').send({ siteRef: 's2', external: ext('b'), idempotencyKey: key(), lines: [{ itemId: o2.id, quantity: 1 }] });
    const one = await serviceToken(integ, { org: t.extOrg });
    expect((await svc(one.token).get('/api/integration/v1/movements')).body.movements).toHaveLength(1);
    const both = await serviceToken(integ, { org: t.extOrg, sites: ['s1', 's2'] });
    expect((await svc(both.token).get('/api/integration/v1/movements')).body.movements).toHaveLength(2);
  });

  it('suspended organization: reads work, writes 423 ORGANIZATION_SUSPENDED (park & retry), nothing is written; resume recovers', async () => {
    const a = await item({ currentStock: 10 });
    const { token } = await serviceToken(integ, { org: t.extOrg });
    await prisma.organization.update({ where: { id: t.organizationId }, data: { status: 'SUSPENDED' } });
    const w = await consume(token, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 1 }] });
    expect(w.status).toBe(423);
    expect(w.body.code).toBe('ORGANIZATION_SUSPENDED');
    expect((await svc(token).get('/api/integration/v1/movements')).status).toBe(200);
    expect(await prisma.inventoryTransaction.count()).toBe(0);
    await prisma.organization.update({ where: { id: t.organizationId }, data: { status: 'ACTIVE' } });
    expect((await consume(token, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 1 }] })).status).toBe(200);
  });

  it('live revocation: closed org, suspended link, disabled service access, disabled client, unlinked site cut an existing token at once', async () => {
    const a = await item({ currentStock: 10 });
    const { token } = await serviceToken(integ, { org: t.extOrg });
    const go = () => consume(token, { idempotencyKey: key(), lines: [{ itemId: a.id, quantity: 1 }] });
    expect((await go()).status).toBe(200);

    await prisma.integrationTenantLink.updateMany({ data: { serviceAccessEnabled: false } });
    expect((await go()).body.code).toBe('SERVICE_ACCESS_DISABLED');
    await prisma.integrationTenantLink.updateMany({ data: { serviceAccessEnabled: true, status: 'SUSPENDED' } });
    expect((await go()).body.code).toBe('TENANT_SUSPENDED');
    await prisma.integrationTenantLink.updateMany({ data: { status: 'ACTIVE' } });
    expect((await go()).status).toBe(200);

    await prisma.integrationSiteLink.deleteMany({ where: { siteId: t.s1 } });
    expect((await go()).body.code).toBe('SITE_NOT_LINKED');

    await prisma.organization.update({ where: { id: t.organizationId }, data: { status: 'CLOSED' } });
    expect((await go()).body.code).toBe('ORGANIZATION_CLOSED');
    await prisma.organization.update({ where: { id: t.organizationId }, data: { status: 'ACTIVE' } });

    await prisma.integrationClient.update({ where: { id: integ.id }, data: { status: 'DISABLED' } });
    expect((await go()).status).toBe(401);
  });

  it('expired session and revoked session are refused', async () => {
    const { token, userId } = await serviceToken(integ, { org: t.extOrg });
    await prisma.authSession.updateMany({ where: { userId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await svc(token).get('/api/integration/v1/movements')).status).toBe(401);
    const fresh = await serviceToken(integ, { org: t.extOrg });
    await prisma.authSession.updateMany({ where: { userId }, data: { expiresAt: new Date(Date.now() + 60_000), revokedAt: new Date() } });
    expect((await svc(fresh.token).get('/api/integration/v1/movements')).status).toBe(401);
  });

  it('owner switch: service-access disable revokes service sessions, interactive flows are unaffected; suspend revokes service sessions too', async () => {
    const owner = await createMember(t.organizationId, { role: 'OWNER', allSites: true });
    const { token } = await serviceToken(integ, { org: t.extOrg });
    const human = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'owner' });
    expect((await svc(token).get('/api/integration/v1/movements')).status).toBe(200);
    const off = await api(owner.token).post(`/api/v1/organizations/${t.organizationId}/integrations/${integ.id}/service-access`).send({ enabled: false });
    expect(off.status).toBe(200);
    expect(off.body.sessionsRevoked).toBe(1);
    expect((await svc(token).get('/api/integration/v1/movements')).status).toBe(401);
    expect((await exchangeService(integ, { org: t.extOrg })).body.code).toBe('SERVICE_ACCESS_DISABLED');
    expect((await svc(human.token).get('/api/integration/v1/movements')).status).toBe(200);
    expect((await api(owner.token).post(`/api/v1/organizations/${t.organizationId}/integrations/${integ.id}/service-access`).send({ enabled: 'yes' })).status).toBe(400);
    await api(owner.token).post(`/api/v1/organizations/${t.organizationId}/integrations/${integ.id}/service-access`).send({ enabled: true });
    const again = await serviceToken(integ, { org: t.extOrg });
    expect((await api(owner.token).post(`/api/v1/organizations/${t.organizationId}/integrations/${integ.id}/suspend`).send({})).status).toBe(200);
    expect((await svc(again.token).get('/api/integration/v1/movements')).status).toBe(401);
    expect(await prisma.auditLog.count({ where: { action: 'integration.service_access.disabled' } })).toBe(1);
  });

  it('the service user is not listable as a member', async () => {
    const owner = await createMember(t.organizationId, { role: 'OWNER', allSites: true });
    await serviceToken(integ, { org: t.extOrg });
    const list = await api(owner.token).get(`/api/v1/organizations/${t.organizationId}/members`);
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toContain('service.norastock.invalid');
  });
});
