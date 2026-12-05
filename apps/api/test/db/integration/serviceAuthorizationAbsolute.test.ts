/**
 * NORASTOCK-012 absolute authorization: real HTTP requests with REAL issued SERVICE tokens against the protected integration API.
 *
 * The lifecycle suite proves that a reused token is "never more permissive than a new session". That equality is necessary but
 * not sufficient (both could wrongly permit). This suite pins the ABSOLUTE outcome of the canonical contract
 * (serviceIdentity.ts / integrationRoutes.ts guard) for every authorization-revoking state:
 *   - previously issued tokens (including a token that was handed out by the REUSE path of the very same session),
 *   - newly issued tokens (or the refused exchange),
 *   - reads (GET /items, GET /movements) and representative inventory mutations (POST /consume, POST /reversals),
 *   - refused mutations leave NO business data change (stock, ledger, idempotency, audit, reservations, outbox),
 *   - legitimate unrelated access (another clinic of the same organization, a standalone organization) stays authorized when the
 *     canonical contract says it must.
 * It does NOT introduce any blanket suspension rule: SUSPENDED organization = reads allowed, writes 423 (park & retry);
 * inactive clinic = reads allowed, writes 423; a suspended clinic only cuts that clinic.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { createMember } from '../../support/factories.js';
import { __resetIntegrationRateLimiter } from '../../../src/integration/integrationRoutes.js';
import { createIntegration, createItem, exchangeService, provisionTenant, serviceToken, type TestIntegration } from './helpers.js';

let integ: TestIntegration;
let A: Awaited<ReturnType<typeof provisionTenant>>; // organization with two clinics (s1, s2)
let B: Awaited<ReturnType<typeof provisionTenant>>; // standalone organization of the same integration
let a1: { id: string }; // item @ A.s1
let a2: { id: string }; // item @ A.s2
let b1: { id: string }; // item @ B.s1
let movementA1: string; // an existing movement @ A.s1 (target of the reversal probe)

const key = () => `key-${randomUUID()}`;
const sidOf = (token: string) => (jwt.decode(token) as { sid: string }).sid;
const ext = (refId = randomUUID()) => ({ source: 'noramedi', refType: 'treatment_procedure', refId, groupRef: 'case-1', serviceRef: 'svc-1' });
const SCOPES = ['stock.consume', 'stock.commit', 'stock.release', 'stock.reverse', 'stock.read'];
const BOTH = { sites: ['s1', 's2'], scopes: SCOPES };
const BOTH_B = { sites: ['b-s1', 'b-s2'], scopes: SCOPES };

beforeEach(async () => {
  await resetDatabase();
  __resetIntegrationRateLimiter();
  integ = await createIntegration({ webhookUrl: 'http://127.0.0.1:9/hook', webhookSecret: 'whsec_test' });
  A = await provisionTenant(integ);
  B = await provisionTenant(integ, undefined, 'b-');
  a1 = await createItem(A.s1, A.organizationId, { currentStock: 100 });
  a2 = await createItem(A.s2, A.organizationId, { currentStock: 100 });
  b1 = await createItem(B.s1, B.organizationId, { currentStock: 100 });
  const seed = await serviceToken(integ, { org: A.extOrg, ...BOTH });
  const res = await consume(seed.token, 's1', a1.id);
  expect(res.status).toBe(200);
  movementA1 = res.body.movements[0].movementId;
});
afterAll(() => prisma.$disconnect());

// ── probes (real HTTP) ──────────────────────────────────────────────────────
const consume = (token: string, siteRef: string, itemId: string) =>
  api(token).post('/api/integration/v1/consume').send({ siteRef, external: ext(), idempotencyKey: key(), lines: [{ itemId, quantity: 1 }] });
const reverse = (token: string, siteRef: string) =>
  api(token).post(`/api/integration/v1/reversals?siteRef=${siteRef}`).send({ idempotencyKey: key(), originalMovementId: movementA1, reason: 'authorization-matrix' });
const readItems = (token: string, siteRef: string) => api(token).get('/api/integration/v1/items').query({ siteRef });
const readFeed = (token: string) => api(token).get('/api/integration/v1/movements');

/** Everything a refused mutation must NOT touch. */
async function snapshot() {
  return {
    stock: (await prisma.inventoryItem.findMany({ select: { id: true, currentStock: true }, orderBy: { id: 'asc' } })).map((i) => `${i.id}:${i.currentStock}`),
    transactions: await prisma.inventoryTransaction.count(),
    stockAudit: await prisma.auditLog.count({ where: { action: { startsWith: 'stock.' } } }),
    idempotency: await prisma.idempotencyRecord.count(),
    reservations: await prisma.stockReservation.count(),
    outbox: await prisma.outboxEvent.count(),
  };
}

type Expect = { read: number; readCode?: string; write: number; writeCode?: string };
type Spec = {
  name: string;
  apply: () => Promise<void>;
  /** The exchange for the SAME grants (sites s1+s2) after the state change. */
  exchange: { status: number; code?: string };
  /** A previously issued token (used for A.s1): the first and the reuse-path token of one session. */
  old: Expect;
  /** A token issued AFTER the state change (only when the exchange is granted). */
  fresh?: Expect;
  /** Unrelated access that must stay authorized (true) or is cut too (false). */
  s2Authorized: boolean;
  otherOrgAuthorized: boolean;
};

const HARD = (status: number, code?: string): Expect => ({ read: status, readCode: code, write: status, writeCode: code });

async function assertProbe(label: string, token: string, siteRef: string, itemId: string, e: Expect) {
  const r = await readItems(token, siteRef);
  expect(r.status, `${label}: GET /items`).toBe(e.read);
  if (e.readCode) expect(r.body.code, `${label}: GET /items code`).toBe(e.readCode);
  if (e.read !== 200) expect(r.body.items, `${label}: refused read leaks no items`).toBeUndefined();
  const w = await consume(token, siteRef, itemId);
  expect(w.status, `${label}: POST /consume`).toBe(e.write);
  if (e.writeCode) expect(w.body.code, `${label}: POST /consume code`).toBe(e.writeCode);
  if (e.write !== 200) {
    const rv = await reverse(token, siteRef);
    expect(rv.status, `${label}: POST /reversals`).toBe(e.write);
    if (e.writeCode) expect(rv.body.code, `${label}: POST /reversals code`).toBe(e.writeCode);
  }
}

const setOrg = (id: () => string, status: 'ACTIVE' | 'SUSPENDED' | 'CLOSED') => () => prisma.organization.update({ where: { id: id() }, data: { status } }).then(() => undefined);
const linkOf = () => prisma.integrationTenantLink.findFirstOrThrow({ where: { organizationId: A.organizationId } });

const SPECS: Spec[] = [
  {
    name: 'integration retired (client DISABLED)',
    apply: () => prisma.integrationClient.update({ where: { id: integ.id }, data: { status: 'DISABLED' } }).then(() => undefined),
    exchange: { status: 401 }, old: HARD(401), s2Authorized: false, otherOrgAuthorized: false,
  },
  {
    name: 'integration suspended (client status SUSPENDED)',
    apply: () => prisma.integrationClient.update({ where: { id: integ.id }, data: { status: 'SUSPENDED' } }).then(() => undefined),
    exchange: { status: 401 }, old: HARD(401), s2Authorized: false, otherOrgAuthorized: false,
  },
  {
    name: 'organization CLOSED',
    apply: setOrg(() => A.organizationId, 'CLOSED'),
    exchange: { status: 403, code: 'ORGANIZATION_CLOSED' }, old: HARD(403, 'ORGANIZATION_CLOSED'), s2Authorized: false, otherOrgAuthorized: true,
  },
  {
    name: 'organization SUSPENDED (canonical: reads allowed, writes 423 park-and-retry, org-wide)',
    apply: setOrg(() => A.organizationId, 'SUSPENDED'),
    exchange: { status: 200 },
    old: { read: 200, write: 423, writeCode: 'ORGANIZATION_SUSPENDED' },
    fresh: { read: 200, write: 423, writeCode: 'ORGANIZATION_SUSPENDED' },
    s2Authorized: false /* s2 is the SAME organization: its writes are 423 too (reads stay 200, asserted separately) */, otherOrgAuthorized: true,
  },
  {
    name: 'entitlement revoked (inventory module disabled)',
    apply: () => prisma.organizationEntitlement.upsert({ where: { organizationId_featureKey: { organizationId: A.organizationId, featureKey: 'inventory' } }, create: { organizationId: A.organizationId, featureKey: 'inventory', enabled: false }, update: { enabled: false } }).then(() => undefined),
    exchange: { status: 200 /* the exchange does not consult entitlements; the token is unusable (see below) */ },
    old: HARD(403, 'MODULE_NOT_ENTITLED'), fresh: HARD(403, 'MODULE_NOT_ENTITLED'), s2Authorized: false, otherOrgAuthorized: true,
  },
  {
    name: 'tenant link suspended (database flip, no revocation sweep)',
    apply: async () => void (await prisma.integrationTenantLink.update({ where: { id: (await linkOf()).id }, data: { status: 'SUSPENDED' } })),
    exchange: { status: 403, code: 'TENANT_SUSPENDED' }, old: HARD(403, 'TENANT_SUSPENDED'), s2Authorized: false, otherOrgAuthorized: true,
  },
  {
    name: 'service access disabled',
    apply: async () => void (await prisma.integrationTenantLink.update({ where: { id: (await linkOf()).id }, data: { serviceAccessEnabled: false } })),
    exchange: { status: 403, code: 'SERVICE_ACCESS_DISABLED' }, old: HARD(403, 'SERVICE_ACCESS_DISABLED'), s2Authorized: false, otherOrgAuthorized: true,
  },
  {
    name: 'service identity deactivated',
    apply: async () => {
      const rows = await prisma.integrationServiceUser.findMany({ where: { organizationId: A.organizationId }, select: { userId: true } });
      await prisma.user.updateMany({ where: { id: { in: rows.map((r) => r.userId) } }, data: { isActive: false } });
    },
    exchange: { status: 403, code: 'SERVICE_USER_DISABLED' }, old: HARD(401, 'SESSION_INVALID'), s2Authorized: false, otherOrgAuthorized: true,
  },
  {
    name: 'signing key retired (kid k1)',
    apply: () => prisma.integrationKey.updateMany({ where: { integrationId: integ.id, kid: 'k1' }, data: { status: 'RETIRED', retiredAt: new Date() } }).then(() => undefined),
    exchange: { status: 401 }, old: HARD(401, 'SESSION_INVALID'), s2Authorized: false, otherOrgAuthorized: false,
  },
  {
    name: 'explicit session revocation (revokedAt) - a new exchange creates a NEW session',
    apply: async () => void (await prisma.authSession.updateMany({ where: { kind: 'SERVICE', tenantLinkId: (await linkOf()).id }, data: { revokedAt: new Date() } })),
    exchange: { status: 200 }, old: HARD(401, 'SESSION_INVALID'), fresh: { read: 200, write: 200 }, s2Authorized: false, otherOrgAuthorized: true,
  },
  {
    name: 'clinic unlinked (IntegrationSiteLink removed)',
    apply: () => prisma.integrationSiteLink.deleteMany({ where: { siteId: A.s1 } }).then(() => undefined),
    exchange: { status: 403, code: 'SITE_NOT_LINKED' }, old: HARD(403, 'SITE_NOT_LINKED'), s2Authorized: true, otherOrgAuthorized: true,
  },
  {
    name: 'clinic suspended by NoraMedi (remote site state)',
    apply: () => prisma.integrationRemoteState.create({ data: { integrationId: integ.id, kind: 'SITE', externalRef: 's1', externalOrganizationId: A.extOrg, state: 'SUSPENDED', version: 1, reasonCode: 'clinic_suspended' } }).then(() => undefined),
    exchange: { status: 403, code: 'SITE_SUSPENDED' }, old: HARD(403, 'SITE_SUSPENDED'), s2Authorized: true, otherOrgAuthorized: true,
  },
  {
    name: 'clinic inactive (canonical: reads allowed, writes 423 for THAT clinic only)',
    apply: () => prisma.site.update({ where: { id: A.s1 }, data: { isActive: false } }).then(() => undefined),
    exchange: { status: 200 },
    old: { read: 200, write: 423, writeCode: 'SITE_INACTIVE' }, fresh: { read: 200, write: 423, writeCode: 'SITE_INACTIVE' }, s2Authorized: true, otherOrgAuthorized: true,
  },
];

describe('absolute authorization with real tokens (previously issued, reuse-path and newly issued)', () => {
  it.each(SPECS.map((s) => [s.name, s] as const))('%s', async (_n, spec) => {
    // two tokens of ONE session: the first exchange and the reuse-path exchange (the real reuse flow)
    const first = await serviceToken(integ, { org: A.extOrg, ...BOTH });
    const reusedExchange = await serviceToken(integ, { org: A.extOrg, ...BOTH });
    expect(sidOf(reusedExchange.token)).toBe(sidOf(first.token));
    const other = await serviceToken(integ, { org: B.extOrg, ...BOTH_B });
    // sanity before the change: everything works
    await assertProbe('before', first.token, 's1', a1.id, { read: 200, write: 200 });
    await assertProbe('before s2', first.token, 's2', a2.id, { read: 200, write: 200 });
    await assertProbe('before B', other.token, 'b-s1', b1.id, { read: 200, write: 200 });

    await spec.apply();
    const before = await snapshot();

    // 1) previously issued tokens — both the original and the reuse-path token of the same session
    for (const [label, token] of [['issued', first.token], ['reuse-path', reusedExchange.token]] as const) {
      await assertProbe(`${spec.name} / ${label}`, token, 's1', a1.id, spec.old);
    }
    // feed (second read endpoint) for the previously issued token
    const feed = await readFeed(first.token);
    if (spec.old.read !== 200) {
      // a suspended / unlinked clinic only drops out of the feed (no existence oracle): never any s1 data; whole-service cuts are refused
      if (spec.exchange.code === 'SITE_SUSPENDED' || spec.exchange.code === 'SITE_NOT_LINKED') {
        expect(feed.status).toBe(200);
        expect(JSON.stringify(feed.body.movements)).not.toContain(movementA1);
      } else {
        expect(feed.status).toBe(spec.old.read);
        expect(feed.body.movements).toBeUndefined();
      }
    }

    // refused mutations of the previously issued tokens changed nothing
    if (spec.old.write !== 200) expect(await snapshot(), `${spec.name}: refused mutations must not change business data`).toEqual(before);
    const afterOld = await snapshot();

    // 2) a NEW exchange for the same grants
    const ex = await exchangeService(integ, { org: A.extOrg, ...BOTH });
    expect(ex.status, `${spec.name}: exchange status`).toBe(spec.exchange.status);
    if (spec.exchange.code) expect(ex.body.code).toBe(spec.exchange.code);
    if (ex.status === 200) {
      if (spec.name.startsWith('explicit session revocation')) expect(sidOf(ex.body.accessToken)).not.toBe(sidOf(first.token));
      if (spec.fresh) await assertProbe(`${spec.name} / newly issued`, ex.body.accessToken, 's1', a1.id, spec.fresh);
      // a token issued by the exchange must never be MORE permissive than the contract: verify the same absolute outcome
    } else {
      expect(ex.body.accessToken).toBeUndefined();
    }

    // a newly issued token whose writes are refused changed nothing either (when it may write, the probe above did)
    if (spec.fresh && spec.fresh.write !== 200) expect(await snapshot(), `${spec.name}: refused mutations (new token) must not change business data`).toEqual(afterOld);

    // 3) legitimate unrelated access
    if (spec.s2Authorized) {
      await assertProbe(`${spec.name} / other clinic s2`, first.token, 's2', a2.id, { read: 200, write: 200 });
    } else if (spec.name.startsWith('organization SUSPENDED')) {
      const r = await readItems(first.token, 's2');
      expect(r.status).toBe(200); // reads stay open for the whole organization
      expect((await consume(first.token, 's2', a2.id)).status).toBe(423);
    } else {
      expect((await readItems(first.token, 's2')).status).not.toBe(200);
    }
    if (spec.otherOrgAuthorized) {
      await assertProbe(`${spec.name} / standalone organization`, other.token, 'b-s1', b1.id, { read: 200, write: 200 });
    } else {
      expect((await readItems(other.token, 'b-s1')).status).not.toBe(200);
    }
    // the exchange for the OTHER organization keeps working exactly when the state is org-local
    const exOther = await exchangeService(integ, { org: B.extOrg, ...BOTH_B });
    expect(exOther.status === 200, `${spec.name}: other organization exchange`).toBe(spec.otherOrgAuthorized);
  });

  it('key rotation: the new key (k2) works, sessions vouched for by the retired key (k1) die at once, a k1 exchange is refused', async () => {
    const k1Session = await serviceToken(integ, { org: A.extOrg, ...BOTH });
    expect((await readItems(k1Session.token, 's1')).status).toBe(200);
    const kp = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    await prisma.integrationKey.create({ data: { integrationId: integ.id, kid: 'k2', publicKeyPem: kp.publicKey.export({ type: 'spki', format: 'pem' }).toString() } });
    await prisma.integrationKey.updateMany({ where: { integrationId: integ.id, kid: 'k1' }, data: { status: 'RETIRED', retiredAt: new Date() } });
    const before = await snapshot();
    await assertProbe('rotation / k1 session', k1Session.token, 's1', a1.id, HARD(401, 'SESSION_INVALID'));
    expect((await exchangeService(integ, { org: A.extOrg, ...BOTH })).status).toBe(401); // minted with the retired key
    expect(await snapshot()).toEqual(before);
    const viaK2 = await exchangeService(integ, { org: A.extOrg, ...BOTH }, { kid: 'k2', key: kp.privateKey });
    expect(viaK2.status).toBe(200);
    expect(sidOf(viaK2.body.accessToken)).not.toBe(sidOf(k1Session.token)); // never reuses a session of another key
    await assertProbe('rotation / k2 session', viaK2.body.accessToken, 's1', a1.id, { read: 200, write: 200 });
  });

  it('clinic suspended: a session asserting ONLY the other clinic is unaffected and the suspended clinic is refused for it as well', async () => {
    const only2 = await serviceToken(integ, { org: A.extOrg, ...BOTH, sites: ['s2'] });
    await prisma.integrationRemoteState.create({ data: { integrationId: integ.id, kind: 'SITE', externalRef: 's1', externalOrganizationId: A.extOrg, state: 'SUSPENDED', version: 1, reasonCode: 'clinic_suspended' } });
    await assertProbe('s2-only session / s2', only2.token, 's2', a2.id, { read: 200, write: 200 });
    const before = await snapshot();
    expect((await consume(only2.token, 's1', a1.id)).status).toBe(403); // not asserted AND suspended: same answer
    expect(await snapshot()).toEqual(before);
    const viaS2 = await exchangeService(integ, { org: A.extOrg, ...BOTH, sites: ['s2'] });
    expect(viaS2.status).toBe(200);
  });

  it('owner endpoints: suspending the integration link revokes the sessions (401) and refuses the exchange; resume restores access via a NEW session', async () => {
    const owner = await createMember(A.organizationId, { role: 'OWNER', allSites: true });
    const t = await serviceToken(integ, { org: A.extOrg, ...BOTH });
    const sid = sidOf(t.token);
    const res = await api(owner.token).post(`/api/v1/organizations/${A.organizationId}/integrations/${integ.id}/suspend`).send({});
    expect(res.status).toBe(200);
    const before = await snapshot();
    await assertProbe('suspend endpoint', t.token, 's1', a1.id, HARD(401, 'SESSION_INVALID'));
    expect((await exchangeService(integ, { org: A.extOrg, ...BOTH })).body.code).toBe('TENANT_SUSPENDED');
    expect(await snapshot()).toEqual(before);
    expect((await api(owner.token).post(`/api/v1/organizations/${A.organizationId}/integrations/${integ.id}/resume`).send({})).status).toBe(200);
    expect((await readItems(t.token, 's1')).status).toBe(401); // the revoked session never comes back
    const again = await serviceToken(integ, { org: A.extOrg, ...BOTH });
    expect(sidOf(again.token)).not.toBe(sid);
    await assertProbe('after resume / new session', again.token, 's1', a1.id, { read: 200, write: 200 });
  });

  it('a token for a cleaned-up (deleted) or expired session is refused for reads and writes', async () => {
    const t = await serviceToken(integ, { org: A.extOrg, ...BOTH });
    const sid = sidOf(t.token);
    await prisma.authSession.update({ where: { id: sid }, data: { expiresAt: new Date(Date.now() - 48 * 3_600_000) } });
    const before = await snapshot();
    await assertProbe('expired', t.token, 's1', a1.id, HARD(401));
    await prisma.authSession.delete({ where: { id: sid } });
    await assertProbe('deleted', t.token, 's1', a1.id, HARD(401, 'SESSION_INVALID'));
    expect(await snapshot()).toEqual(before);
  });
});
