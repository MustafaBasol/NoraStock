// Ported from NoraMedi server/src/utils/excelImport.ts @35fe2b53 — uses exceljs (NoraMedi already used exceljs, not SheetJS xlsx); patient/user template builders dropped (not inventory); abuse-detection signal replaced by a logger warning; ImportRowStatus (patient-import vocabulary) dropped from the row type.
/**
 * excelImport.ts — Excel şablon oluşturma ve satır ayrıştırma yardımcıları (Sprint 22)
 *
 * Kullanılan kütüphane: exceljs
 * Güvenlik: tüm hücreler string/sayı olarak alınır — formül yürütülmez.
 */

import ExcelJS from 'exceljs';
import {
  assertSafeOoxmlArchive,
  CLINIC_IMPORT_ARCHIVE_LIMITS,
  isSpreadsheetArchiveRejectedError,
  spreadsheetRejectionMessage,
  type OoxmlArchiveLimits,
} from './ooxmlArchiveGuard.js';
import { logger } from '../../logger.js';

// ─── Sabitleri ────────────────────────────────────────────────────────────────
export const MAX_IMPORT_ROWS = 500;
export const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB

// ─── Ortak tip ────────────────────────────────────────────────────────────────

/** `importStatus` / `statusMessage` / `identity` are additive and carry codes only - never a cell value. */
export type ImportRowResult =
  | {
      rowNumber: number;
      status: 'valid';
      data: Record<string, any>;
      statusMessage?: string;
      missingOptional?: string[];
      identity?: { status: string; remainsMissing: boolean };
    }
  | { rowNumber: number; status: 'invalid'; errors: string[]; statusMessage?: string };

// ─── Yardımcı: hücre değerini güvenli string'e çevir ─────────────────────────
export function cellToString(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  // RichText
  if (typeof value === 'object' && 'richText' in (value as any)) {
    return ((value as any).richText as any[]).map((rt: any) => rt.text ?? '').join('').trim();
  }
  // Hyperlink hücresi (Excel'in otomatik köprü yaptığı e-posta/URL alanları)
  if (typeof value === 'object' && 'text' in (value as any) && 'hyperlink' in (value as any)) {
    return cellToString((value as any).text);
  }
  // Formül hücresi — yalnızca sonucu al, formülü çalıştırma
  if (typeof value === 'object' && 'result' in (value as any)) {
    return cellToString((value as any).result);
  }
  return String(value).trim();
}

// ─── Hassas (kimlik numarası) hücre sınıflandırması ──────────────────────────
/**
 * Government identity cells are NEVER read through cellToString: that helper stringifies numbers (losing the text/number distinction)
 * and unwraps formula results. A sensitive cell is classified from its RAW value instead, into one of:
 *   blank  - nothing there (never an error: the column is optional)
 *   text   - an exact string (trimmed only). Validation of the shape is the caller's job; nothing is reformatted here.
 *   unsafe - a representation that must not be interpreted: formula (the cached result is never trusted), hyperlink, date, boolean,
 *            error, non-integer / unsafe-integer / exponent numbers. The reason is a closed code and never carries the content.
 * A whole-number cell is accepted as its exact decimal digits (an 11-digit number is represented exactly by a double); no padding,
 * no rounding and no reformatting is ever applied, so a digit can never be invented.
 */
export type SensitiveCell =
  | { kind: 'blank' }
  | { kind: 'text'; value: string }
  | { kind: 'unsafe'; reason: 'FORMULA' | 'UNEXPECTED_CELL_TYPE' | 'NUMBER_NOT_EXACT' };

export function classifySensitiveCell(value: ExcelJS.CellValue): SensitiveCell {
  if (value === null || value === undefined) return { kind: 'blank' };
  if (typeof value === 'string') {
    const t = value.trim();
    return t === '' ? { kind: 'blank' } : { kind: 'text', value: t };
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return { kind: 'unsafe', reason: 'NUMBER_NOT_EXACT' };
    return { kind: 'text', value: String(value) };
  }
  if (typeof value === 'boolean' || value instanceof Date) return { kind: 'unsafe', reason: 'UNEXPECTED_CELL_TYPE' };
  if (typeof value === 'object') {
    const v = value as unknown as Record<string, unknown>;
    if ('formula' in v || 'sharedFormula' in v) return { kind: 'unsafe', reason: 'FORMULA' };
    if ('richText' in v && Array.isArray(v.richText)) {
      const t = (v.richText as Array<{ text?: unknown }>).map((rt) => (typeof rt.text === 'string' ? rt.text : '')).join('').trim();
      return t === '' ? { kind: 'blank' } : { kind: 'text', value: t };
    }
  }
  // hyperlink, error, or any shape this importer does not know
  return { kind: 'unsafe', reason: 'UNEXPECTED_CELL_TYPE' };
}

/** A person-name cell must not start like a spreadsheet formula (=, +, -, @, TAB, CR): such a value is dangerous in a later CSV / Excel export. */
export function looksLikeFormulaInjection(text: string): boolean {
  return /^[=+\-@\t\r]/.test(text);
}

// ─── Excel dosyasını ayrıştır → satır dizisi ─────────────────────────────────
/**
 * `sensitiveColumns` names header columns whose cells are classified from the RAW value (see classifySensitiveCell) and returned ONLY in
 * `sensitive` (index-aligned with `rows`). They are deliberately absent from `rows`, so no code that serializes / echoes / logs a parsed
 * row can carry them by accident.
 */
export async function parseExcelFile(
  buffer: Buffer,
  expectedHeaders: string[],
  options: { sensitiveColumns?: readonly string[]; archiveLimits?: Readonly<OoxmlArchiveLimits> } = {},
): Promise<{ headers: string[]; rows: Record<string, string>[]; sensitive: Array<Record<string, SensitiveCell>> }> {
  const sensitiveColumns = new Set(options.sensitiveColumns ?? []);
  // NORA-SEC-APPSEC-005 (F-16): bounded pre-parse inspection BEFORE ExcelJS/JSZip inflates anything (zip bombs, oversized sheets).
  await assertSafeOoxmlArchive(buffer, options.archiveLimits ?? CLINIC_IMPORT_ARCHIVE_LIMITS);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as any);

  const ws = wb.worksheets[0];
  if (!ws) throw new Error('Excel dosyası boş veya okunamadı');

  const headerRow = ws.getRow(1);
  const headers: string[] = [];
  headerRow.eachCell({ includeEmpty: false }, (cell) => {
    // Başlıktan " *" ve parantez içi açıklamaları temizle
    const raw = cellToString(cell.value).replace(/\s*\*.*$/, '').replace(/\s*\(.*\).*$/, '').trim();
    headers.push(raw);
  });

  const rows: Record<string, string>[] = [];
  const sensitive: Array<Record<string, SensitiveCell>> = [];
  ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber === 1) return; // Başlık satırı
    const record: Record<string, string> = {};
    // exceljs does not visit trailing empty cells: every requested sensitive column defaults to blank.
    const secrets: Record<string, SensitiveCell> = {};
    for (const col of sensitiveColumns) if (headers.includes(col)) secrets[col] = { kind: 'blank' };
    row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      const key = headers[colNumber - 1];
      if (!key) return;
      if (sensitiveColumns.has(key)) secrets[key] = classifySensitiveCell(cell.value);
      else record[key] = cellToString(cell.value);
    });
    // Boş satırı atla (hassas bir hücre tek başına bir satırı "dolu" yapmaz)
    const hasData = Object.values(record).some((v) => v !== '');
    if (hasData) {
      rows.push(record);
      sensitive.push(secrets);
    }
  });

  return { headers, rows, sensitive };
}

/**
 * NORA-SEC-APPSEC-005: maps a pre-parse spreadsheet rejection to 400/413 with a closed code (no file content). Returns false for any
 * other error so the route's existing handling stays unchanged.
 */
export function sendSpreadsheetRejection(
  res: { status: (code: number) => { json: (body: unknown) => unknown } },
  err: unknown,
): boolean {
  if (!isSpreadsheetArchiveRejectedError(err)) return false;
  logger.warn({ code: err.code, detail: err.detail }, '[excel-import] spreadsheet rejected before parse');
  res.status(err.httpStatus).json({ error: spreadsheetRejectionMessage(err), code: 'SPREADSHEET_REJECTED', reason: err.code });
  return true;
}
