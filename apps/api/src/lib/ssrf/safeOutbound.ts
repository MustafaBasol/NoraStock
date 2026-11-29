/**
 * SSRF-safe outbound HTTP(S) for webhook delivery.
 *
 *  1. Parse with the WHATWG URL parser only (it normalises decimal / octal / hex / short
 *     IPv4 literals and bracketed IPv6, so classification sees the real address).
 *  2. Reject non-http(s), userinfo, fragments, empty host, disallowed ports, http when not enabled.
 *  3. Resolve with dns.lookup({all, verbatim}); reject if ANY address is non-public.
 *  4. Connect to the exact vetted IP through a pinned `lookup`; Host / SNI / certificate
 *     verification keep using the original hostname (DNS-rebinding safe; TLS verification ON).
 *  5. Never follow redirects, hard connect + total timeouts, capped response read.
 *
 * Nothing is cached: every call re-validates. The loopback seam
 * (`allowPrivateNetworks`) is a code-level option that is refused when NODE_ENV=production
 * and is never derived from environment configuration.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { isIP } from 'node:net';
import { classifyIp, stripHostBrackets } from './ipClassify.js';

export type ResolvedAddress = { address: string; family: number };
export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

export type EgressPolicy = {
  /** Allow plain http (non-production only; production config refuses it at startup). */
  allowHttp: boolean;
  /** Extra permitted ports besides the scheme default (443 / 80). 'any' disables the port policy (tests only). */
  allowedPorts: readonly number[] | 'any';
  connectTimeoutMs: number;
  totalTimeoutMs: number;
  maxResponseBytes: number;
  /** TEST-ONLY seam: skip the public-address requirement. Throws when NODE_ENV=production. */
  allowPrivateNetworks?: boolean;
  /**
   * LOCAL E2E seam (config OUTBOUND_WEBHOOK_ALLOW_LOOPBACK_FOR_LOCAL_E2E, development/test only): loopback addresses
   * (127.0.0.0/8, ::1, IPv4-mapped loopback) are accepted; every other non-public class stays blocked. Throws in production.
   */
  allowLoopbackOnly?: boolean;
};

/** Loopback only - deliberately narrower than "private". */
export function isLoopbackAddress(ip: string): boolean {
  const v = ip.toLowerCase();
  if (v === '::1') return true;
  const mapped = v.startsWith('::ffff:') ? v.slice(7) : v;
  return isIP(mapped) === 4 && mapped.split('.')[0] === '127';
}

function nonPublicAllowed(ip: string, policy: EgressPolicy): boolean {
  return policy.allowLoopbackOnly === true && isLoopbackAddress(ip);
}

export const DEFAULT_EGRESS_POLICY: EgressPolicy = {
  allowHttp: false,
  allowedPorts: [],
  connectTimeoutMs: 5_000,
  totalTimeoutMs: 10_000,
  maxResponseBytes: 64 * 1024,
};

export type UrlRejectCode =
  | 'url_invalid'
  | 'url_scheme_not_allowed'
  | 'url_userinfo_not_allowed'
  | 'url_fragment_not_allowed'
  | 'url_host_empty'
  | 'url_port_not_allowed'
  | 'url_ip_not_public'
  | 'dns_resolves_non_public';

export class EgressBlockedError extends Error {
  constructor(public readonly code: UrlRejectCode, public readonly detail?: string) {
    super(detail ? `${code}:${detail}` : code);
    this.name = 'EgressBlockedError';
  }
}

function assertPolicySane(policy: EgressPolicy): void {
  if (policy.allowPrivateNetworks && process.env.NODE_ENV === 'production') {
    throw new Error('allowPrivateNetworks is a test-only seam and is refused in production');
  }
  if (policy.allowLoopbackOnly && process.env.NODE_ENV === 'production') {
    throw new Error('allowLoopbackOnly is a local E2E seam and is refused in production');
  }
}

export type VettedUrl = { url: URL; hostname: string; port: number; isHttps: boolean; ipLiteral: string | null };

/** Syntax + literal-IP validation (no DNS). Throws EgressBlockedError. */
export function validateWebhookUrlSyntax(raw: string, policy: EgressPolicy): VettedUrl {
  assertPolicySane(policy);
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048 || /[\u0000- \u007f]/.test(raw)) throw new EgressBlockedError('url_invalid');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new EgressBlockedError('url_invalid');
  }
  const isHttps = url.protocol === 'https:';
  if (!isHttps && url.protocol !== 'http:') throw new EgressBlockedError('url_scheme_not_allowed', url.protocol.replace(':', ''));
  if (!isHttps && !policy.allowHttp) throw new EgressBlockedError('url_scheme_not_allowed', 'http');
  if (url.username !== '' || url.password !== '') throw new EgressBlockedError('url_userinfo_not_allowed');
  if (url.hash !== '' || raw.includes('#')) throw new EgressBlockedError('url_fragment_not_allowed');
  const hostname = stripHostBrackets(url.hostname);
  if (hostname === '') throw new EgressBlockedError('url_host_empty');
  const port = url.port === '' ? (isHttps ? 443 : 80) : Number(url.port);
  const defaultPort = isHttps ? 443 : 80;
  if (policy.allowedPorts !== 'any' && port !== defaultPort && !policy.allowedPorts.includes(port)) {
    throw new EgressBlockedError('url_port_not_allowed', String(port));
  }
  const ipLiteral = isIP(hostname) ? hostname : null;
  if (ipLiteral && !policy.allowPrivateNetworks) {
    const v = classifyIp(ipLiteral);
    if (!v.public && !nonPublicAllowed(ipLiteral, policy)) throw new EgressBlockedError('url_ip_not_public', v.reason);
  }
  return { url, hostname, port, isHttps, ipLiteral };
}

export const systemResolver: Resolver = async (hostname) => {
  const rows = await dnsLookup(hostname, { all: true, verbatim: true });
  return rows.map((r) => ({ address: r.address, family: r.family }));
};

export class DnsResolutionError extends Error {
  constructor(public readonly cause_code: string) {
    super(`dns_${cause_code}`);
    this.name = 'DnsResolutionError';
  }
}

/** Resolve and vet. Returns the single address the connection must be pinned to. */
export async function resolveVetted(v: VettedUrl, policy: EgressPolicy, resolver: Resolver = systemResolver): Promise<ResolvedAddress> {
  if (v.ipLiteral) return { address: v.ipLiteral, family: isIP(v.ipLiteral) };
  let rows: ResolvedAddress[];
  try {
    rows = await resolver(v.hostname);
  } catch (e) {
    throw new DnsResolutionError((e as { code?: string }).code ?? 'error');
  }
  if (rows.length === 0) throw new DnsResolutionError('NODATA');
  if (!policy.allowPrivateNetworks) {
    for (const r of rows) {
      const verdict = classifyIp(r.address);
      if (!verdict.public && !nonPublicAllowed(r.address, policy)) throw new EgressBlockedError('dns_resolves_non_public', verdict.reason);
    }
  }
  return rows[0]!;
}

export type SafePostInput = {
  url: string;
  headers: Record<string, string>;
  body: string;
  policy?: EgressPolicy;
  resolver?: Resolver;
};

export type SafePostResult =
  | { ok: true; status: number; bodyTruncated: boolean }
  | { ok: false; kind: 'blocked'; code: UrlRejectCode; detail?: string }
  | { ok: false; kind: 'network'; code: string };

/** POST once. Never follows redirects. Never throws for network/policy errors. */
export async function safePost(input: SafePostInput): Promise<SafePostResult> {
  const policy = input.policy ?? DEFAULT_EGRESS_POLICY;
  let vetted: VettedUrl;
  let target: ResolvedAddress;
  try {
    vetted = validateWebhookUrlSyntax(input.url, policy);
    target = await resolveVetted(vetted, policy, input.resolver);
  } catch (e) {
    if (e instanceof EgressBlockedError) return { ok: false, kind: 'blocked', code: e.code, ...(e.detail ? { detail: e.detail } : {}) };
    if (e instanceof DnsResolutionError) return { ok: false, kind: 'network', code: e.message };
    throw e;
  }
  return pinnedRequest(vetted, target, input, policy);
}

function pinnedRequest(v: VettedUrl, target: ResolvedAddress, input: SafePostInput, policy: EgressPolicy): Promise<SafePostResult> {
  return new Promise((resolve) => {
    let settled = false;
    let status: number | null = null;
    let truncated = false;
    let connectTimer: NodeJS.Timeout | undefined;
    let totalTimer: NodeJS.Timeout | undefined;
    const finish = (r: SafePostResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(totalTimer);
      req.destroy();
      resolve(r);
    };
    const pinned: LookupFunction = (_host, opts, cb) => {
      // Always answer with the vetted address, whatever the caller asks for.
      if ((opts as { all?: boolean }).all) (cb as unknown as (e: null, a: ResolvedAddress[]) => void)(null, [{ address: target.address, family: target.family }]);
      else cb(null, target.address, target.family);
    };
    const mod = v.isHttps ? https : http;
    const bodyBuf = Buffer.from(input.body, 'utf8');
    const req = mod.request({
      method: 'POST',
      hostname: v.hostname, // original name: Host header, SNI and certificate verification
      port: v.port,
      path: `${v.url.pathname}${v.url.search}`,
      headers: { ...input.headers, 'content-length': String(bodyBuf.length) },
      lookup: pinned,
      agent: false,
      ...(v.isHttps ? { rejectUnauthorized: true } : {}),
    });
    connectTimer = setTimeout(() => finish({ ok: false, kind: 'network', code: 'connect_timeout' }), policy.connectTimeoutMs);
    totalTimer = setTimeout(() => {
      // A status line already received counts; only the (irrelevant) body was slow.
      if (status !== null) finish({ ok: true, status, bodyTruncated: true });
      else finish({ ok: false, kind: 'network', code: 'timeout' });
    }, policy.totalTimeoutMs);
    req.on('socket', (socket) => {
      // Fresh socket per request (agent: false): wait for TCP (http) or TLS (https) establishment.
      socket.once(v.isHttps ? 'secureConnect' : 'connect', () => clearTimeout(connectTimer));
    });
    req.on('response', (res) => {
      status = res.statusCode ?? 0;
      let read = 0;
      res.on('data', (chunk: Buffer) => {
        read += chunk.length;
        if (read > policy.maxResponseBytes) {
          truncated = true;
          res.destroy();
          finish({ ok: true, status: status!, bodyTruncated: true });
        }
      });
      res.on('end', () => finish({ ok: true, status: status!, bodyTruncated: truncated }));
      res.on('error', () => finish({ ok: true, status: status!, bodyTruncated: true }));
      res.on('close', () => finish({ ok: true, status: status!, bodyTruncated: truncated }));
    });
    req.on('error', (e: NodeJS.ErrnoException) => finish({ ok: false, kind: 'network', code: e.code ?? 'error' }));
    req.end(bodyBuf);
  });
}
