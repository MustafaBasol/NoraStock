import { describe, expect, it } from 'vitest';
import { canReuseServiceSession } from '../../../src/auth/sessions.js';
import { parseArgs } from '../../../scripts/ops/retention.js';

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const base = {
  kind: 'SERVICE', userId: 'u1', integrationId: 'i1', tenantLinkId: 'l1', assertionKid: 'k1', serviceSiteIds: ['a', 'b'], serviceScopes: ['stock.read', 'stock.consume'],
  actorRef: null as string | null, revokedAt: null as Date | null, expiresAt: new Date(NOW + 10 * 60_000),
};
const want = { userId: 'u1', integrationId: 'i1', assertionKid: 'k1', tenantLinkId: 'l1', siteIds: ['b', 'a'], scopes: ['stock.consume', 'stock.read'], actorRef: null as string | null };
const MIN = 180_000;

describe('canReuseServiceSession (identical grants only)', () => {
  it('reuses on identical grants regardless of array order', () => {
    expect(canReuseServiceSession(base, want, NOW, MIN)).toBe(true);
  });
  it.each([
    ['revoked', { revokedAt: new Date(NOW - 1) }],
    ['not a service session', { kind: 'PASSWORD' }],
    ['other service identity', { userId: 'u2' }],
    ['other integration', { integrationId: 'i2' }],
    ['other tenant link', { tenantLinkId: 'l2' }],
    ['other signing key', { assertionKid: 'k2' }],
    ['other actor', { actorRef: 'someone' }],
    ['extra site on the session', { serviceSiteIds: ['a', 'b', 'c'] }],
    ['fewer sites on the session', { serviceSiteIds: ['a'] }],
    ['wider scope set on the session', { serviceScopes: ['stock.read', 'stock.consume', 'stock.reverse'] }],
    ['narrower scope set on the session', { serviceScopes: ['stock.read'] }],
    ['expired', { expiresAt: new Date(NOW - 1) }],
    ['too little lifetime left', { expiresAt: new Date(NOW + MIN - 1) }],
  ])('does NOT reuse: %s', (_n, over) => {
    expect(canReuseServiceSession({ ...base, ...over }, want, NOW, MIN)).toBe(false);
  });
  it('does not reuse when the new exchange asks for a different actor or scopes', () => {
    expect(canReuseServiceSession(base, { ...want, actorRef: 'x' }, NOW, MIN)).toBe(false);
    expect(canReuseServiceSession(base, { ...want, scopes: ['stock.read'] }, NOW, MIN)).toBe(false);
    expect(canReuseServiceSession(base, { ...want, siteIds: ['a'] }, NOW, MIN)).toBe(false);
  });
  it('a lifetime of exactly the minimum is still reusable', () => {
    expect(canReuseServiceSession({ ...base, expiresAt: new Date(NOW + MIN) }, want, NOW, MIN)).toBe(true);
  });
});

describe('retention CLI arguments', () => {
  it('parses --dry-run and a bounded --max-batches', () => {
    expect(parseArgs([])).toEqual({ dryRun: false, maxBatches: undefined });
    expect(parseArgs(['--dry-run', '--max-batches', '200'])).toEqual({ dryRun: true, maxBatches: 200 });
    expect(() => parseArgs(['--max-batches', '0'])).toThrow(/--max-batches/);
    expect(() => parseArgs(['--max-batches', 'abc'])).toThrow(/--max-batches/);
  });
});
