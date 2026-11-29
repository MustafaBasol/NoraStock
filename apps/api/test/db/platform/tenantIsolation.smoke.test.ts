import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { createMember, createOrganization, createSite } from '../../support/factories.js';
import { resolveSiteRole } from '../../../src/tenancy/context.js';

describe('tenancy: site role resolution (foundation smoke)', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  it('denies a member of org A at a site of org B', async () => {
    const a = await createOrganization();
    const b = await createOrganization();
    const siteB = await createSite(b.id);
    const { user } = await createMember(a.id, { role: 'OWNER' });
    const r = await resolveSiteRole({ id: user.id, email: user.email, name: user.name, locale: 'tr', isPlatformAdmin: false, kind: 'session' }, siteB.id);
    expect(r.ok).toBe(false);
  });

  it('per-site role: access only to granted site', async () => {
    const org = await createOrganization();
    const s1 = await createSite(org.id);
    const s2 = await createSite(org.id);
    const { user } = await createMember(org.id, { role: 'WAREHOUSE_STAFF', sites: [{ siteId: s1.id }] });
    const principal = { id: user.id, email: user.email, name: user.name, locale: 'tr', isPlatformAdmin: false, kind: 'session' as const };
    expect((await resolveSiteRole(principal, s1.id)).ok).toBe(true);
    expect((await resolveSiteRole(principal, s2.id)).ok).toBe(false);
  });

  it('DB trigger rejects cross-tenant SiteAccess and ledger UPDATE', async () => {
    const a = await createOrganization();
    const b = await createOrganization();
    const siteB = await createSite(b.id);
    const { user, membership } = await createMember(a.id, { role: 'VIEWER' });
    await expect(
      prisma.siteAccess.create({ data: { membershipId: membership.id, organizationId: a.id, siteId: siteB.id, userId: user.id, role: 'VIEWER' } }),
    ).rejects.toThrow();
    await prisma.auditLog.create({ data: { action: 'test' } });
    await expect(prisma.auditLog.updateMany({ data: { action: 'tampered' } })).rejects.toThrow(/NS_APPEND_ONLY/);
  });
});
