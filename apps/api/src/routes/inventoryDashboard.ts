// Ported from NoraMedi server/src/routes/inventoryDashboard.ts @35fe2b53 — clinicId→siteId, requireInventoryProPermission/requireInventoryProScope (inventory.pro),
// timezone = Site.timezone ?? Organization.timezone, runWithAuditedRawSql removed (raw SQL stays pinned to siteId), optional ?scope=organization multi-site aggregate.
/**
 * inventoryDashboard.ts — EPIC-05-UX-001 "Stok ve Tedarik Pro" dashboard.
 *
 * ONE aggregated, permission-aware read endpoint (GET /inventory/dashboard)
 * instead of N+1 frontend calls. Every field a role's permission matrix does
 * not grant is returned as `null`, never merely hidden client-side — the
 * backend is the enforcement point (per EPIC-05 architecture rules).
 *
 * Reuses the EXISTING inventory permission matrix (permissions/inventoryPermissions.ts)
 * verbatim — no new permission is introduced and no role is widened. What a
 * role sees here is exactly what it already holds:
 *   - inventory.cost.read    -> totalInventoryValue, consumptionCostThisMonth,
 *                               and the cost series inside consumptionTrend /
 *                               topConsumedItems
 *   - inventory.expiry.read  -> expiringLotsCount, recalledOrQuarantinedCount
 *   - inventory.location.read -> activeCustodyCount
 *   - inventory.report.read  -> openSupplierPayable, supplierPurchasing chart
 *   - inventory.purchase.manage -> pendingPurchaseInvoicesCount
 * criticalStockItemCount and the quantity side of consumptionTrend /
 * topConsumedItems need only the route's baseline inventory.read /
 * inventory.movement.read, so WAREHOUSE_STAFF gets real operational signal
 * without any financial figure ever leaving the server.
 *
 * Treatment/service profitability is deliberately NOT computed here: it
 * already has a real, tested, permission-gated endpoint
 * (NoraMedi GET /treatment-costing/profitability) — that engine stays in NoraMedi
 * (it needs revenue); NoraStock only exposes cost data.
 */

import express, { Response } from 'express';
import { Prisma } from '@prisma/client';
import prisma from '../db.js';
import type { AuthRequest } from '../auth/types.js';
import { requireInventoryProPermission, inventoryContext } from '../middleware/inventoryAuth.js';
import { safeErrorFields } from '../utils/safeError.js';
import { isExpired, isExpiringSoon, DEFAULT_EXPIRY_WARNING_DAYS } from '../services/inventory/batchService.js';
import { getSiteTimezone, getOrganizationTimezone, getZonedDateTimeParts, localDateTimeToClinicDate } from '../services/inventory/siteTimezone.js';
import { requireInventoryProScope, inventoryReadScope, scopeSiteIds, scopeHasPermission } from '../services/inventory/aggregateScope.js';

const router = express.Router();

// EPIC-05-TREATMENT-MATERIALS-001 — reversal-aware consumption.
//
// REPORTING SEMANTICS: EFFECTIVE consumption (option A). A reversal of a
// treatment_use consumption never deletes the original 'out' row; it
// appends a compensating 'in' row (referenceType TREATMENT_MATERIAL_REVERSAL,
// referenceId = the original tx id). A reversed treatment_use was never
// consumed — stock came back — so the original is EXCLUDED from whichever
// period it was recorded in, and the reversal row itself is never counted
// (this file only sums type = 'out'). Trend, top items and the cost KPI all
// share this ONE predicate, so they cannot disagree. A reversal made in a
// later month therefore restates the earlier month.
//
// Only the canonical relationship offsets: an ORIGINAL with reason
// 'treatment_use', and an 'in' row of the SAME site and SAME item whose
// (referenceType, referenceId) points at it. Unrelated inbound stock, or an
// unrelated outbound row, never matches.
const REVERSED_TREATMENT_USE_EXCLUSION = Prisma.sql`NOT (
  t."reason" = 'treatment_use'
  AND EXISTS (
    SELECT 1 FROM "InventoryTransaction" rev
    WHERE rev."siteId" = t."siteId"
      AND rev."type" = 'in'
      AND rev."itemId" = t."itemId"
      AND rev."referenceType" = 'TREATMENT_MATERIAL_REVERSAL'
      AND rev."referenceId" = t.id
  )
)`;

const TREND_MONTHS = 6;
const TOP_ITEMS_LIMIT = 10;
const ATTENTION_LIST_LIMIT = 100;

// Site-local (not server-host, not implicit DB session) calendar-month
// arithmetic, built on the SAME zoned-date helpers appointments/reports
// already use — a "month index" is just year*12+(month-1)
// so neighbouring months never need special-cased rollover handling.
function siteMonthIndex(date: Date, timeZone: string): number {
  const { year, month } = getZonedDateTimeParts(date, timeZone);
  return year * 12 + (month - 1);
}

function siteMonthKey(monthIndex: number): string {
  const year = Math.floor(monthIndex / 12);
  const month = (monthIndex % 12) + 1;
  return `${year}-${String(month).padStart(2, '0')}`;
}

// The UTC instant corresponding to site-local midnight on the 1st of the
// given month — the correct boundary to compare createdAt/invoiceDate
// against (both are stored as UTC-equivalent TIMESTAMP(3) columns).
function siteMonthStart(monthIndex: number, timeZone: string): Date {
  const year = Math.floor(monthIndex / 12);
  const month = (monthIndex % 12) + 1;
  return localDateTimeToClinicDate(`${year}-${String(month).padStart(2, '0')}-01`, '00:00', timeZone);
}

// ── GET /api/inventory/dashboard ─────────────────────────────────────────────
// Single site by default; `?scope=organization` aggregates every site where the caller
// holds `inventory.read` (services/inventory/aggregateScope.ts). In aggregate mode a gated
// figure is returned only when the gating permission is held at EVERY included site.
router.get(
  '/inventory/dashboard',
  requireInventoryProScope('inventory.read'),
  async (req: AuthRequest, res: Response) => {
    const scope = inventoryReadScope(req);
    const siteIds = scopeSiteIds(scope);
    const siteIn = Prisma.sql`IN (${Prisma.join(siteIds)})`;
    const canCost = scopeHasPermission(scope, 'inventory.cost.read');
    const canExpiry = scopeHasPermission(scope, 'inventory.expiry.read');
    const canLocation = scopeHasPermission(scope, 'inventory.location.read');
    const canReport = scopeHasPermission(scope, 'inventory.report.read');
    const canPurchaseManage = scopeHasPermission(scope, 'inventory.purchase.manage');
    const canMovement = scopeHasPermission(scope, 'inventory.movement.read');

    try {
      const now = new Date();
      // Authoritative timezone: Site.timezone ?? Organization.timezone (aggregate: the organization's).
      // Never the server host's timezone.
      const timezone = scope.aggregate ? await getOrganizationTimezone(scope.organizationId) : await getSiteTimezone(siteIds[0]!);
      const nowMonthIndex = siteMonthIndex(now, timezone);
      const monthStart = siteMonthStart(nowMonthIndex, timezone);
      const trendStartMonthIndex = nowMonthIndex - (TREND_MONTHS - 1);
      const trendStart = siteMonthStart(trendStartMonthIndex, timezone);
      const expiryCutoff = new Date(now.getTime() + DEFAULT_EXPIRY_WARNING_DAYS * 24 * 60 * 60 * 1000);

      // ── Section A: KPI cards ────────────────────────────────────────────
      // Every statement below pins "siteId" to the permission-resolved site set, never a client-supplied value.
      const criticalStockItemCountPromise = prisma.$queryRaw<{ count: bigint }[]>(Prisma.sql`
        SELECT COUNT(*)::bigint AS count FROM "InventoryItem"
        WHERE "siteId" ${siteIn} AND "isActive" = true
          AND "minimumStock" > 0 AND "currentStock" <= "minimumStock"
      `);

      // Permission-gated: a caller without inventory.expiry.read must never
      // see this figure, and the count query itself must not even run for them.
      const expiringLotsCountPromise = canExpiry
        ? prisma.inventoryBatch.count({
            where: { siteId: { in: siteIds }, status: 'active', quantity: { gt: 0 }, expiryDate: { gte: now, lte: expiryCutoff } },
          })
        : null;

      const activeCustodyCountPromise = prisma.inventoryCustodyRecord.count({
        where: { siteId: { in: siteIds }, isActive: true },
      });

      const totalInventoryValuePromise = canCost
        ? prisma.$queryRaw<{ value: number | null }[]>(Prisma.sql`
            SELECT SUM("currentStock" * COALESCE("unitCost", 0))::float AS value FROM "InventoryItem"
            WHERE "siteId" ${siteIn} AND "isActive" = true
          `)
        : null;

      // Historical consumption cost must reflect the cost AT THE TIME of the
      // movement, not today's item/batch price — InventoryTransaction.unitCost
      // is the immutable snapshot taken by every writer and must win whenever
      // present. The batch/item COALESCE tail is an ESTIMATED fallback for
      // any legacy null row.
      const consumptionCostThisMonthPromise = canCost
        ? prisma.$queryRaw<{ cost: number | null }[]>(Prisma.sql`
            SELECT SUM(t."quantity" * COALESCE(t."unitCost", b."unitCost", i."unitCost", 0))::float AS cost
            FROM "InventoryTransaction" t
            JOIN "InventoryItem" i ON i.id = t."itemId"
            LEFT JOIN "InventoryBatch" b ON b.id = t."batchId"
            WHERE t."siteId" ${siteIn} AND t."type" = 'out' AND t."createdAt" >= ${monthStart}
              AND ${REVERSED_TREATMENT_USE_EXCLUSION}
          `)
        : null;

      const openSupplierPayablePromise = canReport
        ? prisma.supplierTransaction.groupBy({ by: ['type'], where: { siteId: { in: siteIds } }, _sum: { amount: true } })
        : null;

      // ── Section B: charts ────────────────────────────────────────────────
      // createdAt is stored as a UTC-equivalent TIMESTAMP(3) (no tz) — see
      // siteMonthStart() above — so the standard double AT TIME ZONE idiom
      // ("interpret the naive digits as UTC, then re-render in the site's
      // zone") is required to bucket by site-local month, not the implicit
      // UTC session default. Returning the bucket as pre-formatted text
      // (to_char) avoids re-introducing a host-timezone-dependent Date parse
      // on the way back out.
      const consumptionTrendPromise = prisma.$queryRaw<
        { month: string; quantity: number; treatment_use_quantity: number; cost: number | null }[]
      >(Prisma.sql`
        SELECT to_char(date_trunc('month', (t."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${timezone}), 'YYYY-MM') AS month,
               SUM(t."quantity")::float AS quantity,
               SUM(CASE WHEN t."reason" = 'treatment_use' THEN t."quantity" ELSE 0 END)::float AS treatment_use_quantity,
               SUM(t."quantity" * COALESCE(t."unitCost", b."unitCost", i."unitCost", 0))::float AS cost
        FROM "InventoryTransaction" t
        JOIN "InventoryItem" i ON i.id = t."itemId"
        LEFT JOIN "InventoryBatch" b ON b.id = t."batchId"
        WHERE t."siteId" ${siteIn} AND t."type" = 'out' AND t."createdAt" >= ${trendStart}
          AND ${REVERSED_TREATMENT_USE_EXCLUSION}
        GROUP BY 1 ORDER BY 1
      `);

      const topConsumedItemsPromise = prisma.$queryRaw<
        { itemId: string; name: string; quantity: number; cost: number | null }[]
      >(Prisma.sql`
        SELECT t."itemId" AS "itemId", i."name" AS name,
               SUM(t."quantity")::float AS quantity,
               SUM(t."quantity" * COALESCE(t."unitCost", b."unitCost", i."unitCost", 0))::float AS cost
        FROM "InventoryTransaction" t
        JOIN "InventoryItem" i ON i.id = t."itemId"
        LEFT JOIN "InventoryBatch" b ON b.id = t."batchId"
        WHERE t."siteId" ${siteIn} AND t."type" = 'out' AND t."createdAt" >= ${trendStart}
          AND ${REVERSED_TREATMENT_USE_EXCLUSION}
        GROUP BY t."itemId", i."name"
        ORDER BY quantity DESC
        LIMIT ${TOP_ITEMS_LIMIT}
      `);

      const supplierPurchasingPromise = canReport
        ? prisma.$queryRaw<{ month: string; count: bigint; total: number | null }[]>(Prisma.sql`
            SELECT to_char(date_trunc('month', ("invoiceDate" AT TIME ZONE 'UTC') AT TIME ZONE ${timezone}), 'YYYY-MM') AS month,
                   COUNT(*)::bigint AS count, SUM("total")::float AS total
            FROM "PurchaseInvoice"
            WHERE "siteId" ${siteIn} AND "status" = 'approved' AND "invoiceDate" >= ${trendStart}
            GROUP BY 1 ORDER BY 1
          `)
        : null;

      // ── Section C: action center counts ──────────────────────────────────
      const recalledOrQuarantinedCountPromise = canExpiry
        ? prisma.inventoryBatch.count({ where: { siteId: { in: siteIds }, status: { in: ['recalled', 'quarantined'] } } })
        : null;

      const pendingPurchaseInvoicesCountPromise = canPurchaseManage
        ? prisma.purchaseInvoice.count({ where: { siteId: { in: siteIds }, status: 'draft' } })
        : null;

      const [
        criticalStockRows,
        expiringLotsCount,
        activeCustodyCount,
        totalInventoryValueRows,
        consumptionCostThisMonthRows,
        openSupplierPayableRows,
        consumptionTrendRows,
        topConsumedItemsRows,
        supplierPurchasingRows,
        recalledOrQuarantinedCount,
        pendingPurchaseInvoicesCount,
      ] = await Promise.all([
        criticalStockItemCountPromise,
        expiringLotsCountPromise,
        activeCustodyCountPromise,
        totalInventoryValuePromise,
        consumptionCostThisMonthPromise,
        openSupplierPayablePromise,
        consumptionTrendPromise,
        topConsumedItemsPromise,
        supplierPurchasingPromise,
        recalledOrQuarantinedCountPromise,
        pendingPurchaseInvoicesCountPromise,
      ]);

      // Fill every month in the window, even ones with zero movement — a new
      // site (or a quiet month) must render a real zero point, not a gap.
      // Both sides of this join are site-local 'YYYY-MM' keys: the SQL rows
      // via to_char(... AT TIME ZONE timezone), the window labels via
      // siteMonthKey() — never the server host's calendar.
      const trendByMonth = new Map(consumptionTrendRows.map((r) => [r.month, r]));
      const consumptionTrend = Array.from({ length: TREND_MONTHS }, (_, i) => {
        const key = siteMonthKey(trendStartMonthIndex + i);
        const row = trendByMonth.get(key);
        return {
          month: key,
          quantity: canMovement ? Number(row?.quantity ?? 0) : null,
          treatmentUseQuantity: canMovement ? Number(row?.treatment_use_quantity ?? 0) : null,
          otherQuantity: canMovement ? Number(row?.quantity ?? 0) - Number(row?.treatment_use_quantity ?? 0) : null,
          cost: canCost ? Number(row?.cost ?? 0) : null,
        };
      });

      const purchasingByMonth = new Map((supplierPurchasingRows ?? []).map((r) => [r.month, r]));
      const supplierPurchasing = canReport
        ? Array.from({ length: TREND_MONTHS }, (_, i) => {
            const key = siteMonthKey(trendStartMonthIndex + i);
            const row = purchasingByMonth.get(key);
            return { month: key, invoiceCount: Number(row?.count ?? 0), total: Number(row?.total ?? 0) };
          })
        : null;

      const debitTotal = openSupplierPayableRows?.find((r) => r.type === 'debit')?._sum.amount ?? 0;
      const creditTotal = openSupplierPayableRows?.find((r) => r.type === 'credit')?._sum.amount ?? 0;

      res.json({
        kpis: {
          totalInventoryValue: canCost ? Number(totalInventoryValueRows?.[0]?.value ?? 0) : null,
          criticalStockItemCount: Number(criticalStockRows[0]?.count ?? 0n),
          expiringLotsWithin60Days: expiringLotsCount,
          openSupplierPayable: canReport ? debitTotal - creditTotal : null,
          consumptionCostThisMonth: canCost ? Number(consumptionCostThisMonthRows?.[0]?.cost ?? 0) : null,
          activeCustodyCount: canLocation ? activeCustodyCount : null,
        },
        charts: {
          consumptionTrend,
          topConsumedItems: topConsumedItemsRows.map((r) => ({
            itemId: r.itemId,
            name: r.name,
            quantity: canMovement ? Number(r.quantity) : null,
            cost: canCost ? Number(r.cost ?? 0) : null,
          })),
          supplierPurchasing,
          // Profitability is intentionally absent — see file header. The
          // frontend of the integrated product computes it (NoraMedi keeps treatment costing).
        },
        actionCenter: {
          criticalStockItemCount: Number(criticalStockRows[0]?.count ?? 0n),
          expiringLotsWithin60Days: expiringLotsCount,
          recalledOrQuarantinedCount,
          pendingPurchaseInvoicesCount,
          activeCustodyCount: canLocation ? activeCustodyCount : null,
        },
        generatedAt: now.toISOString(),
        windowMonths: TREND_MONTHS,
        expiryWindowDays: DEFAULT_EXPIRY_WARNING_DAYS,
      });
    } catch (err) {
      console.error('[inventoryDashboard] failed to compute dashboard:', safeErrorFields(err));
      res.status(500).json({ error: 'Failed to compute inventory dashboard' });
    }
  },
);

// ── GET /api/inventory/batches/attention ─────────────────────────────────────
// Backs the "Lot Alerts" action-center panels (expiring/recalled/quarantined)
// with the SAME permission gate as the sibling GET /inventory/batches/expiring
// and /expired routes (routes/inventoryBatches.ts) — this is that same read
// surface, just grouped into the three buckets the dashboard's action center
// links to, each capped so one site's noisy batch history can never make
// this call unbounded.
router.get(
  '/inventory/batches/attention',
  requireInventoryProPermission('inventory.expiry.read'),
  async (req: AuthRequest, res: Response) => {
    const { siteId } = inventoryContext(req);
    const now = new Date();
    const expiryCutoff = new Date(now.getTime() + DEFAULT_EXPIRY_WARNING_DAYS * 24 * 60 * 60 * 1000);

    try {
      const [expiringSoon, recalled, quarantined] = await Promise.all([
        prisma.inventoryBatch.findMany({
          where: { siteId, status: 'active', quantity: { gt: 0 }, expiryDate: { gte: now, lte: expiryCutoff } },
          include: { item: { select: { id: true, name: true, trackingType: true } } },
          orderBy: { expiryDate: 'asc' },
          take: ATTENTION_LIST_LIMIT,
        }),
        prisma.inventoryBatch.findMany({
          where: { siteId, status: 'recalled' },
          include: { item: { select: { id: true, name: true, trackingType: true } } },
          orderBy: { recalledAt: 'desc' },
          take: ATTENTION_LIST_LIMIT,
        }),
        prisma.inventoryBatch.findMany({
          where: { siteId, status: 'quarantined' },
          include: { item: { select: { id: true, name: true, trackingType: true } } },
          orderBy: { updatedAt: 'desc' },
          take: ATTENTION_LIST_LIMIT,
        }),
      ]);

      const withFlags = <T extends { expiryDate: Date | null }>(b: T) => ({
        ...b,
        isExpired: isExpired(b, now),
        isExpiringSoon: isExpiringSoon(b, DEFAULT_EXPIRY_WARNING_DAYS, now),
      });

      res.json({
        expiringSoon: {
          batches: expiringSoon.map(withFlags),
          truncated: expiringSoon.length === ATTENTION_LIST_LIMIT,
        },
        recalled: { batches: recalled.map(withFlags), truncated: recalled.length === ATTENTION_LIST_LIMIT },
        quarantined: { batches: quarantined.map(withFlags), truncated: quarantined.length === ATTENTION_LIST_LIMIT },
      });
    } catch (err) {
      console.error('[inventoryDashboard] failed to fetch batch attention lists:', safeErrorFields(err));
      res.status(500).json({ error: 'Failed to fetch batch attention lists' });
    }
  },
);

export default router;
