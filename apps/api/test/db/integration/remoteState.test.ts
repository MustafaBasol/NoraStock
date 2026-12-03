/**
 * NORASTOCK-011 Part A: NoraMedi-managed access state (contract 1.4.0), POST/GET /api/integration/v1/state and per-request enforcement.
 * Real PostgreSQL. Every enforcement test uses a token / session that was ISSUED BEFORE the state change.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { createMember, createOrganization, createSite, createTenantWithRoles } from '../../support/factories.js';
import { createIntegration, createItem, exchange, exchangeService, federatedToken, mintProvision, mintService, mintUser, provision, provisionTenant, serviceToken, type TestIntegration } from './helpers.js';
import { accessibleSites, isFederationBlocked, resolveSiteRole } from '../../../src/tenancy/context.js';
import { rotateRefreshToken } from '../../../src/auth/sessions.js';

let integ: TestIntegration;
let t: Awaited<ReturnType<typeof provisionTenant>>;

beforeEach(async () => {
  await resetDatabase();
  integ = await createIntegration();
  t = await provisionTenant(integ);
});
afterAll(() => prisma.$disconnect());

const postState = (body: Record<string, unknown>, i: TestIntegration = integ, token: string = mintProvision(i)) =>
  api().post('/api/integration/v1/state').set('Authorization', `Assertion ${token}`).send(body);
const getState = (org: string, i: TestIntegration = integ) =>
  api().get('/api/integration/v1/state').query({ externalOrganizationId: org }).set('Authorization', `Assertion ${mintProvision(i)}`);
const siteState = (state: 'ACTIVE' | 'SUSPENDED', version: number, over: Record<string, unknown> = {}) => ({
  kind: 'site',
  externalOrganizationId: t.extOrg,
  externalSiteId: 's1',
  state,
  version,
  reasonCode: state === 'SUSPENDED' ? 'clinic_suspended' : 'resumed',
  ...over,
});
const subjectState = (externalSubject: string, state: 'ACTIVE' | 'DISABLED', version: number, revokeSessions = false, reasonCode = 'user_deactivated') => ({
  kind: 'subject',
  externalSubject,
  state,
  version,
  revokeSessions,
  reasonCode,
});
const principal = (id: string) => ({ id, email: '', name: '', locale: 'tr', isPlatformAdmin: false, kind: 'session' as const });
const items = (token: string, siteRef: string) => api(token).get('/api/integration/v1/items').query({ siteRef });
const native_ = (token: string, siteId: string) => api(token).get('/api/v1/inventory').query({ siteId });

/** Browser (FEDERATED) session through launch code redemption. */
async function browserSession(sub: string, opts: { org?: string; site?: string; orgRole?: string; siteRoles?: Array<{ site: string; role: string }> } = {}) {
  const res = await api().post('/api/integration/v1/launch').send({ assertion: mintUser(integ, { sub, org: opts.org ?? t.extOrg, site: opts.site ?? 's1', ...(opts.orgRole ? { orgRole: opts.orgRole } : {}), ...(opts.siteRoles ? { siteRoles: opts.siteRoles } : {}) }) });
  if (res.status !== 200) return { status: res.status, body: res.body, token: '', userId: '', siteId: null as string | null, refresh: '' };
  const code = new URL(res.body.launchUrl).searchParams.get('code')!;
  const l = await api().post('/api/v1/auth/launch').send({ code });
  expect(l.status).toBe(200);
  const cookie = (l.headers['set-cookie'] as unknown as string[] | undefined)?.find((c) => c.startsWith('ns_refresh=')) ?? '';
  return { status: 200, body: l.body, token: l.body.accessToken as string, userId: l.body.user.id as string, siteId: l.body.siteId as string | null, refresh: decodeURIComponent(cookie.split(';')[0]!.slice('ns_refresh='.length)) };
}

describe('POST /state: versioning', () => {
  it('APPLIED -> DUPLICATE -> STALE -> 409 conflict, with the stored state in the response', async () => {
    const a = await postState(siteState('SUSPENDED', 3));
    expect(a.status).toBe(200);
    expect(a.body).toEqual({ status: 'APPLIED', kind: 'site', state: 'SUSPENDED', version: 3, sessionsRevoked: 0 });
    const dup = await postState(siteState('SUSPENDED', 3));
    expect(dup.body).toMatchObject({ status: 'DUPLICATE', state: 'SUSPENDED', version: 3, sessionsRevoked: 0 });
    const stale = await postState(siteState('ACTIVE', 2));
    expect(stale.status).toBe(200);
    expect(stale.body).toMatchObject({ status: 'STALE', state: 'SUSPENDED', version: 3 });
    const clash = await postState(siteState('ACTIVE', 3));
    expect(clash.status).toBe(409);
    expect(clash.body.code).toBe('STATE_VERSION_CONFLICT');
    const row = await prisma.integrationRemoteState.findFirstOrThrow();
    expect(row).toMatchObject({ state: 'SUSPENDED', version: 3, kind: 'SITE', externalRef: 's1', externalOrganizationId: t.extOrg });
    expect(await prisma.integrationRemoteState.count()).toBe(1);
    // only the APPLIED call is audited
    expect(await prisma.auditLog.count({ where: { action: 'integration.site.state' } })).toBe(1);
    // higher version applies, previousVersion is recorded
    const up = await postState(siteState('ACTIVE', 4));
    expect(up.body).toMatchObject({ status: 'APPLIED', state: 'ACTIVE', version: 4 });
    const audits = await prisma.auditLog.findMany({ where: { action: 'integration.site.state' }, orderBy: { createdAt: 'asc' } });
    expect(audits.map((x) => (x.metadata as { previousVersion: number | null }).previousVersion)).toEqual([null, 3]);
  });

  it('out-of-order delivery: v3 SUSPENDED then v2 ACTIVE stays SUSPENDED and the site stays blocked', async () => {
    expect((await serviceToken(integ, { org: t.extOrg, sites: ['s1'] })).token).toBeTruthy();
    await postState(siteState('SUSPENDED', 3));
    expect((await postState(siteState('ACTIVE', 2))).body.status).toBe('STALE');
    expect((await exchangeService(integ, { org: t.extOrg, sites: ['s1'] })).status).toBe(403);
  });

  it('concurrent posts of v2 and v3 in parallel end at v3 (whatever the arrival order)', async () => {
    for (let round = 0; round < 3; round++) {
      await prisma.integrationRemoteState.deleteMany({});
      const base = round * 10;
      const results = await Promise.all([
        postState(siteState('ACTIVE', base + 2)),
        postState(siteState('SUSPENDED', base + 3)),
        postState(siteState('ACTIVE', base + 2)),
        postState(siteState('SUSPENDED', base + 3)),
      ]);
      for (const r of results) expect(r.status).toBe(200);
      const row = await prisma.integrationRemoteState.findFirstOrThrow();
      expect(row).toMatchObject({ version: base + 3, state: 'SUSPENDED' });
      expect(await prisma.integrationRemoteState.count()).toBe(1);
    }
  });

  it('rejects malformed bodies (400), a missing/foreign-typ/replayed assertion (401) and unknown keys', async () => {
    expect((await postState({ ...siteState('SUSPENDED', 1), extra: true })).status).toBe(400);
    expect((await postState({ ...siteState('SUSPENDED', 1), state: 'DISABLED' })).status).toBe(400);
    expect((await postState({ ...siteState('SUSPENDED', 0) })).status).toBe(400);
    expect((await postState({ ...siteState('SUSPENDED', 1), reasonCode: 'user_deactivated' })).status).toBe(400);
    expect((await postState({ ...subjectState('u', 'DISABLED', 1), reasonCode: 'operator' })).status).toBe(400);
    expect((await api().post('/api/integration/v1/state').send(siteState('SUSPENDED', 1))).status).toBe(401);
    // another assertion typ (user / service) is not a provision assertion
    expect((await postState(siteState('SUSPENDED', 1), integ, mintUser(integ, { org: t.extOrg }))).status).toBe(401);
    expect((await postState(siteState('SUSPENDED', 1), integ, mintService(integ, { org: t.extOrg }))).status).toBe(401);
    // replayed jti
    const token = mintProvision(integ);
    expect((await postState(siteState('SUSPENDED', 1), integ, token)).status).toBe(200);
    const replay = await postState(siteState('SUSPENDED', 2), integ, token);
    expect(replay.status).toBe(401);
    expect(replay.body.code).toBe('ASSERTION_REPLAYED');
    expect((await prisma.integrationRemoteState.findFirstOrThrow()).version).toBe(1);
  });
});

describe('POST /state: site / organization binding and integration isolation', () => {
  it('a linked site of another organization is refused (403, nothing written); an unlinked site binds on first write', async () => {
    const res = await postState(siteState('SUSPENDED', 1, { externalOrganizationId: 'some-other-org' }));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SITE_ORGANIZATION_MISMATCH');
    expect(await prisma.integrationRemoteState.count()).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: 'integration.site.state' } })).toBe(0);

    // unlinked site: bound to the organization of the FIRST write
    expect((await postState(siteState('SUSPENDED', 1, { externalSiteId: 'later', externalOrganizationId: 'org-x' }))).status).toBe(200);
    const mismatch = await postState(siteState('ACTIVE', 2, { externalSiteId: 'later', externalOrganizationId: 'org-y' }));
    expect(mismatch.status).toBe(403);
    expect(mismatch.body.code).toBe('SITE_ORGANIZATION_MISMATCH');
    // ... also for an older (stale) version: nothing is learned or written
    expect((await postState(siteState('ACTIVE', 1, { externalSiteId: 'later', externalOrganizationId: 'org-y' }))).status).toBe(403);
    expect(await prisma.integrationRemoteState.findFirstOrThrow({ where: { externalRef: 'later' } })).toMatchObject({ state: 'SUSPENDED', version: 1, externalOrganizationId: 'org-x' });
  });

  it('another integration cannot read or alter this integration rows; GET returns only its own tenant', async () => {
    const other = await createIntegration();
    const tb = await provisionTenant(other, 'org-b');
    await postState(siteState('SUSPENDED', 5));
    // B writes the SAME external site id: a separate row, A untouched, B's own link (s1 of org-b) is blocked only for B
    const own = await postState({ ...siteState('SUSPENDED', 1), externalOrganizationId: 'org-b' }, other);
    expect(own.body).toMatchObject({ status: 'APPLIED', version: 1 });
    expect(await prisma.integrationRemoteState.count()).toBe(2);
    expect(await prisma.integrationRemoteState.findFirstOrThrow({ where: { integrationId: integ.id } })).toMatchObject({ version: 5 });
    // B cannot learn about A's organization
    const foreign = await getState(t.extOrg, other);
    expect(foreign.status).toBe(403);
    expect(foreign.body.code).toBe('TENANT_NOT_LINKED');
    // B posting for A's organization on B's own site is refused (B's s2 belongs to org-b); B's own write for s2 cannot affect A's enforcement
    expect((await postState({ ...siteState('SUSPENDED', 9), externalSiteId: 's2' }, other)).status).toBe(403);
    expect((await postState({ ...siteState('SUSPENDED', 9), externalSiteId: 's2', externalOrganizationId: 'org-b' }, other)).status).toBe(200);
    expect((await exchangeService(integ, { org: t.extOrg, sites: ['s2'] })).status).toBe(200);
    const bList = await getState('org-b', other);
    expect(bList.body.sites.map((s: { externalSiteId: string }) => s.externalSiteId).sort()).toEqual(['s1', 's2']);
    expect(bList.body.sites.find((s: { externalSiteId: string }) => s.externalSiteId === 's1')).toMatchObject({ state: 'SUSPENDED', version: 1, linked: true });
    expect(tb.organizationId).not.toBe(t.organizationId);
    // A's enforcement saw only A's rows
    expect((await exchangeService(integ, { org: t.extOrg, sites: ['s1'] })).status).toBe(403);
  });

  it('GET lists linked sites with default ACTIVE/0, stored state, and unlinked rows of the organization only', async () => {
    await postState(siteState('SUSPENDED', 4));
    await postState(siteState('SUSPENDED', 2, { externalSiteId: 'pending-clinic' }));
    await postState(siteState('SUSPENDED', 2, { externalSiteId: 'foreign-clinic', externalOrganizationId: 'another-org' }));
    const res = await getState(t.extOrg);
    expect(res.status).toBe(200);
    expect(res.body.sites).toEqual([
      { externalSiteId: 's1', state: 'SUSPENDED', version: 4, linked: true },
      { externalSiteId: 's2', state: 'ACTIVE', version: 0, linked: true },
      { externalSiteId: 'pending-clinic', state: 'SUSPENDED', version: 2, linked: false },
    ]);
    expect((await getState('not-linked-org')).status).toBe(403);
    expect((await api().get('/api/integration/v1/state').query({ externalOrganizationId: t.extOrg })).status).toBe(401);
    expect((await api().get('/api/integration/v1/state').set('Authorization', `Assertion ${mintProvision(integ)}`)).status).toBe(400);
  });

  it('pre-provision suspension is honoured once the site is provisioned; provision never resumes a suspended site', async () => {
    expect((await postState(siteState('SUSPENDED', 2, { externalSiteId: 'new-clinic' }))).status).toBe(200);
    const added = await provision(integ, { externalOrganizationId: t.extOrg, organizationName: 'Klinik Test', sites: [{ externalSiteId: 's1', name: 'Site 1' }, { externalSiteId: 's2', name: 'Site 2' }, { externalSiteId: 'new-clinic', name: 'New' }] });
    expect([200, 201]).toContain(added.status);
    const list = await getState(t.extOrg);
    expect(list.body.sites.find((s: { externalSiteId: string }) => s.externalSiteId === 'new-clinic')).toMatchObject({ state: 'SUSPENDED', linked: true });
    const svc = await exchangeService(integ, { org: t.extOrg, sites: ['new-clinic'] });
    expect(svc.status).toBe(403);
    expect(svc.body.code).toBe('SITE_SUSPENDED');
    // provisioning again does not resume
    await provision(integ, { externalOrganizationId: t.extOrg, organizationName: 'Klinik Test', sites: [{ externalSiteId: 'new-clinic', name: 'New' }] });
    expect((await exchangeService(integ, { org: t.extOrg, sites: ['new-clinic'] })).status).toBe(403);
    // only a HIGHER ACTIVE version resumes
    expect((await postState(siteState('ACTIVE', 1, { externalSiteId: 'new-clinic' }))).body.status).toBe('STALE');
    expect((await postState(siteState('ACTIVE', 3, { externalSiteId: 'new-clinic' }))).body.status).toBe('APPLIED');
    expect((await exchangeService(integ, { org: t.extOrg, sites: ['new-clinic'] })).status).toBe(200);
  });
});

describe('site suspension: tokens ISSUED BEFORE lose the site immediately, siblings keep working', () => {
  it('SERVICE token: revoked on suspension; a token of a sibling site and a fresh token for it keep working; the suspended site gets no new token', async () => {
    const a = await serviceToken(integ, { org: t.extOrg, sites: ['s1'] });
    const b = await serviceToken(integ, { org: t.extOrg, sites: ['s2'] });
    const both = await serviceToken(integ, { org: t.extOrg, sites: ['s1', 's2'] });
    expect((await items(a.token, 's1')).status).toBe(200);
    expect((await items(b.token, 's2')).status).toBe(200);
    const res = await postState(siteState('SUSPENDED', 1));
    expect(res.body).toMatchObject({ status: 'APPLIED', sessionsRevoked: 2 }); // a + both (every SERVICE session that contains s1)
    expect((await items(a.token, 's1')).status).toBe(401);
    expect((await items(both.token, 's2')).status).toBe(401);
    expect((await items(b.token, 's2')).status).toBe(200);
    const fresh = await exchangeService(integ, { org: t.extOrg, sites: ['s1'] });
    expect(fresh.status).toBe(403);
    expect(fresh.body.code).toBe('SITE_SUSPENDED');
    expect((await serviceToken(integ, { org: t.extOrg, sites: ['s2'] })).token).toBeTruthy();
  });

  it('SERVICE session without the revoke (defence in depth): the per-request check answers SITE_SUSPENDED', async () => {
    const a = await serviceToken(integ, { org: t.extOrg, sites: ['s1', 's2'] });
    // write the state directly (no revocation) to prove the live check alone cuts the site
    await prisma.integrationRemoteState.create({ data: { integrationId: integ.id, kind: 'SITE', externalRef: 's1', externalOrganizationId: t.extOrg, state: 'SUSPENDED', version: 1, reasonCode: 'operator' } });
    const cut = await items(a.token, 's1');
    expect(cut.status).toBe(403);
    expect(cut.body.code).toBe('SITE_SUSPENDED');
    expect((await items(a.token, 's2')).status).toBe(200);
  });

  it('DELEGATED token: org-wide member loses only the suspended site (items, feeds, accessibleSites); a site-limited member too', async () => {
    const owner = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'owner-1' });
    const dentist = await federatedToken(integ, { org: t.extOrg, sub: 'dentist-1', siteRoles: [{ site: 's1', role: 'DENTIST' }, { site: 's2', role: 'DENTIST' }] });
    expect((await items(owner.token, 's1')).status).toBe(200);
    expect((await items(dentist.token, 's1')).status).toBe(200);
    await postState(siteState('SUSPENDED', 1));
    for (const tok of [owner.token, dentist.token]) {
      const cut = await items(tok, 's1');
      expect(cut.status).toBe(403);
      expect(cut.body.code).toBe('SITE_SUSPENDED');
      expect((await items(tok, 's2')).status).toBe(200);
    }
    // feeds: the suspended site is not readable (answered like an unlinked one), the sibling is
    expect((await api(owner.token).get('/api/integration/v1/procurement').query({ siteRef: 's1', entity: 'suppliers' })).status).toBe(403);
    expect((await api(owner.token).get('/api/integration/v1/procurement').query({ siteRef: 's2', entity: 'suppliers' })).status).toBe(200);
    const sites = await accessibleSites(principal(owner.userId), t.organizationId);
    expect(sites.map((s) => s.siteId)).toEqual([t.s2]);
    expect((await resolveSiteRole(principal(owner.userId), t.s1)).ok).toBe(false);
    expect((await resolveSiteRole(principal(owner.userId), t.s2)).ok).toBe(true);
    // resume with a higher version: access returns for the SAME token
    await postState(siteState('ACTIVE', 2));
    expect((await items(owner.token, 's1')).status).toBe(200);
    expect((await items(dentist.token, 's1')).status).toBe(200);
  });

  it('FEDERATED browser session: native routes deny the suspended site at once; sibling works; native OWNER / member / independent org unaffected', async () => {
    const owner = await browserSession('owner-b', { orgRole: 'OWNER' });
    const dentist = await browserSession('dentist-b', { siteRoles: [{ site: 's1', role: 'DENTIST' }, { site: 's2', role: 'DENTIST' }] });
    expect((await native_(owner.token, t.s1)).status).toBe(200);
    expect((await native_(dentist.token, t.s1)).status).toBe(200);

    const nativeOwner = await createMember(t.organizationId, { role: 'OWNER' });
    const nativeMember = await createMember(t.organizationId, { role: 'PRACTITIONER', sites: [{ siteId: t.s1 }] });
    const indep = await createOrganization({ name: 'Independent' });
    const indepSite = await createSite(indep.id);
    const indepOwner = await createMember(indep.id, { role: 'OWNER' });

    // snapshot rows that must NOT change
    const snap = async () => ({
      link: await prisma.integrationTenantLink.findMany({ orderBy: { id: 'asc' } }),
      org: await prisma.organization.findMany({ orderBy: { id: 'asc' } }),
      sub: await prisma.organizationSubscription.findMany({ orderBy: { id: 'asc' } }),
      ent: await prisma.organizationEntitlement.findMany({ orderBy: { id: 'asc' } }),
      mem: await prisma.membership.findMany({ orderBy: { id: 'asc' } }),
      acc: await prisma.siteAccess.findMany({ orderBy: { id: 'asc' } }),
      keys: await prisma.apiKey.count(),
    });
    const before = await snap();
    await postState(siteState('SUSPENDED', 1));
    expect(await snap()).toEqual(before);

    for (const s of [owner, dentist]) {
      const cut = await native_(s.token, t.s1);
      expect(cut.status).toBe(403);
      expect(cut.body.code).toBe('SITE_ACCESS_DENIED');
    }
    expect((await native_(owner.token, t.s2)).status).toBe(200);
    expect((await native_(dentist.token, t.s2)).status).toBe(200);
    // the browser session itself is NOT revoked by a site suspension
    expect((await api(owner.token).get('/api/v1/auth/me')).status).toBe(200);
    // native members keep the suspended site; so does the independent organization
    expect((await native_(nativeOwner.token, t.s1)).status).toBe(200);
    expect((await native_(nativeMember.token, t.s1)).status).toBe(200);
    expect((await native_(indepOwner.token, indepSite.id)).status).toBe(200);
  });

  it('site suspension is PER SITE only: with every linked site suspended a federated ORG_ADMIN keeps the native site and org-level routes, loses the linked ones', async () => {
    const native = await createSite(t.organizationId, 'Native site'); // not linked to the integration
    const admin = await federatedToken(integ, { org: t.extOrg, orgRole: 'ORG_ADMIN', sub: 'admin-1' });
    const browser = await browserSession('admin-b', { orgRole: 'ORG_ADMIN' });
    const nativeOwner = await createMember(t.organizationId, { role: 'OWNER' });
    await postState(siteState('SUSPENDED', 1));
    await postState(siteState('SUSPENDED', 1, { externalSiteId: 's2' }));
    for (const uid of [admin.userId, browser.userId]) {
      expect(await isFederationBlocked(uid, t.organizationId)).toBe(false);
      expect((await resolveSiteRole(principal(uid), native.id)).ok).toBe(true);
      expect((await resolveSiteRole(principal(uid), t.s1)).ok).toBe(false);
      expect((await resolveSiteRole(principal(uid), t.s2)).ok).toBe(false);
      expect((await accessibleSites(principal(uid), t.organizationId)).map((x) => x.siteId)).toEqual([native.id]);
    }
    expect(await isFederationBlocked(nativeOwner.user.id, t.organizationId)).toBe(false);
    // organization-level routes and the native site keep working for the federated admin
    expect((await api(browser.token).get(`/api/v1/organizations/${t.organizationId}/members`)).status).toBe(200);
    expect((await native_(browser.token, native.id)).status).toBe(200);
    expect((await native_(browser.token, t.s1)).status).toBe(403);
    expect((await native_(browser.token, t.s2)).status).toBe(403);
    expect((await items(admin.token, 's1')).status).toBe(403);
    // the pre-011 link-status block is unchanged
    await prisma.integrationTenantLink.updateMany({ where: { organizationId: t.organizationId }, data: { status: 'SUSPENDED' } });
    expect(await isFederationBlocked(admin.userId, t.organizationId)).toBe(true);
  });

  it('GET /organizations/:id/audit-logs hides per-site rows of suspended sites from a federated admin only', async () => {
    const browser = await browserSession('admin-al', { orgRole: 'ORG_ADMIN' });
    const nativeOwner = await createMember(t.organizationId, { role: 'OWNER' });
    for (const [siteId, action] of [[t.s1, 'x.at.s1'], [t.s2, 'x.at.s2'], [null, 'x.org.level']] as const) {
      await prisma.auditLog.create({ data: { organizationId: t.organizationId, siteId, action, actorType: 'SYSTEM' } });
    }
    const actions = async (token: string) => ((await api(token).get(`/api/v1/organizations/${t.organizationId}/audit-logs`).query({ limit: 200 })).body.items as Array<{ action: string }>).map((r) => r.action).filter((a) => a.startsWith('x.'));
    expect((await actions(browser.token)).sort()).toEqual(['x.at.s1', 'x.at.s2', 'x.org.level']);
    await postState(siteState('SUSPENDED', 1));
    expect((await actions(browser.token)).sort()).toEqual(['x.at.s2', 'x.org.level']);
    expect((await actions(nativeOwner.token)).sort()).toEqual(['x.at.s1', 'x.at.s2', 'x.org.level']);
  });

  it('events (subject.erased) keep working for an organization with a suspended site', async () => {
    await postState(siteState('SUSPENDED', 1));
    await postState(siteState('SUSPENDED', 1, { externalSiteId: 's2' }));
    const ev = await api().post('/api/integration/v1/events').set('Authorization', `Assertion ${mintProvision(integ)}`).send({ eventId: `evt-${randomUUID()}`, type: 'subject.erased', payload: { subjectRef: 'subj-9', organizationRef: t.extOrg } });
    expect(ev.status).toBe(202);
  });
});

describe('subject state', () => {
  it('DISABLED kills that user FEDERATED + DELEGATED sessions at once, refuses new exchange/launch (USER_DISABLED), leaves other users alone', async () => {
    const del = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'victim' });
    const brw = await browserSession('victim', { orgRole: 'OWNER' });
    const otherDel = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'bystander' });
    const otherBrw = await browserSession('bystander', { orgRole: 'OWNER' });
    const nativeOwner = await createMember(t.organizationId, { role: 'OWNER' });
    expect((await items(del.token, 's1')).status).toBe(200);
    expect((await native_(brw.token, t.s1)).status).toBe(200);

    const res = await postState(subjectState('victim', 'DISABLED', 1));
    expect(res.body).toMatchObject({ status: 'APPLIED', kind: 'subject', state: 'DISABLED', version: 1 });
    expect(res.body.sessionsRevoked).toBe(2 + 0); // the victim's DELEGATED + FEDERATED sessions (the launch-created one counts once)
    expect((await items(del.token, 's1')).status).toBe(401);
    const cutBrowser = await native_(brw.token, t.s1);
    expect(cutBrowser.status).toBe(401);
    expect(cutBrowser.body.code).toBe('SESSION_INVALID');
    // refresh is refused too
    expect(brw.refresh).not.toBe('');
    expect(await rotateRefreshToken(brw.refresh)).toBeNull();
    // new exchange / launch refused
    const ex = await exchange(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'victim' });
    expect(ex.status).toBe(403);
    expect(ex.body.code).toBe('USER_DISABLED');
    const launch = await api().post('/api/integration/v1/launch').send({ assertion: mintUser(integ, { sub: 'victim', org: t.extOrg, orgRole: 'OWNER' }) });
    expect(launch.status).toBe(403);
    expect(launch.body.code).toBe('USER_DISABLED');
    // a launch code issued BEFORE the disable cannot be redeemed afterwards
    await postState(subjectState('victim', 'ACTIVE', 2));
    const l2 = await api().post('/api/integration/v1/launch').send({ assertion: mintUser(integ, { sub: 'victim', org: t.extOrg, orgRole: 'OWNER' }) });
    const code = new URL(l2.body.launchUrl).searchParams.get('code')!;
    await postState(subjectState('victim', 'DISABLED', 3));
    expect((await api().post('/api/v1/auth/launch').send({ code })).status).toBe(401);
    // bystanders and natives are untouched
    expect((await items(otherDel.token, 's1')).status).toBe(200);
    expect((await native_(otherBrw.token, t.s1)).status).toBe(200);
    expect((await native_(nativeOwner.token, t.s1)).status).toBe(200);
  });

  it('a disabled subject that was never seen creates no user / membership (refused before ensureUser)', async () => {
    await postState(subjectState('ghost', 'DISABLED', 1));
    const users = await prisma.user.count();
    const members = await prisma.membership.count();
    const res = await exchange(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'ghost' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('USER_DISABLED');
    expect(await prisma.user.count()).toBe(users);
    expect(await prisma.membership.count()).toBe(members);
    expect(await prisma.externalIdentity.count({ where: { externalSubject: 'ghost' } })).toBe(0);
  });

  it('revokeSessions=true with ACTIVE revokes the sessions but the next exchange works; re-enable needs a HIGHER version', async () => {
    const del = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'u-role' });
    const r = await postState(subjectState('u-role', 'ACTIVE', 1, true, 'role_changed'));
    expect(r.body).toMatchObject({ status: 'APPLIED', state: 'ACTIVE', sessionsRevoked: 1 });
    expect((await items(del.token, 's1')).status).toBe(401);
    expect((await exchange(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'u-role' })).status).toBe(200);

    await postState(subjectState('u-role', 'DISABLED', 5));
    expect((await postState(subjectState('u-role', 'ACTIVE', 4))).body).toMatchObject({ status: 'STALE', state: 'DISABLED', version: 5 });
    expect((await exchange(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'u-role' })).status).toBe(403);
    expect((await postState(subjectState('u-role', 'ACTIVE', 6, false, 'user_reactivated'))).body.status).toBe('APPLIED');
    const again = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'u-role' });
    expect((await items(again.token, 's1')).status).toBe(200);
  });

  it('subject rows are per integration and never touch the native / platform side: events still work for a disabled subject', async () => {
    const other = await createIntegration();
    await provisionTenant(other, 'org-b');
    await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'same-sub' });
    const otherUser = await federatedToken(other, { org: 'org-b', orgRole: 'OWNER', sub: 'same-sub' });
    expect((await postState(subjectState('same-sub', 'DISABLED', 1))).status).toBe(200);
    // the other integration's user with the same subject string is untouched
    const stillOk = await api(otherUser.token).get('/api/integration/v1/items').query({ siteRef: 's1' });
    expect(stillOk.status).toBe(200);
    const ev = await api().post('/api/integration/v1/events').set('Authorization', `Assertion ${mintProvision(integ)}`).send({ eventId: `evt-${randomUUID()}`, type: 'subject.erased', payload: { subjectRef: 'same-sub' } });
    expect(ev.status).toBe(202);
  });
});

describe('audit', () => {
  it('rows carry ids/codes only: no names, no e-mail', async () => {
    const del = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'audited', name: 'Dr Secret Name', email: 'secret@example.com' });
    await postState(siteState('SUSPENDED', 1));
    await postState(subjectState('audited', 'DISABLED', 1));
    const rows = await prisma.auditLog.findMany({ where: { action: { in: ['integration.site.state', 'integration.subject.state'] } }, orderBy: { createdAt: 'asc' } });
    expect(rows.map((r) => r.action)).toEqual(['integration.site.state', 'integration.subject.state']);
    for (const r of rows) {
      expect(r).toMatchObject({ actorType: 'INTEGRATION', integrationId: integ.id, entityType: 'IntegrationRemoteState' });
      expect(Object.keys(r.metadata as object).sort()).toEqual(['previousVersion', 'reasonCode', 'sessionsRevoked', 'state', 'version']);
      const dump = JSON.stringify(r);
      expect(dump).not.toContain('Dr Secret Name');
      expect(dump).not.toContain('secret@example.com');
      expect(r.entityId).toBeTruthy();
    }
    expect(rows[0]!.organizationId).toBe(t.organizationId); // linked site -> its organization
    expect(rows[1]!.organizationId).toBeNull();
    expect(del.token).toBeTruthy();
  });

  it('an unlinked site is audited without an organization', async () => {
    await postState(siteState('SUSPENDED', 1, { externalSiteId: 'ghost-site', externalOrganizationId: 'ghost-org' }));
    const row = await prisma.auditLog.findFirstOrThrow({ where: { action: 'integration.site.state' } });
    expect(row.organizationId).toBeNull();
  });
});

describe('rebinding, request ordering, directories and custodians', () => {
  it('a row bound to organization X before the site was linked under Y is rebound to the live link (audited); version CAS still decides the state', async () => {
    expect((await postState(siteState('SUSPENDED', 5, { externalSiteId: 'late', externalOrganizationId: 'org-x' }))).status).toBe(200);
    // still unlinked: refused as before
    expect((await postState(siteState('ACTIVE', 6, { externalSiteId: 'late' }))).status).toBe(403);
    await provision(integ, { externalOrganizationId: t.extOrg, organizationName: 'Klinik Test', sites: [{ externalSiteId: 'late', name: 'Late' }] });
    // lower version after the rebind: org column is corrected, state stays SUSPENDED (STALE)
    const stale = await postState(siteState('ACTIVE', 4, { externalSiteId: 'late' }));
    expect(stale.body).toMatchObject({ status: 'STALE', state: 'SUSPENDED', version: 5 });
    expect(await prisma.integrationRemoteState.findFirstOrThrow({ where: { externalRef: 'late' } })).toMatchObject({ externalOrganizationId: t.extOrg, state: 'SUSPENDED', version: 5 });
    expect(await prisma.auditLog.count({ where: { action: 'integration.site.state.rebound' } })).toBe(1);
    expect((await exchangeService(integ, { org: t.extOrg, sites: ['late'] })).status).toBe(403);
    // a higher version now applies
    expect((await postState(siteState('ACTIVE', 6, { externalSiteId: 'late' }))).body.status).toBe('APPLIED');
    expect((await exchangeService(integ, { org: t.extOrg, sites: ['late'] })).status).toBe(200);
    // a request for yet another organization is still refused
    expect((await postState(siteState('SUSPENDED', 7, { externalSiteId: 'late', externalOrganizationId: 'org-z' }))).status).toBe(403);
  });

  it('the assertion is verified BEFORE the body / query is parsed (401 before 400)', async () => {
    const bad = (await api().post('/api/integration/v1/state').set('Authorization', 'Assertion ' + 'x'.repeat(40)).send({ junk: true }));
    expect(bad.status).toBe(401);
    expect((await api().get('/api/integration/v1/state').set('Authorization', 'Assertion ' + 'x'.repeat(40)))).toMatchObject({ status: 401 });
    expect((await api().get('/api/integration/v1/migrations/attestation').set('Authorization', 'Assertion ' + 'x'.repeat(40)))).toMatchObject({ status: 401 });
    // with a valid assertion the same malformed input is a 400
    expect((await postState({ junk: true })).status).toBe(400);
  });

  it('custody pickers and custodian validation exclude disabled subjects and users at a suspended site; native staff unaffected', async () => {
    const w = await createTenantWithRoles(['WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF']);
    const fed = await createMember(w.org.id, { role: 'WAREHOUSE_STAFF', sites: [{ siteId: w.site.id }] });
    const tenant = await prisma.integrationTenantLink.create({ data: { integrationId: integ.id, externalOrganizationId: 'ext-dir', organizationId: w.org.id } });
    await prisma.integrationSiteLink.create({ data: { integrationId: integ.id, tenantLinkId: tenant.id, siteId: w.site.id, externalSiteId: 'dir-site' } });
    await prisma.externalIdentity.create({ data: { integrationId: integ.id, externalSubject: 'fed-staff', userId: fed.user.id, organizationId: w.org.id } });
    const mgr = w.members.WAREHOUSE_MANAGER.token;
    const staffIds = async () => ((await api(mgr).get('/api/v1/users/clinic-staff').query({ siteId: w.site.id })).body as Array<{ id: string }>).map((x) => x.id);
    const assign = async (to: string) => {
      const item = await createItem(w.site.id, w.org.id, { currentStock: 10 });
      return api(mgr).post('/api/v1/inventory/custody/assign-from-stock').query({ siteId: w.site.id }).send({ itemId: item.id, quantity: 1, toCustodianUserId: to });
    };
    expect(await staffIds()).toEqual(expect.arrayContaining([fed.user.id, w.members.WAREHOUSE_STAFF.user.id]));
    expect((await assign(fed.user.id)).status).toBeLessThan(300);

    const siteBody = (state: 'ACTIVE' | 'SUSPENDED', version: number) => ({ kind: 'site', externalOrganizationId: 'ext-dir', externalSiteId: 'dir-site', state, version, reasonCode: state === 'SUSPENDED' ? 'clinic_suspended' : 'resumed' });
    await postState(siteBody('SUSPENDED', 1));
    expect(await staffIds()).not.toContain(fed.user.id);
    expect(await staffIds()).toContain(w.members.WAREHOUSE_STAFF.user.id);
    const denied = await assign(fed.user.id);
    expect(denied.status).toBe(400);
    expect(denied.body.code).toBe('INVENTORY_CUSTODIAN_NOT_IN_CLINIC');
    expect((await assign(w.members.WAREHOUSE_STAFF.user.id)).status).toBeLessThan(300);

    await postState(siteBody('ACTIVE', 2));
    expect(await staffIds()).toContain(fed.user.id);
    await postState(subjectState('fed-staff', 'DISABLED', 1));
    expect(await staffIds()).not.toContain(fed.user.id);
    expect((await assign(fed.user.id)).body.code).toBe('INVENTORY_CUSTODIAN_NOT_IN_CLINIC');
    expect(await staffIds()).toContain(w.members.WAREHOUSE_STAFF.user.id);
  });
});
