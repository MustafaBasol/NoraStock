/**
 * myCustodyConsumeQuantityGuard.test.ts — EPIC-05-PROD-REMEDIATION-BATCH-001
 * (Finding 2): the "Zimmetlerim" -> Kullan (consume) modal previously had no
 * quantity input at all — every consume submitted the record's FULL held
 * quantity to the backend, which itself had no `quantity` parameter (see
 * server/src/tests/inventoryCustodyQuantitySplit.test.ts for the backend
 * source-regression + simulated-fixture coverage of consumeCustody itself).
 *
 * MyCustody.tsx is not mounted here (same reasoning as
 * warehouseCustodyMineQuantityGuard.test.ts / custodyTransferEntryPoints.test.ts
 * — a large connected page not worth mounting for this). What matters is
 * provable from source: ConsumeModal reuses the SAME shared validator
 * (parseCustodyQuantityInput) as WarehouseCustodyMine.tsx / CustodyTransferModal.tsx
 * rather than duplicating quantity-parsing logic, never shows/accepts a
 * quantity for SERIALIZED, refuses to submit an invalid value, and disables
 * its own submit button while one is present.
 *
 * Run with: npx tsx src/pages/inventory/__tests__/myCustodyConsumeQuantityGuard.test.ts
 */

import { it as __vitestIt, expect as __vitestExpect } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = fs.readFileSync(path.resolve(here, '../MyCustody.tsx'), 'utf8');

  section('ConsumeModal reuses the shared quantity validator, never a duplicate ad-hoc parse');

  await test('imports parseCustodyQuantityInput from the shared custodyLabels module', () => {
    assert.match(src, /import\s*\{[^}]*parseCustodyQuantityInput[^}]*\}\s*from\s*'\.\.\/\.\.\/components\/inventory\/custodyLabels';/);
  });

  await test('isSplittable excludes SERIALIZED, mirroring WarehouseCustodyMine/CustodyTransferModal\'s own convention', () => {
    assert.match(src, /const isSplittable = record\.item\.trackingType !== 'SERIALIZED';/);
  });

  section('handleSubmit refuses an invalid explicit quantity rather than silently consuming the full record');

  await test('handleSubmit parses the quantity input via the shared validator and returns early on invalid, before calling onSubmit', () => {
    const idx = src.indexOf('const handleSubmit = async');
    const body = src.slice(idx, src.indexOf('\n  };', idx));
    assert.match(body, /parseCustodyQuantityInput\(quantity, record\.quantity\)/);
    assert.match(body, /if\s*\(parsedQuantity\.kind === 'invalid'\)\s*return;/);
    const returnIdx = body.indexOf("if (parsedQuantity.kind === 'invalid') return;");
    const onSubmitIdx = body.indexOf('await onSubmit(');
    assert.ok(returnIdx >= 0 && onSubmitIdx >= 0 && returnIdx < onSubmitIdx, 'the invalid-quantity guard must run BEFORE onSubmit is ever called');
  });

  await test('a quantity strictly less than the held amount is sent as a per-record quantities map, matching transferCustody/handoverToPractitioner\'s own contract', () => {
    const idx = src.indexOf('const handleSubmit = async');
    const body = src.slice(idx, src.indexOf('\n  };', idx));
    assert.match(body, /const quantities = parsedQuantity\.kind === 'valid' && parsedQuantity\.value < record\.quantity \? \{ \[record\.id\]: parsedQuantity\.value \} : undefined;/);
    assert.match(body, /quantities,/);
  });

  section('SERIALIZED items never see a quantity input — always exactly 1, no anonymous partial consume');

  await test('the quantity input only renders when isSplittable — SERIALIZED shows the old read-only quantity display instead', () => {
    assert.match(src, /\{isSplittable \? \(/);
    const idx = src.indexOf('{isSplittable ? (');
    const block = src.slice(idx, idx + 1200);
    assert.match(block, /type="number"/);
    assert.match(block, /\) : \(/);
    assert.match(block, /transaction\.fields\.quantity/, 'the non-splittable (SERIALIZED) branch must still show the plain read-only quantity line');
  });

  await test('SERIALIZED consume never computes a parsed quantity from user input — parsedQuantity falls back to blank', () => {
    const idx = src.indexOf('const handleSubmit = async');
    const body = src.slice(idx, src.indexOf('\n  };', idx));
    assert.match(body, /const parsedQuantity = isSplittable \? parseCustodyQuantityInput\(quantity, record\.quantity\) : \{ kind: 'blank' as const \};/);
  });

  section('the submit button is disabled while the entered quantity is invalid');

  await test('quantityInvalid is computed via the shared validator, gated on isSplittable, and wired into the submit button\'s disabled state', () => {
    assert.match(src, /const quantityInvalid = isSplittable && parseCustodyQuantityInput\(quantity, record\.quantity\)\.kind === 'invalid';/);
    assert.match(src, /disabled=\{saving \|\| quantityInvalid\}/);
  });

  section('i18n: the new quantity field label and shared invalid-quantity error key exist in all four locales');

  const LANGS = ['tr', 'en', 'fr', 'de'] as const;
  function locale(lang: string): any {
    return JSON.parse(fs.readFileSync(path.resolve(here, `../../../locales/${lang}/inventory.json`), 'utf8'));
  }

  await test('inventory:custody.consume.fields.quantity exists in all four locales, interpolates {{max}}, and is never blank', () => {
    for (const lang of LANGS) {
      const bundle = locale(lang);
      const value = bundle?.custody?.consume?.fields?.quantity;
      assert.equal(typeof value, 'string', `${lang} is missing custody.consume.fields.quantity`);
      assert.ok(value.trim().length > 0, `${lang}'s custody.consume.fields.quantity must not be blank`);
      assert.ok(value.includes('{{max}}'), `${lang}'s custody.consume.fields.quantity must interpolate {{max}}`);
    }
  });

  await test('inventory:custody.transferModal.quantityInvalid (reused here, not a new key) exists in all four locales', () => {
    for (const lang of LANGS) {
      const bundle = locale(lang);
      const value = bundle?.custody?.transferModal?.quantityInvalid;
      assert.equal(typeof value, 'string', `${lang} is missing custody.transferModal.quantityInvalid`);
      assert.ok(value.trim().length > 0, `${lang}'s custody.transferModal.quantityInvalid must not be blank`);
    }
  });

  console.log(`\n${'─'.repeat(60)}\nmyCustodyConsumeQuantityGuard: ${passed} passed, ${failed} failed`);
  if (failed > 0) throw new Error(`${failed} assertion group(s) failed`);
}

__vitestIt('runs every assertion', async () => { await main(); }, 60_000);
