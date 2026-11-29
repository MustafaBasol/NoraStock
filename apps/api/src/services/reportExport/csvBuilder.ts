/**
 * csvBuilder.ts — NoraStock addition (NoraMedi exports xlsx/pdf only). Safe CSV generation with the
 * SAME column typing contract as xlsxBuilder.ts:
 *  - text: formula-injection neutralised (formulaSafety.ts, the one repository contract), then CSV-quoted;
 *  - number / decimal / currency: plain numeric text (never neutralised — a legitimate -150 stays -150),
 *    empty when null/undefined (never 0);
 *  - date / datetime: ISO-8601; boolean: true/false.
 * RFC 4180 quoting, CRLF line endings, UTF-8 BOM so Excel opens Turkish characters correctly.
 */
import { neutralizeFormulaInjection } from './formulaSafety.js';
import type { ReportColumnDefinition, ReportFilterSummary, SupportedExportLocale } from './types.js';

function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function toDate(value: unknown): Date | null {
  if (value instanceof Date) return value;
  if (typeof value === 'string' && value.length > 0) {
    const parsed = new Date(value.length === 10 ? `${value}T00:00:00.000Z` : value);
    if (!isNaN(parsed.getTime())) return parsed;
  }
  return null;
}

export interface BuildReportExportCsvParams<TRow> {
  locale: SupportedExportLocale;
  title: string;
  columns: ReportColumnDefinition[];
  rows: TRow[];
  toColumnValues: (row: TRow, locale: SupportedExportLocale) => Record<string, unknown>;
  generatedAt: Date;
  filterSummary: ReportFilterSummary;
  strings: { generatedAtLabel: string; appliedFiltersLabel: string };
}

export function buildReportExportCsvBuffer<TRow>(params: BuildReportExportCsvParams<TRow>): Buffer {
  const { locale, title, columns, rows, toColumnValues, generatedAt, filterSummary, strings } = params;
  const lines: string[] = [];
  const filterEntries = Object.entries(filterSummary);
  lines.push(csvCell(neutralizeFormulaInjection(title)));
  lines.push(csvCell(`${strings.generatedAtLabel}: ${generatedAt.toISOString()}`));
  lines.push(
    csvCell(
      filterEntries.length > 0
        ? `${strings.appliedFiltersLabel}: ${filterEntries.map(([k, v]) => `${k}=${v}`).join(', ')}`
        : `${strings.appliedFiltersLabel}: —`,
    ),
  );
  lines.push('');
  lines.push(columns.map((c) => csvCell(neutralizeFormulaInjection(c.header[locale]))).join(','));

  for (const row of rows) {
    const values = toColumnValues(row, locale);
    lines.push(
      columns
        .map((col) => {
          const raw = values[col.key];
          switch (col.type) {
            case 'number':
            case 'decimal':
            case 'currency': {
              if (raw == null) return '';
              const n = typeof raw === 'number' ? raw : Number(raw);
              return Number.isFinite(n) ? String(n) : '';
            }
            case 'boolean':
              return raw ? 'true' : 'false';
            case 'date':
            case 'datetime': {
              const d = toDate(raw);
              return d ? (col.type === 'date' ? d.toISOString().slice(0, 10) : d.toISOString()) : '';
            }
            case 'text':
            default:
              return csvCell(neutralizeFormulaInjection(raw == null ? '' : String(raw)));
          }
        })
        .join(','),
    );
  }
  return Buffer.concat([Buffer.from('﻿', 'utf8'), Buffer.from(lines.join('\r\n') + '\r\n', 'utf8')]);
}
