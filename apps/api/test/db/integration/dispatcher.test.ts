import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { WEBHOOK_EVENT_ID_HEADER, WEBHOOK_SIGNATURE_HEADER, type WebhookEnvelope } from '@norastock/contracts';
import { verifyWebhookSignature } from '@norastock/contracts/webhook-signature';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { createMember } from '../../support/factories.js';
import { dispatchOutboxBatch as dispatchRaw, OUTBOX_MAX_ATTEMPTS } from '../../../src/integration/outboxDispatcher.js';
import { enqueueOutboxEvent } from '../../../src/integration/outbox.js';
import { pruneExpired } from '../../../src/integration/maintenance.js';
import { hashSubjectRef, loadErasedSubjectHashes, redactSubjectRef } from '../../../src/integration/subjectErasure.js';
import { DEFAULT_EGRESS_POLICY } from '../../../src/lib/ssrf/safeOutbound.js';
import { createIntegration, createItem, federatedToken, mintProvision, provisionTenant, type TestIntegration } from './helpers.js';

const SECRET = 'whsec_dispatch_test';
/** Test-only loopback seam (a code option; no environment variable can enable it). */
const LOOPBACK_POLICY = { ...DEFAULT_EGRESS_POLICY, allowHttp: true, allowedPorts: 'any' as const, allowPrivateNetworks: true };
const dispatchOutboxBatch = (o: Parameters<typeof dispatchRaw>[0] = {}) => dispatchRaw({ egress: { policy: LOOPBACK_POLICY }, ...o });
let server: Server;
let url: string;
let received: Array<{ headers: IncomingMessage['headers']; body: string }> = [];
let respond: (req: IncomingMessage) => number = () => 200;
let integ: TestIntegration;
let t: Awaited<ReturnType<typeof provisionTenant>>;

beforeEach(async () => {
  await resetDatabase();
  received = [];
  respond = () => 200;
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.statusCode = respond(req);
      res.end('ok');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
  integ = await createIntegration({ webhookUrl: url, webhookSecret: SECRET });
  t = await provisionTenant(integ);
});
afterEach(() => new Promise<void>((r) => server.close(() => r())));
afterAll(() => prisma.$disconnect());

async function enqueue(extra: Record<string, unknown> = {}) {
  const item = await createItem(t.s1, t.organizationId);
  await prisma.$transaction((tx) =>
    enqueueOutboxEvent(tx, { organizationId: t.organizationId, siteId: t.s1, eventType: 'stock.movement.recorded', aggregateType: 'InventoryTransaction', aggregateId: randomUUID(), payload: { movementId: 'm1', itemId: item.id, type: 'out', quantity: 1, ...extra } }),
  );
}

describe('outbox dispatcher', () => {
  it('enqueue fans out only to ACTIVE linked integrations with a webhook; standalone tenants enqueue nothing', async () => {
    await enqueue();
    expect(await prisma.outboxEvent.count({ where: { integrationId: integ.id } })).toBe(1);
    const noHook = await createIntegration();
    const t2 = await provisionTenant(noHook, 'o2');
    await prisma.$transaction((tx) => enqueueOutboxEvent(tx, { organizationId: t2.organizationId, eventType: 'stock.low', aggregateType: 'x', aggregateId: 'y', payload: {} }));
    expect(await prisma.outboxEvent.count({ where: { organizationId: t2.organizationId } })).toBe(0);
  });

  it('delivers a correctly signed envelope with external refs and marks DISPATCHED', async () => {
    await enqueue();
    const r = await dispatchOutboxBatch();
    expect(r).toMatchObject({ claimed: 1, delivered: 1, retried: 0, dead: 0 });
    expect(received).toHaveLength(1);
    const { headers, body } = received[0]!;
    const row = await prisma.outboxEvent.findFirstOrThrow();
    expect(row).toMatchObject({ status: 'DISPATCHED', attempts: 1 });
    expect(headers[WEBHOOK_EVENT_ID_HEADER]).toBe(row.id);
    expect(verifyWebhookSignature(SECRET, headers[WEBHOOK_SIGNATURE_HEADER] as string, body)).toMatchObject({ ok: true });
    expect(verifyWebhookSignature('wrong-secret', headers[WEBHOOK_SIGNATURE_HEADER] as string, body)).toMatchObject({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verifyWebhookSignature(SECRET, headers[WEBHOOK_SIGNATURE_HEADER] as string, body + ' ')).toMatchObject({ ok: false });
    const env = JSON.parse(body) as WebhookEnvelope;
    expect(env).toMatchObject({ id: row.id, type: 'stock.movement.recorded', contractVersion: '1.5.0', organizationRef: t.extOrg, siteRef: 's1' });
    expect(env.data).toMatchObject({ movementId: 'm1', type: 'out' });
    expect(await dispatchOutboxBatch()).toMatchObject({ claimed: 0 });
  });

  it('retries with backoff on failure, then goes DEAD after 12 attempts', async () => {
    respond = () => 500;
    await enqueue();
    const first = await dispatchOutboxBatch();
    expect(first).toMatchObject({ claimed: 1, delivered: 0, retried: 1 });
    let row = await prisma.outboxEvent.findFirstOrThrow();
    expect(row).toMatchObject({ status: 'PENDING', attempts: 1, lastError: 'http_500' });
    expect(row.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 3_000);
    // Not due yet → nothing claimed.
    expect(await dispatchOutboxBatch()).toMatchObject({ claimed: 0 });
    for (let i = 1; i < OUTBOX_MAX_ATTEMPTS; i++) {
      await prisma.outboxEvent.updateMany({ data: { nextAttemptAt: new Date(Date.now() - 1000) } });
      const r = await dispatchOutboxBatch();
      expect(r.claimed).toBe(1);
      if (i < OUTBOX_MAX_ATTEMPTS - 1) expect(r.retried).toBe(1);
      else expect(r.dead).toBe(1);
    }
    row = await prisma.outboxEvent.findFirstOrThrow();
    expect(row).toMatchObject({ status: 'DEAD', attempts: OUTBOX_MAX_ATTEMPTS });
    expect(received).toHaveLength(OUTBOX_MAX_ATTEMPTS);
    await prisma.outboxEvent.updateMany({ data: { nextAttemptAt: new Date(Date.now() - 1000) } });
    expect(await dispatchOutboxBatch()).toMatchObject({ claimed: 0 });
  });

  it('a later success after failures marks DISPATCHED; redirects are not followed; non-deliverable integrations go DEAD', async () => {
    respond = () => 302;
    await enqueue();
    expect((await dispatchOutboxBatch()).retried).toBe(1);
    expect((await prisma.outboxEvent.findFirstOrThrow()).lastError).toBe('http_302');
    respond = () => 200;
    await prisma.outboxEvent.updateMany({ data: { nextAttemptAt: new Date(Date.now() - 1000) } });
    expect((await dispatchOutboxBatch()).delivered).toBe(1);
    await enqueue();
    await prisma.integrationClient.update({ where: { id: integ.id }, data: { status: 'DISABLED' } });
    await prisma.outboxEvent.updateMany({ where: { status: 'PENDING' }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
    expect((await dispatchOutboxBatch()).dead).toBe(1);
  });

  it('concurrent dispatchers never deliver the same event twice (SKIP LOCKED + lease)', async () => {
    for (let i = 0; i < 6; i++) await enqueue();
    const rs = await Promise.all([dispatchOutboxBatch({ batchSize: 3 }), dispatchOutboxBatch({ batchSize: 3 }), dispatchOutboxBatch({ batchSize: 3 })]);
    const total = rs.reduce((n, r) => n + r.delivered, 0);
    expect(total).toBe(6);
    expect(new Set(received.map((r) => r.headers[WEBHOOK_EVENT_ID_HEADER])).size).toBe(6);
    expect(received).toHaveLength(6);
  });

  it('unreachable endpoint is a retryable network error', async () => {
    await enqueue();
    await prisma.integrationClient.update({ where: { id: integ.id }, data: { webhookUrl: 'http://127.0.0.1:1/hook' } });
    const r = await dispatchOutboxBatch();
    expect(r.retried).toBe(1);
    expect((await prisma.outboxEvent.findFirstOrThrow()).lastError).toMatch(/^network_/);
  });
});

describe('outbox dispatcher egress policy (SSRF)', () => {
  it.each([
    ['loopback literal on a non-allowlisted port', 'http://127.0.0.1:%PORT%/hook', 'url_port_not_allowed'],
    ['loopback literal on the default port', 'http://127.0.0.1/hook', 'url_ip_not_public'],
    ['metadata endpoint', 'https://169.254.169.254/latest/meta-data/', 'url_ip_not_public'],
    ['decimal-encoded loopback', 'https://2130706433/hook', 'url_ip_not_public'],
    ['IPv4-mapped IPv6 loopback', 'https://[::ffff:127.0.0.1]/hook', 'url_ip_not_public'],
    ['userinfo', 'https://user:pw@example.test/hook', 'url_userinfo_not_allowed'],
    ['file scheme', 'file:///etc/passwd', 'url_scheme_not_allowed'],
  ])('blocked destination (%s) goes DEAD at once with an ssrf_blocked code, never contacted', async (_n, target, reason) => {
    await enqueue();
    await prisma.integrationClient.update({ where: { id: integ.id }, data: { webhookUrl: target.replace('%PORT%', new URL(url).port) } });
    const r = await dispatchRaw(); // production-default policy: no loopback seam
    expect(r).toMatchObject({ claimed: 1, delivered: 0, retried: 0, dead: 1 });
    const row = await prisma.outboxEvent.findFirstOrThrow();
    expect(row.status).toBe('DEAD');
    expect(row.attempts).toBe(1);
    expect(row.lastError).toContain(`ssrf_blocked:${reason}`);
    expect(received).toHaveLength(0);
  });

  it('a hostname resolving to a private address (injected resolver) is permanent', async () => {
    await enqueue();
    await prisma.integrationClient.update({ where: { id: integ.id }, data: { webhookUrl: 'https://rebind.example.test/hook' } });
    const r = await dispatchRaw({ egress: { resolver: async () => [{ address: '10.0.0.5', family: 4 }] } });
    expect(r.dead).toBe(1);
    expect((await prisma.outboxEvent.findFirstOrThrow()).lastError).toBe('ssrf_blocked:dns_resolves_non_public:private_10');
  });
});

describe('maintenance pruning', () => {
  it('prunes expired replay guards, launch codes, idempotency records', async () => {
    const past = new Date(Date.now() - 3 * 86_400_000);
    await prisma.integrationReplayGuard.create({ data: { jti: 'old', integrationId: integ.id, expiresAt: past } });
    await prisma.integrationReplayGuard.create({ data: { jti: 'new', integrationId: integ.id, expiresAt: new Date(Date.now() + 60_000) } });
    await prisma.launchCode.create({ data: { codeHash: 'h1', integrationId: integ.id, userId: 'u', organizationId: t.organizationId, expiresAt: past } });
    await prisma.idempotencyRecord.create({ data: { organizationId: t.organizationId, scope: 's', key: 'k', requestHash: 'h', statusCode: 200, responseBody: {}, expiresAt: past } });
    const r = await pruneExpired();
    expect(r).toMatchObject({ replayGuards: 1, launchCodes: 1, idempotencyRecords: 1 });
    expect(await prisma.integrationReplayGuard.count({ where: { jti: "new" } })).toBe(1);
    expect(await prisma.integrationReplayGuard.count({ where: { jti: "old" } })).toBe(0);
  });
});

describe('POST /events (subject.erased)', () => {
  const post = (extra: Record<string, unknown>) =>
    api().post('/api/integration/v1/events').set('Authorization', `Assertion ${mintProvision(integ)}`).send(extra);

  it('records the erasure once (de-dup by eventId), readers redact the ref', async () => {
    const body = { eventId: `evt-${randomUUID()}`, type: 'subject.erased', payload: { subjectRef: 'subj-abc' } };
    const a = await post(body);
    expect(a.status).toBe(202);
    const b = await post(body);
    expect(b.body.status).toBe('DUPLICATE');
    expect(await prisma.inboxEvent.count()).toBe(1);
    const erased = await loadErasedSubjectHashes(t.organizationId);
    expect(erased.has(hashSubjectRef('subj-abc'))).toBe(true);
    expect(redactSubjectRef('subj-abc', erased)).toBeNull();
    expect(redactSubjectRef('subj-other', erased)).toBe('subj-other');
    // Another organization (not linked to this integration) is unaffected.
    const o = await prisma.organization.create({ data: { name: 'Other', slug: `o-${randomUUID()}` } });
    expect((await loadErasedSubjectHashes(o.id)).size).toBe(0);
    expect(JSON.stringify(await prisma.inboxEvent.findFirstOrThrow())).not.toContain('subj-abc');
  });

  it('organizationRef scopes the erasure; unknown org → 403; bad assertion / unsupported type rejected', async () => {
    const t2 = await provisionTenant(integ, 'org-2', 'b-');
    expect((await post({ eventId: `evt-${randomUUID()}`, type: 'subject.erased', payload: { subjectRef: 'only-org2', organizationRef: 'org-2' } })).status).toBe(202);
    expect((await loadErasedSubjectHashes(t2.organizationId)).has(hashSubjectRef('only-org2'))).toBe(true);
    expect((await loadErasedSubjectHashes(t.organizationId)).has(hashSubjectRef('only-org2'))).toBe(false);
    expect((await post({ eventId: `evt-${randomUUID()}`, type: 'subject.erased', payload: { subjectRef: 'x', organizationRef: 'nope' } })).status).toBe(403);
    expect((await post({ eventId: `evt-${randomUUID()}`, type: 'patient.exploded', payload: {} })).status).toBe(400);
    const user = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER' });
    const bearer = await api(user.token).post('/api/integration/v1/events').send({ eventId: 'evt-12345678', type: 'subject.erased', payload: { subjectRef: 'x' } });
    expect(bearer.status).toBe(401);
    void createMember;
  });
});
