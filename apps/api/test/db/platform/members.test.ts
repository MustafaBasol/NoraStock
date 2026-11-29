import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { createMember, createSite, createTenantWithRoles } from '../../support/factories.js';
import { api } from './_app.js';

describe('members', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  async function setup() {
    const t = await createTenantWithRoles(['OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'WAREHOUSE_STAFF', 'VIEWER']);
    const site2 = await createSite(t.org.id, 'Second');
    const base = `/api/v1/organizations/${t.org.id}/members`;
    const mid = (r: keyof typeof t.members) => t.members[r].membership.id;
    return { ...t, site2, base, mid };
  }

  it('list: admins only, with site access, no hashes', async () => {
    const t = await setup();
    const res = await api(t.members.ORG_ADMIN.token).get(t.base);
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(5);
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash/);
    const staff = res.body.items.find((m: { role: string }) => m.role === 'WAREHOUSE_STAFF');
    expect(staff.sites).toEqual([{ siteId: t.site.id, role: 'WAREHOUSE_STAFF' }]);
    expect((await api(t.members.SITE_MANAGER.token).get(t.base)).status).toBe(403);
  });

  it('role change obeys rank: ORG_ADMIN cannot grant OWNER/ORG_ADMIN nor touch equal/higher ranks; OWNER can', async () => {
    const t = await setup();
    const admin = t.members.ORG_ADMIN.token;
    expect((await api(admin).patch(`${t.base}/${t.mid('VIEWER')}`).send({ role: 'OWNER' })).body.code).toBe('ROLE_NOT_GRANTABLE');
    expect((await api(admin).patch(`${t.base}/${t.mid('VIEWER')}`).send({ role: 'ORG_ADMIN' })).status).toBe(403);
    expect((await api(admin).patch(`${t.base}/${t.mid('OWNER')}`).send({ role: 'VIEWER' })).body.code).toBe('ROLE_HIERARCHY');
    const up = await api(admin).patch(`${t.base}/${t.mid('VIEWER')}`).send({ role: 'FINANCE' });
    expect(up.status).toBe(200);
    expect(up.body.role).toBe('FINANCE');
    // existing site grant follows the role
    expect(up.body.sites).toEqual([{ siteId: t.site.id, role: 'FINANCE' }]);
    const promote = await api(t.members.OWNER.token).patch(`${t.base}/${t.mid('SITE_MANAGER')}`).send({ role: 'ORG_ADMIN' });
    expect(promote.status).toBe(200);
    expect(promote.body.allSites).toBe(true);
    expect(promote.body.sites).toEqual([]);
    expect(await prisma.auditLog.count({ where: { organizationId: t.org.id, action: 'member.updated' } })).toBe(2);
  });

  it('cannot change own role/status; non-admin cannot manage at all', async () => {
    const t = await setup();
    const own = await api(t.members.OWNER.token).patch(`${t.base}/${t.mid('OWNER')}`).send({ role: 'ORG_ADMIN' });
    expect(own.body.code).toBe('CANNOT_CHANGE_OWN_ROLE');
    expect((await api(t.members.ORG_ADMIN.token).patch(`${t.base}/${t.mid('ORG_ADMIN')}`).send({ status: 'DISABLED' })).body.code).toBe('CANNOT_CHANGE_OWN_STATUS');
    expect((await api(t.members.ORG_ADMIN.token).delete(`${t.base}/${t.mid('ORG_ADMIN')}`)).body.code).toBe('CANNOT_REMOVE_SELF');
    expect((await api(t.members.SITE_MANAGER.token).patch(`${t.base}/${t.mid('VIEWER')}`).send({ role: 'FINANCE' })).status).toBe(403);
  });

  it('the last ACTIVE OWNER survives: two owners disabling each other concurrently => exactly one 200, one 409 LAST_OWNER', async () => {
    const t = await setup();
    const second = await createMember(t.org.id, { role: 'OWNER' });
    const first = t.members.OWNER;
    // Only an owner may act on an owner and nobody on themselves, so the invariant is reachable only via this race.
    const [r1, r2] = await Promise.all([
      api(first.token).patch(`${t.base}/${second.membership.id}`).send({ status: 'DISABLED' }),
      api(second.token).patch(`${t.base}/${first.membership.id}`).send({ status: 'DISABLED' }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    expect([r1.body.code, r2.body.code]).toContain('LAST_OWNER');
    expect(await prisma.membership.count({ where: { organizationId: t.org.id, role: 'OWNER', status: 'ACTIVE' } })).toBe(1);
  });

  it('an owner can demote another owner while one other owner remains; ORG_ADMIN cannot touch owners', async () => {
    const t = await setup();
    const second = await createMember(t.org.id, { role: 'OWNER' });
    expect((await api(t.members.ORG_ADMIN.token).delete(`${t.base}/${second.membership.id}`)).body.code).toBe('ROLE_HIERARCHY');
    const demote = await api(t.members.OWNER.token).patch(`${t.base}/${second.membership.id}`).send({ role: 'ORG_ADMIN' });
    expect(demote.status).toBe(200);
    expect(await prisma.membership.count({ where: { organizationId: t.org.id, role: 'OWNER', status: 'ACTIVE' } })).toBe(1);
  });

  it('site access replace: only org sites, per-site roles, org-wide roles refused per site', async () => {
    const t = await setup();
    const other = await createTenantWithRoles(['OWNER']);
    const url = `${t.base}/${t.mid('WAREHOUSE_STAFF')}`;
    const own = t.members.OWNER.token;
    const ok = await api(own).patch(url).send({ sites: [{ siteId: t.site.id }, { siteId: t.site2.id, role: 'VIEWER' }] });
    expect(ok.status).toBe(200);
    expect(ok.body.sites).toEqual(expect.arrayContaining([{ siteId: t.site.id, role: 'WAREHOUSE_STAFF' }, { siteId: t.site2.id, role: 'VIEWER' }]));
    expect((await api(own).patch(url).send({ sites: [{ siteId: other.site.id }] })).body.code).toBe('SITE_NOT_IN_ORGANIZATION');
    expect((await api(own).patch(url).send({ sites: [{ siteId: t.site.id, role: 'ORG_ADMIN' }] })).body.code).toBe('SITE_ROLE_NOT_ALLOWED');
    const all = await api(own).patch(url).send({ allSites: true });
    expect(all.body.allSites).toBe(true);
    expect(all.body.sites).toEqual([]);
    expect((await api(own).patch(url).send({ allSites: true, sites: [{ siteId: t.site.id }] })).status).toBe(400);
    // member of another org is not addressable
    expect((await api(other.members.OWNER.token).patch(url).send({ role: 'VIEWER' })).status).toBe(403);
  });

  it('disable / DELETE: removes access, deletes SiteAccess, revokes sessions only without other active membership', async () => {
    const t = await setup();
    const viewer = t.members.VIEWER;
    expect((await api(viewer.token).get('/api/v1/auth/me')).status).toBe(200);
    const del = await api(t.members.OWNER.token).delete(`${t.base}/${viewer.membership.id}`);
    expect(del.status).toBe(204);
    expect((await prisma.membership.findUniqueOrThrow({ where: { id: viewer.membership.id } })).status).toBe('DISABLED');
    expect(await prisma.siteAccess.count({ where: { membershipId: viewer.membership.id } })).toBe(0);
    expect((await api(viewer.token).get('/api/v1/auth/me')).status).toBe(401);

    // user with another active membership keeps their sessions
    const other = await createTenantWithRoles(['OWNER']);
    const staff = t.members.WAREHOUSE_STAFF;
    await prisma.membership.create({ data: { organizationId: other.org.id, userId: staff.user.id, role: 'VIEWER', allSites: true } });
    expect((await api(t.members.ORG_ADMIN.token).patch(`${t.base}/${staff.membership.id}`).send({ status: 'DISABLED' })).status).toBe(200);
    expect((await api(staff.token).get('/api/v1/auth/me')).status).toBe(200);
    expect((await api(staff.token).get(`/api/v1/organizations/${t.org.id}/context`)).status).toBe(403);
  });
});
