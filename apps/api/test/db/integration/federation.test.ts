import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { createMember, createOrganization, createSite, createSessionToken } from '../../support/factories.js';
import { redeemLaunchCode } from '../../../src/integration/launch.js';
import { sha256 } from '../../../src/lib/crypto.js';
import { resolveSiteRole } from '../../../src/tenancy/context.js';
import { createIntegration, exchange, federatedToken, mintUser, provision, provisionTenant, type TestIntegration } from './helpers.js';

let integ: TestIntegration;
beforeEach(async () => {
  await resetDatabase();
  integ = await createIntegration();
});
afterAll(() => prisma.$disconnect());

async function roleAt(userId: string, siteId: string) {
  const r = await resolveSiteRole({ id: userId, email: '', name: '', locale: 'tr', isPlatformAdmin: false, kind: 'session' }, siteId);
  return r.ok ? r.role : null;
}

describe('POST /provision', () => {
  it('creates org + sites + links with plan noramedi and INTEGRATION entitlements; is idempotent', async () => {
    const body = { externalOrganizationId: 'org-1', organizationName: 'Klinik A', sites: [{ externalSiteId: 'c1', name: 'Merkez' }, { externalSiteId: 'c2', name: 'Sube' }] };
    const r1 = await provision(integ, body);
    expect(r1.status).toBe(201);
    expect(r1.body.created).toBe(true);
    expect(r1.body.sites).toHaveLength(2);
    const org = await prisma.organization.findUniqueOrThrow({ where: { id: r1.body.organizationId }, include: { subscription: true, entitlements: true } });
    expect(org.subscription?.planCode).toBe('noramedi');
    expect(org.entitlements.every((e) => e.source === 'INTEGRATION')).toBe(true);
    expect(org.entitlements.map((e) => e.featureKey).sort()).toEqual(['integration.noramedi', 'inventory']);

    const r2 = await provision(integ, { ...body, organizationName: 'Klinik A (yeni ad)', sites: [...body.sites, { externalSiteId: 'c3', name: 'Yeni' }] });
    expect(r2.status).toBe(200);
    expect(r2.body.created).toBe(false);
    expect(r2.body.organizationId).toBe(r1.body.organizationId);
    expect(r2.body.sites.find((s: { externalSiteId: string }) => s.externalSiteId === 'c1').siteId).toBe(r1.body.sites.find((s: { externalSiteId: string }) => s.externalSiteId === 'c1').siteId);
    expect(await prisma.organization.count()).toBe(1);
    expect(await prisma.site.count()).toBe(3);
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: r1.body.organizationId } })).name).toBe('Klinik A (yeni ad)');
  });

  it('concurrent provisions of one external org create one organization', async () => {
    const body = { externalOrganizationId: 'org-race', organizationName: 'Race', sites: [{ externalSiteId: 'c1', name: 'A' }] };
    const rs = await Promise.all([provision(integ, body), provision(integ, body), provision(integ, body)]);
    expect(rs.every((r) => r.status === 200 || r.status === 201)).toBe(true);
    expect(await prisma.organization.count()).toBe(1);
    expect(new Set(rs.map((r) => r.body.organizationId)).size).toBe(1);
  });

  it('an external site id already linked to another tenant is refused (409)', async () => {
    await provisionTenant(integ, 'org-a');
    const r = await provision(integ, { externalOrganizationId: 'org-b', organizationName: 'B', sites: [{ externalSiteId: 's1', name: 'steal' }] });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('EXTERNAL_SITE_ALREADY_LINKED');
  });

  it('a site link can never point to a site of another organization (DB trigger)', async () => {
    const a = await provisionTenant(integ, 'org-a');
    const other = await createOrganization();
    const foreign = await createSite(other.id);
    const link = await prisma.integrationTenantLink.findFirstOrThrow({ where: { organizationId: a.organizationId } });
    await expect(prisma.integrationSiteLink.create({ data: { integrationId: integ.id, tenantLinkId: link.id, externalSiteId: 'evil', siteId: foreign.id } })).rejects.toThrow(/NS_CROSS_TENANT_REFERENCE/);
  });

  it('link code: links an EXISTING org, single use, expiry, and 409 if the external id is bound elsewhere', async () => {
    const org = await createOrganization({ name: 'Existing' });
    const existingSite = await createSite(org.id, 'Depo');
    const { token } = await createMember(org.id, { role: 'OWNER' });
    const issued = await api(token).post(`/api/v1/organizations/${org.id}/integration-link-codes`).send({});
    expect(issued.status).toBe(201);
    const code = issued.body.code as string;
    const row = await prisma.integrationLinkCode.findFirstOrThrow({ where: { organizationId: org.id } });
    expect(row.codeHash).toBe(sha256(code));
    expect(row.codeHash).not.toBe(code);

    const bad = await provision(integ, { externalOrganizationId: 'x', organizationName: 'X', sites: [{ externalSiteId: 'k1', name: 'Depo' }], linkCode: 'nope-nope-nope-nope' });
    expect(bad.status).toBe(403);

    const ok = await provision(integ, { externalOrganizationId: 'ext-existing', organizationName: 'Ignored', sites: [{ externalSiteId: 'k1', name: 'depo' }, { externalSiteId: 'k2', name: 'Yeni' }], linkCode: code });
    expect(ok.status).toBe(200);
    expect(ok.body.organizationId).toBe(org.id);
    expect(ok.body.created).toBe(false);
    expect(ok.body.sites.find((s: { externalSiteId: string }) => s.externalSiteId === 'k1').siteId).toBe(existingSite.id); // adopted by name
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: org.id } })).name).toBe('Existing'); // not renamed
    expect(await prisma.integrationLinkCode.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ usedByIntegrationId: integ.id });

    // Single use: another external id cannot reuse the code.
    const reuse = await provision(integ, { externalOrganizationId: 'ext-other', organizationName: 'Y', sites: [{ externalSiteId: 'z1', name: 'Z' }], linkCode: code });
    expect(reuse.status).toBe(403);

    // A second code for the SAME org but a different external id is a conflict-free 409 for the already-linked external id.
    const issued2 = await api(token).post(`/api/v1/organizations/${org.id}/integration-link-codes`).send({});
    const clash = await provision(integ, { externalOrganizationId: 'ext-existing', organizationName: 'X', sites: [{ externalSiteId: 'k1', name: 'x' }], linkCode: issued2.body.code });
    expect(clash.status).toBe(200); // idempotent for the same org

    const org2 = await createOrganization();
    const owner2 = await createMember(org2.id, { role: 'OWNER' });
    const issued3 = await api(owner2.token).post(`/api/v1/organizations/${org2.id}/integration-link-codes`).send({});
    const conflict = await provision(integ, { externalOrganizationId: 'ext-existing', organizationName: 'X', sites: [{ externalSiteId: 'k9', name: 'x' }], linkCode: issued3.body.code });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('EXTERNAL_ORGANIZATION_ALREADY_LINKED');
    // The failed attempt did not consume the code (transaction rolled back).
    expect((await prisma.integrationLinkCode.findFirstOrThrow({ where: { organizationId: org2.id } })).usedAt).toBeNull();
  });

  it('expired link code is refused', async () => {
    const org = await createOrganization();
    const { token } = await createMember(org.id, { role: 'OWNER' });
    const issued = await api(token).post(`/api/v1/organizations/${org.id}/integration-link-codes`).send({});
    await prisma.integrationLinkCode.updateMany({ where: { organizationId: org.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const r = await provision(integ, { externalOrganizationId: 'e', organizationName: 'E', sites: [{ externalSiteId: 'a', name: 'A' }], linkCode: issued.body.code });
    expect(r.status).toBe(403);
  });
});

describe('link-code / integration management routes', () => {
  it('only an OWNER may issue codes, list and suspend; federated sessions cannot', async () => {
    const org = await createOrganization();
    const owner = await createMember(org.id, { role: 'OWNER' });
    const admin = await createMember(org.id, { role: 'ORG_ADMIN' });
    expect((await api(admin.token).post(`/api/v1/organizations/${org.id}/integration-link-codes`).send({})).status).toBe(403);
    expect((await api(owner.token).post(`/api/v1/organizations/${org.id}/integration-link-codes`).send({})).status).toBe(201);
    const other = await createOrganization();
    expect((await api(owner.token).post(`/api/v1/organizations/${other.id}/integration-link-codes`).send({})).status).toBe(403);

    const t = await provisionTenant(integ);
    const fed = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER' });
    expect((await api(fed.token).post(`/api/v1/organizations/${t.organizationId}/integration-link-codes`).send({})).status).toBe(403);
  });

  it('lists linked integrations and suspend blocks token/launch with 403', async () => {
    const org = await createOrganization();
    const owner = await createMember(org.id, { role: 'OWNER' });
    const { token } = owner;
    const code = (await api(token).post(`/api/v1/organizations/${org.id}/integration-link-codes`).send({})).body.code;
    await provision(integ, { externalOrganizationId: 'ext-l', organizationName: 'L', sites: [{ externalSiteId: 'a', name: 'A' }], linkCode: code });
    const list = await api(token).get(`/api/v1/organizations/${org.id}/integrations`);
    expect(list.status).toBe(200);
    expect(list.body.integrations).toHaveLength(1);
    expect(list.body.integrations[0]).toMatchObject({ integrationId: integ.id, kind: 'NORAMEDI', status: 'ACTIVE' });
    expect(list.body.integrations[0].sites).toHaveLength(1);

    expect((await exchange(integ, { org: 'ext-l', orgRole: 'OWNER' })).status).toBe(200);
    expect((await api(token).post(`/api/v1/organizations/${org.id}/integrations/${integ.id}/suspend`).send({})).status).toBe(200);
    const after = await exchange(integ, { org: 'ext-l', orgRole: 'OWNER' });
    expect(after.status).toBe(403);
    expect(after.body.code).toBe('TENANT_SUSPENDED');
    const launch = await api().post('/api/integration/v1/launch').send({ assertion: mintUser(integ, { org: 'ext-l', orgRole: 'OWNER' }) });
    expect(launch.status).toBe(403);
  });
});

describe('POST /token', () => {
  it('unknown tenant → 403 TENANT_NOT_LINKED', async () => {
    const r = await exchange(integ, { org: 'never-linked', orgRole: 'OWNER' });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('TENANT_NOT_LINKED');
  });

  it('JIT-provisions a federated user with a synthetic non-routable email and no password', async () => {
    const t = await provisionTenant(integ);
    const r = await exchange(integ, { org: t.extOrg, sub: 'u-42', orgRole: 'OWNER', name: 'Ayşe', email: 'real@example.com', locale: 'en', site: 's1' });
    expect(r.status).toBe(200);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: r.body.userId } });
    expect(user.email).toMatch(/^[0-9a-f]{24}@[0-9a-f]{8}\.federated\.invalid$/);
    expect(user.passwordHash).toBeNull();
    expect(user.name).toBe('Ayşe');
    expect(user.locale).toBe('en');
    expect(r.body.siteId).toBe(t.s1);
    expect(r.body.organizationId).toBe(t.organizationId);
    // Same subject → same user.
    const r2 = await exchange(integ, { org: t.extOrg, sub: 'u-42', orgRole: 'OWNER' });
    expect(r2.body.userId).toBe(r.body.userId);
    // Session is FEDERATED and bound to the integration; audit written.
    const s = await prisma.authSession.findFirstOrThrow({ where: { userId: r.body.userId } });
    expect(s).toMatchObject({ kind: 'DELEGATED', integrationId: integ.id });
    expect(await prisma.auditLog.count({ where: { action: 'integration.token.exchange', actorType: 'INTEGRATION' } })).toBe(2);
  });

  it('a federated user takes the integrated product user id when it is well-formed and free (UX-parity BFF: ids need no translation)', async () => {
    const t = await provisionTenant(integ);
    const sub = randomUUID();
    const r = await exchange(integ, { org: t.extOrg, sub, orgRole: 'OWNER', name: 'Mehmet' });
    expect(r.status).toBe(200);
    expect(r.body.userId).toBe(sub);
    const identity = await prisma.externalIdentity.findFirstOrThrow({ where: { externalSubject: sub } });
    expect(identity.userId).toBe(sub);
    // a short / odd subject keeps a generated id
    const odd = await exchange(integ, { org: t.extOrg, sub: 'x y', orgRole: 'OWNER' });
    expect(odd.body.userId).not.toBe('x y');
    // an id owned by a native user is never taken over: the federated user gets its own id
    const native = await createMember(t.organizationId, { role: 'OWNER' });
    const clash = await exchange(integ, { org: t.extOrg, sub: native.user.id, orgRole: 'OWNER', name: 'Impostor' });
    expect(clash.status).toBe(200);
    expect(clash.body.userId).not.toBe(native.user.id);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: native.user.id } })).name).not.toBe('Impostor');
  });

  it('role mapping: orgRole OWNER/ORG_ADMIN → org-wide; DENTIST/ASSISTANT/CLINIC_MANAGER per site; unknown role → no access', async () => {
    const t = await provisionTenant(integ);
    const owner = await exchange(integ, { org: t.extOrg, sub: 'o', orgRole: 'OWNER' });
    const m = await prisma.membership.findFirstOrThrow({ where: { userId: owner.body.userId } });
    expect(m).toMatchObject({ role: 'OWNER', allSites: true });
    expect(await roleAt(owner.body.userId, t.s2)).toBe('OWNER');

    const admin = await exchange(integ, { org: t.extOrg, sub: 'a', orgRole: 'ORG_ADMIN' });
    expect(await roleAt(admin.body.userId, t.s1)).toBe('ORG_ADMIN');

    const staff = await exchange(integ, {
      org: t.extOrg,
      sub: 'staff',
      siteRoles: [
        { site: 's1', role: 'DENTIST' },
        { site: 's2', role: 'ASSISTANT' },
      ],
    });
    expect(await roleAt(staff.body.userId, t.s1)).toBe('PRACTITIONER');
    expect(await roleAt(staff.body.userId, t.s2)).toBe('ASSISTANT');
    const sm = await prisma.membership.findFirstOrThrow({ where: { userId: staff.body.userId } });
    expect(sm).toMatchObject({ role: 'VIEWER', allSites: false });

    const unknown = await exchange(integ, { org: t.extOrg, sub: 'weird', siteRoles: [{ site: 's1', role: 'SUPERADMIN' }, { site: 's2', role: 'receptionist' }], orgRole: 'GOD' });
    expect(unknown.status).toBe(200);
    expect(await roleAt(unknown.body.userId, t.s1)).toBeNull();
    expect(await roleAt(unknown.body.userId, t.s2)).toBeNull();
    expect(await prisma.siteAccess.count({ where: { userId: unknown.body.userId } })).toBe(0);

    // A site-level OWNER/ORG_ADMIN is not honoured (org-wide roles only via orgRole).
    const esc = await exchange(integ, { org: t.extOrg, sub: 'esc', siteRoles: [{ site: 's1', role: 'OWNER' }] });
    expect(await roleAt(esc.body.userId, t.s1)).toBeNull();
    const mapped = await exchange(integ, { org: t.extOrg, sub: 'cm', siteRoles: [{ site: 's1', role: 'CLINIC_MANAGER' }, { site: 's1', role: 'BILLING' }] });
    expect(await roleAt(mapped.body.userId, t.s1)).toBe('SITE_MANAGER'); // highest asserted wins
  });

  it('forged claims cannot reach an unlinked site or another tenant', async () => {
    const a = await provisionTenant(integ, 'org-a');
    const other = await createOrganization();
    const foreignSite = await createSite(other.id);
    const b = await createIntegration();
    const tb = await provisionTenant(b, 'org-b');

    // Claim about org-b's external org through integ's assertion: integ has no such link.
    expect((await exchange(integ, { org: 'org-b', orgRole: 'OWNER' })).status).toBe(403);
    // Site claims that are not links of this tenant are ignored (siteId null, no access rows).
    const r = await exchange(integ, { org: a.extOrg, sub: 'f', site: foreignSite.id, siteRoles: [{ site: foreignSite.id, role: 'OWNER' }, { site: tb.s1, role: 'DENTIST' }, { site: 's1', role: 'DENTIST' }] });
    expect(r.status).toBe(200);
    expect(r.body.siteId).toBeNull();
    expect(await roleAt(r.body.userId, foreignSite.id)).toBeNull();
    expect(await roleAt(r.body.userId, tb.s1)).toBeNull();
    expect(await roleAt(r.body.userId, a.s1)).toBe('PRACTITIONER');
    expect(await prisma.siteAccess.count({ where: { userId: r.body.userId } })).toBe(1);
    // site claim must be one the user can access.
    const r2 = await exchange(integ, { org: a.extOrg, sub: 'f', site: 's2', siteRoles: [{ site: 's1', role: 'DENTIST' }] });
    expect(r2.body.siteId).toBeNull();
    const r3 = await exchange(integ, { org: a.extOrg, sub: 'f', site: 's1', siteRoles: [{ site: 's1', role: 'DENTIST' }] });
    expect(r3.body.siteId).toBe(a.s1);
  });

  it('withdrawing a role removes SiteAccess of linked sites (and only those)', async () => {
    const t = await provisionTenant(integ);
    const native = await createSite(t.organizationId, 'Native only');
    const first = await exchange(integ, { org: t.extOrg, sub: 'w', siteRoles: [{ site: 's1', role: 'DENTIST' }, { site: 's2', role: 'DENTIST' }] });
    const userId = first.body.userId as string;
    const membership = await prisma.membership.findFirstOrThrow({ where: { userId } });
    // A manually granted access on a site that is NOT linked to the integration stays untouched.
    await prisma.siteAccess.create({ data: { membershipId: membership.id, organizationId: t.organizationId, siteId: native.id, userId, role: 'VIEWER' } });
    expect(await prisma.siteAccess.count({ where: { userId } })).toBe(3);

    await exchange(integ, { org: t.extOrg, sub: 'w', siteRoles: [{ site: 's1', role: 'DENTIST' }] });
    expect(await roleAt(userId, t.s2)).toBeNull();
    expect(await roleAt(userId, t.s1)).toBe('PRACTITIONER');
    expect(await roleAt(userId, native.id)).toBe('VIEWER');

    // Demotion from org-wide: previous OWNER becomes site-scoped with nothing else.
    await exchange(integ, { org: t.extOrg, sub: 'w', orgRole: 'OWNER' });
    expect(await roleAt(userId, t.s2)).toBe('OWNER');
    await exchange(integ, { org: t.extOrg, sub: 'w', siteRoles: [] });
    expect(await roleAt(userId, t.s2)).toBeNull();
    expect(await roleAt(userId, t.s1)).toBeNull();
    expect(await prisma.membership.findFirstOrThrow({ where: { userId } })).toMatchObject({ role: 'VIEWER', allSites: false });
  });

  it('never touches a natively created membership or user, even with a colliding email claim', async () => {
    const t = await provisionTenant(integ);
    const nativeOwner = await createMember(t.organizationId, { role: 'OWNER' });
    const nativeStaff = await createMember(t.organizationId, { role: 'WAREHOUSE_STAFF', sites: [{ siteId: t.s1 }] });
    await prisma.user.update({ where: { id: nativeOwner.user.id }, data: { email: 'owner@clinic.test' } });
    const before = await prisma.membership.findMany({ orderBy: { id: 'asc' } });
    const r = await exchange(integ, { org: t.extOrg, sub: 'x', email: 'owner@clinic.test', name: 'Impostor', siteRoles: [] });
    expect(r.status).toBe(200);
    expect(r.body.userId).not.toBe(nativeOwner.user.id);
    const nu = await prisma.user.findUniqueOrThrow({ where: { id: nativeOwner.user.id } });
    expect(nu.name).not.toBe('Impostor');
    const after = await prisma.membership.findMany({ where: { id: { in: before.map((b) => b.id) } }, orderBy: { id: 'asc' } });
    expect(after).toEqual(before);
    expect(await prisma.siteAccess.count({ where: { userId: nativeStaff.user.id } })).toBe(1);
  });

  it('a membership disabled in NoraStock is not re-enabled by an assertion', async () => {
    const t = await provisionTenant(integ);
    const r = await exchange(integ, { org: t.extOrg, sub: 'd', orgRole: 'OWNER' });
    await prisma.membership.updateMany({ where: { userId: r.body.userId }, data: { status: 'DISABLED' } });
    const again = await exchange(integ, { org: t.extOrg, sub: 'd', orgRole: 'OWNER' });
    expect(again.status).toBe(403);
    expect(again.body.code).toBe('MEMBERSHIP_DISABLED');
  });

  it('syncs INTEGRATION entitlements from claims (inventory.pro/procurement) without overriding MANUAL rows', async () => {
    const t = await provisionTenant(integ);
    const ent = async () => Object.fromEntries((await prisma.organizationEntitlement.findMany({ where: { organizationId: t.organizationId } })).map((e) => [e.featureKey, e.enabled]));
    await exchange(integ, { org: t.extOrg, orgRole: 'OWNER' });
    expect(await ent()).toMatchObject({ inventory: true, 'integration.noramedi': true, 'inventory.pro': false, procurement: false });
    await exchange(integ, { org: t.extOrg, orgRole: 'OWNER', entitlements: { inventoryPro: true } });
    expect(await ent()).toMatchObject({ 'inventory.pro': true, procurement: true });
    await exchange(integ, { org: t.extOrg, orgRole: 'OWNER', entitlements: { inventoryPro: true, procurement: false } });
    expect(await ent()).toMatchObject({ 'inventory.pro': true, procurement: false });
    await prisma.organizationEntitlement.update({ where: { organizationId_featureKey: { organizationId: t.organizationId, featureKey: 'procurement' } }, data: { source: 'MANUAL', enabled: true } });
    await exchange(integ, { org: t.extOrg, orgRole: 'OWNER', entitlements: { inventoryPro: false } });
    expect((await ent()).procurement).toBe(true);
    expect((await ent())['inventory.pro']).toBe(false);
  });
});

describe('POST /launch + redeemLaunchCode', () => {
  it('issues a 60 s single-use code stored only as a hash; redeem is atomic and single use', async () => {
    const t = await provisionTenant(integ);
    const res = await api().post('/api/integration/v1/launch').send({ assertion: mintUser(integ, { org: t.extOrg, orgRole: 'OWNER', site: 's1' }), returnPath: '/inventory' });
    expect(res.status).toBe(200);
    expect(res.body.expiresIn).toBe(60);
    const code = new URL(res.body.launchUrl).searchParams.get('code')!;
    expect(res.body.launchUrl).toMatch(/\/launch\?code=/);
    const row = await prisma.launchCode.findFirstOrThrow();
    expect(row.codeHash).toBe(sha256(code));
    expect(JSON.stringify(row)).not.toContain(code);
    expect(row.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(60_000);

    const results = await Promise.all([redeemLaunchCode(code), redeemLaunchCode(code), redeemLaunchCode(code)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.find(Boolean)).toMatchObject({ organizationId: t.organizationId, siteId: t.s1, integrationId: integ.id, returnPath: '/inventory' });
    expect(await redeemLaunchCode(code)).toBeNull();
  });

  it('expired, unknown and malformed codes redeem to null; a suspended link refuses redemption', async () => {
    const t = await provisionTenant(integ);
    const res = await api().post('/api/integration/v1/launch').send({ assertion: mintUser(integ, { org: t.extOrg, orgRole: 'OWNER' }) });
    const code = new URL(res.body.launchUrl).searchParams.get('code')!;
    await prisma.launchCode.updateMany({ data: { expiresAt: new Date(Date.now() - 1) } });
    expect(await redeemLaunchCode(code)).toBeNull();
    expect(await redeemLaunchCode('x')).toBeNull();
    expect(await redeemLaunchCode(randomUUID() + randomUUID())).toBeNull();

    const res2 = await api().post('/api/integration/v1/launch').send({ assertion: mintUser(integ, { org: t.extOrg, orgRole: 'OWNER' }) });
    const code2 = new URL(res2.body.launchUrl).searchParams.get('code')!;
    await prisma.integrationTenantLink.updateMany({ data: { status: 'SUSPENDED' } });
    expect(await redeemLaunchCode(code2)).toBeNull();
  });

  it('rejects an absolute/protocol-relative returnPath', async () => {
    const t = await provisionTenant(integ);
    for (const returnPath of ['//evil.example', 'https://evil.example', 'evil']) {
      const r = await api().post('/api/integration/v1/launch').send({ assertion: mintUser(integ, { org: t.extOrg, orgRole: 'OWNER' }), returnPath });
      expect(r.status).toBe(400);
    }
  });
});

describe('bearer guard', () => {
  it('native (password) sessions and API-less callers cannot call consumption endpoints', async () => {
    const t = await provisionTenant(integ);
    const native = await createMember(t.organizationId, { role: 'OWNER' });
    for (const [method, path] of [['post', '/api/integration/v1/consume'], ['post', '/api/integration/v1/reservations'], ['get', '/api/integration/v1/items'], ['get', '/api/integration/v1/movements']] as const) {
      const r = await api(native.token)[method](path).send({});
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('INTEGRATION_SESSION_REQUIRED');
      expect((await api()[method](path).send({})).status).toBe(401);
    }
    // A federated-kind session without an integration binding is refused too.
    const bare = await createSessionToken(native.user.id, 'FEDERATED');
    expect((await api(bare).get('/api/integration/v1/items')).status).toBe(403);
  });

  it('a browser launch session (FEDERATED, integration-bound) cannot call integration endpoints; only the DELEGATED token-exchange session can', async () => {
    const t = await provisionTenant(integ);
    const claims = { org: t.extOrg, site: 's1', siteRoles: [{ site: 's1', role: 'ASSISTANT' }] };
    const delegated = await federatedToken(integ, claims);
    expect((await api(delegated.token).get('/api/integration/v1/items').query({ siteRef: 's1' })).status).toBe(200);
    const session = await prisma.authSession.findFirstOrThrow({ where: { userId: delegated.userId }, orderBy: { createdAt: 'desc' } });
    expect(session.kind).toBe('DELEGATED');

    // Same user, same integration, but a launch-style (browser) session.
    const launchRow = await prisma.authSession.create({
      data: { userId: delegated.userId, kind: 'FEDERATED', integrationId: integ.id, refreshTokenHash: sha256(randomUUID()), expiresAt: new Date(Date.now() + 3_600_000) },
    });
    const { signAccessToken } = await import('../../../src/auth/tokens.js');
    const browserToken = signAccessToken({ sub: delegated.userId, sid: launchRow.id, amr: 'fed' });
    for (const [method, path] of [['post', '/api/integration/v1/consume'], ['post', '/api/integration/v1/reservations'], ['post', '/api/integration/v1/reversals'], ['get', '/api/integration/v1/items'], ['get', '/api/integration/v1/movements']] as const) {
      const r = await api(browserToken)[method](path).send({});
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('INTEGRATION_SESSION_REQUIRED');
    }
    // The browser session still works for the normal app API (RBAC applies there).
    expect((await api(browserToken).get('/api/v1/inventory').query({ siteId: t.s1 })).status).not.toBe(401);
  });
});
