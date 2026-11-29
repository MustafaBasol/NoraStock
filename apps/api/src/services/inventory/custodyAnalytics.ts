// Ported from NoraMedi server/src/services/inventory/custodyAnalytics.ts @35fe2b53 — verbatim (pure).
/**
 * custodyAnalytics.ts — EPIC-05-INV-CUSTODY-UX-RBAC-001-R2 (Section F).
 *
 * PURE module — no Prisma import, no I/O — the same shape as its neighbours
 * custodyStateMachine.ts / labelReconciliation.ts / stockAvailability.ts, and
 * for the same reason: the arithmetic behind the "Zimmet Panosu" manager
 * charts must be testable without a database, and must be the ONE place that
 * arithmetic lives. The caller (routes/inventoryCustody.ts) does exactly one
 * site-scoped, column-projected Prisma read per chart and hands the rows to
 * the functions below — nothing here ever sees a patient id, a cost field, or
 * a row outside the caller's own `where`.
 *
 * ══ CHART 1 — STOCK LOCATION / CUSTODY COMPOSITION ═══════════════════════
 *
 * METRIC_DEFINITION_DEPODA = count of active (`isActive: true`)
 * InventoryCustodyRecord rows in this site with `location: 'WAREHOUSE'`,
 * EXCLUDING any row whose linked InventoryBatch is currently `quarantined` or
 * `recalled`.
 *
 * METRIC_DEFINITION_ZIMMETTE = count of active InventoryCustodyRecord rows
 * with `location` IN ('STAFF', 'PRACTITIONER', 'IN_TRANSIT', 'RETURN_PENDING')
 * — i.e. held by a person or in the return/transit pipeline — EXCLUDING any
 * row whose linked batch is `quarantined`/`recalled`.
 *
 * METRIC_DEFINITION_KARANTINADA = count of active InventoryCustodyRecord rows
 * whose linked InventoryBatch.status is `quarantined` OR `recalled`,
 * regardless of the record's current `location`. Quarantined and recalled are
 * lumped into one bucket deliberately, mirroring the existing accepted
 * `GET /inventory/dashboard` action-center metric
 * (`recalledOrQuarantinedCount`, routes/inventoryDashboard.ts), which already
 * treats the two as one "needs attention, off-limits" state — this task's own
 * "preferred buckets" list names three, not four, and recall is reachable
 * from quarantine in the domain's own transition contract (see
 * routes/inventoryBatches.ts), so splitting them into a fourth bucket would
 * not be a clean additive partition.
 *
 * ── WHY A CUSTODY-RECORD *COUNT*, NOT A SUMMED QUANTITY ───────────────────
 * A naive "how much stock is where" chart would sum `InventoryItem.
 * currentStock` / `InventoryBatch.quantity` across every item in the site.
 * That number is not honest: it adds a QUANTITY item's stock (e.g. litres of
 * mouthwash) to a SERIALIZED item's stock (each unit counted as 1) to a LOT
 * item's stock (boxes-of-N per lot) as if they were the same unit, producing
 * a total nobody can interpret ("Depoda: 1,540" of what?). This task's own
 * instruction is explicit about this trap: "If one unified quantity is not
 * semantically meaningful across different units/tracking models, do NOT
 * fabricate a misleading total... use a safer metric such as physical-unit
 * count / custody-record count with explicit labels."
 *
 * A COUNT of InventoryCustodyRecord rows is that safer metric: one row is one
 * tracked physical parcel (a box, a materialized serialized unit, a
 * quantity-tracked custody assignment), so the count is dimensionless and
 * comparable across tracking types without ever comparing litres to boxes.
 * This is also the SAME convention `GET /inventory/dashboard` already uses
 * for `activeCustodyCount` (a bare `inventoryCustodyRecord.count`) and for
 * `recalledOrQuarantinedCount` (a bare `inventoryBatch.count`) — this chart
 * does not invent a new metric shape, it reuses the accepted one.
 *
 * ── THE HONEST LIMITATION, STATED RATHER THAN HIDDEN ──────────────────────
 * Per EPIC-05-CUSTODY-QUANTITY-001's lazy-materialization model
 * (services/inventory/stockAvailability.ts), warehouse stock that has never
 * been assigned to anyone or had a label printed for it carries NO
 * InventoryCustodyRecord row at all — it exists only as
 * `InventoryItem.currentStock` / `InventoryBatch.quantity`. This chart does
 * NOT count that "unbacked" remainder: Depoda undercounts a site whose
 * warehouse stock is mostly un-materialized. This is the correct trade-off
 * for a dimensionless, non-double-counting metric — reconciling unbacked
 * quantity in would require re-introducing exactly the per-item unit-mixing
 * problem above (see labelReconciliation.ts's own header for the equivalent,
 * already-accepted trade-off on the labeling read model, which has the same
 * shape). The UI labels this chart as counting TRACKED custody parcels, not
 * raw catalog stock, so the number is honest about what it measures.
 *
 * ══ CHART 2 — CUSTODY DISTRIBUTION (TOP CUSTODIANS) ═══════════════════════
 *
 * Same metric convention: count of active InventoryCustodyRecord rows per
 * `custodianUserId`, for `custodianUserId IS NOT NULL` only (a WAREHOUSE row
 * has no custodian and is excluded by construction, never by a role check).
 * Deterministic ranking: count DESC, then `custodianUserId` ASC as a stable
 * tie-break (both plain, non-PII-dependent orderings). Quarantine status is
 * NOT filtered out here — a person legitimately holding a since-quarantined
 * parcel is exactly the operationally relevant fact this chart exists to
 * surface (unlike Chart 1, which classifies quarantined stock into its own
 * bucket to avoid double-counting, Chart 2 answers a different question:
 * "who currently has custody of something", not "what is stock's current
 * lifecycle state").
 */

export type CompositionRecordInput = {
  location: string;
  /** `InventoryBatch.status` of the record's linked batch, or `null` for a
   * QUANTITY-tracked parcel with no batch at all (never quarantinable under
   * the current domain contract, so it can only ever land in Depoda/Zimmette). */
  batchStatus: string | null;
};

export type CustodyCompositionBuckets = {
  depoda: number;
  zimmette: number;
  karantinada: number;
  total: number;
};

const QUARANTINE_LIKE_STATUSES: ReadonlySet<string> = new Set(['quarantined', 'recalled']);
const HELD_LOCATIONS: ReadonlySet<string> = new Set(['STAFF', 'PRACTITIONER', 'IN_TRANSIT', 'RETURN_PENDING']);

/**
 * Buckets a set of ALREADY site-scoped, ALREADY active (`isActive: true`)
 * custody records. The caller is responsible for both filters — this
 * function trusts its input rather than re-deriving "active" or "this
 * site", the same division of responsibility custodyStateMachine.ts uses
 * between pure decision logic and its Prisma-backed caller.
 *
 * Every record lands in EXACTLY ONE bucket (quarantine/recall status takes
 * priority over location), so `depoda + zimmette + karantinada === total ===
 * records.length` always holds — there is no arithmetic subtraction here to
 * drift, unlike a quantity-based read model.
 */
export function computeCustodyComposition(
  records: readonly CompositionRecordInput[],
): CustodyCompositionBuckets {
  let depoda = 0;
  let zimmette = 0;
  let karantinada = 0;

  for (const record of records) {
    if (record.batchStatus !== null && QUARANTINE_LIKE_STATUSES.has(record.batchStatus)) {
      karantinada += 1;
    } else if (record.location === 'WAREHOUSE') {
      depoda += 1;
    } else if (HELD_LOCATIONS.has(record.location)) {
      zimmette += 1;
    }
    // A record whose location is neither WAREHOUSE nor a held location (i.e.
    // a terminal location: CONSUMED/LOST/DAMAGED/EXPIRED) is deliberately
    // uncounted rather than misclassified. The caller's `isActive: true`
    // filter already excludes every terminal row in practice (custodyService
    // sets isActive: false on every terminal transition) — this is a defensive
    // fallback, not a path this function expects to take.
  }

  return { depoda, zimmette, karantinada, total: depoda + zimmette + karantinada };
}

export type CustodianRecordInput = {
  custodianUserId: string | null;
};

export type CustodianCount = {
  custodianUserId: string;
  count: number;
};

export type CustodianRanking = {
  top: CustodianCount[];
  /** Sum of `count` over every custodian NOT in `top`. */
  otherCount: number;
  /** How many DISTINCT custodians that `otherCount` represents. */
  otherCustodianCount: number;
  /** Total distinct custodians holding at least one active record. */
  totalCustodians: number;
  /** Total active held records considered (sum of every custodian's count). */
  totalRecords: number;
};

/**
 * Ranks custodians by how many active custody records they currently hold.
 * `records` need not be pre-filtered to non-null custodians — a WAREHOUSE row
 * (`custodianUserId: null`) is excluded here, by construction, never by a
 * permission or role check (US-05.5: a warehouse location is never anyone's
 * personal custody).
 */
export function rankCustodians(
  records: readonly CustodianRecordInput[],
  topN = 5,
): CustodianRanking {
  const counts = new Map<string, number>();
  for (const record of records) {
    if (!record.custodianUserId) continue;
    counts.set(record.custodianUserId, (counts.get(record.custodianUserId) ?? 0) + 1);
  }

  const ranked = Array.from(counts.entries())
    .map(([custodianUserId, count]) => ({ custodianUserId, count }))
    .sort((a, b) => b.count - a.count || a.custodianUserId.localeCompare(b.custodianUserId));

  const top = ranked.slice(0, topN);
  const rest = ranked.slice(topN);
  const otherCount = rest.reduce((sum, r) => sum + r.count, 0);

  return {
    top,
    otherCount,
    otherCustodianCount: rest.length,
    totalCustodians: ranked.length,
    totalRecords: top.reduce((sum, r) => sum + r.count, 0) + otherCount,
  };
}
