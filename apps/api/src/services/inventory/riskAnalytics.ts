// Ported from NoraMedi server/src/services/inventory/riskAnalytics.ts @35fe2b53 — clinicId→siteId, clinicToday→siteToday, timezone = Site.timezone ?? Organization.timezone.
/**
 * riskAnalytics.ts — EPIC-05-INV-RISK-001 unified inventory risk analytics.
 *
 * WHAT THIS ANSWERS
 * ------------------
 * "Which stock is at risk, and why?" — four risk types surfaced together:
 *
 *   EXPIRED         a batch whose expiryDate has already passed (site-local
 *                   "today"), with remaining quantity > 0.
 *   EXPIRING_SOON    a batch expiring within the configurable warning window
 *                   (default 60 days — batchService.ts's
 *                   DEFAULT_EXPIRY_WARNING_DAYS), not yet expired.
 *   UNKNOWN_EXPIRY   a LOT-tracked item's active batch with NO expiryDate at
 *                   all. LOT is the only trackingType whose receipt contract
 *                   REQUIRES an expiry date (batchService.ts's
 *                   assertLotDataForTrackingType) — QUANTITY never carries lot
 *                   data, and SERIALIZED requires a serial number but not an
 *                   expiry (many serialized items, e.g. implants, have none by
 *                   design). A LOT batch missing one is therefore a genuine
 *                   data-quality gap (pre-dates the validation, or was written
 *                   by a path that bypasses it — a migration import, an
 *                   opening-stock entry), not a normal state, and is reported
 *                   at INFO severity rather than a red flag.
 *   DEAD_STOCK       an item with positive currentStock and no genuine
 *                   clinical consumption recorded within the configurable
 *                   lookback window (default 180 days — this task's own
 *                   contract; the repo has no pre-existing one). See "DEAD
 *                   STOCK ANCHOR" below for the exact anchor-date rule.
 *
 * REUSE, NOT REBUILD (per this task's own investigation mandate)
 * ----------------------------------------------------------------
 * `isExpired` / `isExpiringSoon` / `DEFAULT_EXPIRY_WARNING_DAYS` are imported
 * verbatim from batchService.ts — this module never reimplements expiry math.
 * What counts as genuine clinical consumption is defined ONCE in
 * consumptionClassification.ts (`consumptionPredicateSql`, shared with the report,
 * ABC and the dashboard) — this module never redefines it.
 *
 * ── TRANSACTION SEMANTICS (dead-stock "did this item ever move for a
 *    genuine clinical reason" question) ─────────────────────────────────────
 * RESETS the dead-stock timer (counts as consumption):
 *   consumptionPredicateSql (treatment_use | usage | external_consumption | reservation_committed | kit rows |
 *   integration-authored non-wastage outs) — originally verified against
 *     custodyService.ts's consumeCustody() (~line 3586) and
 *     purchasing/treatmentStockDeduction call sites — the same set
 *     abcClassification.ts and consumptionCostReport.ts already treat as
 *     genuine clinical consumption.
 * Never resets it (excluded from the "did this move for real demand"
 * question) — verified directly against each writer, not the schema comment
 * (which is stale re: exact literals):
 *   type = 'in',  reason = 'purchase'                       (purchasing.ts ~514)
 *   type = 'in',  reason = 'purchase_invoice:<id>'           — never actually
 *     written to InventoryTransaction.reason; that string is the CUSTODY
 *     event's reason (purchasing.ts#recordPurchaseReceiptCustody), a
 *     different table entirely. The ledger row for the same receipt carries
 *     plain 'purchase' (purchasing.ts ~514).
 *   type = 'adjustment', reason = 'inventory_count'          (countService.ts ~804)
 *   type = 'out', reason = 'wastage'                          (custodyService.ts ~3785,
 *     the write-off/loss-approval path)
 *   type = 'out', reason = 'purchase_invoice_cancellation'   (purchasing.ts ~726,
 *     a reversal of a receipt, not demand)
 *   LOCATION_TRANSFER / stock_assignment / SPLIT_SOURCE / SPLIT_DEST /
 *     materializeSourceReason / materializeUnitReason         — all
 *     InventoryCustodyEvent (or ADJUSTMENT-typed custody-materialization)
 *     rows, never InventoryTransaction rows at all (confirmed against
 *     custodyService.ts's actual write sites). A query scoped to
 *     InventoryTransaction structurally never sees them — no special-casing
 *     needed, same reasoning abcClassification.ts's header already documents
 *     for LOCATION_TRANSFER.
 *
 * ── DEAD-STOCK ANCHOR DATE (this task's own judgment call — no pre-existing
 *    repo contract) ──────────────────────────────────────────────────────────
 * If the item has at least one genuine clinical-consumption transaction ever,
 * the anchor is the MOST RECENT one (MAX(createdAt) over the included reason
 * set) — "how long since this last actually left the site for a patient".
 * If it has NONE, the anchor is the EARLIEST InventoryTransaction of ANY type
 * for that item (MIN(createdAt), unfiltered) — in practice this is almost
 * always the original purchase receipt, but is left unfiltered by type/reason
 * deliberately: any ledger row at all is evidence the item has existed in the
 * site's stock since at least that instant, and the anchor's job is only to
 * answer "how long has this been sitting with no clinical use", not "how long
 * since it was purchased" specifically. If the item has genuinely ZERO
 * InventoryTransaction rows of any kind (opening stock set directly on the
 * item with no ledger entry), the anchor falls back to
 * `InventoryItem.createdAt`. In every case the item must additionally have
 * `currentStock > 0` — a depleted item is never dead stock regardless of how
 * old its last movement is.
 *
 * PERFORMANCE
 * -----------
 * Two bounded Prisma `groupBy` aggregates (one per aggregate function,
 * MAX(createdAt) and MIN(createdAt), each grouped by itemId) replace what
 * would otherwise be a single raw-SQL `CASE WHEN` aggregate — deliberately,
 * to avoid a new raw-SQL tenant-audit registry entry entirely (this task's
 * own instruction: prefer Prisma field-ref queries over raw SQL wherever
 * possible). Both are bounded by ITEM COUNT, not ledger row count, exactly
 * like abcClassification.ts's single raw aggregate. Neither carries an
 * itemId `IN (...)` list (which would grow with catalogue size and risk the
 * Postgres 65535 bound-parameter ceiling on a very large site) — each is
 * scoped by `siteId` alone, and rows for items the category/activeOnly
 * filter excluded are simply never looked up in the resulting Map. The batch
 * query is the same shape the already-shipped `GET /inventory/batches/expiring`
 * and `/expired` routes already run (routes/inventoryBatches.ts) — site-
 * scoped, `status != 'recalled'`, `quantity > 0` — backed by the pre-existing
 * `@@index([siteId, expiryDate, status])`.
 *
 * READ-ONLY: every function in this module is exhaustively read-only. It
 * never calls `.create`/`.update`/`.delete`/`.upsert` on any model — see
 * inventoryRiskAnalyticsDb.test.ts's read-only-invariant section for the
 * before/after row-snapshot proof.
 */

import { Prisma } from '@prisma/client';
import prisma from '../../db.js';
import { getSiteTimezone, getZonedDateTimeParts, localDateTimeToClinicDate } from './siteTimezone.js';
import { isExpired, isExpiringSoon, DEFAULT_EXPIRY_WARNING_DAYS } from './batchService.js';
import { consumptionPredicateSql } from './consumptionClassification.js';
import { SCALE, mulRound, subRound, sumExact } from '../../lib/decimalMath.js';
import { notFullyReversedSql } from './netConsumption.js';

export { DEFAULT_EXPIRY_WARNING_DAYS };

/** This task's own default dead-stock lookback — no pre-existing repo contract. */
export const DEFAULT_DEAD_STOCK_WARNING_DAYS = 180;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

// ── Timezone / site-local "today" boundary ────────────────────────────────

export async function siteTimezoneFor(siteId: string): Promise<string> {
  return getSiteTimezone(siteId);
}

/**
 * The UTC instant corresponding to site-local midnight on "today" (the
 * site-local calendar date `now` falls on). Passed as the `now` argument to
 * batchService.ts's `isExpired`/`isExpiringSoon` so an expiry decision is
 * anchored to the SITE's own calendar day, not to whatever hour it happens
 * to be in UTC (or on the server host) when the request runs — a batch
 * expiring "today" must read the same way at 00:05 UTC and at 23:55 UTC.
 * Same `getZonedDateTimeParts` + `localDateTimeToClinicDate` pair
 * inventoryDashboard.ts already uses for site-local month boundaries.
 */
export function siteLocalToday(now: Date, timeZone: string): Date {
  const parts = getZonedDateTimeParts(now, timeZone);
  const pad = (n: number) => String(n).padStart(2, '0');
  const dateStr = `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
  return localDateTimeToClinicDate(dateStr, '00:00', timeZone);
}

/** Whole-day difference, `to - from`, rounded (avoids DST/leap-second float noise). */
export function daysBetween(from: Date, to: Date): number {
  return Math.round((to.getTime() - from.getTime()) / MS_PER_DAY);
}

// ── Risk vocabulary ──────────────────────────────────────────────────────────

export const INVENTORY_RISK_TYPES = ['EXPIRED', 'EXPIRING_SOON', 'DEAD_STOCK', 'UNKNOWN_EXPIRY'] as const;
export type InventoryRiskType = (typeof INVENTORY_RISK_TYPES)[number];

export function isInventoryRiskType(value: unknown): value is InventoryRiskType {
  return typeof value === 'string' && (INVENTORY_RISK_TYPES as readonly string[]).includes(value);
}

/**
 * CRITICAL  — already happened (EXPIRED): the batch is unusable now.
 * WARNING   — will happen soon, or already looks abnormal (EXPIRING_SOON,
 *             DEAD_STOCK): worth a look, nothing is broken yet.
 * INFO      — a data-quality gap, not a stock-safety issue (UNKNOWN_EXPIRY):
 *             the batch itself may be perfectly fine; the record is incomplete.
 */
export type InventoryRiskSeverity = 'CRITICAL' | 'WARNING' | 'INFO';

const SEVERITY_BY_RISK_TYPE: Record<InventoryRiskType, InventoryRiskSeverity> = {
  EXPIRED: 'CRITICAL',
  EXPIRING_SOON: 'WARNING',
  DEAD_STOCK: 'WARNING',
  UNKNOWN_EXPIRY: 'INFO',
};

// ── Pure classification (no Prisma — exhaustively unit-testable) ───────────

export type ExpiryRiskBatchInput = {
  expiryDate: Date | null;
  quantity: number;
  status: string;
};

/**
 * Classifies ONE batch's expiry risk (or none). `null` covers both "not at
 * risk" (future expiry outside the window, or a QUANTITY/SERIALIZED item with
 * no expiry — legitimately not expiry-tracked) and "not eligible at all"
 * (recalled, or zero/negative remaining quantity — a depleted or recalled lot
 * is never a live risk regardless of its date).
 */
export function classifyBatchExpiryRisk(
  batch: ExpiryRiskBatchInput,
  item: { trackingType: string },
  siteToday: Date,
  expiryWarningDays: number,
): Extract<InventoryRiskType, 'EXPIRED' | 'EXPIRING_SOON' | 'UNKNOWN_EXPIRY'> | null {
  if (batch.status === 'recalled') return null;
  if (!(batch.quantity > 0)) return null;

  if (batch.expiryDate === null) {
    // Only LOT's receipt contract REQUIRES an expiry date
    // (batchService.ts#assertLotDataForTrackingType). QUANTITY never carries
    // lot data; SERIALIZED requires a serial number but not an expiry.
    return item.trackingType === 'LOT' ? 'UNKNOWN_EXPIRY' : null;
  }

  if (isExpired(batch, siteToday)) return 'EXPIRED';
  if (isExpiringSoon(batch, expiryWarningDays, siteToday)) return 'EXPIRING_SOON';
  return null;
}

export type DeadStockAnchorKind = 'CONSUMPTION' | 'NO_CONSUMPTION_EVER';

export type DeadStockClassification = {
  riskType: 'DEAD_STOCK';
  anchorKind: DeadStockAnchorKind;
  anchorAt: Date;
  daysSinceConsumption: number;
};

/**
 * Classifies one item's dead-stock risk (or none). See this file's header
 * ("DEAD-STOCK ANCHOR DATE") for the exact anchor-date rule.
 */
export function classifyDeadStockRisk(
  item: { currentStock: number },
  lastClinicalConsumptionAt: Date | null,
  earliestTransactionAt: Date | null,
  itemCreatedAt: Date,
  siteToday: Date,
  deadStockWarningDays: number,
): DeadStockClassification | null {
  if (!(item.currentStock > 0)) return null;

  const anchorKind: DeadStockAnchorKind = lastClinicalConsumptionAt !== null ? 'CONSUMPTION' : 'NO_CONSUMPTION_EVER';
  const anchorAt = lastClinicalConsumptionAt ?? earliestTransactionAt ?? itemCreatedAt;
  const daysSinceConsumption = daysBetween(anchorAt, siteToday);

  if (daysSinceConsumption < deadStockWarningDays) return null;

  return { riskType: 'DEAD_STOCK', anchorKind, anchorAt, daysSinceConsumption };
}

// ── Data access ──────────────────────────────────────────────────────────────

export type InventoryRiskItemRow = {
  id: string;
  name: string;
  category: string;
  trackingType: string;
  isActive: boolean;
  currentStock: number;
  unitCost: number | null;
  createdAt: Date;
};

export type InventoryRiskBatchRow = {
  id: string;
  itemId: string;
  lotNo: string | null;
  serialNo: string | null;
  expiryDate: Date | null;
  quantity: number;
  unitCost: number | null;
  status: string;
};

export type InventoryRiskSourceData = {
  items: InventoryRiskItemRow[];
  batches: InventoryRiskBatchRow[];
  lastConsumptionByItem: Map<string, Date>;
  earliestTransactionByItem: Map<string, Date>;
};

export type InventoryRiskSourceFilters = {
  siteId: string;
  category?: string;
  activeOnly?: boolean;
};

/**
 * Every eligible item in the site (optionally narrowed by category/
 * activeOnly), plus every non-recalled positive-quantity batch site-wide,
 * plus two site-wide `groupBy` aggregates over InventoryTransaction — never
 * an `itemId IN (...)` list (see this file's header, PERFORMANCE). Rows for
 * an item the category/activeOnly filter excluded are simply never looked up
 * by the caller — exactly abcClassification.ts's fetchAbcSourceRows pattern
 * (fetch items separately, left-join the aggregate in Node).
 */
export async function fetchInventoryRiskSourceData(filters: InventoryRiskSourceFilters): Promise<InventoryRiskSourceData> {
  const items = await prisma.inventoryItem.findMany({
    where: {
      siteId: filters.siteId,
      ...(filters.category ? { category: filters.category } : {}),
      ...(filters.activeOnly ? { isActive: true } : {}),
    },
    select: {
      id: true,
      name: true,
      category: true,
      trackingType: true,
      isActive: true,
      currentStock: true,
      unitCost: true,
      createdAt: true,
    },
  });

  if (items.length === 0) {
    return { items: [], batches: [], lastConsumptionByItem: new Map(), earliestTransactionByItem: new Map() };
  }

  const [batches, lastConsumptionRows, earliestTransactionRows] = await Promise.all([
    prisma.inventoryBatch.findMany({
      where: { siteId: filters.siteId, status: { not: 'recalled' }, quantity: { gt: 0 } },
      select: { id: true, itemId: true, lotNo: true, serialNo: true, expiryDate: true, quantity: true, unitCost: true, status: true },
    }),
    // Last consumption date ignores fully reversed originals (netConsumption.ts, decisions.md row 20):
    // a cancelled consumption is not evidence the item moved.
    prisma.$queryRaw<{ itemId: string; _max: { createdAt: Date | null } }[]>(Prisma.sql`
      SELECT t."itemId" AS "itemId", MAX(t."createdAt") AS "maxCreatedAt"
      FROM "InventoryTransaction" t
      WHERE t."siteId" = ${filters.siteId}
        AND ${consumptionPredicateSql('t')}
        AND ${notFullyReversedSql('t')}
      GROUP BY t."itemId"
    `).then((rows) => (rows as unknown as { itemId: string; maxCreatedAt: Date | null }[]).map((r) => ({ itemId: r.itemId, _max: { createdAt: r.maxCreatedAt } }))),
    prisma.inventoryTransaction.groupBy({
      by: ['itemId'],
      where: { siteId: filters.siteId },
      _min: { createdAt: true },
    }),
  ]);

  const lastConsumptionByItem = new Map(
    lastConsumptionRows
      .filter((r): r is typeof r & { _max: { createdAt: Date } } => r._max.createdAt !== null)
      .map((r) => [r.itemId, r._max.createdAt]),
  );
  const earliestTransactionByItem = new Map(
    earliestTransactionRows
      .filter((r): r is typeof r & { _min: { createdAt: Date } } => r._min.createdAt !== null)
      .map((r) => [r.itemId, r._min.createdAt]),
  );

  return { items, batches, lastConsumptionByItem, earliestTransactionByItem };
}

/**
 * NoraStock addition: merge per-site source data for a multi-site aggregate read. Item/batch ids are
 * globally unique (UUIDs) and every part was fetched with its own site predicate, so a plain union
 * is exact — no row can appear twice or cross a site boundary.
 */
export function mergeInventoryRiskSourceData(parts: InventoryRiskSourceData[]): InventoryRiskSourceData {
  return {
    items: parts.flatMap((p) => p.items),
    batches: parts.flatMap((p) => p.batches),
    lastConsumptionByItem: new Map(parts.flatMap((p) => [...p.lastConsumptionByItem])),
    earliestTransactionByItem: new Map(parts.flatMap((p) => [...p.earliestTransactionByItem])),
  };
}

// ── Assembly (pure — takes already-fetched data, no Prisma) ────────────────

export type RawInventoryRiskRow = {
  itemId: string;
  itemName: string;
  category: string;
  trackingType: string;
  isActive: boolean;
  currentStock: number;
  batchId?: string;
  lotNo?: string | null;
  serialNo?: string | null;
  expiryDate?: Date | null;
  daysToExpiry?: number | null;
  batchRemainingQty?: number;
  lastClinicalConsumptionAt?: Date | null;
  daysSinceConsumption?: number | null;
  riskType: InventoryRiskType;
  severity: InventoryRiskSeverity;
  /**
   * A plain-English, non-localized description for API consumers/audit
   * evidence. The frontend renders its OWN localized explanation from the
   * structured fields (riskType, daysToExpiry, daysSinceConsumption,
   * expiryDate) — it never displays this string — so this stays English-only
   * regardless of the caller's locale.
   */
  reason: string;
  /** quantity (batch) or currentStock (item) × the best available unit cost. Null when no cost is known — never guessed. */
  exposureValue: number | null;
  /**
   * INTERNAL ONLY — never projected onto the wire DTO (routes/inventoryAnalytics.ts's
   * `projectRiskRow` does not copy this field). The exact per-unit cost this
   * row's `exposureValue` was derived from (same precedence: batch.unitCost ??
   * item.unitCost for a batch-level row, item.unitCost for a DEAD_STOCK row),
   * kept alongside `exposureValue` so `summariseInventoryRisks` can recompute a
   * partial (remainder) exposure for an overlapping DEAD_STOCK row without
   * back-deriving it via division (`exposureValue / currentStock`), which would
   * risk floating-point drift. Null exactly when `exposureValue` is null.
   */
  unitCost: number | null;
};

export type AssembleInventoryRiskRowsInput = InventoryRiskSourceData & {
  siteToday: Date;
  expiryWarningDays: number;
  deadStockWarningDays: number;
};

export function assembleInventoryRiskRows(input: AssembleInventoryRiskRowsInput): RawInventoryRiskRow[] {
  const itemById = new Map(input.items.map((i) => [i.id, i]));
  const rows: RawInventoryRiskRow[] = [];

  for (const batch of input.batches) {
    const item = itemById.get(batch.itemId);
    if (!item) continue; // excluded by category/activeOnly, or belongs to no fetched item

    const riskType = classifyBatchExpiryRisk(batch, item, input.siteToday, input.expiryWarningDays);
    if (riskType === null) continue;

    const unitCost = batch.unitCost ?? item.unitCost ?? null;
    const exposureValue = unitCost !== null ? mulRound(batch.quantity, unitCost, SCALE.unitPrice) : null;

    if (riskType === 'UNKNOWN_EXPIRY') {
      rows.push({
        itemId: item.id,
        itemName: item.name,
        category: item.category,
        trackingType: item.trackingType,
        isActive: item.isActive,
        currentStock: item.currentStock,
        batchId: batch.id,
        lotNo: batch.lotNo,
        serialNo: batch.serialNo,
        expiryDate: null,
        daysToExpiry: null,
        batchRemainingQty: batch.quantity,
        riskType,
        severity: SEVERITY_BY_RISK_TYPE[riskType],
        reason: 'Lot-tracked batch has no recorded expiry date',
        exposureValue,
        unitCost,
      });
      continue;
    }

    const daysToExpiry = daysBetween(input.siteToday, batch.expiryDate as Date);
    rows.push({
      itemId: item.id,
      itemName: item.name,
      category: item.category,
      trackingType: item.trackingType,
      isActive: item.isActive,
      currentStock: item.currentStock,
      batchId: batch.id,
      lotNo: batch.lotNo,
      serialNo: batch.serialNo,
      expiryDate: batch.expiryDate,
      daysToExpiry,
      batchRemainingQty: batch.quantity,
      riskType,
      severity: SEVERITY_BY_RISK_TYPE[riskType],
      reason:
        riskType === 'EXPIRED'
          ? `Expired ${Math.abs(daysToExpiry)} day(s) ago`
          : `Expires in ${daysToExpiry} day(s)`,
      exposureValue,
      unitCost,
    });
  }

  for (const item of input.items) {
    const lastConsumption = input.lastConsumptionByItem.get(item.id) ?? null;
    const earliestTransaction = input.earliestTransactionByItem.get(item.id) ?? null;
    const dead = classifyDeadStockRisk(
      item,
      lastConsumption,
      earliestTransaction,
      item.createdAt,
      input.siteToday,
      input.deadStockWarningDays,
    );
    if (dead === null) continue;

    const unitCost = item.unitCost ?? null;
    const exposureValue = unitCost !== null ? mulRound(item.currentStock, unitCost, SCALE.unitPrice) : null;

    rows.push({
      itemId: item.id,
      itemName: item.name,
      category: item.category,
      trackingType: item.trackingType,
      isActive: item.isActive,
      currentStock: item.currentStock,
      lastClinicalConsumptionAt: dead.anchorKind === 'CONSUMPTION' ? dead.anchorAt : null,
      daysSinceConsumption: dead.daysSinceConsumption,
      riskType: 'DEAD_STOCK',
      severity: SEVERITY_BY_RISK_TYPE.DEAD_STOCK,
      reason:
        dead.anchorKind === 'CONSUMPTION'
          ? `No clinical consumption recorded in ${dead.daysSinceConsumption} day(s)`
          : `No clinical consumption ever recorded (in stock ${dead.daysSinceConsumption} day(s))`,
      exposureValue,
      unitCost,
    });
  }

  return rows;
}

// ── Summary fold ─────────────────────────────────────────────────────────────

export type InventoryRiskSummary = {
  expiredCount: number;
  expiringSoonCount: number;
  deadStockCount: number;
  unknownExpiryCount: number;
  expiryThresholdDays: number;
  deadStockThresholdDays: number;
  /**
   * UNIQUE underlying inventory exposure — never a naive sum of every row's
   * `exposureValue`. See "UNIQUE-EXPOSURE FOLD" below for why a naive sum is
   * wrong and what this computes instead. Present only when the caller holds
   * inventory.cost.read — see routes/inventoryAnalytics.ts.
   */
  exposureValue?: number;
  /**
   * Whether `exposureValue` reflects FULL cost coverage of every risk row
   * that contributed (or should have contributed) to it. False when at least
   * one at-risk batch or item with a non-zero unique contribution to the
   * risk set has no resolvable unit cost — in that case `exposureValue` is a
   * PARTIAL total (rows with unknown cost are silently excluded from the
   * sum, same as before this field existed) and callers must not present it
   * as complete. Gated identically to `exposureValue` (present only when the
   * caller holds inventory.cost.read) since it describes that field's
   * coverage and would otherwise leak that some cost data exists.
   */
  exposureValueComplete?: boolean;
};

/**
 * Summarises the FULL (pre-riskType-filter) row set, so `?riskType=` narrows
 * only the `risks` list, never the summary counts a caller uses to understand
 * the whole picture. Callers MUST NOT pass a riskType-filtered subset here —
 * routes/inventoryAnalytics.ts always calls this with `rawRows` (the full
 * assembled set), independent of the `?riskType=` query filter applied only
 * to the `risks` array it returns.
 *
 * ── UNIQUE-EXPOSURE FOLD (controller round-1 remediation) ───────────────────
 * One underlying stock population can legitimately generate MULTIPLE risk
 * rows — e.g. a batch is EXPIRED, and the same item is ALSO DEAD_STOCK (its
 * currentStock includes that same expired batch's units, plus possibly more).
 * Naively summing every row's `exposureValue` double-counts that overlap.
 *
 * Why the overlap can ONLY be batch-vs-item, never batch-vs-batch:
 * `classifyBatchExpiryRisk` returns at most ONE risk type per batch (EXPIRED
 * xor EXPIRING_SOON xor UNKNOWN_EXPIRY, never more than one), and
 * `assembleInventoryRiskRows` iterates each batch exactly once — so summing
 * every batch-level row's `exposureValue` is always correct on its own and
 * never overlaps another batch-level row.
 *
 * Why it's safe to net out the overlap against DEAD_STOCK specifically:
 * `inventoryBatchInvariantsDb.test.ts` proves and continuously enforces
 * `sum(InventoryBatch.quantity) === InventoryItem.currentStock` for
 * batch-tracked (LOT/SERIALIZED) items — a generic adjustment that would
 * desync this is REFUSED (400 INVENTORY_TRACKED_ITEM_REQUIRES_BATCH_MOVEMENT),
 * not silently allowed. QUANTITY-tracked items never have InventoryBatch rows
 * at all (this file's header, "REUSE, NOT REBUILD"), so a QUANTITY item's
 * DEAD_STOCK row can never overlap a batch-level row. Given that invariant,
 * for any item with a DEAD_STOCK row:
 *
 *   flaggedBatchQtyForItem = sum(batchRemainingQty) across every batch-level
 *                            risk row (EXPIRED/EXPIRING_SOON/UNKNOWN_EXPIRY)
 *                            already produced for that same itemId
 *   remainderQty           = max(0, item.currentStock - flaggedBatchQtyForItem)
 *   remainderExposure      = unitCost !== null ? remainderQty * unitCost : null
 *
 * Only `remainderExposure` (never the item's full currentStock exposure) is
 * folded into `summary.exposureValue` for that item's DEAD_STOCK row — the
 * flagged batches' units are the SAME physical units already counted via the
 * batch-level rows; only the uncounted remainder is DEAD_STOCK's unique
 * contribution. The `max(0, ...)` clamp means this can never subtract more
 * than currentStock, never go negative, and degrades gracefully (undercounts
 * rather than double-counts) even if the invariant were ever imperfect.
 *
 * For a QUANTITY item (no batches, flaggedBatchQtyForItem === 0), this
 * reduces to remainderQty === currentStock — unchanged behavior, full
 * exposure counted once.
 */
export function summariseInventoryRisks(
  rows: readonly RawInventoryRiskRow[],
  expiryWarningDays: number,
  deadStockWarningDays: number,
  includeExposureValue: boolean,
): InventoryRiskSummary {
  const summary: InventoryRiskSummary = {
    expiredCount: 0,
    expiringSoonCount: 0,
    deadStockCount: 0,
    unknownExpiryCount: 0,
    expiryThresholdDays: expiryWarningDays,
    deadStockThresholdDays: deadStockWarningDays,
  };

  // Counts are independent of exposure — always computed, regardless of
  // cost-read permission. Also collects, per item, the total quantity already
  // attributed to a batch-level risk row — the only input the DEAD_STOCK
  // remainder calc needs from batch-level rows.
  const flaggedBatchQtyByItem = new Map<string, number>();
  for (const row of rows) {
    if (row.riskType === 'EXPIRED') summary.expiredCount += 1;
    else if (row.riskType === 'EXPIRING_SOON') summary.expiringSoonCount += 1;
    else if (row.riskType === 'DEAD_STOCK') summary.deadStockCount += 1;
    else if (row.riskType === 'UNKNOWN_EXPIRY') summary.unknownExpiryCount += 1;

    if (row.riskType !== 'DEAD_STOCK') {
      const qty = row.batchRemainingQty ?? 0;
      flaggedBatchQtyByItem.set(row.itemId, (flaggedBatchQtyByItem.get(row.itemId) ?? 0) + qty);
    }
  }

  if (!includeExposureValue) return summary;

  summary.exposureValue = 0;
  summary.exposureValueComplete = true;

  for (const row of rows) {
    if (row.riskType !== 'DEAD_STOCK') {
      // Batch-level rows never overlap each other (see UNIQUE-EXPOSURE FOLD
      // above) — sum directly.
      if (row.exposureValue !== null) {
        summary.exposureValue = sumExact([summary.exposureValue, row.exposureValue], SCALE.unitPrice);
      } else {
        summary.exposureValueComplete = false;
      }
      continue;
    }

    const flaggedBatchQty = flaggedBatchQtyByItem.get(row.itemId) ?? 0;
    const remainderQty = Math.max(0, subRound(row.currentStock, flaggedBatchQty, SCALE.quantity));
    if (remainderQty === 0) continue; // fully covered by this item's batch-level row(s), already summed above

    if (row.unitCost !== null) {
      summary.exposureValue = sumExact([summary.exposureValue, mulRound(remainderQty, row.unitCost, SCALE.unitPrice)], SCALE.unitPrice);
    } else {
      summary.exposureValueComplete = false;
    }
  }

  return summary;
}
