import { generateKeyPairSync } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { createMember, createOrganization, createTenantWithRoles } from '../../support/factories.js';
import { decryptSecret } from '../../../src/lib/crypto.js';
import { api } from './_app.js';

describe('platform admin', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  async function admin() {
    const org = await createOrganization({ name: 'Platform Ops' });
    const m = await createMember(org.id, { role: 'OWNER' });
    await prisma.user.update({ where: { id: m.user.id }, data: { isPlatformAdmin: true } });
    return m.token;
  }

  it('requires the isPlatformAdmin flag: a normal OWNER gets 403, anonymous 401', async () => {
    const t = await createTenantWithRoles(['OWNER']);
    const r = await api(t.members.OWNER.token).get('/api/v1/platform/organizations');
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('PLATFORM_ADMIN_REQUIRED');
    expect((await api(t.members.OWNER.token).patch(`/api/v1/platform/organizations/${t.org.id}/status`).send({ status: 'SUSPENDED' })).status).toBe(403);
    expect((await api().get('/api/v1/platform/organizations')).status).toBe(401);
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: t.org.id } })).status).toBe('ACTIVE');
  });

  it('lists organizations with search and counts', async () => {
    const a = await admin();
    const t = await createTenantWithRoles(['OWNER', 'VIEWER'], { name: 'Findable Clinic' });
    await createOrganization({ name: 'Other Shop' });
    const r = await api(a).get('/api/v1/platform/organizations?search=findable');
    expect(r.status).toBe(200);
    expect(r.body.items).toHaveLength(1);
    expect(r.body.items[0]).toMatchObject({ id: t.org.id, counts: { sites: 1, members: 2 } });
    expect((await api(a).get('/api/v1/platform/organizations')).body.items.length).toBe(3);
  });

  it('suspend / reactivate sets suspendedAt, gates writes (423) and is audited as PLATFORM_ADMIN', async () => {
    const a = await admin();
    const t = await createTenantWithRoles(['OWNER']);
    const s = await api(a).patch(`/api/v1/platform/organizations/${t.org.id}/status`).send({ status: 'SUSPENDED', reason: 'unpaid' });
    expect(s.status).toBe(200);
    expect(s.body.suspendedAt).not.toBeNull();
    expect((await api(t.members.OWNER.token).post(`/api/v1/organizations/${t.org.id}/sites`).send({ name: 'x' })).status).toBe(423);
    expect((await api(t.members.OWNER.token).get(`/api/v1/organizations/${t.org.id}/context`)).status).toBe(200);
    const back = await api(a).patch(`/api/v1/platform/organizations/${t.org.id}/status`).send({ status: 'ACTIVE' });
    expect(back.body.suspendedAt).toBeNull();
    expect((await api(t.members.OWNER.token).post(`/api/v1/organizations/${t.org.id}/sites`).send({ name: 'x' })).status).toBe(201);
    expect(await prisma.auditLog.count({ where: { organizationId: t.org.id, actorType: 'PLATFORM_ADMIN' } })).toBe(2);
    expect((await api(a).patch(`/api/v1/platform/organizations/${t.org.id}/status`).send({ status: 'CLOSED' })).status).toBe(400);
  });

  it('subscription and manual entitlements change resolved features', async () => {
    const a = await admin();
    const t = await createTenantWithRoles(['OWNER'], { planCode: 'starter' });
    const url = `/api/v1/platform/organizations/${t.org.id}`;
    const ctx = () => api(t.members.OWNER.token).get(`/api/v1/organizations/${t.org.id}/context`).then((r) => r.body.features);
    expect((await ctx())['api.access']).toBe(false);
    expect((await api(a).put(`${url}/subscription`).send({ planCode: 'professional', status: 'ACTIVE' })).status).toBe(200);
    expect((await ctx())['api.access']).toBe(true);
    expect((await api(a).put(`${url}/subscription`).send({ planCode: 'nope', status: 'ACTIVE' })).body.code).toBe('UNKNOWN_PLAN');
    const e = await api(a).put(`${url}/entitlements/api.access`).send({ enabled: false, limitValue: 3 });
    expect(e.body).toMatchObject({ enabled: false, limitValue: 3, source: 'MANUAL' });
    expect((await ctx())['api.access']).toBe(false);
    expect((await api(a).put(`${url}/entitlements/bogus`).send({ enabled: true })).body.code).toBe('UNKNOWN_FEATURE');
    expect((await api(a).put(`/api/v1/platform/organizations/00000000-0000-0000-0000-000000000000/subscription`).send({ planCode: 'trial', status: 'TRIALING' })).status).toBe(404);
  });

  it('integration clients: create returns the webhook secret once (stored encrypted), keys validated, retire, disable', async () => {
    const a = await admin();
    const created = await api(a).post('/api/v1/platform/integrations').send({ kind: 'NORAMEDI', name: 'NoraMedi prod', issuer: 'https://noramedi.example', webhookUrl: 'https://noramedi.example/hooks/stock', scopes: ['stock.read'] });
    expect(created.status).toBe(201);
    expect(created.body.webhookSecret).toMatch(/^whsec_/);
    const row = await prisma.integrationClient.findUniqueOrThrow({ where: { id: created.body.id } });
    expect(row.webhookSecretEnc).not.toContain(created.body.webhookSecret);
    expect(decryptSecret(row.webhookSecretEnc!)).toBe(created.body.webhookSecret);
    const list = await api(a).get('/api/v1/platform/integrations');
    expect(JSON.stringify(list.body)).not.toContain(created.body.webhookSecret);
    expect(JSON.stringify(list.body)).not.toContain('webhookSecretEnc');
    expect((await api(a).post('/api/v1/platform/integrations').send({ kind: 'PARTNER', name: 'dup', issuer: 'https://noramedi.example' })).status).toBe(409);
    expect((await api(a).post('/api/v1/platform/integrations').send({ kind: 'PARTNER', name: 'x', issuer: 'https://p.example', webhookUrl: 'http://insecure.example' })).status).toBe(201);

    const base = `/api/v1/platform/integrations/${created.body.id}`;
    const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect((await api(a).post(`${base}/keys`).send({ kid: 'k1', publicKeyPem: ec })).status).toBe(201);
    expect((await api(a).post(`${base}/keys`).send({ kid: 'k1', publicKeyPem: ec })).status).toBe(409);
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect((await api(a).post(`${base}/keys`).send({ kid: 'k2', publicKeyPem: rsa })).status).toBe(201);
    const weakRsa = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect((await api(a).post(`${base}/keys`).send({ kid: 'k3', publicKeyPem: weakRsa })).body.code).toBe('INVALID_PUBLIC_KEY');
    const p384 = generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect((await api(a).post(`${base}/keys`).send({ kid: 'k4', publicKeyPem: p384 })).body.code).toBe('INVALID_PUBLIC_KEY');
    expect((await api(a).post(`${base}/keys`).send({ kid: 'k5', publicKeyPem: 'not a pem at all, definitely not a pem at all really' })).body.code).toBe('INVALID_PUBLIC_KEY');
    expect((await api(a).post(`${base}/keys/k1/retire`)).body.status).toBe('RETIRED');
    expect((await api(a).post(`${base}/keys/zzz/retire`)).status).toBe(404);
    const rot = await api(a).post(`${base}/webhook-secret/rotate`);
    expect(rot.status).toBe(200);
    expect(rot.body.webhookSecret).toMatch(/^whsec_/);
    expect(rot.body.webhookSecret).not.toBe(created.body.webhookSecret);
    const rotated = await prisma.integrationClient.findUniqueOrThrow({ where: { id: created.body.id } });
    expect(decryptSecret(rotated.webhookSecretEnc!)).toBe(rot.body.webhookSecret);
    expect(JSON.stringify((await api(a).get('/api/v1/platform/integrations')).body)).not.toContain(rot.body.webhookSecret);
    expect((await api(a).post(`/api/v1/platform/integrations/00000000-0000-0000-0000-000000000000/webhook-secret/rotate`)).status).toBe(404);
    const dis = await api(a).patch(base).send({ status: 'DISABLED' });
    expect(dis.body.status).toBe('DISABLED');
    expect((await prisma.integrationClient.findUniqueOrThrow({ where: { id: created.body.id } })).disabledAt).not.toBeNull();
    expect(await prisma.auditLog.count({ where: { actorType: 'PLATFORM_ADMIN', action: { startsWith: 'platform.integration' } } })).toBeGreaterThanOrEqual(5);
  });
});

describe('webhook URL registration policy (SSRF)', () => {
  beforeEach(resetDatabase);
  async function admin() {
    const org = await createOrganization({ name: 'Platform Ops' });
    const m = await createMember(org.id, { role: 'OWNER' });
    await prisma.user.update({ where: { id: m.user.id }, data: { isPlatformAdmin: true } });
    return m.token;
  }
  it.each([
    ['https://169.254.169.254/latest', 'WEBHOOK_URL_BLOCKED'],
    ['https://127.0.0.1/hook', 'WEBHOOK_URL_BLOCKED'],
    ['https://0x7f.1/hook', 'WEBHOOK_URL_BLOCKED'],
    ['https://[::1]/hook', 'WEBHOOK_URL_BLOCKED'],
    ['https://u:p@example.com/hook', 'WEBHOOK_URL_BLOCKED'],
    ['ftp://example.com/hook', 'WEBHOOK_URL_BLOCKED'],
    ['https://example.com:8443/hook', 'WEBHOOK_URL_BLOCKED'],
    ['https://example.com/hook#frag', 'WEBHOOK_URL_BLOCKED'],
    ['not a url', 'WEBHOOK_URL_INVALID'],
  ])('rejects %s with %s on create and patch', async (webhookUrl, code) => {
    const a = await admin();
    const r = await api(a).post('/api/v1/platform/integrations').send({ kind: 'PARTNER', name: 'ssrf', issuer: `https://ssrf-${Math.random()}.example`, webhookUrl });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe(code);
    const ok = await api(a).post('/api/v1/platform/integrations').send({ kind: 'PARTNER', name: 'ssrf-ok', issuer: `https://ssrf-ok-${Math.random()}.example` });
    expect(ok.status).toBe(201);
    const p = await api(a).patch(`/api/v1/platform/integrations/${ok.body.id}`).send({ webhookUrl });
    expect(p.status).toBe(400);
    expect(p.body.code).toBe(code);
  });
});
