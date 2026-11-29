import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { api } from './_app.js';
import { __resetAuthRateLimiters } from '../../../src/platform/auth.js';
import { setMailProvider } from '../../../src/platform/mail.js';
import { MemoryMailProvider } from '../../../src/platform/mailProviders.js';
import { processEmailOutbox } from '../../../src/platform/emailOutbox.js';
import { sha256 } from '../../../src/lib/crypto.js';
import { config } from '../../../src/config.js';
import { createSessionToken } from '../../support/factories.js';

const PW = 'Sup3r-secret-pass';
let mem: MemoryMailProvider;
const tokenFrom = (m: { text: string }) => /verify-email\/([A-Za-z0-9_-]+)/.exec(m.text)![1]!;

const signup = (email = 'owner@acme.test', extra: Record<string, unknown> = {}) =>
  api().post('/api/v1/auth/signup').send({ name: 'Ada', email, password: PW, organizationName: 'Acme', ...extra });

describe('e-mail verification', () => {
  beforeEach(async () => {
    await resetDatabase();
    __resetAuthRateLimiters();
    mem = new MemoryMailProvider('test');
    setMailProvider(mem);
  });
  afterAll(() => prisma.$disconnect());

  it('signup queues a localized verification mail; the token is hashed, single use, 24h; /me reflects it', async () => {
    const su = await signup('owner@acme.test', { locale: 'fr' });
    expect(su.status).toBe(201);
    expect(su.body.user.emailVerified).toBe(false);
    await processEmailOutbox();
    expect(mem.messages).toHaveLength(1);
    expect(mem.messages[0]!.subject).toContain('Confirmez');
    const token = tokenFrom(mem.messages[0]!);
    const row = await prisma.emailVerificationToken.findFirstOrThrow();
    expect(row.tokenHash).toBe(sha256(token));
    const hours = (row.expiresAt.getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThan(24.1);
    expect((await api(su.body.accessToken).get('/api/v1/auth/me')).body.user.emailVerified).toBe(false);

    expect((await api().post('/api/v1/auth/email-verification/confirm').send({ token: 'nope-nope-nope' })).body.code).toBe('EMAIL_VERIFICATION_TOKEN_INVALID');
    expect((await api().post('/api/v1/auth/email-verification/confirm').send({ token })).status).toBe(204);
    expect((await api().post('/api/v1/auth/email-verification/confirm').send({ token })).status).toBe(400); // single use
    expect((await prisma.user.findUniqueOrThrow({ where: { email: 'owner@acme.test' } })).emailVerifiedAt).not.toBeNull();
    expect((await api(su.body.accessToken).get('/api/v1/auth/me')).body.user.emailVerified).toBe(true);
    expect(await prisma.auditLog.count({ where: { action: 'auth.email_verified' } })).toBe(1);
  });

  it('expired tokens are refused', async () => {
    await signup();
    await processEmailOutbox();
    const token = tokenFrom(mem.messages[0]!);
    await prisma.emailVerificationToken.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await api().post('/api/v1/auth/email-verification/confirm').send({ token })).body.code).toBe('EMAIL_VERIFICATION_TOKEN_INVALID');
    expect((await prisma.user.findFirstOrThrow()).emailVerifiedAt).toBeNull();
  });

  it('resend: 202, supersedes the older link, nothing for verified users, rate limited per user', async () => {
    const su = await signup();
    await processEmailOutbox();
    const first = tokenFrom(mem.messages[0]!);
    mem.messages.length = 0;
    expect((await api(su.body.accessToken).post('/api/v1/auth/email-verification/request').send({})).status).toBe(202);
    await processEmailOutbox();
    expect(mem.messages).toHaveLength(1);
    const second = tokenFrom(mem.messages[0]!);
    expect(second).not.toBe(first);
    expect((await api().post('/api/v1/auth/email-verification/confirm').send({ token: first })).status).toBe(400);
    expect((await api().post('/api/v1/auth/email-verification/confirm').send({ token: second })).status).toBe(204);
    // already verified: still 202, no new mail
    mem.messages.length = 0;
    expect((await api(su.body.accessToken).post('/api/v1/auth/email-verification/request').send({})).status).toBe(202);
    await processEmailOutbox();
    expect(mem.messages).toHaveLength(0);
    // the per-user budget (MAIL_RATE_PER_RECIPIENT_HOUR) is shared by all hits, including this one
    let status = 202;
    for (let i = 0; i < config.MAIL_RATE_PER_RECIPIENT_HOUR + 1 && status === 202; i++) {
      status = (await api(su.body.accessToken).post('/api/v1/auth/email-verification/request').send({})).status;
    }
    expect(status).toBe(429);
  });

  it('resend requires authentication', async () => {
    expect((await api().post('/api/v1/auth/email-verification/request').send({})).status).toBe(401);
  });

  it('federated sessions are treated as verified and never get a verification mail', async () => {
    const su = await signup();
    await processEmailOutbox();
    mem.messages.length = 0;
    const fedToken = await createSessionToken((await prisma.user.findFirstOrThrow()).id, 'FEDERATED');
    const me = await api(fedToken).get('/api/v1/auth/me');
    expect(me.body.user).toMatchObject({ federated: true, emailVerified: true });
    expect((await api(fedToken).post('/api/v1/auth/email-verification/request').send({})).status).toBe(202);
    await processEmailOutbox();
    expect(mem.messages).toHaveLength(0);
    expect(su.status).toBe(201);
  });

  it('a password reset proves mailbox ownership; a password change invalidates outstanding reset links', async () => {
    const su = await signup();
    await processEmailOutbox();
    mem.messages.length = 0;
    await api().post('/api/v1/auth/password-reset/request').send({ email: 'owner@acme.test' }).expect(202);
    await processEmailOutbox();
    const resetToken = /reset-password\/([A-Za-z0-9_-]+)/.exec(mem.messages[0]!.text)![1]!;
    // change the password while the reset link is outstanding → link dead
    expect((await api(su.body.accessToken).post('/api/v1/auth/me/password').send({ currentPassword: PW, newPassword: 'Another-pass-99' })).status).toBe(204);
    expect((await api().post('/api/v1/auth/password-reset/confirm').send({ token: resetToken, newPassword: 'Brand-new-pass-1' })).body.code).toBe('RESET_TOKEN_INVALID');

    mem.messages.length = 0;
    await api().post('/api/v1/auth/password-reset/request').send({ email: 'owner@acme.test' }).expect(202);
    await processEmailOutbox();
    const t2 = /reset-password\/([A-Za-z0-9_-]+)/.exec(mem.messages[0]!.text)![1]!;
    expect((await api().post('/api/v1/auth/password-reset/confirm').send({ token: t2, newPassword: 'Brand-new-pass-1' })).status).toBe(204);
    expect((await prisma.user.findFirstOrThrow()).emailVerifiedAt).not.toBeNull();
  });

  it('password reset: a second request supersedes the first (old mail cancelled, old link dead); unknown address leaks nothing', async () => {
    await signup();
    await processEmailOutbox();
    mem.messages.length = 0;
    const r1 = await api().post('/api/v1/auth/password-reset/request').send({ email: 'owner@acme.test' });
    const r2 = await api().post('/api/v1/auth/password-reset/request').send({ email: 'owner@acme.test' });
    const ghost = await api().post('/api/v1/auth/password-reset/request').send({ email: 'ghost@acme.test' });
    expect([r1.status, r2.status, ghost.status]).toEqual([202, 202, 202]);
    expect(ghost.body).toEqual(r1.body);
    await processEmailOutbox();
    expect(mem.messages).toHaveLength(1); // the first, still-pending mail was cancelled
    expect(await prisma.emailOutbox.count({ where: { toEmail: 'ghost@acme.test' } })).toBe(0);
  });

  it('per-recipient limit: spamming reset requests for one address stops queueing without changing the response', async () => {
    await signup();
    await processEmailOutbox();
    const before = await prisma.emailOutbox.count();
    for (let i = 0; i < config.MAIL_RATE_PER_RECIPIENT_HOUR + 3; i++) {
      expect((await api().post('/api/v1/auth/password-reset/request').send({ email: 'owner@acme.test' })).status).toBe(202);
    }
    const queued = (await prisma.emailOutbox.count()) - before;
    expect(queued).toBeLessThanOrEqual(config.MAIL_RATE_PER_RECIPIENT_HOUR); // signup mail already used one slot
    expect(queued).toBeGreaterThan(0);
  });
});
