/**
 * Site member directories (custody pickers): role filters per target kind, cross-site / cross-tenant exclusion,
 * inactive / disabled members and API-key service users excluded, permission denial.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import prisma from '../../../src/db.js';
import { resetDatabase } from '../../support/db.js';
import { createMember, createOrganization, createSite, createTenantWithRoles } from '../../support/factories.js';
import { api } from '../../support/http.js';
import { hasInventoryPermission } from '../../../src/permissions/inventoryPermissions.js';

beforeEach(async () => {
  await resetDatabase();
});

const get = (token: string, path: string, siteId: string) => api(token).get(`/api/v1${path}`).query({ siteId });
const ids = (r: { body: Array<{ id: string }> }) => r.body.map((x) => x.id).sort();

async function world() {
  const t = await createTenantWithRoles(['WAREHOUSE_STAFF', 'WAREHOUSE_MANAGER', 'PRACTITIONER', 'ASSISTANT', 'FRONT_DESK', 'VIEWER', 'OWNER']);
  const otherSite = await createSite(t.org.id);
  const elsewhere = await createMember(t.org.id, { role: 'PRACTITIONER', sites: [{ siteId: otherSite.id }] });
  const foreign = await createTenantWithRoles(['PRACTITIONER']);
  return { ...t, otherSite, elsewhere, foreign };
}

describe('role matrix sanity (drives the expectations below)', () => {
  it('practitioner/assistant receive handovers, warehouse roles do not', () => {
    expect(hasInventoryPermission('PRACTITIONER', 'inventory.handover.receive')).toBe(true);
    expect(hasInventoryPermission('WAREHOUSE_STAFF', 'inventory.handover.receive')).toBe(false);
  });
});

describe('GET /users/clinic-staff (transfer targets)', () => {
  it('excludes handover receivers, the excluded user, other sites and other tenants', async () => {
    const w = await world();
    const r = await get(w.members.WAREHOUSE_STAFF.token, '/users/clinic-staff', w.site.id);
    expect(r.status).toBe(200);
    const got = ids(r);
    expect(got).toContain(w.members.WAREHOUSE_STAFF.user.id);
    expect(got).toContain(w.members.WAREHOUSE_MANAGER.user.id);
    // OWNER holds handover.receive (full matrix) so it is a handover target, not a transfer target
    expect(got).not.toContain(w.members.OWNER.user.id);
    expect(got).not.toContain(w.members.PRACTITIONER.user.id);
    expect(got).not.toContain(w.members.ASSISTANT.user.id);
    expect(got).not.toContain(w.elsewhere.user.id);
    expect(got).not.toContain(w.foreign.members.PRACTITIONER.user.id);
    for (const row of r.body) expect(Object.keys(row).sort()).toEqual(['firstName', 'id', 'lastName', 'name']);

    const ex = await get(w.members.WAREHOUSE_STAFF.token, '/users/clinic-staff', w.site.id).query({ excludeUserId: w.members.WAREHOUSE_MANAGER.user.id });
    expect(ids(ex)).not.toContain(w.members.WAREHOUSE_MANAGER.user.id);
  });

  it('denies roles without inventory.transfer.create', async () => {
    const w = await world();
    const r = await get(w.members.VIEWER.token, '/users/clinic-staff', w.site.id);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('INVENTORY_PERMISSION_DENIED');
  });

  it('denies a caller from another tenant / site they cannot reach', async () => {
    const w = await world();
    const foreignToken = w.foreign.members.PRACTITIONER.token;
    expect((await get(foreignToken, '/users/clinic-staff', w.site.id)).status).toBe(403);
    const siteScoped = await get(w.elsewhere.token, '/users/clinic-staff', w.site.id);
    expect(siteScoped.status).toBe(403);
  });
});

describe('GET /users/handover-targets', () => {
  it('lists only members whose effective role can receive handovers', async () => {
    const w = await world();
    const r = await get(w.members.WAREHOUSE_STAFF.token, '/users/handover-targets', w.site.id);
    expect(r.status).toBe(200);
    const got = ids(r);
    expect(got).toContain(w.members.PRACTITIONER.user.id);
    expect(got).toContain(w.members.ASSISTANT.user.id);
    expect(got).toContain(w.members.OWNER.user.id); // org-wide member counts for every site
    expect(got).not.toContain(w.members.WAREHOUSE_STAFF.user.id);
    expect(got).not.toContain(w.members.FRONT_DESK.user.id);
    expect(got).not.toContain(w.elsewhere.user.id);
    expect(got).not.toContain(w.foreign.members.PRACTITIONER.user.id);
  });

  it('uses the role held AT this site, not the base membership role', async () => {
    const w = await world();
    const m = await createMember(w.org.id, { role: 'VIEWER', sites: [{ siteId: w.site.id, role: 'PRACTITIONER' }, { siteId: w.otherSite.id, role: 'VIEWER' }] });
    expect(ids(await get(w.members.WAREHOUSE_STAFF.token, '/users/handover-targets', w.site.id))).toContain(m.user.id);
    expect(ids(await get(w.members.OWNER.token, '/users/handover-targets', w.otherSite.id))).not.toContain(m.user.id);
  });

  it('denies roles without inventory.handover.create', async () => {
    const w = await world();
    const r = await get(w.members.VIEWER.token, '/users/handover-targets', w.site.id);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('INVENTORY_PERMISSION_DENIED');
  });
});

describe('GET /users/clinic-custody-directory', () => {
  it('lists every active member of the site regardless of role, nobody from elsewhere', async () => {
    const w = await world();
    const r = await get(w.members.VIEWER.token, '/users/clinic-custody-directory', w.site.id);
    expect(r.status).toBe(200);
    const got = ids(r);
    for (const role of ['WAREHOUSE_STAFF', 'WAREHOUSE_MANAGER', 'PRACTITIONER', 'ASSISTANT', 'FRONT_DESK', 'VIEWER', 'OWNER'] as const) {
      expect(got).toContain(w.members[role].user.id);
    }
    expect(got).not.toContain(w.elsewhere.user.id);
    expect(got).not.toContain(w.foreign.members.PRACTITIONER.user.id);
  });

  it('excludes disabled memberships, deactivated users and API-key service users', async () => {
    const w = await world();
    const disabled = await createMember(w.org.id, { role: 'PRACTITIONER', sites: [{ siteId: w.site.id }] });
    await prisma.membership.update({ where: { id: disabled.membership.id }, data: { status: 'DISABLED' } });
    const inactive = await createMember(w.org.id, { role: 'PRACTITIONER', sites: [{ siteId: w.site.id }] });
    await prisma.user.update({ where: { id: inactive.user.id }, data: { isActive: false } });
    const service = await createMember(w.org.id, { role: 'WAREHOUSE_STAFF', sites: [{ siteId: w.site.id }] });
    await prisma.user.update({ where: { id: service.user.id }, data: { email: `svc-${service.user.id}@service.norastock.invalid` } });
    const allSites = await createMember(w.org.id, { role: 'WAREHOUSE_STAFF', allSites: true });

    const got = ids(await get(w.members.VIEWER.token, '/users/clinic-custody-directory', w.site.id));
    expect(got).not.toContain(disabled.user.id);
    expect(got).not.toContain(inactive.user.id);
    expect(got).not.toContain(service.user.id);
    expect(got).toContain(allSites.user.id);
  });

  it('is unavailable without the inventory.pro feature', async () => {
    const org = await createOrganization({ planCode: 'free', features: { 'inventory.pro': false } });
    const site = await createSite(org.id);
    const m = await createMember(org.id, { role: 'WAREHOUSE_MANAGER', sites: [{ siteId: site.id }] });
    const r = await get(m.token, '/users/clinic-custody-directory', site.id);
    expect([403]).toContain(r.status);
    expect(r.body.code).toBe('MODULE_NOT_ENTITLED');
  });

  it('requires authentication', async () => {
    const w = await world();
    expect((await get('', '/users/clinic-custody-directory', w.site.id)).status).toBe(401);
  });
});
