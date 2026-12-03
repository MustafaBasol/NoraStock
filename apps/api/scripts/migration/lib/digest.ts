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
