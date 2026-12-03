/**
 * SPEC-011-CORROBORATED-GAP: the canonical gap-row digest is implemented byte-for-byte identically in NoraMedi. Shared vector (also in
 * D:/wt/ns011-tools/gap-digest-vector.txt and pinned by the NoraMedi test).
 */
import { describe, expect, it } from 'vitest';
import { canonicalJson, gapRowsCanonicalSha256, idsSha256 } from '../../../scripts/migration/lib/digest.js';

describe('canonical gap digest (shared vector)', () => {
  const rows = [{ id: 'b', quantity: 1, type: 'out' }, { id: 'a', quantity: 2, type: 'in' }];
  it('fixed vector: rows sorted by id, keys sorted, no whitespace, LF-joined, no trailing LF', () => {
    expect(rows.map((r) => canonicalJson(r)).sort().join('\n')).toBe('{"id":"a","quantity":2,"type":"in"}\n{"id":"b","quantity":1,"type":"out"}');
    expect(gapRowsCanonicalSha256(rows)).toBe('ddcdefd377d5a31d68de0b0a1ccb42215a93d9bce1896f2c829b834c0245ad2c');
    expect(idsSha256(['b', 'a'])).toBe('7e18f737311b2dc3b2f269dd78396b0351f14fb66efa879f768cb23181883c78');
  });
  it('is independent of input row order and of source key order; nested keys are sorted recursively', () => {
    expect(gapRowsCanonicalSha256([...rows].reverse())).toBe(gapRowsCanonicalSha256(rows));
    expect(gapRowsCanonicalSha256([{ type: 'out', quantity: 1, id: 'b' }, { type: 'in', id: 'a', quantity: 2 }])).toBe(gapRowsCanonicalSha256(rows));
    expect(canonicalJson({ b: { d: 1, c: [{ z: 1, y: null }] }, a: 'x' })).toBe('{"a":"x","b":{"c":[{"y":null,"z":1}],"d":1}}');
  });
  it('any field change changes the digest', () => {
    expect(gapRowsCanonicalSha256([{ id: 'b', quantity: 2, type: 'out' }, rows[1]!])).not.toBe(gapRowsCanonicalSha256(rows));
  });
});
