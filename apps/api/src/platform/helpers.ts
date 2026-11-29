/**
 * Pure helpers for the standalone SaaS platform routes (no DB, unit-tested in
 * test/unit/platform).
 */
import { createPublicKey } from 'node:crypto';
import { z } from 'zod';

export const SERVICE_EMAIL_DOMAIN = 'service.norastock.invalid';
export const FEDERATED_EMAIL_SUFFIX = '.federated.invalid';

export const INDUSTRIES = ['GENERIC', 'HEALTHCARE', 'DENTAL', 'LABORATORY', 'BEAUTY', 'TECHNICAL_SERVICE', 'RETAIL', 'WAREHOUSE'] as const;

export const emailSchema = z.string().trim().toLowerCase().pipe(z.email().max(254));

export function isFederatedEmail(email: string): boolean {
  return email.toLowerCase().endsWith(FEDERATED_EMAIL_SUFFIX);
}

export function isReservedEmail(email: string): boolean {
  const e = email.toLowerCase();
  return isFederatedEmail(e) || e.endsWith(`@${SERVICE_EMAIL_DOMAIN}`);
}

/** `jane.doe@example.com` → `j***@example.com` (never reveals the local part). */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return '***';
  return `${email[0]}***${email.slice(at)}`;
}

/** ASCII URL slug (Turkish aware). Never empty. */
export function slugify(input: string): string {
  const s = input
    .replace(/ı/g, 'i')
    .replace(/İ/g, 'i')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return s.length > 0 ? s : 'org';
}

export type RateLimiter = {
  /** true when `key` has used up its budget in the current window. */
  isBlocked(key: string): boolean;
  /** Count one (failed) attempt. */
  hit(key: string): void;
  reset(key: string): void;
  retryAfterSeconds(key: string): number;
  clear(): void;
};

/** Fixed-window in-memory limiter (single-process; replace with a shared store when scaling out). */
export function createRateLimiter(opts: { max: number; windowMs: number; now?: () => number }): RateLimiter {
  const now = opts.now ?? Date.now;
  const buckets = new Map<string, { count: number; resetAt: number }>();
  const current = (key: string) => {
    const b = buckets.get(key);
    if (b && b.resetAt <= now()) {
      buckets.delete(key);
      return undefined;
    }
    return b;
  };
  return {
    isBlocked: (key) => (current(key)?.count ?? 0) >= opts.max,
    hit: (key) => {
      if (buckets.size > 20_000) {
        for (const [k, b] of buckets) if (b.resetAt <= now()) buckets.delete(k);
      }
      const b = current(key);
      if (b) b.count += 1;
      else buckets.set(key, { count: 1, resetAt: now() + opts.windowMs });
    },
    reset: (key) => void buckets.delete(key),
    retryAfterSeconds: (key) => {
      const b = current(key);
      return b ? Math.max(1, Math.ceil((b.resetAt - now()) / 1000)) : 0;
    },
    clear: () => buckets.clear(),
  };
}

export type PublicKeyCheck = { ok: true; spkiPem: string; type: 'EC-P256' | 'RSA' } | { ok: false; reason: string };

/** Accept EC P-256 or RSA >= 2048 public keys only; normalise to SPKI PEM. */
export function validatePublicKeyPem(pem: string): PublicKeyCheck {
  try {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType === 'ec') {
      const curve = key.asymmetricKeyDetails?.namedCurve;
      if (curve !== 'prime256v1' && curve !== 'P-256') return { ok: false, reason: 'EC key must use curve P-256' };
      return { ok: true, spkiPem: key.export({ type: 'spki', format: 'pem' }).toString(), type: 'EC-P256' };
    }
    if (key.asymmetricKeyType === 'rsa') {
      const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
      if (bits < 2048) return { ok: false, reason: 'RSA key must be at least 2048 bits' };
      return { ok: true, spkiPem: key.export({ type: 'spki', format: 'pem' }).toString(), type: 'RSA' };
    }
    return { ok: false, reason: 'Unsupported key type (EC P-256 or RSA >= 2048)' };
  } catch {
    return { ok: false, reason: 'Not a valid PEM public key' };
  }
}

/** Opaque keyset-pagination cursor: base64url(JSON). */
export function encodeCursor(value: Record<string, string>): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string | undefined): Record<string, string> | null {
  if (!cursor) return null;
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, string>;
    return null;
  } catch {
    return null;
  }
}

export function clampLimit(raw: unknown, def = 50, max = 200): number {
  const n = Number(Array.isArray(raw) ? raw[0] : raw);
  if (!Number.isFinite(n) || n < 1) return def;
  return Math.min(Math.floor(n), max);
}
