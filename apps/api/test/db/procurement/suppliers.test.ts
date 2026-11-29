import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma, resetDatabase } from '../../support/db.js';
import { createMember, createOrganization, createSite, createTenantWithRoles } from '../../support/factories.js';
import { api } from '../../support/http.js';
import { createSupplier } from './_fixtures.js';

const ALL_ROLES = ['OWNER', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF', 'FINANCE', 'FRONT_DESK', 'VIEWER'] as const;

describe('suppliers (procurement)', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  it('CRUD: create, list, detail, update, deactivate (no DELETE route) — audited, scoped to the resolved site', async () => {
    const { site, members } = await createTenantWithRoles([...ALL_ROLES]);
    const mgr = api(members.SITE_MANAGER.token);

    const created = await mgr.post('/api/v1/suppliers').query({ siteId: site.id }).send({ name: '  Acme Dental  ', paymentTermDays: 30, taxNumber: '123' });
    expect(created.status).toBe(201);
    expect(created.body.name).toBe('Acme Dental');
    expect(created.body.siteId).toBe(site.id);

    const list = await mgr.get('/api/v1/suppliers').query({ siteId: site.id });
    expect(list.status).toBe(200);
    expect(list.headers['x-total-count']).toBe('1');
    expect(list.body.map((s: { id: string }) => s.id)).toEqual([created.body.id]);

    const detail = await mgr.get(`/api/v1/suppliers/${created.body.id}`).query({ siteId: site.id });
    expect(detail.status).toBe(200);

    const updated = await mgr.put(`/api/v1/suppliers/${created.body.id}`).query({ siteId: site.id }).send({ contactName: 'Zeynep', isActive: false });
    expect(updated.status).toBe(200);
    expect(updated.body.contactName).toBe('Zeynep');
    expect(updated.body.isActive).toBe(false);

    // inactive suppliers are hidden by default but still listable explicitly (never deleted)
    expect((await mgr.get('/api/v1/suppliers').query({ siteId: site.id })).body).toHaveLength(0);
    expect((await mgr.get('/api/v1/suppliers').query({ siteId: site.id, isActive: 'false' })).body).toHaveLength(1);
    expect((await mgr.delete(`/api/v1/suppliers/${created.body.id}`).query({ siteId: site.id })).status).toBe(404);

    const audit = await prisma.auditLog.findMany({ where: { entityType: 'supplier', entityId: created.body.id }, orderBy: { createdAt: 'asc' } });
    expect(audit.map((a) => a.action)).toEqual(['supplier.create', 'supplier.update']);
    expect(audit[0]!.siteId).toBe(site.id);
    expect(audit[0]!.actorUserId).toBe(members.SITE_MANAGER.user.id);
  });

  it('validation + duplicate name → stable codes', async () => {
    const { site, members } = await createTenantWithRoles(['SITE_MANAGER']);
    const mgr = api(members.SITE_MANAGER.token);
    const q = { siteId: site.id };
    expect((await mgr.post('/api/v1/suppliers').query(q).send({ name: '   ' })).body.code).toBe('SUPPLIER_NAME_REQUIRED');
    expect((await mgr.post('/api/v1/suppliers').query(q).send({ name: 'X', paymentTermDays: -1 })).body.code).toBe('SUPPLIER_PAYMENT_TERM_INVALID');
    expect((await mgr.post('/api/v1/suppliers').query(q).send({ name: 'Dup' })).status).toBe(201);
    const dup = await mgr.post('/api/v1/suppliers').query(q).send({ name: 'Dup' });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('SUPPLIER_NAME_DUPLICATE');
  });

  it('permission boundaries: only supplier.manage roles write; reads need inventory.read; the ledger needs cost.read', async () => {
    const { site, members } = await createTenantWithRoles([...ALL_ROLES]);
    const supplier = await createSupplier(site);
    const q = { siteId: site.id };

    for (const role of ['WAREHOUSE_STAFF', 'FINANCE', 'FRONT_DESK', 'VIEWER'] as const) {
      const r = await api(members[role].token).post('/api/v1/suppliers').query(q).send({ name: `n-${role}` });
      expect(r.status, role).toBe(403);
      expect(r.body.code, role).toBe('INVENTORY_PERMISSION_DENIED');
      const u = await api(members[role].token).put(`/api/v1/suppliers/${supplier.id}`).query(q).send({ notes: 'x' });
      expect(u.status, role).toBe(403);
    }
    for (const role of ['OWNER', 'SITE_MANAGER', 'WAREHOUSE_MANAGER'] as const) {
      const r = await api(members[role].token).post('/api/v1/suppliers').query(q).send({ name: `n-${role}` });
      expect(r.status, role).toBe(201);
    }

    // every role holds inventory.read
    for (const role of ALL_ROLES) {
      expect((await api(members[role].token).get('/api/v1/suppliers').query(q)).status, role).toBe(200);
    }
    // cost visibility: ledger exposes amounts
    for (const role of ['OWNER', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'FINANCE'] as const) {
      expect((await api(members[role].token).get(`/api/v1/suppliers/${supplier.id}/ledger`).query(q)).status, role).toBe(200);
    }
    for (const role of ['WAREHOUSE_STAFF', 'FRONT_DESK', 'VIEWER'] as const) {
      const r = await api(members[role].token).get(`/api/v1/suppliers/${supplier.id}/ledger`).query(q);
      expect(r.status, role).toBe(403);
      expect(r.body.code, role).toBe('INVENTORY_PERMISSION_DENIED');
    }
  });

  it('cross-site / cross-tenant: a supplier of another site or organization is never visible, writable or listed', async () => {
    const orgA = await createOrganization();
    const siteA1 = await createSite(orgA.id);
    const siteA2 = await createSite(orgA.id);
    const owner = await createMember(orgA.id, { role: 'OWNER' });
    const siteManagerA1 = await createMember(orgA.id, { role: 'SITE_MANAGER', sites: [{ siteId: siteA1.id }] });
    const orgB = await createOrganization();
    const siteB = await createSite(orgB.id);
    const supA2 = await createSupplier(siteA2, { name: 'Only A2' });
    const supB = await createSupplier(siteB, { name: 'Only B' });

    // org owner reaches A2 explicitly, but a supplier id from A2 is invisible through A1 (same org, other site)
    const viaA1 = await api(owner.token).get(`/api/v1/suppliers/${supA2.id}`).query({ siteId: siteA1.id });
    expect(viaA1.status).toBe(404);
    expect((await api(owner.token).put(`/api/v1/suppliers/${supA2.id}`).query({ siteId: siteA1.id }).send({ notes: 'x' })).status).toBe(404);
    expect((await api(owner.token).get(`/api/v1/suppliers/${supA2.id}/ledger`).query({ siteId: siteA1.id })).status).toBe(404);
    expect((await api(owner.token).get('/api/v1/suppliers').query({ siteId: siteA1.id })).body).toHaveLength(0);
    // another organization's id is not reachable at all
    expect((await api(owner.token).get(`/api/v1/suppliers/${supB.id}`).query({ siteId: siteA1.id })).status).toBe(404);
    const foreignSite = await api(owner.token).get('/api/v1/suppliers').query({ siteId: siteB.id });
    expect(foreignSite.status).toBe(403);
    // a site-scoped member cannot name a site they were not granted
    const noAccess = await api(siteManagerA1.token).get('/api/v1/suppliers').query({ siteId: siteA2.id });
    expect(noAccess.status).toBe(403);
    // same name is allowed on a different site (unique per site)
    expect((await api(owner.token).post('/api/v1/suppliers').query({ siteId: siteA1.id }).send({ name: 'Only A2' })).status).toBe(201);
  });

  it('feature not entitled → 403 MODULE_NOT_ENTITLED; no site selected → 400', async () => {
    const off = await createTenantWithRoles(['OWNER'], { features: { procurement: false } });
    const r = await api(off.members.OWNER.token).get('/api/v1/suppliers').query({ siteId: off.site.id });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('MODULE_NOT_ENTITLED');
    expect(r.body.moduleKey).toBe('procurement');

    const org = await createOrganization();
    await createSite(org.id);
    await createSite(org.id);
    const owner = await createMember(org.id, { role: 'OWNER' });
    const two = await api(owner.token).get('/api/v1/suppliers');
    expect(two.status).toBe(400);
    expect(two.body.code).toBe('SITE_SELECTION_REQUIRED');
  });
});
