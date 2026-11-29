/**
 * unitTraceabilityUi.test.ts — EPIC-05-TRACE-UNIT-001, frontend contract.
 *
 * Run with: npx tsx src/pages/inventory/__tests__/unitTraceabilityUi.test.ts
 *
 * Source-level guards over the four surfaces this task touched, plus real
 * i18n parity for every string they render:
 *
 *   A. the "Takip Yöntemi" write path (Inventory.tsx + InventoryItemFormModal
 *      + inventoryItemShared)
 *   B. CustodyBoard.tsx — label printing (and everything it must NOT do)
 *   C. CustodyTransferModal.tsx — the lot picker
 *   D. purchase invoice lines — per-unit serial entry, line totals and the
 *      duplicate rules, EXECUTED against purchaseInvoiceLines.ts rather than
 *      pattern-matched (see that section's own note)
 *   E. api.ts / permissions.ts — the client contract and its gate
 *   F. i18n parity across tr/en/fr/de
 *
 * NOTE ON CRLF: every source file here is checked out with CRLF
 * (core.autocrlf=true), so each read normalizes to \n first. Matching raw
 * `\n` would collapse a file into one "line" and make the line-oriented
 * assertions vacuously true.
 */

import { it as __vitestIt, expect as __vitestExpect } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  validatePurchaseInvoiceDraft,
  violationFocusKey,
  quantityInputAttrs,
  serialSlotCount,
  lineSubtotal,
  grandTotal,
  DEFAULT_LINE_QUANTITY,
  type PurchaseLineFacts,
} from '../../../components/inventory/purchaseInvoiceLines';
import { eligibleExistingLots, existingLotSublabel } from '../../../components/inventory/existingLotEligibility';
import { PRO_QUICK_ACTIONS } from '../proQuickActions';
import { resolveFromTest } from '../../../test/testPaths';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err: any) {
    console.error(`  ✗ ${name}`);
    console.error(`      ${err?.message ?? err}`);
    failed++;
  }
}

function section(title: string) {
  console.log(`\n${title}`);
}

function src(relative: string): string {
  return readFileSync(resolveFromTest(relative, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
}

/**
 * Source with comments removed. The "this surface never does X" guards below
 * are forbidden-substring scans, and a well-documented file NAMES the things
 * it must not do — so scanning raw text would fail on the documentation that
 * explains the invariant rather than on a regression.
 */
function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*'))
    .join('\n');
}

function locale(lang: string): any {
  return JSON.parse(src(`../../../locales/${lang}/inventory.json`));
}

/** Resolves `inventory:a.b.c` against a parsed bundle; null when absent. */
function resolveKey(bundle: any, key: string): unknown {
  let node: any = bundle;
  for (const part of key.replace(/^inventory:/, '').split('.')) {
    if (!node || typeof node !== 'object' || !(part in node)) return null;
    node = node[part];
  }
  return node;
}

const inventoryPageSrc = src('../../Inventory.tsx');
/**
 * EPIC-05-UX-CONV-002 moved the item form and the item vocabulary out of
 * pages/Inventory.tsx so the Pro dashboard could open the SAME modal in place
 * instead of navigating to /inventory to open it there.
 *
 * Section A below asserts a property of "the tracking-mode WRITE PATH", not of
 * one file, so it now reads the whole write path — the page, the form and the
 * shared vocabulary — and EVERY assertion in it is left byte-identical. The
 * new A0 case below is what keeps that from being a weakening: it proves the
 * move produced ONE definition, not a second copy that could drift.
 */
const itemFormSrc = src('../../../components/inventory/InventoryItemFormModal.tsx');
const itemSharedSrc = src('../../../components/inventory/inventoryItemShared.ts');
const itemWritePathSrc = [inventoryPageSrc, itemFormSrc, itemSharedSrc].join('\n');
const boardSrc = src('../CustodyBoard.tsx');
const boardCode = codeOnly(boardSrc);
const modalSrc = src('../../../components/inventory/CustodyTransferModal.tsx');
const purchaseSrc = src('../PurchaseInvoices.tsx');
/**
 * EPIC-05-UX-CONV-002: the invoice CREATOR moved out of the page into a
 * multi-line modal, and its rules moved out of the modal into a pure module.
 * Section D reads the modal for the two facts that are genuinely about its
 * JSX, and EXECUTES the rules module for everything else.
 */
const purchaseModalSrc = src('../../../components/inventory/PurchaseInvoiceFormModal.tsx');
// EPIC-05-UX-CONV-001: the per-line editor and the line -> wire mapping moved out of the create
// modal so the draft invoice's line dialog reuses them. The invariants below are unchanged; they
// are now pinned where the code actually lives.
const purchaseLineFieldsSrc = src('../../../components/inventory/PurchaseLineFields.tsx');
const purchaseLineDraftSrc = src('../../../components/inventory/purchaseLineDraft.ts');
const purchaseLineDialogSrc = src('../../../components/inventory/PurchaseInvoiceLineDialog.tsx');
const purchaseRulesSrc = src('../../../components/inventory/purchaseInvoiceLines.ts');
const apiSrc = src('../../../services/api.ts');
const permissionsSrc = src('../../../utils/permissions.ts');
const typesSrc = src('../../../components/inventory/inventoryApiTypes.ts');
const custodyLabelsSrc = codeOnly(src('../../../components/inventory/custodyLabels.ts'));
/**
 * EPIC-05-TRACE-UNIT-001-R1: label printing moved out of CustodyBoard into a
 * shared module, because THREE surfaces now offer it (the board, the approved
 * purchase invoice and the Pro overview). Section B therefore asserts a
 * property of "the client label path", not of one file — and the new B0 case
 * is what keeps that from being a weakening: it proves the move produced ONE
 * caller of the endpoint, not three copies that could drift into a second
 * identifier model.
 */
const labelPrintingSrc = src('../../../components/inventory/labelPrinting.ts');
const labelPrintingCode = codeOnly(labelPrintingSrc);
const labelModalSrc = src('../../../components/inventory/CustodyLabelPrintModal.tsx');
const labelModalCode = codeOnly(labelModalSrc);
const invoiceDetailSrc = src('../PurchaseInvoiceDetail.tsx');
const invoiceDetailCode = codeOnly(invoiceDetailSrc);
const existingLotEligibilitySrc = src('../../../components/inventory/existingLotEligibility.ts');
const quickActionsSrc = src('../proQuickActions.ts');
const proDashboardSrc = src('../ProDashboard.tsx');

const LANGS = ['tr', 'en', 'fr', 'de'] as const;
const bundles = Object.fromEntries(LANGS.map((l) => [l, locale(l)])) as Record<string, any>;

// ─────────────────────────────────────────────────────────────────────────────
section('A. The tracking-mode write path (stock page + item form + shared vocabulary)');

await test('A0. the write path has exactly ONE item form and ONE tracking-mode list — the EPIC-05-UX-CONV-002 move produced no second copy', () => {
  // The whole risk of lifting the form out of the page was that the page
  // would keep a copy and the two would drift — one offering a mode the
  // other refuses, or translating a refusal differently. Both definitions
  // must appear exactly once across the three files, and the page must no
  // longer declare a form of its own.
  const declarations = (s: string, re: RegExp) => (s.match(re) ?? []).length;
  assert.equal(
    declarations(itemWritePathSrc, /const TRACKING_TYPE_KEYS = \[/g),
    1,
    'TRACKING_TYPE_KEYS must be declared exactly once across the item write path',
  );
  assert.equal(
    declarations(itemWritePathSrc, /function ItemFormModal\(\{/g),
    1,
    'ItemFormModal must be declared exactly once across the item write path',
  );
  assert.ok(
    !/function ItemFormModal\(\{/.test(inventoryPageSrc),
    'pages/Inventory.tsx must consume the shared item form, never redeclare one',
  );
  assert.match(
    inventoryPageSrc,
    /import ItemFormModal from '\.\.\/components\/inventory\/InventoryItemFormModal'/,
    'pages/Inventory.tsx must import the shared item form',
  );
});

await test('A1. the form offers exactly the three canonical modes, from ONE list', () => {
  assert.match(itemWritePathSrc, /const TRACKING_TYPE_KEYS = \['QUANTITY', 'LOT', 'SERIALIZED'\] as const;/);
  assert.match(itemWritePathSrc, /TRACKING_TYPE_KEYS\.map\(\(v\) => \(/);
});

await test('A2. the field sends trackingType on BOTH create and edit — one form, one payload', () => {
  assert.match(itemWritePathSrc, /trackingType: form\.trackingType,/);
  assert.match(itemWritePathSrc, /trackingType: initial\.trackingType \?\? 'QUANTITY',/);
});

await test('A3. the mode is user-facing language plus a concrete example, never a raw enum', () => {
  // The option list is keyed off the canonical enum, and the helper line off
  // whatever is currently selected — both through i18n, never a raw value.
  assert.match(itemWritePathSrc, /t\(`inventory:trackingTypes\.\$\{v\}\.label`\)/);
  assert.match(itemWritePathSrc, /t\(`inventory:trackingTypes\.\$\{form\.trackingType\}\.help`\)/);
  for (const lang of LANGS) {
    for (const type of ['QUANTITY', 'LOT', 'SERIALIZED']) {
      const label = resolveKey(bundles[lang], `inventory:trackingTypes.${type}.label`);
      assert.ok(typeof label === 'string' && label.length > 0, `${lang}.${type}.label is missing`);
      assert.notEqual(label, type, `${lang}.${type}.label must not be the raw enum value`);
      const help = resolveKey(bundles[lang], `inventory:trackingTypes.${type}.help`);
      assert.ok(typeof help === 'string' && help.length > 20, `${lang}.${type}.help is missing or too thin`);
    }
  }
});

await test('A4. the opening-stock section is CONDITIONAL on the tracking mode, and only on create', () => {
  // EPIC-05-GS1-UDI-002 replaced "opening stock is offered ONLY for QUANTITY"
  // — which was true because a tracked item could not be created with stock at
  // all — with "opening stock is offered for every mode, and each mode is
  // asked for exactly the traceability its parcels carry". The property being
  // pinned is the same one: the form must not offer a tracked item a way to
  // take on stock WITHOUT the lot/serial identity that stock is.
  //
  // Which fields belong to which mode is decided in ONE place
  // (openingStockTraceability.ts#openingStockFields) so the JSX cannot drift
  // from the payload builder; this asserts the form actually reads it rather
  // than re-deriving the conditions inline.
  assert.match(itemWritePathSrc, /openingStockFields\(trackingType\)/);
  // EPIC-05-LOT-MOVEMENT-UX-001-R2 — the payload builder now reads
  // `effectiveOpeningStock`, not the raw `openingStock` state directly: an
  // UNTOUCHED scan-seeded default (see seededOpeningStockRef's own comment)
  // collapses to EMPTY_OPENING_STOCK before reaching the builder, so a plain
  // "Save" after a GS1/HIBC continuation still creates an empty catalog entry
  // rather than tripping the new traceabilityWithoutQuantity refusal for
  // data the operator never confirmed. `effectiveOpeningStock` itself is
  // derived from nothing but that one `openingStock` state plus the one seed
  // ref — never a second, independently-maintained copy of the fields.
  assert.match(itemWritePathSrc, /buildOpeningStockPayload\(trackingType, effectiveOpeningStock\)/);
  assert.match(itemWritePathSrc, /const effectiveOpeningStock =\s*\n\s*!initial && openingStock\.quantity\.trim\(\) === '' && openingStockUntouchedSinceSeed/);
  assert.match(itemWritePathSrc, /\{!initial && \(/, 'the section must be create-only');
  assert.match(itemWritePathSrc, /openingFields\.lotNumber &&/);
  assert.match(itemWritePathSrc, /openingFields\.serialNumber &&/);
  assert.match(itemWritePathSrc, /openingFields\.expiryDate &&/);
  assert.match(itemWritePathSrc, /openingFields\.manufactureDate &&/);
  // Each mode still gets its own plain-language explanation.
  assert.match(itemWritePathSrc, /inventory:itemForm\.openingStock\.hints\.\$\{trackingType\}/);
});

await test('A4b. the parcel fields are sent under openingBatch, NEVER as product fields', () => {
  // The ownership rule, pinned at the source level: a lot number reaching the
  // InventoryItem payload is the denormalization EPIC-05-GS1-UDI-002 exists to
  // prevent, and it would look completely normal in the UI.
  assert.match(itemWritePathSrc, /openingBatch: opening\.openingBatch/);
  const spreadIdx = itemWritePathSrc.indexOf('await onSave({');
  assert.ok(spreadIdx >= 0, 'could not locate the save payload');
  const payloadBlock = itemWritePathSrc.slice(spreadIdx, itemWritePathSrc.indexOf('});', spreadIdx));
  for (const parcelField of ['lotNumber:', 'serialNumber:', 'manufactureDate:', 'expiryDate:']) {
    assert.ok(
      !payloadBlock.includes(parcelField),
      `the product payload must not carry "${parcelField}" — parcel data belongs under openingBatch`,
    );
  }
});

await test('A5. editing warns that the mode is locked once the item has been used', () => {
  assert.match(itemWritePathSrc, /trackingTypeChangeLimited/);
});

await test('A6. all three backend refusal codes are translated, never shown raw', () => {
  for (const code of [
    'INVENTORY_TRACKING_TYPE_INVALID',
    'INVENTORY_TRACKING_TYPE_TRANSITION_BLOCKED',
    'INVENTORY_TRACKING_TYPE_OPENING_STOCK_UNSUPPORTED',
  ]) {
    const match = itemWritePathSrc.match(new RegExp(`${code}: '([^']+)'`));
    assert.ok(match, `${code} has no i18n mapping in Inventory.tsx`);
    for (const lang of LANGS) {
      assert.ok(resolveKey(bundles[lang], match![1]), `${match![1]} missing from ${lang}/inventory.json`);
    }
  }
});

// ─────────────────────────────────────────────────────────────────────────────
section('B. The client label path — one path, and the client never mints a code');

await test('B0. EXACTLY ONE module calls the label endpoint — no surface has a second label path', () => {
  // A second client path is how a second identifier model gets born. Three
  // screens print labels; all three go through labelPrinting.ts, which is the
  // only file allowed to name generateLabels.
  assert.match(labelPrintingCode, /inventoryCustodyService\.generateLabels\(custodyRecordIds, requestId\)/);
  // EPIC-05-TRACE-UNIT-001-R5 added the GROUP entry point, and it is subject
  // to exactly the same rule: labelPrinting.ts is still the only file allowed
  // to name a label endpoint, so there are two entry points and still ONE
  // client path.
  assert.match(labelPrintingCode, /inventoryCustodyService\.generateGroupLabels\(/);
  for (const [name, code, printFn] of [
    ['CustodyBoard.tsx', boardCode, /printCustodyLabels\(/],
    ['CustodyLabelPrintModal.tsx', labelModalCode, /printWarehouseGroupLabels\(/],
    ['PurchaseInvoiceDetail.tsx', invoiceDetailCode, /printCustodyLabels\(/],
  ] as const) {
    assert.ok(
      !code.includes('generateLabels(') && !code.includes('generateGroupLabels('),
      `${name} calls a label endpoint directly instead of the shared path`,
    );
    assert.match(code, printFn, `${name} must print through the shared path`);
  }
  // Both entry points funnel into ONE blob/window step, so a second surface
  // cannot grow its own download behaviour.
  assert.match(labelPrintingCode, /function openLabelSheet\(/);
});

await test('B1. the client label path mints NOTHING and mutates nothing itself', () => {
  // R4 moved the identity-ensuring step INSIDE the print request, so this is
  // no longer "printing writes nothing anywhere". What it still is — and what
  // actually protects the operator — is that the CLIENT cannot invent a
  // parcel code, cannot reach a mutation endpoint, and passes the caller's
  // ids straight through. Every code on a label comes back from the database.
  for (const forbidden of [
    'assignFromStock',
    'transfer(',
    'receiveReturn',
    'addTransaction',
    'inventoryService.update',
    'consume',
    'generateParcelQrCode',
    'NM-',
    'randomUUID',
    'crypto.',
  ]) {
    assert.ok(!labelPrintingCode.includes(forbidden), `the print path must never contain ${forbidden}`);
  }
  // The ids are the CALLER's, passed straight through — nothing is derived —
  // and the command key is the caller's too, never minted here.
  assert.match(
    labelPrintingCode,
    /export async function printCustodyLabels\(\s*custodyRecordIds: string\[\],\s*requestId: string,\s*\)/,
  );
});

await test('B2. the board reloads ONLY when the server says identities were created', () => {
  // The asymmetry IS the contract, and R4 keeps it — it just moved the
  // dividing line. A pure reprint still changes nothing and still must not
  // reload; a first print genuinely replaces an aggregate row with its units,
  // so refusing to reload would leave the operator looking at a row that no
  // longer exists. An UNREADABLE count is treated as "something may have
  // changed", never as zero.
  const fnStart = boardCode.indexOf('const printLabels = useCallback(');
  const fnBody = boardCode.slice(fnStart, boardCode.indexOf('const toggleLabelSelection', fnStart));
  assert.match(
    fnBody,
    /if \(outcome\.materializedCount === null \|\| outcome\.materializedCount > 0\) await load\(\);/,
    'the reload must be conditional on the SERVER\'s own report, not on the selection',
  );
  assert.ok(
    !/await load\(\);\s*$/m.test(fnBody.replace(/if \([^)]*\) await load\(\);/g, '')),
    'there must be no unconditional reload — a reprint changes nothing',
  );
});

await test('B3. the wording is PRINT, and the hint tells the truth about what a print does', () => {
  assert.match(boardSrc, /t\('inventory:labels\.print'\)/);
  assert.match(boardSrc, /t\('inventory:labels\.printOne'\)/);
  assert.match(boardSrc, /t\('inventory:labels\.reprintHint'\)/);
  for (const lang of LANGS) {
    for (const key of ['inventory:labels.print', 'inventory:labels.printOne', 'inventory:labels.reprintHint']) {
      const value = resolveKey(bundles[lang], key);
      assert.ok(typeof value === 'string' && value.length > 0, `${key} missing from ${lang}`);
    }
    // R3's hint claimed no record and no code is ever created. R4 made half of
    // that false, so the hint must now say BOTH halves: the first print
    // creates the identities, later prints reuse them, and stock never moves.
    // A hint that still promised "nothing is created" would be a lie the
    // operator could act on.
    const hint = String(resolveKey(bundles[lang], 'inventory:labels.reprintHint'));
    assert.ok(hint.length > 60, `${lang} reprintHint is too thin to convey first-print vs reprint`);
    assert.ok(
      /stok|stock|bestand|Bestand/i.test(hint),
      `${lang} reprintHint must still state that stock does not change`,
    );
  }
});

await test('B4. the print button is gated by the predicate mirroring the backend permission', () => {
  assert.match(boardSrc, /canPrintInventoryLabels/);
  assert.match(boardSrc, /const canPrintLabels = canPrintInventoryLabels\(user\);/);
  assert.match(boardCode, /\{canPrintLabels && labelSelectionIds\.length > 0 && \(/);
});

await test('B5. only VISIBLE ticked rows are printed — a filter change cannot print what is hidden', () => {
  assert.match(
    boardCode,
    /filteredRecords\.filter\(\(r\) => selectedForLabels\.has\(r\.id\)\)\.map\(\(r\) => r\.id\)/,
  );
});

await test('B6. a blob error body is read back for its typed code instead of being lost', () => {
  // responseType 'blob' makes err.response.data a Blob, so `data.code` is
  // always undefined — reading it back as text is the only way to recover it.
  assert.match(labelPrintingCode, /export async function readBlobErrorCode/);
  assert.match(labelPrintingCode, /data instanceof Blob/);
  assert.match(labelPrintingCode, /JSON\.parse\(await data\.text\(\)\)\?\.code/);
});

await test('B7. every label refusal code resolves to a real message in all four locales', () => {
  for (const code of [
    'CUSTODY_LABEL_RECORDS_NOT_FOUND',
    'CUSTODY_LABEL_SELECTION_INVALID',
    // EPIC-05-TRACE-UNIT-001-R1 — the receipt-scoped lookup's own refusal.
    'PURCHASE_RECEIPT_NOT_FOUND',
  ]) {
    const match = labelPrintingSrc.match(new RegExp(`${code}: '([^']+)'`));
    assert.ok(match, `${code} has no i18n mapping`);
    for (const lang of LANGS) {
      assert.ok(resolveKey(bundles[lang], match![1]), `${match![1]} missing from ${lang}`);
    }
  }
});

await test('B8. the fail-closed refusal is explained as ALL-or-nothing, not "some were skipped"', () => {
  for (const lang of LANGS) {
    const message = String(resolveKey(bundles[lang], 'inventory:labels.errors.notFound'));
    assert.ok(message.length > 40, `${lang} notFound message is too thin to explain the fail-closed behaviour`);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
section('C. CustodyTransferModal.tsx — the lot picker');

await test('C1. the picker offers ONLY lots the backend marked assignable', () => {
  assert.match(modalSrc, /\(assignable\?\.lots \?\? \[\]\)\.filter\(\(lot\) => lot\.assignable\)/);
});

await test('C2. a lot-tracked assignment cannot be submitted without a lot', () => {
  assert.match(modalSrc, /const stockLotMissing = stockSelected && showStockSection && isLotTracked && !selectedLot;/);
  assert.match(modalSrc, /!stockLotMissing/);
});

await test('C3. the batchId is sent ONLY for a lot-tracked item', () => {
  assert.match(modalSrc, /\.\.\.\(isLotTracked \? \{ batchId: selectedLotId \} : \{\}\)/);
});

await test('C4. changing the lot clears the quantity — a stale number must not be clamped silently', () => {
  const selectIdx = modalSrc.indexOf('id="custody-stock-lot"');
  assert.ok(selectIdx >= 0, 'the lot select is missing');
  const block = modalSrc.slice(selectIdx, selectIdx + 900);
  assert.match(block, /setSelectedLotId\(e\.target\.value\);/);
  assert.match(block, /setStockQuantityInput\(''\);/);
});

await test('C5. a SERIALIZED unit gets no quantity input and is always exactly one unit', () => {
  assert.match(modalSrc, /stockQuantity = isSerialized \? 1 :/);
  assert.match(modalSrc, /stockSelected && !stockOutcome\?\.ok && !isSerialized/);
});

await test('C6. the lot list is rendered in the order the backend returned it (FEFO), not re-sorted', () => {
  assert.match(modalSrc, /assignableLots\.map\(\(lot\) => \{/);
  assert.ok(
    !/assignableLots[\s\S]{0,200}\.sort\(/.test(modalSrc),
    'the modal must not impose its own lot ordering over the FEFO order it was given',
  );
});

await test('C7. a consumed lot shrinks locally, so a second assignment in the same session is capped', () => {
  assert.match(modalSrc, /custodyQuantity: lot\.custodyQuantity \+ quantity,/);
  assert.match(modalSrc, /unmaterializedQuantity: Math\.max\(0, lot\.unmaterializedQuantity - quantity\)/);
});

await test('C8. every lot-picker string exists in all four locales', () => {
  const keys = [
    'inventory:custody.transferModal.lot.label',
    'inventory:custody.transferModal.lot.placeholder',
    'inventory:custody.transferModal.lot.option',
    'inventory:custody.transferModal.lot.expiry',
    'inventory:custody.transferModal.lot.noExpiry',
    'inventory:custody.transferModal.lot.required',
    'inventory:custody.transferModal.lot.serializedNote',
  ];
  for (const key of keys) {
    assert.match(modalSrc, new RegExp(key.replace(/\./g, '\\.')), `${key} is not actually rendered`);
    for (const lang of LANGS) {
      assert.ok(resolveKey(bundles[lang], key), `${key} missing from ${lang}/inventory.json`);
    }
  }
});

// ─────────────────────────────────────────────────────────────────────────────
section('D. Purchase invoice lines — one serial slot per physical unit');

/*
 * EPIC-05-UX-CONV-002 STRENGTHENED THESE FIVE CASES, it did not relax them.
 *
 * D1-D5 used to be REGEXES over PurchaseInvoices.tsx: they asserted that the
 * single-line form's source still contained particular expressions. Those
 * expressions no longer exist, because the creator became a multi-line form
 * and its rules moved into components/inventory/purchaseInvoiceLines.ts —
 * a module with no React and no API client, precisely so the rules can be
 * RUN.
 *
 * So each case below now EXECUTES the real rule against real inputs instead
 * of matching the source that implements it. That is strictly stronger: a
 * regex can only say the code still looks the way it looked, and would pass
 * on an implementation that had been refactored into being wrong. Every
 * property the old case protected is still asserted, plus the multi-line
 * cases the old form could not have (a duplicate ACROSS lines).
 *
 * The two facts that genuinely are about the component's shape — that a
 * QUANTITY line posts no empty tracking extras — stay source assertions,
 * retargeted at the new modal.
 */

function line(over: Partial<PurchaseLineFacts> = {}): PurchaseLineFacts {
  return {
    inventoryItemId: 'item-1',
    itemName: 'Bonding Agent',
    trackingType: 'QUANTITY',
    quantity: '2',
    unitPrice: '10',
    batchLotNo: '',
    expiryDate: '',
    manufactureDate: '',
    serialNumbers: [],
    ...over,
  };
}

const draft = (lines: PurchaseLineFacts[]) =>
  validatePurchaseInvoiceDraft({ supplierId: 'sup-1', invoiceNo: 'INV-1', lines });

await test('D1. the slot count is the unit count, and a fractional quantity offers NO slots', () => {
  assert.equal(serialSlotCount({ trackingType: 'SERIALIZED', quantity: '4' }), 4);
  assert.equal(serialSlotCount({ trackingType: 'SERIALIZED', quantity: '1' }), 1);
  // Rounding here would mint or lose a physical unit, so a fractional
  // quantity offers nothing and is refused instead.
  assert.equal(serialSlotCount({ trackingType: 'SERIALIZED', quantity: '2.5' }), 0);
  assert.equal(serialSlotCount({ trackingType: 'SERIALIZED', quantity: '0' }), 0);
  assert.equal(serialSlotCount({ trackingType: 'SERIALIZED', quantity: '' }), 0);
  // A non-serialized line never offers slots, whatever its quantity.
  assert.equal(serialSlotCount({ trackingType: 'QUANTITY', quantity: '4' }), 0);
  assert.equal(serialSlotCount({ trackingType: 'LOT', quantity: '4' }), 0);

  const violation = draft([line({ trackingType: 'SERIALIZED', quantity: '2.5', serialNumbers: [] })]);
  assert.equal(violation?.key, 'inventory:purchaseInvoices.errors.serializedWholeUnits');
});

await test('D2. an EMPTY slot is preserved as an explicit "no manufacturer serial", not dropped', () => {
  // Any number of empty slots coexist: each one becomes a unit identified by
  // its own NoraMedi qrCode, and Postgres treats NULL serials as distinct.
  assert.equal(
    draft([line({ trackingType: 'SERIALIZED', quantity: '3', serialNumbers: ['', '', ''] })]),
    null,
  );
  assert.equal(
    draft([line({ trackingType: 'SERIALIZED', quantity: '3', serialNumbers: ['SN-1', '', ''] })]),
    null,
  );
  // And the component must not filter them out of the payload either — the
  // count IS the unit count.
  assert.match(purchaseLineDraftSrc, /serialNumbers: line\.serialNumbers\.map\(\(v\) => v\.trim\(\)\)/);
  assert.ok(
    ![purchaseModalSrc, purchaseLineDraftSrc, purchaseLineFieldsSrc].some((source) => /serialNumbers[\s\S]{0,160}\.filter\(\(v[^)]*\) => v/.test(source)),
    'filtering empty slots out would change the count and mint the wrong number of units',
  );
});

await test('D3. a duplicate serial is refused before the draft is created — within a line AND across lines', () => {
  const withinOneLine = draft([
    line({ trackingType: 'SERIALIZED', quantity: '2', serialNumbers: ['SN-9', 'SN-9'] }),
  ]);
  assert.equal(withinOneLine?.key, 'inventory:purchaseInvoices.errors.serialDuplicate');
  assert.equal(withinOneLine?.values?.serial, 'SN-9');

  // The multi-line case the old single-line form could not express: the same
  // serial on two different lines of one invoice. Postgres would refuse it at
  // approval via @@unique([clinicId, itemId, serialNo]); this says so first.
  const acrossLines = draft([
    line({ trackingType: 'SERIALIZED', quantity: '1', serialNumbers: ['SN-7'] }),
    line({ trackingType: 'SERIALIZED', quantity: '1', serialNumbers: ['SN-7'] }),
  ]);
  assert.equal(acrossLines?.key, 'inventory:purchaseInvoices.errors.serialDuplicate');

  // Whitespace must not launder a duplicate past the check.
  const padded = draft([
    line({ trackingType: 'SERIALIZED', quantity: '2', serialNumbers: ['SN-3', '  SN-3 '] }),
  ]);
  assert.equal(padded?.key, 'inventory:purchaseInvoices.errors.serialDuplicate');
});

await test('D4. lot number is required for a LOT item, and a repeated lot on one invoice is refused', () => {
  const missing = draft([line({ trackingType: 'LOT', batchLotNo: '   ' })]);
  assert.equal(missing?.key, 'inventory:purchaseInvoices.errors.lotNoRequired');

  assert.equal(draft([line({ trackingType: 'LOT', batchLotNo: 'L-1' })]), null);

  // Two DIFFERENT lots of the same product are two legitimate lines — the
  // backend allows it and so must the form.
  assert.equal(
    draft([
      line({ trackingType: 'LOT', batchLotNo: 'L-1' }),
      line({ trackingType: 'LOT', batchLotNo: 'L-2' }),
    ]),
    null,
  );
  // The SAME lot twice is ambiguous and is refused by name.
  const repeated = draft([
    line({ trackingType: 'LOT', batchLotNo: 'L-1' }),
    line({ trackingType: 'LOT', batchLotNo: 'L-1' }),
  ]);
  assert.equal(repeated?.key, 'inventory:purchaseInvoices.errors.duplicateLot');

  // And the component must still collect both fields for a LOT line.
  assert.match(purchaseLineFieldsSrc, /inventory:batches\.fields\.lotNo/);
  assert.match(purchaseLineFieldsSrc, /inventory:batches\.fields\.expiryDate/);
});

await test('D4b. C2 — a manufacture date after the expiry it carries is refused; either alone, or in order, is accepted', () => {
  // Both blank: unaffected (dates stay optional, same as before this task).
  assert.equal(draft([line({ trackingType: 'LOT', batchLotNo: 'L-1' })]), null);
  // Only one of the two present: nothing to compare, so no refusal either way.
  assert.equal(
    draft([line({ trackingType: 'LOT', batchLotNo: 'L-1', manufactureDate: '2027-01-01' })]),
    null,
  );
  assert.equal(
    draft([line({ trackingType: 'LOT', batchLotNo: 'L-1', expiryDate: '2027-06-01' })]),
    null,
  );
  // Manufacture on or before expiry: accepted, including the same day.
  assert.equal(
    draft([line({ trackingType: 'LOT', batchLotNo: 'L-1', manufactureDate: '2027-01-01', expiryDate: '2027-06-01' })]),
    null,
  );
  assert.equal(
    draft([line({ trackingType: 'LOT', batchLotNo: 'L-1', manufactureDate: '2027-06-01', expiryDate: '2027-06-01' })]),
    null,
  );
  // Manufacture AFTER expiry: refused, and it names the expiry control.
  const violation = draft([
    line({ trackingType: 'LOT', batchLotNo: 'L-1', manufactureDate: '2027-06-02', expiryDate: '2027-06-01' }),
  ]);
  assert.equal(violation?.key, 'inventory:purchaseInvoices.errors.manufactureAfterExpiry');
  assert.equal(violation?.field, 'lineExpiryDate');
  // A QUANTITY/SERIALIZED line never carries this rule — it is LOT-only,
  // same scope as the lot-number-required rule right above it.
  assert.equal(
    draft([line({ trackingType: 'QUANTITY', manufactureDate: '2027-06-02', expiryDate: '2027-06-01' })]),
    null,
  );

  // The create modal must collect and post manufactureDate exactly the way
  // it already posts expiryDate — no second, divergent code path.
  assert.match(purchaseLineFieldsSrc, /inventory:batches\.fields\.manufactureDate/);
  assert.match(
    purchaseLineDraftSrc,
    /\.\.\.\(line\.trackingType === 'LOT' && line\.manufactureDate \? \{ manufactureDate:/,
  );
  // ...and so must the draft editor, or a value the create modal captured
  // would be silently dropped the first time the draft is resumed and saved.
  // (EPIC-05-UX-CONV-001: the draft editor now persists through the SAME mapping, so it cannot diverge.)
  assert.match(invoiceDetailSrc, /items: next\.map\(lineDraftToPayload\)/);
  assert.match(purchaseLineDraftSrc, /manufactureDate: dateInputValue\(dto\.manufactureDate\)/);
});

await test('D5. a QUANTITY line posts exactly the body it always did — no empty tracking extras', () => {
  assert.match(purchaseLineDraftSrc, /\.\.\.\(line\.trackingType === 'LOT' && line\.batchLotNo\.trim\(\) \? \{ batchLotNo:/);
  assert.match(purchaseLineDraftSrc, /\.\.\.\(line\.trackingType === 'LOT' && line\.expiryDate \? \{ expiryDate:/);
  assert.match(purchaseLineDraftSrc, /line\.trackingType === 'SERIALIZED' && line\.serialNumbers\.length > 0/);

  // A QUANTITY line carries none of them, so nothing extra is ever sent.
  assert.equal(draft([line()]), null);
});

await test('D8. a QUANTITY item on two lines is refused — nothing distinguishes them', () => {
  const duplicate = draft([line(), line()]);
  assert.equal(duplicate?.key, 'inventory:purchaseInvoices.errors.duplicateItem');
  // Two DIFFERENT quantity items are of course fine.
  assert.equal(draft([line(), line({ inventoryItemId: 'item-2', itemName: 'Composite' })]), null);
});

await test('D9. line totals: a blank price is not zero, and the grand total is the sum of what is computable', () => {
  // 0 is a real unit price (a free sample); blank is "not filled in yet".
  // Collapsing them would let an untouched field post a zero-value line.
  assert.equal(lineSubtotal({ quantity: '3', unitPrice: '0' }), 0);
  assert.equal(lineSubtotal({ quantity: '3', unitPrice: '' }), null);
  assert.equal(lineSubtotal({ quantity: '', unitPrice: '5' }), null);
  assert.equal(lineSubtotal({ quantity: '2.5', unitPrice: '4' }), 10);

  assert.equal(
    grandTotal([
      { quantity: '2', unitPrice: '10' },
      { quantity: '3', unitPrice: '5' },
      { quantity: '', unitPrice: '' },
    ]),
    35,
  );

  const blankPrice = draft([line({ unitPrice: '' })]);
  assert.equal(blankPrice?.key, 'inventory:purchaseInvoices.errors.linePrice');
  assert.equal(draft([line({ unitPrice: '0' })]), null);
});

await test('D10. an invoice needs at least one line, and a touched-but-itemless row is refused rather than dropped', () => {
  const emptyDraft = validatePurchaseInvoiceDraft({
    supplierId: 'sup-1',
    invoiceNo: 'INV-1',
    lines: [line({ inventoryItemId: '', itemName: '' })],
  });
  assert.equal(emptyDraft?.key, 'inventory:purchaseInvoices.errors.lineRequired');

  // An UNTOUCHED spare row is ignored — "+ Satır Ekle" then changing your
  // mind must not block the save.
  assert.equal(
    draft([line(), { ...line({ inventoryItemId: '', itemName: '' }), quantity: DEFAULT_LINE_QUANTITY, unitPrice: '' }]),
    null,
  );
  // A row the operator TYPED INTO but left without an item is refused:
  // silently dropping it is how a product goes missing from an order.
  const touched = draft([
    line(),
    { ...line({ inventoryItemId: '', itemName: '' }), quantity: '5', unitPrice: '' },
  ]);
  assert.equal(touched?.key, 'inventory:purchaseInvoices.errors.incompleteLine');
});

await test('D11. supplier and invoice number are required before anything else is judged', () => {
  assert.equal(
    validatePurchaseInvoiceDraft({ supplierId: '', invoiceNo: 'INV-1', lines: [line()] })?.key,
    'inventory:purchaseInvoices.errors.supplierRequired',
  );
  assert.equal(
    validatePurchaseInvoiceDraft({ supplierId: 'sup-1', invoiceNo: '   ', lines: [line()] })?.key,
    'inventory:purchaseInvoices.errors.invoiceNoRequired',
  );
});

await test('D12. every violation key this module can return exists in all four locales', () => {
  // Enumerated from the module itself, so a NEW refusal cannot ship without
  // its four translations.
  const keys = [
    'inventory:purchaseInvoices.errors.supplierRequired',
    'inventory:purchaseInvoices.errors.invoiceNoRequired',
    'inventory:purchaseInvoices.errors.lineRequired',
    'inventory:purchaseInvoices.errors.incompleteLine',
    'inventory:purchaseInvoices.errors.lineQuantity',
    'inventory:purchaseInvoices.errors.linePrice',
    'inventory:purchaseInvoices.errors.lotNoRequired',
    'inventory:purchaseInvoices.errors.serializedWholeUnits',
    'inventory:purchaseInvoices.errors.duplicateItem',
    'inventory:purchaseInvoices.errors.duplicateLot',
    'inventory:purchaseInvoices.errors.serialDuplicate',
    'inventory:purchaseInvoices.errors.manufactureAfterExpiry',
  ];
  const declared = [...purchaseRulesSrc.matchAll(/key: '(inventory:[^']+)'/g)].map((m) => m[1]);
  for (const key of new Set(declared)) {
    assert.ok(keys.includes(key), `purchaseInvoiceLines.ts returns ${key}, which this list does not cover`);
  }
  for (const key of keys) {
    for (const lang of LANGS) {
      assert.ok(resolveKey(bundles[lang], key), `${key} missing from ${lang}/inventory.json`);
    }
  }
});

section('D-LOT. Existing-lot eligibility (controller review round 3, P0 #3/#4)');

await test('D-LOT.1. ELIGIBLE EXISTING LOT = status === "active" — every other state is excluded', () => {
  const batches = [
    { id: 'b-active', lotNo: 'L-1', status: 'active', expiryDate: null, manufactureDate: null },
    { id: 'b-depleted', lotNo: 'L-2', status: 'depleted', expiryDate: null, manufactureDate: null },
    { id: 'b-quarantined', lotNo: 'L-3', status: 'quarantined', expiryDate: null, manufactureDate: null },
    { id: 'b-recalled', lotNo: 'L-4', status: 'recalled', expiryDate: null, manufactureDate: null },
    { id: 'b-expired', lotNo: 'L-5', status: 'expired', expiryDate: null, manufactureDate: null },
  ];
  const eligible = eligibleExistingLots(batches);
  assert.deepEqual(eligible.map((c) => c.id), ['b-active']);
});

await test('D-LOT.2. a batch with no lotNo is never offered, even when active', () => {
  const eligible = eligibleExistingLots([
    { id: 'b-1', lotNo: null, status: 'active', expiryDate: null, manufactureDate: null },
    { id: 'b-2', lotNo: '', status: 'active', expiryDate: null, manufactureDate: null },
  ]);
  assert.deepEqual(eligible, []);
});

await test('D-LOT.3. two ACTIVE rows sharing one lotNo are BOTH offered, as distinct options — no silent FEFO-first collapse', () => {
  // The accepted SAME_LOT_RECEIPT_STORAGE_MODEL = A contract permits exactly
  // this: a genuine second delivery of a lot already on file, with its own
  // (possibly different) manufacture/expiry.
  const batches = [
    { id: 'b-early', lotNo: 'SHARED-LOT', status: 'active', expiryDate: '2027-01-01T00:00:00.000Z', manufactureDate: '2026-01-01T00:00:00.000Z' },
    { id: 'b-late', lotNo: 'SHARED-LOT', status: 'active', expiryDate: '2028-06-01T00:00:00.000Z', manufactureDate: '2027-06-01T00:00:00.000Z' },
  ];
  const eligible = eligibleExistingLots(batches);
  assert.equal(eligible.length, 2, 'both active rows sharing a lotNo must survive as separate choices');
  assert.deepEqual(eligible.map((c) => c.id).sort(), ['b-early', 'b-late']);
  // Each choice keeps ITS OWN dates — neither is silently given the other's.
  const early = eligible.find((c) => c.id === 'b-early')!;
  const late = eligible.find((c) => c.id === 'b-late')!;
  assert.equal(early.expiryDate, '2027-01-01T00:00:00.000Z');
  assert.equal(late.expiryDate, '2028-06-01T00:00:00.000Z');
  assert.notEqual(early.manufactureDate, late.manufactureDate);
});

await test('D-LOT.4. the sublabel disambiguates by whatever dates a choice actually carries, and is silent when it carries neither', () => {
  assert.equal(
    existingLotSublabel({ expiryDate: '2027-01-01', manufactureDate: '2026-01-01' })?.key,
    'inventory:purchaseInvoices.lotSourcing.existingLotSublabelFull',
  );
  assert.equal(
    existingLotSublabel({ expiryDate: null, manufactureDate: '2026-01-01' })?.key,
    'inventory:purchaseInvoices.lotSourcing.existingLotSublabelManufactureOnly',
  );
  assert.equal(
    existingLotSublabel({ expiryDate: '2027-01-01', manufactureDate: null })?.key,
    'inventory:purchaseInvoices.lotSourcing.existingLotSublabel',
  );
  assert.equal(existingLotSublabel({ expiryDate: null, manufactureDate: null }), null);
});

await test('D-LOT.5. every sublabel key exists in all four locales', () => {
  const keys = [
    'inventory:purchaseInvoices.lotSourcing.existingLotSublabel',
    'inventory:purchaseInvoices.lotSourcing.existingLotSublabelFull',
    'inventory:purchaseInvoices.lotSourcing.existingLotSublabelManufactureOnly',
  ];
  for (const key of keys) {
    for (const lang of LANGS) {
      assert.ok(resolveKey(bundles[lang], key), `${key} missing from ${lang}/inventory.json`);
    }
  }
});

await test('D-LOT.6. PurchaseInvoiceFormModal reuses this module rather than re-deriving eligibility inline', () => {
  assert.match(purchaseLineFieldsSrc, /import \{ eligibleExistingLots, existingLotSublabel/);
  assert.match(purchaseLineFieldsSrc, /eligibleExistingLots\(rows\)/);
  // The old dedup-by-lotNo / recalled-only-exclusion shape must be gone, not
  // just superseded — a leftover copy could silently come back into use.
  assert.ok(
    !purchaseModalSrc.includes("b.status === 'recalled'") && !purchaseLineFieldsSrc.includes("b.status === 'recalled'"),
    'the old recalled-only exclusion must not still be present',
  );
  assert.ok(
    !existingLotEligibilitySrc.includes("=== 'recalled'"),
    'eligibility must be the active-only rule, not a recalled-only exclusion',
  );
});

section('E. Client contract and permission gate');

await test('E1. api.ts declares exactly one label client method, and it requests a blob', () => {
  assert.equal((apiSrc.match(/generateLabels:/g) ?? []).length, 1);
  assert.match(
    apiSrc,
    /api\.post\('\/inventory\/custody\/labels', \{ custodyRecordIds, requestId \}, \{ responseType: 'blob' \}\)/,
  );
  // R4 retires the client-side split verb entirely: the operator never
  // invokes materialization as a separate action, so no client method may
  // offer one. A surviving caller would be a second workflow into the same
  // state change — exactly what the frozen product contract forbids.
  assert.ok(
    !apiSrc.includes('materialize-units'),
    'the client must no longer offer a separate materialization verb',
  );
});

await test('E2. assignFromStock carries batchId and overrideReason', () => {
  assert.match(apiSrc, /batchId\?: string \| null;/);
  assert.match(apiSrc, /overrideReason\?: string \| null;/);
});

await test('E3. the DTOs mirror the backend lot contract', () => {
  assert.match(typesSrc, /export interface AssignableLotDto \{/);
  for (const field of ['batchId', 'lotNo', 'serialNo', 'expiryDate', 'unmaterializedQuantity', 'isExpired', 'assignable']) {
    assert.match(typesSrc, new RegExp(`${field}:`), `AssignableLotDto is missing ${field}`);
  }
  assert.match(typesSrc, /lots: AssignableLotDto\[\];/);
});

await test('E4. canPrintInventoryLabels is its OWN predicate, not an alias of the nav one', () => {
  assert.match(permissionsSrc, /export function canPrintInventoryLabels\(/);
  // It must not simply delegate — the two mirror DIFFERENT backend gates and
  // collapsing them would silently widen printing if either moved.
  const fnStart = permissionsSrc.indexOf('export function canPrintInventoryLabels(');
  const fnBody = permissionsSrc.slice(fnStart, permissionsSrc.indexOf('\n}', fnStart));
  assert.ok(
    !/canViewInventoryCustody\(/.test(fnBody),
    'canPrintInventoryLabels must not delegate to the broader nav predicate',
  );
  // FRONT_DESK and FINANCE hold no location.read and must be absent.
  assert.ok(!/FRONT_DESK/.test(fnBody), 'FRONT_DESK does not hold inventory.location.read');
  assert.ok(!/FINANCE/.test(fnBody), 'FINANCE does not hold inventory.location.read');
});

await test('E5. the retired refusal code is gone from the client error map', () => {
  assert.ok(
    !/STOCK_ASSIGNMENT_REQUIRES_QUANTITY_TRACKING/.test(custodyLabelsSrc),
    'the backend can no longer emit this code; a stale mapping would be dead weight',
  );
  assert.match(custodyLabelsSrc, /STOCK_ASSIGNMENT_REQUIRES_BATCH:/);
});

// ─────────────────────────────────────────────────────────────────────────────
section('F. i18n parity');

await test('F1. tr/en/fr/de carry EXACTLY the same inventory key set', () => {
  const flatten = (obj: any, prefix = ''): string[] => {
    const out: string[] = [];
    for (const key of Object.keys(obj)) {
      const value = obj[key];
      const path = prefix ? `${prefix}.${key}` : key;
      if (value && typeof value === 'object' && !Array.isArray(value)) out.push(...flatten(value, path));
      else out.push(path);
    }
    return out;
  };
  const base = new Set(flatten(bundles.tr));
  for (const lang of LANGS) {
    const current = new Set(flatten(bundles[lang]));
    const missing = [...base].filter((k) => !current.has(k));
    const extra = [...current].filter((k) => !base.has(k));
    assert.deepEqual(missing, [], `${lang} is missing: ${missing.join(', ')}`);
    assert.deepEqual(extra, [], `${lang} has extra keys: ${extra.join(', ')}`);
  }
});

await test('F2. no new string is blank, and none is a copy of the tr text in another language', () => {
  const newKeys = [
    'inventory:trackingTypes.QUANTITY.label',
    'inventory:trackingTypes.LOT.label',
    'inventory:trackingTypes.SERIALIZED.label',
    'inventory:itemForm.fields.trackingType',
    'inventory:labels.print',
    'inventory:labels.printOne',
    'inventory:labels.reprintHint',
    'inventory:custody.transferModal.lot.label',
    'inventory:purchaseInvoices.serials.title',
  ];
  for (const key of newKeys) {
    const turkish = String(resolveKey(bundles.tr, key));
    assert.ok(turkish.trim().length > 0, `tr ${key} is blank`);
    for (const lang of ['en', 'fr', 'de'] as const) {
      const value = String(resolveKey(bundles[lang], key));
      assert.ok(value.trim().length > 0, `${lang} ${key} is blank`);
      // An interpolation-only string ("{{count}}") could legitimately match;
      // none of the keys above is one.
      assert.notEqual(value, turkish, `${lang} ${key} is an untranslated copy of the Turkish text`);
    }
  }
});

await test('F3. every interpolation placeholder is present in all four languages', () => {
  const withPlaceholders: Array<[string, string[]]> = [
    ['inventory:labels.selectedCount', ['count']],
    ['inventory:custody.transferModal.lot.option', ['identity', 'quantity']],
    ['inventory:custody.transferModal.lot.expiry', ['date']],
    ['inventory:purchaseInvoices.serials.title', ['count']],
    ['inventory:purchaseInvoices.serials.slotLabel', ['index']],
    ['inventory:purchaseInvoices.serials.slotPlaceholder', ['index']],
    ['inventory:purchaseInvoices.errors.serialDuplicate', ['serial']],
  ];
  for (const [key, placeholders] of withPlaceholders) {
    for (const lang of LANGS) {
      const value = String(resolveKey(bundles[lang], key));
      for (const placeholder of placeholders) {
        assert.ok(
          value.includes(`{{${placeholder}}}`),
          `${lang} ${key} lost the {{${placeholder}}} placeholder — it would render a literal gap`,
        );
      }
    }
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// EPIC-05-TRACE-UNIT-001-R1 — the production closure findings.
// ═════════════════════════════════════════════════════════════════════════════

// ─────────────────────────────────────────────────────────────────────────────
section('G. SERIALIZED quantity input — integer semantics (production finding B)');

await test('G1. quantityInputAttrs gives SERIALIZED min=1 step=1', () => {
  // Production: the spinner on a SERIALIZED line went 1 -> 1.01 -> 1.02,
  // because every line used the one generic step="0.01". A serialized line
  // materializes ONE physical unit per whole unit received, so 1.01 units is
  // a value that cannot exist and the backend is obliged to refuse.
  assert.deepEqual(quantityInputAttrs('SERIALIZED'), { min: 1, step: 1 });
});

await test('G2. QUANTITY and LOT keep their existing fractional semantics — this is NOT a global change', () => {
  // 2.5 litres of a solution and 0.5 kg of a material are real received
  // quantities the backend accepts. Making every line integer-only would
  // break them.
  assert.deepEqual(quantityInputAttrs('QUANTITY'), { min: 0.01, step: 0.01 });
  assert.deepEqual(quantityInputAttrs('LOT'), { min: 0.01, step: 0.01 });
});

await test('G3. a fractional SERIALIZED quantity is REFUSED, and it names the quantity box', () => {
  const violation = validatePurchaseInvoiceDraft({
    supplierId: 'sup-1',
    invoiceNo: 'INV-1',
    lines: [line({ trackingType: 'SERIALIZED', quantity: '1.5' })],
  });
  assert.ok(violation, 'a half unit of a serialized product must not be submittable');
  assert.equal(violation!.key, 'inventory:purchaseInvoices.errors.serializedWholeUnits');
  // Pointing at a serial slot would send the operator to a control that is
  // not on screen — the slots do not exist BECAUSE the count is fractional.
  assert.equal(violation!.field, 'lineQuantity');
  assert.equal(violation!.lineIndex, 0);
});

await test('G4. a fractional QUANTITY line is still accepted — the refusal is type-specific', () => {
  assert.equal(
    validatePurchaseInvoiceDraft({
      supplierId: 'sup-1',
      invoiceNo: 'INV-1',
      lines: [line({ trackingType: 'QUANTITY', quantity: '2.5' })],
    }),
    null,
  );
  assert.equal(
    validatePurchaseInvoiceDraft({
      supplierId: 'sup-1',
      invoiceNo: 'INV-1',
      lines: [line({ trackingType: 'LOT', quantity: '0.5', batchLotNo: 'L1' })],
    }),
    null,
  );
});

await test('G5. BOTH purchase surfaces derive min/step from the line, not from a literal', () => {
  // EPIC-05-UX-CONV-001: both surfaces now render the ONE shared line editor, so the rule is pinned
  // once, where the input lives, and each surface is proven to use that editor rather than its own input.
  assert.match(purchaseLineFieldsSrc, /const qtyAttrs = quantityInputAttrs\(line\.trackingType\)/);
  assert.match(purchaseLineFieldsSrc, /min=\{qtyAttrs\.min\}/);
  assert.match(purchaseLineFieldsSrc, /step=\{qtyAttrs\.step\}/);
  assert.match(purchaseModalSrc, /<PurchaseLineFields\b/);
  assert.match(purchaseLineDialogSrc, /<PurchaseLineFields\b/);
  // The draft PAGE no longer owns a quantity input of any kind (the old inline editor had two).
  assert.ok(!/type="number"/.test(invoiceDetailSrc), 'the draft page must not edit lines inline');
  assert.ok(!invoiceDetailSrc.includes('lineQuantityAttrs'), 'the second, page-local quantity rule must be gone');
  // No quantity input anywhere in these files may still hardcode the step.
  for (const [name, source] of [
    ['create modal', purchaseModalSrc],
    ['shared line editor', purchaseLineFieldsSrc],
    ['draft editor', invoiceDetailSrc],
  ] as const) {
    const quantityInputs = source.match(/min=\{0\.01\}\s+step="0\.01"/g) ?? [];
    assert.equal(quantityInputs.length, 0, `${name} still hardcodes a fractional quantity step`);
  }
});

await test('G5b. create and draft-edit share ONE line editor, ONE wire mapping and ONE set of money helpers (EPIC-05-UX-CONV-001)', () => {
  // One editor: the create form renders it inline, the draft page renders it in the line dialog.
  assert.match(invoiceDetailSrc, /<PurchaseInvoiceLineDialog\b/);
  assert.match(purchaseLineDialogSrc, /<PurchaseLineFields\b/);
  // One wire mapping: neither surface builds a line payload by hand any more.
  assert.match(purchaseModalSrc, /items: startedLines\.map\(lineDraftToPayload\)/);
  assert.match(invoiceDetailSrc, /items: next\.map\(lineDraftToPayload\)/);
  for (const [name, source] of [['create modal', purchaseModalSrc], ['draft page', invoiceDetailSrc]] as const) {
    assert.ok(!/batchLotNo: l(ine)?\.batchLotNo \|\| null/.test(source), `${name} still hand-builds a line payload`);
  }
  // The mapping carries the two fields the old draft payload silently dropped on every save.
  assert.match(purchaseLineDraftSrc, /\.\.\.\(line\.unitId \? \{ unitId: line\.unitId \} : \{\}\)/);
  assert.match(purchaseLineDraftSrc, /serialNumbers: line\.serialNumbers\.map/);
  // One set of money helpers: nothing here re-implements the rounding contract.
  for (const [name, source] of [
    ['line editor', purchaseLineFieldsSrc],
    ['line dialog', purchaseLineDialogSrc],
    ['draft page', invoiceDetailSrc],
    ['line draft module', purchaseLineDraftSrc],
  ] as const) {
    assert.ok(!/toCanonicalMinorUnits|roundMoney|Math\.round\(/.test(codeOnly(source).replace(/%\$\{Math\.round\(/g, '')), `${name} must not re-implement money rounding`);
  }
});

// EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 5) — G5 above never covered
// pages/Inventory.tsx's own TransactionModal quantity input, which is
// exactly where the production repro (typing integer `2`, browser reports
// nearest valid ~1.01/~2.01) happened: `min={0.01}` was hardcoded alongside
// a dynamic `step={quantityInputStep(...)}`, so an integer-only unit's
// min/step pair never aligned. This pins the fix so it cannot regress the
// same way G5 already guards the purchase-invoice surfaces.
await test('G6. pages/Inventory.tsx TransactionModal quantity input derives min from the SAME precision helper as step, never a literal', () => {
  assert.doesNotMatch(
    inventoryPageSrc,
    /type="number"\s*\n\s*min=\{0\.01\}/,
    'Inventory.tsx must not hardcode min={0.01} on a quantity input whose step is dynamic (Finding 5 regression)',
  );
  assert.match(
    inventoryPageSrc,
    /min=\{quantityInputMin\(quantityPrecisionSubject\)\}/,
    'Inventory.tsx TransactionModal quantity input must derive min via quantityInputMin(), matching step',
  );
  assert.match(inventoryPageSrc, /import\s*\{[^}]*quantityInputMin[^}]*\}\s*from\s*'\.\.\/components\/inventory\/quantityPrecision'/);
});

// ─────────────────────────────────────────────────────────────────────────────
section('H. Validation visibility — a refused submit is never silent (production finding C)');

await test('H1. a blank invoiceNo refuses the submit and names the invoiceNo field', () => {
  // Production: the operator left invoiceNo blank, pressed save from a
  // scrolled position, and nothing appeared to happen — the banner is at the
  // top of a scrollable dialog.
  const violation = validatePurchaseInvoiceDraft({
    supplierId: 'sup-1',
    invoiceNo: '   ',
    lines: [line({})],
  });
  assert.ok(violation, 'a draft without the supplier invoice number must not post');
  assert.equal(violation!.key, 'inventory:purchaseInvoices.errors.invoiceNoRequired');
  assert.equal(violation!.field, 'invoiceNo');
  assert.equal(violation!.lineIndex, null);
});

await test('H2. invoiceNo is NEVER auto-generated — it mirrors the supplier document', () => {
  for (const [name, source] of [['create modal', purchaseModalSrc], ['draft editor', invoiceDetailSrc]] as const) {
    for (const forbidden of ['randomUUID', 'Math.random', 'nextInvoiceNo', 'generateInvoiceNo']) {
      assert.ok(!source.includes(forbidden), `${name} must not invent an invoice number (${forbidden})`);
    }
  }
});

await test('H3. EVERY violation carries a focus target, and the key is stable', () => {
  const cases: Array<[string, ReturnType<typeof line>[]]> = [
    ['supplier', []],
  ];
  void cases;
  const violations = [
    validatePurchaseInvoiceDraft({ supplierId: '', invoiceNo: 'INV', lines: [line({})] }),
    validatePurchaseInvoiceDraft({ supplierId: 's', invoiceNo: '', lines: [line({})] }),
    validatePurchaseInvoiceDraft({ supplierId: 's', invoiceNo: 'INV', lines: [line({ inventoryItemId: '' })] }),
    validatePurchaseInvoiceDraft({ supplierId: 's', invoiceNo: 'INV', lines: [line({ quantity: '0' })] }),
    validatePurchaseInvoiceDraft({ supplierId: 's', invoiceNo: 'INV', lines: [line({ unitPrice: '' })] }),
    validatePurchaseInvoiceDraft({ supplierId: 's', invoiceNo: 'INV', lines: [line({ trackingType: 'LOT', batchLotNo: '' })] }),
    validatePurchaseInvoiceDraft({
      supplierId: 's',
      invoiceNo: 'INV',
      lines: [line({ trackingType: 'SERIALIZED', quantity: '2', serialNumbers: ['A', 'A'] })],
    }),
  ];
  const seen = new Set<string>();
  for (const violation of violations) {
    assert.ok(violation, 'expected a refusal');
    assert.ok(violation!.field, `${violation!.key} has no focus target`);
    assert.ok(typeof violation!.key === 'string' && violation!.key.startsWith('inventory:'));
    seen.add(violationFocusKey(violation!));
  }
  assert.deepEqual([...seen].sort(), [
    'invoiceNo',
    'lineItem:0',
    'lineLotNo:0',
    'lineQuantity:0',
    'lineSerial:0:1',
    'lineUnitPrice:0',
    'supplier',
  ]);
});

await test('H4. the reported line index is the operator\'s row, not the filtered subset\'s', () => {
  // An untouched spare row above the offending one used to shift every index
  // by one, which would focus the wrong line.
  const violation = validatePurchaseInvoiceDraft({
    supplierId: 's',
    invoiceNo: 'INV',
    lines: [
      line({ inventoryItemId: '', quantity: DEFAULT_LINE_QUANTITY, unitPrice: '' }),
      line({ inventoryItemId: 'item-2', itemName: 'B', quantity: '0' }),
    ],
  });
  assert.ok(violation);
  assert.equal(violation!.lineIndex, 1, 'the index must count the untouched spare row');
  assert.equal(violationFocusKey(violation!), 'lineQuantity:1');
});

await test('H5. the modal focuses the offending control and marks it accessibly invalid', () => {
  assert.match(purchaseModalSrc, /const found = validatePurchaseInvoiceDraft\(/);
  assert.match(purchaseModalSrc, /focusViolation\(found\)/);
  assert.match(purchaseModalSrc, /scrollIntoView/);
  assert.match(purchaseModalSrc, /'aria-invalid': true/);
  assert.match(purchaseModalSrc, /'aria-describedby': FORM_ERROR_ID/);
  assert.match(purchaseModalSrc, /id=\{FORM_ERROR_ID\} role="alert"/);
});

await test('H6. NOTHING is posted when the form is invalid — the guard precedes onCreate', () => {
  const handler = purchaseModalSrc.slice(
    purchaseModalSrc.indexOf('const handleSubmit = async'),
    purchaseModalSrc.indexOf('const invoiceNoInvalid'),
  );
  const guardIdx = handler.indexOf('const found = validatePurchaseInvoiceDraft(');
  const postIdx = handler.indexOf('await onCreate({');
  assert.ok(guardIdx >= 0 && postIdx > guardIdx, 'the request must be behind the validation guard');
  assert.match(handler.slice(guardIdx, postIdx), /if \(found\) \{[\s\S]*return;\s*\}/);
});

await test('H7. every validation rule still lives in the ONE central module', () => {
  // The fix must not have become "dozens of duplicate inline validations".
  const modalCode = codeOnly(purchaseModalSrc);
  assert.equal(
    (modalCode.match(/validatePurchaseInvoiceDraft\(/g) ?? []).length,
    1,
    'the modal must call the central validator exactly once',
  );
  for (const inlineRule of ['.trim() === \'\' ? ', 'Number.isInteger(', 'duplicateLot', 'serialDuplicate']) {
    assert.ok(!modalCode.includes(inlineRule), `a rule leaked back into the component: ${inlineRule}`);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
section('I. Overview label entry point (production finding E)');

await test('I1. the Overview action is a MODAL — opening it cannot also navigate', () => {
  const action = PRO_QUICK_ACTIONS.find((a) => a.id === 'printLabels');
  assert.ok(action, 'the Overview must offer a label entry point');
  assert.equal(action!.kind, 'modal');
  assert.ok(!('to' in action!), 'a modal action has nowhere to put a destination — the defect is unrepresentable');
});

await test('I2. closing it leaves the operator on the Overview', () => {
  // The dialog is component state, not a route, so closing it only clears
  // that state. A navigate() on close would be the exact defect
  // EPIC-05-UX-CONV-002 removed.
  assert.match(proDashboardSrc, /\{openModal === 'printLabels' && \(/);
  assert.match(proDashboardSrc, /<CustodyLabelPrintModal\s+onClose=\{\(\) => setOpenModal\(null\)\}/);
  assert.ok(!/useNavigate/.test(proDashboardSrc), 'the Overview must not navigate at all');
  assert.ok(!/navigate\(/.test(codeOnly(labelModalSrc)), 'the label dialog must not navigate on close');
  assert.ok(
    !/navigate|useNavigate|window\.location/.test(codeOnly(labelModalSrc)),
    'nothing in the dialog may navigate',
  );
});

await test('I3. the dialog is an entry point to the EXISTING system — no second renderer, no generator', () => {
  // The §I3 rule is UNCHANGED by R4 and is now load-bearing for the whole
  // task: the print dialog must be structurally incapable of minting a
  // parcel identifier. Every code it shows came back from the database.
  for (const forbidden of [
    'generateParcelQrCode',
    'randomUUID',
    'crypto.',
    'NM-',
    'pdfkit',
    'qrcode',
    'jsPDF',
    'inventoryCustodyService.generateLabels',
    'inventoryCustodyService.generateGroupLabels',
  ]) {
    assert.ok(!labelModalCode.includes(forbidden), `the label dialog must never contain ${forbidden}`);
  }
  // R5: the dialog names the GROUP and the MODE and nothing else. It cannot
  // send an identifier because it has none — which makes "every label carries
  // an already-persisted code" structural rather than a convention.
  assert.match(
    labelModalCode,
    /printWarehouseGroupLabels\(\s*\{ itemId: group\.itemId, batchId: group\.batchId \},\s*mode,\s*printRequestId\.current,\s*\)/,
  );
});

await test('I4. the dialog reaches NO mutation endpoint of its own, and never CLAIMS an unreported print', () => {
  // R5: the dialog's read is the labeled/unlabeled reconciliation, not the raw
  // parcel list. It is a READ — opening a modal is not a business action, so
  // nothing is reconciled into custody just by looking.
  assert.match(
    labelModalCode,
    /inventoryCustodyService\.getLabelGroups\(itemId \? \{ itemId \} : undefined\)/,
  );
  // The dialog calls exactly ONE endpoint that can write, and it is the
  // print. It is not a stock movement, not a transfer, not a consume, not a
  // transaction — and, since R4, not a separate materialization verb either.
  for (const forbidden of [
    'assignFromStock', '.create(', 'transfer(', 'consume(', 'addTransaction', 'materializeUnits',
  ]) {
    assert.ok(!labelModalCode.includes(forbidden), `the label dialog must never call ${forbidden}`);
  }
  const printFn = labelModalCode.slice(
    labelModalCode.indexOf('const runPrint = async'),
    labelModalCode.indexOf('const printing = printingKey'),
  );
  assert.ok(printFn.length > 0, 'could not isolate the print handler');
  // R5 INVERTS R4's conditional reload, deliberately. R4 reloaded only when
  // the server reported creating something, because printing otherwise
  // changed nothing the dialog displayed. R5 displays the labeled/unlabeled
  // SPLIT, which every successful print moves — leaving "Yeni/etiketsiz: 5"
  // on screen after printing those five invites a double print. A reprint's
  // reload is free: it renders the same line.
  assert.match(printFn, /await load\(\);/, 'the numbers must be refreshed after a print');
  assert.ok(
    !/if \(outcome\.materializedCount === null \|\| outcome\.materializedCount > 0\)/.test(printFn),
    'R5 reloads unconditionally — the displayed split is what a print changes',
  );
  // ...but the "N identities created" banner is still stated ONLY when the
  // server said so, never inferred from what was on screen.
  assert.match(
    printFn,
    /if \(outcome\.materializedCount\) \{\s*setPrintNotice\(/,
    'the created-count banner must come from the SERVER\'s own report',
  );
});

await test('I5. every group states the THREE NUMBERS, and each button states its own count', () => {
  // R3's column said what a row IS. R4 added how many stickers it would
  // print. Neither could answer the question production actually asks —
  // "I have 15, ten are done, how many more?" — because both described
  // PARCELS and unlabeled stock may have no parcel row at all.
  //
  // R5 states the whole decision on one product line, in the frozen contract's
  // own wording: Depoda / Kayıtlı etiket / Yeni-etiketsiz.
  assert.match(labelModalCode, /t\('inventory:labels\.group\.inWarehouse', \{ count: group\.warehousePhysicalQuantity \}\)/);
  assert.match(labelModalCode, /t\('inventory:labels\.group\.labeled', \{ count: group\.labeledQuantity \}\)/);
  assert.match(labelModalCode, /t\('inventory:labels\.group\.unlabeled', \{ count: group\.unlabeledQuantity \}\)/);
  assert.match(labelModalCode, /data-testid=\{`custody-label-group-counts-\$\{group\.groupKey\}`\}/);

  // The counts come from the SERVER, not from a client re-derivation. That is
  // the point of the group read: only one place in the system gets to decide
  // that a 2.5 kg container is ONE sticker for 2.5 of quantity, and the client
  // is not it.
  assert.match(labelModalCode, /const newCount = group\.newLabelCount;/);
  assert.match(labelModalCode, /const existingCount = group\.existingLabelCount;/);
  assert.match(labelModalCode, /const allCount = newCount \+ existingCount;/);

  // Each of the three buttons carries its own count, so what comes off the
  // printer is written on the thing the operator pressed.
  for (const key of [
    'inventory:labels.group.printNew',
    'inventory:labels.group.reprintExisting',
    'inventory:labels.group.printAll',
  ]) {
    assert.ok(labelModalCode.includes(key), `the group actions must name ${key}`);
  }
  assert.match(labelModalCode, /\{t\(action\.labelKey, \{ count: action\.count \}\)\}/);
  // The cap applies to the LABELS one action would print, per action.
  assert.match(labelModalCode, /const overCap = action\.count > MAX_LABEL_SELECTION;/);
  for (const lang of LANGS) {
    for (const key of [
      'inventory:labels.modal.title',
      'inventory:labels.group.inWarehouse',
      'inventory:labels.group.labeled',
      'inventory:labels.group.unlabeled',
      'inventory:labels.group.printNew',
      'inventory:labels.group.reprintExisting',
      'inventory:labels.group.printAll',
      'inventory:labels.group.driftNotice',
      'inventory:labels.groupHint',
      'inventory:labels.errors.selectionOverCap',
      'inventory:labels.modal.empty',
      'inventory:labels.modal.allProducts',
      'inventory:proDashboard.quickActions.printLabels',
    ]) {
      const value = resolveKey(bundles[lang], key);
      assert.ok(typeof value === 'string' && value.length > 0, `${key} missing from ${lang}`);
    }
    assert.ok(
      String(resolveKey(bundles[lang], 'inventory:labels.modal.labelCount')).includes('{{count}}'),
      `${lang} labelCount must interpolate the real number`,
    );
    assert.ok(
      String(resolveKey(bundles[lang], 'inventory:labels.errors.selectionOverCap')).includes('{{max}}'),
      `${lang} selectionOverCap must name the real cap`,
    );
  }
});

await test('I6. the wording is PRINT, never CREATE — in all four languages', () => {
  // "Yeni Barkod Oluştur" (or any equivalent) would tell the operator that
  // pressing the button mints a new identity. It does not, ever.
  const forbidden: Record<string, string[]> = {
    tr: ['oluştur', 'üret', 'yeni barkod', 'yeni kod'],
    en: ['generate', 'create label', 'new code', 'new barcode'],
    fr: ['générer', 'créer une étiquette', 'nouveau code'],
    de: ['generieren', 'erzeugen', 'neuer code'],
  };
  const keys = [
    'inventory:labels.print',
    'inventory:labels.printOne',
    'inventory:labels.modal.title',
    'inventory:labels.receipt.print',
    'inventory:labels.receipt.title',
    'inventory:proDashboard.quickActions.printLabels',
  ];
  for (const lang of LANGS) {
    for (const key of keys) {
      const value = String(resolveKey(bundles[lang], key) ?? '').toLocaleLowerCase(lang === 'tr' ? 'tr' : 'en');
      for (const word of forbidden[lang]) {
        assert.ok(
          !value.includes(word),
          `${lang} ${key} says "${word}" — printing must never read as minting a new identifier`,
        );
      }
    }
  }
});

await test('I7. the dialog names the SERVER\'s real row cap — the two constants cannot drift', () => {
  // EPIC-05-TRACE-UNIT-001-R2. The notice tells the operator "at most N are
  // listed". That sentence is only true while N is the number the query
  // actually uses, so both sides are read here and compared. A bare `take:
  // 200` on the server with a hard-coded 200 in the dialog would pass today
  // and lie the moment either moved.
  const serviceSrc = src('../../../../../api/src/services/inventory/custodyService.ts');
  const serverConst = /export const CUSTODY_LIST_LIMIT = (\d+);/.exec(serviceSrc);
  assert.ok(serverConst, 'the custody list cap must be a named export, not an anonymous take:');
  const clientConst = /export const CUSTODY_LIST_LIMIT = (\d+);/.exec(labelModalSrc);
  assert.ok(clientConst, 'the dialog must declare the cap it discloses');
  assert.equal(clientConst![1], serverConst![1], 'the disclosed cap must be the enforced cap');

  // And the constant is what the query is bounded by — not a decoration
  // sitting beside a literal that still says 200.
  const listFn = serviceSrc.slice(
    serviceSrc.indexOf('export async function listCustodyRecords'),
    serviceSrc.indexOf('export async function listMyCustodyRecords'),
  );
  assert.match(listFn, /take: CUSTODY_LIST_LIMIT,/, 'the list query must be bounded by the named constant');
  assert.ok(!/take: \d+/.test(listFn), 'no literal row cap may survive beside the constant');
});

await test('I8. the truncation is DISCLOSED, and narrowing is a server query rather than a client re-filter', () => {
  // The dangerous combination is a capped list plus a "select all" control:
  // an operator ticks everything, believes the sheet is complete, and gets
  // the newest 200 of 300 parcels. The cap cannot be removed (the endpoint
  // is shared), so it is said out loud instead.
  // R5: the SERVER reports whether it truncated, rather than the client
  // inferring it from a full page. Inferring was always a guess — a clinic
  // holding exactly the cap saw the notice unnecessarily — and only the server
  // knows whether it had more to send.
  assert.match(labelModalCode, /setCapped\(Boolean\(res\.data\?\.capped\)\)/);
  assert.match(labelModalCode, /inventory:labels\.modal\.capped/);
  assert.match(labelModalCode, /data-testid="custody-label-list-capped"/);

  // The escape hatch has to genuinely reach past the cap, which it only does
  // because itemId travels to the SERVER. A client-side `.filter(...)` here
  // would be re-filtering the same truncated page — fake completeness, which
  // is strictly worse than a visible cap.
  assert.match(
    labelModalCode,
    /inventoryCustodyService\.getLabelGroups\(itemId \? \{ itemId \} : undefined\)/,
  );
  assert.ok(
    !/groups\.filter\(/.test(labelModalCode),
    'the product filter must not be applied client-side over the capped page',
  );
});

await test('I9. all four locales carry the cap notice, and it never reads as a limit on PRINTING', () => {
  // "You may print at most 200 labels" would be a different — and false —
  // statement: the cap is on how many rows the LIST shows.
  for (const lang of LANGS) {
    const value = resolveKey(bundles[lang], 'inventory:labels.modal.capped');
    assert.ok(typeof value === 'string' && value.length > 0, `labels.modal.capped missing from ${lang}`);
    assert.ok(
      String(value).includes('{{count}}'),
      `${lang} must interpolate the real cap rather than hard-coding a number`,
    );
  }
});

// ─────────────────────────────────────────────────────────────────────────────
section('J. Receipt-scoped label action on the approved invoice (production finding D)');

await test('J1. the invoice screen never queries an inventory table — it calls the public endpoint', () => {
  assert.match(apiSrc, /getPurchaseReceiptLabelRecords: \(purchaseInvoiceId: string\) =>/);
  assert.match(apiSrc, /api\.get\(`\/inventory\/custody\/by-purchase-invoice\/\$\{purchaseInvoiceId\}`\)/);
  assert.match(invoiceDetailCode, /inventoryCustodyService\s*\n?\s*\.getPurchaseReceiptLabelRecords\(id\)/);
  // No prisma, no direct table name, no second label renderer.
  for (const forbidden of ['prisma', 'inventoryCustodyRecord', 'pdfkit', 'generateParcelQrCode', 'randomUUID']) {
    assert.ok(!invoiceDetailCode.includes(forbidden), `the invoice screen must never touch ${forbidden}`);
  }
});

await test('J2. the action prints only the ids the OPERATOR selected, drawn from the SERVER-resolved records — round 4 (EPIC-05-INV-PROC-CONSISTENCY-001, Additional Defect A)', () => {
  // Production report: the old direct-print path sent EVERY resolved record
  // unconditionally, with no selection step, and any delivery whose expanded
  // label count exceeded the server's cap failed with no way to recover. The
  // full records (not just ids) are now kept so the selection dialog can show
  // and let the operator narrow them; printCustodyLabels is called with
  // whatever subset the dialog hands back, never the unfiltered full list.
  assert.match(invoiceDetailCode, /setReceiptLabelRecords\(res\.data\?\.records \?\? \[\]\)/);
  assert.match(invoiceDetailCode, /const printReceiptLabels = async \(selectedIds: string\[\]\) => \{/);
  assert.match(
    invoiceDetailCode,
    /await printCustodyLabels\(selectedIds, newMaterializationRequestId\(\)\)/,
  );
  // The selection dialog is handed the SAME server-resolved records this
  // screen fetched — no second fetch, no client-invented record.
  assert.match(invoiceDetailCode, /records=\{receiptLabelRecords\}/);
  assert.match(invoiceDetailCode, /onPrint=\{printReceiptLabels\}/);
});

await test('J3. it appears only on an APPROVED invoice, and only for a role that may print', () => {
  assert.match(invoiceDetailCode, /const canPrintLabels = canPrintInventoryLabels\(user\);/);
  assert.match(invoiceDetailCode, /\{isApproved && canPrintLabels && receiptLabelRecords !== null && \(/);
  assert.match(invoiceDetailCode, /if \(!id \|\| !isApproved \|\| !canPrintLabels\)/);
});

await test('J4. an empty delivery is an honest empty state, never a mint', () => {
  assert.match(invoiceDetailCode, /inventory:labels\.receipt\.empty/);
  // The print button is rendered only when there is something to print, so
  // "no parcels" can never be answered by creating some.
  assert.match(invoiceDetailCode, /\{receiptLabelRecords\.length > 0 && \(/);
  for (const lang of LANGS) {
    for (const key of [
      'inventory:labels.receipt.title',
      'inventory:labels.receipt.count',
      'inventory:labels.receipt.empty',
      'inventory:labels.receipt.print',
      'inventory:labels.errors.receiptNotFound',
      'inventory:labels.receipt.selection.title',
      'inventory:labels.receipt.selection.selectAll',
      'inventory:labels.receipt.selection.recordCount',
      'inventory:labels.receipt.selection.selectedCount',
      'inventory:labels.receipt.selection.maxPerOperation',
      'inventory:labels.receipt.selection.printSelected',
    ]) {
      const value = resolveKey(bundles[lang], key);
      assert.ok(typeof value === 'string' && value.length > 0, `${key} missing from ${lang}`);
    }
    assert.ok(String(resolveKey(bundles[lang], 'inventory:labels.receipt.count')).includes('{{count}}'));
    assert.ok(String(resolveKey(bundles[lang], 'inventory:labels.receipt.selection.recordCount')).includes('{{count}}'));
    assert.ok(
      String(resolveKey(bundles[lang], 'inventory:labels.receipt.selection.selectedCount')).includes('{{selected}}'),
    );
    assert.ok(
      String(resolveKey(bundles[lang], 'inventory:labels.receipt.selection.maxPerOperation')).includes('{{max}}'),
    );
  }
});

await test('J5. the invoice is NOT reloaded after printing — printing changed nothing about it', () => {
  const printFn = invoiceDetailCode.slice(
    invoiceDetailCode.indexOf('const printReceiptLabels = async'),
    invoiceDetailCode.indexOf('const lineFacts ='),
  );
  assert.ok(printFn.length > 0, 'printReceiptLabels not found');
  assert.ok(!/await load\(\)/.test(printFn), 'a reload would imply the delivery changed');
});

await test('J6. the selection dialog itself picks nothing on the client\'s own authority and mints/prints through no path of its own', () => {
  // The dialog is presentation/selection only: it must never name a label
  // endpoint or the PDF/identity internals directly — printing stays the
  // invoice screen's own call to the ONE canonical printCustodyLabels().
  const selectionSrc = src('../../../components/inventory/PurchaseReceiptLabelSelectionModal.tsx');
  const selectionCode = codeOnly(selectionSrc);
  for (const forbidden of [
    'generateLabels(',
    'generateGroupLabels(',
    'inventoryCustodyService.',
    'prisma',
    'pdfkit',
    'generateParcelQrCode',
    'randomUUID',
  ]) {
    assert.ok(!selectionCode.includes(forbidden), `the selection dialog must never contain ${forbidden}`);
  }
  // Every row's count comes from the record the SERVER resolved
  // (labelCount), never a client-side re-derivation of the aggregate rule.
  assert.match(selectionCode, /record\.labelCount/);
  assert.ok(!selectionCode.includes('isAggregateQuantity'), 'must not re-derive the server\'s own aggregate rule');
  // The cap is the SAME shared constant CustodyLabelPrintModal already
  // discloses — one place, not a second copy that could drift.
  assert.match(selectionCode, /import \{ MAX_LABEL_SELECTION \} from '\.\/labelPrinting';/);
  assert.match(labelModalSrc, /import \{ printWarehouseGroupLabels, labelErrorMessageKey, MAX_LABEL_SELECTION \} from '\.\/labelPrinting';/);
});

// ─────────────────────────────────────────────────────────────────────────────
section('K. One-click physical identity on print (EPIC-05-TRACE-UNIT-001-R4)');

const materializeSrc = src('../../../components/inventory/unitMaterialization.ts');
const materializeCode = codeOnly(materializeSrc);
const custodyServiceSrc = src('../../../../../api/src/services/inventory/custodyService.ts');
const custodyRouteSrc = src('../../../../../api/src/routes/inventoryCustody.ts');
/**
 * R3 revision: the "MU- is gone" guards below are forbidden-substring scans,
 * and this file's own documentation NAMES the rejected namespace to explain
 * why it was rejected. Scanning raw text would fail on that explanation
 * rather than on a regression, so they read the comment-free source.
 */
const custodyServiceCode = codeOnly(custodyServiceSrc);
/**
 * The three server paths this section reasons about, isolated so a match
 * elsewhere in a 3000-line service cannot satisfy an assertion about one of
 * them.
 */
const materializeServiceCode = custodyServiceCode.slice(
  custodyServiceCode.indexOf('export async function materializeCustodyUnits'),
  custodyServiceCode.indexOf('async function applyUnitMaterialization'),
);
/** The ONE shared write half, used by the explicit verb and the print flow. */
const applyServiceCode = custodyServiceCode.slice(
  custodyServiceCode.indexOf('async function applyUnitMaterialization'),
  custodyServiceCode.indexOf('export const MAX_LABELS_PER_REQUEST'),
);
/** R4's one-click ensure step, reached only from the label route. */
const ensureServiceCode = custodyServiceCode.slice(
  custodyServiceCode.indexOf('export async function ensurePrintablePhysicalUnits'),
  custodyServiceCode.indexOf('export async function resolvePurchaseReceiptLabelRecords'),
);
/**
 * EPIC-05-TRACE-UNIT-001-R5 — the PURE labeled/unlabeled model. Read whole
 * (not comment-free): §K4 asserts the exact bodies of the two predicates that
 * decide which side of the invariant a row falls on, and those bodies are two
 * lines each.
 */
const labelReconciliationSrc = src('../../../../../api/src/services/inventory/labelReconciliation.ts');

await test('K1. ONE operator verb reaches this state change: PRINTING. There is no second one', () => {
  // The whole architecture of R4 in one assertion, and the exact inverse of
  // R3's K1. R3 kept materializing and printing as two client verbs, two
  // endpoints and two modules; production rejected that, because the operator
  // never found the second verb and, for QUANTITY/LOT products, was never
  // offered it. So the ensure step moved INSIDE the print request, server-side.
  //
  // What must now be structurally true is that the CLIENT has exactly one way
  // to reach it. A surviving second path would be a second workflow into the
  // same state change — precisely what the frozen product contract forbids.
  assert.ok(
    !materializeCode.includes('inventoryCustodyService.'),
    'the client materialization module must call NO endpoint at all',
  );
  assert.ok(!materializeCode.includes('generateLabels'), 'and must not print either');
  assert.ok(
    !apiSrc.includes('materialize-units'),
    'no client method may name the separate materialization endpoint',
  );
  for (const [name, code] of [
    ['CustodyLabelPrintModal.tsx', labelModalCode],
    ['CustodyBoard.tsx', boardCode],
    ['PurchaseInvoiceDetail.tsx', invoiceDetailCode],
  ] as const) {
    assert.ok(!code.includes('materializeUnits'), `${name} must not invoke a separate split verb`);
    assert.ok(!code.includes('materialize-units'), `${name} must not name the split endpoint`);
  }
  // The ensure step is reached from the ONE label route, and by nothing else.
  assert.match(
    custodyRouteSrc,
    /const ensured = await ensurePrintablePhysicalUnits\(\{[\s\S]{0,200}?custodyRecordIds,[\s\S]{0,80}?requestId,[\s\S]{0,20}?\}\);/,
    'the label route must ensure the units it is about to render',
  );
  assert.equal(
    (custodyRouteSrc.match(/ensurePrintablePhysicalUnits\(/g) ?? []).length,
    1,
    'exactly ONE call site in the whole route file — no second route may materialize',
  );
});

await test('K2. the client mints a COMMAND key and never a parcel code', () => {
  // §I3 forbids `crypto.`/`randomUUID` inside the print dialog and still
  // does. The key minted here is not a parcel identifier: unit codes are
  // minted by the SERVER, inside the transaction that persists them, and the
  // client never sees a code it did not read back from the database.
  assert.match(materializeCode, /export function newMaterializationRequestId\(\): string/);
  for (const forbidden of ['generateParcelQrCode', 'NM-', 'MU-', 'qrCode =', 'pdfkit', 'qrcode']) {
    assert.ok(
      !materializeCode.includes(forbidden),
      `the client materialization path must never contain ${forbidden}`,
    );
  }
  // And the key is minted ONCE PER INTENT, not per attempt: a key regenerated
  // on every click would be no key at all, and a retry after a failure would
  // read to the server as a brand-new command.
  assert.match(labelModalCode, /const printRequestId = useRef<string>\(newMaterializationRequestId\(\)\);/);
  const printFn = labelModalCode.slice(
    labelModalCode.indexOf('const runPrint = async'),
    labelModalCode.indexOf('const printing = printingKey'),
  );
  assert.ok(printFn.length > 0, 'could not isolate the print handler');
  assert.match(printFn, /printRequestId\.current,/);
  // Rotated only AFTER a success — never before the attempt.
  const rotateIdx = printFn.indexOf('printRequestId.current = newMaterializationRequestId();');
  const sendIdx = printFn.indexOf('await printWarehouseGroupLabels(');
  assert.ok(rotateIdx > sendIdx && sendIdx > 0, 'the key must be rotated only after a successful print');
});

await test('K3. THE FROZEN UX: no quantity input, and no intermediate split action, anywhere', () => {
  // The two things production explicitly forbade. Both are absences, so both
  // are asserted as absences — a returning "Tekil Birimlere Ayır" button or a
  // reappearing quantity box would fail here before any operator met it.
  for (const forbidden of [
    'splitIntent',
    'splitQuantity',
    'openSplit',
    'confirmSplit',
    'custody-unit-split-dialog',
    'custody-unit-split-quantity',
    'custody-label-split-',
    'labels.materialize.action',
    'labels.materialize.quantityLabel',
    'labels.materialize.confirm',
    'Scissors',
    'type="number"',
  ]) {
    assert.ok(
      !labelModalCode.includes(forbidden),
      `the print dialog must not contain ${forbidden} — the operator is never asked to split or to name a quantity`,
    );
  }
  // The retired strings are gone from every locale too, so no half-removed
  // dialog can be resurrected by a stray key lookup.
  for (const lang of LANGS) {
    for (const key of [
      'inventory:labels.materialize.action',
      'inventory:labels.materialize.quantityLabel',
      'inventory:labels.materialize.quantityHint',
      'inventory:labels.materialize.confirm',
      'inventory:labels.materialize.aggregateNoticeAggregateTracking',
    ]) {
      assert.ok(!resolveKey(bundles[lang], key), `${key} must be retired from ${lang}`);
    }
  }
  // R5: three buttons, each a single click, each disabled only for the four
  // honest reasons — a print already in flight, nothing to print, over the
  // cap, or a create this role may not perform. No quantity is ever asked for
  // and there is no second step to reach.
  assert.match(
    labelModalCode,
    /const disabled =\s*printing \|\| action\.count === 0 \|\| overCap \|\| \(needsCreate && !mayCreate\);/,
  );
});

await test('K4. the client label-count predicate is the SERVER rule, not a guess', () => {
  // A count this predicate gets wrong is not a security problem — the server
  // decides — but it would make the dialog lie about how many stickers are
  // about to come out, which is the one thing this task exists to stop. So
  // both halves are read here and compared.
  const serverLocations = /const MATERIALIZABLE_LOCATIONS: ReadonlySet<CustodyLocation> = new Set\(\[([^\]]+)\]\)/
    .exec(custodyServiceSrc);
  assert.ok(serverLocations, 'the server must name its materializable locations in one place');
  const serverList = serverLocations![1].match(/'([A-Z_]+)'/g)!.map((s) => s.replace(/'/g, ''));
  const clientLocations = /export const MATERIALIZABLE_LOCATIONS = \[([^\]]+)\] as const/
    .exec(materializeSrc);
  assert.ok(clientLocations, 'the client must declare the locations it mirrors');
  const clientList = clientLocations![1].match(/'([A-Z_]+)'/g)!.map((s) => s.replace(/'/g, ''));
  assert.deepEqual(
    [...clientList].sort(),
    [...serverList].sort(),
    'the expanded locations must be exactly the accepted ones',
  );
  // The mid-flight and terminal locations are refused on BOTH sides — a
  // parcel someone is about to accept or receive back must not be split out
  // from under them, and a written-off one has no box left to label.
  for (const refused of ['IN_TRANSIT', 'RETURN_PENDING', 'CONSUMED', 'LOST', 'DAMAGED', 'EXPIRED']) {
    assert.ok(!serverList.includes(refused), `${refused} must not be materializable server-side`);
    assert.ok(!clientList.includes(refused), `${refused} must not be counted client-side`);
  }
  // quantity > 1 AND a whole number, on both sides: 2.5 kg of alginate is one
  // container, not two units and a half.
  assert.match(materializeCode, /!Number\.isInteger\(record\.quantity\) \|\| record\.quantity <= 1/);
  // R5 replaced the server's inline spelling with the shared predicate, so the
  // rule now lives in exactly ONE place server-side — which is what stops the
  // labeled/unlabeled READ model and the materializing WRITE path from ever
  // disagreeing about which rows are aggregates.
  assert.match(ensureServiceCode, /row\.isActive && isAggregateQuantity\(row\.quantity\)/);
  assert.match(
    labelReconciliationSrc,
    /export function isAggregateQuantity\(quantity: number\): boolean \{\s*return quantity > 1 && Number\.isInteger\(quantity\);/,
  );
  // ...and "is a physical identity" is its exact negation, so a row is counted
  // as labeled if and only if the print path would NOT split it.
  assert.match(
    labelReconciliationSrc,
    /export function isPhysicalIdentityQuantity\(quantity: number\): boolean \{\s*return !isAggregateQuantity\(quantity\);/,
  );
});

await test('K4b. R4 REVISION — ALL THREE tracking modes may be identified, and none is ever converted', () => {
  // R3 admitted SERIALIZED alone. Production overturned it: an operator
  // holding thirty boxes of a QUANTITY-tracked product needs thirty
  // stickers, and the accounting model is a separate question from the
  // physical one. Both halves name the SAME three modes.
  const serverTypes = /const MATERIALIZABLE_TRACKING_TYPES: ReadonlySet<string> = new Set\(\[([^\]]+)\]\)/
    .exec(custodyServiceSrc);
  assert.ok(serverTypes, 'the server must name its materializable tracking types in one place');
  const serverList = serverTypes![1].match(/'([A-Z_]+)'/g)!.map((s) => s.replace(/'/g, ''));
  assert.deepEqual([...serverList].sort(), ['LOT', 'QUANTITY', 'SERIALIZED']);
  const clientTypes = /export const MATERIALIZABLE_TRACKING_TYPES = \[([^\]]+)\] as const/
    .exec(materializeSrc);
  assert.ok(clientTypes, 'the client must declare the tracking types it mirrors');
  const clientList = clientTypes![1].match(/'([A-Z_]+)'/g)!.map((s) => s.replace(/'/g, ''));
  assert.deepEqual([...clientList].sort(), [...serverList].sort());

  // The server decides on the ITEM it reads itself, tenant-scoped, behind the
  // locked row — never on anything the client sent.
  assert.match(
    ensureServiceCode,
    /const item = await tx\.inventoryItem\.findFirst\(\{\s*where: \{ id: row\.itemId, siteId \},/,
    'the tracking type must be read tenant-scoped behind the locked row',
  );
  assert.ok(
    !/req\.body[^\n]*trackingType/.test(custodyRouteSrc),
    'the route must never read a trackingType from the request body',
  );
  // NOTHING on either write path may WRITE a tracking type. This is the
  // guarantee R3's SERIALIZED-only rule was standing in for, and it is the
  // one that actually matters: a QUANTITY product stays QUANTITY forever.
  for (const [name, code] of [
    ['ensurePrintablePhysicalUnits', ensureServiceCode],
    ['materializeCustodyUnits', materializeServiceCode],
    ['applyUnitMaterialization', applyServiceCode],
  ] as const) {
    assert.ok(code.length > 0, `${name} must be locatable`);
    const trackingTypeUses = [...code.matchAll(/trackingType:\s*[^\s,}]+/g)].map((m) => m[0]);
    assert.deepEqual(
      trackingTypeUses.filter((use) => use !== 'trackingType: true'),
      [],
      `the only trackingType binding on ${name} may be the SELECT that reads it`,
    );
    assert.ok(!/inventoryItem\.update/.test(code), `${name} must never mutate the item`);
  }
});

await test('K4e. R4 — the REPRINT GROUP is recovered from persisted provenance, never from the client', () => {
  // "Which units belong to this aggregate?" must be answerable from the
  // database alone, months later, from a browser that remembers nothing. The
  // answer is the two event shapes R3 already persists, read back through
  // the source row's own indexed events — not a heuristic over "the newest N
  // rows of the same item", which would sweep in another parcel's units.
  assert.match(custodyServiceCode, /async function findMaterializedUnitIdsForSource\(/);
  assert.match(
    custodyServiceCode,
    /custodyRecordId: sourceCustodyRecordId,\s*type: 'ADJUSTMENT',\s*reason: \{ startsWith: MATERIALIZE_SOURCE_REASON_PREFIX \}/,
    'the group must be found through the SOURCE row\'s own materialization events',
  );
  assert.match(
    custodyServiceCode,
    /materializeUnitReason\(\s*\(event\.reason \?\? ''\)\.slice\(MATERIALIZE_SOURCE_REASON_PREFIX\.length\),\s*sourceCustodyRecordId,\s*\)/,
    'and the unit events must be matched to THIS source, not to the item',
  );
  // Tenant scope on every hop of the recovery.
  const discovery = custodyServiceCode.slice(
    custodyServiceCode.indexOf('async function findMaterializedUnitIdsForSource('),
    custodyServiceCode.indexOf('export async function ensurePrintablePhysicalUnits'),
  );
  assert.equal(
    (discovery.match(/siteId,/g) ?? []).length,
    3,
    'all three reads in the recovery must be clinic-scoped',
  );
  assert.match(discovery, /isActive: true,/, 'a consumed unit has no box left to label');
  // Nothing in the client is trusted to remember the group.
  assert.ok(
    !labelModalCode.includes('localStorage') && !labelModalCode.includes('sessionStorage'),
    'the reprint group must never be recovered from browser storage',
  );
});

await test('K4c. R3 REVISION — new unit identities are CANONICAL NM- codes, and MU- is gone', () => {
  // Controller rejection #1. requestId is a COMMAND identity; qrCode is a
  // PHYSICAL identity. The first cut derived the second from the first
  // (`MU-<requestId>.<seq>`) so a unique index could anchor idempotency; that
  // is what is being undone here, so both halves are pinned:
  //   (a) the units are minted with the ONE canonical helper, and
  //   (b) no requestId-derived namespace remains anywhere on the path.
  assert.ok(applyServiceCode.length > 0, 'the shared write path must be locatable');
  assert.match(
    applyServiceCode,
    /qrCode: generateParcelQrCode\(\),/,
    'units must get canonical NoraMedi codes',
  );
  assert.match(
    src('../../../../../api/src/services/inventory/scanResolver.ts'),
    /export function generateParcelQrCode\(\): string \{\s*return `NM-\$\{crypto\.randomUUID\(\)\}`;/,
    'the canonical generator must still be the NM- one',
  );
  for (const forbidden of ['MU-', 'MATERIALIZED_UNIT_QR_PREFIX', 'materializedUnitQrCode', 'materializedUnitQrPrefix']) {
    assert.ok(
      !custodyServiceCode.includes(forbidden),
      `the rejected identifier namespace must be gone: found ${forbidden}`,
    );
  }
  // The qrCode must not be a function of the requestId in any form.
  assert.ok(
    !/qrCode:[^\n]*requestId/.test(materializeServiceCode),
    'a physical identifier must never be derived from a command key',
  );
});

await test('K4d. R3 REVISION — idempotency is anchored in PERSISTED PROVENANCE under a clinic-scoped lock', () => {
  // Once the code stopped carrying the requestId, the unique index stopped
  // being the anchor. What replaced it must be (a) tenant-scoped, (b) taken
  // BEFORE the source row lock — two calls naming different sources contend
  // for nothing else — and (c) reconstructable from persisted rows alone.
  // (a) the lock key is derived from siteId AND requestId, in that order.
  assert.match(
    custodyServiceCode,
    /export function computeMaterializationLockKey\(siteId: string, requestId: string\)/,
  );
  assert.match(
    custodyServiceCode,
    /\.update\(`inventory-custody-unit-materialization:\$\{siteId\}:\$\{requestId\}`, 'utf8'\)/,
    'the advisory-lock key must be scoped to the clinic, not just the requestId',
  );
  assert.match(
    custodyServiceCode,
    /pg_advisory_xact_lock\(\$\{key1\}::int4, \$\{key2\}::int4\)/,
    'must use the repository int4/int4 advisory-lock convention',
  );
  // (b) ordering: command lock, then provenance probe, then the row lock.
  const lockIdx = materializeServiceCode.indexOf('await acquireMaterializationRequestLock(tx, siteId, requestId);');
  const replayIdx = materializeServiceCode.indexOf('const replay = await replayOrThrow(tx);');
  const rowLockIdx = materializeServiceCode.indexOf('const row = await lockCustodyRecord(tx, custodyRecordId, siteId);');
  assert.ok(
    lockIdx > 0 && replayIdx > lockIdx && rowLockIdx > replayIdx,
    'the command lock must precede the provenance probe, which must precede the row lock',
  );
  // (c) the provenance shape is deterministic and parseable, and the unit
  // events carry the requestId — a source split twice must not answer one
  // command with the other command's units.
  assert.match(
    custodyServiceCode,
    /return `\$\{MATERIALIZE_SOURCE_REASON_PREFIX\}\$\{requestId\}`;/,
  );
  assert.match(
    custodyServiceCode,
    /return `\$\{MATERIALIZE_UNIT_REASON_PREFIX\}\$\{requestId\}:\$\{sourceCustodyRecordId\}`;/,
  );
  // The replay answer is READ BACK from persisted rows, never regenerated and
  // never taken from the caller's payload.
  assert.match(materializeServiceCode, /const replayOrThrow = async \(tx: TxClient\)/);
  assert.match(materializeServiceCode, /createdRecords: units, replayed: true/);
  // No new schema object was introduced to hold any of this.
  for (const forbidden of ['idempotencyKey', 'IdempotencyRecord', 'materializationRequest.create']) {
    assert.ok(!custodyServiceCode.includes(forbidden), `no new idempotency store: found ${forbidden}`);
  }
  // (NoraStock: the server schema is owned and asserted by the API workspace; the NoraMedi schema-table check is not ported.)
});

await test('K5. creating identities stays gated MORE NARROWLY than printing — NEITHER was widened', () => {
  // The exact permission mismatch R4 refuses to paper over. Printing is
  // `inventory.location.read`, held by PRACTITIONER and ASSISTANT among others;
  // creating identities is `inventory.transfer.create`, which they do not
  // hold. Widening the print gate would hand a courier role the authority to
  // mint permanent inventory identities; widening the other would break
  // reprinting for the clinical roles that legitimately do it. So neither
  // moved, and the ensure step refuses — fail-closed, before any write —
  // when the two do not line up.
  assert.match(
    custodyRouteSrc,
    /router\.post\('\/inventory\/custody\/labels', requireInventory(?:Pro)?Permission\('inventory\.location\.read'\)/,
    'the print gate is unchanged',
  );
  assert.match(
    custodyRouteSrc,
    /router\.post\('\/inventory\/custody\/:id\/materialize-units', requireInventory(?:Pro)?Permission\('inventory\.transfer\.create'\)/,
    'the explicit split verb keeps its own, narrower gate',
  );
  // The decision is made SERVER-SIDE from the authenticated actor's resolved
  // permission set — never from the body, and never from the frontend prop.
  assert.match(
    ensureServiceCode,
    /const mayMaterialize = args\.actorPermissions\.has\('inventory\.transfer\.create'\);/,
  );
  assert.match(
    ensureServiceCode,
    /if \(!mayMaterialize && plans\.some\(\(plan\) => plan\.materializeCount > 0\)\) \{[\s\S]{0,200}?'CUSTODY_UNIT_MATERIALIZATION_FORBIDDEN'/,
    'a print that would have to create identities must be refused, not silently downgraded to one label',
  );
  // ...and the refusal is decided BEFORE anything is written: the plan pass
  // runs first, the apply pass second.
  // Comment-free source, so the phases are anchored on real statements.
  const planIdx = ensureServiceCode.indexOf('const plans: UnitPlan[] = [];');
  const permIdx = ensureServiceCode.indexOf('CUSTODY_UNIT_MATERIALIZATION_FORBIDDEN');
  const applyIdx = ensureServiceCode.indexOf('await applyUnitMaterialization(');
  assert.ok(planIdx > 0 && permIdx > planIdx && applyIdx > permIdx,
    'plan, then refuse, then apply — never apply-then-refuse');
  // The dialog mirrors the same split, and defaults to the cautious wording.
  assert.match(proDashboardSrc, /canMaterializeUnits=\{canTransferInventoryCustody\(user\)\}/);
  assert.match(labelModalCode, /canMaterializeUnits = false,/);
});

await test('K6. an aggregate row says what the FIRST PRINT will create, whoever is looking', () => {
  // The mandated UX, and the exact sentence production got wrong. R3 told a
  // QUANTITY operator that per-item barcodes could not be produced for their
  // product; that sentence is now false and must not exist anywhere.
  const noticeBlock = labelModalCode.slice(
    labelModalCode.indexOf('const createsIdentities = newCount > 0;'),
    labelModalCode.indexOf('<div className="mt-2 flex flex-wrap gap-2">'),
  );
  assert.ok(noticeBlock.length > 0, 'could not isolate the group notice block');
  // R5: "will this create identities" is now the SERVER's own new-label count,
  // not a client re-derivation over a row — so the sentence and the button
  // that performs it can never disagree about whether a write is coming.
  assert.match(noticeBlock, /const createsIdentities = newCount > 0;/);
  assert.match(noticeBlock, /\{createsIdentities && \(/);
  assert.match(noticeBlock, /\{ quantity: newCount \},/);
  // The notice itself is NOT gated on the write permission — the question it
  // answers ("what happens when I press print?") is not permission-dependent
  // — but WHICH sentence it shows is, so nobody is promised something the
  // server will refuse with a 403.
  assert.match(
    noticeBlock,
    /canMaterializeUnits\s*\?\s*'inventory:labels\.materialize\.aggregateNotice'\s*:\s*'inventory:labels\.materialize\.aggregateNoticeNoPermission'/,
  );
  // Rendered under `createsIdentities` ALONE. A `canMaterializeUnits &&` in
  // that condition would hide the consequence from exactly the operator who
  // most needs to know a warehouse role must do the first print.
  assert.match(
    noticeBlock,
    /\{createsIdentities && \(\s*<p/,
    'the notice must be shown to a role that cannot create identities, not hidden from them',
  );
});

await test('K7. the aggregate notices state the consequences, in all four languages', () => {
  for (const lang of LANGS) {
    for (const key of [
      'inventory:labels.materialize.aggregateNotice',
      'inventory:labels.materialize.aggregateNoticeNoPermission',
      'inventory:labels.materialize.done',
    ]) {
      const value = resolveKey(bundles[lang], key);
      assert.ok(typeof value === 'string' && value.length > 0, `${key} missing from ${lang}`);
      assert.ok(
        String(value).includes(key.endsWith('done') ? '{{count}}' : '{{quantity}}'),
        `${lang} ${key} must interpolate the real number`,
      );
    }
    // "how many identities appear" and "stock does not change" — the second
    // is the question an operator will otherwise ask after pressing print.
    for (const key of [
      'inventory:labels.materialize.aggregateNotice',
      'inventory:labels.materialize.done',
    ]) {
      assert.ok(
        /stok|stock|bestand|Bestand/i.test(String(resolveKey(bundles[lang], key))),
        `${lang} ${key} must state that stock does not change`,
      );
    }
    // The no-permission wording must point at a person, not at a button that
    // no longer exists.
    const noPermission = String(
      resolveKey(bundles[lang], 'inventory:labels.materialize.aggregateNoticeNoPermission'),
    );
    assert.ok(noPermission.length > 60, `${lang} no-permission notice must say what to do instead`);
  }
});

await test('K8. every typed backend refusal has a translated message — no raw code reaches an operator', () => {
  // The mapping is only honest if it covers the codes the LABEL path can now
  // actually throw — which, since the ensure step moved inside it, includes
  // the materialization refusals. Both sides are read.
  const mapped = [...labelPrintingSrc.matchAll(/^\s{2}([A-Z_]+): '(inventory:[a-zA-Z.]+)',$/gm)]
    .map((m) => m[1]);
  for (const code of [
    'CUSTODY_LABEL_RECORDS_NOT_FOUND',
    'CUSTODY_LABEL_SELECTION_INVALID',
    'CUSTODY_UNIT_MATERIALIZATION_FORBIDDEN',
    'CUSTODY_NOT_MATERIALIZABLE',
    'CUSTODY_TRACKING_TYPE_NOT_MATERIALIZABLE',
    'MATERIALIZATION_REQUEST_ID_CONFLICT',
  ]) {
    assert.ok(mapped.includes(code), `${code} has no translated message`);
    assert.ok(
      custodyServiceSrc.includes(`'${code}'`),
      `${code} is mapped on the client but never thrown by the service`,
    );
  }
  // F3-I18N-ERR-MSG-018: the idempotency/materialization conflict is a real 409 the operator can act on
  // (refresh and reprint) — it must have its OWN copy, never the generic transport message.
  assert.match(labelPrintingSrc, /MATERIALIZATION_REQUEST_ID_CONFLICT: 'inventory:labels\.errors\.requestConflict',/);
  for (const lang of LANGS) {
    const conflict = resolveKey(bundles[lang], 'inventory:labels.errors.requestConflict');
    assert.ok(typeof conflict === 'string' && conflict !== resolveKey(bundles[lang], 'inventory:labels.errors.generic'), `${lang} conflict copy must be specific`);
    assert.ok(!/requestId|\{\{/.test(conflict as string), `${lang} conflict copy must not expose the request id`);
  }
  // ...and every key the map points at resolves in all four locales.
  for (const match of labelPrintingSrc.matchAll(/^\s{2}[A-Z_]+: '(inventory:[a-zA-Z.]+)',$/gm)) {
    for (const lang of LANGS) {
      assert.ok(resolveKey(bundles[lang], match[1]), `${match[1]} missing from ${lang}`);
    }
  }
});

// ─────────────────────────────────────────────────────────────────────────────
console.log('\n────────────────────────────────────────────────────────────');
console.log(`unitTraceabilityUi: ${passed} passed, ${failed} failed`);
__vitestIt('all assertions passed', () => { __vitestExpect(failed).toBe(0); });
