/**
 * NORASTOCK-012: expired DELEGATED (server-side human exchange) session cleanup. Same engine as SERVICE cleanup, separate job / mode /
 * grace. Only expired-beyond-grace kind = 'DELEGATED' rows bound to an integration are eligible. No token reuse is implemented for
 * DELEGATED (the session is created per exchange, as before).
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { createIntegration, federatedToken, provisionTenant, serviceToken, type TestIntegration } from '../integration/helpers.js';
import { cleanupDelegatedSessions, cleanupServiceSessions } from '../../../src/retention/serviceSessionCleanup.js';
import { runRetention } from '../../../src/retention/runRetention.js';
import { renderRetentionMetrics, resetRetentionMetricsCache } from '../../../src/observability/retentionMetrics.js';

const H = 3_600_000;
let integ: TestIntegration;
let t: Awaited<ReturnType<typeof provisionTenant>>;
const sidOf = (token: string) => (jwt.decode(token) as { sid: string }).sid;
const items = (token: string) => api(token).get('/api/integration/v1/items').query({ siteRef: 's1' });

beforeEach(async () => {
  await resetDatabase();
  resetRetentionMetricsCache();
  integ = await createIntegration({ webhookUrl: 'http://127.0.0.1:9/hook', webhookSecret: 'whsec_test' });
  t = await provisionTenant(integ);
});
afterAll(() => prisma.$disconnect());

async function delegated(sub: string) {
  const f = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub });
  return { ...f, sid: sidOf(f.token) };
}
const age = (sid: string, hoursAgo: number) => prisma.authSession.update({ where: { id: sid }, data: { expiresAt: new Date(Date.now() - hoursAgo * H) } });
async function protectedEvidence() {
  return {
    audit: await prisma.auditLog.count(),
    exchangeAudit: await prisma.auditLog.count({ where: { action: 'integration.token.exchange' } }),
    replay: await prisma.integrationReplayGuard.count(),
    tombstones: await prisma.refreshTokenTombstone.count(),
    identities: await prisma.externalIdentity.count(),
    users: await prisma.user.count(),
    links: await prisma.integrationTenantLink.count(),
  };
}

describe('DELEGATED session cleanup', () => {
  it('real DELEGATED exchanges: each writes its protected AuditLog row (the evidence) and a DELEGATED session row (the cleanable part)', async () => {
    const d = await delegated('u1');
    expect(await prisma.authSession.count({ where: { kind: 'DELEGATED' } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: 'integration.token.exchange' } })).toBeGreaterThanOrEqual(1);
    expect((await prisma.authSession.findUniqueOrThrow({ where: { id: d.sid } })).tenantLinkId).toBeNull(); // not tenant-bound
  });

  it('deletes ONLY expired-beyond-grace DELEGATED rows; live, in-grace, PASSWORD, FEDERATED and SERVICE rows survive; each job leaves the other kind alone', async () => {
    const old1 = await delegated('old1');
    const old2 = await delegated('old2');
    const inGrace = await delegated('grace');
    const live = await delegated('live');
    await age(old1.sid, 48);
    await age(old2.sid, 30);
    await age(inGrace.sid, 2); // expired but inside the 24 h grace
    const svc = await serviceToken(integ, { org: t.extOrg });
    await age(sidOf(svc.token), 48); // expired SERVICE row: not the DELEGATED job's business
    const u = await prisma.user.create({ data: { email: `pw-${randomUUID()}@d.test`, name: 'pw', passwordHash: null, isActive: true } });
    const mk = (kind: string, integrationId: string | null) => prisma.authSession.create({ data: { userId: u.id, kind, integrationId, refreshTokenHash: randomUUID(), expiresAt: new Date(Date.now() - 72 * H) } });
    const pass = await mk('PASSWORD', null);
    const fed = await mk('FEDERATED', integ.id);
    const unbound = await mk('DELEGATED', null); // DELEGATED without an integration: never eligible
    const evidence = await protectedEvidence();

    const run = await cleanupDelegatedSessions({ mode: 'on', retentionHours: 24 });
    expect(run).toMatchObject({ job: 'delegated-session-cleanup', mode: 'on', rowsAffected: 2, skipped: false });
    const left = new Set((await prisma.authSession.findMany({ select: { id: true } })).map((r) => r.id));
    for (const gone of [old1.sid, old2.sid]) expect(left.has(gone)).toBe(false);
    for (const kept of [inGrace.sid, live.sid, sidOf(svc.token), pass.id, fed.id, unbound.id]) expect(left.has(kept)).toBe(true);
    expect(await protectedEvidence()).toEqual(evidence); // AuditLog, replay guard, tombstones, identities, users untouched

    // the SERVICE job removes the SERVICE row and still never a DELEGATED one
    await age(live.sid, 72);
    const svcRun = await cleanupServiceSessions({ mode: 'on', retentionHours: 24 });
    expect(svcRun).toMatchObject({ job: 'service-session-cleanup', rowsAffected: 1 });
    expect(await prisma.authSession.count({ where: { id: live.sid } })).toBe(1);
    const second = await cleanupDelegatedSessions({ mode: 'on', retentionHours: 24 });
    expect(second.rowsAffected).toBe(1); // `live` is expired beyond grace now
    expect(await protectedEvidence()).toEqual(evidence);
  });

  it('a token of a deleted (or expired) DELEGATED session is refused; a live DELEGATED token keeps working while cleanup runs', async () => {
    const dead = await delegated('dead');
    const live = await delegated('alive');
    await age(dead.sid, 48);
    expect((await items(dead.token)).status).toBe(401);
    await cleanupDelegatedSessions({ mode: 'on', retentionHours: 24 });
    expect(await prisma.authSession.count({ where: { id: dead.sid } })).toBe(0);
    expect((await items(dead.token)).status).toBe(401);
    expect((await items(live.token)).status).toBe(200);
  });

  it('dry-run counts and records, deletes nothing; production default mode is dry-run (config), so the worker tick only observes', async () => {
    const d = await delegated('x');
    await age(d.sid, 48);
    const run = await cleanupDelegatedSessions({ mode: 'dry-run', retentionHours: 24 });
    expect(run).toMatchObject({ mode: 'dry-run', rowsAffected: 1 });
    expect(await prisma.authSession.count({ where: { id: d.sid } })).toBe(1);
    expect(await prisma.retentionJobRun.count({ where: { job: 'delegated-session-cleanup', mode: 'dry-run', status: 'OK' } })).toBe(1);
  });

  it('is bounded per run (batches x size) and a later run drains the rest', async () => {
    const u = await prisma.user.create({ data: { email: `b-${randomUUID()}@d.test`, name: 'b', passwordHash: null, isActive: true } });
    await prisma.authSession.createMany({ data: Array.from({ length: 120 }, () => ({ userId: u.id, kind: 'DELEGATED', integrationId: integ.id, refreshTokenHash: randomUUID(), expiresAt: new Date(Date.now() - 48 * H) })) });
    const first = await cleanupDelegatedSessions({ mode: 'on', retentionHours: 24, batchSize: 50, maxBatches: 2 });
    expect(first.rowsAffected).toBe(100);
    expect(first.backlogAfter).toBe(20);
    const second = await cleanupDelegatedSessions({ mode: 'on', retentionHours: 24, batchSize: 50, maxBatches: 2 });
    expect(second.rowsAffected).toBe(20);
    expect(await prisma.authSession.count({ where: { kind: 'DELEGATED' } })).toBe(0);
  });

  it('runRetention runs the DELEGATED job independently of the SERVICE and audit jobs and exposes its backlog gauge', async () => {
    const d = await delegated('tick');
    await age(d.sid, 48);
    const tick = await runRetention();
    expect(tick.delegatedSessions).toMatchObject({ job: 'delegated-session-cleanup' });
    expect(tick.serviceSessions).toMatchObject({ job: 'service-session-cleanup' });
    resetRetentionMetricsCache();
    const text = (await renderRetentionMetrics()).join('\n');
    expect(text).toContain('norastock_delegated_session_cleanup_backlog 0');
    expect(text).toMatch(/norastock_retention_last_success_timestamp_seconds\{job="delegated-session-cleanup"\}/);
  });
});
