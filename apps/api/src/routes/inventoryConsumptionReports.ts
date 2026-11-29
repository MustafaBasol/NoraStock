// Ported from NoraMedi server/src/routes/inventoryConsumptionReports.ts @35fe2b53 — clinicId→siteId, requireInventoryProPermission (inventory.pro).
// PRIVACY DECISION (NoraStock never stores patient identity):
//   - `GET …/consumption/by-patient` DOES NOT EXIST (404). Neither does a patientId filter.
//   - The patient axis is replaced by `…/by-group`: grouping by the opaque `externalGroupRef`
//     (a case / work-order reference supplied by the integrated product). It is offered ONLY to a
//     caller for whom mayViewSubjectLinkage(role) is true; every other role gets the same 403
//     (INVENTORY_PATIENT_LINKAGE_DENIED) the patient axis used to return. Omitted-for-everyone-else
//     rather than anonymised: "how much material went to group G" is a per-subject profile.
//   - The procedure axis becomes `…/by-service` (alias `…/by-procedure`): grouping by
//     externalRefType / externalServiceRef — opaque catalogue keys, no subject identity, open to every
//     report reader. Subject-linked SELECTORS (externalGroupRef, externalRefId) carry the same
//     403 for a caller without linkage — an existence oracle otherwise.
//   - NEW: `…/by-item` and `…/by-category` (same fold, GROUP_BY_ITEM / GROUP_BY_CATEGORY), and
//     `…/by-user` as an alias of `…/by-practitioner`.
//
/**
 * inventoryConsumptionReports.ts — EPIC-05-AN-001 read-only reporting surface
 * for practitioner / item / category / external-service consumption and cost traceability.
 *
 * MOUNT PATH: `/api/v1/inventory-reports/**`, deliberately NOT `/inventory/**`
 * (routes/inventory.ts owns `GET /inventory/:id`, which matches ANY single segment).
 *
 * THREE GATES, all reusing what already exists — nothing new is invented:
 *
 *  1. TENANT + MODULE + ROLE — `requireInventoryProPermission('inventory.report.read')`.
 *     Holders: OWNER, ORG_ADMIN, SITE_MANAGER, WAREHOUSE_MANAGER, FINANCE.
 *  2. FINANCIAL — `inventory.cost.read`, checked in the handler. Without it every money field is
 *     `null`, never merely hidden client-side.
 *  3. SUBJECT LINKAGE — `mayViewSubjectLinkage(role)` (permissions/inventoryPermissions.ts).
 *     Excludes WAREHOUSE_STAFF, WAREHOUSE_MANAGER, ASSISTANT and VIEWER.
 *
 * NO RAW SQL. Every read is a structured Prisma query.
 */

import express, { Response } from 'express';
import type { AuthRequest } from '../auth/types.js';
import { requireInventoryProPermission, inventoryContext } from '../middleware/inventoryAuth.js';
import { mayViewSubjectLinkage } from '../permissions/inventoryPermissions.js';
import { safeErrorFields } from '../utils/safeError.js';
import { getReportDefinition } from '../services/reportExport/registry.js';
import { parseExportFormat, runInventoryReportExport } from '../services/reportExport/exportRunner.js';
import type { InventoryPermission } from '../permissions/inventoryPermissions.js';
import {
  fetchConsumptionLines,
  aggregateConsumption,
  projectLine,
  resolveReportWindow,
  siteTimezone,
  ConsumptionReportRangeError,
  GROUP_BY_EXTERNAL_GROUP,
  GROUP_BY_PRACTITIONER,
  GROUP_BY_EXTERNAL_SERVICE,
  GROUP_BY_ITEM,
  GROUP_BY_CATEGORY,
  CONSUMPTION_REPORT_ROW_LIMIT,
  CONSUMPTION_REPORT_MAX_WINDOW_DAYS,
  summariseConsumption,
  aggregateConsumptionTrend,
  chooseTrendGranularity,
  type ConsumptionReportFilters,
  type ConsumptionLine,
} from '../services/inventory/consumptionCostReport.js';

const router = express.Router();

/** Read a scalar query param, ignoring arrays (`?x=1&x=2`) and blanks. */
function q(req: AuthRequest, key: string): string | undefined {
  const raw = req.query[key];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * The shared preamble every report endpoint runs: resolve the permitted
 * projection, the site-local date window, and the filter set.
 *
 * `siteId` comes from inventoryContext(req) ONLY — the middleware already
 * validated it. A body/query `siteId` is only a selector the middleware re-checked.
 */
async function buildRequest(req: AuthRequest): Promise<{
  filters: ConsumptionReportFilters;
  canReadCost: boolean;
  canViewPatient: boolean;
  timezone: string;
}> {
  const { siteId, role, permissions } = inventoryContext(req);
  const timezone = await siteTimezone(siteId);
  const { from, to } = resolveReportWindow(q(req, 'from'), q(req, 'to'), timezone);

  return {
    canReadCost: permissions.has('inventory.cost.read'),
    canViewPatient: mayViewSubjectLinkage(role),
    timezone,
    filters: {
      siteId,
      from,
      to,
      practitionerId: q(req, 'practitionerId'),
      itemId: q(req, 'itemId'),
      batchId: q(req, 'batchId'),
      externalServiceRef: q(req, 'externalServiceRef'),
      externalGroupRef: q(req, 'externalGroupRef'),
      externalRefType: q(req, 'externalRefType'),
      externalRefId: q(req, 'externalRefId'),
    },
  };
}

/**
 * EPIC-05-UX-CONV-002 — the KPI strip and the trend chart, folded from the
 * SAME `lines` the axis groups are folded from, inside the SAME request, so a chart cannot drift
 * from its table (one query, one window, one cost rule).
 */
function reportExtras(lines: ConsumptionLine[], filters: ConsumptionReportFilters, timezone: string, canReadCost: boolean) {
  const windowDays = Math.max(1, Math.round((filters.to.getTime() - filters.from.getTime()) / (24 * 60 * 60 * 1000)));
  const granularity = chooseTrendGranularity(windowDays);

  // "Top consumed items" is offered in BOTH measures, each ranked over the
  // full item aggregate server-side (the ten items with the highest QUANTITY are
  // not the ten with the highest COST).
  const byItem = aggregateConsumption(lines, GROUP_BY_ITEM, canReadCost);
  const topItemsByQuantity = byItem.slice(0, TOP_ITEMS_LIMIT);
  const topItemsByCost = canReadCost
    ? [...byItem].sort((a, b) => (b.totalCost ?? 0) - (a.totalCost ?? 0)).slice(0, TOP_ITEMS_LIMIT)
    : null;

  return {
    summary: summariseConsumption(lines, canReadCost),
    trend: aggregateConsumptionTrend(lines, granularity, timezone, canReadCost),
    trendGranularity: granularity,
    topItemsByQuantity,
    topItemsByCost,
  };
}

/** How many bars the "most consumed" chart shows. */
const TOP_ITEMS_LIMIT = 10;

function windowMeta(filters: ConsumptionReportFilters, timezone: string, truncated: boolean) {
  return {
    siteId: filters.siteId,
    timezone,
    from: filters.from.toISOString(),
    to: filters.to.toISOString(),
    maxWindowDays: CONSUMPTION_REPORT_MAX_WINDOW_DAYS,
    rowLimit: CONSUMPTION_REPORT_ROW_LIMIT,
    truncated,
  };
}

function handleError(err: unknown, res: Response, label: string) {
  if (err instanceof ConsumptionReportRangeError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  console.error(`[inventoryConsumptionReports] ${label} failed:`, safeErrorFields(err));
  return res.status(500).json({ error: 'Failed to compute consumption report' });
}

/**
 * Refuse a subject-linked axis/selector for a role that may not see subject linkage.
 * A separate 403 code from INVENTORY_PERMISSION_DENIED so an operator can
 * tell "you lack a permission" from "this data class is closed to your role".
 */
function refusePatientAxis(res: Response) {
  return res.status(403).json({
    error: 'This role may not read subject-linked inventory data',
    code: 'INVENTORY_PATIENT_LINKAGE_DENIED',
  });
}

/**
 * EPIC-05-KVKK-001 — subject-linked SELECTORS are subject data too.
 *
 * `externalGroupRef` / `externalRefId` go straight into the SQL WHERE, so a caller without linkage
 * (WAREHOUSE_MANAGER holds report.read) could ask "did this case consume anything?" and read the
 * answer off the row count / totals / practitioner split — an existence oracle. Decided from the
 * ROLE alone, before any lookup, so a local, foreign or nonexistent identifier is indistinguishable
 * (always the same 403).
 */
function hasSubjectLinkedFilter(filters: ConsumptionReportFilters): boolean {
  return Boolean(filters.externalGroupRef || filters.externalRefId);
}

type Axis = {
  groupBy: string;
  keyOf: (line: ConsumptionLine) => { key: string; label: string | null };
  /** True when the axis itself is subject-linked (refused outright without linkage). */
  subjectLinked: boolean;
};

function axisRoute(paths: string[], axis: Axis, label: string) {
  router.get(
    paths,
    requireInventoryProPermission('inventory.report.read'),
    async (req: AuthRequest, res: Response) => {
      try {
        const ctx = await buildRequest(req);
        if (!ctx.canViewPatient && (axis.subjectLinked || hasSubjectLinkedFilter(ctx.filters))) return refusePatientAxis(res);

        const { lines, truncated } = await fetchConsumptionLines(ctx.filters, {
          canViewPatient: ctx.canViewPatient,
        });

        res.json({
          groupBy: axis.groupBy,
          window: windowMeta(ctx.filters, ctx.timezone, truncated),
          canReadCost: ctx.canReadCost,
          groups: aggregateConsumption(lines, axis.keyOf, ctx.canReadCost),
          ...reportExtras(lines, ctx.filters, ctx.timezone, ctx.canReadCost),
        });
      } catch (err) {
        handleError(err, res, label);
      }
    },
  );
}

// ── GET /api/v1/inventory-reports/consumption/by-group ───────────────────
// Replaces by-patient. Opaque externalGroupRef grouping, subject-linkage roles only.
axisRoute(['/inventory-reports/consumption/by-group'], { groupBy: 'externalGroup', keyOf: GROUP_BY_EXTERNAL_GROUP, subjectLinked: true }, 'by-group');

// ── by-practitioner (alias by-user) ──────────────────────────────────────
// No subject identity is emitted on this axis, so it is open to every holder of
// inventory.report.read, warehouse manager included — but only WITHOUT subject-linked drill filters.
axisRoute(
  ['/inventory-reports/consumption/by-practitioner', '/inventory-reports/consumption/by-user'],
  { groupBy: 'practitioner', keyOf: GROUP_BY_PRACTITIONER, subjectLinked: false },
  'by-practitioner',
);

// ── by-service (alias by-procedure) ──────────────────────────────────────
// Opaque externalRefType/externalServiceRef catalogue grouping; identifies no subject.
axisRoute(
  ['/inventory-reports/consumption/by-service', '/inventory-reports/consumption/by-procedure'],
  { groupBy: 'externalService', keyOf: GROUP_BY_EXTERNAL_SERVICE, subjectLinked: false },
  'by-service',
);

axisRoute(['/inventory-reports/consumption/by-item'], { groupBy: 'item', keyOf: GROUP_BY_ITEM, subjectLinked: false }, 'by-item');
axisRoute(['/inventory-reports/consumption/by-category'], { groupBy: 'category', keyOf: GROUP_BY_CATEGORY, subjectLinked: false }, 'by-category');

// ── GET /api/v1/inventory-reports/consumption/detail ─────────────────────
// The drill-down. Accepts the SAME filter names the dashboard's charts key on (itemId, from/to), plus
// practitionerId / batchId / externalServiceRef for the narrower drills, and (linkage roles only)
// externalGroupRef / externalRefId.
router.get(
  '/inventory-reports/consumption/detail',
  requireInventoryProPermission('inventory.report.read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const ctx = await buildRequest(req);
      // Asking for a specific group / reference IS the subject axis, whatever the endpoint is called.
      if (!ctx.canViewPatient && hasSubjectLinkedFilter(ctx.filters)) return refusePatientAxis(res);

      const { lines, truncated } = await fetchConsumptionLines(ctx.filters, {
        canViewPatient: ctx.canViewPatient,
      });

      res.json({
        window: windowMeta(ctx.filters, ctx.timezone, truncated),
        canReadCost: ctx.canReadCost,
        canViewSubjectLinkage: ctx.canViewPatient,
        byItem: aggregateConsumption(lines, GROUP_BY_ITEM, ctx.canReadCost),
        ...reportExtras(lines, ctx.filters, ctx.timezone, ctx.canReadCost),
        lines: lines.map((line) =>
          projectLine(line, { canReadCost: ctx.canReadCost, canViewPatient: ctx.canViewPatient }),
        ),
      });
    } catch (err) {
      handleError(err, res, 'detail');
    }
  },
);

// ── GET /api/v1/inventory-reports/export/:reportKey?format=xlsx|csv ──────
// Central, allow-listed export (services/reportExport). The guard is built from the DEFINITION's own
// `inventoryAccess`, i.e. exactly the permissions of the source screen's route; it runs BEFORE filter
// parsing and before any data is read.
router.get('/inventory-reports/export/:reportKey', (req: AuthRequest, res: Response, next) => {
  const reportKey = String(req.params.reportKey);
  const definition = getReportDefinition(reportKey);
  if (!definition) {
    return res.status(400).json({ error: 'UNSUPPORTED_REPORT', message: `Unknown report key: ${reportKey}` });
  }
  const format = parseExportFormat(req.query.format);
  if (!format) {
    return res.status(400).json({ error: 'UNSUPPORTED_FORMAT', message: `Unsupported export format: ${String(req.query.format)}` });
  }
  const required: InventoryPermission[] = [definition.inventoryAccess.permission];
  if (definition.inventoryAccess.requiresCost) required.push('inventory.cost.read');
  requireInventoryProPermission(...required)(req, res, (err?: unknown) => {
    if (err) return next(err);
    runInventoryReportExport(req, res, definition, format).catch(next);
  });
});

export default router;
