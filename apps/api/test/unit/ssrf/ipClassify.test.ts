import { describe, expect, it } from 'vitest';
import { classifyIp } from '../../../src/lib/ssrf/ipClassify.js';
import { validateWebhookUrlSyntax, DEFAULT_EGRESS_POLICY, EgressBlockedError } from '../../../src/lib/ssrf/safeOutbound.js';

const BLOCKED_IPS = [
  // IPv4
  '0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.127.255.255', '127.0.0.1', '127.255.255.254',
  '169.254.169.254', '169.254.0.1', '172.16.0.1', '172.31.255.255', '192.0.0.1', '192.0.0.171', '192.0.2.1', '192.88.99.1',
  '192.168.0.1', '192.168.255.255', '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.7', '224.0.0.1', '239.255.255.255',
  '240.0.0.1', '255.255.255.254', '255.255.255.255',
  // IPv6 basics
  '::', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'febf::1', 'fec0::1', 'ff02::1', 'ff00::', '100::1', '100::',
  // mapped / compat / NAT64 / 6to4 / Teredo
  '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.1.2.3', '::ffff:a9fe:a9fe', '::ffff:169.254.169.254', '::ffff:192.168.1.1', '::ffff:0.0.0.0',
  '::127.0.0.1', '::8.8.8.8', '::0.0.0.2',
  '64:ff9b::7f00:1', '64:ff9b::127.0.0.1', '64:ff9b::a9fe:a9fe', '64:ff9b::10.0.0.1', '64:ff9b:1::1', '64:ff9b:1:2:3:4:5:6',
  '2002:7f00:1::', '2002:a9fe:a9fe::1', '2002:0a00:0001::', '2002:c0a8:0101::1',
  '2001::1', '2001:0:4136:e378:8000:63bf:3fff:fdd2', '2001:1::1', '2001:db8::1', '2001:db8:ffff::', '3fff::1',
  '5f00::1', '4000::1', '8000::1', 'e000::1',
  // bracketed / zone
  '[::1]', 'fe80::1%eth0', '[fe80::1%25eth0]',
  // junk fails closed
  '', 'localhost', 'example.com', '1.2.3', '1.2.3.4.5', '256.1.1.1', 'gggg::1',
];

const PUBLIC_IPS = [
  '1.1.1.1', '8.8.8.8', '93.184.216.34', '100.63.255.255', '100.128.0.1', '172.15.255.255', '172.32.0.1', '169.253.1.1',
  '192.0.1.1', '192.167.1.1', '198.17.255.255', '198.20.0.1', '223.255.255.254', '11.0.0.1', '126.255.255.255', '128.0.0.1',
  '2606:4700:4700::1111', '2001:4860:4860::8888', '2a00:1450:4001::1', '2001:200::1',
  '::ffff:8.8.8.8', '64:ff9b::808:808', '2002:0808:0808::1',
];

describe('classifyIp vector table', () => {
  it.each(BLOCKED_IPS)('blocks %s', (ip) => {
    expect(classifyIp(ip).public).toBe(false);
  });
  it.each(PUBLIC_IPS)('allows %s', (ip) => {
    expect(classifyIp(ip)).toEqual({ public: true });
  });
  it('reports embedded-address reasons for transition mechanisms', () => {
    expect(classifyIp('::ffff:127.0.0.1')).toEqual({ public: false, reason: 'ipv4_mapped_loopback' });
    expect(classifyIp('64:ff9b::a9fe:a9fe')).toEqual({ public: false, reason: 'nat64_link_local_metadata' });
    expect(classifyIp('2002:7f00:1::')).toEqual({ public: false, reason: '6to4_loopback' });
  });
});

const policy = { ...DEFAULT_EGRESS_POLICY, allowHttp: false };
const reason = (raw: string, p = policy) => {
  try {
    validateWebhookUrlSyntax(raw, p);
    return 'OK';
  } catch (e) {
    expect(e).toBeInstanceOf(EgressBlockedError);
    return (e as EgressBlockedError).code;
  }
};

describe('URL syntax + literal encodings (WHATWG-normalised)', () => {
  it.each([
    // every spelling of 127.0.0.1 / metadata the URL parser normalises
    'https://2130706433/', 'https://0x7f000001/', 'https://0x7f.1/', 'https://127.1/', 'https://127.0.1/', 'https://0177.0.0.1/',
    'https://017700000001/', 'https://0x7f.0x0.0x0.0x1/', 'https://127.000.000.001/', 'https://[::1]/', 'https://[0:0:0:0:0:0:0:1]/',
    'https://[::ffff:127.0.0.1]/', 'https://[::ffff:7f00:1]/', 'https://[0:0:0:0:0:ffff:7f00:1]/', 'https://2852039166/', 'https://0xa9fea9fe/',
    'https://169.254.169.254/', 'https://[fe80::1]/', 'https://[fd00::1]/', 'https://[64:ff9b::7f00:1]/', 'https://[2002:7f00:1::]/',
    'https://0/', 'https://0.0.0.0/', 'https://10.1.1.1:443/', 'https://[::]/', 'https://3232235521/', 'https://1.1/' /* 1.0.0.1 is public: asserted below */,
  ].filter((u) => u !== 'https://1.1/'))('blocks literal %s', (u) => {
    expect(reason(u)).toBe('url_ip_not_public');
  });
  it('short public literals normalise to a public address and pass the literal check', () => {
    expect(reason('https://1.1/')).toBe('OK');
    expect(reason('https://16843009/')).toBe('OK'); // 1.1.1.1
  });
  it.each([
    ['file:///etc/passwd', 'url_scheme_not_allowed'], ['gopher://example.com/', 'url_scheme_not_allowed'], ['data:text/plain,hi', 'url_scheme_not_allowed'],
    ['ftp://example.com/', 'url_scheme_not_allowed'], ['javascript:alert(1)', 'url_scheme_not_allowed'], ['ws://example.com/', 'url_scheme_not_allowed'],
    ['http://example.com/', 'url_scheme_not_allowed'], // allowHttp=false
    ['https://user@example.com/', 'url_userinfo_not_allowed'], ['https://user:pw@example.com/', 'url_userinfo_not_allowed'], ['https://:pw@example.com/', 'url_userinfo_not_allowed'],
    ['https://example.com/#frag', 'url_fragment_not_allowed'], ['https://example.com/a#', 'url_fragment_not_allowed'],
    ['https://example.com:8443/', 'url_port_not_allowed'], ['https://example.com:22/', 'url_port_not_allowed'], ['https://example.com:80/', 'url_port_not_allowed'],
    ['', 'url_invalid'], ['https://', 'url_invalid'], ['not a url', 'url_invalid'], ['//example.com', 'url_invalid'], ['https://exa mple.com/', 'url_invalid'],
    [' https://example.com/', 'url_invalid'], ['https://example.com/\n', 'url_invalid'], ['https://exa\tmple.com/', 'url_invalid'],
    ['https://[::1', 'url_invalid'], ['https://256.256.256.256/', 'url_invalid'], ['https://1.2.3.4.5/', 'url_invalid'],
    ['https://[fe80::1%25eth0]/', 'url_invalid'], // WHATWG rejects zone ids
  ])('rejects %s -> %s', (u, code) => {
    expect(reason(u)).toBe(code);
  });
  it('accepts ordinary public https destinations and honours the port allowlist / http flag', () => {
    expect(reason('https://hooks.example.com/a/b?x=1')).toBe('OK');
    expect(reason('https://hooks.example.com:443/')).toBe('OK');
    expect(reason('https://hooks.example.com:8443/', { ...policy, allowedPorts: [8443] })).toBe('OK');
    expect(reason('https://hooks.example.com:9443/', { ...policy, allowedPorts: [8443] })).toBe('url_port_not_allowed');
    expect(reason('http://hooks.example.com/', { ...policy, allowHttp: true })).toBe('OK');
    expect(reason('http://hooks.example.com:8080/', { ...policy, allowHttp: true })).toBe('url_port_not_allowed');
    expect(reason('https://hooks.example.com:1/', { ...policy, allowedPorts: 'any' })).toBe('OK');
  });
  it('the loopback seam is refused in production', () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(() => validateWebhookUrlSyntax('https://127.0.0.1/', { ...policy, allowPrivateNetworks: true })).toThrow(/test-only/);
    } finally {
      process.env.NODE_ENV = prev;
    }
  });
});
