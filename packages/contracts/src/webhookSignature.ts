/**
 * Webhook signature helpers (server-side / receiver-side, Node only).
 * NOT re-exported from the contracts index so browser bundles stay clean:
 *   import { signWebhook, verifyWebhookSignature } from '@norastock/contracts/webhook-signature';
 *
 * Header format: `t=<unix seconds>,v1=<hex hmac_sha256(secret, `${t}.${rawBody}`)>`
 * (several `v1=` values are allowed to support secret rotation).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const WEBHOOK_DEFAULT_TOLERANCE_SECONDS = 300;

export function computeWebhookMac(secret: string, timestamp: number, rawBody: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

/** Returns the value of the `X-NoraStock-Signature` header. */
export function signWebhook(secret: string, rawBody: string, nowSeconds: number = Math.floor(Date.now() / 1000)): string {
  return `t=${nowSeconds},v1=${computeWebhookMac(secret, nowSeconds, rawBody)}`;
}

export type WebhookVerifyResult = { ok: true; timestamp: number } | { ok: false; reason: 'MALFORMED' | 'BAD_SIGNATURE' | 'STALE' };

/** Constant-time verification incl. replay window. Verify against the RAW body bytes as received. */
export function verifyWebhookSignature(
  secret: string,
  header: string | undefined | null,
  rawBody: string,
  opts: { toleranceSeconds?: number; nowSeconds?: number } = {},
): WebhookVerifyResult {
  if (!header) return { ok: false, reason: 'MALFORMED' };
  let t: number | null = null;
  const macs: string[] = [];
  for (const part of header.split(',')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't' && /^\d{1,12}$/.test(v)) t = Number(v);
    else if (k === 'v1' && /^[0-9a-f]{64}$/.test(v)) macs.push(v);
  }
  if (t === null || macs.length === 0) return { ok: false, reason: 'MALFORMED' };
  const expected = Buffer.from(computeWebhookMac(secret, t, rawBody), 'hex');
  const match = macs.some((m) => {
    const b = Buffer.from(m, 'hex');
    return b.length === expected.length && timingSafeEqual(b, expected);
  });
  if (!match) return { ok: false, reason: 'BAD_SIGNATURE' };
  const now = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - t) > (opts.toleranceSeconds ?? WEBHOOK_DEFAULT_TOLERANCE_SECONDS)) return { ok: false, reason: 'STALE' };
  return { ok: true, timestamp: t };
}
