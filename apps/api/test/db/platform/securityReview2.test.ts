/**
 * Independent security review 2 (NORASTOCK-002), platform side: M1 / M10 (invitation mail abuse), L4 (reset / verification
 * token DoS), L9 (reset timing floor), L11 (trust proxy), Info (SERVICE sessions cannot accept invitations).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { createTenantWithRoles } from '../../support/factories.js';
import { config } from '../../../src/config.js';
import { createApp } from '../../../src/app.js';
import { randomToken, sha256 } from '../../../src/lib/crypto.js';
import { signAccessToken } from '../../../src/auth/tokens.js';
import { __resetAuthRateLimiters } from '../../../src/platform/auth.js';
import { processEmailOutbox } from '../../../src/platform/emailOutbox.js';
import { setMailProvider } from '../../../src/platform/mail.js';
import { MemoryMailProvider } from '../../../src/platform/mailProviders.js';
import { api } from './_app.js';

const PW = 'Sup3r-secret-pass';
let mem: MemoryMailProvider;
const saved = {
  provider: config.MAIL_PROVIDER,
  req: config.REQUIRE_VERIFIED_EMAIL,
  perOrg: config.INVITATION_RATE_PER_ORG_HOUR,
  perInviter: config.INVITATION_RATE_PER_INVITER_HOUR,
  floor: config.PASSWORD_RESET_MIN_RESPONSE_MS,
};

beforeEach(async () => {
  await resetDatabase();
  __resetAuthRateLimiters();
  mem = new MemoryMailProvider('test');
  setMailProvider(mem);
});
afterEach(() => {
  config.MAIL_PROVIDER = saved.provider;
  config.REQUIRE_VERIFIED_EMAIL = saved.req;
  config.INVITATION_RATE_PER_ORG_HOUR = saved.perOrg;
  config.INVITATION_RATE_PER_INVITER_HOUR = saved.perInviter;
  config.PASSWORD_RESET_MIN_RESPONSE_MS = saved.floor;
});
afterAll(() => prisma.$disconnect());

const tokenFromMail = (text: string, path: string) => new RegExp(`${path}/([A-Za-z0-9_-]+)`).exec(text)![1]!;

describe('M1: invitation mail caps', () => {
  async function setup() {
    const t = await createTenantWithRoles(['OWNER', 'ORG_ADMIN']);
    return { ...t, base: `/api/v1/organizations/${t.org.id}/invitations` };
  }
  const invite = (token: string, base: string, n: number) => api(token).post(base).send({ email: `p${n}@invitee.test`, role: 'VIEWER', allSites: true });

  it('per-inviter hourly cap: over the cap -> 429 INVITATION_RATE_LIMITED, nothing created or mailed', async () => {
    const t = await setup();
    config.INVITATION_RATE_PER_INVITER_HOUR = 3;
    for (let i = 0; i < 3; i++) expect((await invite(t.members.OWNER.token, t.base, i)).status).toBe(201);
    const over = await invite(t.members.OWNER.token, t.base, 3);
    expect(over.status).toBe(429);
    expect(over.body.code).toBe('INVITATION_RATE_LIMITED');
    expect(await prisma.invitation.count()).toBe(3);
    expect(await prisma.emailOutbox.count({ where: { template: 'invitation' } })).toBe(3);
    // the cap is per inviter: a second admin of the same organization is still under their own budget
    expect((await invite(t.members.ORG_ADMIN.token, t.base, 10)).status).toBe(201);
  });

  it('per-organization hourly cap applies across inviters; the window slides', async () => {
    const t = await setup();
    config.INVITATION_RATE_PER_ORG_HOUR = 3;
    expect((await invite(t.members.OWNER.token, t.base, 0)).status).toBe(201);
    expect((await invite(t.members.ORG_ADMIN.token, t.base, 1)).status).toBe(201);
    expect((await invite(t.members.OWNER.token, t.base, 2)).status).toBe(201);
    const over = await invite(t.members.ORG_ADMIN.token, t.base, 3);
    expect(over.status).toBe(429);
    expect(over.body.code).toBe('INVITATION_RATE_LIMITED');
    // invitations older than one hour no longer count
    await prisma.invitation.updateMany({ data: { createdAt: new Date(Date.now() - 2 * 3_600_000) } });
    expect((await invite(t.members.ORG_ADMIN.token, t.base, 4)).status).toBe(201);
  });

  it('defaults are sane (50 per organization, 20 per inviter)', () => {
    expect(saved.perOrg).toBe(50);
    expect(saved.perInviter).toBe(20);
  });

  it('a rate-limited recipient (security-mail budget used up) rolls the invitation back and keeps the older pending one', async () => {
    const t = await setup();
    const first = await api(t.members.OWNER.token).post(t.base).send({ email: 'victim@invitee.test', role: 'VIEWER', allSites: true });
    expect(first.status).toBe(201);
    // exhaust the per-recipient mail budget for this address
    const budget = config.MAIL_RATE_PER_RECIPIENT_HOUR;
    for (let i = 0; i < budget; i++) {
      await prisma.emailOutbox.create({ data: { dedupeKey: `x:${i}`, template: 'password_reset', toEmail: 'victim@invitee.test', expiresAt: new Date(Date.now() + 3_600_000), nextAttemptAt: new Date() } });
    }
    const second = await api(t.members.OWNER.token).post(t.base).send({ email: 'victim@invitee.test', role: 'VIEWER', allSites: true });
    expect(second.status).toBe(429);
    expect(second.body.code).toBe('INVITATION_RATE_LIMITED');
    const rows = await prisma.invitation.findMany({ where: { email: 'victim@invitee.test' } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.revokedAt).toBeNull(); // the earlier invitation was not superseded
  });
});

describe('M1: verified inviter e-mail', () => {
  it('REQUIRE_VERIFIED_EMAIL=true: an unverified inviter gets 403 EMAIL_NOT_VERIFIED, a verified one is allowed', async () => {
    const t = await createTenantWithRoles(['OWNER']);
    const base = `/api/v1/organizations/${t.org.id}/invitations`;
    config.REQUIRE_VERIFIED_EMAIL = 'true';
    const denied = await api(t.members.OWNER.token).post(base).send({ email: 'a@invitee.test', role: 'VIEWER', allSites: true });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('EMAIL_NOT_VERIFIED');
    expect(await prisma.invitation.count()).toBe(0);
    await prisma.user.update({ where: { id: t.members.OWNER.user.id }, data: { emailVerifiedAt: new Date() } });
    expect((await api(t.members.OWNER.token).post(base).send({ email: 'a@invitee.test', role: 'VIEWER', allSites: true })).status).toBe(201);
  });
});

describe('M1: organization name in the invitation mail', () => {
  it('is sanitized, quoted, flagged as unverified and never a link', async () => {
    const t = await createTenantWithRoles(['OWNER']);
    await prisma.organization.update({ where: { id: t.org.id }, data: { defaultLocale: 'en', name: 'Secure Bank Support https://phish.test/login‮ "URGENT"' } });
    const res = await api(t.members.OWNER.token).post(`/api/v1/organizations/${t.org.id}/invitations`).send({ email: 'ceo@victim.test', role: 'ORG_ADMIN' });
    expect(res.status).toBe(201);
    await processEmailOutbox({ limit: 10 });
    const m = mem.messages.find((x) => x.to === 'ceo@victim.test')!;
    expect(m.subject).not.toMatch(/[‮/:]/);
    expect(m.subject).toContain('"Secure Bank Support https phish. test login URGENT"');
    expect(m.text).toContain('not verified by NoraStock');
    expect(m.html).not.toContain('phish.test');
    expect(m.html.match(/<a /g)).toHaveLength(1);
    expect(config.PUBLIC_BASE_URL.length).toBeGreaterThan(0);
  });
});

describe('M10: acceptUrl in the invitation response', () => {
  it('is returned for log/memory providers (non-production) and withheld with a real (smtp) provider; the mail still carries the link', async () => {
    const t = await createTenantWithRoles(['OWNER']);
    const base = `/api/v1/organizations/${t.org.id}/invitations`;
    const dev = await api(t.members.OWNER.token).post(base).send({ email: 'dev@invitee.test', role: 'VIEWER', allSites: true });
    expect(dev.status).toBe(201);
    expect(dev.body.acceptUrl).toMatch(/\/invite\/[A-Za-z0-9_-]{30,}$/);

    config.MAIL_PROVIDER = 'smtp';
    const real = await api(t.members.OWNER.token).post(base).send({ email: 'real@invitee.test', role: 'VIEWER', allSites: true });
    expect(real.status).toBe(201);
    expect(real.body.acceptUrl).toBeUndefined();
    expect(JSON.stringify(real.body)).not.toContain('/invite/');
    await processEmailOutbox({ limit: 10 });
    const mail = mem.messages.find((x) => x.to === 'real@invitee.test')!;
    const token = tokenFromMail(mail.text, 'invite');
    expect((await prisma.invitation.findFirstOrThrow({ where: { email: 'real@invitee.test' } })).tokenHash).toBe(sha256(token));
    // the invitee (mailbox owner) can still accept
    const acc = await api().post(`/api/v1/invitations/${token}/accept`).send({ name: 'Real', password: PW });
    expect(acc.status).toBe(201);
  });
});

describe('L4: rate-limited reset / verification mails never burn the existing token', () => {
  async function signedUp() {
    const su = await api().post('/api/v1/auth/signup').send({ name: 'Vic', email: 'victim@corp.test', password: PW, organizationName: 'Vorg' });
    expect(su.status).toBe(201);
    await processEmailOutbox({ limit: 50 });
    return su.body as { accessToken: string };
  }

  it('password reset: requests beyond the recipient budget create no token and keep the last emailed link valid', async () => {
    await signedUp();
    await prisma.emailOutbox.deleteMany({});
    const budget = config.MAIL_RATE_PER_RECIPIENT_HOUR;
    for (let i = 0; i < budget; i++) {
      expect((await api().post('/api/v1/auth/password-reset/request').send({ email: 'victim@corp.test' })).status).toBe(202);
    }
    await processEmailOutbox({ limit: 50 });
    // each request supersedes the previous (still unsent) one: exactly one mail, for the newest token, is delivered
    const resets = mem.messages.filter((m) => /reset-password/.test(m.text));
    expect(resets).toHaveLength(1);
    expect(await prisma.emailOutbox.count({ where: { template: 'password_reset' } })).toBe(budget);
    const live = tokenFromMail(resets[resets.length - 1]!.text, 'reset-password');
    const tokensBefore = await prisma.passwordResetToken.count();
    // the attacker keeps going: no mail is enqueued, hence no new token and no invalidation
    __resetAuthRateLimiters();
    for (let i = 0; i < 4; i++) expect((await api().post('/api/v1/auth/password-reset/request').send({ email: 'victim@corp.test' })).status).toBe(202);
    expect(await prisma.passwordResetToken.count()).toBe(tokensBefore);
    expect(await prisma.passwordResetToken.count({ where: { usedAt: null } })).toBe(1);
    const conf = await api().post('/api/v1/auth/password-reset/confirm').send({ token: live, newPassword: 'Another-Str0ng-Pass!' });
    expect(conf.status).toBe(204);
  });

  it('e-mail verification resend: same guarantee', async () => {
    const su = await signedUp();
    const budget = config.MAIL_RATE_PER_RECIPIENT_HOUR;
    // signup already used one mail of the budget
    for (let i = 0; i < budget - 1; i++) expect((await api(su.accessToken).post('/api/v1/auth/email-verification/request').send({})).status).toBe(202);
    await processEmailOutbox({ limit: 50 });
    const mails = mem.messages.filter((m) => /verify-email/.test(m.text));
    expect(mails).toHaveLength(2); // the signup mail (sent earlier) + the newest resend; the ones in between were superseded unsent
    expect(await prisma.emailOutbox.count({ where: { template: 'email_verification' } })).toBe(budget);
    const live = tokenFromMail(mails[mails.length - 1]!.text, 'verify-email');
    const before = await prisma.emailVerificationToken.count();
    for (let i = 0; i < 3; i++) await api(su.accessToken).post('/api/v1/auth/email-verification/request').send({});
    expect(await prisma.emailVerificationToken.count()).toBe(before);
    expect(await prisma.emailVerificationToken.count({ where: { usedAt: null } })).toBe(1);
    expect((await api().post('/api/v1/auth/email-verification/confirm').send({ token: live })).status).toBeLessThan(300);
  });
});

describe('L9: password-reset response time does not depend on whether the account exists', () => {
  it('every outcome (existing, unknown, throttled) takes at least the configured floor', async () => {
    await api().post('/api/v1/auth/signup').send({ name: 'E', email: 'exists@corp.test', password: PW, organizationName: 'Eorg' });
    config.PASSWORD_RESET_MIN_RESPONSE_MS = 250;
    const time = async (email: string) => {
      const t0 = process.hrtime.bigint();
      const r = await api().post('/api/v1/auth/password-reset/request').send({ email });
      expect(r.status).toBe(202);
      return Number(process.hrtime.bigint() - t0) / 1e6;
    };
    const existing = await time('exists@corp.test');
    const unknown = await time('nobody@corp.test');
    expect(existing).toBeGreaterThanOrEqual(240);
    expect(unknown).toBeGreaterThanOrEqual(240);
  });
});

describe('L11: trust proxy hop count', () => {
  it('createApp honours TRUST_PROXY_HOPS (default 1)', () => {
    expect(config.TRUST_PROXY_HOPS).toBe(1);
    expect(createApp().get('trust proxy')).toBe(config.TRUST_PROXY_HOPS);
  });
});

describe('Info: invitation accept refuses SERVICE sessions as the signed-in account', () => {
  it('a SERVICE session bearer cannot accept an invitation addressed to its (reserved) service account', async () => {
    const t = await createTenantWithRoles(['OWNER']);
    const svcUser = await prisma.user.create({ data: { email: 'svc-abc@service.norastock.invalid', name: 'svc', passwordHash: null } });
    const token = 'invite-token-for-service-account-000000000000';
    await prisma.invitation.create({
      data: { organizationId: t.org.id, email: svcUser.email, role: 'VIEWER', allSites: true, siteIds: [], tokenHash: sha256(token), invitedById: t.members.OWNER.user.id, expiresAt: new Date(Date.now() + 86_400_000) },
    });
    const integ = await prisma.integrationClient.create({ data: { kind: 'NORAMEDI', name: 'I', issuer: `https://i.test/${Math.random()}` } });
    const s = await prisma.authSession.create({
      data: { userId: svcUser.id, kind: 'SERVICE', integrationId: integ.id, refreshTokenHash: sha256(randomToken()), expiresAt: new Date(Date.now() + 600_000) },
    });
    const bearer = signAccessToken({ sub: svcUser.id, sid: s.id, amr: 'fed' });
    const res = await api(bearer).post(`/api/v1/invitations/${token}/accept`).send({});
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('LOGIN_REQUIRED');
    expect(await prisma.membership.count({ where: { userId: svcUser.id } })).toBe(0);
  });
});
