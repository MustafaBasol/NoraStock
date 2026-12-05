/**
 * NORASTOCK-012 concurrency / traceability security review:
 *  - races between token exchange (including the reuse path and the lock-timeout FALLBACK) and every authorization-revoking change,
 *  - existing-session reuse vs explicit revocation, session cleanup vs token validation,
 *  - the durable per-session security trace that replaced the per-exchange AuditLog row.
 * Invariant under test: a state change that commits can never be outlived by ANY token (issued before, during or after it; reused,
 * created or fallback), because authenticate() + the route guard re-read live state on every request; fallback/reuse only decide how a
 * session ROW is found or created, never what it is allowed to do.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { createMember } from '../../support/factories.js';
import { createIntegration, createItem, exchangeService, mintService, provisionTenant, serviceToken, type TestIntegration } from '../integration/helpers.js';
import { cleanupServiceSessions } from '../../../src/retention/serviceSessionCleanup.js';
import { renderServiceSessionCounters, resetServiceSessionCounters } from '../../../src/observability/serviceSessionMetrics.js';
import { __resetIntegrationRateLimiter } from '../../../src/integration/integrationRoutes.js';

let integ: TestIntegration;
let t: Awaited<ReturnType<typeof provisionTenant>>;
let item: { id: string };
const H = 3_600_000;
const sidOf = (token: string) => (jwt.decode(token) as { sid: string }).sid;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const readItems = (token: string) => api(token).get('/api/integration/v1/items').query({ siteRef: 's1' });
const consume = (token: string) =>
  api(token).post('/api/integration/v1/consume').send({ siteRef: 's1', idempotencyKey: `k-${randomUUID()}`, external: { source: 'noramedi', refType: 'treatment_procedure', refId: randomUUID(), groupRef: 'g', serviceRef: 's' }, lines: [{ itemId: item.id, quantity: 1 }] });
const linkRow = () => prisma.integrationTenantLink.findFirstOrThrow({ where: { organizationId: t.organizationId } });
async function stockSnapshot() {
  return { stock: (await prisma.inventoryItem.findMany({ select: { id: true, currentStock: true }, orderBy: { id: 'asc' } })).map((i) => `${i.id}:${i.currentStock}`), tx: await prisma.inventoryTransaction.count(), idem: await prisma.idempotencyRecord.count() };
}

beforeEach(async () => {
  await resetDatabase();
  __resetIntegrationRateLimiter();
  resetServiceSessionCounters();
  integ = await createIntegration({ webhookUrl: 'http://127.0.0.1:9/hook', webhookSecret: 'whsec_test' });
  t = await provisionTenant(integ);
  item = await createItem(t.s1, t.organizationId, { currentStock: 1000 });
});
afterAll(() => prisma.$disconnect());

/** Every state change below must leave NO token usable (writes included). org SUSPENDED is the contract's park-and-retry state. */
const REVOKING: Array<{ name: string; apply: () => Promise<unknown>; reads: number; writes: number; exchangeAfter: number }> = [
  { name: 'organization CLOSED', apply: () => prisma.organization.update({ where: { id: t.organizationId }, data: { status: 'CLOSED' } }), reads: 403, writes: 403, exchangeAfter: 403 },
  { name: 'organization SUSPENDED (reads open, writes 423)', apply: () => prisma.organization.update({ where: { id: t.organizationId }, data: { status: 'SUSPENDED' } }), reads: 200, writes: 423, exchangeAfter: 200 },
  { name: 'entitlement revoked', apply: () => prisma.organizationEntitlement.upsert({ where: { organizationId_featureKey: { organizationId: t.organizationId, featureKey: 'inventory' } }, create: { organizationId: t.organizationId, featureKey: 'inventory', enabled: false }, update: { enabled: false } }), reads: 403, writes: 403, exchangeAfter: 200 },
  { name: 'service identity deactivated', apply: async () => { const rows = await prisma.integrationServiceUser.findMany({ select: { userId: true } }); return prisma.user.updateMany({ where: { id: { in: rows.map((r) => r.userId) } }, data: { isActive: false } }); }, reads: 401, writes: 401, exchangeAfter: 403 },
  { name: 'signing key retired', apply: () => prisma.integrationKey.updateMany({ where: { integrationId: integ.id, kid: 'k1' }, data: { status: 'RETIRED', retiredAt: new Date() } }), reads: 401, writes: 401, exchangeAfter: 401 },
  { name: 'service access disabled', apply: async () => prisma.integrationTenantLink.update({ where: { id: (await linkRow()).id }, data: { serviceAccessEnabled: false } }), reads: 403, writes: 403, exchangeAfter: 403 },
];

describe('token exchange racing an authorization-revoking change', () => {
  it.each(REVOKING.map((r) => [r.name, r] as const))('%s: exchanges before / during / after the change never yield a usable token', async (_n, r) => {
    await serviceToken(integ, { org: t.extOrg }); // a live reusable session exists (the reuse path is exercised too)
    const tokens: string[] = [];
    const exchange = async (delayMs: number) => {
      await sleep(delayMs);
      const res = await exchangeService(integ, { org: t.extOrg });
      if (res.status === 200) tokens.push(res.body.accessToken as string);
      expect([200, 401, 403]).toContain(res.status); // never a 5xx, whatever the interleaving
    };
    const change = async () => {
      await sleep(25);
      await r.apply();
    };
    await Promise.all([...Array.from({ length: 16 }, (_, i) => exchange(i * 6)), change()]);
    await sleep(50);
    const before = await stockSnapshot();
    for (const token of tokens) {
      expect((await readItems(token)).status, `${r.name}: read`).toBe(r.reads);
      expect((await consume(token)).status, `${r.name}: write`).toBe(r.writes);
    }
    if (r.writes !== 200) expect(await stockSnapshot()).toEqual(before); // refused writes changed nothing
    expect((await exchangeService(integ, { org: t.extOrg })).status).toBe(r.exchangeAfter);
  });

  it('reuse racing explicit revocation: a token works exactly when its session is not revoked; revoked sessions are never revived', async () => {
    await serviceToken(integ, { org: t.extOrg });
    const l = await linkRow();
    const tokens: string[] = [];
    await Promise.all([
      ...Array.from({ length: 16 }, async (_, i) => {
        await sleep(i * 5);
        const res = await exchangeService(integ, { org: t.extOrg });
        expect(res.status).toBe(200);
        tokens.push(res.body.accessToken as string);
      }),
      (async () => {
        await sleep(30);
        await prisma.authSession.updateMany({ where: { tenantLinkId: l.id, kind: 'SERVICE', revokedAt: null }, data: { revokedAt: new Date() } });
      })(),
    ]);
    for (const token of tokens) {
      const s = await prisma.authSession.findUniqueOrThrow({ where: { id: sidOf(token) } });
      expect((await readItems(token)).status).toBe(s.revokedAt ? 401 : 200);
    }
    // after the dust settles a new exchange never lands on a revoked row
    const fresh = await serviceToken(integ, { org: t.extOrg });
    expect((await prisma.authSession.findUniqueOrThrow({ where: { id: sidOf(fresh.token) } })).revokedAt).toBeNull();
    expect((await readItems(fresh.token)).status).toBe(200);
  });
});

describe('session cleanup racing token validation', () => {
  it('a live session survives concurrent cleanup runs and keeps answering 200; an expired-beyond-grace token is only ever 401', async () => {
    const live = await serviceToken(integ, { org: t.extOrg });
    const l = await linkRow();
    const filler = await prisma.user.create({ data: { email: `f-${randomUUID()}@race.test`, name: 'f', passwordHash: null, isActive: true } });
    await prisma.authSession.createMany({
      data: Array.from({ length: 3000 }, () => ({ userId: filler.id, kind: 'SERVICE', integrationId: integ.id, tenantLinkId: l.id, refreshTokenHash: randomUUID(), expiresAt: new Date(Date.now() - 48 * H) })),
    });
    const dead = await serviceToken(integ, { org: t.extOrg, act: 'someone-else' });
    await prisma.authSession.update({ where: { id: sidOf(dead.token) }, data: { expiresAt: new Date(Date.now() - 48 * H) } });
    const statusesLive: number[] = [];
    const statusesDead: number[] = [];
    await Promise.all([
      cleanupServiceSessions({ mode: 'on', batchSize: 500, maxBatches: 10 }),
      cleanupServiceSessions({ mode: 'on', batchSize: 500, maxBatches: 10 }),
      (async () => { for (let i = 0; i < 12; i++) { statusesLive.push((await readItems(live.token)).status); } })(),
      (async () => { for (let i = 0; i < 12; i++) { statusesDead.push((await readItems(dead.token)).status); } })(),
    ]);
    expect(statusesLive.every((s) => s === 200)).toBe(true);
    expect(statusesDead.every((s) => s === 401)).toBe(true); // before AND after its row is deleted: never 200, never 5xx
    expect(await prisma.authSession.findUnique({ where: { id: sidOf(live.token) } })).not.toBeNull();
  });
});

describe('lock-timeout fallback cannot bypass lifecycle, revocation, replay or lifetime rules', () => {
  /** Hold the exchange's advisory lock so that the next exchange waits lock_timeout (1.5 s) and falls back. */
  async function holdLock(): Promise<() => Promise<void>> {
    const first = await exchangeService(integ, { org: t.extOrg });
    expect(first.status).toBe(200);
    const sess = await prisma.authSession.findUniqueOrThrow({ where: { id: sidOf(first.body.accessToken) } });
    const key = `norastock:svc-session:${sess.userId}|${sess.tenantLinkId}|k1`;
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    const holder = prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
      await held;
    }, { timeout: 30_000 });
    await sleep(300);
    return async () => { release(); await holder; };
  }

  it.each(REVOKING.filter((r) => r.name !== 'signing key retired' && r.name !== 'service identity deactivated').map((r) => [r.name, r] as const))(
    '%s while the exchange waits on the lock: the fallback session exists but is refused like any other token',
    async (_n, r) => {
      const release = await holdLock();
      const waiting = exchangeService(integ, { org: t.extOrg }).then((r) => r); // verified OK, then blocks on the advisory lock (.then dispatches the request now)
      await sleep(400);
      await r.apply(); // the state changes WHILE it waits
      const res = await waiting;
      await release();
      expect(res.status).toBe(200); // the exchange passed its checks before the change; the token is still worthless afterwards:
      const before = await stockSnapshot();
      expect((await readItems(res.body.accessToken)).status).toBe(r.reads);
      expect((await consume(res.body.accessToken)).status).toBe(r.writes);
      if (r.writes !== 200) expect(await stockSnapshot()).toEqual(before);
    },
  );

  it('key retirement / service identity deactivation while waiting: the fallback token is refused', async () => {
    for (const r of REVOKING.filter((x) => x.name === 'signing key retired' || x.name === 'service identity deactivated')) {
      await resetDatabase();
      __resetIntegrationRateLimiter();
      integ = await createIntegration({ webhookUrl: 'http://127.0.0.1:9/hook', webhookSecret: 'whsec_test' });
      t = await provisionTenant(integ);
      item = await createItem(t.s1, t.organizationId, { currentStock: 10 });
      const release = await holdLock();
      const waiting = exchangeService(integ, { org: t.extOrg }).then((x) => x);
      await sleep(400);
      await r.apply();
      const res = await waiting;
      await release();
      expect(res.status).toBe(200);
      expect((await readItems(res.body.accessToken)).status).toBe(401);
      expect((await consume(res.body.accessToken)).status).toBe(401);
    }
  });

  it('a fallback session carries EXACTLY the verified grants, the original (15 min, never extended) expiry, the signing key and actor; the event is marked; the metric counts it; the assertion stays single-use', async () => {
    const release = await holdLock();
    const jws = mintService(integ, { org: t.extOrg, act: 'user-77' });
    const fb = api().post('/api/integration/v1/token').send({ assertion: jws });
    const res = await fb;
    await release();
    expect(res.status).toBe(200);
    const row = await prisma.authSession.findUniqueOrThrow({ where: { id: sidOf(res.body.accessToken) } });
    expect(row).toMatchObject({ kind: 'SERVICE', integrationId: integ.id, assertionKid: 'k1', actorRef: 'user-77', serviceSiteIds: [t.s1], tenantLinkId: (await linkRow()).id, revokedAt: null });
    expect(row.serviceScopes.sort()).toEqual(['stock.commit', 'stock.consume', 'stock.read', 'stock.release', 'stock.reverse']);
    const lifetime = row.expiresAt.getTime() - row.createdAt.getTime();
    expect(lifetime).toBeLessThanOrEqual(15 * 60_000 + 1000);
    expect((jwt.decode(res.body.accessToken) as { exp: number }).exp * 1000).toBeLessThanOrEqual(row.expiresAt.getTime() + 1000); // token never outlives the session
    const ev = await prisma.operationalAuditEvent.findUniqueOrThrow({ where: { id: row.id } });
    expect(ev.metadata).toMatchObject({ fallback: true, kid: 'k1', onBehalfOf: 'user-77', sessionId: row.id });
    expect(renderServiceSessionCounters().join('\n')).toContain('norastock_service_token_exchanges_total{outcome="session_fallback"} 1');
    const replay = await api().post('/api/integration/v1/token').send({ assertion: jws });
    expect(replay.status).toBe(401);
    expect(replay.body.code).toBe('ASSERTION_REPLAYED');
    // tenant / site isolation: the fallback token cannot touch another organization's clinic
    const other = await provisionTenant(integ, undefined, 'o-');
    const otherItem = await createItem(other.s1, other.organizationId, { currentStock: 5 });
    const x = await api(res.body.accessToken).post('/api/integration/v1/consume').send({ siteRef: 'o-s1', idempotencyKey: `k-${randomUUID()}`, external: { source: 'noramedi', refType: 'treatment_procedure', refId: 'x', groupRef: 'g', serviceRef: 's' }, lines: [{ itemId: otherItem.id, quantity: 1 }] });
    expect(x.status).toBe(403);
  });

  it('fallback creation is bounded: N exchanges blocked on the lock produce at most N sessions (never more), none fail, all drain through cleanup', async () => {
    const release = await holdLock();
    const N = 12;
    const started = Date.now();
    const results = await Promise.all(Array.from({ length: N }, () => exchangeService(integ, { org: t.extOrg })));
    await release();
    const elapsed = Date.now() - started;
    expect(results.filter((r) => r.status === 200).length).toBe(N);
    const sessions = await prisma.authSession.findMany({ where: { kind: 'SERVICE' } });
    expect(sessions.length).toBeLessThanOrEqual(N + 1); // + the lock-holding first session
    expect(await prisma.operationalAuditEvent.count()).toBe(sessions.length); // one event per created session
    expect(elapsed).toBeLessThan(15_000); // each waiter is bounded by lock_timeout + one independent create
    // the cleanup capacity handles them like any other session once they age out
    await prisma.authSession.updateMany({ where: { kind: 'SERVICE' }, data: { expiresAt: new Date(Date.now() - 48 * H) } });
    const run = await cleanupServiceSessions({ mode: 'on', batchSize: 1000, maxBatches: 20 });
    expect(run.rowsAffected).toBe(sessions.length);
    expect(await prisma.authSession.count({ where: { kind: 'SERVICE' } })).toBe(0);
  });
});

describe('durable per-session security trace (replaces the per-exchange AuditLog row)', () => {
  const ex = (ip: string, act?: string) =>
    api().post('/api/integration/v1/token').set('X-Forwarded-For', ip).set('User-Agent', 'noramedi-worker/1').send({ assertion: mintService(integ, { org: t.extOrg, ...(act ? { act } : {}) }) });

  it('answers who / which tenant & clinic / which actor / which key / when / created-or-reused / from where, with no secrets, bounded by sessions not exchanges', async () => {
    const auditBefore = await prisma.auditLog.count();
    const first = await ex('203.0.113.10', 'user-9');
    expect(first.status).toBe(200);
    for (const ip of ['203.0.113.10', '203.0.113.11', '203.0.113.12', '203.0.113.13', '203.0.113.14', '203.0.113.15', '203.0.113.16']) expect((await ex(ip, 'user-9')).status).toBe(200);
    const sid = sidOf(first.body.accessToken);
    const sess = await prisma.authSession.findUniqueOrThrow({ where: { id: sid } });
    const ev = await prisma.operationalAuditEvent.findUniqueOrThrow({ where: { id: sid } });
    expect(await prisma.operationalAuditEvent.count()).toBe(1); // 8 exchanges, ONE durable row
    expect(await prisma.auditLog.count()).toBe(auditBefore + 1); // only the one-time service-identity creation; none per exchange
    expect(ev).toMatchObject({ organizationId: t.organizationId, siteId: t.s1, integrationId: integ.id, actorUserId: sess.userId, action: 'integration.service.session.established', entityType: 'IntegrationTenantLink', entityId: sess.tenantLinkId });
    const m = ev.metadata as Record<string, unknown>;
    expect(m).toMatchObject({ sessionId: sid, kid: 'k1', onBehalfOf: 'user-9', ip: '203.0.113.10', userAgent: 'noramedi-worker/1', siteIds: [t.s1], reuseCount: 7 });
    expect(m.scopes).toEqual(expect.arrayContaining(['stock.read', 'stock.consume']));
    expect(new Date(m.lastReusedAt as string).getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(new Date(m.expiresAt as string).getTime()).toBe(sess.expiresAt.getTime());
    expect((m.reuseIps as string[]).length).toBe(5); // bounded distinct set (7 distinct IPs seen, 5 kept)
    expect((m.reuseIps as string[])[0]).toBe('203.0.113.10');
    // no tokens, assertions, keys or credentials anywhere in the durable trace
    const dump = JSON.stringify(ev);
    expect(dump).not.toContain(first.body.accessToken);
    expect(dump).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}/);
    expect(dump.toLowerCase()).not.toMatch(/secret|password|private|refresh/);
  });

  it('revocation stays traceable: the session row carries revokedAt and the protected AuditLog records the cause and how many sessions it cut', async () => {
    const owner = await createMember(t.organizationId, { role: 'OWNER', allSites: true });
    const tok = await serviceToken(integ, { org: t.extOrg });
    expect((await api(owner.token).post(`/api/v1/organizations/${t.organizationId}/integrations/${integ.id}/service-access`).send({ enabled: false })).status).toBe(200);
    const sess = await prisma.authSession.findUniqueOrThrow({ where: { id: sidOf(tok.token) } });
    expect(sess.revokedAt).not.toBeNull();
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'integration.service_access.disabled' } });
    expect(audit.metadata).toMatchObject({ sessionsRevoked: 1 });
    expect(audit.createdAt.getTime()).toBeLessThanOrEqual(sess.revokedAt!.getTime() + 2000);
    // the event of that session still says what was granted (until the retention window ends)
    expect((await prisma.operationalAuditEvent.findUniqueOrThrow({ where: { id: sess.id } })).metadata).toMatchObject({ kid: 'k1' });
  });

  it('failed and suspicious exchanges (replay, forged signature) keep their protected AuditLog evidence; reuse adds none; the trigger still protects them', async () => {
    const jws = mintService(integ, { org: t.extOrg });
    expect((await api().post('/api/integration/v1/token').send({ assertion: jws })).status).toBe(200);
    expect((await api().post('/api/integration/v1/token').send({ assertion: jws })).status).toBe(401); // replay
    const forged = mintService(integ, { org: t.extOrg }, { key: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey });
    expect((await api().post('/api/integration/v1/token').send({ assertion: forged })).status).toBe(401);
    const rows = await prisma.auditLog.findMany({ where: { action: 'integration.service.token.rejected' }, orderBy: { createdAt: 'asc' } });
    expect(rows.length).toBe(2);
    expect(rows.map((r) => (r.metadata as { reason?: string }).reason).sort()).toEqual(expect.arrayContaining([expect.any(String), expect.any(String)]));
    const auditBefore = await prisma.auditLog.count();
    for (let i = 0; i < 10; i++) expect((await exchangeService(integ, { org: t.extOrg })).status).toBe(200); // 10 reused exchanges
    expect(await prisma.auditLog.count()).toBe(auditBefore); // reuse writes nothing to the protected ledger
    await expect(prisma.auditLog.delete({ where: { id: rows[0]!.id } })).rejects.toThrow();
  });
});
