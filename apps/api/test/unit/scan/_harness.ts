/**
 * Shared shim for the NoraMedi `tsx + node:assert` scripts ported to vitest.
 * `test(name, fn)` registers a vitest `it` (every assertion in the original body is kept verbatim);
 * `section(title)` is a no-op label; `src()/codeOnly()` read ported NoraStock source files using the
 * original NoraMedi-relative spelling ('../services/inventory/x.ts', '../routes/x.ts', '../../prisma/schema.prisma').
 */
import { it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function test(name: string, fn: () => void | Promise<void>): void {
  it(name, async () => {
    await fn();
  });
}

export function section(_title: string): void {
  /* label only */
}

const API_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

function resolveSource(relative: string): string {
  let rel = relative;
  if (rel === '../../prisma/schema.prisma') return `${API_ROOT}prisma/schema.prisma`;
  if (rel === '../utils/inventoryPermissions.ts') rel = '../permissions/inventoryPermissions.ts';
  if (rel.startsWith('../')) return `${API_ROOT}src/${rel.slice(3)}`;
  return fileURLToPath(new URL(rel, import.meta.url));
}

export function src(relative: string): string {
  return readFileSync(resolveSource(relative), 'utf8').replace(/\r\n/g, '\n');
}

/** Source with comments stripped — for guards that must not trip on prose in a doc comment. */
export function codeOnly(relative: string): string {
  return src(relative)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}
