import { describe, expect, it } from 'vitest';
import { signWebhook, verifyWebhookSignature, computeWebhookMac } from '@norastock/contracts/webhook-signature';
import { validateAssertionTiming } from '../../../src/integration/assertions.js';
import { computeBackoffMs, OUTBOX_MAX_ATTEMPTS } from '../../../src/integration/outboxDispatcher.js';
import { grantedServiceScopes } from '../../../src/integration/serviceIdentity.js';
import { syntheticEmail } from '../../../src/integration/federation.js';
import { decodeCursor, encodeCursor, integrationSource } from '../../../src/integration/integrationRoutes.js';
import { hashSubjectRef, redactSubjectRef } from '../../../src/integration/subjectErasure.js';
import { aggregateRequirements, requestHash } from '../../../src/services/consumption/common.js';
import { mapNoraMediRole } from '../../../src/permissions/roles.js';

describe('assertion timing', () => {
  const now = 1_800_000_000;
  it('accepts a fresh ≤120 s assertion', () => expect(validateAssertionTiming({ iat: now, exp: now + 120 }, now)).toBeNull());
  it('rejects expired (no tolerance), including exp == now', () => {
    expect(validateAssertionTiming({ iat: now - 100, exp: now }, now)).toBe('EXPIRED');
    expect(validateAssertionTiming({ iat: now - 100, exp: now - 1 }, now)).toBe('EXPIRED');
  });
  it('rejects lifetime > 120', () => expect(validateAssertionTiming({ iat: now, exp: now + 121 }, now)).toBe('LIFETIME_TOO_LONG'));
  it('allows ≤30 s iat skew, rejects more', () => {
    expect(validateAssertionTiming({ iat: now + 30, exp: now + 90 }, now)).toBeNull();
    expect(validateAssertionTiming({ iat: now + 31, exp: now + 90 }, now)).toBe('IAT_IN_FUTURE');
  });
  it('rejects non-integers and exp <= iat', () => {
    expect(validateAssertionTiming({ iat: 1.5, exp: now + 10 }, now)).toBe('BAD_CLAIMS');
    expect(validateAssertionTiming({ iat: now + 10, exp: now + 5 }, now)).toBe('BAD_CLAIMS');
  });
});

describe('webhook signature', () => {
  const body = '{"a":1}';
  it('signs and verifies', () => {
    const h = signWebhook('s3cret', body, 1_800_000_000);
    expect(h).toBe(`t=1800000000,v1=${computeWebhookMac('s3cret', 1_800_000_000, body)}`);
    expect(verifyWebhookSignature('s3cret', h, body, { nowSeconds: 1_800_000_100 })).toEqual({ ok: true, timestamp: 1_800_000_000 });
  });
  it('rejects tampering, wrong secret, stale and malformed headers', () => {
    const h = signWebhook('s3cret', body, 1_800_000_000);
    expect(verifyWebhookSignature('s3cret', h, body + 'x', { nowSeconds: 1_800_000_000 })).toMatchObject({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verifyWebhookSignature('other', h, body, { nowSeconds: 1_800_000_000 })).toMatchObject({ ok: false });
    expect(verifyWebhookSignature('s3cret', h, body, { nowSeconds: 1_800_000_301 })).toMatchObject({ ok: false, reason: 'STALE' });
    expect(verifyWebhookSignature('s3cret', h, body, { nowSeconds: 1_799_999_699 })).toMatchObject({ ok: false, reason: 'STALE' });
    for (const bad of [undefined, '', 't=1', 'v1=abc', 't=x,v1=' + 'a'.repeat(64), 'garbage']) expect(verifyWebhookSignature('s3cret', bad, body)).toMatchObject({ ok: false });
  });
  it('supports secret rotation (several v1 values)', () => {
    const old = signWebhook('old', body, 1_800_000_000);
    const rotated = `${old},v1=${computeWebhookMac('new', 1_800_000_000, body)}`;
    expect(verifyWebhookSignature('new', rotated, body, { nowSeconds: 1_800_000_000 })).toMatchObject({ ok: true });
    expect(verifyWebhookSignature('old', rotated, body, { nowSeconds: 1_800_000_000 })).toMatchObject({ ok: true });
  });
});

describe('backoff', () => {
  it('grows exponentially with ±20% jitter and caps at 6 h', () => {
    expect(computeBackoffMs(1, () => 0.5)).toBe(5_000);
    expect(computeBackoffMs(2, () => 0.5)).toBe(10_000);
    expect(computeBackoffMs(3, () => 0)).toBe(16_000);
    expect(computeBackoffMs(3, () => 1)).toBe(24_000);
    expect(computeBackoffMs(40, () => 0.5)).toBe(6 * 3_600_000);
    expect(OUTBOX_MAX_ATTEMPTS).toBe(12);
  });
});

describe('misc pure helpers', () => {
  it('synthetic email is deterministic, non-routable and independent of the claimed email', () => {
    const e = syntheticEmail('https://iss', 'sub-1', '12345678-aaaa');
    expect(e).toMatch(/^[0-9a-f]{24}@12345678\.federated\.invalid$/);
    expect(syntheticEmail('https://iss', 'sub-1', '12345678-aaaa')).toBe(e);
    expect(syntheticEmail('https://iss', 'sub-2', '12345678-aaaa')).not.toBe(e);
  });
  it('cursor round-trips and rejects garbage', () => {
    const d = new Date('2026-11-29T10:00:00.123Z');
    expect(decodeCursor(encodeCursor(d, 'id-1'))).toEqual({ createdAt: d, id: 'id-1' });
    expect(decodeCursor('%%%')).toBeNull();
    expect(decodeCursor(Buffer.from('[1]').toString('base64url'))).toBeNull();
  });
  it('NoraMedi role map incl. ASSISTANT/DENTIST and unknown roles', () => {
    expect(mapNoraMediRole('DENTIST')).toBe('PRACTITIONER');
    expect(mapNoraMediRole('ASSISTANT')).toBe('ASSISTANT');
    expect(mapNoraMediRole('RECEPTIONIST')).toBe('FRONT_DESK');
    expect(mapNoraMediRole('BILLING')).toBe('FINANCE');
    expect(mapNoraMediRole('CLINIC_MANAGER')).toBe('SITE_MANAGER');
    for (const r of ['dentist', 'ADMIN', '__proto__', 'constructor', 'toString', '']) expect(mapNoraMediRole(r)).toBeNull();
  });
  it('integration source key', () => {
    expect(integrationSource({ kind: 'NORAMEDI', id: 'abcdef12-0000' })).toBe('noramedi');
    expect(integrationSource({ kind: 'PARTNER', id: 'abcdef12-0000' })).toBe('partner-abcdef12');
  });
  it('subject redaction', () => {
    const erased = new Set([hashSubjectRef('a')]);
    expect(redactSubjectRef('a', erased)).toBeNull();
    expect(redactSubjectRef('b', erased)).toBe('b');
    expect(redactSubjectRef(null, erased)).toBeNull();
  });
  it('aggregation sums per item and drops non-positive; request hash is key-order independent', () => {
    expect(aggregateRequirements([{ itemId: 'a', quantity: 1 }, { itemId: 'a', quantity: 2 }, { itemId: 'b', quantity: 0 }, { itemId: 'c', quantity: -1 }, { itemId: 'd', quantity: NaN }])).toEqual([{ itemId: 'a', quantity: 3 }]);
    expect(requestHash({ a: 1, b: { c: 2, d: [1, { x: 1, y: 2 }] } })).toBe(requestHash({ b: { d: [1, { y: 2, x: 1 }], c: 2 }, a: 1 }));
    expect(requestHash({ a: 1 })).not.toBe(requestHash({ a: 2 }));
    expect(requestHash({ a: 1, b: undefined })).toBe(requestHash({ a: 1 }));
  });
});

describe('grantedServiceScopes: explicit allowlist (L6)', () => {
  const all = ['stock.consume', 'stock.read', 'stock.cost.read', 'stock.commit', 'stock.release', 'stock.reverse'];
  it('empty client.scopes means NO service scope for a partner', () => {
    expect(grantedServiceScopes({ scopes: [], kind: 'PARTNER' }, all)).toEqual([]);
  });
  it('intersects requested scopes with the client allowlist', () => {
    expect(grantedServiceScopes({ scopes: ['stock.read'], kind: 'PARTNER' }, all)).toEqual(['stock.read']);
    expect(grantedServiceScopes({ scopes: ['stock.read'], kind: 'NORAMEDI' }, ['stock.consume'])).toEqual([]);
  });
  it('legacy first-party exception: a NORAMEDI client with empty scopes keeps the full set (deprecated)', () => {
    expect(grantedServiceScopes({ scopes: [], kind: 'NORAMEDI' }, all)).toEqual(all);
    expect(grantedServiceScopes({ scopes: [], kind: 'NORAMEDI' }, ['bogus'])).toEqual([]);
  });
});
