/**
 * gs1TraceabilityI18nParity.test.ts — EPIC-05-GS1-UDI-002.
 *
 * Every i18n key this task introduced must exist and be non-empty in tr/en/fr/de.
 *
 * Scoped to the two owned subtrees rather than diffing whole locale files,
 * mirroring warehouseRoleI18nParity.test.ts / inventoryProDashboardI18nParity.test.ts:
 *
 *   inventory.json  itemForm.openingStock.*        (the manual form's section)
 *   inventory.json  importModal.preview.*          (the import resolution table)
 *
 * ── WHY THE ACTION KEYS ARE CHECKED AGAINST THE SERVER'S OWN ENUM ─────────
 * The preview renders an action label by interpolating the server's action
 * string into a key (`...preview.actions.${action}`). A missing entry
 * therefore does not throw — it renders the raw key, in every language, on the
 * one screen where an operator approves a regulated stock change. So the list
 * below is read from the SERVER's INVENTORY_IMPORT_ACTIONS rather than
 * retyped, and a new action added there fails this suite until it is
 * translated.
 *
 * Run with: tsx src/components/inventory/__tests__/gs1TraceabilityI18nParity.test.ts
 */

import { it as __vitestIt, expect as __vitestExpect } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolveFromTest } from '../../../test/testPaths';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(() => fn())
    .then(() => {
      console.log(`  ✓ ${name}`);
      passed++;
    })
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

function loadInventoryLocale(locale: string): any {
  const path = resolveFromTest(`../../../locales/${locale}/inventory.json`, import.meta.url);
  return JSON.parse(readFileSync(path, 'utf8'));
}

const docs = Object.fromEntries(LOCALES.map((l) => [l, loadInventoryLocale(l)])) as Record<string, any>;

/**
 * The server's own enums, READ FROM ITS SOURCE rather than imported.
 *
 * Importing `server/src/services/inventory/inventoryImport.ts` from a frontend
 * test would work — and would drag the server's Prisma client into the
 * frontend's type graph, which is exactly the module-boundary crossing this
 * codebase forbids. Parsing the `as const` array literal is a plain file read:
 * no server module is loaded, nothing is bundled, and the drift guard is
 * identical, because the thing that must not drift IS the literal.
 *
 * A malformed/renamed constant makes this throw rather than silently yield an
 * empty list, so the guard cannot rot into a no-op.
 */
function readServerConstArray(relativeSourcePath: string, constName: string): string[] {
  const path = resolveFromTest(relativeSourcePath, import.meta.url);
  const source = readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
  const match = new RegExp(`export const ${constName} = \\[([\\s\\S]*?)\\] as const;`).exec(source);
  assert.ok(match, `could not find "export const ${constName} = [...] as const" in ${relativeSourcePath}`);
  const values = [...match[1].matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]);
  assert.ok(values.length > 0, `${constName} parsed to an empty list — the guard would be vacuous`);
  return values;
}

const INVENTORY_IMPORT_ACTIONS = readServerConstArray(
  '../../../../../api/src/services/inventory/inventoryImport.ts',
  'INVENTORY_IMPORT_ACTIONS',
);
const INVENTORY_TRACKING_TYPES = readServerConstArray(
  '../../../../../api/src/services/inventory/trackingType.ts',
  'INVENTORY_TRACKING_TYPES',
);

function assertNonEmptyStringAt(locale: string, path: string[]) {
  let node = docs[locale];
  for (const key of path) {
    assert.ok(
      node && typeof node === 'object',
      `inventory.${path.join('.')} — missing ancestor "${key}" in ${locale}`,
    );
    node = node[key];
  }
  assert.equal(typeof node, 'string', `inventory.${path.join('.')} must be a string in ${locale}`);
  assert.ok((node as string).trim().length > 0, `inventory.${path.join('.')} must not be empty in ${locale}`);
}

function assertEveryLocale(path: string[]) {
  for (const locale of LOCALES) assertNonEmptyStringAt(locale, path);
}

section('── itemForm.openingStock — the manual traceability section ──────');

await test('the section title exists in every locale', () => {
  assertEveryLocale(['itemForm', 'openingStock', 'sectionTitle']);
});

await test('every tracking mode has its own explanatory hint', () => {
  // Rendered as `itemForm.openingStock.hints.${trackingType}` — a missing one
  // shows the raw key under the section heading.
  for (const trackingType of INVENTORY_TRACKING_TYPES) {
    assertEveryLocale(['itemForm', 'openingStock', 'hints', trackingType]);
  }
  assertEveryLocale(['itemForm', 'openingStock', 'hints', 'oneUnitPerItem']);
});

await test('every field label exists', () => {
  for (const field of ['unitCount', 'lotNumber', 'manufactureDate', 'expiryDate', 'serialNumber']) {
    assertEveryLocale(['itemForm', 'openingStock', 'fields', field]);
  }
});

await test('every placeholder exists', () => {
  for (const field of ['lotNumber', 'serialNumber']) {
    assertEveryLocale(['itemForm', 'openingStock', 'placeholders', field]);
  }
});

await test('every refusal message the payload builder can return is translated', () => {
  // These must match openingStockTraceability.ts#OpeningStockErrorKey exactly;
  // an untranslated one is shown to the operator as a raw key.
  for (const error of [
    'quantityInvalid',
    'serializedQuantityMustBeOne',
    'lotRequired',
    'expiryRequired',
    'serialRequired',
    'dateFormat',
    'expiryBeforeManufacture',
    'traceabilityWithoutQuantity',
    'fractionalQuantityNotAllowed',
  ]) {
    assertEveryLocale(['itemForm', 'openingStock', 'errors', error]);
  }
});

await test('the integer-only-unit hint exists in every locale', () => {
  assertEveryLocale(['itemForm', 'openingStock', 'hints', 'integerOnlyUnit']);
});

await test('every backend refusal the openingBatch path can return is mapped and translated', () => {
  // ERROR_CODE_KEYS is what translateApiError() consults; a code missing from
  // it falls through to `err.response.data.error`, i.e. the server's raw
  // Turkish string, shown verbatim to an en/fr/de operator. These five became
  // reachable from the item form when it gained an opening batch.
  const sharedPath = resolveFromTest('../inventoryItemShared.ts', import.meta.url);
  const sharedSrc = readFileSync(sharedPath, 'utf8').replace(/\r\n/g, '\n');

  const expected: Record<string, string> = {
    INVENTORY_BATCH_LOT_DATA_REQUIRED: 'inventory:scan.gs1.errors.lotDataRequired',
    INVENTORY_BATCH_SERIAL_DATA_REQUIRED: 'inventory:scan.gs1.errors.serialDataRequired',
    INVENTORY_BATCH_SERIALIZED_QUANTITY_INVALID: 'inventory:scan.gs1.errors.serializedQuantityInvalid',
    INVENTORY_OPENING_BATCH_TRACKING_TYPE_INVALID:
      'inventory:itemForm.openingStock.errors.openingBatchTrackingTypeInvalid',
    INVENTORY_OPENING_BATCH_TRACEABILITY_INVALID:
      'inventory:itemForm.openingStock.errors.openingBatchTraceabilityInvalid',
  };

  for (const [code, key] of Object.entries(expected)) {
    assert.ok(
      new RegExp(`${code}:\\s*\\n?\\s*'${key.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}'`).test(sharedSrc),
      `ERROR_CODE_KEYS is missing ${code} -> ${key}`,
    );
    // ...and the key it maps to must actually resolve, in every language.
    assertEveryLocale(key.replace('inventory:', '').split('.'));
  }
});

await test('EPIC-05-INV-PROC-CONSISTENCY-001 (controller review round 3) — the purchase-invoice line traceability refusal is mapped, translated, and PurchaseInvoiceFormModal actually consults the map', () => {
  // Same drift risk as the opening-batch check above, on the OTHER caller of
  // the canonical traceability contract: a direct-API-only refusal
  // (routes/purchaseInvoices.ts#parseLines) must still reach the operator
  // translated, not as the server's raw string.
  const sharedPath = resolveFromTest('../inventoryItemShared.ts', import.meta.url);
  const sharedSrc = readFileSync(sharedPath, 'utf8').replace(/\r\n/g, '\n');
  const code = 'PURCHASE_INVOICE_LINE_TRACEABILITY_INVALID';
  const key = 'inventory:purchaseInvoices.errors.traceabilityInvalid';

  assert.ok(
    new RegExp(`${code}:\\s*\\n?\\s*'${key.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}'`).test(sharedSrc),
    `ERROR_CODE_KEYS is missing ${code} -> ${key}`,
  );
  assertEveryLocale(key.replace('inventory:', '').split('.'));

  const modalPath = resolveFromTest('../PurchaseInvoiceFormModal.tsx', import.meta.url);
  const modalSrc = readFileSync(modalPath, 'utf8').replace(/\r\n/g, '\n');
  assert.match(
    modalSrc,
    /import \{ translatePurchaseInvoiceError \} from '\.\/purchaseInvoiceErrors'/,
    'PurchaseInvoiceFormModal must consult translatePurchaseInvoiceError, not render err.response.data.error verbatim',
  );
  assert.match(modalSrc, /setError\(translatePurchaseInvoiceError\(err, t, /);
  // F3-I18N-ERR-MSG-008 — that resolver checks the Purchase Invoice map first and
  // falls through to translateApiError (ERROR_CODE_KEYS, then the shared
  // resolver), never the raw server string.
  const errorsSrc = readFileSync(resolveFromTest('../purchaseInvoiceErrors.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(errorsSrc, /return translateApiError\(err, t, fallbackKey\)/, 'must fall through to translateApiError');

  // PurchaseInvoiceDetail.tsx's resume/edit screen has its OWN registry
  // (purchaseInvoiceErrors.ts) for the exact same backend — both codes
  // parseLines can throw must be mapped there too, or a PUT-time refusal on
  // that screen falls back to the generic message with no line highlighted.
  const detailErrorsPath = resolveFromTest('../purchaseInvoiceErrors.ts', import.meta.url);
  const detailErrorsSrc = readFileSync(detailErrorsPath, 'utf8').replace(/\r\n/g, '\n');
  for (const parseLinesCode of ['PURCHASE_INVOICE_LINE_INVALID', 'PURCHASE_INVOICE_LINE_TRACEABILITY_INVALID']) {
    assert.match(
      detailErrorsSrc,
      new RegExp(`${parseLinesCode}:\\s*'inventory:purchaseInvoices\\.errors\\.`),
      `PURCHASE_INVOICE_ERROR_KEYS is missing ${parseLinesCode}`,
    );
  }
});

section('── importModal.preview — the row-resolution table ───────────────');

await test('the resolution table title exists', () => {
  assertEveryLocale(['importModal', 'preview', 'resolutionTitle']);
});

await test('every column header exists', () => {
  for (const column of [
    'row',
    'name',
    'trackingType',
    'identity',
    'parcel',
    'quantity',
    'action',
    'gtin',
    'barcode',
    'lot',
    'serial',
    'manufactureDate',
    'expiryDate',
  ]) {
    assertEveryLocale(['importModal', 'preview', 'columns', column]);
  }
});

await test('EVERY action the server can emit has a label — read from the server enum, not retyped', () => {
  assert.ok(INVENTORY_IMPORT_ACTIONS.length >= 6, 'the action enum looks unexpectedly small');
  for (const action of INVENTORY_IMPORT_ACTIONS) {
    assertEveryLocale(['importModal', 'preview', 'actions', action]);
  }
});

await test('an action label is a SENTENCE, not the enum name echoed back', () => {
  // The whole reason these are shown is that the operator must understand the
  // consequence. "ADD_BATCH_TO_EXISTING_PRODUCT" as a label would be a
  // translation that translated nothing.
  for (const locale of LOCALES) {
    for (const action of INVENTORY_IMPORT_ACTIONS) {
      const label = docs[locale].importModal.preview.actions[action] as string;
      assert.notEqual(label, action, `${locale}: action "${action}" is labelled with its own enum name`);
      assert.ok(
        label.includes(' '),
        `${locale}: action "${action}" label "${label}" does not read as a phrase`,
      );
    }
  }
});

await test('every match reason has a label', () => {
  for (const matchedBy of ['gtin', 'barcode', 'name']) {
    assertEveryLocale(['importModal', 'preview', 'matchedBy', matchedBy]);
  }
});

await test('the pending-row reference carries its {{row}} interpolation in every locale', () => {
  assertEveryLocale(['importModal', 'preview', 'matchedFromRow']);
  for (const locale of LOCALES) {
    const value = docs[locale].importModal.preview.matchedFromRow as string;
    assert.ok(
      value.includes('{{row}}'),
      `${locale}: matchedFromRow lost its {{row}} placeholder, so the row number would never render`,
    );
  }
});

section('── Pre-existing keys this task must not have broken ─────────────');

await test('the tracking-type labels/help the form and the preview both read still exist', () => {
  for (const trackingType of INVENTORY_TRACKING_TYPES) {
    assertEveryLocale(['trackingTypes', trackingType, 'label']);
    assertEveryLocale(['trackingTypes', trackingType, 'help']);
  }
});

await test('the item-form keys that survived the rework still exist', () => {
  for (const field of ['openingStock', 'trackingType', 'gtin']) {
    assertEveryLocale(['itemForm', 'fields', field]);
  }
  assertEveryLocale(['itemForm', 'hints', 'trackingTypeChangeLimited']);
});

console.log(`\n${'─'.repeat(50)}`);
console.log(`Total: ${passed + failed} tests | Passed: ${passed} | Failed: ${failed}`);
__vitestIt('all assertions passed', () => { __vitestExpect(failed).toBe(0); });
