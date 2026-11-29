import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DEFAULT_EGRESS_POLICY, safePost, type EgressPolicy, type Resolver } from '../../../src/lib/ssrf/safeOutbound.js';
import { assertWebhookUrlAllowed } from '../../../src/lib/ssrf/egressPolicy.js';

// TEST-ONLY loopback seam: a code option, refused when NODE_ENV=production, not reachable from configuration.
const LOOP: EgressPolicy = { ...DEFAULT_EGRESS_POLICY, allowHttp: true, allowedPorts: 'any', allowPrivateNetworks: true, connectTimeoutMs: 1_000, totalTimeoutMs: 1_500 };
const PROD_LIKE: EgressPolicy = { ...DEFAULT_EGRESS_POLICY, allowHttp: true, allowedPorts: 'any' }; // seam OFF

let server: Server;
let port: number;
let hits: Array<{ host: string | undefined; url: string | undefined; body: string }>;
let handler: (req: IncomingMessage, res: ServerResponse) => void;

beforeEach(async () => {
  hits = [];
  handler = (_req, res) => { res.statusCode = 200; res.end('ok'); };
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { hits.push({ host: req.headers.host, url: req.url, body: Buffer.concat(chunks).toString() }); handler(req, res); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterEach(() => { server.closeAllConnections(); return new Promise<void>((r) => server.close(() => r())); });

const post = (url: string, o: { policy?: EgressPolicy; resolver?: Resolver } = {}) =>
  safePost({ url, headers: { 'content-type': 'application/json' }, body: '{"a":1}', policy: o.policy ?? LOOP, ...(o.resolver ? { resolver: o.resolver } : {}) });
const to = (addr: string, family = 4): Resolver => async () => [{ address: addr, family }];

describe('safePost: pinned connection', () => {
  it('connects to the vetted IP while Host stays the original hostname (no second resolution)', async () => {
    const r = await post(`http://hook.example.test:${port}/p?q=1`, { resolver: to('127.0.0.1') });
    expect(r).toMatchObject({ ok: true, status: 200 });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ host: `hook.example.test:${port}`, url: '/p?q=1', body: '{"a":1}' });
  });

  it('DNS rebinding: public answer first, private afterwards -> every delivery re-resolves and the private one is blocked', async () => {
    let n = 0;
    const rebinding: Resolver = async () => (++n === 1 ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]);
    // First call is vetted public (connect would go to the public IP: stop at policy level by using seam-off + bogus port policy).
    const first = await safePost({ url: 'https://hook.example.test:444/x', headers: {}, body: '{}', policy: { ...PROD_LIKE, allowedPorts: [444] }, resolver: rebinding });
    expect(first.ok === false && first.kind === 'blocked').toBe(false); // passed the policy; failed (or not) only at network level
    const second = await safePost({ url: `http://hook.example.test:${port}/x`, headers: {}, body: '{}', policy: PROD_LIKE, resolver: rebinding });
    expect(second).toMatchObject({ ok: false, kind: 'blocked', code: 'dns_resolves_non_public', detail: 'loopback' });
    expect(n).toBe(2);
    expect(hits).toHaveLength(0);
  }, 15_000);

  it.each([
    [[{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }], 'private_10'],
    [[{ address: '2606:4700::1111', family: 6 }, { address: '::1', family: 6 }], 'ipv6_unspecified_loopback_or_compat'],
    [[{ address: '93.184.216.34', family: 4 }, { address: '::ffff:169.254.169.254', family: 6 }], 'ipv4_mapped_link_local_metadata'],
    [[{ address: '64:ff9b::7f00:1', family: 6 }], 'nat64_loopback'],
  ])('mixed public + private answers are rejected as a whole (%#)', async (rows, detail) => {
    const r = await post(`http://hook.example.test:${port}/`, { policy: PROD_LIKE, resolver: async () => rows });
    expect(r).toMatchObject({ ok: false, kind: 'blocked', code: 'dns_resolves_non_public', detail });
    expect(hits).toHaveLength(0);
  });

  it('empty or failing resolution is a retryable network error, not a block', async () => {
    expect(await post(`http://x.test:${port}/`, { resolver: async () => [] })).toMatchObject({ ok: false, kind: 'network', code: 'dns_NODATA' });
    expect(await post(`http://x.test:${port}/`, { resolver: async () => { throw Object.assign(new Error('x'), { code: 'ENOTFOUND' }); } })).toMatchObject({ ok: false, kind: 'network', code: 'dns_ENOTFOUND' });
  });

  it('IP-literal loopback / metadata are blocked without any resolver or connection when the seam is off', async () => {
    for (const u of [`http://127.0.0.1:${port}/`, `http://2130706433:${port}/`, `http://[::1]:${port}/`, 'http://169.254.169.254/', `http://0x7f.1:${port}/`]) {
      expect(await post(u, { policy: PROD_LIKE })).toMatchObject({ ok: false, kind: 'blocked', code: 'url_ip_not_public' });
    }
    expect(hits).toHaveLength(0);
  });

  it.each(['file:///etc/passwd', 'gopher://127.0.0.1:70/_x', 'data:text/plain,x', 'ftp://127.0.0.1/x'])('refuses scheme %s', async (u) => {
    expect(await post(u)).toMatchObject({ ok: false, kind: 'blocked', code: 'url_scheme_not_allowed' });
  });
});

describe('safePost: response handling', () => {
  it('never follows redirects (redirect to the metadata endpoint is just a failed delivery)', async () => {
    handler = (_req, res) => { res.statusCode = 302; res.setHeader('location', 'http://169.254.169.254/latest/meta-data/'); res.end(); };
    const r = await post(`http://hook.example.test:${port}/`, { resolver: to('127.0.0.1') });
    expect(r).toMatchObject({ ok: true, status: 302 });
    expect(hits).toHaveLength(1);
  });

  it('caps and destroys an oversized response body', async () => {
    let destroyed = false;
    handler = (req, res) => {
      res.statusCode = 200;
      const chunk = Buffer.alloc(16 * 1024, 'a');
      const t = setInterval(() => res.write(chunk), 1);
      res.on('close', () => { destroyed = true; clearInterval(t); });
      req.socket.on('error', () => undefined);
    };
    const r = await post(`http://hook.example.test:${port}/`, { resolver: to('127.0.0.1') });
    expect(r).toMatchObject({ ok: true, status: 200, bodyTruncated: true });
    await new Promise((res) => setTimeout(res, 100));
    expect(destroyed).toBe(true);
  });

  it('total timeout: a server that never answers fails as "timeout"; a slow body after the status line still counts as the status', async () => {
    handler = () => { /* never respond */ };
    const t0 = Date.now();
    expect(await post(`http://hook.example.test:${port}/`, { resolver: to('127.0.0.1') })).toMatchObject({ ok: false, kind: 'network', code: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(3_000);
    handler = (_req, res) => { res.statusCode = 200; res.write('partial'); /* body never ends */ };
    expect(await post(`http://hook.example.test:${port}/`, { resolver: to('127.0.0.1') })).toMatchObject({ ok: true, status: 200, bodyTruncated: true });
  });

  it('connect timeout: an unroutable address fails as connect_timeout well before the total timeout', async () => {
    // 192.0.2.1 (TEST-NET-1) is non-public; allowed here only through the test seam. May fail fast (ENETUNREACH) in a sandbox.
    const r = await post('http://hook.example.test:81/', { policy: { ...LOOP, connectTimeoutMs: 300, totalTimeoutMs: 5_000 }, resolver: to('192.0.2.1') });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(['connect_timeout', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED']).toContain(r.kind === 'network' ? r.code : 'x');
  });

  it('connection refused is a retryable network error carrying only the error code', async () => {
    expect(await post('http://127.0.0.1:1/h')).toMatchObject({ ok: false, kind: 'network', code: 'ECONNREFUSED' });
  });
});

describe('assertWebhookUrlAllowed (registration)', () => {
  const pol: EgressPolicy = { ...DEFAULT_EGRESS_POLICY };
  const code = async (u: string, resolver?: Resolver) => {
    try { await assertWebhookUrlAllowed(u, { policy: pol, dnsCheck: true, ...(resolver ? { resolver } : {}) }); return 'OK'; }
    catch (e) { return `${(e as { code: string }).code}/${((e as { details?: { reason?: string } }).details?.reason) ?? ''}`; }
  };
  it('rejects literals, bad schemes and hostnames resolving to private space; tolerates unresolvable names', async () => {
    expect(await code('https://127.0.0.1/')).toBe('WEBHOOK_URL_BLOCKED/url_ip_not_public');
    expect(await code('http://example.com/')).toBe('WEBHOOK_URL_BLOCKED/url_scheme_not_allowed');
    expect(await code('nope')).toBe('WEBHOOK_URL_INVALID/url_invalid');
    expect(await code('https://evil.example.test/', to('10.0.0.1'))).toBe('WEBHOOK_URL_BLOCKED/dns_resolves_non_public');
    expect(await code('https://ok.example.test/', to('93.184.216.34'))).toBe('OK');
    expect(await code('https://later.example.test/', async () => { throw Object.assign(new Error('x'), { code: 'ENOTFOUND' }); })).toBe('OK');
  });
});
