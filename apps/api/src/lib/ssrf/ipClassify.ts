/**
 * IP address classification for SSRF defence. Pure bit math, no hostname
 * heuristics, no dependencies. An address is "public" only if it is globally
 * routable unicast; everything else (private, loopback, link-local, metadata,
 * CGNAT, documentation, multicast, reserved, transition mechanisms embedding a
 * non-public IPv4) is rejected.
 */
import { isIP } from 'node:net';

export type IpVerdict = { public: true } | { public: false; reason: string };

const OK: IpVerdict = { public: true };
const no = (reason: string): IpVerdict => ({ public: false, reason });

/** [network (uint32), prefix length, reason] */
const V4_BLOCKS: ReadonlyArray<readonly [number, number, string]> = [
  [0x00000000, 8, 'this_network'],
  [0x0a000000, 8, 'private_10'],
  [0x64400000, 10, 'cgnat_100_64'],
  [0x7f000000, 8, 'loopback'],
  [0xa9fe0000, 16, 'link_local_metadata'],
  [0xac100000, 12, 'private_172_16'],
  [0xc0000000, 24, 'ietf_protocol_192_0_0'],
  [0xc0000200, 24, 'documentation_192_0_2'],
  [0xc0586300, 24, 'deprecated_6to4_relay'],
  [0xc0a80000, 16, 'private_192_168'],
  [0xc6120000, 15, 'benchmarking_198_18'],
  [0xc6336400, 24, 'documentation_198_51_100'],
  [0xcb007100, 24, 'documentation_203_0_113'],
  [0xe0000000, 4, 'multicast'],
  [0xf0000000, 4, 'reserved_240'], // includes 255.255.255.255
];

/** Parse strict dotted-quad IPv4 (as normalised by the WHATWG URL parser or returned by DNS). */
export function parseIPv4(s: string): number[] | null {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

function classifyV4Bytes(b: readonly number[]): IpVerdict {
  const n = ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0;
  for (const [net, bits, reason] of V4_BLOCKS) {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    if ((n & mask) >>> 0 === net) return no(reason);
  }
  return OK;
}

/** Parse an IPv6 literal (no brackets, zone id already stripped) to 16 bytes. */
export function parseIPv6(input: string): number[] | null {
  let s = input;
  let tail: number[] = [];
  const lastColon = s.lastIndexOf(':');
  if (lastColon !== -1 && s.includes('.', lastColon)) {
    const v4 = parseIPv4(s.slice(lastColon + 1));
    if (!v4) return null;
    tail = v4;
    s = `${s.slice(0, lastColon + 1)}0:0`; // placeholder for two groups
  }
  const dbl = s.split('::');
  if (dbl.length > 2) return null;
  const parseGroups = (str: string): number[] | null => {
    if (str === '') return [];
    const groups: number[] = [];
    for (const g of str.split(':')) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      groups.push(parseInt(g, 16));
    }
    return groups;
  };
  const head = parseGroups(dbl[0]!);
  const rest = dbl.length === 2 ? parseGroups(dbl[1]!) : [];
  if (!head || !rest) return null;
  let groups: number[];
  if (dbl.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    groups = [...head, ...new Array<number>(fill).fill(0), ...rest];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  if (tail.length) {
    groups[6] = (tail[0]! << 8) | tail[1]!;
    groups[7] = (tail[2]! << 8) | tail[3]!;
  }
  const bytes: number[] = [];
  for (const g of groups) bytes.push(g >> 8, g & 0xff);
  return bytes;
}

function classifyV6Bytes(b: readonly number[]): IpVerdict {
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  // ::ffff:0:0/96 IPv4-mapped -> classify the embedded address.
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) {
    const v = classifyV4Bytes(b.slice(12, 16));
    return v.public ? OK : no(`ipv4_mapped_${v.reason}`);
  }
  // ::/96 (unspecified, loopback, deprecated IPv4-compatible): never public.
  if (zero(0, 12)) return no('ipv6_unspecified_loopback_or_compat');
  // 64:ff9b::/96 NAT64 -> classify the embedded address; 64:ff9b:1::/48 local-use NAT64: never public.
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
    if (zero(4, 12)) {
      const v = classifyV4Bytes(b.slice(12, 16));
      return v.public ? OK : no(`nat64_${v.reason}`);
    }
    if (b[4] === 0x00 && b[5] === 0x01) return no('nat64_local_use');
  }
  // Only global unicast 2000::/3 is considered routable.
  if ((b[0]! & 0xe0) !== 0x20) return no('ipv6_not_global_unicast');
  // 2002::/16 6to4 -> classify the embedded address.
  if (b[0] === 0x20 && b[1] === 0x02) {
    const v = classifyV4Bytes(b.slice(2, 6));
    return v.public ? OK : no(`6to4_${v.reason}`);
  }
  // 2001::/23 IETF protocol assignments (Teredo 2001::/32, ORCHID, PCP anycast, ...).
  if (b[0] === 0x20 && b[1] === 0x01 && b[2]! < 0x02) return no('ietf_protocol_or_teredo');
  // 2001:db8::/32 documentation.
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return no('documentation_v6');
  // 3fff::/20 documentation (RFC 9637).
  if (b[0] === 0x3f && b[1] === 0xff && (b[2]! & 0xf0) === 0) return no('documentation_v6');
  return OK;
}

/** Strip an IPv6 zone id ("fe80::1%eth0") and surrounding brackets. */
export function stripHostBrackets(host: string): string {
  let h = host;
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  const z = h.indexOf('%');
  return z === -1 ? h : h.slice(0, z);
}

/**
 * Classify an IP literal (v4 dotted quad or v6, optionally bracketed / with zone id).
 * Anything that is not a parseable IP literal is non-public (fail closed).
 */
export function classifyIp(address: string): IpVerdict {
  const a = stripHostBrackets(address);
  const fam = isIP(a);
  if (fam === 4) {
    const b = parseIPv4(a);
    return b ? classifyV4Bytes(b) : no('unparseable');
  }
  if (fam === 6) {
    const b = parseIPv6(a);
    return b ? classifyV6Bytes(b) : no('unparseable');
  }
  return no('not_an_ip');
}

export const isPublicIp = (address: string): boolean => classifyIp(address).public;
