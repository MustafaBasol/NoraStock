import { generateKeyPairSync, randomUUID, type KeyObject } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { ASSERTION_AUDIENCE, AssertionTyp } from '@norastock/contracts';
import prisma from '../../../src/db.js';
import { api } from '../../support/http.js';
import { encryptSecret } from '../../../src/lib/crypto.js';

export type TestIntegration = {
  id: string;
  issuer: string;
  kid: string;
  privateKey: KeyObject;
  publicPem: string;
  alg: 'ES256' | 'RS256';
};

export async function createIntegration(opts: { webhookUrl?: string; webhookSecret?: string; kind?: string; alg?: 'ES256' | 'RS256' } = {}): Promise<TestIntegration> {
  const alg = opts.alg ?? 'ES256';
  const { publicKey, privateKey } = alg === 'ES256' ? generateKeyPairSync('ec', { namedCurve: 'P-256' }) : generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const issuer = `https://noramedi.test/${randomUUID()}`;
  const client = await prisma.integrationClient.create({
    data: {
      kind: opts.kind ?? 'NORAMEDI',
      name: 'Test NoraMedi',
      issuer,
      webhookUrl: opts.webhookUrl ?? null,
      webhookSecretEnc: opts.webhookSecret ? encryptSecret(opts.webhookSecret) : null,
    },
  });
  await prisma.integrationKey.create({ data: { integrationId: client.id, kid: 'k1', publicKeyPem: publicPem } });
  return { id: client.id, issuer, kid: 'k1', privateKey, publicPem, alg };
}

const nowSec = () => Math.floor(Date.now() / 1000);

type MintOpts = { alg?: jwt.Algorithm; kid?: string; key?: KeyObject | string; header?: Record<string, unknown> };

export function mint(integ: TestIntegration, payload: Record<string, unknown>, o: MintOpts = {}): string {
  const full = { iss: integ.issuer, aud: ASSERTION_AUDIENCE, jti: randomUUID(), iat: nowSec(), exp: nowSec() + 60, ...payload };
  return jwt.sign(full, (o.key ?? integ.privateKey) as jwt.Secret, {
    algorithm: o.alg ?? integ.alg,
    keyid: o.kid ?? integ.kid,
    header: { alg: o.alg ?? integ.alg, ...(o.header ?? {}) } as jwt.JwtHeader,
  });
}

export const mintProvision = (integ: TestIntegration, over: Record<string, unknown> = {}, o: MintOpts = {}) =>
  mint(integ, { typ: AssertionTyp.provision, sub: 'system', ...over }, o);

export type UserClaimsInput = {
  sub?: string;
  org: string;
  site?: string;
  siteRoles?: Array<{ site: string; role: string }>;
  orgRole?: string;
  name?: string;
  email?: string;
  entitlements?: { inventoryPro?: boolean; procurement?: boolean };
  [k: string]: unknown;
};

export const mintUser = (integ: TestIntegration, c: UserClaimsInput, o: MintOpts = {}) =>
  mint(integ, { typ: AssertionTyp.user, sub: 'user-1', name: 'Dr Test', siteRoles: [], ...c }, o);

export async function provision(integ: TestIntegration, body: Record<string, unknown>) {
  return api()
    .post('/api/integration/v1/provision')
    .set('Authorization', `Assertion ${mintProvision(integ)}`)
    .send(body);
}

/** Provision org `ext-org` with sites S1, S2 (external ids `s1`, `s2`). */
export async function provisionTenant(integ: TestIntegration, extOrg = `ext-org-${randomUUID().slice(0, 8)}`, prefix = '') {
  const res = await provision(integ, {
    externalOrganizationId: extOrg,
    organizationName: 'Klinik Test',
    sites: [
      { externalSiteId: `${prefix}s1`, name: 'Site 1' },
      { externalSiteId: `${prefix}s2`, name: 'Site 2' },
    ],
  });
  if (res.status !== 201) throw new Error(`provision failed: ${res.status} ${JSON.stringify(res.body)}`);
  const sites = Object.fromEntries((res.body.sites as Array<{ externalSiteId: string; siteId: string }>).map((s) => [s.externalSiteId, s.siteId]));
  return { extOrg, organizationId: res.body.organizationId as string, s1: sites[`${prefix}s1`] as string, s2: sites[`${prefix}s2`] as string };
}

export async function exchange(integ: TestIntegration, claims: UserClaimsInput) {
  const res = await api().post('/api/integration/v1/token').send({ assertion: mintUser(integ, claims) });
  return res;
}

/** Exchange and return the bearer token. */
export async function federatedToken(integ: TestIntegration, claims: UserClaimsInput): Promise<{ token: string; userId: string; organizationId: string; siteId: string | null }> {
  const res = await exchange(integ, claims);
  if (res.status !== 200) throw new Error(`token exchange failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { token: res.body.accessToken, userId: res.body.userId, organizationId: res.body.organizationId, siteId: res.body.siteId };
}

export async function createItem(siteId: string, organizationId: string, over: Record<string, unknown> = {}) {
  return prisma.inventoryItem.create({
    data: { siteId, organizationId, name: `Item ${randomUUID().slice(0, 6)}`, unit: 'adet', currentStock: 10, unitCost: 2.5, ...over },
  });
}

export type ServiceClaimsInput = { org: string; sites?: string[]; scopes?: string[]; act?: string; [k: string]: unknown };

/** Service assertion (typ service, sub 'service'). */
export const mintService = (integ: TestIntegration, c: ServiceClaimsInput, o: MintOpts = {}) =>
  mint(integ, { typ: AssertionTyp.service, sub: 'service', sites: ['s1'], scopes: ['stock.consume', 'stock.commit', 'stock.release', 'stock.reverse', 'stock.read'], ...c }, o);

export const exchangeService = (integ: TestIntegration, c: ServiceClaimsInput, o: MintOpts = {}) =>
  api().post('/api/integration/v1/token').send({ assertion: mintService(integ, c, o) });

/** Exchange a service assertion and return the bearer token. */
export async function serviceToken(integ: TestIntegration, c: ServiceClaimsInput): Promise<{ token: string; userId: string; organizationId: string; scopes: string[] }> {
  const res = await exchangeService(integ, c);
  if (res.status !== 200) throw new Error(`service exchange failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { token: res.body.accessToken, userId: res.body.userId, organizationId: res.body.organizationId, scopes: res.body.scopes };
}
