// Ported from NoraMedi server/src/tests/inventoryImportTemplateV2.test.ts @35fe2b53 — tsx+node:assert script converted to vitest (assertions unchanged).
/**
 * inventoryImportTemplateV2.test.ts — EPIC-05-GS1-UDI-002 stock import
 * template v2: the generated workbook, and the v1 workbook it must not break.
 *
 * Run with: cd server && npx tsx src/tests/inventoryImportTemplateV2.test.ts
 *
 * ── WHY THIS SUITE EXISTS SEPARATELY FROM THE VALIDATOR SUITE ───────────────
 * `validateInventoryImportRows` is tested on hand-written row objects. That
 * cannot catch the class of bug that actually reaches customers here: the
 * TEMPLATE and the PARSER agreeing on nothing. `parseExcelFile` derives its
 * row keys from the sheet's header text by stripping ` *` and any parenthesis
 * group — so a header like `expiryDate (YYYY-MM-DD)` silently becomes the key
 * `expiryDate`, and a header that forgets that convention silently becomes a
 * key no rule reads, producing a workbook whose traceability columns are
 * accepted, ignored, and lost.
 *
 * So every assertion below goes through the REAL generator and the REAL
 * parser, on real .xlsx bytes:
 *
 *   buildInventoryImportTemplate() -> .xlsx buffer -> parseExcelFile()
 *     -> validateInventoryImportRows()
 *
 * and the template's OWN example rows must come back valid. An example row the
 * importer would refuse is worse than no example, because operators copy it.
 */

import assert from 'node:assert/strict';
import { test, section } from './_harness.js';
import ExcelJS from 'exceljs';
import { parseExcelFile } from '../../../src/services/inventory/excelImport.js';
import {
  buildInventoryImportTemplate,
  validateInventoryImportRows,
} from '../../../src/services/inventory/inventoryImport.js';
import { normalizeGtin } from '../../../src/services/inventory/gs1.js';




const templateBuffer = await buildInventoryImportTemplate();

async function loadSheets(buffer: Buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as any);
  return wb;
}

const workbookInstance = await loadSheets(templateBuffer);
const parsed = await parseExcelFile(templateBuffer, ['name', 'category', 'unit']);

section('── Template shape ──────────────────────────────────────────────');

await test('the template has the data sheet and the instructions sheet', () => {
  assert.deepEqual(
    workbookInstance.worksheets.map((w) => w.name),
    ['Stok', 'Talimatlar'],
  );
});

await test('EVERY v2 column survives parseExcelFile\'s header normalization', () => {
  // The exact keys the validator reads. A header whose parenthesis/asterisk
  // stripping does not land on these is a silently ignored column.
  const required = [
    'name',
    'category',
    'unit',
    'trackingType',
    'openingStock',
    'minimumStock',
    'unitCost',
    'supplier',
    'barcode',
    'gtin',
    'lotNumber',
    'manufactureDate',
    'expiryDate',
    'serialNumber',
    'notes',
  ];
  assert.deepEqual(parsed.headers, required, `parsed headers were ${JSON.stringify(parsed.headers)}`);
});

await test('the v1 columns are all still present, so an operator\'s muscle memory still works', () => {
  for (const v1Column of [
    'name',
    'category',
    'unit',
    'openingStock',
    'minimumStock',
    'unitCost',
    'supplier',
    'barcode',
    'trackingType',
    'notes',
  ]) {
    assert.ok(parsed.headers.includes(v1Column), `v1 column "${v1Column}" disappeared from the template`);
  }
});

await test('the trackingType header no longer claims QUANTITY is the only option', () => {
  const header = workbookInstance.getWorksheet('Stok')!.getRow(1).values as unknown[];
  const trackingHeader = header.find((v) => typeof v === 'string' && v.startsWith('trackingType')) as string;
  assert.ok(trackingHeader, 'no trackingType header found');
  assert.ok(trackingHeader.includes('LOT') && trackingHeader.includes('SERIALIZED'), trackingHeader);
});

await test('identifier and date cells are TEXT-formatted so Excel cannot mangle them', () => {
  // Without '@', Excel renders 07630031743299 as 7.63003E+12 and drops the
  // leading zero, and rewrites 2028-10-31 under the workstation's locale.
  const ws = workbookInstance.getWorksheet('Stok')!;
  // ExcelJS returns a 1-INDEXED, SPARSE array here (index 0 is a hole), so the
  // array index IS the column number — but `.map` would preserve the holes and
  // hand the callback `undefined`. Array.from densifies it.
  const headers = Array.from(ws.getRow(1).values as unknown[], (v) => String(v ?? ''));
  const colOf = (key: string) => headers.findIndex((h) => h.startsWith(key));
  for (const key of ['gtin', 'lotNumber', 'serialNumber', 'barcode', 'manufactureDate', 'expiryDate']) {
    const col = colOf(key);
    assert.ok(col > 0, `column ${key} not found`);
    assert.equal(ws.getCell(10, col).numFmt, '@', `column ${key} is not text-formatted`);
  }
});

section('── The template\'s own example rows import cleanly ──────────────');

await test('the template ships four example rows', () => {
  assert.equal(parsed.rows.length, 4, JSON.stringify(parsed.rows, null, 2));
});

await test('every example GTIN in the template is a REAL, check-digit-valid GTIN', () => {
  const gtins = parsed.rows.map((r) => r.gtin).filter((g) => g && g.trim().length > 0);
  assert.ok(gtins.length >= 2, 'the template should demonstrate the gtin column');
  for (const gtin of gtins) {
    assert.ok(normalizeGtin(gtin), `template example GTIN "${gtin}" would be REFUSED by the importer`);
  }
});

await test('every example row validates — including the two-lot pair, as ONE product', () => {
  const results = validateInventoryImportRows(parsed.rows, [], []);
  const statuses = results.map((r) => (r.status === 'valid' ? r.data.action : r.errors.join(' | ')));
  assert.deepEqual(statuses, [
    'CREATE_PRODUCT',
    'CREATE_PRODUCT_AND_BATCH',
    'ADD_BATCH_TO_EXISTING_PRODUCT',
    'CREATE_PRODUCT_AND_SERIALIZED_UNIT',
  ]);
});

await test('the two lot examples resolve to the SAME product, not two masters', () => {
  const results = validateInventoryImportRows(parsed.rows, [], []);
  const second = results[2];
  assert.ok(second.status === 'valid');
  assert.deepEqual(second.data.product, { kind: 'pendingRow', rowNumber: 3, matchedBy: 'gtin' });
  assert.equal(results[1].status, 'valid');
});

await test('the example dates survive the xlsx round-trip as ISO calendar days', () => {
  const results = validateInventoryImportRows(parsed.rows, [], []);
  const lotRow = results[1];
  assert.ok(lotRow.status === 'valid');
  assert.equal(lotRow.data.manufactureDate, '2023-11-01');
  assert.equal(lotRow.data.expiryDate, '2028-10-31');
});

section('── Talimatlar sheet ────────────────────────────────────────────');

const instructions = (() => {
  const ws = workbookInstance.getWorksheet('Talimatlar')!;
  const lines: string[] = [];
  ws.eachRow({ includeEmpty: true }, (row) => lines.push(String(row.getCell(1).value ?? '')));
  return lines.join('\n');
})();

await test('the obsolete "only QUANTITY is supported" statement is GONE', () => {
  assert.ok(
    !/Yalnızca QUANTITY desteklenir/.test(instructions),
    'the v1 trackingType restriction is still documented',
  );
  assert.ok(
    !/LOT veya SERIALIZED olan satırlar bu sürümde desteklenmez/.test(instructions),
    'the v1 "LOT/SERIALIZED not supported" rule is still documented',
  );
});

await test('all three tracking types are documented with their own rule', () => {
  for (const needle of ['QUANTITY', 'LOT', 'SERIALIZED']) {
    assert.ok(instructions.includes(needle), `${needle} is not documented`);
  }
  assert.ok(/BİR SATIR = BİR FİZİKSEL BİRİM/.test(instructions), 'the one-row-per-serialized-unit rule is not stated');
});

await test('each traceability column is explained', () => {
  for (const needle of ['lotNumber', 'manufactureDate', 'expiryDate', 'serialNumber', 'gtin']) {
    assert.ok(new RegExp(`• ${needle}`).test(instructions), `column ${needle} is not explained`);
  }
  assert.ok(/AI 10/.test(instructions) && /AI 11/.test(instructions) && /AI 17/.test(instructions) && /AI 21/.test(instructions),
    'the GS1 Application Identifiers are not named');
  assert.ok(/YYYY-MM-DD/.test(instructions), 'the required date format is not stated');
});

await test('the multiple-lots-of-one-product rule is explained with a worked example', () => {
  assert.ok(/Aynı Ürünün Birden Fazla Partisi/.test(instructions));
  assert.ok(/1 stok kalemi, 2 parti/.test(instructions), 'the expected outcome is not spelled out');
});

await test('the matching hierarchy is documented, gtin first', () => {
  const start = instructions.indexOf('Eşleştirme');
  assert.ok(start >= 0, 'the matching section is missing');
  const block = instructions.slice(start, start + 900);
  assert.ok(block.indexOf('gtin') < block.indexOf('barcode'), 'gtin must be documented as the FIRST matching key');
  assert.ok(/isim/.test(block), 'the name fallback is not documented');
  assert.ok(/belirsiz eşleşme/i.test(block), 'ambiguous-match behaviour is not documented');
});

await test('the clinic boundary is stated explicitly', () => {
  assert.ok(/klinik sınırını aşmaz/.test(instructions), 'the import must document that it never crosses clinics');
});

await test('the preview actions are documented, all six of them', () => {
  for (const action of [
    'CREATE_PRODUCT',
    'CREATE_PRODUCT_AND_BATCH',
    'CREATE_PRODUCT_AND_SERIALIZED_UNIT',
    'ADD_BATCH_TO_EXISTING_PRODUCT',
    'ADD_SERIALIZED_UNIT_TO_EXISTING_PRODUCT',
    'SKIP_DUPLICATE',
  ]) {
    assert.ok(instructions.includes(action), `action ${action} is not documented`);
  }
});

await test('backward compatibility and re-upload safety are both promised in writing', () => {
  assert.ok(/Eski \(v1\) 10 sütunlu QUANTITY şablonları geçerliliğini korur/.test(instructions));
  assert.ok(/stoğu ikiye katlamaz/.test(instructions));
});

section('── V1 workbooks still parse into the v2 importer ───────────────');

async function v1Workbook(): Promise<Buffer> {
  // The EXACT header text EPIC-05-IMP-001 shipped, including the parenthetical
  // that is now obsolete. This is what is sitting on customers' disks.
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Stok');
  ws.columns = [
    { header: 'name *', key: 'name', width: 28 },
    { header: 'category * (implant/prosthetic/consumable/medication/equipment/other)', key: 'category', width: 30 },
    { header: 'unit * (piece/box/ml/gram/vial/set)', key: 'unit', width: 24 },
    { header: 'openingStock', key: 'openingStock', width: 16 },
    { header: 'minimumStock', key: 'minimumStock', width: 16 },
    { header: 'unitCost', key: 'unitCost', width: 14 },
    { header: 'supplier', key: 'supplier', width: 22 },
    { header: 'barcode', key: 'barcode', width: 20 },
    { header: 'trackingType (QUANTITY)', key: 'trackingType', width: 22 },
    { header: 'notes', key: 'notes', width: 30 },
  ];
  ws.addRow({
    name: 'Bio-Oss 0.25g',
    category: 'consumable',
    unit: 'box',
    openingStock: 10,
    minimumStock: 2,
    unitCost: 450,
    supplier: 'Örnek Tedarikçi Ltd.',
    barcode: 'BC-V1',
    trackingType: 'QUANTITY',
    notes: '',
  });
  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}

const v1Parsed = await parseExcelFile(await v1Workbook(), ['name', 'category', 'unit']);

await test('the v1 header row still normalizes to the same keys it always did', () => {
  assert.deepEqual(v1Parsed.headers, [
    'name',
    'category',
    'unit',
    'openingStock',
    'minimumStock',
    'unitCost',
    'supplier',
    'barcode',
    'trackingType',
    'notes',
  ]);
});

await test('a v1 row imports as CREATE_PRODUCT with byte-identical values', () => {
  const results = validateInventoryImportRows(v1Parsed.rows, [], []);
  assert.equal(results.length, 1);
  assert.ok(results[0].status === 'valid', JSON.stringify(results[0]));
  const d = results[0].data;
  assert.equal(d.action, 'CREATE_PRODUCT');
  assert.equal(d.trackingType, 'QUANTITY');
  assert.equal(d.openingStock, 10);
  assert.equal(d.minimumStock, 2);
  assert.equal(d.unitCost, 450);
  assert.equal(d.barcode, 'BC-V1');
  assert.equal(d.gtin, null);
  assert.equal(d.lotNumber, null);
  assert.equal(d.serialNumber, null);
  assert.equal(d.manufactureDate, null);
  assert.equal(d.expiryDate, null);
});

await test('a v1 workbook is not reinterpreted — absent columns stay absent, never defaulted to a lot', () => {
  const row = v1Parsed.rows[0];
  for (const newColumn of ['gtin', 'lotNumber', 'manufactureDate', 'expiryDate', 'serialNumber']) {
    assert.equal(row[newColumn], undefined, `v1 rows must not gain a "${newColumn}" key`);
  }
});

