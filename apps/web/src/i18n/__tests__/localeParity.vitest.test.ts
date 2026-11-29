/**
 * Locale parity — every namespace must expose the IDENTICAL key set in all four languages (tr / en / de / fr),
 * and every namespace file must exist in every language. A key present in one language and missing in another
 * renders as a raw key (or the English fallback) in production.
 */
import { describe, expect, it } from 'vitest';
import { SUPPORTED_LANGUAGES, buildResources } from '../index';

const mods = import.meta.glob('../../locales/*/*.json', { eager: true, import: 'default' }) as Record<string, Record<string, unknown>>;
const resources = buildResources(mods);

const flatten = (o: unknown, prefix = ''): string[] => {
  if (o === null || typeof o !== 'object' || Array.isArray(o)) return [prefix];
  return Object.entries(o as Record<string, unknown>).flatMap(([k, v]) => flatten(v, prefix ? `${prefix}.${k}` : k));
};

const namespaces = [...new Set(Object.values(resources).flatMap((r) => Object.keys(r)))].sort();

describe('locale parity', () => {
  it('discovers all four languages and the shared namespaces', () => {
    expect(Object.keys(resources).sort()).toEqual([...SUPPORTED_LANGUAGES].sort());
    for (const ns of ['common', 'inventory', 'errors', 'validation', 'reports']) expect(namespaces).toContain(ns);
  });

  for (const ns of namespaces) {
    it(`namespace "${ns}" exists in every language with an identical key set`, () => {
      const keySets = SUPPORTED_LANGUAGES.map((lang) => {
        const bundle = resources[lang]?.[ns];
        expect(bundle, `${lang}/${ns}.json is missing`).toBeDefined();
        return [lang, new Set(flatten(bundle))] as const;
      });
      const union = new Set(keySets.flatMap(([, s]) => [...s]));
      for (const [lang, keys] of keySets) {
        const missing = [...union].filter((k) => !keys.has(k));
        expect(missing, `${lang}/${ns}.json is missing keys`).toEqual([]);
      }
    });

    it(`namespace "${ns}" has no empty strings and keeps {{placeholders}} aligned across languages`, () => {
      const placeholders = (s: string) => [...s.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]).sort().join(',');
      const read = (o: unknown, path: string): unknown => path.split('.').reduce<any>((acc, k) => (acc == null ? acc : acc[k]), o);
      const base = resources.en?.[ns];
      for (const key of flatten(base)) {
        const enValue = read(base, key);
        if (typeof enValue !== 'string') continue;
        for (const lang of SUPPORTED_LANGUAGES) {
          const v = read(resources[lang][ns], key);
          expect(typeof v === 'string' && v.trim().length > 0, `${lang}/${ns}:${key} is empty`).toBe(true);
          expect(placeholders(String(v)), `${lang}/${ns}:${key} placeholder mismatch`).toBe(placeholders(enValue));
        }
      }
    });
  }
});
