/** Regression tests for the security-review findings owned by the integration workstream (H1, H2, M2, M3, L8, L9, L11). */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { createMember, createOrganization } from '../../support/factories.js';
import { enqueueOutboxEvent } from '../../../src/integration/outbox.js';
import { hashSubjectRef, isSubjectErased, loadErasedSubjectHashes, redactSubjectRef } from '../../../src/integration/subjectErasure.js';
import { accessibleSites, resolveOrganization, resolveSiteRole } from '../../../src/tenancy/context.js';
import { hasFeature } from '../../../src/entitlements/entitlements.js';
import { integrationSource } from '../../../src/integration/integrationRoutes.js';
import { createIntegration, exchange, federatedToken, mintProvision, provision, provisionTenant, type TestIntegration } from './helpers.js';

let integ: TestIntegration;
beforeEach(async () => {
  await resetDatabase();
  integ = await createIntegration();
});
afterAll(() => prisma.$disconnect());

const principal = (id: string) => ({ id, email: '', name: '', locale: 'tr', isPlatformAdmin: false, kind: 'session' as const });

describe('H1: subject erasure on the SubjectErasure table', () => {
  const post = (body: Record<string, unknown>) => api().post('/api/integration/v1/events').set('Authorization', `Assertion ${mintProvision(integ)}`).send(body);

  it('records (organizationId, subjectHash, integrationId) idempotently; isSubjectErased / redaction use it', async () => {
    const t = await provisionTenant(integ);
    expect((await post({ eventId: `evt-${randomUUID()}`, type: 'subject.erased', payload: { subjectRef: 'subj-1' } })).status).toBe(202);
    // a different event for the same subject is a no-op (unique org+hash), not an error
    expect((await post({ eventId: `evt-${randomUUID()}`, type: 'subject.erased', payload: { subjectRef: 'subj-1' } })).status).toBe(202);
    const rows = await prisma.subjectErasure.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ organizationId: t.organizationId, subjectHash: hashSubjectRef('subj-1'), integrationId: integ.id });
    expect(JSON.stringify(rows)).not.toContain('subj-1');
    expect(await isSubjectErased(t.organizationId, 'subj-1')).toBe(true);
    expect(await isSubjectErased(t.organizationId, 'subj-2')).toBe(false);
    expect(await isSubjectErased(t.organizationId, null)).toBe(false);
    const set = await loadErasedSubjectHashes(t.organizationId);
    expect(redactSubjectRef('subj-1', set)).toBeNull();
    expect(redactSubjectRef('subj-2', set)).toBe('subj-2');
  });

  it('unscoped erasure covers every organization linked to the integration, scoped only one; other tenants untouched', async () => {
    const a = await provisionTenant(integ, 'org-a', 'a-');
    const b = await provisionTenant(integ, 'org-b', 'b-');
    const foreign = await createOrganization();
    await post({ eventId: `evt-${randomUUID()}`, type: 'subject.erased', payload: { subjectRef: 'wide' } });
    await post({ eventId: `evt-${randomUUID()}`, type: 'subject.erased', payload: { subjectRef: 'narrow', organizationRef: 'org-b' } });
    expect(await isSubjectErased(a.organizationId, 'wide')).toBe(true);
    expect(await isSubjectErased(b.organizationId, 'wide')).toBe(true);
    expect(await isSubjectErased(a.organizationId, 'narrow')).toBe(false);
    expect(await isSubjectErased(b.organizationId, 'narrow')).toBe(true);
    expect(await isSubjectErased(foreign.id, 'wide')).toBe(false);
  });
});

describe('H2: suspended/disabled integration cuts federated access', () => {
  it('tenancy denies a federated user (site, organization, accessibleSites) while the tenant link is not ACTIVE; native members unaffected', async () => {
    const t = await provisionTenant(integ);
    const fed = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'f1' });
    const native = await createMember(t.organizationId, { role: 'OWNER' });
    const okSite = await resolveSiteRole(principal(fed.userId), t.s1);
    expect(okSite.ok).toBe(true);

    await prisma.integrationTenantLink.updateMany({ where: { organizationId: t.organizationId }, data: { status: 'SUSPENDED' } });
    const siteDenied = await resolveSiteRole(principal(fed.userId), t.s1);
    expect(siteDenied).toMatchObject({ ok: false, status: 403 });
    expect(await resolveOrganization(principal(fed.userId), t.organizationId)).toMatchObject({ ok: false, status: 403 });
    expect(await accessibleSites(principal(fed.userId), t.organizationId)).toEqual([]);
    // native membership in the same organization is untouched
    expect((await resolveSiteRole(principal(native.user.id), t.s1)).ok).toBe(true);
    expect((await resolveOrganization(principal(native.user.id), t.organizationId)).ok).toBe(true);
    expect((await accessibleSites(principal(native.user.id), t.organizationId)).length).toBe(2);

    // reactivated link → access returns; a disabled integration blocks again
    await prisma.integrationTenantLink.updateMany({ where: { organizationId: t.organizationId }, data: { status: 'ACTIVE' } });
    expect((await resolveSiteRole(principal(fed.userId), t.s1)).ok).toBe(true);
    await prisma.integrationClient.update({ where: { id: integ.id }, data: { status: 'DISABLED' } });
    expect((await resolveSiteRole(principal(fed.userId), t.s1)).ok).toBe(false);
  });

  it('a DELEGATED/FEDERATED session of a disabled integration → 401 SESSION_INVALID', async () => {
    const t = await provisionTenant(integ);
    const fed = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER' });
    expect((await api(fed.token).get('/api/integration/v1/items').query({ siteRef: 's1' })).status).toBe(200);
    await prisma.integrationClient.update({ where: { id: integ.id }, data: { status: 'DISABLED' } });
    const res = await api(fed.token).get('/api/integration/v1/items').query({ siteRef: 's1' });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('SESSION_INVALID');
  });

  it('owner suspend revokes FEDERATED + DELEGATED sessions, disables federated memberships (audited); resume + exchange reactivates; admin-disabled members stay disabled', async () => {
    const t = await provisionTenant(integ);
    const owner = await createMember(t.organizationId, { role: 'OWNER' });
    const base = `/api/v1/organizations/${t.organizationId}`;
    const f1 = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'f1' });
    const f2 = await federatedToken(integ, { org: t.extOrg, orgRole: 'ORG_ADMIN', sub: 'f2' });
    // a browser-launch (FEDERATED) session for f1 too
    const fedSession = await prisma.authSession.create({
      data: { userId: f1.userId, kind: 'FEDERATED', integrationId: integ.id, refreshTokenHash: randomUUID(), expiresAt: new Date(Date.now() + 3_600_000) },
    });
    expect(await prisma.authSession.count({ where: { integrationId: integ.id, revokedAt: null } })).toBe(3);

    const res = await api(owner.token).post(`${base}/integrations/${integ.id}/suspend`).send({});
    expect(res.status).toBe(200);
    expect(await prisma.authSession.count({ where: { integrationId: integ.id, revokedAt: null } })).toBe(0);
    expect((await prisma.authSession.findUniqueOrThrow({ where: { id: fedSession.id } })).revokedAt).not.toBeNull();
    const statuses = async () => Object.fromEntries((await prisma.membership.findMany({ where: { organizationId: t.organizationId } })).map((m) => [m.userId, m.status]));
    expect(await statuses()).toMatchObject({ [f1.userId]: 'DISABLED', [f2.userId]: 'DISABLED', [owner.user.id]: 'ACTIVE' });
    expect(await prisma.auditLog.count({ where: { action: 'member.disabled_by_integration_suspension', organizationId: t.organizationId } })).toBe(2);
    expect((await api(f1.token).get(`${base}/context`)).status).toBe(401);
    expect((await exchange(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'f1' })).body.code).toBe('TENANT_SUSPENDED');

    // explicit audited resume
    expect((await api(owner.token).post(`${base}/integrations/${integ.id}/resume`).send({})).status).toBe(200);
    expect(await prisma.auditLog.count({ where: { action: 'integration.link.resumed' } })).toBe(1);
    // an administrator separately disables f2 before f2 comes back
    const f2Membership = await prisma.membership.findFirstOrThrow({ where: { userId: f2.userId, organizationId: t.organizationId } });
    expect((await api(owner.token).patch(`${base}/members/${f2Membership.id}`).send({ status: 'DISABLED' })).status).toBe(200);

    expect((await exchange(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'f1' })).status).toBe(200);
    const again2 = await exchange(integ, { org: t.extOrg, orgRole: 'ORG_ADMIN', sub: 'f2' });
    expect(again2.status).toBe(403);
    expect(again2.body.code).toBe('MEMBERSHIP_DISABLED');
    expect(await statuses()).toMatchObject({ [f1.userId]: 'ACTIVE', [f2.userId]: 'DISABLED' });
    expect(await prisma.auditLog.count({ where: { action: 'member.reactivated_by_integration', entityId: (await prisma.membership.findFirstOrThrow({ where: { userId: f1.userId } })).id } })).toBe(1);
  });

  it('a federated session cannot suspend/resume (native OWNER only)', async () => {
    const t = await provisionTenant(integ);
    const fed = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER' });
    const base = `/api/v1/organizations/${t.organizationId}/integrations/${integ.id}`;
    expect((await api(fed.token).post(`${base}/suspend`).send({})).status).toBe(403);
    expect((await api(fed.token).post(`${base}/resume`).send({})).status).toBe(403);
  });
});

describe('M2 / L8: feed and outbox only expose what belongs to the integration', () => {
  it('/movements nulls external + performedByExternalSubject for movements of another source or native ones', async () => {
    const t = await provisionTenant(integ);
    const fed = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'ext-user' });
    const item = await prisma.inventoryItem.create({ data: { siteId: t.s1, organizationId: t.organizationId, name: 'Glove', currentStock: 9 } });
    const unit = await prisma.inventoryUnit.create({ data: { siteId: t.s1, name: 'Box', abbreviation: 'bx' } });
    const mk = (externalSource: string | null, refId: string) =>
      prisma.inventoryTransaction.create({
        data: {
          siteId: t.s1, itemId: item.id, type: 'out', quantity: 1, performedById: fed.userId, externalSource, externalRefType: externalSource ? 'treatment_procedure' : null, externalRefId: externalSource ? refId : null, externalGroupRef: externalSource ? `grp-${refId}` : null,
          notes: `notes ${refId}`, unitId: unit.id, quantityInBaseUnit: 10,
        },
      });
    const own = await mk(integrationSource({ kind: 'NORAMEDI', id: integ.id }), 'OWN');
    const partner = await mk('partner-deadbeef', 'PARTNER-SECRET');
    const native = await mk(null, 'NATIVE');
    const res = await api(fed.token).get('/api/integration/v1/movements');
    expect(res.status).toBe(200);
    const byId = Object.fromEntries((res.body.movements as Array<Record<string, unknown>>).map((m) => [m.movementId as string, m]));
    expect(byId[own.id]).toMatchObject({ external: { source: 'noramedi', refId: 'OWN' }, performedByExternalSubject: 'ext-user' });
    expect(byId[partner.id]).toMatchObject({ external: null, performedByExternalSubject: null });
    expect(byId[native.id]).toMatchObject({ external: null, performedByExternalSubject: null });
    expect(JSON.stringify(res.body)).not.toContain('PARTNER-SECRET');
    // v1.2 feed actor / notes / unit: own-source AND native rows carry the human (this integration's subject of the performer), their
    // notes, unit and base quantity; another integration's row reveals neither its actor nor its notes (unit / quantity are not external).
    expect(byId[own.id]).toMatchObject({ actorExternalSubject: 'ext-user', notes: 'notes OWN', unitId: unit.id, quantityInBaseUnit: 10 });
    expect(byId[native.id]).toMatchObject({ actorExternalSubject: 'ext-user', notes: 'notes NATIVE', unitId: unit.id, quantityInBaseUnit: 10 });
    expect(byId[partner.id]).toMatchObject({ actorExternalSubject: null, notes: null, unitId: unit.id, quantityInBaseUnit: 10 });
    // a NoraStock-only user (no ExternalIdentity of this integration) is never guessed: null, the consumer falls back
    const local = await prisma.user.create({ data: { email: `n-${randomUUID()}@x.test`, name: 'Native only', passwordHash: null } });
    const nativeOnly = await prisma.inventoryTransaction.create({ data: { siteId: t.s1, itemId: item.id, type: 'in', quantity: 2, performedById: local.id, reason: 'purchase', notes: null } });
    const again = await api(fed.token).get('/api/integration/v1/movements');
    const row = (again.body.movements as Array<Record<string, unknown>>).find((m) => m.movementId === nativeOnly.id)!;
    expect(row).toMatchObject({ actorExternalSubject: null, performedByExternalSubject: null, notes: null, unitId: null, quantityInBaseUnit: null });
    expect(JSON.stringify(again.body)).not.toContain(local.id);
  });

  it('outbox fan-out with a siteId only reaches integrations linked to that site', async () => {
    const t = await provisionTenant(integ);
    await prisma.integrationClient.update({ where: { id: integ.id }, data: { webhookUrl: 'http://127.0.0.1:9/hook' } });
    // a second integration of the same tenant, linked ONLY to site 2
    const other = await createIntegration({ webhookUrl: 'http://127.0.0.1:9/other', webhookSecret: 'whsec_x', kind: 'PARTNER' });
    const link = await prisma.integrationTenantLink.create({ data: { integrationId: other.id, externalOrganizationId: 'ext-other', organizationId: t.organizationId } });
    await prisma.integrationSiteLink.create({ data: { integrationId: other.id, tenantLinkId: link.id, externalSiteId: 'o-s2', siteId: t.s2 } });
    const enqueue = (siteId: string | null) =>
      prisma.$transaction((tx) => enqueueOutboxEvent(tx, { organizationId: t.organizationId, siteId, eventType: 'stock.movement.recorded', aggregateType: 'InventoryTransaction', aggregateId: randomUUID(), payload: {} }));
    expect(await enqueue(t.s1)).toBe(1);
    expect(await enqueue(t.s2)).toBe(2);
    expect(await enqueue(null)).toBe(2); // organization-level events keep the tenant-wide fan-out
    const s1Rows = await prisma.outboxEvent.findMany({ where: { siteId: t.s1 } });
    expect(s1Rows.map((r) => r.integrationId)).toEqual([integ.id]);
  });

  it('L9: /movements of a CLOSED organization → 403', async () => {
    const t = await provisionTenant(integ);
    const fed = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER' });
    expect((await api(fed.token).get('/api/integration/v1/movements')).status).toBe(200);
    await prisma.organization.update({ where: { id: t.organizationId }, data: { status: 'CLOSED' } });
    const res = await api(fed.token).get('/api/integration/v1/movements');
    expect(res.status).toBe(403);
  });
});

describe('M3 + L11: native organizations are not rewritten by an integration', () => {
  async function linkNative(kind: string) {
    const i = await createIntegration({ kind });
    const org = await createOrganization({ planCode: 'starter' });
    await prisma.site.create({ data: { organizationId: org.id, name: 'Depo' } });
    const owner = await createMember(org.id, { role: 'OWNER' });
    const code = (await api(owner.token).post(`/api/v1/organizations/${org.id}/integration-link-codes`).send({})).body.code as string;
    const ext = `ext-${randomUUID().slice(0, 6)}`;
    const linked = await provision(i, { externalOrganizationId: ext, organizationName: 'X', sites: [{ externalSiteId: 'k1', name: 'Depo' }], linkCode: code });
    expect(linked.status).toBe(200);
    return { i, org, ext };
  }
  const rows = (organizationId: string) => prisma.organizationEntitlement.findMany({ where: { organizationId } });

  it('asserted entitlements never create/override rows of a natively created organization (NORAMEDI and PARTNER)', async () => {
    const proBefore = null as boolean | null;
    void proBefore;
    for (const kind of ['NORAMEDI', 'PARTNER']) {
      const { i, org, ext } = await linkNative(kind);
      const planPro = await hasFeature(org.id, 'inventory.pro');
      const planProc = await hasFeature(org.id, 'procurement');
      const before = (await rows(org.id)).map((r) => r.featureKey).sort();
      expect((await exchange(i, { org: ext, orgRole: 'OWNER', entitlements: { inventoryPro: false, procurement: false } })).status).toBe(200);
      expect((await rows(org.id)).map((r) => r.featureKey).sort()).toEqual(before);
      expect((await rows(org.id)).filter((r) => r.source === 'INTEGRATION' && !r.enabled)).toEqual([]);
      expect(await hasFeature(org.id, 'inventory.pro')).toBe(planPro);
      expect(await hasFeature(org.id, 'procurement')).toBe(planProc);
    }
  });

  it('a PARTNER integration cannot change entitlements even of a noramedi-provisioned org', async () => {
    const partner = await createIntegration({ kind: 'PARTNER' });
    const t = await provisionTenant(partner);
    const before = await rows(t.organizationId);
    await exchange(partner, { org: t.extOrg, orgRole: 'OWNER', entitlements: { inventoryPro: true } });
    expect(await rows(t.organizationId)).toEqual(before);
    // while the NORAMEDI one keeps owning provisioned orgs
    const t2 = await provisionTenant(integ);
    await exchange(integ, { org: t2.extOrg, orgRole: 'OWNER', entitlements: { inventoryPro: true } });
    expect((await rows(t2.organizationId)).find((r) => r.featureKey === 'inventory.pro')?.enabled).toBe(true);
  });

  it('L11: provision without linkCode cannot add sites to a natively created organization (409)', async () => {
    const { i, org, ext } = await linkNative('NORAMEDI');
    const sitesBefore = await prisma.site.count({ where: { organizationId: org.id } });
    const res = await provision(i, { externalOrganizationId: ext, organizationName: 'X', sites: [{ externalSiteId: 'k1', name: 'Depo' }, { externalSiteId: 'k-new', name: 'Injected' }] });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('NATIVE_ORGANIZATION_REQUIRES_LINK_CODE');
    expect(await prisma.site.count({ where: { organizationId: org.id } })).toBe(sitesBefore);
    // already-linked sites alone remain an idempotent no-op
    expect((await provision(i, { externalOrganizationId: ext, organizationName: 'X', sites: [{ externalSiteId: 'k1', name: 'Depo' }] })).status).toBe(200);
    // an integration-provisioned org may still grow via provision
    const t = await provisionTenant(integ, 'grow');
    const grow = await provision(integ, { externalOrganizationId: 'grow', organizationName: 'Klinik Test', sites: [{ externalSiteId: 's1', name: 'Site 1' }, { externalSiteId: 's3', name: 'Site 3' }] });
    expect(grow.status).toBe(200);
    expect(t.organizationId).toBe(grow.body.organizationId);
  });
});
