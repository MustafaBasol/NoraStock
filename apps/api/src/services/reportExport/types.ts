// Ported from NoraMedi server/src/services/reportExport/types.ts @35fe2b53 — minimum needed by the inventory
// reports: clinic scope/per-clinic/financial access modes removed (single resolved site via the inventory gate),
// ReportViewer.clinicId→siteId, formats xlsx|csv (PDF is not ported), InventoryReportAccess unchanged in meaning.
/**
 * types.ts — central report-export foundation contract.
 *
 * A server-owned, allow-listed registry of exportable reports. The client may
 * only request a stable `reportKey` + a validated filter query string — never
 * SQL, a Prisma query, a data-source name, a column selector, a formatter
 * function, or a report definition. Everything else (permissions, PII
 * classification, columns, data loading, filename strategy, row cap) is
 * decided entirely server-side by the definition looked up from `reportKey`.
 */

import type { InventoryPermission } from '../../permissions/inventoryPermissions.js';

export type SupportedExportLocale = 'tr' | 'en' | 'fr' | 'de';

export function resolveExportLocale(raw: unknown): SupportedExportLocale {
  return raw === 'tr' || raw === 'en' || raw === 'fr' || raw === 'de' ? raw : 'en';
}

export type ReportExportFormat = 'xlsx' | 'csv';

export const SUPPORTED_EXPORT_FORMATS: ReportExportFormat[] = ['xlsx', 'csv'];

/**
 * `decimal`: a real numeric cell with two decimals and NO currency label — for multi-currency money
 * columns whose currency is carried in its own text column.
 */
export type ReportColumnType = 'text' | 'number' | 'decimal' | 'currency' | 'date' | 'datetime' | 'boolean';

export interface ReportColumnDefinition {
  /** Key into the plain row object returned by `loadRows`/`toRowValues`. */
  key: string;
  type: ReportColumnType;
  header: Record<SupportedExportLocale, string>;
}

/**
 * A single, structured export-error outcome. Routes translate this into a
 * stable HTTP status + a flat (never nested/non-renderable) JSON body.
 */
export type ReportExportErrorCode =
  | 'UNSUPPORTED_REPORT'
  | 'UNSUPPORTED_FORMAT'
  | 'INVALID_FILTERS'
  | 'UNAUTHORIZED_ROLE'
  | 'INACCESSIBLE_CLINIC'
  | 'ROW_LIMIT_EXCEEDED'
  | 'SOURCE_TRUNCATED'
  | 'NO_DATA'
  | 'GENERATION_FAILED';

export class ReportExportError extends Error {
  code: ReportExportErrorCode;
  details?: Record<string, unknown>;

  constructor(code: ReportExportErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export interface ReportFilterParseResult<TFilters> {
  ok: boolean;
  filters?: TFilters;
  error?: string;
}

/**
 * What the authenticated caller is entitled to see, as decided by the SERVER's inventory gate (never by
 * client input). Loaders/columns must honour it: cost is null/omitted without `canReadCost`, subject
 * linkage (opaque external group/ref identifiers) without `canViewPatient` (= mayViewSubjectLinkage).
 */
export interface ReportViewer {
  /** The single, verified site the export runs against. */
  siteId: string;
  canReadCost: boolean;
  canViewPatient: boolean;
}

/**
 * Access mode for inventory reports: the route runs the SAME gate the source screen's route runs
 * (site resolution -> `inventory.pro` entitlement -> the caller's effective per-site role holds `permission`).
 */
export interface InventoryReportAccess {
  permission: InventoryPermission;
  /** Refuse (403) unless the caller also holds inventory.cost.read — for reports whose whole metric is money. */
  requiresCost?: boolean;
  /** Refuse (403) when the requested view is subject-linked and the caller may not see subject linkage. */
  requiresPatientLinkage?: (filters: any) => boolean;
}

export interface ReportDataLoaderParams<TFilters> {
  filters: TFilters;
  viewer: ReportViewer;
  /** Bounded fetch cap (maxSyncRows + 1) — the loader must never return more than this many rows. */
  limit: number;
}

/**
 * A safe, non-sensitive summary of the applied filters — used both for the
 * XLSX metadata section and the AuditLog `metadata` field. Implementations
 * must never place row-level data here — only filter *criteria* (date ranges, enum values, ids).
 */
export type ReportFilterSummary = Record<string, string>;

export interface ReportDefinition<TRow = Record<string, unknown>, TFilters = Record<string, unknown>> {
  /** Stable, allow-listed key. Never derived from client input. */
  key: string;
  title: Record<SupportedExportLocale, string>;
  /** Classification for the audit decision (opaque subject references count). */
  pii: boolean;
  /** Conservative synchronous export row cap — enforced server-side, never silently truncated. */
  maxSyncRows: number;
  columns: ReportColumnDefinition[];
  /** Viewer-dependent column set (e.g. drop cost columns). Falls back to `columns`. */
  resolveColumns?(viewer: ReportViewer | undefined, filters: TFilters): ReportColumnDefinition[];
  /** Inventory access mode — see InventoryReportAccess. */
  inventoryAccess: InventoryReportAccess;
  /** Short, filesystem/URL-safe prefix used by the sanitized filename builder. */
  filenamePrefix: string;
  /** Validates raw query params into typed filters. */
  parseFilters(query: Record<string, unknown>): ReportFilterParseResult<TFilters>;
  /** Loads at most `limit` rows for the given, already-authorized site. */
  loadRows(params: ReportDataLoaderParams<TFilters>): Promise<TRow[]>;
  /**
   * Maps a row to column-key -> raw value (text/number/currency/date/datetime/boolean).
   * `locale` (always supplied by the builders) lets a definition emit localized enum labels; most ignore it.
   */
  toColumnValues(row: TRow, locale?: SupportedExportLocale): Record<string, unknown>;
  /** Non-sensitive filter summary for XLSX metadata + AuditLog. */
  filterSummary(filters: TFilters): ReportFilterSummary;
}
