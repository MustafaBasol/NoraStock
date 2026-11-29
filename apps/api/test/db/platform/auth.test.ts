import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { api } from './_app.js';
import { __resetAuthRateLimiters } from '../../../src/platform/auth.js';
import { setMailProvider } from '../../../src/platform/mail.js';
import { MemoryMailProvider } from '../../../src/platform/mailProviders.js';
import { processEmailOutbox } from '../../../src/platform/emailOutbox.js';
import { sha256 } from '../../../src/lib/crypto.js';
import { hashPassword } from '../../../src/auth/password.js';

const PASSWORD = 'Sup3r-secret-pass';

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie'] as string[] | undefined;
  const c = raw?.find((x) => x.startsWith('ns_refresh='));
  if (!c) throw new Error('no refresh cookie');
  return c;
}
const cookiePair = (c: string) => c.split(';')[0]!;

async function signup(email = 'owner@acme.test', extra: Record<string, unknown> = {}) {
  return api().post('/api/v1/auth/signup').send({ name: 'Ada Owner', email, password: PASSWORD, organizationName: 'Acme Stores', ...extra });
}

describe('platform auth', () => {
  beforeEach(async () => {
    await resetDatabase();
    __resetAuthRateLimiters();
    setMailProvider(new MemoryMailProvider('test'));
  });
  afterAll(() => prisma.$disconnect());

  it('signup creates user, org, default site, OWNER membership and a 30-day trial', async () => {
    const res = await signup();
    expect(res.status).toBe(201);
    expect(res.body.accessToken).toEqual(expect.any(String));
    expect(res.body.user).toMatchObject({ email: 'owner@acme.test', federated: false, isPlatformAdmin: false });
    expect(res.body.user).not.toHaveProperty('passwordHash');
    const cookie = cookieOf(res);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect(cookie).toMatch(/Path=\/api\/v1\/auth/);

    const org = await prisma.organization.findFirstOrThrow({ include: { sites: true, memberships: true, subscription: true } });
    expect(org.slug).toBe('acme-stores');
    expect(org.sites).toHaveLength(1);
    expect(org.memberships[0]).toMatchObject({ role: 'OWNER', allSites: true, status: 'ACTIVE' });
    expect(org.subscription).toMatchObject({ planCode: 'trial', status: 'TRIALING' });
    const days = (org.subscription!.trialEndsAt!.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29);
    expect(days).toBeLessThan(30.1);
    expect(await prisma.auditLog.count({ where: { action: 'auth.signup', organizationId: org.id } })).toBe(1);
  });

  it('signup: duplicate email 409, weak password 400, unique slug for same org name', async () => {
    expect((await signup()).status).toBe(201);
    expect((await signup()).status).toBe(409);
    expect((await signup('b@acme.test', { password: 'short' })).body.code).toBe('WEAK_PASSWORD');
    expect((await signup('c@acme.test')).status).toBe(201);
    const slugs = (await prisma.organization.findMany()).map((o) => o.slug).sort();
    expect(new Set(slugs).size).toBe(2);
  });

  it('login: success, generic failure, lastLoginAt, federated/service accounts refused', async () => {
    await signup();
    const ok = await api().post('/api/v1/auth/login').send({ email: 'OWNER@acme.test', password: PASSWORD });
    expect(ok.status).toBe(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { email: 'owner@acme.test' } })).lastLoginAt).not.toBeNull();

    const wrong = await api().post('/api/v1/auth/login').send({ email: 'owner@acme.test', password: 'nope-nope-1' });
    const unknown = await api().post('/api/v1/auth/login').send({ email: 'ghost@acme.test', password: 'nope-nope-1' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual(unknown.body);

    await prisma.user.create({ data: { email: 'sub1@noramedi.federated.invalid', name: 'Fed', passwordHash: await hashPassword(PASSWORD) } });
    const fed = await api().post('/api/v1/auth/login').send({ email: 'sub1@noramedi.federated.invalid', password: PASSWORD });
    expect(fed.status).toBe(401);
    await prisma.user.create({ data: { email: 'nopass@acme.test', name: 'NP', passwordHash: null } });
    expect((await api().post('/api/v1/auth/login').send({ email: 'nopass@acme.test', password: PASSWORD })).status).toBe(401);
  });

  it('login rate limit: 10 failures per email+ip then 429; other email unaffected', async () => {
    await signup();
    for (let i = 0; i < 10; i++) {
      expect((await api().post('/api/v1/auth/login').send({ email: 'owner@acme.test', password: 'bad-bad-bad-1' })).status).toBe(401);
    }
    const blocked = await api().post('/api/v1/auth/login').send({ email: 'owner@acme.test', password: PASSWORD });
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
    expect((await api().post('/api/v1/auth/login').send({ email: 'other@acme.test', password: 'bad-bad-bad-1' })).status).toBe(401);
  });

  it('refresh: needs csrf header + cookie, rotates, and detects reuse (revokes all sessions)', async () => {
    const su = await signup();
    const c1 = cookiePair(cookieOf(su));
    expect((await api().post('/api/v1/auth/refresh').set('Cookie', c1)).status).toBe(403);
    expect((await api().post('/api/v1/auth/refresh').set('x-norastock-csrf', '1')).status).toBe(401);

    const r1 = await api().post('/api/v1/auth/refresh').set('Cookie', c1).set('x-norastock-csrf', '1');
    expect(r1.status).toBe(200);
    expect(r1.body.accessToken).toEqual(expect.any(String));
    const c2 = cookiePair(cookieOf(r1));
    expect(c2).not.toBe(c1);
    // new access token works
    expect((await api(r1.body.accessToken).get('/api/v1/auth/me')).status).toBe(200);

    // reuse of the rotated-away token is rejected AND (M5, tombstone) is treated as theft: every session is revoked
    const reuse = await api().post('/api/v1/auth/refresh').set('Cookie', c1).set('x-norastock-csrf', '1');
    expect(reuse.status).toBe(401);
    const r2 = await api().post('/api/v1/auth/refresh').set('Cookie', c2).set('x-norastock-csrf', '1');
    expect(r2.status).toBe(401);
    expect((await api(r1.body.accessToken).get('/api/v1/auth/me')).status).toBe(401);
  });

  it('refresh: replay of a revoked session token revokes every session of the user', async () => {
    const su = await signup();
    const cookie = cookiePair(cookieOf(su));
    const token = cookie.split('=')[1]!;
    await api(su.body.accessToken).get('/api/v1/auth/me').expect(200);
    const second = await api().post('/api/v1/auth/login').send({ email: 'owner@acme.test', password: PASSWORD });
    // revoke the first session (e.g. logout elsewhere) then replay its refresh token
    await prisma.authSession.updateMany({ where: { refreshTokenHash: sha256(token) }, data: { revokedAt: new Date() } });
    const replay = await api().post('/api/v1/auth/refresh').set('Cookie', cookie).set('x-norastock-csrf', '1');
    expect(replay.status).toBe(401);
    expect((await api(second.body.accessToken).get('/api/v1/auth/me')).status).toBe(401);
  });

  it('logout revokes the session and clears the cookie', async () => {
    const su = await signup();
    const cookie = cookiePair(cookieOf(su));
    expect((await api().post('/api/v1/auth/logout').set('Cookie', cookie)).status).toBe(403);
    const out = await api().post('/api/v1/auth/logout').set('Cookie', cookie).set('x-norastock-csrf', '1');
    expect(out.status).toBe(204);
    expect(cookieOf(out)).toMatch(/ns_refresh=;/);
    expect((await api(su.body.accessToken).get('/api/v1/auth/me')).status).toBe(401);
    expect((await api().post('/api/v1/auth/refresh').set('Cookie', cookie).set('x-norastock-csrf', '1')).status).toBe(401);
  });

  it('me: shape, patch name/locale, change password revokes OTHER sessions only', async () => {
    const su = await signup();
    const me = await api(su.body.accessToken).get('/api/v1/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.memberships).toEqual([
      expect.objectContaining({ organizationName: 'Acme Stores', organizationSlug: 'acme-stores', organizationStatus: 'ACTIVE', role: 'OWNER', allSites: true }),
    ]);
    const patched = await api(su.body.accessToken).patch('/api/v1/auth/me').send({ name: 'Ada L.', locale: 'en' });
    expect(patched.body.user).toMatchObject({ name: 'Ada L.', locale: 'en' });
    expect((await api(su.body.accessToken).patch('/api/v1/auth/me').send({})).status).toBe(400);

    const other = await api().post('/api/v1/auth/login').send({ email: 'owner@acme.test', password: PASSWORD });
    const bad = await api(su.body.accessToken).post('/api/v1/auth/me/password').send({ currentPassword: 'wrong-wrong-1', newPassword: 'Another-pass-99' });
    expect(bad.status).toBe(401);
    const ok = await api(su.body.accessToken).post('/api/v1/auth/me/password').send({ currentPassword: PASSWORD, newPassword: 'Another-pass-99' });
    expect(ok.status).toBe(204);
    expect((await api(su.body.accessToken).get('/api/v1/auth/me')).status).toBe(200);
    expect((await api(other.body.accessToken).get('/api/v1/auth/me')).status).toBe(401);
    expect((await api().post('/api/v1/auth/login').send({ email: 'owner@acme.test', password: 'Another-pass-99' })).status).toBe(200);
  });

  it('password reset: always 202, token hashed, single use, revokes sessions, refuses federated', async () => {
    const mem = new MemoryMailProvider('test');
    setMailProvider(mem);
    const sent = mem.messages;
    const urlOf = (m: { text: string }) => /https?:\/\/\S+/.exec(m.text)![0];
    const su = await signup();
    await processEmailOutbox(); // sign-up verification e-mail
    sent.length = 0;
    expect((await api().post('/api/v1/auth/password-reset/request').send({ email: 'ghost@acme.test' })).status).toBe(202);
    await processEmailOutbox();
    expect(sent).toHaveLength(0);
    expect((await api().post('/api/v1/auth/password-reset/request').send({ email: 'owner@acme.test' })).status).toBe(202);
    await processEmailOutbox();
    expect(sent).toHaveLength(1);
    const token = urlOf(sent[0]!).split('/').pop()!;
    const row = await prisma.passwordResetToken.findFirstOrThrow();
    expect(row.tokenHash).toBe(sha256(token));
    expect(row.tokenHash).not.toBe(token);
    expect(row.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(3_600_000);

    expect((await api().post('/api/v1/auth/password-reset/confirm').send({ token, newPassword: 'weak' })).body.code).toBe('WEAK_PASSWORD');
    expect((await api().post('/api/v1/auth/password-reset/confirm').send({ token, newPassword: 'Brand-new-pass-1' })).status).toBe(204);
    expect((await api().post('/api/v1/auth/password-reset/confirm').send({ token, newPassword: 'Brand-new-pass-2' })).status).toBe(400);
    expect((await api(su.body.accessToken).get('/api/v1/auth/me')).status).toBe(401);
    expect((await api().post('/api/v1/auth/login').send({ email: 'owner@acme.test', password: 'Brand-new-pass-1' })).status).toBe(200);

    await prisma.user.create({ data: { email: 'x@noramedi.federated.invalid', name: 'F', passwordHash: await hashPassword(PASSWORD) } });
    await api().post('/api/v1/auth/password-reset/request').send({ email: 'x@noramedi.federated.invalid' }).expect(202);
    await processEmailOutbox();
    expect(sent).toHaveLength(1);
  });

  it('signup can be disabled by ALLOW_SELF_SIGNUP', async () => {
    const { config } = await import('../../../src/config.js');
    (config as { ALLOW_SELF_SIGNUP: string }).ALLOW_SELF_SIGNUP = 'false';
    try {
      expect((await signup()).body.code).toBe('SIGNUP_DISABLED');
    } finally {
      (config as { ALLOW_SELF_SIGNUP: string }).ALLOW_SELF_SIGNUP = 'true';
    }
  });

  it('API keys cannot use /auth/me', async () => {
    expect((await api('nsk_doesnotexist').get('/api/v1/auth/me')).status).toBe(401);
  });
});

describe('POST /auth/launch (federated session from a launch code)', () => {
  beforeEach(async () => {
    await resetDatabase();
    __resetAuthRateLimiters();
  });

  async function fixture() {
    const org = await prisma.organization.create({ data: { name: 'Linked Org', slug: `linked-${Math.random().toString(36).slice(2, 8)}` } });
    const site = await prisma.site.create({ data: { organizationId: org.id, name: 'S1' } });
    const client = await prisma.integrationClient.create({ data: { kind: 'NORAMEDI', name: 'NM', issuer: `https://nm-${Math.random().toString(36).slice(2, 8)}.example` } });
    await prisma.integrationTenantLink.create({ data: { integrationId: client.id, externalOrganizationId: 'ext-org', organizationId: org.id } });
    const user = await prisma.user.create({ data: { email: 'sub-1@noramedi.federated.invalid', name: 'Fed User' } });
    await prisma.membership.create({ data: { organizationId: org.id, userId: user.id, role: 'PRACTITIONER', allSites: false } });
    const code = 'launch-code-' + 'x'.repeat(30);
    await prisma.launchCode.create({
      data: { codeHash: sha256(code), integrationId: client.id, userId: user.id, organizationId: org.id, siteId: site.id, returnPath: '/inventory', expiresAt: new Date(Date.now() + 60_000) },
    });
    return { org, site, client, user, code };
  }

  it('issues a FEDERATED session, returns org/site/returnPath, is single use', async () => {
    const f = await fixture();
    const res = await api().post('/api/v1/auth/launch').send({ code: f.code });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ organizationId: f.org.id, siteId: f.site.id, returnPath: '/inventory' });
    expect(res.body.user).toMatchObject({ id: f.user.id, federated: true });
    const session = await prisma.authSession.findFirstOrThrow({ where: { userId: f.user.id } });
    expect(session).toMatchObject({ kind: 'FEDERATED', integrationId: f.client.id });
    expect(cookieOf(res)).toMatch(/HttpOnly/i);
    const me = await api(res.body.accessToken).get('/api/v1/auth/me');
    expect(me.body.user.federated).toBe(true);
    expect((await api().post('/api/v1/auth/launch').send({ code: f.code })).status).toBe(401);
    // federated users have no password: change-password and password login are refused
    expect((await api(res.body.accessToken).post('/api/v1/auth/me/password').send({ currentPassword: 'x', newPassword: 'Whatever-123' })).status).toBe(403);
    expect((await api().post('/api/v1/auth/login').send({ email: f.user.email, password: PASSWORD })).status).toBe(401);
  });

  it('unknown code / disabled user is rejected', async () => {
    const f = await fixture();
    expect((await api().post('/api/v1/auth/launch').send({ code: 'nonexistent-code-1234567890' })).status).toBe(401);
    await prisma.user.update({ where: { id: f.user.id }, data: { isActive: false } });
    expect((await api().post('/api/v1/auth/launch').send({ code: f.code })).status).toBe(401);
  });
});
