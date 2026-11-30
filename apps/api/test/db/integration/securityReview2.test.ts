/**
 * Independent security review 2 (NORASTOCK-002), integration side: M2 (export ref gate), M3 (movement feed), L5 (assertion
 * endpoint abuse), L6 (SERVICE access opt-in + explicit scopes), L8 (assertion kid / retired key).
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { createMember, createOrganization, createSessionToken } from '../../support/factories.js';
import { __resetIntegrationRateLimiter } from '../../../src/integration/integrationRoutes.js';
import { config } from '../../../src/config.js';
import {
  createIntegration,
  createItem,
  exchangeService,
  federatedToken,
  mintProvision,
  mintService,
  mintUser,
  provision,
  provisionTenant,
  serviceToken,
  type TestIntegration,
} from './helpers.js';

let integ: TestIntegration;
let t: Awaited<ReturnType<typeof provisionTenant>>;

beforeEach(async () => {
  await resetDatabase();
  __resetIntegrationRateLimiter();
  integ = await createIntegration();
  t = await provisionTenant(integ);
});
afterAll(() => prisma.$disconnect());

const consumeBody = (itemId: string, over: Record<string, unknown> = {}) => ({
  siteRef: 's1',
  idempotencyKey: `k-${randomUUID()}`,
  external: { source: 'noramedi', refType: 'treatment_procedure', refId: 'PROC-SECRET-123', groupRef: 'CASE-SECRET-9', serviceRef: 'SVC-1' },
  lines: [{ itemId, quantity: 1 }],
  reason: 'treatment',
  notes: 'case PROC-SECRET-123',
  ...over,
});

describe('M2: data export gates every external reference of integration-written rows', () => {
  async function exportJson(token: string, orgId: string, qs = '') {
    const ex = await api(token).get(`/api/v1/organizations/${orgId}/export${qs}`);
    expect(ex.status).toBe(200);
    return JSON.parse(ex.text) as { movements: Array<Record<string, unknown>>; auditLog: Array<{ action: string; metadata: Record<string, unknown> | null }> };
  }

  it('ORG_ADMIN default export: no referenceType/Id, externalActorRef, externalSource, notes or service attribution; native rows untouched', async () => {
    const s = await serviceToken(integ, { org: t.extOrg, act: 'noramedi-user-PII-REF-7' });
    const item = await createItem(t.s1, t.organizationId);
    const c = await api(s.token).post('/api/integration/v1/consume').send(consumeBody(item.id));
    expect(c.status).toBe(200);
    // a native (non-integration) ledger row keeps its own reference columns and notes
    const nativeUser = await prisma.user.create({ data: { email: `n-${randomUUID()}@x.test`, name: 'n', passwordHash: null } });
    await prisma.inventoryTransaction.create({
      data: { siteId: t.s1, itemId: item.id, type: 'in', quantity: 1, reason: 'purchase', performedById: nativeUser.id, referenceType: 'purchase_invoice', referenceId: 'INV-1', notes: 'native note', quantityInBaseUnit: 1, idempotencyKey: `n-${randomUUID()}` },
    });
    const admin = await createMember(t.organizationId, { role: 'ORG_ADMIN' });
    const doc = await exportJson(admin.token, t.organizationId);
    const text = JSON.stringify(doc);
    for (const secret of ['PROC-SECRET-123', 'CASE-SECRET-9', 'noramedi-user-PII-REF-7', 'SVC-1']) expect(text).not.toContain(secret);
    const integrationRow = doc.movements.find((m) => m.type === 'out')!;
    for (const f of ['referenceType', 'referenceId', 'externalActorRef', 'externalSource', 'externalRefType', 'externalRefId', 'externalGroupRef', 'externalServiceRef', 'idempotencyKey']) {
      expect(integrationRow).not.toHaveProperty(f);
    }
    expect(integrationRow.notes).toBeNull();
    const nativeRow = doc.movements.find((m) => m.type === 'in')!;
    expect(nativeRow.referenceType).toBe('purchase_invoice');
    expect(nativeRow.referenceId).toBe('INV-1');
    expect(nativeRow.notes).toBe('native note');
    const consumed = doc.auditLog.filter((a) => a.action === 'stock.consumed');
    expect(consumed.length).toBeGreaterThan(0);
    for (const a of consumed) {
      expect(a.metadata).not.toHaveProperty('onBehalfOf');
      expect(a.metadata).not.toHaveProperty('service');
      expect(a.metadata).not.toHaveProperty('refType');
      expect(a.metadata).toHaveProperty('movements', 1);
    }
  });

  it('OWNER with includeExternalRefs=true gets everything; an ORG_ADMIN asking for it is refused', async () => {
    const s = await serviceToken(integ, { org: t.extOrg, act: 'noramedi-user-PII-REF-7' });
    const item = await createItem(t.s1, t.organizationId);
    expect((await api(s.token).post('/api/integration/v1/consume').send(consumeBody(item.id))).status).toBe(200);
    const admin = await createMember(t.organizationId, { role: 'ORG_ADMIN' });
    const owner = await createMember(t.organizationId, { role: 'OWNER' });
    expect((await api(admin.token).get(`/api/v1/organizations/${t.organizationId}/export?includeExternalRefs=true`)).status).toBe(403);
    const doc = await exportJson(owner.token, t.organizationId, '?includeExternalRefs=true');
    const row = doc.movements.find((m) => m.type === 'out')!;
    expect(row.referenceId).toBe('PROC-SECRET-123');
    expect(row.externalSource).toBe('noramedi');
    expect(row.externalActorRef).toBe('noramedi-user-PII-REF-7');
    const consumed = doc.auditLog.find((a) => a.action === 'stock.consumed')!;
    expect(consumed.metadata).toHaveProperty('onBehalfOf', 'noramedi-user-PII-REF-7');
  });
});

describe('M3: /movements never reflects another integration\'s external context', () => {
  it('foreign-source rows lose referenceType/referenceId/reason; own-source and native rows keep theirs', async () => {
    const s = await serviceToken(integ, { org: t.extOrg, scopes: ['stock.consume', 'stock.read'] });
    const item = await createItem(t.s1, t.organizationId, { unitCost: 77 });
    const other = await prisma.user.create({ data: { email: `o-${randomUUID()}@x.test`, name: 'o', passwordHash: null } });
    const base = { siteId: t.s1, itemId: item.id, type: 'out', quantity: 1, unitCost: 77, performedById: other.id, quantityInBaseUnit: 1 };
    await prisma.inventoryTransaction.create({
      data: { ...base, reason: 'OTHER-PRODUCT-REASON', referenceType: 'treatment_procedure', referenceId: 'OTHER-PRODUCT-SECRET-REF', externalSource: 'partner-abcd1234', externalRefType: 'treatment_procedure', externalRefId: 'OTHER-PRODUCT-SECRET-REF', externalActorRef: 'other-actor', notes: 'n', idempotencyKey: 'x1' },
    });
    await prisma.inventoryTransaction.create({ data: { ...base, type: 'in', reason: 'purchase', referenceType: 'purchase_invoice', referenceId: 'INV-9', idempotencyKey: 'x2' } });
    expect((await api(s.token).post('/api/integration/v1/consume').send(consumeBody(item.id))).status).toBe(200);

    const feed = await api(s.token).get('/api/integration/v1/movements');
    expect(feed.status).toBe(200);
    expect(JSON.stringify(feed.body)).not.toMatch(/OTHER-PRODUCT|other-actor|partner-abcd1234/);
    const byRef = (id: string | null) => feed.body.movements.filter((m: { referenceId: string | null }) => m.referenceId === id);
    const foreign = feed.body.movements.find((m: { quantity: number; type: string; referenceId: unknown; reason: unknown }) => m.type === 'out' && m.referenceId === null && m.reason === null);
    expect(foreign).toBeTruthy();
    expect(foreign.referenceType).toBeNull();
    expect(foreign.external).toBeNull();
    expect(foreign.notes).toBeNull(); // v1.2 notes: never another integration's text
    expect(foreign.actorExternalSubject).toBeNull();
    expect(byRef('INV-9')).toHaveLength(1); // native row keeps its non-external reference
    expect(byRef('PROC-SECRET-123')).toHaveLength(1); // own-source row keeps its reference
    expect(byRef('PROC-SECRET-123')[0].reason).toBe('treatment');
  });

  it('/batches and /items expose no external references at all (checked field set)', async () => {
    const s = await serviceToken(integ, { org: t.extOrg, scopes: ['stock.read'] });
    const item = await createItem(t.s1, t.organizationId);
    const batch = await prisma.inventoryBatch.create({ data: { siteId: t.s1, itemId: item.id, lotNo: 'L1', quantity: 5 } as never });
    const items = await api(s.token).get('/api/integration/v1/items?siteRef=s1');
    const batches = await api(s.token).get(`/api/integration/v1/batches?ids=${batch.id}`);
    expect(items.status).toBe(200);
    expect(batches.status).toBe(200);
    // `(?<!f)actor`: still rejects any actor key (actor, actorRef, externalActorRef, ...); only the structural v1.3.0 field
    // `conversionFactor` (a unit conversion ratio, not an actor) contains the letters "actor" and is excluded from the match.
    for (const key of Object.keys(items.body.items[0])) expect(key).not.toMatch(/external|reference|(?<!f)actor|notes/i);
    expect(Object.keys(items.body.items[0])).not.toContain('supplier');
    for (const key of Object.keys(batches.body.batches[0])) expect(key).not.toMatch(/external(?!SiteId)|reference|actor|notes/i);
  });
});

describe('L5: unauthenticated assertion endpoints', () => {
  const rejectedAudit = () => prisma.auditLog.count({ where: { action: { endsWith: '.rejected' } } });

  it('garbage / unknown-issuer assertions write NO audit rows; a known issuer\'s bad signature does (attributed)', async () => {
    for (let i = 0; i < 5; i++) {
      expect((await api().post('/api/integration/v1/token').send({ assertion: `garbage.${'x'.repeat(40)}.${i}` })).status).toBe(401);
    }
    const forged = mintUser(createForeign(), { org: 'o' });
    expect((await api().post('/api/integration/v1/token').send({ assertion: forged })).status).toBe(401);
    expect(await rejectedAudit()).toBe(0);

    // known issuer, signed by a key it does not own
    const other = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const bad = mintUser(integ, { org: t.extOrg }, { key: other.privateKey });
    expect((await api().post('/api/integration/v1/token').send({ assertion: bad })).status).toBe(401);
    expect((await api().post('/api/integration/v1/provision').set('Authorization', `Assertion ${bad}`).send({ externalOrganizationId: 'x', organizationName: 'x', sites: [{ externalSiteId: 's', name: 's' }] })).status).toBe(401);
    const rows = await prisma.auditLog.findMany({ where: { action: { endsWith: '.rejected' } } });
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.integrationId === integ.id)).toBe(true);
  });

  it('per-IP budget of REJECTED calls: further calls get 429 + Retry-After before any work; accepted calls never count', async () => {
    const budget = config.INTEGRATION_RATE_PER_IP_MINUTE;
    // steady legitimate traffic does not eat the budget
    for (let i = 0; i < 5; i++) expect((await provision(integ, { externalOrganizationId: t.extOrg, organizationName: 'Klinik Test', sites: [{ externalSiteId: 's1', name: 'Site 1' }] })).status).toBe(200);
    let blockedAt = -1;
    for (let i = 0; i < budget + 5; i++) {
      const r = await api().post('/api/integration/v1/token').send({ assertion: `garbage.${'y'.repeat(40)}.${i}` });
      if (r.status === 429) {
        blockedAt = i;
        expect(r.body.code).toBe('RATE_LIMITED');
        expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
        break;
      }
      expect(r.status).toBe(401);
    }
    expect(blockedAt).toBeGreaterThanOrEqual(budget - 1);
    expect(blockedAt).toBeLessThanOrEqual(budget + 2);
    // every assertion endpoint shares the block
    for (const path of ['/api/integration/v1/events', '/api/integration/v1/launch', '/api/integration/v1/provision']) {
      expect((await api().post(path).set('Authorization', `Assertion ${mintProvision(integ)}`).send({})).status).toBe(429);
    }
    __resetIntegrationRateLimiter();
    expect((await provision(integ, { externalOrganizationId: t.extOrg, organizationName: 'Klinik Test', sites: [{ externalSiteId: 's1', name: 'Site 1' }] })).status).toBe(200);
  });

  function createForeign(): TestIntegration {
    const kp = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    return { id: 'x', issuer: `https://unknown.test/${randomUUID()}`, kid: 'k9', privateKey: kp.privateKey, publicPem: '', alg: 'ES256' };
  }
});

describe('L6: SERVICE access is opt-in; client scopes are an explicit allowlist', () => {
  async function partner() {
    const p = await createIntegration({ kind: 'PARTNER' });
    const pt = await provisionTenant(p);
    return { p, pt };
  }

  it('a NORAMEDI link is service-enabled explicitly at provisioning and at link-code redemption', async () => {
    const link = await prisma.integrationTenantLink.findFirstOrThrow({ where: { integrationId: integ.id } });
    expect(link.serviceAccessEnabled).toBe(true);
    // link-code flow (existing native organization)
    const org = await createOrganization();
    const owner = await createMember(org.id, { role: 'OWNER' });
    const code = await api(owner.token).post(`/api/v1/organizations/${org.id}/integration-link-codes`).send({});
    expect(code.status).toBe(201);
    const res = await provision(integ, { externalOrganizationId: 'ext-linked', organizationName: 'Linked', sites: [{ externalSiteId: 'ls1', name: 'Main' }], linkCode: code.body.code });
    expect(res.status).toBe(200); // linking an existing organization is not a creation
    const l2 = await prisma.integrationTenantLink.findFirstOrThrow({ where: { integrationId: integ.id, organizationId: org.id } });
    expect(l2.serviceAccessEnabled).toBe(true);
  });

  it('a PARTNER link starts with service access OFF: exchange is refused until the organization owner enables it', async () => {
    const { p, pt } = await partner();
    await prisma.integrationClient.update({ where: { id: p.id }, data: { scopes: ['stock.read'] } });
    const link = await prisma.integrationTenantLink.findFirstOrThrow({ where: { integrationId: p.id } });
    expect(link.serviceAccessEnabled).toBe(false);
    const denied = await exchangeService(p, { org: pt.extOrg });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('SERVICE_ACCESS_DISABLED');

    const owner = await createMember(pt.organizationId, { role: 'OWNER' });
    const on = await api(owner.token).post(`/api/v1/organizations/${pt.organizationId}/integrations/${p.id}/service-access`).send({ enabled: true });
    expect(on.status).toBe(200);
    const ok = await exchangeService(p, { org: pt.extOrg });
    expect(ok.status).toBe(200);
    // granted = requested ∩ client allowlist
    expect(ok.body.scopes).toEqual(['stock.read']);
  });

  it('empty client.scopes grants NO service scope to a partner (even with service access enabled)', async () => {
    const { p, pt } = await partner();
    await prisma.integrationTenantLink.updateMany({ where: { integrationId: p.id }, data: { serviceAccessEnabled: true } });
    const res = await exchangeService(p, { org: pt.extOrg });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SERVICE_SCOPE_DENIED');
  });

  it('legacy: a NORAMEDI client with empty scopes keeps working (deprecated first-party exception)', async () => {
    const s = await exchangeService(integ, { org: t.extOrg });
    expect(s.status).toBe(200);
    expect(s.body.scopes.length).toBeGreaterThan(0);
  });

  it('the column default is false', async () => {
    const org = await createOrganization();
    const link = await prisma.integrationTenantLink.create({ data: { integrationId: integ.id, externalOrganizationId: 'ext-default', organizationId: org.id } });
    expect(link.serviceAccessEnabled).toBe(false);
  });

  it('migration backfill: only ACTIVE NORAMEDI links keep service access; an owner-disabled link stays disabled', async () => {
    const sql = readFileSync(resolve(__dirname, '../../../prisma/migrations/20261209100000_security_review_2/migration.sql'), 'utf8');
    const update = /UPDATE "IntegrationTenantLink"[\s\S]*?;\n/.exec(sql)![0];
    const partnerInteg = await createIntegration({ kind: 'PARTNER' });
    const mk = async (integrationId: string, status: string, enabled: boolean) => {
      const org = await createOrganization();
      return prisma.integrationTenantLink.create({ data: { integrationId, externalOrganizationId: `b-${randomUUID()}`, organizationId: org.id, status, serviceAccessEnabled: enabled } });
    };
    const nmActive = await mk(integ.id, 'ACTIVE', true);
    const nmSuspended = await mk(integ.id, 'SUSPENDED', true);
    const nmOwnerOff = await mk(integ.id, 'ACTIVE', false);
    const partnerActive = await mk(partnerInteg.id, 'ACTIVE', true);
    await prisma.$executeRawUnsafe(update);
    const get = async (id: string) => (await prisma.integrationTenantLink.findUniqueOrThrow({ where: { id } })).serviceAccessEnabled;
    expect(await get(nmActive.id)).toBe(true);
    expect(await get(nmSuspended.id)).toBe(false);
    expect(await get(nmOwnerOff.id)).toBe(false);
    expect(await get(partnerActive.id)).toBe(false);
  });
});

describe('L8: sessions die with the key that vouched for them', () => {
  it('SERVICE and DELEGATED sessions record the kid and are refused once the key is RETIRED; other keys unaffected', async () => {
    const svc = await serviceToken(integ, { org: t.extOrg });
    const del = await federatedToken(integ, { org: t.extOrg, site: 's1', orgRole: 'OWNER', sub: 'owner' });
    const sessions = await prisma.authSession.findMany({ where: { integrationId: integ.id } });
    expect(sessions.map((x) => x.kind).sort()).toEqual(['DELEGATED', 'SERVICE']);
    expect(sessions.every((x) => x.assertionKid === 'k1')).toBe(true);
    const items = (tok: string) => api(tok).get('/api/integration/v1/items?siteRef=s1');
    expect((await items(svc.token)).status).toBe(200);
    expect((await items(del.token)).status).toBe(200);

    await prisma.integrationKey.updateMany({ where: { integrationId: integ.id, kid: 'k1' }, data: { status: 'RETIRED', retiredAt: new Date() } });
    for (const tok of [svc.token, del.token]) {
      const r = await items(tok);
      expect(r.status).toBe(401);
      expect(r.body.code).toBe('SESSION_INVALID');
    }
  });

  it('retiring the key through the platform admin route also revokes its sessions (and leaves other keys\' sessions alone)', async () => {
    const svc = await serviceToken(integ, { org: t.extOrg });
    const admin = await prisma.user.create({ data: { email: `pa-${randomUUID()}@x.test`, name: 'pa', passwordHash: null, isPlatformAdmin: true } });
    const adminToken = await createSessionToken(admin.id);
    // a second key + a session minted by it
    const kp = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    await prisma.integrationKey.create({ data: { integrationId: integ.id, kid: 'k2', publicKeyPem: kp.publicKey.export({ type: 'spki', format: 'pem' }).toString() } });
    const svc2 = (await api().post('/api/integration/v1/token').send({ assertion: mintService(integ, { org: t.extOrg, scopes: ['stock.read'] }, { key: kp.privateKey, kid: 'k2' }) })).body.accessToken as string;
    expect(svc2).toBeTruthy();

    const res = await api(adminToken).post(`/api/v1/platform/integrations/${integ.id}/keys/k1/retire`).send({});
    expect(res.status).toBe(200);
    const k1Session = await prisma.authSession.findFirstOrThrow({ where: { integrationId: integ.id, assertionKid: 'k1' } });
    expect(k1Session.revokedAt).not.toBeNull();
    const k2Session = await prisma.authSession.findFirstOrThrow({ where: { integrationId: integ.id, assertionKid: 'k2' } });
    expect(k2Session.revokedAt).toBeNull();
    expect((await api(svc.token).get('/api/integration/v1/items?siteRef=s1')).status).toBe(401);
    expect((await api(svc2).get('/api/integration/v1/items?siteRef=s1')).status).toBe(200);
  });
});
