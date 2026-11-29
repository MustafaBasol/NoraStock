import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { createMember, createSite, createTenantWithRoles } from '../../support/factories.js';
import { hashPassword } from '../../../src/auth/password.js';
import { sha256 } from '../../../src/lib/crypto.js';
import { api } from './_app.js';

const PW = 'Invited-pass-12';

describe('invitations', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  async function setup() {
    const t = await createTenantWithRoles(['OWNER', 'ORG_ADMIN', 'SITE_MANAGER']);
    const site2 = await createSite(t.org.id, 'Second');
    return { ...t, site2, base: `/api/v1/organizations/${t.org.id}/invitations` };
  }
  const tokenOf = (acceptUrl: string) => acceptUrl.split('/invite/')[1]!;

  it('create: returns acceptUrl once, stores only the hash, 7 days, audited; list never exposes the token', async () => {
    const t = await setup();
    const res = await api(t.members.OWNER.token).post(t.base).send({ email: 'New.Person@Example.com', role: 'WAREHOUSE_STAFF', siteIds: [t.site.id] });
    expect(res.status).toBe(201);
    expect(res.body.acceptUrl).toMatch(/\/invite\/[A-Za-z0-9_-]{30,}$/);
    const row = await prisma.invitation.findFirstOrThrow();
    expect(row.email).toBe('new.person@example.com');
    expect(row.tokenHash).toBe(sha256(tokenOf(res.body.acceptUrl)));
    const days = (row.expiresAt.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThan(7.1);
    const list = await api(t.members.OWNER.token).get(t.base);
    expect(list.body.items[0]).toMatchObject({ email: 'new.person@example.com', status: 'PENDING' });
    expect(JSON.stringify(list.body)).not.toContain(tokenOf(res.body.acceptUrl));
    expect(await prisma.auditLog.count({ where: { action: 'invitation.created' } })).toBe(1);
  });

  it('create: rank rules, site validation, admin only, already-member conflict', async () => {
    const t = await setup();
    const other = await createTenantWithRoles(['OWNER']);
    const admin = t.members.ORG_ADMIN.token;
    expect((await api(admin).post(t.base).send({ email: 'a@x.test', role: 'OWNER', allSites: true })).body.code).toBe('ROLE_NOT_GRANTABLE');
    expect((await api(admin).post(t.base).send({ email: 'a@x.test', role: 'ORG_ADMIN' })).status).toBe(403);
    expect((await api(t.members.SITE_MANAGER.token).post(t.base).send({ email: 'a@x.test', role: 'VIEWER', allSites: true })).status).toBe(403);
    expect((await api(admin).post(t.base).send({ email: 'a@x.test', role: 'VIEWER' })).body.code).toBe('SITES_REQUIRED');
    expect((await api(admin).post(t.base).send({ email: 'a@x.test', role: 'VIEWER', siteIds: [other.site.id] })).body.code).toBe('SITE_NOT_IN_ORGANIZATION');
    const member = await createMember(t.org.id, { role: 'VIEWER', allSites: true });
    expect((await api(admin).post(t.base).send({ email: member.user.email, role: 'VIEWER', allSites: true })).body.code).toBe('ALREADY_MEMBER');
    // a newer invite supersedes the older pending one
    await api(admin).post(t.base).send({ email: 'dup@x.test', role: 'VIEWER', allSites: true }).expect(201);
    await api(admin).post(t.base).send({ email: 'dup@x.test', role: 'FINANCE', allSites: true }).expect(201);
    expect(await prisma.invitation.count({ where: { email: 'dup@x.test', revokedAt: null } })).toBe(1);
  });

  it('preview: org name, role, masked email; invalid token 404', async () => {
    const t = await setup();
    const inv = await api(t.members.OWNER.token).post(t.base).send({ email: 'jane.doe@example.com', role: 'VIEWER', allSites: true });
    const p = await api().get(`/api/v1/invitations/${tokenOf(inv.body.acceptUrl)}`);
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ organizationName: t.org.name, role: 'VIEWER', emailMasked: 'j***@example.com', accountExists: false });
    expect(JSON.stringify(p.body)).not.toContain('jane.doe');
    expect((await api().get('/api/v1/invitations/not-a-token')).status).toBe(404);
  });

  it('accept (new account): creates user + membership + site access, returns session, single use', async () => {
    const t = await setup();
    const inv = await api(t.members.OWNER.token).post(t.base).send({ email: 'newbie@x.test', role: 'WAREHOUSE_STAFF', siteIds: [t.site.id, t.site2.id] });
    const token = tokenOf(inv.body.acceptUrl);
    expect((await api().post(`/api/v1/invitations/${token}/accept`).send({ name: 'Newbie' })).body.code).toBe('NAME_AND_PASSWORD_REQUIRED');
    expect((await api().post(`/api/v1/invitations/${token}/accept`).send({ name: 'Newbie', password: 'short' })).body.code).toBe('WEAK_PASSWORD');
    const ok = await api().post(`/api/v1/invitations/${token}/accept`).send({ name: 'Newbie', password: PW });
    expect(ok.status).toBe(201);
    expect(ok.body.user).toMatchObject({ email: 'newbie@x.test', name: 'Newbie' });
    expect(ok.body.organizationId).toBe(t.org.id);
    const m = await prisma.membership.findFirstOrThrow({ where: { organizationId: t.org.id, user: { email: 'newbie@x.test' } }, include: { siteAccess: true } });
    expect(m).toMatchObject({ role: 'WAREHOUSE_STAFF', allSites: false, status: 'ACTIVE' });
    expect(m.siteAccess.map((s) => s.siteId).sort()).toEqual([t.site.id, t.site2.id].sort());
    expect((await api(ok.body.accessToken).get(`/api/v1/organizations/${t.org.id}/context`)).body.sites).toHaveLength(2);
    expect((await api().post(`/api/v1/invitations/${token}/accept`).send({ name: 'Again', password: PW })).status).toBe(404);
    expect((await api().get(`/api/v1/invitations/${token}`)).status).toBe(404);
    expect((await api().post('/api/v1/auth/login').send({ email: 'newbie@x.test', password: PW })).status).toBe(200);
  });

  it('accept (existing account): requires a Bearer of the SAME email', async () => {
    const t = await setup();
    const existing = await createMember((await createTenantWithRoles(['OWNER'])).org.id, { role: 'VIEWER', allSites: true });
    await prisma.user.update({ where: { id: existing.user.id }, data: { passwordHash: await hashPassword(PW) } });
    const inv = await api(t.members.OWNER.token).post(t.base).send({ email: existing.user.email, role: 'FINANCE', allSites: true });
    const token = tokenOf(inv.body.acceptUrl);
    expect((await api().get(`/api/v1/invitations/${token}`)).body.accountExists).toBe(true);
    const anon = await api().post(`/api/v1/invitations/${token}/accept`).send({});
    expect(anon.status).toBe(401);
    expect(anon.body.code).toBe('LOGIN_REQUIRED');
    const stranger = await createMember(t.org.id, { role: 'VIEWER', allSites: true });
    const wrong = await api(stranger.token).post(`/api/v1/invitations/${token}/accept`).send({});
    expect(wrong.status).toBe(403);
    expect(wrong.body.code).toBe('INVITATION_EMAIL_MISMATCH');
    const ok = await api(existing.token).post(`/api/v1/invitations/${token}/accept`).send({});
    expect(ok.status).toBe(201);
    expect((await prisma.membership.findFirstOrThrow({ where: { organizationId: t.org.id, userId: existing.user.id } })).role).toBe('FINANCE');
    expect(await prisma.membership.count({ where: { userId: existing.user.id } })).toBe(2);
  });

  it('revoked / expired invitations cannot be accepted; revoke is admin-only', async () => {
    const t = await setup();
    const a = await api(t.members.OWNER.token).post(t.base).send({ email: 'r@x.test', role: 'VIEWER', allSites: true });
    const id = (await prisma.invitation.findFirstOrThrow({ where: { email: 'r@x.test' } })).id;
    expect((await api(t.members.SITE_MANAGER.token).delete(`${t.base}/${id}`)).status).toBe(403);
    expect((await api(t.members.OWNER.token).delete(`${t.base}/${id}`)).status).toBe(204);
    expect((await api().post(`/api/v1/invitations/${tokenOf(a.body.acceptUrl)}/accept`).send({ name: 'R', password: PW })).status).toBe(404);
    const b = await api(t.members.OWNER.token).post(t.base).send({ email: 'e@x.test', role: 'VIEWER', allSites: true });
    await prisma.invitation.updateMany({ where: { email: 'e@x.test' }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await api().post(`/api/v1/invitations/${tokenOf(b.body.acceptUrl)}/accept`).send({ name: 'E', password: PW })).status).toBe(404);
    const other = await createTenantWithRoles(['OWNER']);
    expect((await api(other.members.OWNER.token).delete(`${t.base}/${id}`)).status).toBe(403);
  });

  it('two parallel accepts of the same invitation: exactly one account is created', async () => {
    const t = await setup();
    const inv = await api(t.members.OWNER.token).post(t.base).send({ email: 'race@x.test', role: 'VIEWER', allSites: true });
    const token = tokenOf(inv.body.acceptUrl);
    const rs = await Promise.all([1, 2].map(() => api().post(`/api/v1/invitations/${token}/accept`).send({ name: 'Race', password: PW })));
    const codes = rs.map((r) => r.status).sort();
    expect(codes[0]).toBe(201);
    expect(codes[1]).toBeGreaterThanOrEqual(400);
    expect(await prisma.user.count({ where: { email: 'race@x.test' } })).toBe(1);
  });
});
