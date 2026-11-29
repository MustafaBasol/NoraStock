/**
 * inventoryProDashboardI18nParity.test.ts — EPIC-05-UX-001/UX-002: asserts
 * the tr/en/fr/de inventory.json keys introduced for the "Stok ve Tedarik
 * Pro" dashboard (`proDashboard`), the lot-alerts page (`lotAlerts`), and
 * the locked upsell page (`proUpsell`, UX-002) stay in lockstep across all
 * four locales — plus the `nav.pro` sub-object (the new group's sidebar
 * labels) and common.json's `navGroups.stockPro` group label. Scoped to
 * just these fully-owned subtrees/keys, mirroring
 * patientAddressI18nParity.test.ts.
 *
 * Run with: tsx src/pages/__tests__/inventoryProDashboardI18nParity.test.ts
 */

import { it as __vitestIt, expect as __vitestExpect } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolveFromTest } from '../../test/testPaths';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(() => fn())
    .then(() => { console.log(`  ✓ ${name}`); passed++; })
    .catch((err: unknown) => {
      console.error(`  ✗ ${name}`);
      console.error(`      ${err instanceof Error ? err.message : String(err)}`);
      failed++;
    });
}

function section(title: string) {
  console.log(`\n${title}`);
}

const LOCALES = ['tr', 'en', 'fr', 'de'] as const;
const SUBTREES = ['proDashboard', 'lotAlerts', 'proUpsell'] as const;
/** Nested under the pre-existing, NOT fully-owned `nav` object — picked by name, not the whole subtree. */
const NAV_SUBTREE = 'nav.pro';

function loadInventoryJson(locale: string): any {
  const path = resolveFromTest(`../../locales/${locale}/inventory.json`, import.meta.url);
  return JSON.parse(readFileSync(path, 'utf8'));
}

function loadCommonJson(locale: string): any {
  const path = resolveFromTest(`../../locales/${locale}/common.json`, import.meta.url);
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** All leaf key paths under an object, e.g. "kpis.totalInventoryValue". */
function leafKeyPaths(obj: any, prefix = ''): string[] {
  const paths: string[] = [];
  for (const [key, value] of Object.entries(obj ?? {})) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      paths.push(...leafKeyPaths(value, path));
    } else {
      paths.push(path);
    }
  }
  return paths.sort();
}

async function main() {
  const docs = Object.fromEntries(LOCALES.map((l) => [l, loadInventoryJson(l)]));
  const commonDocs = Object.fromEntries(LOCALES.map((l) => [l, loadCommonJson(l)]));

  section('inventoryProDashboardI18nParity — nav.pro (sidebar labels) key-set equality');
  {
    const [reference, ...rest] = LOCALES;
    const referenceKeys = leafKeyPaths(docs[reference].nav?.pro);
    await test('"nav.pro" has a non-empty key set (sanity)', () => {
      assert.ok(referenceKeys.length > 0);
    });
    for (const locale of rest) {
      await test(`"nav.pro" keys in ${locale} match ${reference} exactly`, () => {
        const keys = leafKeyPaths(docs[locale].nav?.pro);
        const missing = referenceKeys.filter((k) => !keys.includes(k));
        const extra = keys.filter((k) => !referenceKeys.includes(k));
        assert.deepEqual(missing, [], `${locale}.${NAV_SUBTREE} is missing keys present in ${reference}: ${missing.join(', ')}`);
        assert.deepEqual(extra, [], `${locale}.${NAV_SUBTREE} has keys not present in ${reference}: ${extra.join(', ')}`);
      });
    }
    for (const locale of LOCALES) {
      await test(`${locale}.${NAV_SUBTREE} has no blank string values`, () => {
        for (const key of referenceKeys) {
          const value = key.split('.').reduce((o, k) => o?.[k], docs[locale].nav.pro);
          assert.equal(typeof value, 'string');
          assert.notEqual((value as string).trim(), '', `${locale}.${NAV_SUBTREE}.${key} must not be blank`);
        }
      });
    }
  }

  section('inventoryProDashboardI18nParity — common.json navGroups.stockPro');
  for (const locale of LOCALES) {
    await test(`${locale}/common.json navGroups.stockPro exists and is non-blank`, () => {
      const value = commonDocs[locale].navGroups?.stockPro;
      assert.equal(typeof value, 'string');
      assert.notEqual(value.trim(), '');
    });
  }

  section('inventoryProDashboardI18nParity — subtree presence');
  for (const locale of LOCALES) {
    for (const subtree of SUBTREES) {
      await test(`${locale}/inventory.json has a "${subtree}" object`, () => {
        assert.equal(typeof docs[locale][subtree], 'object', `${locale}.${subtree} must be an object`);
        assert.notEqual(docs[locale][subtree], null);
      });
    }
  }

  section('inventoryProDashboardI18nParity — key-set equality across locales');
  for (const subtree of SUBTREES) {
    const [reference, ...rest] = LOCALES;
    const referenceKeys = leafKeyPaths(docs[reference][subtree]);
    await test(`"${subtree}" has a non-empty key set (sanity)`, () => {
      assert.ok(referenceKeys.length > 0, `${subtree} in ${reference} must not be empty`);
    });
    for (const locale of rest) {
      await test(`"${subtree}" keys in ${locale} match ${reference} exactly`, () => {
        const keys = leafKeyPaths(docs[locale][subtree]);
        const missing = referenceKeys.filter((k) => !keys.includes(k));
        const extra = keys.filter((k) => !referenceKeys.includes(k));
        assert.deepEqual(missing, [], `${locale}.${subtree} is missing keys present in ${reference}: ${missing.join(', ')}`);
        assert.deepEqual(extra, [], `${locale}.${subtree} has keys not present in ${reference}: ${extra.join(', ')}`);
      });
    }
  }

  section('inventoryProDashboardI18nParity — no empty translated strings');
  for (const locale of LOCALES) {
    for (const subtree of SUBTREES) {
      await test(`${locale}.${subtree} has no blank string values`, () => {
        const keys = leafKeyPaths(docs[locale][subtree]);
        for (const key of keys) {
          const value = key.split('.').reduce((o, k) => o?.[k], docs[locale][subtree]);
          if (typeof value === 'string') {
            assert.notEqual(value.trim(), '', `${locale}.${subtree}.${key} must not be blank`);
          }
        }
      });
    }
  }

  console.log('\n' + '─'.repeat(60));
  console.log(`inventoryProDashboardI18nParity: ${passed} passed, ${failed} failed`);
  if (failed > 0) throw new Error(`${failed} assertion group(s) failed`);
}

__vitestIt('runs every assertion', async () => { await main(); }, 60_000);
