/**
 * navActiveMatch.test.ts — EPIC-05-UX-CONV-001 (finding #4).
 *
 * Pins the "longest matching path wins" rule in isolation, plus a source
 * regression that MainLayout.tsx's per-item render loop actually uses it
 * (same two-layer technique as mainLayoutStockProGate.test.ts, since
 * MainLayout.tsx is a large connected component not worth mounting just for
 * this).
 *
 * Run with: tsx src/utils/__tests__/navActiveMatch.test.ts
 */

import { it as __vitestIt, expect as __vitestExpect } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isNavPathMatch, resolveActiveNavPath } from '../navActiveMatch';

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

async function main() {
  section('isNavPathMatch — the pre-existing per-item rule, unchanged');

  await test('root "/" matches only the exact root', () => {
    assert.equal(isNavPathMatch('/', '/'), true);
    assert.equal(isNavPathMatch('/dashboard', '/'), false);
  });

  await test('a non-root path matches itself and any of its own children', () => {
    assert.equal(isNavPathMatch('/inventory', '/inventory'), true);
    assert.equal(isNavPathMatch('/inventory/scan', '/inventory'), true);
    assert.equal(isNavPathMatch('/inventory-other', '/inventory'), false, 'must not match a sibling that merely shares a prefix string');
  });

  section('resolveActiveNavPath — the production bug, reproduced and fixed');

  const STOCK_PRO_PATHS = [
    '/inventory/pro',
    '/inventory',
    '/inventory/lot-alerts',
    '/inventory/scan',
    '/inventory/custody',
    '/inventory/suppliers',
  ];

  await test('on /inventory/scan, only the scan leaf is active — NOT "Stok Yönetimi" (/inventory) too', () => {
    assert.equal(resolveActiveNavPath('/inventory/scan', STOCK_PRO_PATHS), '/inventory/scan');
  });

  await test('on /inventory/custody, only the custody leaf is active', () => {
    assert.equal(resolveActiveNavPath('/inventory/custody', STOCK_PRO_PATHS), '/inventory/custody');
  });

  await test('on /inventory/pro (Genel Bakış), only the overview leaf is active', () => {
    assert.equal(resolveActiveNavPath('/inventory/pro', STOCK_PRO_PATHS), '/inventory/pro');
  });

  await test('on /inventory itself, "Stok Yönetimi" is active and nothing else is', () => {
    assert.equal(resolveActiveNavPath('/inventory', STOCK_PRO_PATHS), '/inventory');
  });

  await test('a route with no matching item resolves to null (no leaf highlighted)', () => {
    assert.equal(resolveActiveNavPath('/patients', STOCK_PRO_PATHS), null);
  });

  await test('a deeper grandchild route still resolves to its nearest matching ancestor leaf', () => {
    assert.equal(resolveActiveNavPath('/inventory/custody/some-record-id', STOCK_PRO_PATHS), '/inventory/custody');
  });

  await test('works regardless of array order — longest match wins, not first match', () => {
    const reversed = [...STOCK_PRO_PATHS].reverse();
    assert.equal(resolveActiveNavPath('/inventory/scan', reversed), '/inventory/scan');
  });

  section('activeMatch — an item may match more broadly than its link');

  const MSG = [
    { path: '/messages' },
    { path: '/messages?tab=voice&voiceTab=calls', activeMatch: '/messages?tab=voice' },
  ];
  await test('any voiceTab (or none) with tab=voice lights only the voice item', () => {
    for (const s of ['?tab=voice', '?tab=voice&voiceTab=reports', '?voiceTab=rules&tab=voice', '?tab=voice&voiceTab=calls']) {
      assert.equal(resolveActiveNavPath('/messages', MSG, s), '/messages?tab=voice&voiceTab=calls', s);
    }
  });
  await test('no tab=voice (none, sms-history, voiceTab alone) lights only /messages', () => {
    for (const s of ['', '?tab=sms-history', '?voiceTab=reports', '?tab=reminders']) {
      assert.equal(resolveActiveNavPath('/messages', MSG, s), '/messages', s);
    }
  });
  await test('without activeMatch the link query itself is the rule (unchanged)', () => {
    const plain = ['/messages', '/messages?tab=voice&voiceTab=calls'];
    assert.equal(resolveActiveNavPath('/messages', plain, '?tab=voice&voiceTab=reports'), '/messages');
    assert.equal(resolveActiveNavPath('/messages', plain, '?tab=voice&voiceTab=calls'), '/messages?tab=voice&voiceTab=calls');
  });

  section('Source regression — the layout really uses the shared resolver, once, per render pass');

  const here = path.dirname(fileURLToPath(import.meta.url));
  const layoutSrc = fs.readFileSync(path.resolve(here, '../../layouts/MainLayout.tsx'), 'utf8');

  await test('imports resolveActiveNavPath from navActiveMatch', () => {
    assert.match(layoutSrc, /import \{ resolveActiveNavPath \} from '\.\.\/utils\/navActiveMatch';/);
  });

  await test('computes ONE active path from every rendered item, not per-group', () => {
    const idx = layoutSrc.indexOf('const activePath = resolveActiveNavPath(');
    assert.ok(idx >= 0, 'active path computation not found');
    assert.match(layoutSrc.slice(idx, idx + 120), /location\.pathname, allPaths, location\.search/);
  });

  await test('the per-item render does not re-implement prefix matching', () => {
    assert.ok(layoutSrc.includes('activePath === path'), 'item active check not found');
    assert.ok(!layoutSrc.includes('startsWith'), 'MainLayout must defer to the shared resolver, not re-implement prefix matching');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) throw new Error(`${failed} assertion group(s) failed`);
}

__vitestIt('runs every assertion', async () => { await main(); }, 60_000);
