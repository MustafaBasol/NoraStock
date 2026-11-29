/** Regression tests for the security-review findings owned by the platform/auth workstream (M1, M5, M6, M9, H1 export, H2 admin, L1, L12). */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { resetDatabase, prisma } from '../../support/db.js';
import { createMember, createOrganization, createTenantWithRoles } from '../../support/factories.js';
import { signAccessToken } from '../../../src/auth/tokens.js';
import { randomToken, sha256 } from '../../../src/lib/crypto.js';
import { pruneRefreshTombstones, rotateRefreshToken, issueSession } from '../../../src/auth/sessions.js';
import { __resetAuthRateLimiters } from '../../../src/platform/auth.js';
import { hashSubjectRef } from '../../../src/integration/subjectErasure.js';
import { api } from './_app.js';

afterAll(() => prisma.$disconnect());
beforeEach(async () => {
  await resetDatabase();
  __resetAuthRateLimiters();
});

async function createIntegrationRow(kind = 'NORAMEDI') {
  return prisma.integrationClient.create({ data: { kind, name: 'Int', issuer: `https://int.test/${randomUUID()}` } });
}

/** A federated/delegated session token bound to an integration. */
async function integrationSessionToken(userId: string, integrationId: string, kind: 'FEDERATED' | 'DELEGATED' = 'FEDERATED') {
  const s = await prisma.authSession.create({
    data: { userId, kind, integrationId, refreshTokenHash: sha256(randomToken()), expiresAt: new Date(Date.now() + 3_600_000) },
  });
  return { sessionId: s.id, token: signAccessToken({ sub: userId, sid: s.id, amr: 'fed' }) };
}

describe('M1: federated / delegated sessions cannot run organization administration', () => {
  it.each(['FEDERATED', 'DELEGATED'] as const)('%s OWNER session gets 403 NATIVE_SESSION_REQUIRED on admin routes; reads stay allowed', async (kind) => {
    const t = await createTenantWithRoles(['OWNER', 'VIEWER'], { features: { 'api.access': true } });
    const integ = await createIntegrationRow();
    const owner = t.members.OWNER;
    const fed = await integrationSessionToken(owner.user.id, integ.id, kind);
    const base = `/api/v1/organizations/${t.org.id}`;
    const viewerMembershipId = t.members.VIEWER.membership.id;

    const calls = [
      api(fed.token).post(`${base}/close`).send({}),
      api(fed.token).post(`${base}/api-keys`).send({ name: 'k', role: 'VIEWER' }),
      api(fed.token).delete(`${base}/api-keys/${randomUUID()}`),
      api(fed.token).post(`${base}/invitations`).send({ email: 'x@example.com', role: 'VIEWER', siteIds: [t.site.id] }),
      api(fed.token).delete(`${base}/invitations/${randomUUID()}`),
      api(fed.token).patch(`${base}/members/${viewerMembershipId}`).send({ status: 'DISABLED' }),
      api(fed.token).delete(`${base}/members/${viewerMembershipId}`),
      api(fed.token).get(`${base}/export`),
      api(fed.token).post(`${base}/sites`).send({ name: 'New' }),
      api(fed.token).patch(`${base}/sites/${t.site.id}`).send({ name: 'Renamed' }),
      api(fed.token).post(`${base}/sites/${t.site.id}/deactivate`).send({}),
      api(fed.token).patch(base).send({ name: 'Hijacked' }),
    ];
    for (const res of await Promise.all(calls)) {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('NATIVE_SESSION_REQUIRED');
    }
    // nothing changed
    const org = await prisma.organization.findUniqueOrThrow({ where: { id: t.org.id } });
    expect(org.status).toBe('ACTIVE');
    expect((await prisma.membership.findUniqueOrThrow({ where: { id: viewerMembershipId } })).status).toBe('ACTIVE');
    // reads of the context still work
    expect((await api(fed.token).get(`${base}/context`)).status).toBe(200);
    // the same OWNER natively is unaffected
    expect((await api(owner.token).patch(base).send({ name: 'Native Rename' })).status).toBe(200);
  });
});

describe('M5: refresh-token reuse detection (tombstones)', () => {
  it('replaying a rotated-away token revokes ALL sessions of the user; tombstones are pruned after the refresh TTL', async () => {
    const t = await createTenantWithRoles(['OWNER']);
    const userId = t.members.OWNER.user.id;
    const a = await issueSession(userId, { kind: 'PASSWORD' });
    const other = await issueSession(userId, { kind: 'PASSWORD' });
    const rotated = await rotateRefreshToken(a.refreshToken);
    expect(rotated).not.toBeNull();
    expect(await prisma.refreshTokenTombstone.count({ where: { hash: sha256(a.refreshToken), userId } })).toBe(1);
    // attacker replays the old token
    expect(await rotateRefreshToken(a.refreshToken)).toBeNull();
    expect(await prisma.authSession.count({ where: { userId, revokedAt: null } })).toBe(0);
    expect(await rotateRefreshToken(rotated!.refreshToken)).toBeNull();
    expect(await rotateRefreshToken(other.refreshToken)).toBeNull();
    // unknown (never issued) hash: no effect on other users
    const t2 = await createTenantWithRoles(['OWNER']);
    const live = await issueSession(t2.members.OWNER.user.id, { kind: 'PASSWORD' });
    expect(await rotateRefreshToken(randomToken(48))).toBeNull();
    expect(await prisma.authSession.count({ where: { userId: t2.members.OWNER.user.id, revokedAt: null } })).toBeGreaterThan(0);
    expect(await rotateRefreshToken(live.refreshToken)).not.toBeNull();

    await prisma.refreshTokenTombstone.updateMany({ data: { createdAt: new Date(Date.now() - 31 * 86_400_000) } });
    const before = await prisma.refreshTokenTombstone.count();
    const pruned = await pruneRefreshTombstones();
    expect(pruned).toBeGreaterThan(0);
    expect(await prisma.refreshTokenTombstone.count()).toBe(before - pruned);
  });
});

describe('M9: API key scopes', () => {
  async function keyFor(scopes: string[]) {
    const t = await createTenantWithRoles(['OWNER'], { features: { 'api.access': true } });
    const res = await api(t.members.OWNER.token).post(`/api/v1/organizations/${t.org.id}/api-keys`).send({ name: 'k', role: 'SITE_MANAGER', siteIds: [t.site.id], scopes });
    return { t, res };
  }

  it('rejects unknown scope values at creation', async () => {
    const { res } = await keyFor(['admin']);
    expect(res.status).toBe(400);
    expect((await keyFor(['read', 'write'])).res.status).toBe(201);
  });

  it("scope 'read' → GET ok, writes 403 API_KEY_SCOPE_DENIED; [] and 'write' keep full role permissions", async () => {
    const ro = await keyFor(['read']);
    const key: string = ro.res.body.key;
    const get = await api(key).get('/api/v1/inventory-probe').query({ siteId: ro.t.site.id });
    expect(get.status).toBe(200);
    const post = await api(key).post('/api/v1/inventory-probe').query({ siteId: ro.t.site.id });
    expect(post.status).toBe(403);
    expect(post.body.code).toBe('API_KEY_SCOPE_DENIED');
    expect((await api(key).delete('/api/v1/inventory-probe').query({ siteId: ro.t.site.id })).body.code).toBe('API_KEY_SCOPE_DENIED');

    const full = await keyFor([]);
    expect((await api(full.res.body.key).post('/api/v1/inventory-probe').query({ siteId: full.t.site.id })).status).toBe(200);
    const rw = await keyFor(['read', 'write']);
    expect((await api(rw.res.body.key).post('/api/v1/inventory-probe').query({ siteId: rw.t.site.id })).status).toBe(200);
  });
});

describe('M6 + H1: data export strips external refs and redacts erased subjects', () => {
  async function seed() {
    const t = await createTenantWithRoles(['OWNER', 'ORG_ADMIN']);
    const userId = t.members.OWNER.user.id;
    const item = await prisma.inventoryItem.create({ data: { siteId: t.site.id, organizationId: t.org.id, name: 'Glove', currentStock: 5 } });
    await prisma.inventoryTransaction.create({
      data: {
        siteId: t.site.id, itemId: item.id, type: 'out', quantity: 1, performedById: userId, idempotencyKey: 'noramedi:clinic-1:procedure:PROC-777:completion',
        externalSource: 'noramedi', externalRefType: 'treatment_procedure', externalRefId: 'REF-ID-777', externalGroupRef: 'GROUP-777', externalServiceRef: 'SVC-777',
      },
    });
    await prisma.stockReservation.create({
      data: { siteId: t.site.id, itemId: item.id, quantity: 1, groupId: 'g1', createdById: userId, externalSource: 'noramedi', externalRefType: 'treatment_procedure', externalRefId: 'RES-REF-777', externalGroupRef: 'RES-GROUP-777', externalServiceRef: 'RES-SVC-777' },
    });
    const record = await prisma.inventoryCustodyRecord.create({ data: { siteId: t.site.id, itemId: item.id, qrCode: 'QR1', quantity: 1 } });
    for (const ref of ['SUBJ-KEEP', 'SUBJ-ERASED']) {
      await prisma.inventoryCustodyEvent.create({
        data: { siteId: t.site.id, custodyRecordId: record.id, itemId: item.id, type: 'CONSUMED', toLocation: 'CONSUMED', quantity: 1, actorUserId: userId, subjectRef: ref, externalVisitRef: `VISIT-${ref}`, requestId: randomUUID() },
      });
    }
    await prisma.subjectErasure.create({ data: { organizationId: t.org.id, subjectHash: hashSubjectRef('SUBJ-ERASED') } });
    return t;
  }
  const get = (token: string, url: string) =>
    api(token).get(url).buffer(true).parse((r, cb) => {
      let d = '';
      r.on('data', (c) => (d += c));
      r.on('end', () => cb(null, d));
    });

  it('default export contains none of the external refs', async () => {
    const t = await seed();
    const res = await get(t.members.OWNER.token, `/api/v1/organizations/${t.org.id}/export`);
    expect(res.status).toBe(200);
    const text = res.body as string;
    for (const needle of ['REF-ID-777', 'GROUP-777', 'SVC-777', 'RES-REF-777', 'RES-GROUP-777', 'RES-SVC-777', 'treatment_procedure', 'SUBJ-KEEP', 'SUBJ-ERASED', 'VISIT-', 'PROC-777']) {
      expect(text, needle).not.toContain(needle);
    }
    const bundle = JSON.parse(text);
    expect(bundle.movements[0]).not.toHaveProperty('externalRefId');
    // Review 2 (M2): the source label of an integration-written row is gated too (it is the key that identifies which product wrote it).
    expect(bundle.movements[0]).not.toHaveProperty('externalSource');
    expect(bundle.movements[0]).not.toHaveProperty('referenceId');
  });

  it('OWNER + includeExternalRefs=true includes refs but erased subjects stay redacted; ORG_ADMIN is refused', async () => {
    const t = await seed();
    const url = `/api/v1/organizations/${t.org.id}/export?includeExternalRefs=true`;
    expect((await api(t.members.ORG_ADMIN.token).get(url)).status).toBe(403);
    const res = await get(t.members.OWNER.token, url);
    const bundle = JSON.parse(res.body as string);
    expect(bundle.movements[0].externalRefId).toBe('REF-ID-777');
    expect(bundle.reservations[0].externalGroupRef).toBe('RES-GROUP-777');
    const subjects = bundle.custodyEvents.map((e: { subjectRef: string | null }) => e.subjectRef);
    expect(subjects).toHaveLength(2);
    expect(subjects).toContain('SUBJ-KEEP');
    expect(subjects).toContain(null);
    expect(res.body as string).not.toContain('SUBJ-ERASED');
  });
});

describe('H2: integration disable kills sessions; sessions of a non-ACTIVE integration are invalid', () => {
  async function adminToken() {
    const org = await createOrganization({ name: 'Platform Ops' });
    const m = await createMember(org.id, { role: 'OWNER' });
    await prisma.user.update({ where: { id: m.user.id }, data: { isPlatformAdmin: true } });
    return m.token;
  }

  it('authenticate: integration session → 401 SESSION_INVALID once the integration is not ACTIVE', async () => {
    const t = await createTenantWithRoles(['OWNER']);
    const integ = await createIntegrationRow();
    const fed = await integrationSessionToken(t.members.OWNER.user.id, integ.id, 'DELEGATED');
    expect((await api(fed.token).get('/api/v1/auth/me')).status).toBe(200);
    await prisma.integrationClient.update({ where: { id: integ.id }, data: { status: 'DISABLED' } });
    const res = await api(fed.token).get('/api/v1/auth/me');
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('SESSION_INVALID');
  });

  it('platform admin PATCH status=DISABLED revokes every FEDERATED and DELEGATED session of that integration only', async () => {
    const a = await adminToken();
    const t = await createTenantWithRoles(['OWNER', 'VIEWER']);
    const integ = await createIntegrationRow();
    const other = await createIntegrationRow();
    const f = await integrationSessionToken(t.members.OWNER.user.id, integ.id, 'FEDERATED');
    const d = await integrationSessionToken(t.members.VIEWER.user.id, integ.id, 'DELEGATED');
    const o = await integrationSessionToken(t.members.OWNER.user.id, other.id, 'FEDERATED');
    const res = await api(a).patch(`/api/v1/platform/integrations/${integ.id}`).send({ status: 'DISABLED' });
    expect(res.status).toBe(200);
    expect((await prisma.authSession.findUniqueOrThrow({ where: { id: f.sessionId } })).revokedAt).not.toBeNull();
    expect((await prisma.authSession.findUniqueOrThrow({ where: { id: d.sessionId } })).revokedAt).not.toBeNull();
    expect((await prisma.authSession.findUniqueOrThrow({ where: { id: o.sessionId } })).revokedAt).toBeNull();
  });
});

describe('L1: per-IP login limiter', () => {
  it('blocks one IP after 50 failed logins across DIFFERENT emails', async () => {
    for (let i = 0; i < 50; i++) {
      const r = await api().post('/api/v1/auth/login').send({ email: `nobody-${i}@acme.test`, password: 'wrong-password-1' });
      expect(r.status).toBe(401);
    }
    const blocked = await api().post('/api/v1/auth/login').send({ email: 'nobody-new@acme.test', password: 'wrong-password-1' });
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
  }, 120_000);
});
