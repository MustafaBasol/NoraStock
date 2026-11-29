import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { createIntegration, createItem, federatedToken, provisionTenant, serviceToken, type TestIntegration } from './helpers.js';

let integ: TestIntegration;
let t: Awaited<ReturnType<typeof provisionTenant>>;
const get = (token: string, ids: string) => api(token).get('/api/integration/v1/batches').query({ ids });
async function batch(siteId: string, itemId: string, over: Record<string, unknown> = {}) {
  return prisma.inventoryBatch.create({ data: { siteId, itemId, lotNo: 'LOT-1', expiryDate: new Date('2030-01-31T00:00:00Z'), quantity: 5, receivedQuantity: 5, unitCost: 7.5, ...over } });
}

beforeEach(async () => {
  await resetDatabase();
  integ = await createIntegration({ webhookUrl: 'http://127.0.0.1:9/hook', webhookSecret: 'whsec_test' });
  t = await provisionTenant(integ);
});
afterAll(() => prisma.$disconnect());

describe('GET /api/integration/v1/batches', () => {
  it('returns lot/serial/expiry/status for batches of the linked site and omits cost without stock.cost.read', async () => {
    const it1 = await createItem(t.s1, t.organizationId, { trackingType: 'SERIALIZED', gtin: '08690000000017' });
    const b = await batch(t.s1, it1.id, { lotNo: null, serialNo: 'SN-42', manufactureDate: new Date('2029-06-01T00:00:00Z') });
    const { token } = await serviceToken(integ, { org: t.extOrg });
    const res = await get(token, b.id);
    expect(res.status).toBe(200);
    expect(res.body.batches).toHaveLength(1);
    expect(res.body.batches[0]).toMatchObject({
      id: b.id, itemId: it1.id, siteId: t.s1, externalSiteId: 's1', lotNo: null, serialNo: 'SN-42',
      expiryDate: '2030-01-31T00:00:00.000Z', manufactureDate: '2029-06-01T00:00:00.000Z', status: 'active', itemGtin: '08690000000017', unitCost: null,
    });
    expect(typeof res.body.batches[0].createdAt).toBe('string');
    expect(typeof res.body.batches[0].updatedAt).toBe('string');
  });

  it('cost projection: stock.cost.read exposes unitCost', async () => {
    const it1 = await createItem(t.s1, t.organizationId, { trackingType: 'LOT' });
    const b = await batch(t.s1, it1.id);
    const costed = await serviceToken(integ, { org: t.extOrg, scopes: ['stock.read', 'stock.cost.read'] });
    expect((await get(costed.token, b.id)).body.batches[0].unitCost).toBe(7.5);
    const plain = await serviceToken(integ, { org: t.extOrg, scopes: ['stock.read'] });
    expect((await get(plain.token, b.id)).body.batches[0].unitCost).toBeNull();
  });

  it('foreign-tenant, unlinked-site and unknown ids are silently absent (no existence oracle)', async () => {
    const other = await provisionTenant(integ, undefined, 'b-');
    const oi = await createItem(other.s1, other.organizationId, { trackingType: 'LOT' });
    const foreign = await batch(other.s1, oi.id);
    const mi = await createItem(t.s2, t.organizationId, { trackingType: 'LOT' });
    const notAsserted = await batch(t.s2, mi.id); // own org, linked but not in the asserted site set
    const ui = await createItem(t.s1, t.organizationId, { trackingType: 'LOT' });
    const own = await batch(t.s1, ui.id);
    const { token } = await serviceToken(integ, { org: t.extOrg });
    const res = await get(token, [foreign.id, notAsserted.id, own.id, randomUUID()].join(','));
    expect(res.status).toBe(200);
    expect(res.body.batches.map((x: { id: string }) => x.id)).toEqual([own.id]);
    const only = await get(token, foreign.id);
    expect(only.status).toBe(200);
    expect(only.body.batches).toEqual([]);
    // x-organization-id selector can never select another tenant for a SERVICE session
    const sel = await api(token).get('/api/integration/v1/batches').query({ ids: foreign.id }).set('x-organization-id', other.organizationId);
    expect(sel.body.batches).toEqual([]);
  });

  it('scope enforcement: stock.read is required; a human DELEGATED session works for reachable sites', async () => {
    const it1 = await createItem(t.s1, t.organizationId, { trackingType: 'LOT' });
    const b = await batch(t.s1, it1.id);
    const noRead = await serviceToken(integ, { org: t.extOrg, scopes: ['stock.consume'] });
    const denied = await get(noRead.token, b.id);
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('SERVICE_SCOPE_DENIED');
    const owner = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'owner' });
    const human = await get(owner.token, b.id);
    expect(human.status).toBe(200);
    expect(human.body.batches).toHaveLength(1);
    expect(human.body.batches[0].unitCost).toBe(7.5); // owner holds inventory.cost.read
    expect((await api().get('/api/integration/v1/batches').query({ ids: b.id })).status).toBe(401);
  });

  it('limit validation: ids required, max 200 (400), 200 accepted, duplicates collapsed', async () => {
    const { token } = await serviceToken(integ, { org: t.extOrg });
    expect((await get(token, '')).status).toBe(400);
    const many = Array.from({ length: 201 }, () => randomUUID()).join(',');
    const tooMany = await get(token, many);
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.code).toBe('TOO_MANY_IDS');
    const ok = await get(token, Array.from({ length: 200 }, () => randomUUID()).join(','));
    expect(ok.status).toBe(200);
    const it1 = await createItem(t.s1, t.organizationId, { trackingType: 'LOT' });
    const b = await batch(t.s1, it1.id);
    expect((await get(token, `${b.id},${b.id}`)).body.batches).toHaveLength(1);
    expect((await get(token, 'x'.repeat(101))).status).toBe(400);
  });
});
