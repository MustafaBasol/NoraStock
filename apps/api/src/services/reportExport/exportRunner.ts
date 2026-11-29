/**
 * exportRunner.ts — NoraStock replacement for NoraMedi server/src/routes/reportExport.ts (@35fe2b53), reduced to the
 * inventory reports. GET /inventory-reports/export/:reportKey?format=xlsx|csv&locale=..&...filters
 *
 * The client may only supply an allow-listed `reportKey` plus validated filter query params. Authorization
 * (site, entitlement, permission, cost, subject linkage) is decided BEFORE any data is read and before filter
 * parsing errors can leak validation behaviour: the route guard (requireInventoryProPermission built from the
 * definition's `inventoryAccess`) has already run when `runInventoryReportExport` is called.
 *
 * Behaviour kept from NoraMedi: ROW_LIMIT_EXCEEDED (413) instead of silent truncation, SOURCE_TRUNCATED (422),
 * NO_DATA (404), flat error bodies, `X-Content-Type-Options: nosniff`, sanitized filename, audit on success AND failure.
 */
import type { Response } from 'express';
import prisma from '../../db.js';
import type { AuthRequest } from '../../auth/types.js';
import { inventoryContext } from '../../middleware/inventoryAuth.js';
import { mayViewSubjectLinkage } from '../../permissions/inventoryPermissions.js';
import { auditFromRequest, writeAuditLog } from '../../audit/auditLog.js';
import { safeErrorFields } from '../../utils/safeError.js';
import { buildReportExportWorkbookBuffer } from './xlsxBuilder.js';
import { buildReportExportCsvBuffer } from './csvBuilder.js';
import { buildReportExportFilename } from './filenameSafety.js';
import { EXPORT_METADATA_STRINGS } from './exportStrings.js';
import { exceedsSyncRowLimit } from './rowLimit.js';
import {
  resolveExportLocale,
  ReportExportError,
  SUPPORTED_EXPORT_FORMATS,
  type ReportDefinition,
  type ReportExportFormat,
  type ReportViewer,
} from './types.js';

const CONTENT_TYPES: Record<ReportExportFormat, string> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv; charset=utf-8',
};

export function parseExportFormat(raw: unknown): ReportExportFormat | null {
  const v = typeof raw === 'string' ? raw : 'xlsx';
  return (SUPPORTED_EXPORT_FORMATS as string[]).includes(v) ? (v as ReportExportFormat) : null;
}

export async function runInventoryReportExport(
  req: AuthRequest,
  res: Response,
  definition: ReportDefinition<any, any>,
  format: ReportExportFormat,
): Promise<void> {
  const { organizationId, siteId, role, permissions } = inventoryContext(req);
  const viewer: ReportViewer = {
    siteId,
    canReadCost: permissions.has('inventory.cost.read'),
    canViewPatient: mayViewSubjectLinkage(role),
  };

  const parsed = definition.parseFilters(req.query as Record<string, unknown>);
  if (!parsed.ok || !parsed.filters) {
    res.status(400).json({ error: 'INVALID_FILTERS', message: parsed.error ?? 'Invalid filters' });
    return;
  }
  const filters = parsed.filters;

  // Subject-linked views are refused outright for a role without subject linkage — never served as an
  // anonymized shell (see routes/inventoryConsumptionReports.ts refusePatientAxis).
  if (definition.inventoryAccess.requiresPatientLinkage?.(filters) && !viewer.canViewPatient) {
    res.status(403).json({
      error: 'UNAUTHORIZED_ROLE',
      code: 'INVENTORY_PATIENT_LINKAGE_DENIED',
      message: 'This role may not read subject-linked inventory data',
    });
    return;
  }

  const locale = resolveExportLocale(req.query.locale);
  const generatedAt = new Date();
  const filterSummary = definition.filterSummary(filters);
  const audit = async (rowCount: number, success: boolean) => {
    await writeAuditLog({
      ...auditFromRequest(req),
      organizationId,
      siteId,
      action: success ? 'report.export.succeeded' : 'report.export.failed',
      entityType: 'ReportExport',
      entityId: definition.key,
      metadata: { reportKey: definition.key, format, filters: filterSummary, rowCount, success, pii: definition.pii },
    });
  };

  let rows: unknown[];
  try {
    // limit = maxSyncRows + 1: the loader never returns more than this many rows, so an unbounded result set
    // never gets fully loaded into memory just to discover it exceeds the synchronous cap.
    rows = await definition.loadRows({ filters, viewer, limit: definition.maxSyncRows + 1 });
  } catch (err) {
    await audit(0, false);
    if (err instanceof ReportExportError) {
      const status = err.code === 'INVALID_FILTERS' ? 400 : err.code === 'SOURCE_TRUNCATED' ? 422 : err.code === 'UNAUTHORIZED_ROLE' ? 403 : 500;
      res.status(status).json({ error: err.code, message: err.message });
      return;
    }
    console.error(`Report export data load error (${definition.key}):`, safeErrorFields(err));
    res.status(500).json({ error: 'GENERATION_FAILED', message: 'Failed to generate report export' });
    return;
  }

  if (exceedsSyncRowLimit(rows.length, definition.maxSyncRows)) {
    await audit(rows.length, false);
    res.status(413).json({
      error: 'ROW_LIMIT_EXCEEDED',
      message: `This report exceeds the ${definition.maxSyncRows}-row synchronous export limit for the selected filters. Narrow the date range or filters.`,
      maxRows: definition.maxSyncRows,
    });
    return;
  }

  if (rows.length === 0) {
    await audit(0, true);
    res.status(404).json({ error: 'NO_DATA', message: 'No data to export for the selected filters.' });
    return;
  }

  try {
    const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { currency: true } });
    const columns = definition.resolveColumns ? definition.resolveColumns(viewer, filters) : definition.columns;
    const strings = EXPORT_METADATA_STRINGS[locale];
    const title = definition.title[locale];

    const buffer =
      format === 'xlsx'
        ? await buildReportExportWorkbookBuffer({
            locale,
            title,
            columns,
            rows,
            toColumnValues: definition.toColumnValues,
            currency: org?.currency ?? 'TRY',
            generatedAt,
            dateFormat: 'yyyy-MM-dd',
            filterSummary,
            strings,
          })
        : buildReportExportCsvBuffer({
            locale,
            title,
            columns,
            rows,
            toColumnValues: definition.toColumnValues,
            generatedAt,
            filterSummary,
            strings,
          });

    const filename = buildReportExportFilename(definition.filenamePrefix, generatedAt, format);
    await audit(rows.length, true);

    res.setHeader('Content-Type', CONTENT_TYPES[format]);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(buffer);
  } catch (err) {
    console.error(`Report export generation error (${definition.key}):`, safeErrorFields(err));
    await audit(rows.length, false);
    res.status(500).json({ error: 'GENERATION_FAILED', message: 'Failed to generate report export' });
  }
}
