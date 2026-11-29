import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { createSite, createTenantWithRoles } from '../../support/factories.js';
import { sha256 } from '../../../src/lib/crypto.js';
import { api } from './_app.js';

describe('api keys', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  async function setup(features: Record<string, boolean> = { 'api.access': true }) {
    const t = await createTenantWithRoles(['OWNER', 'ORG_ADMIN', 'SITE_MANAGER'], { features });
    const site2 = await createSite(t.org.id, 'Second');
    return { ...t, site2, base: `/api/v1/organizations/${t.org.id}/api-keys` };
  }

  it('requires feature api.access (MODULE_NOT_ENTITLED) and OWNER/ORG_ADMIN', async () => {
    const t = await setup({ 'api.access': false });
    const denied = await api(t.members.OWNER.token).post(t.base).send({ name: 'k', role: 'VIEWER' });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('MODULE_NOT_ENTITLED');
    const t2 = await setup();
    expect((await api(t2.members.SITE_MANAGER.token).get(t2.base)).status).toBe(403);
  });

  it('create returns plaintext once; only sha256 stored; list has no secrets; service user created', async () => {
    const t = await setup();
    const res = await api(t.members.OWNER.token).post(t.base).send({ name: 'ERP sync', role: 'WAREHOUSE_STAFF', siteIds: [t.site.id] });
    expect(res.status).toBe(201);
    expect(res.body.key).toMatch(/^nsk_[A-Za-z0-9_-]{40,}$/);
    const row = await prisma.apiKey.findFirstOrThrow();
    expect(row.keyHash).toBe(sha256(res.body.key));
    expect(res.body.key.startsWith(row.prefix)).toBe(true);
    const svc = await prisma.user.findUniqueOrThrow({ where: { id: row.serviceUserId } });
    expect(svc.email).toBe(`apikey-${row.id}@service.norastock.invalid`);
    expect(svc.passwordHash).toBeNull();
    const list = await api(t.members.OWNER.token).get(t.base);
    expect(list.body.items).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain(res.body.key);
    expect(list.body.items[0]).not.toHaveProperty('keyHash');
    expect(await prisma.auditLog.count({ where: { action: 'api_key.created' } })).toBe(1);
    // service users cannot log in with a password
    expect((await api().post('/api/v1/auth/login').send({ email: svc.email, password: 'whatever-123' })).status).toBe(401);
  });

  it('role limits: never OWNER/ORG_ADMIN; siteIds must belong to the org', async () => {
    const t = await setup();
    const other = await createTenantWithRoles(['OWNER']);
    const o = t.members.OWNER.token;
    expect((await api(o).post(t.base).send({ name: 'k', role: 'OWNER' })).body.code).toBe('API_KEY_ROLE_NOT_ALLOWED');
    expect((await api(o).post(t.base).send({ name: 'k', role: 'ORG_ADMIN' })).body.code).toBe('API_KEY_ROLE_NOT_ALLOWED');
    expect((await api(o).post(t.base).send({ name: 'k', role: 'VIEWER', siteIds: [other.site.id] })).body.code).toBe('SITE_NOT_IN_ORGANIZATION');
    expect((await api(o).post(t.base).send({ name: 'k', role: 'VIEWER', expiresAt: '2001-01-01T00:00:00Z' })).body.code).toBe('EXPIRES_IN_PAST');
  });

  it('a key authenticates inventory access, restricted to its sites and role', async () => {
    const t = await setup();
    const { body } = await api(t.members.OWNER.token).post(t.base).send({ name: 'ro', role: 'VIEWER', siteIds: [t.site.id] });
    const key: string = body.key;
    const read = await api(key).get('/api/v1/inventory-probe').query({ siteId: t.site.id });
    expect(read.status).toBe(200);
    expect(read.body.role).toBe('VIEWER');
    expect(read.body.userId).toBe((await prisma.apiKey.findFirstOrThrow()).serviceUserId);
    // other site of the same org: denied
    expect((await api(key).get('/api/v1/inventory-probe').query({ siteId: t.site2.id })).status).toBe(403);
    // role VIEWER lacks inventory.adjust
    const w = await api(key).post('/api/v1/inventory-probe').send({ siteId: t.site.id });
    expect(w.status).toBe(403);
    expect(w.body.code).toBe('INVENTORY_PERMISSION_DENIED');
    // org-level admin routes are refused for keys
    expect((await api(key).get(`/api/v1/organizations/${t.org.id}/members`)).status).toBe(403);
    // lastUsedAt is stamped
    await new Promise((r) => setTimeout(r, 150));
    expect((await prisma.apiKey.findFirstOrThrow()).lastUsedAt).not.toBeNull();
  });

  it('a key cannot reach another tenant', async () => {
    const t = await setup();
    const other = await createTenantWithRoles(['OWNER']);
    const { body } = await api(t.members.OWNER.token).post(t.base).send({ name: 'k', role: 'SITE_MANAGER' });
    expect((await api(body.key).get('/api/v1/inventory-probe').query({ siteId: other.site.id })).status).toBe(403);
    expect((await api(body.key).get(`/api/v1/organizations/${other.org.id}/context`)).status).toBe(403);
    expect((await api(body.key).get(`/api/v1/organizations/${t.org.id}/context`)).status).toBe(200);
  });

  it('revoked and expired keys stop working', async () => {
    const t = await setup();
    const k = await api(t.members.OWNER.token).post(t.base).send({ name: 'k', role: 'VIEWER', siteIds: [t.site.id] });
    expect((await api(k.body.key).get('/api/v1/inventory-probe').query({ siteId: t.site.id })).status).toBe(200);
    expect((await api(t.members.ORG_ADMIN.token).delete(`${t.base}/${k.body.id}`)).status).toBe(204);
    expect((await api(k.body.key).get('/api/v1/inventory-probe').query({ siteId: t.site.id })).status).toBe(401);
    const e = await api(t.members.OWNER.token).post(t.base).send({ name: 'e', role: 'VIEWER', siteIds: [t.site.id] });
    await prisma.apiKey.update({ where: { id: e.body.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await api(e.body.key).get('/api/v1/inventory-probe').query({ siteId: t.site.id })).status).toBe(401);
    const other = await createTenantWithRoles(['OWNER']);
    expect((await api(other.members.OWNER.token).delete(`${t.base}/${e.body.id}`)).status).toBe(403);
  });
});
