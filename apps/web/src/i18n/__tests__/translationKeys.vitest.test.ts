/**
 * Every LITERAL `t('namespace:some.key')` in the app source must resolve in the English bundle (fallback language) —
 * catches keys removed/renamed during the port. Dynamic keys (template literals) are out of scope.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { buildResources } from '../index';

const SRC = path.resolve(process.cwd(), 'src');
const mods = import.meta.glob('../../locales/*/*.json', { eager: true, import: 'default' }) as Record<string, Record<string, unknown>>;
const en = buildResources(mods).en;

const OWNED_NAMESPACES = new Set(['common', 'inventory', 'errors', 'validation', 'reports']);
const IGNORED_DIRS = new Set(['__tests__', 'locales', 'node_modules']);

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!IGNORED_DIRS.has(e.name)) walk(path.join(dir, e.name), out); }
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(path.join(dir, e.name));
  }
  return out;
}

const resolveKey = (ns: string, key: string): unknown => key.split('.').reduce<any>((acc, k) => (acc == null ? acc : acc[k]), en[ns]);

describe('translation keys referenced from source', () => {
  const refs: { file: string; ns: string; key: string }[] = [];
  for (const file of walk(SRC)) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/\bt\(\s*'([a-zA-Z]+):([A-Za-z0-9_.]+)'/g)) {
      if (OWNED_NAMESPACES.has(m[1]) && !m[2].endsWith('.')) refs.push({ file: path.relative(SRC, file), ns: m[1], key: m[2] });
    }
  }

  it('finds a meaningful number of literal references', () => {
    expect(refs.length).toBeGreaterThan(500);
  });

  it('every literal reference resolves in the English bundle', () => {
    const missing = refs.filter((r) => {
      const v = resolveKey(r.ns, r.key);
      // a branch node (object) is a valid i18next target only for returnObjects; treat as missing for t()
      return v === undefined || (typeof v === 'object' && v !== null && !Array.isArray(v));
    });
    expect(missing.map((r) => `${r.ns}:${r.key} (${r.file})`)).toEqual([]);
  });
});
