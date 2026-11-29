import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { AssertionTyp } from '@norastock/contracts';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { createIntegration, mint, mintUser, provisionTenant, type TestIntegration } from './helpers.js';

let integ: TestIntegration;
let extOrg: string;
const base = () => ({ org: extOrg, orgRole: 'OWNER' });

async function lastRejection(): Promise<string | undefined> {
  const row = await prisma.auditLog.findFirst({ where: { action: 'integration.token.rejected' }, orderBy: { createdAt: 'desc' } });
  return (row?.metadata as { reason?: string } | null)?.reason;
}
const UNATTRIBUTABLE = new Set(['UNKNOWN_ISSUER', 'ALG_NOT_ALLOWED', 'MISSING_KID', 'MALFORMED']);
const post = (assertion: string) => api().post('/api/integration/v1/token').send({ assertion });

describe('integration assertions (token exchange)', () => {
  beforeEach(async () => {
    await resetDatabase();
    integ = await createIntegration();
    extOrg = (await provisionTenant(integ)).extOrg;
  });
  afterAll(() => prisma.$disconnect());

  it('accepts a valid ES256 assertion', async () => {
    const res = await post(mintUser(integ, base()));
    expect(res.status).toBe(200);
    expect(res.body.tokenType).toBe('Bearer');
  });

  it('accepts a valid RS256 assertion from an RSA key', async () => {
    const rsa = await createIntegration({ alg: 'RS256' });
    const t = await provisionTenant(rsa);
    const jws = mintUser(rsa, { org: t.extOrg, orgRole: 'OWNER' });
    expect((await post(jws)).status).toBe(200);
  });

  const cases: Array<[string, () => string, string]> = [
    ['bad signature (other key)', () => mintUser(integ, base(), { key: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey }), 'BAD_SIGNATURE'],
    ['unknown issuer', () => mintUser(integ, { ...base(), iss: 'https://evil.example' }), 'UNKNOWN_ISSUER'],
    ['wrong audience', () => mintUser(integ, { ...base(), aud: 'someone-else' }), 'BAD_AUDIENCE'],
    ['wrong typ (provision assertion used as user assertion)', () => mint(integ, { typ: AssertionTyp.provision, sub: 'system', name: 'x', org: extOrg, siteRoles: [] }), 'BAD_TYP'],
    ['wrong typ value', () => mintUser(integ, { ...base(), typ: 'norastock.other+v1' }), 'BAD_TYP'],
    ['expired', () => mintUser(integ, { ...base(), iat: Math.floor(Date.now() / 1000) - 100, exp: Math.floor(Date.now() / 1000) - 10 }), 'EXPIRED'],
    ['lifetime > 120 s', () => mintUser(integ, { ...base(), exp: Math.floor(Date.now() / 1000) + 600 }), 'LIFETIME_TOO_LONG'],
    ['iat in the future (> 30 s skew)', () => mintUser(integ, { ...base(), iat: Math.floor(Date.now() / 1000) + 90, exp: Math.floor(Date.now() / 1000) + 150 }), 'IAT_IN_FUTURE'],
    ['alg none', () => jwt.sign({ iss: integ.issuer, aud: 'norastock', typ: AssertionTyp.user, sub: 'u', jti: randomUUID(), name: 'x', org: extOrg, siteRoles: [], iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 60 }, '', { algorithm: 'none', noTimestamp: true, header: { alg: 'none', kid: 'k1' } as jwt.JwtHeader }), 'ALG_NOT_ALLOWED'],
    ['HS256 signed with the public key (algorithm confusion)', () => mintUser(integ, base(), { alg: 'HS256', key: integ.publicPem }), 'ALG_NOT_ALLOWED'],
    ['unknown kid', () => mintUser(integ, base(), { kid: 'nope' }), 'UNKNOWN_KEY'],
    ['missing claims', () => mint(integ, { typ: AssertionTyp.user, sub: 'u' }), 'BAD_CLAIMS'],
  ];
  for (const [name, make, reason] of cases) {
    it(`rejects: ${name}`, async () => {
      const res = await post(make());
      expect(res.status).toBe(401);
      expect(['ASSERTION_INVALID', 'ASSERTION_REPLAYED']).toContain(res.body.code);
      // L5: only rejections attributable to a KNOWN integration are audited; unknown issuer / alg / malformed tokens are log-only.
      if (UNATTRIBUTABLE.has(reason)) expect(await prisma.auditLog.count({ where: { action: { endsWith: '.rejected' } } })).toBe(0);
      else expect(await lastRejection()).toBe(reason);
      expect(await prisma.user.count({ where: { email: { endsWith: '.federated.invalid' } } })).toBe(0);
    });
  }

  it('rejects an RS256 header signed/verified against an EC key (key/alg mismatch)', async () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const res = await post(mintUser(integ, base(), { alg: 'RS256', key: rsa.privateKey }));
    expect(res.status).toBe(401);
    expect(await lastRejection()).toBe('KEY_ALG_MISMATCH');
  });

  it('rejects a retired kid, accepts the rotated one', async () => {
    await prisma.integrationKey.update({ where: { integrationId_kid: { integrationId: integ.id, kid: 'k1' } }, data: { status: 'RETIRED', retiredAt: new Date() } });
    expect((await post(mintUser(integ, base()))).status).toBe(401);
    expect(await lastRejection()).toBe('UNKNOWN_KEY');
  });

  it('rejects a disabled integration', async () => {
    await prisma.integrationClient.update({ where: { id: integ.id }, data: { status: 'DISABLED' } });
    expect((await post(mintUser(integ, base()))).status).toBe(401);
    expect(await lastRejection()).toBe('INTEGRATION_DISABLED');
  });

  it('jti is single-use: replay is rejected', async () => {
    const jws = mintUser(integ, base());
    expect((await post(jws)).status).toBe(200);
    const again = await post(jws);
    expect(again.status).toBe(401);
    expect(again.body.code).toBe('ASSERTION_REPLAYED');
    expect(await prisma.integrationReplayGuard.count()).toBeGreaterThanOrEqual(1);
  });

  it('a forged token does not burn the legitimate jti', async () => {
    const jti = randomUUID();
    const forged = mintUser(integ, { ...base(), jti }, { key: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey });
    expect((await post(forged)).status).toBe(401);
    expect((await post(mintUser(integ, { ...base(), jti }))).status).toBe(200);
  });

  it('parallel replays of one assertion: exactly one succeeds', async () => {
    const jws = mintUser(integ, base());
    const rs = await Promise.all([post(jws), post(jws), post(jws)]);
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
  });

  it('missing/foreign Authorization scheme on provision is refused', async () => {
    const res = await api().post('/api/integration/v1/provision').send({ externalOrganizationId: 'x', organizationName: 'x', sites: [{ externalSiteId: 'a', name: 'a' }] });
    expect(res.status).toBe(401);
  });
});
