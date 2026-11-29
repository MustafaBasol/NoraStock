import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(__dirname, '..');
const src = resolve(__dirname, '../..');
const LANGS = ['tr', 'en', 'fr', 'de'] as const;
const NAMESPACES = ['auth', 'settings', 'platform', 'notifications'] as const;

const load = (l: string, ns: string) => JSON.parse(readFileSync(join(root, l, `${ns}.json`), 'utf8')) as Record<string, unknown>;
function flatten(o: Record<string, unknown>, p = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(o)) {
    if (v && typeof v === 'object') Object.assign(out, flatten(v as Record<string, unknown>, `${p}${k}.`));
    else out[`${p}${k}`] = String(v);
  }
  return out;
}
const placeholders = (s: string) => [...s.matchAll(/{{\s*(\w+)\s*}}/g)].map((m) => m[1]).sort().join(',');

describe('platform namespaces i18n parity', () => {
  for (const ns of NAMESPACES) {
    it(`${ns}: tr/fr/de have exactly the keys of en, non-empty, same placeholders`, () => {
      const en = flatten(load('en', ns));
      expect(Object.keys(en).length).toBeGreaterThan(5);
      for (const l of LANGS) {
        const f = flatten(load(l, ns));
        expect(Object.keys(f).sort(), `${l}/${ns}`).toEqual(Object.keys(en).sort());
        for (const [k, v] of Object.entries(f)) {
          expect(v.trim(), `${l}/${ns}:${k}`).not.toBe('');
          expect(placeholders(v), `${l}/${ns}:${k} placeholders`).toBe(placeholders(en[k]!));
        }
      }
    });
  }

  it('every statically referenced key in the owned pages exists in en', () => {
    const dirs = ['components/platform', 'pages/auth', 'pages/settings', 'pages/platform', 'pages/onboarding'];
    const files: string[] = [join(src, 'pages/Notifications.tsx')];
    const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) { if (n !== '__tests__') walk(p); } else if (/\.tsx?$/.test(n)) files.push(p); } };
    dirs.forEach((d) => walk(join(src, d)));
    const en: Record<string, Record<string, string>> = Object.fromEntries(NAMESPACES.map((ns) => [ns, flatten(load('en', ns))]));
    const has = (ns: string, key: string) => key in (en[ns] ?? {}) || `${key}_one` in (en[ns] ?? {}) || Object.keys(en[ns] ?? {}).some((k) => k.startsWith(`${key}.`));
    const missing: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      for (const m of text.matchAll(/\bt\(\s*['"`](auth|settings|platform|notifications):([A-Za-z0-9_.]+)['"`]/g)) {
        if (!has(m[1]!, m[2]!)) missing.push(`${f.replace(src, '')}: ${m[1]}:${m[2]}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('role, industry, language and feature labels cover every enum value', () => {
    const en = flatten(load('en', 'settings'));
    for (const r of ['OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF', 'PRACTITIONER', 'ASSISTANT', 'FRONT_DESK', 'FINANCE', 'VIEWER']) expect(en[`roles.${r}`]).toBeTruthy();
    for (const i of ['GENERIC', 'HEALTHCARE', 'DENTAL', 'LABORATORY', 'BEAUTY', 'TECHNICAL_SERVICE', 'RETAIL', 'WAREHOUSE']) expect(en[`industries.${i}`]).toBeTruthy();
    for (const f of ['inventory', 'inventory.pro', 'procurement', 'api.access', 'integration.noramedi']) { expect(en[`features.${f}.name`]).toBeTruthy(); expect(en[`features.${f}.description`]).toBeTruthy(); }
    for (const l of LANGS) expect(en[`languages.${l}`]).toBeTruthy();
  });
});
