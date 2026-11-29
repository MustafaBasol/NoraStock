// Ported from NoraMedi server/src/tests/inventoryImportValidation.test.ts @35fe2b53 — tsx+node:assert script converted to vitest (assertions unchanged).
/**
 * inventoryImportValidation.test.ts — EPIC-05-IMP-001 stock Excel import row
 * validation, extended to GS1/UDI traceability by EPIC-05-GS1-UDI-002.
 *
 * Pure unit tests of validateInventoryImportRows() — no Prisma, no live
 * Postgres (follows the established pattern in inventoryUnitClinicScope.test.ts
 * / patientsImport's validatePatientRows equivalent). The write semantics these
 * classifications imply are proven separately, against a real database, in
 * dbVerification/inventoryImportTraceabilityDb.test.ts.
 *
 * Run with: cd server && npx tsx src/tests/inventoryImportValidation.test.ts
 *
 * ── SECTION 1 IS A BACKWARD-COMPATIBILITY CONTRACT ──────────────────────────
 * Every assertion under "v1 backward compatibility" describes behaviour that
 * shipped in EPIC-05-IMP-001 and that customers' existing ten-column
 * QUANTITY workbooks depend on. It is here so a future change to the
 * traceability rules cannot quietly reinterpret an old spreadsheet.
 */

import assert from 'node:assert/strict';
import { test, section } from './_harness.js';
import {
  validateInventoryImportRows,
  collectImportMatchCandidateItemIds,
  type ExistingInventoryItemForImport,
  type ExistingInventoryBatchForImport,
  type InventoryImportRowResult,
} from '../../../src/services/inventory/inventoryImport.js';
import { gtinCheckDigit } from '../../../src/services/inventory/gs1.js';




const NO_EXISTING: ExistingInventoryItemForImport[] = [];
const NO_BATCHES: ExistingInventoryBatchForImport[] = [];

const withCheck = (body: string) => body + String(gtinCheckDigit(body));
const GTIN_A = withCheck('0763003174329'); // '07630031743299'
const GTIN_B = withCheck('0405555555555');

let seq = 0;
function item(overrides: Partial<ExistingInventoryItemForImport>): ExistingInventoryItemForImport {
  seq += 1;
  return {
    id: `item-${seq}`,
    name: `Item ${seq}`,
    barcode: null,
    gtin: null,
    trackingType: 'QUANTITY',
    ...overrides,
  };
}

/** Asserts a row is valid and returns its data, with the failure reason on error. */
function valid(result: InventoryImportRowResult) {
  assert.equal(result.status, 'valid', `expected valid, got ${JSON.stringify(result)}`);
  assert.ok(result.status === 'valid');
  return result.data;
}

function invalid(result: InventoryImportRowResult): string[] {
  assert.equal(result.status, 'invalid', `expected invalid, got ${JSON.stringify(result)}`);
  assert.ok(result.status === 'invalid');
  return result.errors;
}

// ════════════════════════════════════════════════════════════════════════════
section('── v1 backward compatibility: QUANTITY semantics are unchanged ──');

await test('a well-formed QUANTITY row is valid, with numbers coerced and CREATE_PRODUCT chosen', () => {
  const results = validateInventoryImportRows(
    [
      {
        name: 'Bio-Oss 0.25g',
        category: 'consumable',
        unit: 'box',
        openingStock: '10',
        minimumStock: '2',
        unitCost: '450.5',
        supplier: 'Örnek Tedarikçi',
        barcode: 'BC-001',
        trackingType: 'QUANTITY',
        notes: 'not',
      },
    ],
    NO_EXISTING,
  );
  assert.equal(results.length, 1);
  const d = valid(results[0]);
  assert.deepEqual(d, {
    action: 'CREATE_PRODUCT',
    product: null,
    name: 'Bio-Oss 0.25g',
    category: 'consumable',
    unit: 'box',
    trackingType: 'QUANTITY',
    openingStock: 10,
    minimumStock: 2,
    unitCost: 450.5,
    supplier: 'Örnek Tedarikçi',
    barcode: 'BC-001',
    gtin: null,
    notes: 'not',
    lotNumber: null,
    serialNumber: null,
    manufactureDate: null,
    expiryDate: null,
  });
});

await test('minimal row — only required fields — defaults openingStock/minimumStock to 0', () => {
  const results = validateInventoryImportRows(
    [{ name: 'Eldiven', category: 'consumable', unit: 'box' }],
    NO_EXISTING,
  );
  const d = valid(results[0]);
  assert.equal(d.openingStock, 0);
  assert.equal(d.minimumStock, 0);
  assert.equal(d.unitCost, null);
  assert.equal(d.supplier, null);
  assert.equal(d.barcode, null);
  assert.equal(d.trackingType, 'QUANTITY');
});

await test('category/unit are matched case-insensitively and normalized to lowercase', () => {
  const results = validateInventoryImportRows(
    [{ name: 'X', category: 'CONSUMABLE', unit: 'Box' }],
    NO_EXISTING,
  );
  const d = valid(results[0]);
  assert.equal(d.category, 'consumable');
  assert.equal(d.unit, 'box');
});

await test('blank trackingType still defaults to QUANTITY', () => {
  const results = validateInventoryImportRows(
    [{ name: 'X', category: 'consumable', unit: 'piece', trackingType: '' }],
    NO_EXISTING,
  );
  assert.equal(valid(results[0]).trackingType, 'QUANTITY');
});

await test('missing name is rejected', () => {
  const results = validateInventoryImportRows([{ category: 'consumable', unit: 'piece' }], NO_EXISTING);
  assert.ok(invalid(results[0]).some((e) => e.includes('name')));
});

await test('invalid category is rejected with the accepted-values list in the message', () => {
  const results = validateInventoryImportRows([{ name: 'X', category: 'nope', unit: 'piece' }], NO_EXISTING);
  assert.ok(invalid(results[0]).some((e) => e.includes('category') && e.includes('consumable')));
});

await test('invalid unit is rejected', () => {
  const results = validateInventoryImportRows([{ name: 'X', category: 'consumable', unit: 'nope' }], NO_EXISTING);
  invalid(results[0]);
});

await test('empty workbook (zero rows) validates to an empty result array', () => {
  assert.deepEqual(validateInventoryImportRows([], NO_EXISTING), []);
});

await test('negative openingStock is rejected', () => {
  const results = validateInventoryImportRows(
    [{ name: 'X', category: 'consumable', unit: 'piece', openingStock: '-1' }],
    NO_EXISTING,
  );
  assert.ok(invalid(results[0]).some((e) => e.includes('openingStock')));
});

await test('non-numeric unitCost is rejected', () => {
  const results = validateInventoryImportRows(
    [{ name: 'X', category: 'consumable', unit: 'piece', unitCost: 'abc' }],
    NO_EXISTING,
  );
  assert.ok(invalid(results[0]).some((e) => e.includes('unitCost')));
});

await test('non-numeric minimumStock is rejected', () => {
  const results = validateInventoryImportRows(
    [{ name: 'X', category: 'consumable', unit: 'piece', minimumStock: 'abc' }],
    NO_EXISTING,
  );
  invalid(results[0]);
});

await test('barcode already present on an existing clinic item is rejected, with the v1 message', () => {
  const results = validateInventoryImportRows(
    [{ name: 'Yeni', category: 'consumable', unit: 'piece', barcode: 'BC-1' }],
    [item({ barcode: 'BC-1', name: 'Mevcut' })],
  );
  assert.ok(invalid(results[0]).some((e) => e.includes('barkod')));
});

await test('name already present (case-insensitive) is rejected when no barcode is given', () => {
  const results = validateInventoryImportRows(
    [{ name: 'ayni malzeme', category: 'consumable', unit: 'piece' }],
    [item({ name: 'Ayni Malzeme' })],
  );
  invalid(results[0]);
});

await test('barcode presence takes precedence over name — a name collision is not checked when the barcode is unique', () => {
  const results = validateInventoryImportRows(
    [{ name: 'Ayni Malzeme', category: 'consumable', unit: 'piece', barcode: 'BC-NEW' }],
    [item({ name: 'Ayni Malzeme', barcode: 'BC-OLD' })],
  );
  valid(results[0]);
});

await test('duplicate barcode within the file itself is rejected on the second occurrence', () => {
  const results = validateInventoryImportRows(
    [
      { name: 'A', category: 'consumable', unit: 'piece', barcode: 'BC-DUP' },
      { name: 'B', category: 'consumable', unit: 'piece', barcode: 'BC-DUP' },
    ],
    NO_EXISTING,
  );
  valid(results[0]);
  assert.ok(invalid(results[1]).some((e) => e.includes('tekrar')));
});

await test('duplicate name within the file itself is rejected on the second occurrence', () => {
  const results = validateInventoryImportRows(
    [
      { name: 'Ayni Malzeme', category: 'consumable', unit: 'piece' },
      { name: 'ayni malzeme', category: 'consumable', unit: 'piece' },
    ],
    NO_EXISTING,
  );
  valid(results[0]);
  invalid(results[1]);
});

await test('a mixed workbook reports the correct per-row status independently', () => {
  const results = validateInventoryImportRows(
    [
      { name: 'Good', category: 'consumable', unit: 'piece' },
      { name: '', category: 'consumable', unit: 'piece' },
      { name: 'Good 2', category: 'implant', unit: 'box' },
      { name: 'Bad category', category: 'nope', unit: 'piece' },
    ],
    NO_EXISTING,
  );
  assert.deepEqual(results.map((r) => r.status), ['valid', 'invalid', 'valid', 'invalid']);
  // Excel row numbers start at 2 (row 1 is the header).
  assert.equal(results[0].rowNumber, 2);
  assert.equal(results[3].rowNumber, 5);
});

await test('a v1 workbook that omits the new columns entirely behaves exactly as before', () => {
  // parseExcelFile returns only the keys the sheet has, so a v1 row simply has
  // no gtin/lot/date/serial properties at all — not empty ones.
  const results = validateInventoryImportRows(
    [{ name: 'V1 Only', category: 'consumable', unit: 'box', openingStock: '7' }],
    NO_EXISTING,
  );
  const d = valid(results[0]);
  assert.equal(d.action, 'CREATE_PRODUCT');
  assert.equal(d.trackingType, 'QUANTITY');
  assert.equal(d.openingStock, 7);
  assert.equal(d.gtin, null);
  assert.equal(d.lotNumber, null);
});

// ════════════════════════════════════════════════════════════════════════════
section('── Tracking type + traceability coherence ──────────────────────');

await test('all three tracking types are now accepted (LOT/SERIALIZED no longer refused outright)', () => {
  const results = validateInventoryImportRows(
    [
      { name: 'Lot Ürün', category: 'implant', unit: 'piece', trackingType: 'LOT' },
      { name: 'Seri Ürün', category: 'equipment', unit: 'piece', trackingType: 'SERIALIZED' },
    ],
    NO_EXISTING,
  );
  assert.equal(valid(results[0]).trackingType, 'LOT');
  assert.equal(valid(results[1]).trackingType, 'SERIALIZED');
});

await test('trackingType is matched case-insensitively in a workbook cell', () => {
  const results = validateInventoryImportRows(
    [{ name: 'X', category: 'implant', unit: 'piece', trackingType: '  lot ' }],
    NO_EXISTING,
  );
  assert.equal(valid(results[0]).trackingType, 'LOT');
});

await test('an unknown trackingType is rejected with the accepted list', () => {
  const results = validateInventoryImportRows(
    [{ name: 'X', category: 'implant', unit: 'piece', trackingType: 'BATCHED' }],
    NO_EXISTING,
  );
  assert.ok(invalid(results[0]).some((e) => e.includes('trackingType') && e.includes('SERIALIZED')));
});

await test('a QUANTITY row carrying traceability data is REFUSED, never silently stripped', () => {
  for (const extra of [
    { lotNumber: 'LOT-1' },
    { serialNumber: 'SN-1' },
    { expiryDate: '2029-01-31' },
    { manufactureDate: '2024-01-01' },
  ]) {
    const results = validateInventoryImportRows(
      [{ name: 'X', category: 'consumable', unit: 'piece', trackingType: 'QUANTITY', ...extra }],
      NO_EXISTING,
    );
    const errors = invalid(results[0]);
    assert.ok(
      errors.some((e) => e.includes('QUANTITY') && e.includes('izlenebilirlik')),
      `expected a traceability refusal for ${JSON.stringify(extra)}, got ${JSON.stringify(errors)}`,
    );
  }
});

await test('a LOT row may not carry a serialNumber', () => {
  const results = validateInventoryImportRows(
    [
      {
        name: 'X',
        category: 'implant',
        unit: 'piece',
        trackingType: 'LOT',
        openingStock: '1',
        lotNumber: 'L1',
        expiryDate: '2029-01-31',
        serialNumber: 'SN-1',
      },
    ],
    NO_EXISTING,
  );
  assert.ok(invalid(results[0]).some((e) => e.includes('serialNumber')));
});

await test('a LOT row with opening stock requires lotNumber AND expiryDate (batchService rule)', () => {
  const results = validateInventoryImportRows(
    [
      { name: 'A', category: 'implant', unit: 'piece', trackingType: 'LOT', openingStock: '5' },
      { name: 'B', category: 'implant', unit: 'piece', trackingType: 'LOT', openingStock: '5', lotNumber: 'L1' },
      {
        name: 'C',
        category: 'implant',
        unit: 'piece',
        trackingType: 'LOT',
        openingStock: '5',
        expiryDate: '2029-01-31',
      },
    ],
    NO_EXISTING,
  );
  assert.ok(invalid(results[0]).some((e) => e.includes('lotNo') && e.includes('expiryDate')));
  assert.ok(invalid(results[1]).some((e) => e.includes('expiryDate')));
  assert.ok(invalid(results[2]).some((e) => e.includes('lotNo')));
});

await test('a LOT row with NO opening stock may omit lot/expiry — a catalog entry opened empty', () => {
  const results = validateInventoryImportRows(
    [{ name: 'Boş Lot Ürünü', category: 'implant', unit: 'piece', trackingType: 'LOT' }],
    NO_EXISTING,
  );
  assert.equal(valid(results[0]).action, 'CREATE_PRODUCT');
});

await test('a SERIALIZED row with openingStock > 1 is REJECTED — one row is one physical unit', () => {
  const results = validateInventoryImportRows(
    [
      {
        name: 'Motor',
        category: 'equipment',
        unit: 'piece',
        trackingType: 'SERIALIZED',
        openingStock: '3',
        serialNumber: 'SN-1',
      },
    ],
    NO_EXISTING,
  );
  const errors = invalid(results[0]);
  assert.ok(errors.some((e) => e.includes('openingStock') && e.includes('KENDİ SATIRINDA')));
});

await test('a SERIALIZED row with openingStock 1 and no serial is rejected', () => {
  const results = validateInventoryImportRows(
    [{ name: 'Motor', category: 'equipment', unit: 'piece', trackingType: 'SERIALIZED', openingStock: '1' }],
    NO_EXISTING,
  );
  assert.ok(invalid(results[0]).some((e) => e.includes('serialNumber')));
});

await test('a SERIALIZED row with a fractional openingStock is rejected', () => {
  const results = validateInventoryImportRows(
    [
      {
        name: 'Motor',
        category: 'equipment',
        unit: 'piece',
        trackingType: 'SERIALIZED',
        openingStock: '0.5',
        serialNumber: 'SN-1',
      },
    ],
    NO_EXISTING,
  );
  assert.ok(invalid(results[0]).some((e) => e.includes('tam sayı')));
});

await test('a SERIALIZED row may also carry lot and dates — the batch model supports all of them', () => {
  const results = validateInventoryImportRows(
    [
      {
        name: 'Motor',
        category: 'equipment',
        unit: 'piece',
        trackingType: 'SERIALIZED',
        openingStock: '1',
        serialNumber: 'SN-1',
        lotNumber: 'L9',
        manufactureDate: '2024-01-01',
        expiryDate: '2030-01-01',
      },
    ],
    NO_EXISTING,
  );
  const d = valid(results[0]);
  assert.equal(d.action, 'CREATE_PRODUCT_AND_SERIALIZED_UNIT');
  assert.equal(d.lotNumber, 'L9');
  assert.equal(d.manufactureDate, '2024-01-01');
});

// ════════════════════════════════════════════════════════════════════════════
section('── Traceability value validation (shared canonical contract) ───');

await test('an invalid GTIN check digit is rejected', () => {
  const bad = GTIN_A.slice(0, -1) + String((Number(GTIN_A.slice(-1)) + 1) % 10);
  const results = validateInventoryImportRows(
    [{ name: 'X', category: 'implant', unit: 'piece', gtin: bad }],
    NO_EXISTING,
  );
  assert.ok(invalid(results[0]).some((e) => e.includes('gtin')));
});

await test('a GTIN-13 is canonicalized to GTIN-14 in the row data', () => {
  const ean13 = withCheck('401234567890');
  const results = validateInventoryImportRows(
    [{ name: 'X', category: 'implant', unit: 'piece', gtin: ean13 }],
    NO_EXISTING,
  );
  assert.equal(valid(results[0]).gtin, `0${ean13}`);
});

await test('a non-ISO date is rejected rather than guessed', () => {
  const results = validateInventoryImportRows(
    [
      {
        name: 'X',
        category: 'implant',
        unit: 'piece',
        trackingType: 'LOT',
        openingStock: '1',
        lotNumber: 'L1',
        expiryDate: '31.10.2028',
      },
    ],
    NO_EXISTING,
  );
  assert.ok(invalid(results[0]).some((e) => e.includes('expiryDate') && e.includes('YYYY-MM-DD')));
});

await test('expiryDate before manufactureDate is rejected', () => {
  const results = validateInventoryImportRows(
    [
      {
        name: 'X',
        category: 'implant',
        unit: 'piece',
        trackingType: 'LOT',
        openingStock: '1',
        lotNumber: 'L1',
        manufactureDate: '2027-01-01',
        expiryDate: '2026-01-01',
      },
    ],
    NO_EXISTING,
  );
  assert.ok(invalid(results[0]).some((e) => e.includes('expiryDate') && e.includes('manufactureDate')));
});

await test('dates survive into row data as ISO calendar days', () => {
  const results = validateInventoryImportRows(
    [
      {
        name: 'X',
        category: 'implant',
        unit: 'piece',
        trackingType: 'LOT',
        openingStock: '1',
        lotNumber: 'L1',
        manufactureDate: '2023-11-01',
        expiryDate: '2028-10-31',
      },
    ],
    NO_EXISTING,
  );
  const d = valid(results[0]);
  assert.equal(d.manufactureDate, '2023-11-01');
  assert.equal(d.expiryDate, '2028-10-31');
});

// ════════════════════════════════════════════════════════════════════════════
section('── Product matching + actions ──────────────────────────────────');

const LOT_ROW = {
  category: 'implant',
  unit: 'piece',
  trackingType: 'LOT',
  openingStock: '10',
  expiryDate: '2028-10-31',
};

await test('MULTI-LOT: two rows of one NEW product = 1 product + 2 batches', () => {
  const results = validateInventoryImportRows(
    [
      { ...LOT_ROW, name: 'Bio Implant X', gtin: GTIN_A, lotNumber: 'LOT-A' },
      { ...LOT_ROW, name: 'Bio Implant X', gtin: GTIN_A, lotNumber: 'LOT-B', openingStock: '20' },
    ],
    NO_EXISTING,
  );
  const first = valid(results[0]);
  const second = valid(results[1]);
  assert.equal(first.action, 'CREATE_PRODUCT_AND_BATCH');
  assert.equal(first.product, null);
  assert.equal(second.action, 'ADD_BATCH_TO_EXISTING_PRODUCT');
  assert.deepEqual(second.product, { kind: 'pendingRow', rowNumber: 2, matchedBy: 'gtin' });
  assert.equal(second.openingStock, 20);
});

await test('MULTI-LOT by barcode works the same way when no GTIN is supplied', () => {
  const results = validateInventoryImportRows(
    [
      { ...LOT_ROW, name: 'Implant Y', barcode: 'BC-Y', lotNumber: 'LOT-A' },
      { ...LOT_ROW, name: 'Implant Y', barcode: 'BC-Y', lotNumber: 'LOT-B' },
    ],
    NO_EXISTING,
  );
  assert.equal(valid(results[0]).action, 'CREATE_PRODUCT_AND_BATCH');
  assert.deepEqual(valid(results[1]).product, { kind: 'pendingRow', rowNumber: 2, matchedBy: 'barcode' });
});

await test('an EXISTING LOT product gains a batch rather than a duplicate product', () => {
  const results = validateInventoryImportRows(
    [{ ...LOT_ROW, name: 'Bio Implant X', gtin: GTIN_A, lotNumber: 'LOT-C' }],
    [item({ id: 'existing-1', name: 'Bio Implant X', gtin: GTIN_A, trackingType: 'LOT' })],
  );
  const d = valid(results[0]);
  assert.equal(d.action, 'ADD_BATCH_TO_EXISTING_PRODUCT');
  assert.deepEqual(d.product, { kind: 'existing', itemId: 'existing-1', matchedBy: 'gtin' });
});

await test('an already-recorded parcel is SKIP_DUPLICATE, not a second receipt', () => {
  const results = validateInventoryImportRows(
    [{ ...LOT_ROW, name: 'Bio Implant X', gtin: GTIN_A, lotNumber: 'LOT-C' }],
    [item({ id: 'existing-1', name: 'Bio Implant X', gtin: GTIN_A, trackingType: 'LOT' })],
    [
      {
        itemId: 'existing-1',
        lotNo: 'LOT-C',
        serialNo: null,
        manufactureDate: null,
        expiryDate: new Date(Date.UTC(2028, 9, 31)),
      },
    ],
  );
  assert.equal(valid(results[0]).action, 'SKIP_DUPLICATE');
});

await test('the SAME lot with a DIFFERENT expiry is a different parcel, not a duplicate', () => {
  const results = validateInventoryImportRows(
    [{ ...LOT_ROW, name: 'Bio Implant X', gtin: GTIN_A, lotNumber: 'LOT-C', expiryDate: '2029-10-31' }],
    [item({ id: 'existing-1', name: 'Bio Implant X', gtin: GTIN_A, trackingType: 'LOT' })],
    [
      {
        itemId: 'existing-1',
        lotNo: 'LOT-C',
        serialNo: null,
        manufactureDate: null,
        expiryDate: new Date(Date.UTC(2028, 9, 31)),
      },
    ],
  );
  assert.equal(valid(results[0]).action, 'ADD_BATCH_TO_EXISTING_PRODUCT');
});

await test('a repeated lot INSIDE one workbook is a loud error, not a silent skip', () => {
  const results = validateInventoryImportRows(
    [
      { ...LOT_ROW, name: 'Bio Implant X', gtin: GTIN_A, lotNumber: 'LOT-A' },
      { ...LOT_ROW, name: 'Bio Implant X', gtin: GTIN_A, lotNumber: 'LOT-A' },
    ],
    NO_EXISTING,
  );
  valid(results[0]);
  assert.ok(invalid(results[1]).some((e) => e.includes('tekrar')));
});

await test('a duplicate serial against an EXISTING unit is rejected', () => {
  const results = validateInventoryImportRows(
    [
      {
        name: 'Motor',
        category: 'equipment',
        unit: 'piece',
        trackingType: 'SERIALIZED',
        openingStock: '1',
        gtin: GTIN_B,
        serialNumber: 'SN-1',
      },
    ],
    [item({ id: 'motor-1', name: 'Motor', gtin: GTIN_B, trackingType: 'SERIALIZED' })],
    [{ itemId: 'motor-1', lotNo: null, serialNo: 'SN-1', manufactureDate: null, expiryDate: null }],
  );
  assert.ok(invalid(results[0]).some((e) => e.includes('SN-1')));
});

await test('a duplicate serial INSIDE one workbook is rejected on the second occurrence', () => {
  const serialRow = {
    name: 'Motor',
    category: 'equipment',
    unit: 'piece',
    trackingType: 'SERIALIZED',
    openingStock: '1',
    gtin: GTIN_B,
  };
  const results = validateInventoryImportRows(
    [
      { ...serialRow, serialNumber: 'SN-1' },
      { ...serialRow, serialNumber: 'SN-1' },
    ],
    NO_EXISTING,
  );
  valid(results[0]);
  assert.ok(invalid(results[1]).some((e) => e.includes('SN-1')));
});

await test('two DIFFERENT serials of one new product create one product and two units', () => {
  const serialRow = {
    name: 'Motor',
    category: 'equipment',
    unit: 'piece',
    trackingType: 'SERIALIZED',
    openingStock: '1',
    gtin: GTIN_B,
  };
  const results = validateInventoryImportRows(
    [
      { ...serialRow, serialNumber: 'SN-1' },
      { ...serialRow, serialNumber: 'SN-2' },
    ],
    NO_EXISTING,
  );
  assert.equal(valid(results[0]).action, 'CREATE_PRODUCT_AND_SERIALIZED_UNIT');
  assert.equal(valid(results[1]).action, 'ADD_SERIALIZED_UNIT_TO_EXISTING_PRODUCT');
});

await test('a tracked row may not join a product tracked a DIFFERENT way', () => {
  const results = validateInventoryImportRows(
    [{ ...LOT_ROW, name: 'Karışık', gtin: GTIN_A, lotNumber: 'L1' }],
    [item({ id: 'q-1', name: 'Karışık', gtin: GTIN_A, trackingType: 'QUANTITY' })],
  );
  assert.ok(invalid(results[0]).some((e) => e.includes('QUANTITY') && e.includes('LOT')));
});

await test('a tracked row matching an existing product with NO quantity is rejected as a no-op', () => {
  const results = validateInventoryImportRows(
    [{ name: 'Bio Implant X', category: 'implant', unit: 'piece', trackingType: 'LOT', gtin: GTIN_A }],
    [item({ id: 'existing-1', name: 'Bio Implant X', gtin: GTIN_A, trackingType: 'LOT' })],
  );
  assert.ok(invalid(results[0]).some((e) => e.includes('openingStock')));
});

// ════════════════════════════════════════════════════════════════════════════
section('── Ambiguous matching fails safely ─────────────────────────────');

await test('an unmapped product with the same BARCODE blocks a new GTIN-bearing product', () => {
  const results = validateInventoryImportRows(
    [{ ...LOT_ROW, name: 'Yeni Ad', gtin: GTIN_A, barcode: 'BC-AMB', lotNumber: 'L1' }],
    [item({ id: 'unmapped-1', name: 'Eski Ad', barcode: 'BC-AMB', gtin: null, trackingType: 'LOT' })],
  );
  const errors = invalid(results[0]);
  assert.ok(errors.some((e) => e.includes('GTIN') && e.includes('Eski Ad')));
});

await test('an unmapped product with the same NAME blocks a new GTIN-bearing product', () => {
  const results = validateInventoryImportRows(
    [{ ...LOT_ROW, name: 'Bio Implant X', gtin: GTIN_A, lotNumber: 'L1' }],
    [item({ id: 'unmapped-1', name: 'bio implant x', gtin: null, trackingType: 'LOT' })],
  );
  assert.ok(invalid(results[0]).some((e) => e.includes('GTIN')));
});

await test('an existing product with a DIFFERENT GTIN and the same name is NOT a collision', () => {
  const results = validateInventoryImportRows(
    [{ ...LOT_ROW, name: 'Bio Implant X', gtin: GTIN_A, lotNumber: 'L1' }],
    [item({ id: 'other-1', name: 'Bio Implant X', gtin: GTIN_B, trackingType: 'LOT' })],
  );
  // Two GS1 identities are two products; a shared display name is allowed.
  assert.equal(valid(results[0]).action, 'CREATE_PRODUCT_AND_BATCH');
});

await test('two existing items sharing one barcode make a barcode-matched row ambiguous', () => {
  const results = validateInventoryImportRows(
    [{ ...LOT_ROW, name: 'Whatever', barcode: 'BC-DUP', lotNumber: 'L1' }],
    [
      item({ id: 'dup-1', name: 'Ürün 1', barcode: 'BC-DUP', trackingType: 'LOT' }),
      item({ id: 'dup-2', name: 'Ürün 2', barcode: 'BC-DUP', trackingType: 'LOT' }),
    ],
  );
  assert.ok(invalid(results[0]).some((e) => e.includes('birden fazla')));
});

await test('two existing items sharing one name make a name-matched row ambiguous', () => {
  const results = validateInventoryImportRows(
    [{ ...LOT_ROW, name: 'Ayni Ad', lotNumber: 'L1' }],
    [
      item({ id: 'n-1', name: 'Ayni Ad', trackingType: 'LOT' }),
      item({ id: 'n-2', name: 'AYNI AD', trackingType: 'LOT' }),
    ],
  );
  assert.ok(invalid(results[0]).some((e) => e.includes('birden fazla')));
});

// ════════════════════════════════════════════════════════════════════════════
section('── Candidate narrowing (the parcel query\'s IN clause) ──────────');

await test('candidate collection is a SUPERSET: it hits gtin, barcode and name alike', () => {
  const items = [
    item({ id: 'by-gtin', gtin: GTIN_A, name: 'G' }),
    item({ id: 'by-barcode', barcode: 'BC-1', name: 'B' }),
    item({ id: 'by-name', name: 'Adı Aynı' }),
    item({ id: 'unrelated', name: 'Hiç Alakasız' }),
  ];
  const ids = collectImportMatchCandidateItemIds(
    [
      { name: 'G değil', gtin: GTIN_A },
      { name: 'B değil', barcode: 'BC-1' },
      { name: 'adı  aynı' },
    ],
    items,
  );
  assert.deepEqual([...ids].sort(), ['by-barcode', 'by-gtin', 'by-name']);
});

await test('candidate collection returns nothing when no row can match anything', () => {
  assert.deepEqual(collectImportMatchCandidateItemIds([{ name: 'Yok' }], [item({ name: 'Başka' })]), []);
});

await test('an invalid GTIN in a row does not crash candidate collection', () => {
  assert.deepEqual(collectImportMatchCandidateItemIds([{ name: 'X', gtin: 'not-a-gtin' }], [item({})]), []);
});

