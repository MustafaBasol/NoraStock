// Ported from NoraMedi server/src/routes/inventoryAnalytics.ts @35fe2b53 — clinicId→siteId, requireInventoryProScope (inventory.pro; optional ?scope=organization multi-site aggregate), siteTimezone.
/**
 * inventoryAnalytics.ts — EPIC-05-INV-ABC-001 read-only ABC classification
 * analytics.
 *
 * MOUNT PATH: `/api/inventory-analytics/**`, a sibling of `/api/inventory/**`
 * and `/api/inventory-reports/**` — same reasoning as
 * routes/inventoryConsumptionReports.ts's header: `routes/inventory.ts` owns
 * `GET /inventory/:id`, which matches any single path segment after
 * `/inventory`, so this router's mount position in index.ts is irrelevant.
 *
 * GATES:
 *  1. TENANT + MODULE + ROLE — `requireInventoryProScope('inventory.report.read')`.
 *     Under the current matrix (permissions/inventoryPermissions.ts) that is OWNER,
 *     ORG_ADMIN, SITE_MANAGER, WAREHOUSE_MANAGER, FINANCE — no permission
 *     change was made for this task.
 *  2. FINANCIAL — `inventory.cost.read`. Unlike the consumption report, ABC's
 *     classification metric IS a money figure (§2 of the task contract), so a
 *     caller lacking cost.read cannot be served a degraded-but-present
 *     classification the way a report can null out just its cost column —
 *     there is nothing left to classify by. Refused with a dedicated 403 code
 *     rather than silently emitting UNCLASSIFIED for everyone. Every role
 *     holding report.read also holds cost.read today, so this path is
 *     unreachable in practice — defense in depth against the matrix changing.
 *
 * READ-ONLY: this route calls only `fetchAbcSourceRows` (two structured
 * SELECTs, no writes) — see inventoryAbcClassificationDb.test.ts's
 * read-only-invariant section for the row-count/hash proof.
 */

import express, { Response } from 'express';
import type { AuthRequest } from '../auth/types.js';
import { inventoryPermissionsForRole } from '../permissions/inventoryPermissions.js';
import { getOrganizationTimezone } from '../services/inventory/siteTimezone.js';
import {
  requireInventoryProScope,
  inventoryReadScope,
  scopeSiteIds,
  scopeHasPermission,
  type InventoryReadScope,
} from '../services/inventory/aggregateScope.js';
import { safeErrorFields } from '../utils/safeError.js';
import {
  fetchAbcSourceRows,
  assembleAbcReport,
  resolveAbcAnalysisWindow,
  siteTimezoneFor,
  AbcAnalysisRangeError,
  ABC_ANALYSIS_DEFAULT_WINDOW_DAYS,
  ABC_ANALYSIS_MAX_WINDOW_DAYS,
  ABC_THRESHOLDS,
} from '../services/inventory/abcClassification.js';
import {
  fetchInventoryRiskSourceData,
  assembleInventoryRiskRows,
  summariseInventoryRisks,
  siteLocalToday,
  siteTimezoneFor as siteTimezoneForRisk,
  mergeInventoryRiskSourceData,
  isInventoryRiskType,
  DEFAULT_EXPIRY_WARNING_DAYS,
  DEFAULT_DEAD_STOCK_WARNING_DAYS,
  type InventoryRiskSourceData,
  type RawInventoryRiskRow,
  type InventoryRiskType,
} from '../services/inventory/riskAnalytics.js';

const router = express.Router();

/**
 * Timezone for the request: the site's own (single-site) or the organization's (aggregate, which has no single site).
 * NoraStock addition — see services/inventory/aggregateScope.ts for the aggregate contract.
 */
async function scopeTimezone(scope: InventoryReadScope, single: (siteId: string) => Promise<string>): Promise<string> {
  return scope.aggregate ? getOrganizationTimezone(scope.organizationId) : single(scope.sites[0]!.siteId);
}

/** Read a scalar query param, ignoring arrays (`?x=1&x=2`) and blanks. */
function q(req: AuthRequest, key: string): string | undefined {
  const raw = req.query[key];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

function handleError(err: unknown, res: Response, label: string) {
  if (err instanceof AbcAnalysisRangeError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  console.error(`[inventoryAnalytics] ${label} failed:`, safeErrorFields(err));
  return res.status(500).json({ error: 'Failed to compute ABC classification' });
}

// ── GET /api/inventory-analytics/abc ──────────────────────────────────────
// `?scope=organization` classifies across every accessible site where the caller holds BOTH
// report.read and cost.read (ABC's metric IS money, so a site without cost.read is dropped from the
// aggregate rather than served degraded); with none left the single-site 403 is returned.
router.get(
  '/inventory-analytics/abc',
  requireInventoryProScope('inventory.report.read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const scope = inventoryReadScope(req);
      const costSites = scope.sites.filter((s) => inventoryPermissionsForRole(s.role).has('inventory.cost.read'));

      if (costSites.length === 0) {
        return res.status(403).json({
          error: 'ABC classification requires cost visibility',
          code: 'INVENTORY_COST_READ_REQUIRED',
        });
      }
      const abcScope: InventoryReadScope = { ...scope, sites: costSites };
      const siteIds = scopeSiteIds(abcScope);

      const timezone = await scopeTimezone(abcScope, siteTimezoneFor);
      const { from, to, days } = resolveAbcAnalysisWindow(
        q(req, 'from'),
        q(req, 'to'),
        q(req, 'periodDays'),
        timezone,
      );
      const category = q(req, 'category');
      const activeOnly = q(req, 'activeOnly') === 'true';

      const perSite = await Promise.all(
        siteIds.map(async (siteId) => ({ siteId, rows: await fetchAbcSourceRows({ siteId, from, to, category, activeOnly }) })),
      );
      const siteByItem = new Map<string, string>();
      for (const part of perSite) for (const r of part.rows) siteByItem.set(r.itemId, part.siteId);
      const sourceRows = perSite.flatMap((p) => p.rows);
      // One code path with the report export — see assembleAbcReport().
      const { items, summary } = assembleAbcReport(sourceRows);

      res.json({
        window: {
          ...(abcScope.aggregate ? { siteIds, aggregate: true } : { siteId: siteIds[0] }),
          timezone,
          from: from.toISOString(),
          to: to.toISOString(),
          days,
          defaultWindowDays: ABC_ANALYSIS_DEFAULT_WINDOW_DAYS,
          maxWindowDays: ABC_ANALYSIS_MAX_WINDOW_DAYS,
        },
        thresholds: ABC_THRESHOLDS,
        summary,
        items: abcScope.aggregate ? items.map((i) => ({ ...i, siteId: siteByItem.get(i.itemId) ?? null })) : items,
      });
    } catch (err) {
      handleError(err, res, 'abc');
    }
  },
);

// ── GET /api/inventory-analytics/risk ─────────────────────────────────────
//
// EPIC-05-INV-RISK-001 — unified dead-stock/expiry/inventory-risk analytics.
// Reuses (never reimplements) EXPIRED/EXPIRING_SOON from batchService.ts and
// the CLINICAL_CONSUMPTION_REASONS contract from consumptionCostReport.ts —
// see services/inventory/riskAnalytics.ts's header for the full reuse map,
// the exact InventoryTransaction reason literals verified for dead-stock
// inclusion/exclusion, and the dead-stock anchor-date rule.
//
// GATES:
//  1. TENANT + MODULE + ROLE — `requireInventoryProScope('inventory.report.read')`,
//     the same gate the ABC route above uses.
//  2. FINANCIAL — `inventory.cost.read`. Unlike ABC (whose whole metric IS
//     money, so a caller without cost.read is refused outright), this
//     endpoint's core value (which stock is at risk and why) survives fine
//     without cost visibility — so `exposureValue` is simply OMITTED (the
//     key itself, not nulled) from the summary and from every row for a
//     caller lacking cost.read, per this task's spec.
//  3. EXPIRY — `inventory.expiry.read`. BILLING is the one canonical role
//     that holds report.read WITHOUT expiry.read (permissions/inventoryPermissions.ts):
//     every other report.read holder also holds expiry.read. For that caller,
//     `expiryDate`/`daysToExpiry` are omitted from every row — the risk TYPE
//     and count still surface (a billing-relevant "5 items expired" fact),
//     but the exact date does not, mirroring the softer omission pattern used
//     for cost above rather than a hard 403.
//
// READ-ONLY: calls only fetchInventoryRiskSourceData (structured SELECTs +
// two grouped aggregates, no writes) — see inventoryRiskAnalyticsDb.test.ts's
// read-only-invariant section for the row-count/snapshot proof.

const RISK_SEVERITY_RANK: Record<string, number> = { CRITICAL: 0, WARNING: 1, INFO: 2 };
const RISK_TYPE_RANK: Record<InventoryRiskType, number> = {
  EXPIRED: 0,
  EXPIRING_SOON: 1,
  DEAD_STOCK: 2,
  UNKNOWN_EXPIRY: 3,
};

/** Lenient bounded parse — an invalid/non-positive override falls back to the default, same convention as routes/inventoryBatches.ts's parseWithinDays. */
function parseWarningDays(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

type RiskRowDto = {
  itemId: string;
  itemName: string;
  category: string;
  trackingType: string;
  isActive: boolean;
  currentStock: number;
  batchId?: string;
  lotNo?: string | null;
  serialNo?: string | null;
  expiryDate?: string | null;
  daysToExpiry?: number | null;
  batchRemainingQty?: number;
  lastClinicalConsumptionAt?: string | null;
  daysSinceConsumption?: number | null;
  riskType: InventoryRiskType;
  severity: string;
  reason: string;
  exposureValue?: number | null;
};

/**
 * Projects one internal risk row onto the wire shape, applying the two
 * permission-gated omissions above. Fields not applicable to this row's
 * riskType (e.g. `expiryDate` on a DEAD_STOCK row) are never present in the
 * first place — `undefined` on the internal row — independent of permission.
 */
function projectRiskRow(row: RawInventoryRiskRow, opts: { canCost: boolean; canExpiry: boolean }): RiskRowDto {
  const dto: RiskRowDto = {
    itemId: row.itemId,
    itemName: row.itemName,
    category: row.category,
    trackingType: row.trackingType,
    isActive: row.isActive,
    currentStock: row.currentStock,
    riskType: row.riskType,
    severity: row.severity,
    reason: row.reason,
  };
  if (row.batchId !== undefined) dto.batchId = row.batchId;
  if (row.lotNo !== undefined) dto.lotNo = row.lotNo;
  if (row.serialNo !== undefined) dto.serialNo = row.serialNo;
  if (row.batchRemainingQty !== undefined) dto.batchRemainingQty = row.batchRemainingQty;
  if (row.lastClinicalConsumptionAt !== undefined) {
    dto.lastClinicalConsumptionAt = row.lastClinicalConsumptionAt ? row.lastClinicalConsumptionAt.toISOString() : null;
  }
  if (row.daysSinceConsumption !== undefined) dto.daysSinceConsumption = row.daysSinceConsumption;

  if (opts.canExpiry) {
    if (row.expiryDate !== undefined) dto.expiryDate = row.expiryDate ? row.expiryDate.toISOString() : null;
    if (row.daysToExpiry !== undefined) dto.daysToExpiry = row.daysToExpiry;
  }
  if (opts.canCost) {
    dto.exposureValue = row.exposureValue;
  }
  return dto;
}

function compareRiskRows(a: RawInventoryRiskRow, b: RawInventoryRiskRow): number {
  const severityDiff = RISK_SEVERITY_RANK[a.severity] - RISK_SEVERITY_RANK[b.severity];
  if (severityDiff !== 0) return severityDiff;
  const typeDiff = RISK_TYPE_RANK[a.riskType] - RISK_TYPE_RANK[b.riskType];
  if (typeDiff !== 0) return typeDiff;
  if (a.daysToExpiry != null && b.daysToExpiry != null && a.daysToExpiry !== b.daysToExpiry) {
    return a.daysToExpiry - b.daysToExpiry;
  }
  if (a.daysSinceConsumption != null && b.daysSinceConsumption != null && a.daysSinceConsumption !== b.daysSinceConsumption) {
    return b.daysSinceConsumption - a.daysSinceConsumption;
  }
  return a.itemId.localeCompare(b.itemId);
}

router.get(
  '/inventory-analytics/risk',
  requireInventoryProScope('inventory.report.read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const scope = inventoryReadScope(req);
      const siteIds = scopeSiteIds(scope);
      // Gated fields are all-or-nothing across the included sites (see aggregateScope.ts).
      const canCost = scopeHasPermission(scope, 'inventory.cost.read');
      const canExpiry = scopeHasPermission(scope, 'inventory.expiry.read');

      const timezone = await scopeTimezone(scope, siteTimezoneForRisk);
      const now = new Date();
      const siteToday = siteLocalToday(now, timezone);

      const category = q(req, 'category');
      const activeOnly = q(req, 'activeOnly') === 'true';
      const riskTypeParam = q(req, 'riskType');
      const riskTypeFilter = isInventoryRiskType(riskTypeParam) ? riskTypeParam : undefined;
      const expiryWarningDays = parseWarningDays(q(req, 'expiryDays'), DEFAULT_EXPIRY_WARNING_DAYS);
      const deadStockWarningDays = parseWarningDays(q(req, 'deadStockDays'), DEFAULT_DEAD_STOCK_WARNING_DAYS);

      const parts: Array<{ siteId: string; data: InventoryRiskSourceData }> = await Promise.all(
        siteIds.map(async (siteId) => ({ siteId, data: await fetchInventoryRiskSourceData({ siteId, category, activeOnly }) })),
      );
      const siteByItem = new Map<string, string>();
      for (const p of parts) for (const i of p.data.items) siteByItem.set(i.id, p.siteId);
      const source = parts.length === 1 ? parts[0]!.data : mergeInventoryRiskSourceData(parts.map((p) => p.data));
      const rawRows = assembleInventoryRiskRows({
        ...source,
        siteToday,
        expiryWarningDays,
        deadStockWarningDays,
      });

      const summary = summariseInventoryRisks(rawRows, expiryWarningDays, deadStockWarningDays, canCost);

      const filteredRows = riskTypeFilter ? rawRows.filter((r) => r.riskType === riskTypeFilter) : rawRows;
      const risks = [...filteredRows]
        .sort(compareRiskRows)
        .map((row) => ({
          ...projectRiskRow(row, { canCost, canExpiry }),
          ...(scope.aggregate ? { siteId: siteByItem.get(row.itemId) ?? null } : {}),
        }));

      res.json({
        window: {
          ...(scope.aggregate ? { siteIds, aggregate: true } : { siteId: siteIds[0] }),
          timezone,
          generatedAt: now.toISOString(),
        },
        summary,
        risks,
      });
    } catch (err) {
      handleError(err, res, 'risk');
    }
  },
);

export default router;
