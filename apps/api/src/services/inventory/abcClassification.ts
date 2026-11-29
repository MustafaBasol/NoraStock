// Ported from NoraMedi server/src/services/inventory/abcClassification.ts @35fe2b53 — clinicId→siteId, timezone = Site.timezone ?? Organization.timezone, runWithAuditedRawSql removed (raw aggregate stays pinned to siteId).
/**
 * abcClassification.ts — EPIC-05-INV-ABC-001 ABC (Pareto) inventory analytics.
 *
 * WHAT THIS ANSWERS
 * ------------------
 * "Which items actually matter operationally?" — ranked by how much real
 * clinical consumption VALUE they accounted for in a rolling window, split
 * into A (the ~80% that matters most), B (the next ~15%) and C (the residual
 * ~5%), with an explicit UNCLASSIFIED bucket for items no honest ranking can
 * place (no consumption, or consumption with no trustworthy cost).
 *
 * THIS MODULE IS READ-ONLY / ANALYTICS-ONLY. It never writes
 * InventoryTransaction, InventoryBatch, InventoryCustodyRecord or
 * InventoryItem.currentStock — see inventoryAbcClassificationDb.test.ts's
 * read-only-invariant section.
 *
 * ── METRIC CHOICE (contract §2/§11) ───────────────────────────────────────
 * Contribution metric = CONSUMPTION VALUE: sum(quantity * unitCost) over
 * genuine clinical-consumption OUT ledger rows in the window, per item.
 * Chosen over quantity/frequency (option B) or current inventory value alone
 * (option C) because it is the only one that answers "materiality" rather
 * than "how many units moved" — a box of gloves and an implant can have
 * identical usageQuantity and wildly different operational importance.
 *
 * COST SOURCE: `InventoryTransaction.unitCost`, the movement-time snapshot —
 * copied verbatim from services/inventory/consumptionCostReport.ts
 * (EPIC-05-AN-001)'s `CLINICAL_CONSUMPTION_REASONS` and cost-basis rule
 * rather than reinvented, so this module can never disagree with the
 * consumption report about what counts as consumption or what a line costs.
 * Deliberately NOT routes/inventoryDashboard.ts's `COALESCE(t.unitCost,
 * b.unitCost, i.unitCost, 0)` — that silently reprices an unpriced historical
 * line at TODAY's cost, which consumptionCostReport.ts's header documents as
 * the exact silent approximation this class of feature must not make. A line
 * with no cost snapshot contributes 0 to consumptionValue and is counted in
 * `unpricedQuantity` / `unpricedLines` instead — never guessed.
 *
 * ── TRANSACTION SEMANTICS (contract §10) ──────────────────────────────────
 * INCLUDED:  type = 'out' AND reason IN ('treatment_use', 'usage') — real
 *            clinical consumption, written by treatmentStockDeduction.ts,
 *            routes/treatmentCases.ts and custodyService.consumeCustody().
 * EXCLUDED:  type = 'in' (receipts, reason 'purchase') — stock arriving, not
 *              leaving.
 *            type = 'adjustment' (reason 'inventory_count', or a manual
 *              Düzeltme) — a stock CORRECTION, not demand.
 *            type = 'out', reason = 'wastage' — a write-off/loss, not a
 *              patient consuming material.
 *            type = 'out' with any other/absent reason (a manual movement
 *              recorded without a clinical reason) — not classified as
 *              consumption, same rule the AN-001 report already applies.
 *            LOCATION_TRANSFER, handover, return — these are
 *            InventoryCustodyEvent rows and structurally never reach
 *            InventoryTransaction at all, so no special-casing is needed:
 *            a location move that never wrote a ledger row cannot leak into
 *            a query that only reads the ledger.
 *
 * REVERSALS: usage is NET of reversals (netConsumption.ts, decisions.md row 20). A fully reversed
 *            original contributes nothing (not even to usageEventCount); a partially reversed one
 *            contributes its remainder at its own cost snapshot. The reversal is netted against the
 *            ORIGINAL's window, so ABC classes can change when a reversal removes volume.
 *
 * ── UNCLASSIFIED (contract §5) ────────────────────────────────────────────
 * An item lands in UNCLASSIFIED, never a fabricated A/B/C, when its
 * consumptionValue is 0 — which covers BOTH "no consumption in the window"
 * and "consumption exists but every line was unpriced". `usageQuantity` /
 * `usageEventCount` are still reported for it, so the caller can tell those
 * two cases apart instead of reading "no data" for both.
 *
 * ── TENANCY ────────────────────────────────────────────────────────────────
 * Every query is scoped by a `siteId` the caller obtained from
 * requireInventoryProPermission / requireInventoryProScope — never a
 * client-supplied value. The one raw-SQL aggregate below pins its own
 * `t."siteId"` predicate to that value; (no audited-raw-SQL registry in NoraStock).
 */

import { Prisma } from '@prisma/client';
import prisma from '../../db.js';
import { getSiteTimezone, localDateTimeToClinicDate } from './siteTimezone.js';
import { consumptionPredicateSql } from './consumptionClassification.js';
import { SCALE, mulRound, sumExact } from '../../lib/decimalMath.js';
import { netQuantitySql, notFullyReversedSql } from './netConsumption.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

// ── Window resolution ───────────────────────────────────────────────────

/** Default rolling analysis window when the caller supplies neither `from`/`to` nor `periodDays`. */
export const ABC_ANALYSIS_DEFAULT_WINDOW_DAYS = 365;

/** Hard cap on how wide a single request's window may be. */
export const ABC_ANALYSIS_MAX_WINDOW_DAYS = 400;

/** A/B cumulative-percentage cutoffs. C is everything above `B` up to 1. */
export const ABC_THRESHOLDS = Object.freeze({ A: 0.8, B: 0.95 });

export class AbcAnalysisRangeError extends Error {
  readonly code = 'INVENTORY_ABC_INVALID_RANGE';
  readonly statusCode = 400;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** 'YYYY-MM-DD' -> the next calendar day, as 'YYYY-MM-DD'. Local copy of consumptionCostReport.ts's private helper. */
function nextCalendarDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
}

/**
 * Resolve the analysis window. Three ways to ask, in this precedence:
 *   1. explicit `from`/`to` (site-local calendar days, `to` inclusive)
 *   2. `periodDays` ending "now" (clamped to [1, ABC_ANALYSIS_MAX_WINDOW_DAYS])
 *   3. the 365-day default
 * Mirrors resolveReportWindow() in consumptionCostReport.ts (same site-local
 * day-boundary convention) with this module's own default/max, which is why
 * it is not simply reused.
 */
export function resolveAbcAnalysisWindow(
  from: string | undefined,
  to: string | undefined,
  periodDays: string | undefined,
  timeZone: string,
  now: Date = new Date(),
): { from: Date; to: Date; days: number } {
  if (from !== undefined && !ISO_DATE.test(from)) {
    throw new AbcAnalysisRangeError('`from` must be a YYYY-MM-DD date');
  }
  if (to !== undefined && !ISO_DATE.test(to)) {
    throw new AbcAnalysisRangeError('`to` must be a YYYY-MM-DD date');
  }

  const end = to !== undefined
    ? localDateTimeToClinicDate(nextCalendarDay(to), '00:00', timeZone)
    : new Date(now.getTime());

  let start: Date;
  if (from !== undefined) {
    start = localDateTimeToClinicDate(from, '00:00', timeZone);
  } else {
    const rawDays = periodDays !== undefined ? Number(periodDays) : ABC_ANALYSIS_DEFAULT_WINDOW_DAYS;
    const days = Number.isFinite(rawDays) && rawDays > 0
      ? Math.min(Math.floor(rawDays), ABC_ANALYSIS_MAX_WINDOW_DAYS)
      : ABC_ANALYSIS_DEFAULT_WINDOW_DAYS;
    start = new Date(end.getTime() - days * MS_PER_DAY);
  }

  if (!(start.getTime() < end.getTime())) {
    throw new AbcAnalysisRangeError('`from` must be earlier than `to`');
  }
  if (end.getTime() - start.getTime() > ABC_ANALYSIS_MAX_WINDOW_DAYS * MS_PER_DAY) {
    throw new AbcAnalysisRangeError(`Analysis window may not exceed ${ABC_ANALYSIS_MAX_WINDOW_DAYS} days`);
  }

  return { from: start, to: end, days: Math.round((end.getTime() - start.getTime()) / MS_PER_DAY) };
}

export async function siteTimezoneFor(siteId: string): Promise<string> {
  return getSiteTimezone(siteId);
}

// ── Data access ──────────────────────────────────────────────────────────

export type AbcAnalysisFilters = {
  siteId: string;
  from: Date;
  to: Date;
  category?: string;
  activeOnly?: boolean;
};

/** How trustworthy an item's consumptionValue figure is. */
export type AbcUsageBasis = 'NO_USAGE' | 'FULLY_PRICED' | 'PARTIALLY_PRICED' | 'FULLY_UNPRICED';

export function resolveUsageBasis(usageQuantity: number, unpricedQuantity: number): AbcUsageBasis {
  if (usageQuantity <= 0) return 'NO_USAGE';
  if (unpricedQuantity <= 0) return 'FULLY_PRICED';
  if (unpricedQuantity >= usageQuantity) return 'FULLY_UNPRICED';
  return 'PARTIALLY_PRICED';
}

/** One item's raw inputs to classification, before ranking. */
export type AbcSourceRow = {
  itemId: string;
  itemName: string;
  category: string;
  trackingType: string;
  isActive: boolean;
  currentStock: number;
  /** Item's own current cost, for the current-value figure — NOT the historical cost basis. */
  currentUnitCost: number | null;
  usageQuantity: number;
  usageEventCount: number;
  /** sum(quantity * unitCost) over SNAPSHOT-priced clinical-consumption lines only. */
  consumptionValue: number;
  /** Consumption quantity that carried NO unitCost snapshot — never priced at today's cost instead. */
  unpricedQuantity: number;
  unpricedLines: number;
};

type AbcAggregateRow = {
  itemId: string;
  usageQuantity: number | null;
  usageEventCount: number | null;
  consumptionValue: number | null;
  unpricedQuantity: number | null;
  unpricedLines: number | null;
};

/**
 * Every item in the site (optionally narrowed by category/activeOnly), left
 * outer-joined in Node against ONE grouped aggregate query over the window —
 * not the whole transaction history. An item with zero matching transactions
 * simply has no entry in `byItem` and reports all-zero usage, which is what
 * makes a truly idle item distinguishable from one this query never looked at.
 */
export async function fetchAbcSourceRows(filters: AbcAnalysisFilters): Promise<AbcSourceRow[]> {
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
    },
  });
  if (items.length === 0) return [];

  const aggregates = await (prisma.$queryRaw<AbcAggregateRow[]>(Prisma.sql`
        SELECT t."itemId" AS "itemId",
               SUM(${netQuantitySql('t')})::float AS "usageQuantity",
               COUNT(*)::int AS "usageEventCount",
               SUM(CASE WHEN t."unitCost" IS NOT NULL THEN ${netQuantitySql('t')} * t."unitCost" ELSE 0 END)::float AS "consumptionValue",
               SUM(CASE WHEN t."unitCost" IS NULL THEN ${netQuantitySql('t')} ELSE 0 END)::float AS "unpricedQuantity",
               COUNT(*) FILTER (WHERE t."unitCost" IS NULL)::int AS "unpricedLines"
        FROM "InventoryTransaction" t
        WHERE t."siteId" = ${filters.siteId}
          AND ${consumptionPredicateSql('t')}
          AND t."createdAt" >= ${filters.from}
          AND t."createdAt" < ${filters.to}
          AND ${notFullyReversedSql('t')}
        GROUP BY t."itemId"
      `));

  const byItem = new Map(aggregates.map((row) => [row.itemId, row]));

  return items.map((item) => {
    const agg = byItem.get(item.id);
    return {
      itemId: item.id,
      itemName: item.name,
      category: item.category,
      trackingType: item.trackingType,
      isActive: item.isActive,
      currentStock: item.currentStock,
      currentUnitCost: item.unitCost ?? null,
      usageQuantity: agg?.usageQuantity ?? 0,
      usageEventCount: agg?.usageEventCount ?? 0,
      consumptionValue: agg?.consumptionValue ?? 0,
      unpricedQuantity: agg?.unpricedQuantity ?? 0,
      unpricedLines: agg?.unpricedLines ?? 0,
    };
  });
}

// ── Pure classification (no Prisma — exhaustively unit-testable) ─────────

export type AbcClass = 'A' | 'B' | 'C' | 'UNCLASSIFIED';

export type AbcClassificationResult = {
  itemId: string;
  contributionMetric: number;
  /** Share of the CLASSIFIABLE total (items with contributionMetric > 0). 0 for UNCLASSIFIED. */
  contributionPercentage: number;
  /** Running share of the classifiable total, in rank order. Null for UNCLASSIFIED — it is not on the curve. */
  cumulativePercentage: number | null;
  rank: number | null;
  abcClass: AbcClass;
};

/**
 * Rank by `contributionMetric` descending (itemId ascending tiebreak, for a
 * deterministic order independent of input order or DB row order), compute
 * the cumulative-percentage curve over items with a positive metric, and cut
 * it into A/B/C at ABC_THRESHOLDS.
 *
 * BOUNDARY RULE: an item's class is decided by the cumulative percentage
 * BEFORE it is added, not after — the standard Pareto convention (the item
 * that PUSHES the running total past 80% still belongs to A; it is what got
 * you there). Concretely: while the running total going into an item is
 * still < 80%, that item is A; while it is < 95%, B; otherwise C. This is
 * also why a single item responsible for 100% of all consumption value is
 * class A (the running total going into it is 0%), not C — classifying by
 * the cumulative percentage AFTER each item, the more naive reading of "first
 * 80%", would make that item's own 100% overshoot itself into C, which is
 * exactly backwards for the one item that matters most.
 *
 * TIE HANDLING (contract §4): equal-valued items are never split across a
 * class boundary. Consecutive rows sharing the exact same contributionMetric
 * are treated as one atomic group; the WHOLE group is decided by the
 * cumulative percentage going into the START of the group, so two items tied
 * at exactly the A/B cutoff land in the same class as each other — never one
 * A and one B by accident of insertion order.
 *
 * A contributionMetric of 0 (or non-finite) is never classifiable: such rows
 * come back UNCLASSIFIED with `cumulativePercentage: null`, never a
 * fabricated place on the curve.
 */
export function classifyAbc(rows: readonly { itemId: string; contributionMetric: number }[]): AbcClassificationResult[] {
  const classifiable = rows.filter((r) => Number.isFinite(r.contributionMetric) && r.contributionMetric > 0);
  const unclassifiable = rows.filter((r) => !(Number.isFinite(r.contributionMetric) && r.contributionMetric > 0));

  const total = sumExact(classifiable.map((r) => r.contributionMetric), SCALE.unitPrice);

  const sorted = [...classifiable].sort(
    (a, b) => b.contributionMetric - a.contributionMetric || a.itemId.localeCompare(b.itemId),
  );

  let running = 0;
  const withCumulative = sorted.map((r, i) => {
    running += r.contributionMetric;
    return {
      itemId: r.itemId,
      contributionMetric: r.contributionMetric,
      rank: i + 1,
      contributionPercentage: total > 0 ? r.contributionMetric / total : 0,
      cumulativePercentage: total > 0 ? running / total : 0,
    };
  });

  const results: AbcClassificationResult[] = [];
  let i = 0;
  while (i < withCumulative.length) {
    let j = i;
    while (j + 1 < withCumulative.length && withCumulative[j + 1].contributionMetric === withCumulative[i].contributionMetric) {
      j++;
    }
    // Cumulative percentage going INTO the group (0 for the very first group).
    const cumulativeBeforeGroup = i === 0 ? 0 : withCumulative[i - 1].cumulativePercentage;
    const abcClass: AbcClass =
      cumulativeBeforeGroup < ABC_THRESHOLDS.A ? 'A' : cumulativeBeforeGroup < ABC_THRESHOLDS.B ? 'B' : 'C';
    for (let k = i; k <= j; k++) {
      results.push({ ...withCumulative[k], abcClass });
    }
    i = j + 1;
  }

  for (const r of unclassifiable) {
    results.push({
      itemId: r.itemId,
      contributionMetric: Number.isFinite(r.contributionMetric) ? r.contributionMetric : 0,
      contributionPercentage: 0,
      cumulativePercentage: null,
      rank: null,
      abcClass: 'UNCLASSIFIED',
    });
  }

  return results;
}

// ── Summary fold ───────────────────────────────────────────────────────────

export type AbcClassBucket = {
  count: number;
  contributionValue: number;
  currentStock: number;
  currentValue: number;
};

export type AbcSummary = {
  totalItems: number;
  totalClassifiedItems: number;
  unclassifiedCount: number;
  byClass: Record<AbcClass, AbcClassBucket>;
};

function emptyBucket(): AbcClassBucket {
  return { count: 0, contributionValue: 0, currentStock: 0, currentValue: 0 };
}

export function summariseAbc(
  rows: readonly (AbcSourceRow & { abcClass: AbcClass; contributionMetric: number })[],
): AbcSummary {
  const byClass: Record<AbcClass, AbcClassBucket> = {
    A: emptyBucket(),
    B: emptyBucket(),
    C: emptyBucket(),
    UNCLASSIFIED: emptyBucket(),
  };

  for (const row of rows) {
    const bucket = byClass[row.abcClass];
    bucket.count += 1;
    bucket.contributionValue = sumExact([bucket.contributionValue, row.contributionMetric], SCALE.unitPrice);
    bucket.currentStock = sumExact([bucket.currentStock, row.currentStock], SCALE.quantity);
    bucket.currentValue = sumExact([bucket.currentValue, row.currentUnitCost != null ? mulRound(row.currentStock, row.currentUnitCost, SCALE.unitPrice) : 0], SCALE.unitPrice);
  }

  const unclassifiedCount = byClass.UNCLASSIFIED.count;
  return {
    totalItems: rows.length,
    totalClassifiedItems: rows.length - unclassifiedCount,
    unclassifiedCount,
    byClass,
  };
}

/** The wire/export row for one item — shared by GET /inventory-analytics/abc and its report export. */
export type AbcReportItem = {
  itemId: string;
  itemName: string;
  category: string;
  trackingType: string;
  isActive: boolean;
  contributionMetric: number;
  contributionPercentage: number;
  cumulativePercentage: number | null;
  rank: number | null;
  abcClass: AbcClass;
  usageQuantity: number;
  usageEventCount: number;
  usageBasis: AbcUsageBasis;
  unpricedQuantity: number;
  currentStock: number;
  currentValue: number | null;
};

/**
 * Classifies the source rows and shapes them into report items, sorted
 * A -> B -> C -> UNCLASSIFIED then contribution descending.
 *
 * Extracted verbatim from the route handler so the on-screen report and its
 * export are one code path (they cannot drift). ONLY a FULLY_PRICED item's
 * consumptionValue is a trustworthy ranking input — a PARTIALLY_PRICED item's
 * is the priced subset only, and ranking on it would corrupt every other
 * item's rank/cumulative%/boundary; ineligible rows get contributionMetric 0,
 * which classifyAbc routes to UNCLASSIFIED.
 */
export function assembleAbcReport(sourceRows: readonly AbcSourceRow[]): {
  items: AbcReportItem[];
  summary: AbcSummary;
} {
  const rowsWithBasis = sourceRows.map((row) => ({
    ...row,
    usageBasis: resolveUsageBasis(row.usageQuantity, row.unpricedQuantity),
  }));
  const classification = classifyAbc(
    rowsWithBasis.map((row) => ({
      itemId: row.itemId,
      contributionMetric: row.usageBasis === 'FULLY_PRICED' ? row.consumptionValue : 0,
    })),
  );
  const classByItem = new Map(classification.map((c) => [c.itemId, c]));

  const items: AbcReportItem[] = rowsWithBasis.map((row) => {
    const cls = classByItem.get(row.itemId)!;
    return {
      itemId: row.itemId,
      itemName: row.itemName,
      category: row.category,
      trackingType: row.trackingType,
      isActive: row.isActive,
      contributionMetric: cls.contributionMetric,
      contributionPercentage: cls.contributionPercentage,
      cumulativePercentage: cls.cumulativePercentage,
      rank: cls.rank,
      abcClass: cls.abcClass,
      usageQuantity: row.usageQuantity,
      usageEventCount: row.usageEventCount,
      usageBasis: row.usageBasis,
      unpricedQuantity: row.unpricedQuantity,
      currentStock: row.currentStock,
      currentValue: row.currentUnitCost != null ? mulRound(row.currentStock, row.currentUnitCost, SCALE.unitPrice) : null,
    };
  });

  const classOrder: Record<string, number> = { A: 0, B: 1, C: 2, UNCLASSIFIED: 3 };
  items.sort(
    (a, b) =>
      classOrder[a.abcClass] - classOrder[b.abcClass] ||
      b.contributionMetric - a.contributionMetric ||
      a.itemId.localeCompare(b.itemId),
  );

  const summary = summariseAbc(
    sourceRows.map((row) => ({
      ...row,
      abcClass: classByItem.get(row.itemId)!.abcClass,
      contributionMetric: classByItem.get(row.itemId)!.contributionMetric,
    })),
  );
  return { items, summary };
}
