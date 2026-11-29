/**
 * unitMaterialization.vitest.test.ts — EPIC-05-TRACE-UNIT-001-R3 review fix.
 *
 * Covers `newMaterializationRequestId()` under every Web Crypto surface a
 * production browser embedding could actually present. The review finding
 * this defends against: the previous implementation called
 * `crypto.getRandomValues` unconditionally once `randomUUID` was absent,
 * which threw (rather than fell back) the moment `globalThis.crypto` itself
 * was missing — the split confirmation would never have opened at all.
 */

import { afterEach, describe, expect, it } from 'vitest';

import { newMaterializationRequestId } from '../unitMaterialization';

const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

const originalCrypto = globalThis.crypto;

afterEach(() => {
  Object.defineProperty(globalThis, 'crypto', {
    value: originalCrypto,
    configurable: true,
    writable: true,
  });
});

function stubCrypto(value: unknown) {
  Object.defineProperty(globalThis, 'crypto', {
    value,
    configurable: true,
    writable: true,
  });
}

describe('newMaterializationRequestId', () => {
  it('uses crypto.randomUUID when available, and the result satisfies the backend requestId pattern', () => {
    const id = newMaterializationRequestId();
    expect(id).toMatch(REQUEST_ID_PATTERN);
    // The hyphens randomUUID() would produce are stripped — this is a
    // command key, not a display-formatted UUID.
    expect(id).not.toContain('-');
  });

  it('falls back to crypto.getRandomValues when randomUUID is absent', () => {
    stubCrypto({
      getRandomValues: (arr: Uint8Array) => {
        for (let i = 0; i < arr.length; i += 1) arr[i] = i;
        return arr;
      },
    });
    const id = newMaterializationRequestId();
    expect(id).toMatch(REQUEST_ID_PATTERN);
    expect(id).toBe('000102030405060708090a0b0c0d0e0f');
  });

  it('never throws when Web Crypto is entirely unavailable, and still returns a valid requestId', () => {
    stubCrypto(undefined);
    expect(() => newMaterializationRequestId()).not.toThrow();
    const id = newMaterializationRequestId();
    expect(id).toMatch(REQUEST_ID_PATTERN);
  });

  it('mints a fresh key on every call even in the no-crypto fallback', () => {
    stubCrypto(undefined);
    const a = newMaterializationRequestId();
    const b = newMaterializationRequestId();
    expect(a).not.toBe(b);
  });
});
