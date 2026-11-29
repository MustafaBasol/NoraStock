// Ported from NoraMedi server/src/tests/excelImport.test.ts @35fe2b53 — tsx+node:assert script converted to vitest.
// Kept: constants, cellToString, parseExcelFile (the shared importer helpers NoraStock owns). Dropped: patient/user template
// builders, patient/user row validation, canImportPatients/Users and normalizeRole sections (NoraMedi patient/user import is not part of NoraStock).
import assert from 'node:assert/strict';
import { test, section } from './_harness.js';
import ExcelJS from 'exceljs';
import {
  parseExcelFile,
  MAX_IMPORT_ROWS,
  MAX_FILE_SIZE_BYTES,
  cellToString,
} from '../../../src/services/inventory/excelImport.js';

section('Sabitler');

await test('MAX_IMPORT_ROWS = 500', () => {
  assert.equal(MAX_IMPORT_ROWS, 500);
});

await test('MAX_FILE_SIZE_BYTES = 5 MB', () => {
  assert.equal(MAX_FILE_SIZE_BYTES, 5 * 1024 * 1024);
});

// ─── cellToString ─────────────────────────────────────────────────────────────
section('cellToString — güvenli hücre dönüşümü');

await test('string değeri olduğu gibi döner', () => {
  assert.equal(cellToString('Merhaba'), 'Merhaba');
});

await test('sayı string\'e çevrilir', () => {
  assert.equal(cellToString(42), '42');
});

await test('null boş string döner', () => {
  assert.equal(cellToString(null), '');
});

await test('undefined boş string döner', () => {
  assert.equal(cellToString(undefined), '');
});

await test('formül hücresi result değerini döner', () => {
  const formulaCell = { formula: '=A1+B1', result: 'hesaplama sonucu' };
  assert.equal(cellToString(formulaCell as any), 'hesaplama sonucu');
});

await test('richText hücresi birleştirilmiş metni döner', () => {
  const richText = { richText: [{ text: 'Merhaba' }, { text: ' Dünya' }] };
  assert.equal(cellToString(richText as any), 'Merhaba Dünya');
});

await test('Date nesnesini ISO date string\'e çevirir', () => {
  const d = new Date('2024-06-15T00:00:00.000Z');
  const result = cellToString(d);
  assert.ok(result.startsWith('2024-06-15'), `Beklenilen: 2024-06-15..., alınan: ${result}`);
});


// ─── Excel ayrıştırma ─────────────────────────────────────────────────────────
section('Excel dosya ayrıştırma (parseExcelFile)');

async function buildTestBuffer(rows: Record<string, string>[], headers: string[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sayfa1');
  ws.addRow(headers);
  for (const row of rows) {
    ws.addRow(headers.map(h => row[h] ?? ''));
  }
  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}

await test('Geçerli satırlar doğru ayrıştırılır', async () => {
  const headers = ['firstName', 'lastName', 'phone', 'email'];
  const buf = await buildTestBuffer(
    [{ firstName: 'Ayşe', lastName: 'Demir', phone: '+905551234567', email: 'ayse@test.com' }],
    headers
  );
  const { rows } = await parseExcelFile(buf, headers);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].firstName, 'Ayşe');
  assert.equal(rows[0].phone, '+905551234567');
});

await test('Birden fazla satır ayrıştırılır', async () => {
  const headers = ['firstName', 'lastName', 'phone'];
  const data = [
    { firstName: 'Ali', lastName: 'Veli', phone: '111' },
    { firstName: 'Ayşe', lastName: 'Fatma', phone: '222' },
    { firstName: 'Mehmet', lastName: 'Can', phone: '333' },
  ];
  const buf = await buildTestBuffer(data, headers);
  const { rows } = await parseExcelFile(buf, headers);
  assert.equal(rows.length, 3);
});

await test('Boş Excel sayfasında 0 satır döner', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sayfa1');
  ws.addRow(['firstName', 'lastName', 'phone']);
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  const { rows } = await parseExcelFile(buf, ['firstName', 'lastName', 'phone']);
  assert.equal(rows.length, 0);
});

