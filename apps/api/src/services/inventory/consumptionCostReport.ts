/**
 * consumptionCostReport.ts — EPIC-05-AN-001 consumption and cost traceability
 * (NoraStock port: practitioner / item / category / external-service / external-group axes).
 *
 * Ported from NoraMedi server/src/services/inventory/consumptionCostReport.ts @35fe2b53.
 * NoraStock adaptations (everything else — cost semantics, windows, trend, aggregation — is verbatim):
 *   - clinicId → siteId; timezone = Site.timezone ?? Organization.timezone (siteTimezone.ts).
 *   - NO PATIENT AXIS (data minimisation). NoraStock never stores patient identity: the patient
 *     grouping, patient-name hydration and the NoraMedi-table clinical-reference sanitisers are gone.
 *     The former procedure axis is now the opaque EXTERNAL SERVICE axis (externalRefType /
 *     externalServiceRef). The former patient axis is replaced by grouping on the opaque
 *     `externalGroupRef` — available ONLY to a caller for whom mayViewSubjectLinkage(role) is true.
 *     Subject-linked selectors/fields (externalGroupRef, externalRefId, externalVisitRef) are
 *     SELECTED only when permitted (never selected-then-stripped), exactly like patient identity was.
 *     `subjectRef` (the opaque pseudonymous custody subject) is never selected or emitted here.
 *   - TREATMENT_CASE_PRACTITIONER attribution is removed (NoraStock has no treatment case); the chain
 *     is CUSTODY_PRACTITIONER → INVENTORY_ACTOR → UNATTRIBUTED.
 *   - Consumption reasons also include the integration default 'external_consumption'.
 *   - User display name is User.name (single column).
 *
 * ── WHAT THIS ANSWERS THAT NOTHING ELSE DOES ─────────────────────────────
 * The dashboard aggregates consumption cost by MONTH and by ITEM. This module is the
 * "which practitioner / item / category / external service did this material and this money go to"
 * axis, and only that axis.
 *
 * NET OF REVERSALS (decisions.md row 20): every line is the NET of its original ledger row — a
 * compensating reversal (`reversesTransactionId`) is netted against the ORIGINAL's period; fully
 * reversed originals are not reported, partial ones carry the remainder. See netConsumption.ts.
 *
 * SOURCE OF TRUTH: `InventoryTransaction` rows with `type = 'out'` — the value-movement ledger every
 * consume path writes to, in the same transaction as the stock decrement. The custody layer's own
 * `InventoryCustodyEvent` is joined in as the SECONDARY source for the physical custodian at consume
 * time and the opaque visit reference, via the `referenceType = 'CUSTODY_EVENT'` / `referenceId` pair
 * that consumeCustody writes. It is never a second stock ledger.
 *
 * ── COST SEMANTICS (the gate this whole module hangs on) ─────────────────
 * Historical cost is NEVER recomputed from today's item or batch price. The only accepted figure is
 * `InventoryTransaction.unitCost`, the immutable movement-time snapshot. A row without a snapshot is
 * reported AS unpriced: it contributes 0 to totalCost and is counted in `costBasis.unpricedLines` /
 * `unpricedQuantity`, with `complete: false`. A caller therefore always knows whether the money figure
 * it is holding covers all of the quantity figure next to it.
 *
 * ── PRACTITIONER SEMANTICS ────────────────────────────────────────────────
 * `InventoryTransaction.performedById` is the INVENTORY ACTOR — whoever recorded the movement. It is
 * NOT, and must not be assumed to be, the practitioner who used the material. attributePractitioner()
 * therefore resolves a precedence chain and LABELS the answer with where it came from:
 *   1. CUSTODY_PRACTITIONER — the custody event's `fromCustodianUserId` when the parcel was consumed
 *      straight out of PRACTITIONER custody. The strongest link there is.
 *   2. INVENTORY_ACTOR — `performedById`, used only as a last resort and always flagged.
 *   3. UNATTRIBUTED — nothing usable (defensive completeness).
 * Every aggregate carries an `attributionQuality` breakdown of those labels.
 *
 * ── TENANCY / PRIVACY ─────────────────────────────────────────────────────
 * Every query here is scoped by an explicit `siteId` that the caller must have obtained from
 * `requireInventoryProPermission` (never a client-supplied value). No raw SQL.
 */

import prisma from '../../db.js';
import { computeNetConsumption, fetchReversedQuantities } from './netConsumption.js';
import { baseQuantity, consumptionWhere } from './consumptionClassification.js';
import { getSiteTimezone, localDateTimeToClinicDate, getZonedDateTimeParts } from './siteTimezone.js';
import { SCALE, mulRound, sumExact } from '../../lib/decimalMath.js';

// ── Constants ────────────────────────────────────────────────────────────

/** Hard cap on the ledger rows one report request may pull. */
export const CONSUMPTION_REPORT_ROW_LIMIT = 5000;

/** Longest window a single request may span, in days. */
export const CONSUMPTION_REPORT_MAX_WINDOW_DAYS = 366;

/** Window used when the caller supplies neither `from` nor `to`. */
export const CONSUMPTION_REPORT_DEFAULT_WINDOW_DAYS = 30;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * The `reason` values on an OUT transaction that represent a real consumption
 * (custody consume, manual usage, and the integration default 'external_consumption').
 * Everything else on the OUT side (wastage, a write-off, a manual adjustment) is stock leaving the
 * site WITHOUT a consuming subject, and must never be attributed to one.
 */
export { CLINICAL_CONSUMPTION_REASONS } from './consumptionClassification.js';

// ── Types ────────────────────────────────────────────────────────────────

export type PractitionerAttributionSource =
  | 'CUSTODY_PRACTITIONER'
  | 'INVENTORY_ACTOR'
  | 'UNATTRIBUTED';

export type ConsumptionCostBasis = 'SNAPSHOT' | 'UNPRICED';

/** The flat, already-joined shape one OUT ledger row reduces to. */
export type ConsumptionLine = {
  transactionId: string;
  occurredAt: Date;
  /** NET quantity: original minus its reversals (netConsumption.ts). Never negative; fully reversed lines are not reported. */
  quantity: number;
  /** The original ledger quantity and the part of it reversed (partial reversals leave `quantity` > 0). */
  grossQuantity: number;
  reversedQuantity: number;
  reason: string | null;

  itemId: string;
  itemName: string;
  itemUnit: string;
  itemCategory: string;

  batchId: string | null;
  lotNo: string | null;
  serialNo: string | null;
  expiryDate: Date | null;

  /**
   * Opaque external context (NoraStock never stores patient identity). `externalRefType` and
   * `externalServiceRef` are catalogue-level and open to every report reader; `externalRefId`,
   * `externalGroupRef` and `externalVisitRef` identify one subject's visit/case and are null
   * whenever the caller may not view subject linkage.
   */
  externalRefType: string | null;
  externalRefId: string | null;
  externalGroupRef: string | null;
  externalServiceRef: string | null;
  externalVisitRef: string | null;

  practitionerId: string | null;
  practitionerName: string | null;
  attributionSource: PractitionerAttributionSource;

  /** The inventory actor, always present. Distinct from practitionerId. */
  actorUserId: string;
  actorName: string | null;

  /** Movement-time snapshot. Null means genuinely unpriced — never guessed. */
  unitCost: number | null;
  costBasis: ConsumptionCostBasis;
  /** NET quantity * unitCost, or null when unpriced. */
  lineCost: number | null;
};

export type CostBasisSummary = {
  snapshotLines: number;
  unpricedLines: number;
  /** Quantity sitting on unpriced lines — the part totalCost does NOT cover. */
  unpricedQuantity: number;
  /** True only when every line in the bucket carried a cost snapshot. */
  complete: boolean;
};

export type AttributionQuality = Record<PractitionerAttributionSource, number>;

export type ConsumptionGroup = {
  key: string;
  label: string | null;
  quantity: number;
  /** Null when the caller lacks inventory.cost.read. */
  totalCost: number | null;
  lineCount: number;
  itemCount: number;
  costBasis: CostBasisSummary;
  attributionQuality: AttributionQuality;
};

export type ConsumptionReportFilters = {
  siteId: string;
  from: Date;
  to: Date;
  practitionerId?: string;
  itemId?: string;
  batchId?: string;
  /** Opaque external service/catalogue key (open to every report reader). */
  externalServiceRef?: string;
  /** Subject-linked selectors — refused for a caller without mayViewSubjectLinkage (see route). */
  externalGroupRef?: string;
  externalRefType?: string;
  externalRefId?: string;
};

// ── Pure helpers (exhaustively unit-testable, no Prisma) ─────────────────

/**
 * Movement-time cost basis for one ledger row. The ONLY accepted source is
 * the row's own `unitCost` snapshot; a missing snapshot is reported, never
 * substituted. `Number.isFinite` rather than `!= null` so a NaN that ever
 * reached the column cannot silently become a money figure.
 */
export function resolveCostBasis(row: { quantity: number; unitCost: number | null }): {
  costBasis: ConsumptionCostBasis;
  lineCost: number | null;
} {
  if (row.unitCost === null || row.unitCost === undefined || !Number.isFinite(row.unitCost)) {
    return { costBasis: 'UNPRICED', lineCost: null };
  }
  return { costBasis: 'SNAPSHOT', lineCost: mulRound(row.quantity, row.unitCost, SCALE.unitPrice) };
}

/**
 * Resolve WHO this consumption is attributed to, and say how confident that
 * is. See the precedence chain in this file's header — the label is part of
 * the answer, not decoration.
 */
export function attributePractitioner(input: {
  /** Custody event custodian at CONSUME time, when the parcel came from a practitioner. */
  custodyFromLocation?: string | null;
  custodyFromCustodianUserId?: string | null;
  /** InventoryTransaction.performedById — the inventory actor, non-null. */
  performedById?: string | null;
}): { practitionerId: string | null; source: PractitionerAttributionSource } {
  if (input.custodyFromLocation === 'PRACTITIONER' && input.custodyFromCustodianUserId) {
    return { practitionerId: input.custodyFromCustodianUserId, source: 'CUSTODY_PRACTITIONER' };
  }
  if (input.performedById) {
    return { practitionerId: input.performedById, source: 'INVENTORY_ACTOR' };
  }
  return { practitionerId: null, source: 'UNATTRIBUTED' };
}

function emptyAttributionQuality(): AttributionQuality {
  return {
    CUSTODY_PRACTITIONER: 0,
    INVENTORY_ACTOR: 0,
    UNATTRIBUTED: 0,
  };
}

/**
 * Fold lines into buckets. `canReadCost` decides whether a money figure
 * leaves this function at all — a caller without `inventory.cost.read` gets
 * `totalCost: null`, not a zero that looks like a real total.
 *
 * Sorted by quantity desc then key, so the ordering is deterministic for a
 * caller that cannot see cost (ties on quantity would otherwise reorder
 * between requests).
 */
export function aggregateConsumption(
  lines: ConsumptionLine[],
  keyOf: (line: ConsumptionLine) => { key: string; label: string | null },
  canReadCost: boolean,
): ConsumptionGroup[] {
  const buckets = new Map<
    string,
    { label: string | null; quantity: number; cost: number; lineCount: number; items: Set<string>; basis: CostBasisSummary; attribution: AttributionQuality }
  >();

  for (const line of lines) {
    const { key, label } = keyOf(line);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        label,
        quantity: 0,
        cost: 0,
        lineCount: 0,
        items: new Set<string>(),
        basis: { snapshotLines: 0, unpricedLines: 0, unpricedQuantity: 0, complete: true },
        attribution: emptyAttributionQuality(),
      };
      buckets.set(key, bucket);
    }
    // A later line may carry a label where an earlier one had none (e.g. a
    // permitted label appearing only on the rows that have one).
    if (bucket.label === null && label !== null) bucket.label = label;

    bucket.quantity = sumExact([bucket.quantity, line.quantity], SCALE.quantity);
    bucket.lineCount += 1;
    bucket.items.add(line.itemId);
    bucket.attribution[line.attributionSource] += 1;

    if (line.costBasis === 'SNAPSHOT' && line.lineCost !== null) {
      bucket.cost = sumExact([bucket.cost, line.lineCost], SCALE.unitPrice);
      bucket.basis.snapshotLines += 1;
    } else {
      bucket.basis.unpricedLines += 1;
      bucket.basis.unpricedQuantity += line.quantity;
      bucket.basis.complete = false;
    }
  }

  return Array.from(buckets.entries())
    .map(([key, b]) => ({
      key,
      label: b.label,
      quantity: b.quantity,
      totalCost: canReadCost ? b.cost : null,
      lineCount: b.lineCount,
      itemCount: b.items.size,
      costBasis: b.basis,
      attributionQuality: b.attribution,
    }))
    .sort((a, b) => (b.quantity - a.quantity) || a.key.localeCompare(b.key));
}

/**
 * Strip every field the caller is not entitled to, at the projection edge.
 * Cost fields are nulled for a caller without `inventory.cost.read`; subject-linked
 * external references are nulled for a caller that fails `mayViewSubjectLinkage`.
 *
 * The database query already avoids SELECTing those references in that second
 * case; this is the belt-and-braces second pass so a future change to the
 * query cannot leak through the projection.
 */
export function projectLine(
  line: ConsumptionLine,
  opts: { canReadCost: boolean; canViewPatient: boolean },
): ConsumptionLine {
  return {
    ...line,
    externalRefId: opts.canViewPatient ? line.externalRefId : null,
    externalGroupRef: opts.canViewPatient ? line.externalGroupRef : null,
    externalVisitRef: opts.canViewPatient ? line.externalVisitRef : null,
    unitCost: opts.canReadCost ? line.unitCost : null,
    lineCost: opts.canReadCost ? line.lineCost : null,
  };
}

// ── Date-window resolution ───────────────────────────────────────────────

export class ConsumptionReportRangeError extends Error {
  readonly code = 'INVENTORY_REPORT_INVALID_RANGE';
  readonly statusCode = 400;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Turn the caller's `from`/`to` calendar days into the UTC instants that
 * bound them IN THE SITE'S TIMEZONE — the same convention
 * routes/inventoryDashboard.ts uses for its month buckets, so a report and
 * the dashboard never disagree about which day a movement fell on. `to` is
 * inclusive of the whole day (exclusive upper bound = next day 00:00).
 */
export function resolveReportWindow(
  from: string | undefined,
  to: string | undefined,
  timeZone: string,
  now: Date = new Date(),
): { from: Date; to: Date } {
  if (from !== undefined && !ISO_DATE.test(from)) {
    throw new ConsumptionReportRangeError('`from` must be a YYYY-MM-DD date');
  }
  if (to !== undefined && !ISO_DATE.test(to)) {
    throw new ConsumptionReportRangeError('`to` must be a YYYY-MM-DD date');
  }

  const end = to !== undefined
    // Exclusive upper bound: site-local midnight at the START of the day
    // AFTER `to`. Computed on the calendar string, not by adding 24h to an
    // instant, so a DST transition inside the window cannot clip an hour.
    ? localDateTimeToClinicDate(nextCalendarDay(to), '00:00', timeZone)
    : new Date(now.getTime());

  const start = from !== undefined
    ? localDateTimeToClinicDate(from, '00:00', timeZone)
    : new Date(end.getTime() - CONSUMPTION_REPORT_DEFAULT_WINDOW_DAYS * MS_PER_DAY);

  if (!(start.getTime() < end.getTime())) {
    throw new ConsumptionReportRangeError('`from` must be earlier than `to`');
  }
  if (end.getTime() - start.getTime() > CONSUMPTION_REPORT_MAX_WINDOW_DAYS * MS_PER_DAY) {
    throw new ConsumptionReportRangeError(
      `Report window may not exceed ${CONSUMPTION_REPORT_MAX_WINDOW_DAYS} days`,
    );
  }
  return { from: start, to: end };
}

/** 'YYYY-MM-DD' -> the next calendar day, as 'YYYY-MM-DD'. */
export function nextCalendarDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  // Date.UTC normalizes month/day overflow, so 2026-12-31 -> 2027-01-01 and
  // 2028-02-28 -> 2028-02-29 need no special-casing.
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
}

export async function siteTimezone(siteId: string): Promise<string> {
  return getSiteTimezone(siteId);
}

// ── Data access ──────────────────────────────────────────────────────────

/**
 * Pull the OUT ledger rows for the window and flatten them into
 * ConsumptionLines, resolving cost basis and practitioner attribution.
 *
 * `canViewPatient` (= mayViewSubjectLinkage(role)) is threaded all the way down into the SELECT:
 * when it is false the query never asks Postgres for a subject-linked external reference.
 * Same rule custodyService.locateParcel() documents ("Do not select-then-strip").
 *
 * The `practitionerId` filter is applied AFTER attribution rather than in
 * the WHERE clause, because the attributed practitioner is a derived value
 * (two different columns can supply it) — there is no single column to
 * filter on, and pushing `performedById = X` into SQL would silently answer
 * a different question than the report's own practitioner axis.
 */
export async function fetchConsumptionLines(
  filters: ConsumptionReportFilters,
  opts: { canViewPatient: boolean; limit?: number },
): Promise<{ lines: ConsumptionLine[]; truncated: boolean }> {
  const limit = Math.min(opts.limit ?? CONSUMPTION_REPORT_ROW_LIMIT, CONSUMPTION_REPORT_ROW_LIMIT);

  const transactions = await prisma.inventoryTransaction.findMany({
    where: {
      // Tenant scope. `siteId` is always the value requireInventoryProPermission
      // resolved — never a client-supplied one (see routes/…ConsumptionReports).
      siteId: filters.siteId,
      // THE shared predicate (consumptionClassification.ts): owns `type: 'out'` and the reason/kit/integration OR.
      ...consumptionWhere(),
      createdAt: { gte: filters.from, lt: filters.to },
      ...(filters.itemId ? { itemId: filters.itemId } : {}),
      ...(filters.batchId ? { batchId: filters.batchId } : {}),
      ...(filters.externalServiceRef ? { externalServiceRef: filters.externalServiceRef } : {}),
      ...(filters.externalRefType ? { externalRefType: filters.externalRefType } : {}),
      ...(filters.externalGroupRef ? { externalGroupRef: filters.externalGroupRef } : {}),
      ...(filters.externalRefId ? { externalRefId: filters.externalRefId } : {}),
    },
    orderBy: { createdAt: 'desc' },
    take: limit + 1,
    select: {
      id: true,
      createdAt: true,
      quantity: true,
      quantityInBaseUnit: true,
      unitCost: true,
      reason: true,
      performedById: true,
      referenceType: true,
      referenceId: true,
      externalRefType: true,
      externalServiceRef: true,
      // Subject-linked references: SELECTED ONLY WHEN PERMITTED.
      ...(opts.canViewPatient ? ({ externalRefId: true, externalGroupRef: true } as const) : {}),
      item: { select: { id: true, name: true, unit: true, category: true } },
      batch: { select: { id: true, lotNo: true, serialNo: true, expiryDate: true } },
      performedBy: { select: { id: true, name: true } },
    },
  });

  const truncated = transactions.length > limit;
  const rows = truncated ? transactions.slice(0, limit) : transactions;

  // ── Secondary source: the custody event behind a custody-driven consume.
  // Supplies the physical custodian (attribution #1) and, when permitted,
  // the opaque visit/group references the parcel was consumed against.
  const custodyEventIds = rows
    .filter((t) => t.referenceType === 'CUSTODY_EVENT' && t.referenceId)
    .map((t) => t.referenceId as string);

  const custodyEvents = custodyEventIds.length
    ? await prisma.inventoryCustodyEvent.findMany({
        where: { id: { in: custodyEventIds }, siteId: filters.siteId },
        select: {
          id: true,
          fromLocation: true,
          fromCustodianUserId: true,
          fromCustodian: { select: { id: true, name: true } },
          externalRefType: true,
          ...(opts.canViewPatient
            ? ({ externalRefId: true, externalGroupRef: true, externalVisitRef: true } as const)
            : {}),
        },
      })
    : [];
  const custodyById = new Map(custodyEvents.map((e) => [e.id, e]));

  // NET consumption: reversals netted against the ORIGINAL row (and therefore its period).
  const reversedByOriginal = await fetchReversedQuantities(filters.siteId, rows.map((t) => t.id));
  const netRows = rows
    .map((t) => ({ t, net: computeNetConsumption({ quantity: baseQuantity(t), unitCost: t.unitCost }, reversedByOriginal.get(t.id) ?? []) }))
    .filter(({ net }) => net.netQuantity > 0);

  const lines: ConsumptionLine[] = netRows.map(({ t, net }) => {
    const custody = t.referenceType === 'CUSTODY_EVENT' && t.referenceId
      ? custodyById.get(t.referenceId)
      : undefined;

    const attribution = attributePractitioner({
      custodyFromLocation: custody?.fromLocation ?? null,
      custodyFromCustodianUserId: custody?.fromCustodianUserId ?? null,
      performedById: t.performedById,
    });

    const { costBasis, lineCost } = resolveCostBasis({ quantity: net.netQuantity, unitCost: t.unitCost });

    const txLinked = t as { externalRefId?: string | null; externalGroupRef?: string | null };
    const custodyLinked = custody as
      | { externalRefId?: string | null; externalGroupRef?: string | null; externalVisitRef?: string | null }
      | undefined;

    return {
      transactionId: t.id,
      occurredAt: t.createdAt,
      quantity: net.netQuantity,
      grossQuantity: net.grossQuantity,
      reversedQuantity: net.reversedQuantity,
      reason: t.reason,
      itemId: t.item.id,
      itemName: t.item.name,
      itemUnit: t.item.unit,
      itemCategory: t.item.category,
      batchId: t.batch?.id ?? null,
      lotNo: t.batch?.lotNo ?? null,
      serialNo: t.batch?.serialNo ?? null,
      expiryDate: t.batch?.expiryDate ?? null,
      externalRefType: t.externalRefType ?? custody?.externalRefType ?? null,
      externalRefId: opts.canViewPatient ? (txLinked.externalRefId ?? custodyLinked?.externalRefId ?? null) : null,
      externalGroupRef: opts.canViewPatient ? (txLinked.externalGroupRef ?? custodyLinked?.externalGroupRef ?? null) : null,
      externalServiceRef: t.externalServiceRef ?? null,
      externalVisitRef: opts.canViewPatient ? (custodyLinked?.externalVisitRef ?? null) : null,
      practitionerId: attribution.practitionerId,
      // The name comes from the SAME relation that supplied the id, so the
      // label can never disagree with the attribution source.
      practitionerName:
        attribution.source === 'CUSTODY_PRACTITIONER' ? userLabel(custody?.fromCustodian)
        : attribution.source === 'INVENTORY_ACTOR' ? userLabel(t.performedBy)
        : null,
      attributionSource: attribution.source,
      actorUserId: t.performedById,
      actorName: userLabel(t.performedBy),
      unitCost: t.unitCost,
      costBasis,
      lineCost,
    };
  });

  const finalLines = filters.practitionerId
    ? lines.filter((l) => l.practitionerId === filters.practitionerId)
    : lines;

  return { lines: finalLines, truncated };
}

function userLabel(u: { name: string | null } | null | undefined): string | null {
  if (!u) return null;
  const name = (u.name ?? '').trim();
  return name || null;
}

// ── Grouping keys ────────────────────────────────────────────────────────

/**
 * Replaces NoraMedi's GROUP_BY_PATIENT. Groups by the OPAQUE external group reference (e.g. a case /
 * work order) — never by a person. Rows without one fall into `__unlinked__`. Only reachable by a
 * caller for whom mayViewSubjectLinkage(role) is true (the route enforces this; the field is null
 * for everyone else, so the axis would collapse to a single "unlinked" bucket anyway).
 */
export const GROUP_BY_EXTERNAL_GROUP = (line: ConsumptionLine) => ({
  key: line.externalGroupRef ?? '__unlinked__',
  label: line.externalGroupRef,
});

export const GROUP_BY_PRACTITIONER = (line: ConsumptionLine) => ({
  key: line.practitionerId ?? '__unattributed__',
  label: line.practitionerName,
});

/**
 * Replaces NoraMedi's GROUP_BY_PROCEDURE. The opaque catalogue key the integrated product supplied
 * (`externalServiceRef`), qualified by `externalRefType`. Neither identifies a subject, so this axis
 * is open to every report reader. Label = the opaque key itself (NoraStock holds no service names).
 */
export const GROUP_BY_EXTERNAL_SERVICE = (line: ConsumptionLine) => {
  const key = line.externalServiceRef
    ? (line.externalRefType ? `${line.externalRefType}:${line.externalServiceRef}` : line.externalServiceRef)
    : line.externalRefType
      ? `${line.externalRefType}:__no_service__`
      : '__no_service__';
  return { key, label: line.externalServiceRef ?? line.externalRefType };
};

export const GROUP_BY_ITEM = (line: ConsumptionLine) => ({
  key: line.itemId,
  label: line.itemName,
});

export const GROUP_BY_CATEGORY = (line: ConsumptionLine) => ({
  key: line.itemCategory,
  label: line.itemCategory,
});

// ── EPIC-05-UX-CONV-002: KPI summary + time-series trend ─────────────────
//
// WHY THESE LIVE HERE, ON THE SAME `ConsumptionLine[]`
// ---------------------------------------------------
// The consumption report grew a KPI strip and two charts above its table.
// The one thing that must never happen is a chart and the table underneath
// it disagreeing about the same period — which is exactly what a second
// endpoint with its own query would eventually produce (a different reason
// filter, a different cost fallback, a different day boundary).
//
// So the summary and the trend are folds over the SAME `lines` array the
// axis aggregate already folds, in the SAME request. They cannot diverge:
// there is one query, one window, one cost rule. In particular they inherit
// `resolveCostBasis()` verbatim, so an UNPRICED line contributes to
// `quantity` and to `unpricedQuantity` and contributes NOTHING to money —
// it is never silently valued at today's price.

/** The KPI strip's four numbers, plus the honesty counters behind the money one. */
export type ConsumptionSummary = {
  /** Total quantity consumed in the window, priced or not. */
  quantity: number;
  /** Null when the caller lacks inventory.cost.read. Covers only SNAPSHOT lines. */
  totalCost: number | null;
  /** Distinct inventory items involved. */
  itemCount: number;
  /** Ledger rows in the window. */
  lineCount: number;
  costBasis: CostBasisSummary;
};

/**
 * Fold every line into the KPI numbers.
 *
 * `itemCount` is a DISTINCT count over the whole window, which is why it
 * cannot be recovered by summing the axis groups' own `itemCount` values —
 * two practitioners using the same item would count it twice.
 */
export function summariseConsumption(lines: ConsumptionLine[], canReadCost: boolean): ConsumptionSummary {
  const items = new Set<string>();
  let quantity = 0;
  let cost = 0;
  const basis: CostBasisSummary = { snapshotLines: 0, unpricedLines: 0, unpricedQuantity: 0, complete: true };

  for (const line of lines) {
    items.add(line.itemId);
    quantity += line.quantity;
    if (line.costBasis === 'SNAPSHOT' && line.lineCost !== null) {
      cost = sumExact([cost, line.lineCost], SCALE.unitPrice);
      basis.snapshotLines += 1;
    } else {
      basis.unpricedLines += 1;
      basis.unpricedQuantity += line.quantity;
      basis.complete = false;
    }
  }

  return {
    quantity,
    totalCost: canReadCost ? cost : null,
    itemCount: items.size,
    lineCount: lines.length,
    costBasis: basis,
  };
}

export const TREND_GRANULARITIES = ['day', 'week', 'month'] as const;
export type TrendGranularity = (typeof TREND_GRANULARITIES)[number];

/**
 * How finely to bucket a window of `days` days.
 *
 * Chosen so a chart never renders more points than a human can read and
 * never fewer than the question needs: a month-long window plotted by month
 * is one dot, and a year plotted by day is 366. The thresholds are the only
 * arbitrary numbers here and are deliberately generous — a quarter still
 * gets weekly resolution.
 */
export function chooseTrendGranularity(days: number): TrendGranularity {
  if (days <= 31) return 'day';
  if (days <= 120) return 'week';
  return 'month';
}

/**
 * The site-local bucket key one instant falls into.
 *
 * SITE-LOCAL, not UTC and not server-host-local: a movement recorded at
 * 01:00 Istanbul time on the 3rd is 22:00 UTC on the 2nd, and a report that
 * bucketed it into the 2nd would disagree with the site's own calendar —
 * the same rule `resolveReportWindow()` above already applies to the window
 * boundaries, so the buckets and the window agree by construction.
 *
 * Week buckets are keyed by the MONDAY that starts them (ISO convention),
 * expressed as that Monday's own YYYY-MM-DD, so the key sorts
 * lexicographically in chronological order like the other two.
 */
export function trendBucketKey(occurredAt: Date, granularity: TrendGranularity, timeZone: string): string {
  const { year, month, day } = getZonedDateTimeParts(occurredAt, timeZone);
  const pad = (n: number) => String(n).padStart(2, '0');
  if (granularity === 'month') return `${year}-${pad(month)}`;
  if (granularity === 'day') return `${year}-${pad(month)}-${pad(day)}`;

  // Week: step back to Monday on the site-local CALENDAR, using a UTC
  // Date purely as calendar arithmetic (never as an instant), so no
  // timezone offset is ever applied twice.
  const calendar = new Date(Date.UTC(year, month - 1, day));
  const dayOfWeek = calendar.getUTCDay(); // 0 = Sunday
  const backToMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
  calendar.setUTCDate(calendar.getUTCDate() - backToMonday);
  return `${calendar.getUTCFullYear()}-${pad(calendar.getUTCMonth() + 1)}-${pad(calendar.getUTCDate())}`;
}

export type ConsumptionTrendPoint = {
  /** Bucket key: `YYYY-MM-DD` (day/week-start) or `YYYY-MM` (month). */
  period: string;
  granularity: TrendGranularity;
  quantity: number;
  /** Null when the caller lacks inventory.cost.read. */
  cost: number | null;
  lineCount: number;
  /** Quantity in this bucket carrying NO movement-time cost snapshot. */
  unpricedQuantity: number;
};

/**
 * Bucket the lines into an ordered time series.
 *
 * Buckets with no consumption are NOT emitted. A gap in this series means
 * "no consumption was recorded in that period", and the chart renders it as
 * a real zero — but synthesising every empty bucket server-side would make
 * a 366-day daily window a 366-element payload for, typically, a handful of
 * real points. The client fills the visual gaps; the server reports facts.
 *
 * Sorted by `period`, which is lexicographically chronological for all three
 * granularities by construction of `trendBucketKey`.
 */
export function aggregateConsumptionTrend(
  lines: ConsumptionLine[],
  granularity: TrendGranularity,
  timeZone: string,
  canReadCost: boolean,
): ConsumptionTrendPoint[] {
  const buckets = new Map<string, { quantity: number; cost: number; lineCount: number; unpricedQuantity: number }>();

  for (const line of lines) {
    const period = trendBucketKey(line.occurredAt, granularity, timeZone);
    let bucket = buckets.get(period);
    if (!bucket) {
      bucket = { quantity: 0, cost: 0, lineCount: 0, unpricedQuantity: 0 };
      buckets.set(period, bucket);
    }
    bucket.quantity = sumExact([bucket.quantity, line.quantity], SCALE.quantity);
    bucket.lineCount += 1;
    if (line.costBasis === 'SNAPSHOT' && line.lineCost !== null) {
      bucket.cost = sumExact([bucket.cost, line.lineCost], SCALE.unitPrice);
    } else {
      bucket.unpricedQuantity += line.quantity;
    }
  }

  return [...buckets.entries()]
    .map(([period, b]) => ({
      period,
      granularity,
      quantity: b.quantity,
      cost: canReadCost ? b.cost : null,
      lineCount: b.lineCount,
      unpricedQuantity: b.unpricedQuantity,
    }))
    .sort((a, b) => a.period.localeCompare(b.period));
}
