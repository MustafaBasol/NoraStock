/**
 * NORASTOCK-012 (real PostgreSQL): service-session lifecycle, secure session reuse, operational audit retention, run lease, metrics.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { createIntegration, exchangeService, provisionTenant, serviceToken, type TestIntegration } from '../integration/helpers.js';
import { revokeServiceSessions } from '../../../src/integration/linkLifecycle.js';
import { cleanupServiceSessions, countEligibleServiceSessions, deleteServiceSessionBatch, serviceSessionCutoff } from '../../../src/retention/serviceSessionCleanup.js';
import { retainOperationalAudit } from '../../../src/retention/operationalAudit.js';
import { startRun, JOB_SERVICE_SESSIONS } from '../../../src/retention/jobRuns.js';
import { runRetention } from '../../../src/retention/runRetention.js';
import { resetServiceSessionCounters } from '../../../src/observability/serviceSessionMetrics.js';
import { config } from '../../../src/config.js';
import { resetRetentionMetricsCache } from '../../../src/observability/retentionMetrics.js';

let integ: TestIntegration;
let t: Awaited<ReturnType<typeof provisionTenant>>;
const H = 3_600_000;
const items = (token: string) => api(token).get('/api/integration/v1/items?siteRef=s1');
const sidOf = (token: string) => (jwt.decode(token) as { sid: string }).sid;

beforeEach(async () => {
  await resetDatabase();
  resetServiceSessionCounters();
  resetRetentionMetricsCache();
  integ = await createIntegration({ webhookUrl: 'http://127.0.0.1:9/hook', webhookSecret: 'whsec_test' });
  t = await provisionTenant(integ);
});
afterAll(() => prisma.$disconnect());

async function link(orgId = t.organizationId) {
  return prisma.integrationTenantLink.findFirstOrThrow({ where: { organizationId: orgId } });
}
async function syntheticUser(kind = 'x') {
  return prisma.user.create({ data: { email: `${kind}-${randomUUID()}@lifecycle.test`, name: kind, passwordHash: null, isActive: true } });
}
type SeedOver = Partial<{ kind: string; integrationId: string | null; tenantLinkId: string | null; expiresAt: Date; revokedAt: Date | null; userId: string }>;
async function seedSession(over: SeedOver = {}) {
  const userId = over.userId ?? (await syntheticUser('seed')).id;
  const l = await link();
  return prisma.authSession.create({
    data: {
      userId,
      kind: over.kind ?? 'SERVICE',
      integrationId: over.integrationId === undefined ? integ.id : over.integrationId,
      tenantLinkId: over.tenantLinkId === undefined ? l.id : over.tenantLinkId,
      refreshTokenHash: randomUUID(),
      expiresAt: over.expiresAt ?? new Date(Date.now() - 48 * H),
      revokedAt: over.revokedAt ?? null,
    },
  });
}

describe('secure service-session reuse', () => {
  it('identical grants reuse ONE session: one row, one operational event, no extension, token never outlives the session', async () => {
    const a = await exchangeService(integ, { org: t.extOrg });
    const b = await exchangeService(integ, { org: t.extOrg });
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(sidOf(b.body.accessToken)).toBe(sidOf(a.body.accessToken));
    expect(b.body.accessToken).not.toBe(a.body.accessToken); // a fresh signed token, same session
    const rows = await prisma.authSession.findMany({ where: { kind: 'SERVICE' } });
    expect(rows).toHaveLength(1);
    const exp = (jwt.decode(b.body.accessToken) as { exp: number }).exp * 1000;
    expect(exp).toBeLessThanOrEqual(rows[0]!.expiresAt.getTime() + 1000);
    expect(b.body.expiresIn).toBeLessThanOrEqual(900);
    expect(await prisma.operationalAuditEvent.count({ where: { action: 'integration.service.session.established' } })).toBe(1);
    // traceability: the created session's event carries kid + origin; the reuse is counted per day (no row per call)
    const ev = await prisma.operationalAuditEvent.findFirstOrThrow({ where: { action: 'integration.service.session.established' } });
    expect(ev.metadata).toMatchObject({ kid: 'k1', sessionId: rows[0]!.id, sites: 1 });
    expect(JSON.stringify(ev.metadata)).not.toMatch(/eyJ|Bearer|refreshToken/); // no token material
    const counter = await prisma.operationalAuditRollup.findFirstOrThrow({ where: { action: 'integration.service.session.reused' } });
    expect(Number(counter.eventCount)).toBe(1);
    expect(counter.organizationId).toBe(t.organizationId);
    // both tokens work
    expect((await items(a.body.accessToken)).status).toBe(200);
    expect((await items(b.body.accessToken)).status).toBe(200);
    // no protected audit row per exchange any more; the identity creation is protected evidence
    expect(await prisma.auditLog.count({ where: { action: 'integration.service.token.exchange' } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: 'integration.service.identity.created' } })).toBe(1);
    // the reused session keeps its original expiry
    const before = rows[0]!.expiresAt.getTime();
    await exchangeService(integ, { org: t.extOrg });
    expect((await prisma.authSession.findUniqueOrThrow({ where: { id: rows[0]!.id } })).expiresAt.getTime()).toBe(before);
  });

  it('different actor / scope set / site set never share a session; the same actor does', async () => {
    const x1 = await exchangeService(integ, { org: t.extOrg, act: 'user-A' });
    const y = await exchangeService(integ, { org: t.extOrg, act: 'user-B' });
    const x2 = await exchangeService(integ, { org: t.extOrg, act: 'user-A' });
    const narrow = await exchangeService(integ, { org: t.extOrg, act: 'user-A', scopes: ['stock.read'] });
    expect(sidOf(x2.body.accessToken)).toBe(sidOf(x1.body.accessToken));
    expect(new Set([sidOf(x1.body.accessToken), sidOf(y.body.accessToken), sidOf(narrow.body.accessToken)]).size).toBe(3);
    // the narrow session really carries the narrow scopes (never the wider reused one)
    expect(narrow.body.scopes).toEqual(['stock.read']);
    const s = await prisma.authSession.findUniqueOrThrow({ where: { id: sidOf(narrow.body.accessToken) } });
    expect(s.serviceScopes).toEqual(['stock.read']);
  });

  it('a session with less than the minimum remaining lifetime, or a revoked / expired one, is not reused', async () => {
    const a = await exchangeService(integ, { org: t.extOrg });
    const sid = sidOf(a.body.accessToken);
    await prisma.authSession.update({ where: { id: sid }, data: { expiresAt: new Date(Date.now() + 60_000) } }); // < 180 s
    const b = await exchangeService(integ, { org: t.extOrg });
    expect(sidOf(b.body.accessToken)).not.toBe(sid);
    await prisma.authSession.update({ where: { id: sidOf(b.body.accessToken) }, data: { revokedAt: new Date() } });
    const c = await exchangeService(integ, { org: t.extOrg });
    expect(sidOf(c.body.accessToken)).not.toBe(sidOf(b.body.accessToken));
    expect((await items(c.body.accessToken)).status).toBe(200);
    expect((await items(b.body.accessToken)).body.code).toBe('SESSION_INVALID');
  });

  it('immediate revocation: revoking the session kills EVERY token minted from it, and a new exchange gets a new session', async () => {
    const a = await serviceToken(integ, { org: t.extOrg });
    const b = await serviceToken(integ, { org: t.extOrg });
    expect(sidOf(a.token)).toBe(sidOf(b.token));
    expect((await items(a.token)).status).toBe(200);
    await prisma.$transaction(async (tx) => revokeServiceSessions(tx, (await link()).id));
    for (const tok of [a.token, b.token]) {
      const r = await items(tok);
      expect(r.status).toBe(401);
      expect(r.body.code).toBe('SESSION_INVALID');
    }
    const c = await serviceToken(integ, { org: t.extOrg });
    expect(sidOf(c.token)).not.toBe(sidOf(a.token));
    expect((await items(c.token)).status).toBe(200);
  });

  it('retiring the signing key, suspending the link and disabling service access stop reused tokens at once; reuse never bypasses the exchange checks', async () => {
    const a = await serviceToken(integ, { org: t.extOrg });
    await prisma.integrationKey.updateMany({ where: { integrationId: integ.id, kid: 'k1' }, data: { status: 'RETIRED', retiredAt: new Date() } });
    expect((await items(a.token)).body.code).toBe('SESSION_INVALID');
    expect((await exchangeService(integ, { org: t.extOrg })).status).toBe(401); // retired kid cannot even exchange
    await prisma.integrationKey.updateMany({ where: { integrationId: integ.id, kid: 'k1' }, data: { status: 'ACTIVE', retiredAt: null } });
    const b = await serviceToken(integ, { org: t.extOrg });
    await prisma.integrationTenantLink.update({ where: { id: (await link()).id }, data: { serviceAccessEnabled: false } });
    const denied = await exchangeService(integ, { org: t.extOrg });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('SERVICE_ACCESS_DISABLED');
    // the already issued (reused-eligible) token is cut by the per-request link check as well
    expect([401, 403]).toContain((await items(b.token)).status);
  });

  /**
   * Equivalence matrix: for every state change that must cut service access, the request made with a REUSED token must be refused
   * exactly like (or harder than) a request from a freshly issued session. Reuse therefore never preserves access that a new exchange
   * would not grant. Every mutation is undone before the next row so the rows are independent.
   */
  const MATRIX: Array<{ name: string; apply: () => Promise<void>; undo: () => Promise<void>; reusedMustFail: boolean }> = [];
  const ctx = () => ({ orgId: t.organizationId, integId: integ.id });
  MATRIX.push(
    { name: 'integration retired', reusedMustFail: true,
      apply: async () => void (await prisma.integrationClient.update({ where: { id: ctx().integId }, data: { status: 'DISABLED' } })),
      undo: async () => void (await prisma.integrationClient.update({ where: { id: ctx().integId }, data: { status: 'ACTIVE' } })) },
    { name: 'organization closed', reusedMustFail: true,
      apply: async () => void (await prisma.organization.update({ where: { id: ctx().orgId }, data: { status: 'CLOSED' } })),
      undo: async () => void (await prisma.organization.update({ where: { id: ctx().orgId }, data: { status: 'ACTIVE' } })) },
    { name: 'tenant link suspended (clinic group)', reusedMustFail: true,
      apply: async () => void (await prisma.integrationTenantLink.update({ where: { id: (await link()).id }, data: { status: 'SUSPENDED' } })),
      undo: async () => void (await prisma.integrationTenantLink.update({ where: { id: (await link()).id }, data: { status: 'ACTIVE' } })) },
    { name: 'service identity disabled', reusedMustFail: true,
      apply: async () => void (await prisma.user.updateMany({ where: { email: { endsWith: '@service.norastock.invalid' } }, data: { isActive: false } })),
      undo: async () => void (await prisma.user.updateMany({ where: { email: { endsWith: '@service.norastock.invalid' } }, data: { isActive: true } })) },
    { name: 'service access disabled', reusedMustFail: true,
      apply: async () => void (await prisma.integrationTenantLink.update({ where: { id: (await link()).id }, data: { serviceAccessEnabled: false } })),
      undo: async () => void (await prisma.integrationTenantLink.update({ where: { id: (await link()).id }, data: { serviceAccessEnabled: true } })) },
    { name: 'signing key retired (rotation)', reusedMustFail: true,
      apply: async () => void (await prisma.integrationKey.updateMany({ where: { integrationId: ctx().integId, kid: 'k1' }, data: { status: 'RETIRED', retiredAt: new Date() } })),
      undo: async () => void (await prisma.integrationKey.updateMany({ where: { integrationId: ctx().integId, kid: 'k1' }, data: { status: 'ACTIVE', retiredAt: null } })) },
    { name: 'entitlements revoked', reusedMustFail: false,
      apply: async () => void (await prisma.organizationEntitlement.updateMany({ where: { organizationId: ctx().orgId }, data: { enabled: false } })),
      undo: async () => void (await prisma.organizationEntitlement.updateMany({ where: { organizationId: ctx().orgId }, data: { enabled: true } })) },
    { name: 'organization suspended (read-only)', reusedMustFail: false,
      apply: async () => void (await prisma.organization.update({ where: { id: ctx().orgId }, data: { status: 'SUSPENDED' } })),
      undo: async () => void (await prisma.organization.update({ where: { id: ctx().orgId }, data: { status: 'ACTIVE' } })) },
  );
  it.each(MATRIX.map((m) => [m.name, m] as const))('revocation equivalence: %s -> reused token is never more permissive than a new session', async (_n, m) => {
    const first = await serviceToken(integ, { org: t.extOrg });
    const reused = await serviceToken(integ, { org: t.extOrg });
    expect(sidOf(reused.token)).toBe(sidOf(first.token)); // really the reuse path
    expect((await items(reused.token)).status).toBe(200);
    await m.apply();
    const reusedAfter = await items(reused.token);
    const fresh = await exchangeService(integ, { org: t.extOrg });
    if (m.reusedMustFail) expect(reusedAfter.status).not.toBe(200);
    if (fresh.status === 200) {
      // the platform still grants a session: the reused token must not be MORE permissive than it
      const freshAfter = await items(fresh.body.accessToken);
      expect(reusedAfter.status).toBe(freshAfter.status);
    } else {
      expect(reusedAfter.status).not.toBe(200); // exchange refused => the old token must be dead as well
    }
    await m.undo();
  });
  it('an expired reusable-looking session is never revived: expiry is not extended and a past-expiry token is refused', async () => {
    const a = await serviceToken(integ, { org: t.extOrg });
    await prisma.authSession.update({ where: { id: sidOf(a.token) }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await items(a.token)).status).toBe(401);
    const b = await serviceToken(integ, { org: t.extOrg });
    expect(sidOf(b.token)).not.toBe(sidOf(a.token));
    const old = await prisma.authSession.findUniqueOrThrow({ where: { id: sidOf(a.token) } });
    expect(old.expiresAt.getTime()).toBeLessThan(Date.now()); // untouched
  });

  it('a stuck advisory lock never fails the exchange: after lock_timeout the caller creates its own session', async () => {
    const first = await exchangeService(integ, { org: t.extOrg });
    const sess = await prisma.authSession.findUniqueOrThrow({ where: { id: sidOf(first.body.accessToken) } });
    const key = `norastock:svc-session:${sess.userId}|${sess.tenantLinkId}|k1`;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const holder = prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
      await held;
    }, { timeout: 20_000 });
    await new Promise((r) => setTimeout(r, 300));
    const started = Date.now();
    const second = await exchangeService(integ, { org: t.extOrg });
    release();
    await holder;
    expect(second.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(6000);
    expect(sidOf(second.body.accessToken)).not.toBe(sidOf(first.body.accessToken)); // fell back to an independent session
    expect((await items(second.body.accessToken)).status).toBe(200);
  });

  it('a replayed assertion is still refused when a reusable session exists', async () => {
    const { mintService } = await import('../integration/helpers.js');
    const jws = mintService(integ, { org: t.extOrg });
    expect((await api().post('/api/integration/v1/token').send({ assertion: jws })).status).toBe(200);
    const again = await api().post('/api/integration/v1/token').send({ assertion: jws });
    expect(again.status).toBe(401);
    expect(again.body.code).toBe('ASSERTION_REPLAYED');
  });

  it('tenants are isolated: another organization of the same integration gets its own session and service user', async () => {
    const other = await provisionTenant(integ, undefined, 'o-');
    const a = await exchangeService(integ, { org: t.extOrg });
    const b = await exchangeService(integ, { org: other.extOrg, sites: ['o-s1'] });
    expect(sidOf(a.body.accessToken)).not.toBe(sidOf(b.body.accessToken));
    expect(a.body.userId).not.toBe(b.body.userId);
    const sb = await prisma.authSession.findUniqueOrThrow({ where: { id: sidOf(b.body.accessToken) } });
    expect(sb.tenantLinkId).toBe((await link(other.organizationId)).id);
    expect(sb.serviceSiteIds).toEqual([other.s1]);
  });

  it('concurrent identical exchanges create exactly ONE session (advisory-locked find-or-create); distinct actors still get distinct sessions', async () => {
    const results = await Promise.all(Array.from({ length: 12 }, () => exchangeService(integ, { org: t.extOrg })));
    expect(results.every((r) => r.status === 200)).toBe(true);
    for (const r of results) expect((await items(r.body.accessToken)).status).toBe(200);
    const rows = await prisma.authSession.findMany({ where: { kind: 'SERVICE' } });
    expect(rows).toHaveLength(1);
    const mixed = await Promise.all(['a', 'b', 'c', 'a', 'b', 'c'].map((act) => exchangeService(integ, { org: t.extOrg, act })));
    expect(mixed.every((r) => r.status === 200)).toBe(true);
    expect(await prisma.authSession.count({ where: { kind: 'SERVICE' } })).toBe(4); // 1 (no actor) + a, b, c
    const rowsAll = await prisma.authSession.findMany({ where: { kind: 'SERVICE' } });
    expect(rowsAll.every((r) => r.serviceSiteIds.join() === t.s1 && r.tenantLinkId)).toBe(true);
    expect(await prisma.operationalAuditEvent.count()).toBe(rowsAll.length); // one event per created session, none per reuse
  });
});

describe('service-session cleanup', () => {
  const now = () => new Date();

  it('deletes ONLY expired-beyond-grace SERVICE rows: user sessions, live sessions, in-grace sessions and unbound rows survive', async () => {
    const eligible = [await seedSession(), await seedSession({ revokedAt: new Date(Date.now() - 49 * H) })];
    const keep = {
      live: await seedSession({ expiresAt: new Date(Date.now() + 10 * 60_000) }),
      liveRevoked: await seedSession({ expiresAt: new Date(Date.now() + 10 * 60_000), revokedAt: new Date() }),
      inGrace: await seedSession({ expiresAt: new Date(Date.now() - 2 * H) }),
      password: await seedSession({ kind: 'PASSWORD', integrationId: null, tenantLinkId: null }),
      federated: await seedSession({ kind: 'FEDERATED', tenantLinkId: null }),
      delegated: await seedSession({ kind: 'DELEGATED', tenantLinkId: null }),
      unboundNoLink: await seedSession({ tenantLinkId: null }),
      unboundNoIntegration: await seedSession({ integrationId: null }),
    };
    const s = await cleanupServiceSessions({ now: now(), mode: 'on', retentionHours: 24, batchSize: 50, maxBatches: 10 });
    expect(s).toMatchObject({ skipped: false, rowsAffected: 2, backlogAfter: 0 });
    expect(await prisma.authSession.count({ where: { id: { in: eligible.map((e) => e.id) } } })).toBe(0);
    for (const [name, row] of Object.entries(keep)) expect(await prisma.authSession.count({ where: { id: row.id } }), name).toBe(1);
    const run = await prisma.retentionJobRun.findUniqueOrThrow({ where: { id: s.runId! } });
    expect(run).toMatchObject({ job: 'service-session-cleanup', mode: 'on', status: 'OK', rowsAffected: 2, backlogAfter: 0 });
    expect(run.finishedAt).not.toBeNull();
  });

  it('dry-run counts and records, deletes nothing', async () => {
    for (let i = 0; i < 5; i++) await seedSession();
    const s = await cleanupServiceSessions({ now: now(), mode: 'dry-run', retentionHours: 24 });
    expect(s).toMatchObject({ mode: 'dry-run', rowsAffected: 5, batches: 0 });
    expect(await prisma.authSession.count({ where: { kind: 'SERVICE' } })).toBe(5);
    expect((await prisma.retentionJobRun.findUniqueOrThrow({ where: { id: s.runId! } })).mode).toBe('dry-run');
  });

  it('is bounded per run (batches x size) and a later run drains the rest; an expired token for a deleted session stays refused', async () => {
    for (let i = 0; i < 230; i++) await seedSession({ expiresAt: new Date(Date.now() - 48 * H - i * 1000) });
    const first = await cleanupServiceSessions({ now: now(), mode: 'on', retentionHours: 24, batchSize: 50, maxBatches: 2 });
    expect(first).toMatchObject({ batches: 2, rowsAffected: 100, backlogAfter: 130 });
    const second = await cleanupServiceSessions({ now: now(), mode: 'on', retentionHours: 24, batchSize: 50, maxBatches: 10 });
    expect(second).toMatchObject({ rowsAffected: 130, backlogAfter: 0 });
    expect(await prisma.authSession.count()).toBe(0);
    // stale-token replay: a (still cryptographically valid) access token whose session row is gone is refused
    const live = await serviceToken(integ, { org: t.extOrg });
    await prisma.authSession.deleteMany({});
    const r = await items(live.token);
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('SESSION_INVALID');
  });

  it('rows locked by another transaction are skipped (SKIP LOCKED), never waited on; the next run deletes them once released', async () => {
    const locked = await seedSession();
    const free = await Promise.all([seedSession(), seedSession(), seedSession()]);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let ready!: () => void;
    const gotLock = new Promise<void>((r) => (ready = r));
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "AuthSession" WHERE id = ${locked.id} FOR UPDATE`;
      ready();
      await held;
    }, { timeout: 20_000 });
    await gotLock;
    const started = Date.now();
    const r = await cleanupServiceSessions({ now: new Date(), mode: 'on', retentionHours: 24 });
    expect(Date.now() - started).toBeLessThan(1500); // did not wait for the 2 s lock_timeout
    expect(r.rowsAffected).toBe(3);
    expect(await prisma.authSession.count({ where: { id: { in: free.map((f) => f.id) } } })).toBe(0);
    expect(await prisma.authSession.count({ where: { id: locked.id } })).toBe(1);
    release();
    await holder;
    expect((await cleanupServiceSessions({ now: new Date(), mode: 'on', retentionHours: 24 })).rowsAffected).toBe(1);
  });

  it('oldest expired rows go first (ORDER BY expiresAt)', async () => {
    const old = await seedSession({ expiresAt: new Date(Date.now() - 100 * H) });
    const newer = await seedSession({ expiresAt: new Date(Date.now() - 30 * H) });
    await cleanupServiceSessions({ now: now(), mode: 'on', retentionHours: 24, batchSize: 50, maxBatches: 1 }); // 50 > 2: both go
    expect(await prisma.authSession.count({ where: { id: { in: [old.id, newer.id] } } })).toBe(0);
    const a = await seedSession({ expiresAt: new Date(Date.now() - 100 * H) });
    const b = await seedSession({ expiresAt: new Date(Date.now() - 90 * H) });
    expect(await deleteServiceSessionBatch(serviceSessionCutoff(now(), 24), 1)).toBe(1);
    expect(await prisma.authSession.count({ where: { id: a.id } })).toBe(0);
    expect(await prisma.authSession.count({ where: { id: b.id } })).toBe(1);
  });

  it('parallel batches (several workers) never double-delete, never error, and together drain the backlog', async () => {
    for (let i = 0; i < 400; i++) await seedSession({ expiresAt: new Date(Date.now() - 48 * H - i) });
    const cutoff = serviceSessionCutoff(now(), 24);
    const results = await Promise.all([1, 2, 3, 4].map(() => deleteServiceSessionBatch(cutoff, 100)));
    const total = results.reduce((a, b) => a + b, 0);
    expect(total).toBeLessThanOrEqual(400);
    expect(await countEligibleServiceSessions(cutoff)).toBe(400 - total);
    while ((await deleteServiceSessionBatch(cutoff, 100)) > 0);
    expect(await prisma.authSession.count()).toBe(0);
  });

  it('two simultaneous runs: one holds the lease, the other is skipped; no failure; nothing deleted twice', async () => {
    for (let i = 0; i < 150; i++) await seedSession({ expiresAt: new Date(Date.now() - 48 * H - i) });
    const [a, b] = await Promise.all([
      cleanupServiceSessions({ now: now(), mode: 'on', retentionHours: 24, batchSize: 50, maxBatches: 10 }),
      cleanupServiceSessions({ now: now(), mode: 'on', retentionHours: 24, batchSize: 50, maxBatches: 10 }),
    ]);
    expect(a.rowsAffected + b.rowsAffected).toBe(150);
    expect(await prisma.authSession.count()).toBe(0);
    expect(await prisma.retentionJobRun.count({ where: { status: 'RUNNING' } })).toBe(0);
    expect(await prisma.retentionJobRun.count({ where: { status: 'FAILED' } })).toBe(0);
  });

  it('interruption recovery: a RUNNING run with a stale heartbeat is marked INTERRUPTED and the next run takes over; a fresh one blocks', async () => {
    await seedSession();
    const stale = await prisma.retentionJobRun.create({ data: { job: JOB_SERVICE_SESSIONS, mode: 'on', status: 'RUNNING', startedAt: new Date(Date.now() - 2 * H), heartbeatAt: new Date(Date.now() - 2 * H) } });
    const s = await cleanupServiceSessions({ now: now(), mode: 'on', retentionHours: 24, leaseSeconds: 900 });
    expect(s).toMatchObject({ skipped: false, interruptedRuns: 1, rowsAffected: 1 });
    expect((await prisma.retentionJobRun.findUniqueOrThrow({ where: { id: stale.id } })).status).toBe('INTERRUPTED');

    await prisma.retentionJobRun.create({ data: { job: JOB_SERVICE_SESSIONS, mode: 'on', status: 'RUNNING' } });
    await seedSession();
    expect(await startRun(JOB_SERVICE_SESSIONS, 'on', 900)).toBeNull();
    expect((await cleanupServiceSessions({ now: now(), mode: 'on', retentionHours: 24 })).skipped).toBe(true);
    expect(await prisma.authSession.count({ where: { kind: 'SERVICE' } })).toBe(1); // untouched while another run is live
  });

  it('refuses a retention shorter than the access-token lifetime (an access token could still be presented)', async () => {
    await expect(cleanupServiceSessions({ now: now(), mode: 'on', retentionHours: 0 })).rejects.toThrow(/must exceed/);
  });

  it('a failing batch is recorded FAILED with a bounded error and rethrown', async () => {
    await seedSession();
    await expect(cleanupServiceSessions({ now: now(), mode: 'on', retentionHours: 24, batchSize: -1 })).rejects.toBeTruthy();
    const run = await prisma.retentionJobRun.findFirstOrThrow({ where: { job: JOB_SERVICE_SESSIONS } });
    expect(run.status).toBe('FAILED');
    expect((run.error ?? '').length).toBeLessThanOrEqual(100);
    expect(run.error ?? '').not.toMatch(/SELECT|DELETE|INSERT|LIMIT|-1/); // class + code only: never statement text or parameter values
    expect(await prisma.authSession.count({ where: { kind: 'SERVICE' } })).toBe(1);
  });
});

describe('operational audit retention', () => {
  async function seedEvent(createdAt: Date, over: Partial<{ organizationId: string; integrationId: string; action: string }> = {}) {
    return prisma.operationalAuditEvent.create({
      data: { createdAt, organizationId: over.organizationId ?? t.organizationId, integrationId: over.integrationId ?? integ.id, action: over.action ?? 'integration.service.session.established', metadata: { onBehalfOf: 'actor-1' } },
    });
  }
  // Days relative to "now" so the suite does not depend on the wall clock: day(1) is ~40 days ago, day(2) the day after, ...
  const base = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()) - 40 * 86_400_000;
  const day = (d: number, hour = 10) => new Date(base + (d - 1) * 86_400_000 + hour * 3_600_000);
  const iso = (d: number) => day(d, 0).toISOString().slice(0, 10);

  it('folds old events into per-day rollups and deletes them atomically; recent events and the protected AuditLog are untouched', async () => {
    const other = await provisionTenant(integ, undefined, 'o-');
    for (let i = 0; i < 5; i++) await seedEvent(day(1, 8 + i));
    for (let i = 0; i < 3; i++) await seedEvent(day(2, 9 + i));
    for (let i = 0; i < 4; i++) await seedEvent(day(1, 12 + i), { organizationId: other.organizationId });
    const recent = await seedEvent(new Date(Date.now() - 2 * 86_400_000));
    expect(recent.createdAt.getTime()).toBeGreaterThan(day(2).getTime());
    // protected evidence: old, same actor type, even an old "token exchange" style row: never touched
    const protectedRows = await prisma.auditLog.createManyAndReturn({
      data: [
        { action: 'migration.noramedi.import', actorType: 'SYSTEM', createdAt: day(1), organizationId: t.organizationId },
        { action: 'integration.service.token.rejected', actorType: 'INTEGRATION', createdAt: day(1), organizationId: t.organizationId, integrationId: integ.id },
        { action: 'integration.service.token.exchange', actorType: 'INTEGRATION_SERVICE', createdAt: day(1), organizationId: t.organizationId, integrationId: integ.id },
      ],
    });
    const auditBefore = await prisma.auditLog.count();
    const s = await retainOperationalAudit({ now: new Date(), mode: 'on', retentionDays: 14, batchSize: 5, maxBatches: 10 });
    expect(s).toMatchObject({ rowsAffected: 12, rowsRolledUp: expect.any(Number), backlogAfter: 0 });
    expect(await prisma.operationalAuditEvent.count()).toBe(1);
    expect(await prisma.operationalAuditEvent.count({ where: { id: recent.id } })).toBe(1);
    const rollups = await prisma.operationalAuditRollup.findMany({ orderBy: [{ day: 'asc' }, { organizationId: 'asc' }] });
    const byKey = Object.fromEntries(rollups.map((r) => [`${r.day.toISOString().slice(0, 10)}|${r.organizationId === t.organizationId ? 'A' : 'B'}`, Number(r.eventCount)]));
    expect(byKey).toEqual({ [`${iso(1)}|A`]: 5, [`${iso(2)}|A`]: 3, [`${iso(1)}|B`]: 4 });
    expect(rollups.reduce((a, r) => a + Number(r.eventCount), 0) + (await prisma.operationalAuditEvent.count())).toBe(13); // nothing lost, nothing double counted
    const first = rollups.find((r) => r.day.toISOString().startsWith(iso(1)) && r.organizationId === t.organizationId)!;
    expect(first.firstAt.toISOString()).toBe(day(1, 8).toISOString());
    expect(first.lastAt.toISOString()).toBe(day(1, 12).toISOString());
    expect(JSON.stringify(rollups, (_k, v) => (typeof v === 'bigint' ? Number(v) : v))).not.toContain('actor-1'); // counts only: no actor reference survives
    expect(await prisma.auditLog.count()).toBe(auditBefore);
    expect(await prisma.auditLog.count({ where: { id: { in: protectedRows.map((r) => r.id) } } })).toBe(3);
  });

  it('is incremental and idempotent: a second run adds to an existing rollup and a third finds nothing', async () => {
    await seedEvent(day(3, 8));
    await retainOperationalAudit({ now: new Date(), mode: 'on', retentionDays: 14 });
    await seedEvent(day(3, 20)); // late arrival for the same day
    const s2 = await retainOperationalAudit({ now: new Date(), mode: 'on', retentionDays: 14 });
    expect(s2.rowsAffected).toBe(1);
    const r = await prisma.operationalAuditRollup.findFirstOrThrow();
    expect(Number(r.eventCount)).toBe(2);
    expect(r.lastAt.toISOString()).toBe(day(3, 20).toISOString());
    expect((await retainOperationalAudit({ now: new Date(), mode: 'on', retentionDays: 14 })).rowsAffected).toBe(0);
  });

  it('rollup + delete are ONE transaction: if the rollup write fails, no event is deleted and the run is FAILED with a sanitized error', async () => {
    await seedEvent(day(1, 8));
    await seedEvent(day(1, 9));
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION ns_test_fail_rollup() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'boom secret-row-data'; END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER ns_test_fail_rollup BEFORE INSERT ON "OperationalAuditRollup" FOR EACH ROW EXECUTE FUNCTION ns_test_fail_rollup()`);
    try {
      await expect(retainOperationalAudit({ now: new Date(), mode: 'on', retentionDays: 14 })).rejects.toBeTruthy();
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ns_test_fail_rollup ON "OperationalAuditRollup"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ns_test_fail_rollup()`);
    }
    expect(await prisma.operationalAuditEvent.count()).toBe(2); // nothing lost
    expect(await prisma.operationalAuditRollup.count()).toBe(0); // nothing half-written
    const run = await prisma.retentionJobRun.findFirstOrThrow({ where: { job: 'operational-audit-retention' }, orderBy: { startedAt: 'desc' } });
    expect(run.status).toBe('FAILED');
    expect(run.error ?? '').not.toMatch(/boom|secret-row-data/); // class + code only, never message text
    const ok = await retainOperationalAudit({ now: new Date(), mode: 'on', retentionDays: 14 }); // recovers on the next run
    expect(ok.rowsAffected).toBe(2);
    expect(Number((await prisma.operationalAuditRollup.findFirstOrThrow()).eventCount)).toBe(2);
  });

  it('dry-run deletes nothing; the append-only trigger still rejects deleting protected audit', async () => {
    await seedEvent(day(1));
    const s = await retainOperationalAudit({ now: new Date(), mode: 'dry-run', retentionDays: 14 });
    expect(s).toMatchObject({ mode: 'dry-run', rowsAffected: 1 });
    expect(await prisma.operationalAuditEvent.count()).toBe(1);
    expect(await prisma.operationalAuditRollup.count()).toBe(0);
    const row = await prisma.auditLog.create({ data: { action: 'x.y', actorType: 'SYSTEM', organizationId: t.organizationId } });
    await expect(prisma.auditLog.delete({ where: { id: row.id } })).rejects.toThrow(/NS_APPEND_ONLY/);
  });

  it('prunes old rollups and old run-ledger rows only', async () => {
    await prisma.operationalAuditRollup.create({ data: { day: new Date(Date.UTC(2020, 0, 1)), organizationId: 'o', integrationId: 'i', action: 'a', eventCount: 3n, firstAt: new Date(Date.UTC(2020, 0, 1)), lastAt: new Date(Date.UTC(2020, 0, 1)) } });
    await prisma.operationalAuditRollup.create({ data: { day: new Date(Date.now() - 40 * 86_400_000), organizationId: 'o', integrationId: 'i', action: 'a', eventCount: 3n, firstAt: new Date(), lastAt: new Date() } });
    await prisma.retentionJobRun.create({ data: { job: 'x', mode: 'on', status: 'OK', startedAt: new Date(Date.now() - 40 * 86_400_000) } });
    const running = await prisma.retentionJobRun.create({ data: { job: 'x', mode: 'on', status: 'RUNNING', startedAt: new Date(Date.now() - 40 * 86_400_000) } });
    await retainOperationalAudit({ now: new Date(), mode: 'on', retentionDays: 14, rollupRetentionDays: 730 });
    expect(await prisma.operationalAuditRollup.count()).toBe(1);
    expect(await prisma.retentionJobRun.count({ where: { id: running.id } })).toBe(1); // a live lease is never pruned
    expect(await prisma.retentionJobRun.count({ where: { job: 'x', status: 'OK' } })).toBe(0);
  });

  it('the tenant purge removes the organization\'s operational events and rollups', async () => {
    await seedEvent(new Date());
    await prisma.operationalAuditRollup.create({ data: { day: new Date(Date.now() - 40 * 86_400_000), organizationId: t.organizationId, integrationId: integ.id, action: 'a', eventCount: 1n, firstAt: new Date(), lastAt: new Date() } });
    const { purgeOrganization } = await import('../../../scripts/tenant/purgeOrganization.js');
    const org = await prisma.organization.findUniqueOrThrow({ where: { id: t.organizationId } });
    const r = await purgeOrganization({ slug: org.slug, confirm: org.slug });
    expect(r.counts.operationalAuditEvents).toBe(1);
    expect(r.counts.operationalAuditRollups).toBe(1);
    expect(await prisma.operationalAuditEvent.count()).toBe(0);
    expect(await prisma.operationalAuditRollup.count()).toBe(0);
  });
});

describe('retention tick + metrics', () => {
  it('runRetention runs both jobs independently and records both runs', async () => {
    await seedSession(); // 48 h expired: eligible under the default 24 h grace
    await prisma.operationalAuditEvent.create({ data: { organizationId: t.organizationId, integrationId: integ.id, action: 'integration.service.session.established', createdAt: new Date(Date.now() - 30 * 86_400_000) } });
    const tick = await runRetention();
    expect(tick.serviceSessions).toMatchObject({ rowsAffected: 1 });
    expect(tick.operationalAudit).toMatchObject({ rowsAffected: 1 });
    expect(await prisma.retentionJobRun.count({ where: { status: 'OK' } })).toBe(2);
    const dry = await runRetention({ dryRun: true });
    expect(dry.serviceSessions).toMatchObject({ mode: 'dry-run', rowsAffected: 0 });
  });

  it('/metrics is refused without the bearer token when METRICS_TOKEN is set, and the body carries no ids or row data', async () => {
    const prev = config.METRICS_TOKEN;
    (config as { METRICS_TOKEN?: string }).METRICS_TOKEN = 'metrics-secret-token';
    try {
      expect((await api().get('/metrics')).status).toBe(401);
      expect((await api().get('/metrics').set('Authorization', 'Bearer wrong')).status).toBe(401);
      const ok = await api().get('/metrics').set('Authorization', 'Bearer metrics-secret-token');
      expect(ok.status).toBe(200);
      expect(ok.text).not.toMatch(/metrics-secret-token/);
      // bounded label set: only fixed relation / state / job / outcome / window names, never an id
      for (const line of ok.text.split(/\r?\n/).filter((l) => l.startsWith('norastock_'))) {
        const labels = line.match(/\{([^}]*)\}/)?.[1] ?? '';
        expect(labels).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/); // no uuid label values
      }
    } finally {
      (config as { METRICS_TOKEN?: string }).METRICS_TOKEN = prev;
    }
  });

  it('/metrics exposes sessions, backlog, oldest expired, events, sizes, run outcome and exchange counters', async () => {
    await seedSession({ expiresAt: new Date(Date.now() - 48 * H) });
    await seedSession({ expiresAt: new Date(Date.now() + 10 * 60_000) });
    await prisma.operationalAuditEvent.create({ data: { organizationId: t.organizationId, integrationId: integ.id, action: 'integration.service.session.established' } });
    await exchangeService(integ, { org: t.extOrg });
    await exchangeService(integ, { org: t.extOrg });
    await cleanupServiceSessions({ now: new Date(), mode: 'dry-run', retentionHours: 24 });
    const res = await api().get('/metrics');
    expect(res.status).toBe(200);
    const text = res.text;
    expect(text).toContain('norastock_retention_metrics_up 1');
    expect(text).toMatch(/norastock_service_sessions\{state="expired"\} 1\b/);
    expect(text).toMatch(/norastock_service_sessions\{state="live"\} 2\b/);
    expect(text).toMatch(/norastock_service_sessions_oldest_expired_age_seconds (\d+)/);
    expect(text).toMatch(/norastock_service_session_cleanup_backlog 1\b/);
    expect(text).toMatch(/norastock_operational_audit_events_created\{window="1h"\} 2\b/);
    expect(text).toMatch(/norastock_relation_bytes\{relation="AuthSession",part="total"\} \d+/);
    expect(text).toMatch(/norastock_relation_bytes\{relation="AuditLog",part="indexes"\} \d+/);
    expect(text).toMatch(/norastock_service_token_exchanges_total\{outcome="session_created"\} 1\b/);
    expect(text).toMatch(/norastock_service_token_exchanges_total\{outcome="session_reused"\} 1\b/);
    expect(text).toMatch(/norastock_retention_last_success_timestamp_seconds\{job="service-session-cleanup"\} \d+/);
    expect(text).not.toMatch(/actor-1|@lifecycle\.test/); // no row data / ids / personal data
  });
});
