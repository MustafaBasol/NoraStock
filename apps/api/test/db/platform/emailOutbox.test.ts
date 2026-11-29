import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { createTenantWithRoles } from '../../support/factories.js';
import { api } from './_app.js';
import { __resetAuthRateLimiters } from '../../../src/platform/auth.js';
import { setMailProvider, type MailProvider } from '../../../src/platform/mail.js';
import { MemoryMailProvider } from '../../../src/platform/mailProviders.js';
import { cancelPendingEmails, emailBackoffMs, enqueueEmail, processEmailOutbox, purgeEmailOutbox, sanitizeMailError } from '../../../src/platform/emailOutbox.js';
import { decryptSecret } from '../../../src/lib/crypto.js';
import { config } from '../../../src/config.js';

const PW = 'Sup3r-secret-pass';
const urlOf = (m: { text: string }) => /https?:\/\/\S+/.exec(m.text)![0];
let mem: MemoryMailProvider;

async function enqueue(overrides: Partial<Parameters<typeof enqueueEmail>[1]> = {}) {
  return prisma.$transaction((tx) =>
    enqueueEmail(tx, {
      dedupeKey: `t:${Math.random()}`,
      template: 'password_reset',
      to: 'a@x.test',
      locale: 'en',
      url: 'https://stock.example.com/reset-password/SECRETTOKEN123',
      expiresAt: new Date(Date.now() + 3_600_000),
      ...overrides,
    }),
  );
}

describe('email outbox', () => {
  beforeEach(async () => {
    await resetDatabase();
    __resetAuthRateLimiters();
    mem = new MemoryMailProvider('test');
    setMailProvider(mem);
  });
  afterAll(() => prisma.$disconnect());

  it('stores the action URL encrypted, sends, then drops the URL and records SENT', async () => {
    await enqueue({ dedupeKey: 'k1' });
    const row = await prisma.emailOutbox.findFirstOrThrow();
    expect(row.urlEnc).not.toContain('SECRETTOKEN123');
    expect(decryptSecret(row.urlEnc!)).toContain('SECRETTOKEN123');
    expect(JSON.stringify(row)).not.toContain('SECRETTOKEN123');

    const r = await processEmailOutbox();
    expect(r).toMatchObject({ claimed: 1, sent: 1, retried: 0, dead: 0 });
    expect(mem.messages).toHaveLength(1);
    expect(mem.messages[0]).toMatchObject({ to: 'a@x.test', from: config.MAIL_FROM });
    expect(urlOf(mem.messages[0]!)).toBe('https://stock.example.com/reset-password/SECRETTOKEN123');
    const after = await prisma.emailOutbox.findFirstOrThrow();
    expect(after).toMatchObject({ status: 'SENT', urlEnc: null, attempts: 1, lastError: null });
    expect(after.sentAt).not.toBeNull();
    // nothing left to do
    expect((await processEmailOutbox()).claimed).toBe(0);
  });

  it('idempotent: one message per business event', async () => {
    expect(await enqueue({ dedupeKey: 'invitation:1' })).toEqual({ queued: true });
    expect(await enqueue({ dedupeKey: 'invitation:1' })).toEqual({ queued: false, reason: 'duplicate' });
    expect(await prisma.emailOutbox.count()).toBe(1);
    await processEmailOutbox();
    expect(mem.messages).toHaveLength(1);
  });

  it('is written in the same transaction as the business action (rollback leaves nothing)', async () => {
    await expect(
      prisma.$transaction(async (tx) => {
        await enqueueEmail(tx, { dedupeKey: 'rb', template: 'email_verification', to: 'r@x.test', url: 'https://x.test/a', expiresAt: new Date(Date.now() + 1000) });
        throw new Error('business failure');
      }),
    ).rejects.toThrow('business failure');
    expect(await prisma.emailOutbox.count()).toBe(0);
  });

  it('retries with exponential backoff and recovers', async () => {
    await enqueue({ dedupeKey: 'r1' });
    const t0 = new Date();
    mem.failNext = 2;
    expect(await processEmailOutbox({ now: t0 })).toMatchObject({ retried: 1, sent: 0 });
    let row = await prisma.emailOutbox.findFirstOrThrow();
    expect(row).toMatchObject({ status: 'PENDING', attempts: 1 });
    expect(row.urlEnc).not.toBeNull(); // still needed for the retry
    expect(row.lastError).toContain('simulated provider outage');
    expect(row.nextAttemptAt.getTime()).toBeGreaterThan(t0.getTime() + 20_000);
    // not due yet → not claimed
    expect((await processEmailOutbox({ now: new Date(t0.getTime() + 1000) })).claimed).toBe(0);
    // due again, second failure, longer backoff
    const t1 = new Date(row.nextAttemptAt.getTime() + 1);
    expect(await processEmailOutbox({ now: t1 })).toMatchObject({ retried: 1 });
    const row2 = await prisma.emailOutbox.findFirstOrThrow();
    expect(row2.attempts).toBe(2);
    expect(row2.nextAttemptAt.getTime() - t1.getTime()).toBeGreaterThan(row.nextAttemptAt.getTime() - t0.getTime());
    // third attempt succeeds
    expect(await processEmailOutbox({ now: new Date(row2.nextAttemptAt.getTime() + 1) })).toMatchObject({ sent: 1 });
    row = await prisma.emailOutbox.findFirstOrThrow();
    expect(row).toMatchObject({ status: 'SENT', attempts: 3, urlEnc: null, lastError: null });
  });

  it('dead-letters after maxAttempts and drops the URL', async () => {
    await enqueue({ dedupeKey: 'd1' });
    await prisma.emailOutbox.updateMany({ data: { maxAttempts: 2 } });
    mem.failNext = 10;
    let now = new Date();
    await processEmailOutbox({ now });
    now = new Date((await prisma.emailOutbox.findFirstOrThrow()).nextAttemptAt.getTime() + 1);
    expect(await processEmailOutbox({ now })).toMatchObject({ dead: 1 });
    const row = await prisma.emailOutbox.findFirstOrThrow();
    expect(row).toMatchObject({ status: 'DEAD', attempts: 2, urlEnc: null });
    expect(mem.messages).toHaveLength(0);
    expect((await processEmailOutbox({ now: new Date(now.getTime() + 10 * 3_600_000) })).claimed).toBe(0);
  });

  it('expired messages are dead-lettered without sending', async () => {
    await enqueue({ dedupeKey: 'e1', expiresAt: new Date(Date.now() + 1000) });
    const r = await processEmailOutbox({ now: new Date(Date.now() + 60_000) });
    expect(r).toMatchObject({ dead: 1, sent: 0 });
    expect(mem.messages).toHaveLength(0);
    expect(await prisma.emailOutbox.findFirstOrThrow()).toMatchObject({ status: 'DEAD', lastError: 'expired', urlEnc: null });
  });

  it('concurrent workers never send the same row twice (SKIP LOCKED + lease)', async () => {
    for (let i = 0; i < 6; i++) await enqueue({ dedupeKey: `c${i}`, to: `c${i}@x.test` });
    await Promise.all([processEmailOutbox({ limit: 3 }), processEmailOutbox({ limit: 3 }), processEmailOutbox({ limit: 3 })]);
    await processEmailOutbox({ limit: 10 });
    expect(mem.messages.map((m) => m.to).sort()).toEqual(['c0', 'c1', 'c2', 'c3', 'c4', 'c5'].map((c) => `${c}@x.test`));
  });

  it('per-recipient rate limit suppresses security mails silently; operational mail is exempt', async () => {
    const limit = config.MAIL_RATE_PER_RECIPIENT_HOUR;
    for (let i = 0; i < limit; i++) expect((await enqueue({ dedupeKey: `rl${i}`, to: 'Victim@X.test' })).queued).toBe(true);
    expect(await enqueue({ dedupeKey: 'rl-over', to: 'victim@x.test' })).toEqual({ queued: false, reason: 'rate_limited' });
    expect((await enqueue({ dedupeKey: 'rl-other', to: 'other@x.test' })).queued).toBe(true);
    expect((await enqueue({ dedupeKey: 'op', to: 'victim@x.test', template: 'integration_suspended', url: null, context: { organizationName: 'O', integrationName: 'I' } })).queued).toBe(true);
    // window slides
    expect((await enqueue({ dedupeKey: 'rl-later', to: 'victim@x.test', now: new Date(Date.now() + 2 * 3_600_000) })).queued).toBe(true);
  });

  it('cancelPendingEmails drops pending rows and their URL', async () => {
    await enqueue({ dedupeKey: 'x1' });
    await prisma.$transaction((tx) => cancelPendingEmails(tx, ['x1'], 'revoked'));
    expect(await prisma.emailOutbox.findFirstOrThrow()).toMatchObject({ status: 'DEAD', urlEnc: null, lastError: 'revoked' });
    expect((await processEmailOutbox()).claimed).toBe(0);
  });

  it('purge deletes finished rows after retention (recipient address gone) and scrubs expired URLs', async () => {
    await enqueue({ dedupeKey: 'p1', to: 'old@x.test' });
    await enqueue({ dedupeKey: 'p2', to: 'new@x.test' });
    await processEmailOutbox();
    await prisma.emailOutbox.updateMany({ where: { dedupeKey: 'p1' }, data: { createdAt: new Date(Date.now() - (config.MAIL_RETENTION_DAYS + 1) * 86_400_000) } });
    await enqueue({ dedupeKey: 'p3', to: 'pending@x.test', expiresAt: new Date(Date.now() - 1000) });
    const r = await purgeEmailOutbox();
    expect(r).toEqual({ deleted: 1, scrubbed: 1 });
    const left = await prisma.emailOutbox.findMany({ orderBy: { dedupeKey: 'asc' } });
    expect(left.map((l) => l.dedupeKey)).toEqual(['p2', 'p3']);
    expect(left.find((l) => l.dedupeKey === 'p3')!.urlEnc).toBeNull();
  });

  it('errors are sanitized (no URLs / addresses) and the backoff grows and is capped', () => {
    const s = sanitizeMailError(new Error('550 rejected victim@x.test see https://x.test/reset/SECRET'));
    expect(s).not.toContain('victim@x.test');
    expect(s).not.toContain('SECRET');
    const fixed = () => 0.5;
    expect(emailBackoffMs(1, fixed)).toBe(30_000);
    expect(emailBackoffMs(2, fixed)).toBe(60_000);
    expect(emailBackoffMs(30, fixed)).toBe(3 * 3_600_000);
  });

  it('a throwing provider never leaks the URL into lastError', async () => {
    const bad: MailProvider = { name: 'memory', send: async (m) => Promise.reject(new Error(`boom ${m.text}`)) };
    await enqueue({ dedupeKey: 'leak' });
    await processEmailOutbox({ provider: bad });
    const row = await prisma.emailOutbox.findFirstOrThrow();
    expect(row.lastError).not.toContain('SECRETTOKEN123');
  });
});

describe('business flows write the outbox (and invitation accept is unchanged)', () => {
  beforeEach(async () => {
    await resetDatabase();
    __resetAuthRateLimiters();
    mem = new MemoryMailProvider('test');
    setMailProvider(mem);
  });

  it('invitation: queued in the creating transaction, localized, token only reachable via the mail; accept works as before', async () => {
    const t = await createTenantWithRoles(['OWNER']);
    await prisma.organization.update({ where: { id: t.org.id }, data: { defaultLocale: 'de', name: 'Müller <b>GmbH</b>' } });
    const base = `/api/v1/organizations/${t.org.id}/invitations`;
    const res = await api(t.members.OWNER.token).post(base).send({ email: 'new@x.test', role: 'VIEWER', allSites: true });
    expect(res.status).toBe(201);
    const row = await prisma.emailOutbox.findFirstOrThrow();
    expect(row).toMatchObject({ template: 'invitation', toEmail: 'new@x.test', locale: 'de', organizationId: t.org.id, status: 'PENDING' });
    expect(row.dedupeKey).toBe(`invitation:${res.body.id}`);
    expect(JSON.stringify(row)).not.toContain(res.body.acceptUrl.split('/invite/')[1]);
    await processEmailOutbox();
    const mail = mem.messages[0]!;
    expect(mail.subject).toContain('Einladung');
    expect(urlOf(mail)).toBe(res.body.acceptUrl);
    // The caller-controlled organization name is stripped of markup characters (security review 2, M1), then HTML-escaped.
    expect(mail.html).toContain('Müller b GmbH b');
    expect(mail.html).not.toContain('<b>GmbH</b>');
    expect(mail.html).not.toContain('&lt;b&gt;');
    const accept = await api().post(`/api/v1/invitations/${res.body.acceptUrl.split('/invite/')[1]}/accept`).send({ name: 'New P', password: PW });
    expect(accept.status).toBe(201);
    expect(accept.body.user.emailVerified).toBe(true);
  });

  it('a newer invitation / a revocation cancels the older pending e-mail', async () => {
    const t = await createTenantWithRoles(['OWNER']);
    const base = `/api/v1/organizations/${t.org.id}/invitations`;
    const a = await api(t.members.OWNER.token).post(base).send({ email: 'dup@x.test', role: 'VIEWER', allSites: true });
    const b = await api(t.members.OWNER.token).post(base).send({ email: 'dup@x.test', role: 'FINANCE', allSites: true });
    await api(t.members.OWNER.token).delete(`${base}/${b.body.id}`).expect(204);
    await processEmailOutbox();
    expect(mem.messages).toHaveLength(0);
    const rows = await prisma.emailOutbox.findMany();
    expect(rows.map((r) => r.lastError).sort()).toEqual(['revoked', 'superseded']);
    expect(a.status).toBe(201);
  });

  it('REQUIRE_VERIFIED_EMAIL gates invitation creation for unverified native users only', async () => {
    const t = await createTenantWithRoles(['OWNER']);
    const base = `/api/v1/organizations/${t.org.id}/invitations`;
    const body = { email: 'g@x.test', role: 'VIEWER', allSites: true };
    (config as { REQUIRE_VERIFIED_EMAIL: string }).REQUIRE_VERIFIED_EMAIL = 'true';
    try {
      await prisma.user.update({ where: { id: t.members.OWNER.user.id }, data: { emailVerifiedAt: null } });
      expect((await api(t.members.OWNER.token).post(base).send(body)).body.code).toBe('EMAIL_NOT_VERIFIED');
      await prisma.user.update({ where: { id: t.members.OWNER.user.id }, data: { emailVerifiedAt: new Date() } });
      expect((await api(t.members.OWNER.token).post(base).send(body)).status).toBe(201);
    } finally {
      (config as { REQUIRE_VERIFIED_EMAIL: string }).REQUIRE_VERIFIED_EMAIL = 'false';
    }
  });
});
