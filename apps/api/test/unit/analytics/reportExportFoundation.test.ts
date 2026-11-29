// Ported from NoraMedi server/src/tests/reportExportFoundation.test.ts @35fe2b53 — the generic-builder parts only
// (row limit, XLSX column-type contract, formula-injection neutralisation, unicode round-trip, filename safety, date formats).
// NoraMedi's revenue-by-period pilot definition is not ported; its COLUMN SHAPE is kept below as a local fixture so every
// builder assertion runs unchanged. Registry / role-list / PDF / audit-scope sections are NoraMedi-specific and not ported.
import { it } from 'vitest';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';

import { exceedsSyncRowLimit } from '../../../src/services/reportExport/rowLimit.js';
import { buildReportExportFilename } from '../../../src/services/reportExport/filenameSafety.js';
import { buildReportExportWorkbookBuffer } from '../../../src/services/reportExport/xlsxBuilder.js';
import { buildReportExportCsvBuffer } from '../../../src/services/reportExport/csvBuilder.js';
import {
  isFormulaInjectionCandidate,
  neutralizeFormulaInjection,
  FORMULA_TRIGGER_CHARS,
  FORMULA_NEUTRALIZING_PREFIX,
} from '../../../src/services/reportExport/formulaSafety.js';
import { dateNumFmtFor, datetimeNumFmtFor } from '../../../src/services/reportExport/dateNumberFormat.js';
import { EXPORT_METADATA_STRINGS } from '../../../src/services/reportExport/exportStrings.js';
import type { ReportColumnDefinition } from '../../../src/services/reportExport/types.js';

type RevenueByPeriodCurrencyRow = {
  period: string;
  currency: string;
  revenue: string;
  count: number;
  historicalBaseAmount: string | null;
  historicalBaseCurrency: string;
  historicalBaseStatus: string;
  unavailableReason: string | null;
};

const PILOT = {
  title: { en: 'Revenue by Period', tr: 'Döneme Göre Gelir', fr: 'Revenu par période', de: 'Umsatz nach Zeitraum' },
  columns: [
    { key: 'period', type: 'date', header: { en: 'Period', tr: 'Dönem', fr: 'Période', de: 'Zeitraum' } },
    { key: 'currency', type: 'text', header: { en: 'Original Currency', tr: 'Orijinal Para Birimi', fr: 'Devise d’origine', de: 'Ursprungswährung' } },
    { key: 'revenue', type: 'number', header: { en: 'Original Amount', tr: 'Orijinal Tutar', fr: 'Montant d’origine', de: 'Ursprungsbetrag' } },
    { key: 'count', type: 'number', header: { en: 'Payment Count', tr: 'Ödeme Sayısı', fr: 'Nombre de paiements', de: 'Zahlungsanzahl' } },
    { key: 'historicalBaseAmount', type: 'number', header: { en: 'Historical Base Amount', tr: 'Tarihsel Baz Tutar', fr: 'Montant de base historique', de: 'Historischer Basisbetrag' } },
    { key: 'historicalBaseCurrency', type: 'text', header: { en: 'Base Currency', tr: 'Baz Para Birimi', fr: 'Devise de base', de: 'Basiswährung' } },
    { key: 'historicalBaseStatus', type: 'text', header: { en: 'Historical Value Status', tr: 'Tarihsel Değer Durumu', fr: 'Statut de la valeur historique', de: 'Status des historischen Werts' } },
  ] as ReportColumnDefinition[],
  toColumnValues(row: RevenueByPeriodCurrencyRow) {
    return {
      period: row.period,
      currency: row.currency,
      revenue: Number(row.revenue),
      count: row.count,
      historicalBaseAmount: row.historicalBaseAmount === null ? null : Number(row.historicalBaseAmount),
      historicalBaseCurrency: row.historicalBaseCurrency,
      historicalBaseStatus: row.historicalBaseStatus,
    };
  },
};

let currentSection = '';
function section(title: string) {
  currentSection = title;
}
function test(name: string, fn: () => void | Promise<void>) {
  it(currentSection ? `${currentSection} :: ${name}` : name, fn);
}

section('5. Synchronous row-limit enforcement (no silent truncation)');

test('exactly at the limit is allowed', () => {
  assert.equal(exceedsSyncRowLimit(2000, 2000), false);
});

test('one row over the limit is rejected', () => {
  assert.equal(exceedsSyncRowLimit(2001, 2000), true);
});


section('7. XLSX generation — column type contract');

const FIXTURE_ROWS: RevenueByPeriodCurrencyRow[] = [
  { period: '2026-06-01', currency: 'TRY', revenue: '1750.50', count: 3, historicalBaseAmount: '1750.50', historicalBaseCurrency: 'TRY', historicalBaseStatus: 'available', unavailableReason: null },
  { period: '2026-07-01', currency: 'USD', revenue: '400.00', count: 1, historicalBaseAmount: null, historicalBaseCurrency: 'TRY', historicalBaseStatus: 'unavailable', unavailableReason: 'rate_unavailable' },
];

async function buildFixtureWorkbook(locale: 'tr' | 'en' | 'fr' | 'de' = 'en') {
  const buffer = await buildReportExportWorkbookBuffer({
    locale,
    title: PILOT.title[locale],
    columns: PILOT.columns,
    rows: FIXTURE_ROWS,
    toColumnValues: PILOT.toColumnValues,
    currency: 'TRY',
    generatedAt: new Date('2026-08-03T10:00:00.000Z'),
    dateFormat: 'dd.MM.yyyy',
    filterSummary: { dateFrom: '2026-06-01', dateTo: '2026-07-31', groupBy: 'month' },
    strings: EXPORT_METADATA_STRINGS[locale],
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as any);
  return { buffer, sheet: wb.worksheets[0] };
}

function findHeaderRowNumber(sheet: ExcelJS.Worksheet, headerText: string): number {
  for (let r = 1; r <= sheet.rowCount; r++) {
    const row = sheet.getRow(r);
    if (row.values && (row.values as unknown[]).includes(headerText)) return r;
  }
  return -1;
}

test('currency column cells are real numeric cells, not strings (generic builder contract)', async () => {
  // The revenue report no longer uses a `currency` column (per-currency rows), so the builder's
  // currency-cell contract is pinned with a minimal local definition.
  const buffer = await buildReportExportWorkbookBuffer({
    locale: 'en',
    title: 'Currency fixture',
    columns: [{ key: 'amount', type: 'currency', header: { en: 'Amount', tr: 'Tutar', fr: 'Montant', de: 'Betrag' } }],
    rows: [{ amount: 1750.5 }],
    toColumnValues: (row: { amount: number }) => ({ amount: row.amount }),
    currency: 'TRY',
    generatedAt: new Date('2026-08-03T10:00:00.000Z'),
    dateFormat: 'dd.MM.yyyy',
    filterSummary: {},
    strings: EXPORT_METADATA_STRINGS.en,
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as any);
  const sheet = wb.worksheets[0];
  const headerRow = findHeaderRowNumber(sheet, 'Amount');
  assert.ok(headerRow > 0);
  const cell = sheet.getRow(headerRow + 1).getCell(1);
  assert.equal(typeof cell.value, 'number');
  assert.equal(cell.value, 1750.5);
  assert.match(String(cell.numFmt), /TRY/);
});

test('original amount is a plain number next to its own currency; unavailable historical base stays EMPTY (F3-FIN-FX-001D)', async () => {
  const { sheet } = await buildFixtureWorkbook('en');
  const headerRow = findHeaderRowNumber(sheet, 'Original Amount');
  assert.ok(headerRow > 0);
  const col = (key: string) => PILOT.columns.findIndex((c) => c.key === key) + 1;
  const usdRow = sheet.getRow(headerRow + 2);
  assert.equal(usdRow.getCell(col('currency')).value, 'USD');
  assert.equal(usdRow.getCell(col('revenue')).value, 400);
  assert.ok(
    usdRow.getCell(col('historicalBaseAmount')).value === null || usdRow.getCell(col('historicalBaseAmount')).value === undefined,
    'an unavailable conversion is never 0 and never the original amount',
  );
  assert.equal(usdRow.getCell(col('historicalBaseStatus')).value, 'unavailable');
});

test('number column cells are real numeric cells with a plain number format', async () => {
  const { sheet } = await buildFixtureWorkbook('en');
  const headerRow = findHeaderRowNumber(sheet, 'Payment Count');
  const countColIdx = PILOT.columns.findIndex((c) => c.key === 'count') + 1;
  const cell = sheet.getRow(headerRow + 1).getCell(countColIdx);
  assert.equal(typeof cell.value, 'number');
  assert.equal(cell.value, 3);
});

test('date column cells are real Date values, formatted per the date-format preference', async () => {
  const { sheet } = await buildFixtureWorkbook('en');
  const headerRow = findHeaderRowNumber(sheet, 'Period');
  const periodColIdx = PILOT.columns.findIndex((c) => c.key === 'period') + 1;
  const cell = sheet.getRow(headerRow + 1).getCell(periodColIdx);
  assert.ok(cell.value instanceof Date, 'date column must hold a real Date value, not a string');
  assert.equal((cell.value as Date).toISOString().slice(0, 10), '2026-06-01');
  assert.equal(cell.numFmt, 'dd.mm.yyyy'); // dd.MM.yyyy preference
});

test('localized column headers switch correctly across all 4 supported locales', async () => {
  const { sheet: trSheet } = await buildFixtureWorkbook('tr');
  assert.ok(findHeaderRowNumber(trSheet, 'Dönem') > 0);
  assert.ok(findHeaderRowNumber(trSheet, 'Orijinal Tutar') > 0);

  const { sheet: frSheet } = await buildFixtureWorkbook('fr');
  assert.ok(findHeaderRowNumber(frSheet, 'Période') > 0);

  const { sheet: deSheet } = await buildFixtureWorkbook('de');
  assert.ok(findHeaderRowNumber(deSheet, 'Zeitraum') > 0);
});

test('the metadata section includes "Generated at" / "Applied filters" (localized) above the data table', async () => {
  const { sheet } = await buildFixtureWorkbook('en');
  const firstColValues: string[] = [];
  for (let r = 1; r <= 4; r++) firstColValues.push(String(sheet.getRow(r).getCell(1).value ?? ''));
  assert.ok(firstColValues.some((v) => v.includes('Generated at')));
  assert.ok(firstColValues.some((v) => v.includes('Applied filters')));
});


section('8. Spreadsheet formula-injection neutralization (generic column-type contract)');

test('isFormulaInjectionCandidate flags every OWASP-listed trigger character', () => {
  for (const bad of ['=SUM(A1)', '+CMD', '-1+1', '@import']) {
    assert.equal(isFormulaInjectionCandidate(bad), true, bad);
  }
  assert.equal(isFormulaInjectionCandidate('normal text'), false);
});

test('neutralizeFormulaInjection prefixes a leading apostrophe only for trigger characters', () => {
  assert.equal(neutralizeFormulaInjection('=SUM(A1)'), "'=SUM(A1)");
  assert.equal(neutralizeFormulaInjection('+1-2'), "'+1-2");
  assert.equal(neutralizeFormulaInjection('-100'), "'-100");
  assert.equal(neutralizeFormulaInjection('@user'), "'@user");
  assert.equal(neutralizeFormulaInjection('safe text'), 'safe text');
});

// ── F3-SEC-007 (source finding F51-SEC-019): the trigger contract was widened
// beyond `value[0]`. Checking only character 0 left a bypass class open,
// because several spreadsheet import paths skip leading whitespace and then
// evaluate what follows. These tests pin the revised contract for EVERY
// caller of the helper (xlsxBuilder, pdfBuilder, revenueCsvExport and the
// migration formulaGuard, which now imports the same character sets).

test('a trigger character behind skipped leading whitespace is still a candidate', () => {
  for (const prefix of [
    ' ', // ordinary space
    '\t', // TAB
    '\r', // CR
    '\n', // LF
    '\v',
    '\f',
    ' ', // NBSP U+00A0
    '　', // ideographic space U+3000
    '﻿', // BOM U+FEFF
    '​', // ZWSP U+200B
  ]) {
    const value = `${prefix}=1+1`;
    assert.equal(isFormulaInjectionCandidate(value), true, JSON.stringify(value));
    assert.equal(neutralizeFormulaInjection(value), `'${value}`, JSON.stringify(value));
  }
});

test('a bare leading TAB / CR / LF is a candidate on its own merit', () => {
  for (const control of ['\t', '\r', '\n']) {
    assert.equal(isFormulaInjectionCandidate(`${control}abc`), true, JSON.stringify(control));
    assert.equal(neutralizeFormulaInjection(`${control}abc`), `'${control}abc`);
  }
});

test('full-width formula initiators are covered by the trigger set', () => {
  for (const ch of ['＝', '＋', '－', '＠']) {
    assert.equal(isFormulaInjectionCandidate(`${ch}SUM(1,2)`), true, ch);
    assert.equal(neutralizeFormulaInjection(`${ch}SUM(1,2)`), `'${ch}SUM(1,2)`);
  }
});

test('the exported trigger set is the single source of truth and covers ASCII + full-width', () => {
  assert.deepEqual([...FORMULA_TRIGGER_CHARS], ['=', '+', '-', '@', '＝', '＋', '－', '＠']);
  for (const ch of FORMULA_TRIGGER_CHARS) {
    assert.equal(isFormulaInjectionCandidate(`${ch}x`), true, ch);
  }
});

test('ordinary values are NOT corrupted by the widened contract', () => {
  // Whitespace only matters when a trigger follows it. Padded ordinary text,
  // whitespace-only cells, empty strings and "contains =" values are all
  // returned byte-identical.
  for (const safe of [
    'safe text',
    ' padded name',
    'trailing space ',
    '   ',
    '',
    'a=b',
    '0555 111 22 33',
    'Ayşe Yılmaz',
    'Détartrage complet',
  ]) {
    assert.equal(isFormulaInjectionCandidate(safe), false, JSON.stringify(safe));
    assert.equal(neutralizeFormulaInjection(safe), safe, JSON.stringify(safe));
  }
});

test('neutralization is idempotent — an already-prefixed value is never double-prefixed', () => {
  for (const value of ['=SUM(A1)', '\t=1+1', ' =1+1', '＝1', '\r']) {
    const once = neutralizeFormulaInjection(value);
    assert.equal(neutralizeFormulaInjection(once), once, JSON.stringify(value));
  }
});

// (the NoraMedi migration-report guard sharing test is not applicable: NoraStock has no migration reports)

const HOSTILE_TEXT_COLUMNS: ReportColumnDefinition[] = [
  { key: 'label', type: 'text', header: { en: 'Label', tr: 'Etiket', fr: 'Étiquette', de: 'Bezeichnung' } },
  { key: 'amount', type: 'number', header: { en: 'Amount', tr: 'Tutar', fr: 'Montant', de: 'Betrag' } },
];

test('a hostile TEXT cell beginning with =, +, -, or @ is neutralized in the generated XLSX', async () => {
  const hostileRows = [
    { label: '=cmd|"/c calc"!A1', amount: -5 },
    { label: '+1+1', amount: 10 },
    { label: '-rm -rf /', amount: 0 },
    { label: '@SUM(1,2)', amount: 1 },
  ];
  const buffer = await buildReportExportWorkbookBuffer({
    locale: 'en',
    title: 'Injection test',
    columns: HOSTILE_TEXT_COLUMNS,
    rows: hostileRows,
    toColumnValues: (r: any) => r,
    currency: 'USD',
    generatedAt: new Date('2026-08-03T00:00:00.000Z'),
    dateFormat: 'yyyy-MM-dd',
    filterSummary: {},
    strings: EXPORT_METADATA_STRINGS.en,
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as any);
  const sheet = wb.worksheets[0];
  const headerRow = findHeaderRowNumber(sheet, 'Label');

  for (let i = 0; i < hostileRows.length; i++) {
    const cell = sheet.getRow(headerRow + 1 + i).getCell(1);
    assert.equal(typeof cell.value, 'string');
    assert.equal((cell.value as string)[0], "'", `row ${i} label must be neutralized: ${cell.value}`);
  }
});

test('a hostile TEXT cell hidden behind leading whitespace or a full-width initiator is neutralized in the generated XLSX (F3-SEC-007)', async () => {
  const hostileRows = [
    { label: '\t=cmd|"/c calc"!A1', amount: 1 },
    { label: '\r=1+1', amount: 2 },
    { label: '\n=1+1', amount: 3 },
    { label: ' =HYPERLINK("http://evil","ok")', amount: 4 },
    { label: ' =1+1', amount: 5 }, // NBSP
    { label: '​=1+1', amount: 6 }, // ZWSP
    { label: '＝SUM(1,2)', amount: 7 },
    { label: '＠SUM(1,2)', amount: 8 },
  ];
  const buffer = await buildReportExportWorkbookBuffer({
    locale: 'en',
    title: 'Injection test',
    columns: HOSTILE_TEXT_COLUMNS,
    rows: hostileRows,
    toColumnValues: (r: any) => r,
    currency: 'USD',
    generatedAt: new Date('2026-08-03T00:00:00.000Z'),
    dateFormat: 'yyyy-MM-dd',
    filterSummary: {},
    strings: EXPORT_METADATA_STRINGS.en,
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as any);
  const sheet = wb.worksheets[0];
  const headerRow = findHeaderRowNumber(sheet, 'Label');

  for (let i = 0; i < hostileRows.length; i++) {
    const cell = sheet.getRow(headerRow + 1 + i).getCell(1);
    assert.equal(typeof cell.value, 'string', `row ${i} must stay a text cell`);
    assert.equal(
      (cell.value as string)[0],
      "'",
      `row ${i} (${JSON.stringify(hostileRows[i].label)}) must be neutralized, got ${JSON.stringify(cell.value)}`,
    );
    // XML 1.0 line-ending normalization: a lone CR stored in the sheet XML is
    // read back as LF. That is a property of the container format, not of the
    // neutralization, so the payload comparison normalizes CR/CRLF -> LF on
    // BOTH sides. The security assertion above (leading apostrophe) is exact.
    const normalize = (s: string) => s.replace(/\r\n?/g, '\n');
    assert.equal(
      normalize(cell.value as string),
      normalize(`'${hostileRows[i].label}`),
      `row ${i} must keep its original text verbatim behind the apostrophe`,
    );
  }
});

test('a legitimate padded TEXT cell is NOT altered by the widened contract', async () => {
  const safeRows = [
    { label: ' leading space name', amount: 1 },
    { label: 'trailing space name ', amount: 2 },
    { label: '   ', amount: 3 },
    { label: 'a=b', amount: 4 },
  ];
  const buffer = await buildReportExportWorkbookBuffer({
    locale: 'en',
    title: 'Injection test',
    columns: HOSTILE_TEXT_COLUMNS,
    rows: safeRows,
    toColumnValues: (r: any) => r,
    currency: 'USD',
    generatedAt: new Date('2026-08-03T00:00:00.000Z'),
    dateFormat: 'yyyy-MM-dd',
    filterSummary: {},
    strings: EXPORT_METADATA_STRINGS.en,
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as any);
  const sheet = wb.worksheets[0];
  const headerRow = findHeaderRowNumber(sheet, 'Label');

  for (let i = 0; i < safeRows.length; i++) {
    const cell = sheet.getRow(headerRow + 1 + i).getCell(1);
    assert.equal(
      cell.value ?? '',
      safeRows[i].label,
      `row ${i} must be byte-identical, got ${JSON.stringify(cell.value)}`,
    );
  }
});

test('a legitimate NEGATIVE NUMBER in a number column is never neutralized/stringified — it stays a real negative number', async () => {
  const buffer = await buildReportExportWorkbookBuffer({
    locale: 'en',
    title: 'Injection test',
    columns: HOSTILE_TEXT_COLUMNS,
    rows: [{ label: 'refund adjustment', amount: -150.25 }],
    toColumnValues: (r: any) => r,
    currency: 'USD',
    generatedAt: new Date('2026-08-03T00:00:00.000Z'),
    dateFormat: 'yyyy-MM-dd',
    filterSummary: {},
    strings: EXPORT_METADATA_STRINGS.en,
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as any);
  const sheet = wb.worksheets[0];
  const headerRow = findHeaderRowNumber(sheet, 'Amount');
  const cell = sheet.getRow(headerRow + 1).getCell(2);
  assert.equal(typeof cell.value, 'number');
  assert.equal(cell.value, -150.25);
});

// ─── 9. Unicode / Turkish characters ────────────────────────────────────────


section('9. Unicode and Turkish characters remain valid through the XLSX round-trip');

test('Turkish diacritics in a text cell survive byte-for-byte through generation + re-parsing', async () => {
  const turkishText = 'İstanbul Ağız ve Diş Sağlığı Polikliniği — çğıöşü ÇĞİÖŞÜ';
  const buffer = await buildReportExportWorkbookBuffer({
    locale: 'tr',
    title: 'Unicode test',
    columns: HOSTILE_TEXT_COLUMNS,
    rows: [{ label: turkishText, amount: 1 }],
    toColumnValues: (r: any) => r,
    currency: 'TRY',
    generatedAt: new Date('2026-08-03T00:00:00.000Z'),
    dateFormat: 'dd.MM.yyyy',
    filterSummary: {},
    strings: EXPORT_METADATA_STRINGS.tr,
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as any);
  const sheet = wb.worksheets[0];
  const headerRow = findHeaderRowNumber(sheet, 'Etiket');
  const cell = sheet.getRow(headerRow + 1).getCell(1);
  assert.equal(cell.value, turkishText);
});

// ─── 10. PDF generation (deferred-scope decision: implemented, since pdfkit already exists) ─


section('11. Export filename sanitization');

test('a normal prefix produces a bounded, extension-correct filename', () => {
  const name = buildReportExportFilename('revenue-by-period', new Date('2026-08-03T14:05:00.000Z'), 'xlsx');
  assert.equal(name, 'revenue-by-period-20260803-1405.xlsx');
});

test('a hostile prefix (path traversal / unicode / spaces) is stripped to a safe ASCII slug', () => {
  const name = buildReportExportFilename('../../etc/passwd; İ ü <script>', new Date('2026-08-03T14:05:00.000Z'), 'csv');
  assert.equal(/^[a-zA-Z0-9-]+-\d{8}-\d{4}\.csv$/.test(name), true, name);
  assert.equal(name.includes('..'), false);
  assert.equal(name.includes('/'), false);
  assert.equal(name.includes('<'), false);
});

test('an empty/fully-stripped prefix falls back to a safe default rather than an empty filename', () => {
  const name = buildReportExportFilename('!!!', new Date('2026-08-03T14:05:00.000Z'), 'xlsx');
  assert.match(name, /^report-\d{8}-\d{4}\.xlsx$/);
});


section('14. Date-format preference mapping (clinic operating-preferences contract)');

test('every supported clinic dateFormat preference maps to a valid Excel numFmt', () => {
  assert.equal(dateNumFmtFor('dd.MM.yyyy'), 'dd.mm.yyyy');
  assert.equal(dateNumFmtFor('MM/dd/yyyy'), 'mm/dd/yyyy');
  assert.equal(dateNumFmtFor('dd/MM/yyyy'), 'dd/mm/yyyy');
  assert.equal(dateNumFmtFor('yyyy-MM-dd'), 'yyyy-mm-dd');
});

test('an unrecognized preference falls back to a safe default rather than throwing', () => {
  assert.equal(dateNumFmtFor(undefined), 'yyyy-mm-dd');
  assert.equal(dateNumFmtFor('garbage'), 'yyyy-mm-dd');
});

test('datetimeNumFmtFor appends a time component to the date format', () => {
  assert.equal(datetimeNumFmtFor('dd.MM.yyyy'), 'dd.mm.yyyy hh:mm');
});

// ─── Sonuç ──────────────────────────────────────────────────────────────────



section('15. CSV generation (NoraStock addition) — same column-type + formula-safety contract as XLSX');

test('CSV: numbers stay plain numbers (a negative stays negative), null number cells are EMPTY, text is neutralised and quoted', () => {
  const columns: ReportColumnDefinition[] = [
    { key: 'label', type: 'text', header: { en: 'Label', tr: 'Etiket', fr: 'Étiquette', de: 'Bezeichnung' } },
    { key: 'amount', type: 'currency', header: { en: 'Amount', tr: 'Tutar', fr: 'Montant', de: 'Betrag' } },
    { key: 'qty', type: 'number', header: { en: 'Qty', tr: 'Miktar', fr: 'Qté', de: 'Menge' } },
    { key: 'ok', type: 'boolean', header: { en: 'OK', tr: 'Tamam', fr: 'OK', de: 'OK' } },
  ];
  const rows = [
    { label: '=HYPERLINK("http://x")', amount: -150, qty: 3, ok: true },
    { label: 'a,b "quoted"\nline', amount: null, qty: null, ok: false },
    { label: 'Çağlar İ', amount: 1750.5, qty: 0, ok: true },
  ];
  const buf = buildReportExportCsvBuffer({
    locale: 'en',
    title: 'T',
    columns,
    rows,
    toColumnValues: (r) => r,
    generatedAt: new Date('2026-08-03T10:00:00.000Z'),
    filterSummary: { from: '2026-06-01' },
    strings: EXPORT_METADATA_STRINGS.en,
  });
  const text = buf.toString('utf8');
  assert.equal(text.charCodeAt(0), 0xfeff, 'UTF-8 BOM so Excel reads Turkish characters');
  const lines = text.slice(1).split('\r\n');
  const headerIdx = lines.indexOf('Label,Amount,Qty,OK');
  assert.ok(headerIdx > 0);
  assert.equal(lines[headerIdx + 1], `${FORMULA_NEUTRALIZING_PREFIX}=HYPERLINK("http://x")`.replace(/"/g, '""').replace(/^/, '"') + '",-150,3,true', 'formula neutralised, then quoted');
  assert.equal(lines.slice(headerIdx + 2).join('\r\n').startsWith('"a,b ""quoted""\nline",,,false'), true, 'null numbers are empty, never 0');
  assert.ok(text.includes('Çağlar İ,1750.5,0,true'));
});
