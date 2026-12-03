/**
 * Id-set digest shared (copied 1:1) with NoraMedi's cutover-evidence verification: lowercase hex sha256 of the ids sorted by JS string
 * comparison (`a < b`), joined with '\n'. The empty set digests the empty string. Pinned by a unit test in both repositories:
 *   ['b','a','c'] -> sha256('a\nb\nc') = ea7fb08b7a2dc4619ffb7c7bb38d95a2047935fa165d71b12efd3852a2e6d0cc
 *   []            -> e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
 */
import { createHash } from 'node:crypto';

export function idsSha256(ids: Iterable<string>): string {
  const sorted = [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash('sha256').update(sorted.join('\n')).digest('hex');
}

/** JSON with object keys sorted recursively (UTF-16 code-unit order), no whitespace. Shared byte-for-byte with NoraMedi (SPEC-011-CORROBORATED-GAP). */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

/**
 * Digest of the gap rows of a HISTORICAL_BACKUP_CORROBORATED_GAP baseline: sha256 hex over the rows sorted by id (byte order), each as canonical
 * JSON, joined by LF, no trailing LF. Pinned by a shared vector (test/unit/migration/gapDigest.test.ts, D:/wt/ns011-tools/gap-digest-vector.txt):
 *   [{"id":"b","quantity":1,"type":"out"},{"id":"a","quantity":2,"type":"in"}] -> ddcdefd377d5a31d68de0b0a1ccb42215a93d9bce1896f2c829b834c0245ad2c
 */
export function gapRowsCanonicalSha256(rows: ReadonlyArray<Record<string, unknown>>): string {
  const sorted = [...rows].sort((a, b) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
  return createHash('sha256').update(sorted.map(canonicalJson).join('\n')).digest('hex');
}
