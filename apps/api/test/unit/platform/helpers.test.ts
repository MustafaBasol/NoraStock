import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  clampLimit,
  createRateLimiter,
  decodeCursor,
  encodeCursor,
  isFederatedEmail,
  isReservedEmail,
  maskEmail,
  slugify,
  validatePublicKeyPem,
} from '../../../src/platform/helpers.js';

describe('maskEmail', () => {
  it('keeps only the first character and the domain', () => {
    expect(maskEmail('jane.doe@example.com')).toBe('j***@example.com');
    expect(maskEmail('a@b.co')).toBe('a***@b.co');
    expect(maskEmail('garbage')).toBe('***');
  });
});

describe('slugify', () => {
  it('is ascii, lowercase, Turkish aware and never empty', () => {
    expect(slugify('Nora Demo Dental')).toBe('nora-demo-dental');
    expect(slugify('Şube Klinik İstanbul ığ')).toBe('sube-klinik-istanbul-ig');
    expect(slugify('  ***  ')).toBe('org');
    expect(slugify('A'.repeat(100)).length).toBeLessThanOrEqual(48);
  });
});

describe('email classes', () => {
  it('detects federated and service addresses', () => {
    expect(isFederatedEmail('sub@noramedi.federated.invalid')).toBe(true);
    expect(isFederatedEmail('sub@example.com')).toBe(false);
    expect(isReservedEmail('apikey-1@service.norastock.invalid')).toBe(true);
    expect(isReservedEmail('x@test.norastock.invalid')).toBe(false);
  });
});

describe('createRateLimiter', () => {
  it('blocks after max hits within the window, resets after the window and on reset()', () => {
    let now = 1_000;
    const rl = createRateLimiter({ max: 3, windowMs: 1000, now: () => now });
    for (let i = 0; i < 3; i++) {
      expect(rl.isBlocked('k')).toBe(false);
      rl.hit('k');
    }
    expect(rl.isBlocked('k')).toBe(true);
    expect(rl.isBlocked('other')).toBe(false);
    expect(rl.retryAfterSeconds('k')).toBe(1);
    now += 1001;
    expect(rl.isBlocked('k')).toBe(false);
    rl.hit('k');
    rl.hit('k');
    rl.hit('k');
    expect(rl.isBlocked('k')).toBe(true);
    rl.reset('k');
    expect(rl.isBlocked('k')).toBe(false);
  });
});

describe('validatePublicKeyPem', () => {
  const pem = (t: 'ec' | 'rsa', o: object): string =>
    (generateKeyPairSync(t as 'ec', o as never) as unknown as { publicKey: import('node:crypto').KeyObject }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
  it('accepts EC P-256 and RSA >= 2048', () => {
    expect(validatePublicKeyPem(pem('ec', { namedCurve: 'prime256v1' }))).toMatchObject({ ok: true, type: 'EC-P256' });
    expect(validatePublicKeyPem(pem('rsa', { modulusLength: 2048 }))).toMatchObject({ ok: true, type: 'RSA' });
  });
  it('rejects other curves, small RSA and junk', () => {
    expect(validatePublicKeyPem(pem('ec', { namedCurve: 'secp384r1' })).ok).toBe(false);
    expect(validatePublicKeyPem(pem('rsa', { modulusLength: 1024 })).ok).toBe(false);
    expect(validatePublicKeyPem('-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----').ok).toBe(false);
  });
});

describe('cursor helpers', () => {
  it('round-trips and rejects garbage', () => {
    const c = encodeCursor({ id: 'x', createdAt: '2026-01-01T00:00:00.000Z' });
    expect(decodeCursor(c)).toEqual({ id: 'x', createdAt: '2026-01-01T00:00:00.000Z' });
    expect(decodeCursor('%%%')).toBeNull();
    expect(decodeCursor(undefined)).toBeNull();
    expect(clampLimit('500', 50, 200)).toBe(200);
    expect(clampLimit('abc')).toBe(50);
    expect(clampLimit('0')).toBe(50);
  });
});
