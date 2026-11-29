// The local-E2E loopback seam is deliberately narrower than "private": loopback only, never in production.
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_EGRESS_POLICY, isLoopbackAddress, resolveVetted, validateWebhookUrlSyntax, type EgressPolicy } from '../../../src/lib/ssrf/safeOutbound.js';

const SEAM: EgressPolicy = { ...DEFAULT_EGRESS_POLICY, allowHttp: true, allowedPorts: 'any', allowLoopbackOnly: true };
const resolveTo = (...addrs: string[]) => async () => addrs.map((a) => ({ address: a, family: a.includes(':') ? 6 : 4 }));

describe('loopback E2E seam', () => {
  const env = process.env.NODE_ENV;
  afterEach(() => { process.env.NODE_ENV = env; });

  it('classifies loopback narrowly', () => {
    for (const ip of ['127.0.0.1', '127.255.1.2', '::1', '::ffff:127.0.0.1']) expect(isLoopbackAddress(ip)).toBe(true);
    for (const ip of ['10.0.0.1', '169.254.169.254', '192.168.1.1', '172.16.0.1', '100.64.0.1', '0.0.0.0', 'fe80::1', 'fc00::1', '::ffff:10.0.0.1', '8.8.8.8']) expect(isLoopbackAddress(ip)).toBe(false);
  });

  it('accepts a loopback receiver on any port, by literal and by DNS', async () => {
    const lit = validateWebhookUrlSyntax('http://127.0.0.1:53817/hook', SEAM);
    expect(await resolveVetted(lit, SEAM)).toEqual({ address: '127.0.0.1', family: 4 });
    const named = validateWebhookUrlSyntax('http://receiver.local:40001/hook', SEAM);
    expect((await resolveVetted(named, SEAM, resolveTo('127.0.0.1'))).address).toBe('127.0.0.1');
  });

  it('keeps every other non-public class blocked (metadata, RFC 1918, CGNAT, link-local, ULA, mixed answers)', async () => {
    for (const u of ['http://169.254.169.254/latest/meta-data', 'http://10.0.0.5:8080/x', 'http://192.168.0.10/x', 'http://[fc00::1]/x', 'http://[fe80::1]/x', 'http://100.64.1.1/x', 'http://0.0.0.0/x']) {
      expect(() => validateWebhookUrlSyntax(u, SEAM)).toThrow(/url_ip_not_public/);
    }
    const named = validateWebhookUrlSyntax('http://rebind.example:4000/x', SEAM);
    await expect(resolveVetted(named, SEAM, resolveTo('127.0.0.1', '10.0.0.7'))).rejects.toThrow(/dns_resolves_non_public/);
    await expect(resolveVetted(named, SEAM, resolveTo('169.254.169.254'))).rejects.toThrow(/dns_resolves_non_public/);
  });

  it('is refused when NODE_ENV=production', () => {
    process.env.NODE_ENV = 'production';
    expect(() => validateWebhookUrlSyntax('http://127.0.0.1:1/x', SEAM)).toThrow(/refused in production/);
  });
});
