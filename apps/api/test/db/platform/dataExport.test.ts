import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { createTenantWithRoles } from '../../support/factories.js';
import { api } from './_app.js';
import { seedTenantData } from './_data.js';

describe('data export', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  async function setup() {
    const a = await createTenantWithRoles(['OWNER', 'ORG_ADMIN', 'SITE_MANAGER']);
    const b = await createTenantWithRoles(['OWNER']);
    await seedTenantData(a.org.id, a.site.id, a.members.OWNER.user.id, 'AAA');
    await seedTenantData(b.org.id, b.site.id, b.members.OWNER.user.id, 'BBB');
    return { a, b, url: `/api/v1/organizations/${a.org.id}/export` };
  }

  it('contains every table of the own tenant, nothing of another tenant, and no credentials', async () => {
    const { a, url } = await setup();
    const res = await api(a.members.OWNER.token).get(url).buffer(true).parse((r, cb) => {
      let d = '';
      r.on('data', (c) => (d += c));
      r.on('end', () => cb(null, d));
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain('attachment');
    const text = res.body as string;
    const bundle = JSON.parse(text);
    expect(bundle).toMatchObject({ format: 'norastock-export', version: 1, includesExternalRefs: false });
    expect(bundle.organization.id).toBe(a.org.id);
    for (const k of ['sites', 'members', 'units', 'locations', 'suppliers', 'items', 'batches', 'movements', 'custodyRecords', 'custodyEvents', 'supplierTransactions', 'purchaseInvoices', 'countSessions', 'kits', 'reservations', 'auditLog']) {
      expect(Array.isArray(bundle[k]), k).toBe(true);
      expect(bundle[k].length, k).toBeGreaterThan(0);
    }
    expect(bundle.purchaseInvoices[0].items).toHaveLength(1);
    expect(bundle.countSessions[0].lines).toHaveLength(1);
    expect(bundle.kits[0].lines).toHaveLength(1);
    expect(text).not.toContain('BBB');
    expect(text).toContain('AAA');
    expect(text).not.toMatch(/passwordHash|refreshTokenHash|keyHash|tokenHash/);
    // external refs excluded by default
    expect(text).not.toContain('AAA-subject-token');
    expect(bundle.custodyEvents[0]).not.toHaveProperty('subjectRef');
    // members: no hashes, no foreign users
    expect(bundle.members).toHaveLength(3);
    expect(bundle.members[0].user).toEqual(expect.objectContaining({ email: expect.any(String) }));
    expect(await prisma.auditLog.count({ where: { organizationId: a.org.id, action: 'organization.exported' } })).toBe(1);
  });

  it('includeExternalRefs=true is OWNER-only', async () => {
    const { a, url } = await setup();
    expect((await api(a.members.ORG_ADMIN.token).get(`${url}?includeExternalRefs=true`)).status).toBe(403);
    const res = await api(a.members.OWNER.token).get(`${url}?includeExternalRefs=true`).buffer(true).parse((r, cb) => {
      let d = '';
      r.on('data', (c) => (d += c));
      r.on('end', () => cb(null, d));
    });
    const bundle = JSON.parse(res.body as string);
    expect(bundle.includesExternalRefs).toBe(true);
    expect(bundle.custodyEvents[0].subjectRef).toBe('AAA-subject-token');
  });

  it('ORG_ADMIN may export (without refs); SITE_MANAGER and other tenants may not', async () => {
    const { a, b, url } = await setup();
    expect((await api(a.members.ORG_ADMIN.token).get(url)).status).toBe(200);
    expect((await api(a.members.SITE_MANAGER.token).get(url)).status).toBe(403);
    expect((await api(b.members.OWNER.token).get(url)).status).toBe(403);
    expect((await api().get(url)).status).toBe(401);
  });
});
