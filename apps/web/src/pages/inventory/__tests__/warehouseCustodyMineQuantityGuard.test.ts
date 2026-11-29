/**
 * warehouseCustodyMineQuantityGuard.test.ts — EPIC-05-UX-CONV-001
 * controller-review fix: an explicitly entered, invalid partial-transfer
 * quantity must never be silently dropped into a full transfer. Extended for
 * the production follow-up's GAP 1: the "Hekime / Asistana Teslim Et"
 * (handover) panel now shares the exact same quantity field/validator as the
 * transfer panel, so the same guard must hold for handover too.
 *
 * WarehouseCustodyMine.tsx is not mounted here (same reasoning as
 * custodyTransferEntryPoints.test.ts and custodyHubMyCustodyGate.test.ts —
 * a large connected page not worth mounting for this). What matters is
 * provable from source: the component reuses the SAME shared validator
 * (parseCustodyQuantityInput) as CustodyTransferModal.tsx rather than
 * duplicating quantity-parsing logic, refuses to submit an invalid value for
 * EITHER action, and disables its own confirm button while one is present.
 *
 * Run with: tsx src/pages/inventory/__tests__/warehouseCustodyMineQuantityGuard.test.ts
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
  const src = fs.readFileSync(path.resolve(here, '../WarehouseCustodyMine.tsx'), 'utf8');

  section('WarehouseCustodyMine reuses the shared quantity validator, never a duplicate ad-hoc parse');

  await test('imports parseCustodyQuantityInput from the shared custodyLabels module', () => {
    assert.match(src, /import\s*\{[^}]*parseCustodyQuantityInput[^}]*\}\s*from\s*'\.\.\/\.\.\/components\/inventory\/custodyLabels';/);
  });

  await test('does not reimplement its own Number(...) > 0 quantity parsing (the pre-fix bug)', () => {
    assert.ok(
      !/parsedQty\s*&&\s*parsedQty\s*>\s*0\s*&&\s*parsedQty\s*<\s*record\.quantity/.test(src),
      'the old ad-hoc parse (which silently dropped invalid values into a full transfer) must be gone',
    );
  });

  section('submitTransfer and submitHandover both refuse an invalid explicit quantity rather than omitting it');

  await test('submitTransfer bails out on an invalid parsed quantity instead of falling through to a full transfer', () => {
    const idx = src.indexOf('const submitTransfer =');
    const body = src.slice(idx, src.indexOf('\n\n', idx + 50));
    assert.match(body, /parseCustodyQuantityInput\(panelQuantity, record\.quantity\)/);
    assert.match(body, /if\s*\(parsedInput\.kind === 'invalid'\)\s*return;/);
  });

  await test('submitHandover ALSO parses panelQuantity via the same shared validator and bails out on invalid, instead of always sending a full handover (GAP 1)', () => {
    const idx = src.indexOf('const submitHandover =');
    const body = src.slice(idx, src.indexOf('\n\n', idx + 50));
    assert.match(body, /parseCustodyQuantityInput\(panelQuantity, record\.quantity\)/);
    assert.match(body, /if\s*\(parsedInput\.kind === 'invalid'\)\s*return;/);
    assert.match(body, /inventoryCustodyService\.handover\(\{[^}]*quantities[^}]*\}\)/s);
  });

  section('the confirm button is disabled while the entered quantity is invalid, for either panel kind');

  await test('panelQuantityInvalid() is computed via the shared validator and wired into the confirm button\'s disabled state', () => {
    assert.match(src, /const panelQuantityInvalid = \(record: AssignedCustodyRecordDto\): boolean => \{/);
    const guardIdx = src.indexOf('const panelQuantityInvalid');
    const guardBody = src.slice(guardIdx, guardIdx + 300);
    assert.match(guardBody, /parseCustodyQuantityInput\(panelQuantity, record\.quantity\)\.kind === 'invalid'/);

    const buttonIdx = src.indexOf('disabled={!selectedTargetId || busyRow === r.id || panelQuantityInvalid(r)}');
    assert.ok(buttonIdx >= 0, 'the confirm button must be disabled while panelQuantityInvalid(r) is true — for whichever panel (transfer or handover) is open');
  });

  await test('the quantity input/guard is NOT limited to the transfer panel — it renders whenever the record is splittable, regardless of activePanel.kind', () => {
    assert.ok(
      !/activePanel\.kind === 'transfer' && isSplittable/.test(src),
      'the quantity block must no longer be gated to the transfer panel only — GAP 1 extends it to handover too',
    );
    assert.match(src, /\{isSplittable && \(/, 'the quantity block should now gate only on isSplittable, common to both panels');
  });

  await test('an inline validation message is rendered next to the quantity input when invalid', () => {
    assert.match(src, /\{panelQuantityInvalid\(r\) && \(/);
    assert.match(src, /custody\.transferModal\.quantityInvalid/);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) throw new Error(`${failed} assertion group(s) failed`);
}

__vitestIt('runs every assertion', async () => { await main(); }, 60_000);
