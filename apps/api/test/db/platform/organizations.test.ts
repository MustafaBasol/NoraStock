import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { createMember, createOrganization, createSite, createTenantWithRoles } from '../../support/factories.js';
import { api } from './_app.js';

describe('organizations / context / sites', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  it('context returns the contract shape: sites by access, permissions per role, features', async () => {
    const org = await createOrganization({ planCode: 'starter' });
    const s1 = await createSite(org.id, 'Alpha');
    const s2 = await createSite(org.id, 'Beta');
    await prisma.site.update({ where: { id: s1.id }, data: { code: 'A1' } });
    const owner = await createMember(org.id, { role: 'OWNER' });
    const staff = await createMember(org.id, { role: 'WAREHOUSE_STAFF', sites: [{ siteId: s1.id }] });

    const o = await api(owner.token).get(`/api/v1/organizations/${org.id}/context`);
    expect(o.status).toBe(200);
    expect(o.body.organization).toMatchObject({ id: org.id, status: 'ACTIVE', industry: 'GENERIC', currency: 'TRY', timezone: 'Europe/Istanbul', defaultLocale: 'tr' });
    expect(o.body.membershipRole).toBe('OWNER');
    expect(o.body.features).toEqual({ inventory: true, 'inventory.pro': false, procurement: true, 'api.access': false, 'integration.noramedi': false });
    expect(o.body.sites.map((s: { name: string }) => s.name)).toEqual(['Alpha', 'Beta']);
    expect(o.body.sites[0]).toMatchObject({ id: s1.id, code: 'A1', isActive: true, role: 'OWNER' });
    expect(o.body.sites[0].permissions).toContain('inventory.adjust');

    const w = await api(staff.token).get(`/api/v1/organizations/${org.id}/context`);
    expect(w.body.membershipRole).toBe('WAREHOUSE_STAFF');
    expect(w.body.sites).toHaveLength(1);
    expect(w.body.sites[0].id).toBe(s1.id);
    expect(w.body.sites.some((s: { id: string }) => s.id === s2.id)).toBe(false);
    expect(w.body.sites[0].permissions).not.toContain('inventory.adjust');
  });

  it('context of another tenant is 403', async () => {
    const a = await createTenantWithRoles(['OWNER']);
    const b = await createTenantWithRoles(['OWNER']);
    expect((await api(a.members.OWNER.token).get(`/api/v1/organizations/${b.org.id}/context`)).status).toBe(403);
  });

  it('creates an additional organization (caller becomes OWNER) and audits it', async () => {
    const t = await createTenantWithRoles(['OWNER']);
    const res = await api(t.members.OWNER.token).post('/api/v1/organizations').send({ name: 'Second Shop', industry: 'RETAIL' });
    expect(res.status).toBe(201);
    const m = await prisma.membership.findFirstOrThrow({ where: { organizationId: res.body.id, userId: t.members.OWNER.user.id } });
    expect(m.role).toBe('OWNER');
    expect(await prisma.site.count({ where: { organizationId: res.body.id } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { organizationId: res.body.id, action: 'organization.created' } })).toBe(1);
    expect((await api().post('/api/v1/organizations').send({ name: 'x1' })).status).toBe(401);
  });

  it('PATCH organization: OWNER/ORG_ADMIN only', async () => {
    const t = await createTenantWithRoles(['OWNER', 'ORG_ADMIN', 'SITE_MANAGER']);
    const url = `/api/v1/organizations/${t.org.id}`;
    expect((await api(t.members.ORG_ADMIN.token).patch(url).send({ name: 'Renamed', currency: 'eur' })).body).toMatchObject({ name: 'Renamed', currency: 'EUR' });
    expect((await api(t.members.SITE_MANAGER.token).patch(url).send({ name: 'Nope' })).status).toBe(403);
    expect((await api(t.members.OWNER.token).patch(url).send({})).status).toBe(400);
  });

  it('audit-logs: admin only, cursor pagination, tenant scoped', async () => {
    const t = await createTenantWithRoles(['OWNER', 'SITE_MANAGER']);
    const other = await createTenantWithRoles(['OWNER']);
    for (let i = 0; i < 5; i++) await prisma.auditLog.create({ data: { organizationId: t.org.id, action: `test.${i}` } });
    await prisma.auditLog.create({ data: { organizationId: other.org.id, action: 'other.secret' } });
    const url = `/api/v1/organizations/${t.org.id}/audit-logs`;
    const p1 = await api(t.members.OWNER.token).get(`${url}?limit=3`);
    expect(p1.body.items).toHaveLength(3);
    expect(p1.body.nextCursor).toEqual(expect.any(String));
    const p2 = await api(t.members.OWNER.token).get(`${url}?limit=3&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items.length).toBe(2);
    expect(p2.body.nextCursor).toBeNull();
    const all = [...p1.body.items, ...p2.body.items] as Array<{ id: string; action: string; organizationId: string }>;
    expect(new Set(all.map((x) => x.id)).size).toBe(5);
    expect(all.every((x) => x.organizationId === t.org.id && x.action !== 'other.secret')).toBe(true);
    expect((await api(t.members.SITE_MANAGER.token).get(url)).status).toBe(403);
  });

  it('audit-logs: actor name / e-mail resolved only for members of this organization', async () => {
    const t = await createTenantWithRoles(['OWNER', 'WAREHOUSE_MANAGER']);
    const other = await createTenantWithRoles(['OWNER']);
    const wm = t.members.WAREHOUSE_MANAGER.user;
    const outsider = other.members.OWNER.user;
    await prisma.auditLog.create({ data: { organizationId: t.org.id, actorUserId: wm.id, action: 'stock.adjust' } });
    await prisma.auditLog.create({ data: { organizationId: t.org.id, actorUserId: outsider.id, action: 'platform.touch' } });
    await prisma.auditLog.create({ data: { organizationId: t.org.id, actorType: 'SYSTEM', action: 'system.job' } });
    const res = await api(t.members.OWNER.token).get(`/api/v1/organizations/${t.org.id}/audit-logs`);
    expect(res.status).toBe(200);
    const by = new Map((res.body.items as Array<{ action: string; actorName: string | null; actorEmail: string | null; actorUserId: string | null }>).map((x) => [x.action, x]));
    const own = await prisma.user.findUniqueOrThrow({ where: { id: wm.id } });
    expect(by.get('stock.adjust')).toMatchObject({ actorUserId: wm.id, actorName: own.name, actorEmail: own.email });
    expect(by.get('platform.touch')).toMatchObject({ actorUserId: outsider.id, actorName: null, actorEmail: null });
    expect(by.get('system.job')).toMatchObject({ actorName: null, actorEmail: null });
  });

  it('close: OWNER only, sets CLOSED, then everything is 403 ORGANIZATION_CLOSED', async () => {
    const t = await createTenantWithRoles(['OWNER', 'ORG_ADMIN']);
    const url = `/api/v1/organizations/${t.org.id}/close`;
    expect((await api(t.members.ORG_ADMIN.token).post(url).send({})).status).toBe(403);
    expect((await api(t.members.OWNER.token).post(url).send({ confirmSlug: 'wrong' })).body.code).toBe('CONFIRMATION_MISMATCH');
    const ok = await api(t.members.OWNER.token).post(url).send({ confirmSlug: t.org.slug });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('CLOSED');
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: t.org.id } })).closedAt).not.toBeNull();
    const ctx = await api(t.members.OWNER.token).get(`/api/v1/organizations/${t.org.id}/context`);
    expect(ctx.status).toBe(403);
    expect(ctx.body.code).toBe('ORGANIZATION_CLOSED');
    // sessions are not revoked
    expect((await api(t.members.OWNER.token).get('/api/v1/auth/me')).status).toBe(200);
  });

  it('suspended org: GET ok, mutating requests 423', async () => {
    const t = await createTenantWithRoles(['OWNER'], { status: 'SUSPENDED' });
    const o = t.members.OWNER.token;
    expect((await api(o).get(`/api/v1/organizations/${t.org.id}/context`)).status).toBe(200);
    expect((await api(o).get(`/api/v1/organizations/${t.org.id}/members`)).status).toBe(200);
    const w = await api(o).post(`/api/v1/organizations/${t.org.id}/sites`).send({ name: 'New' });
    expect(w.status).toBe(423);
    expect(w.body.code).toBe('ORGANIZATION_SUSPENDED');
    expect((await api(o).patch(`/api/v1/organizations/${t.org.id}`).send({ name: 'zz' })).status).toBe(423);
  });

  it('sites: create / update / deactivate / activate; last active site protected; cross-org id 404', async () => {
    const t = await createTenantWithRoles(['OWNER', 'WAREHOUSE_MANAGER']);
    const other = await createTenantWithRoles(['OWNER']);
    const base = `/api/v1/organizations/${t.org.id}/sites`;
    const o = t.members.OWNER.token;
    expect((await api(t.members.WAREHOUSE_MANAGER.token).post(base).send({ name: 'X' })).status).toBe(403);
    const created = await api(o).post(base).send({ name: 'Branch 2', code: 'B2', timezone: 'Europe/Istanbul' });
    expect(created.status).toBe(201);
    expect((await api(o).post(base).send({ name: 'Branch 2' })).status).toBe(409);
    expect((await api(o).patch(`${base}/${created.body.id}`).send({ address: 'Main st 1' })).body.address).toBe('Main st 1');
    expect((await api(o).patch(`${base}/${other.site.id}`).send({ name: 'hijack' })).status).toBe(404);
    expect((await api(o).get(base)).body.items).toHaveLength(2);

    expect((await api(o).post(`${base}/${created.body.id}/deactivate`)).body.isActive).toBe(false);
    const last = await api(o).post(`${base}/${t.site.id}/deactivate`);
    expect(last.status).toBe(409);
    expect(last.body.code).toBe('LAST_ACTIVE_SITE');
    expect((await api(o).post(`${base}/${created.body.id}/activate`)).body.isActive).toBe(true);
    expect(await prisma.auditLog.count({ where: { organizationId: t.org.id, action: { startsWith: 'site.' } } })).toBe(4);
  });
});
