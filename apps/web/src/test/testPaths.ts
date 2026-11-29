import { fileURLToPath } from 'node:url';

/**
 * Resolve a path relative to a test file. Vite statically rewrites a LITERAL `new URL('x', import.meta.url)` into an
 * asset URL, which breaks source-reading tests; routing the (non-literal) argument through this helper avoids that.
 */
export function resolveFromTest(rel: string, base: string): string {
  return fileURLToPath(new URL(rel, base));
}
