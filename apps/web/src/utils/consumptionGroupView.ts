/**
 * consumptionGroupView.ts — EPIC-05-UX-CONV-001F. Browser copy of the pure
 * filter + sort the Consumption Report table applies to the ALREADY-AGGREGATED
 * `groups` the server returned (server aggregation is capped at the ledger-row
 * limit and keeps its `truncated` flag — nothing here hides that).
 *
 * The report EXPORT re-applies the SAME rules server-side
 * (server/src/services/inventory/consumptionGroupView.ts) so a downloaded file
 * always matches the table the user was looking at. The two bodies must stay
 * identical; the same fixture cases pin both, so drift fails a test.
 *
 * A caller without cost visibility gets `totalCost: null` everywhere, so cost
 * range / cost sort are DROPPED for them (ordering by a hidden figure would
 * leak the ranking).
 */

export const CONSUMPTION_SORT_KEYS = ['label', 'quantity', 'itemCount', 'lineCount', 'totalCost'] as const;
export type ConsumptionSortKey = (typeof CONSUMPTION_SORT_KEYS)[number];
export type ConsumptionAxis = 'patient' | 'practitioner' | 'procedure';

export type GroupViewParams = {
  /** Case-insensitive substring of the row label. */
  q?: string;
  costMin?: number;
  costMax?: number;
  /** Only rows whose cost is PARTIAL (some quantity carried no movement-time cost). */
  partialCostOnly?: boolean;
  /** Practitioner axis only: rows with any INVENTORY_ACTOR-attributed line. */
  weakAttributionOnly?: boolean;
  sort?: ConsumptionSortKey;
  order?: 'asc' | 'desc';
};

/** The subset of a group the view reads — structural, so tests need no full DTO. */
export type ViewableGroup = {
  key: string;
  label: string | null;
  quantity: number;
  totalCost: number | null;
  lineCount: number;
  itemCount: number;
  costBasis: { complete: boolean };
  attributionQuality: { INVENTORY_ACTOR: number };
};

const MAX_QUERY_LENGTH = 100;

function normalizeText(value: string): string {
  return value.trim().toLocaleLowerCase('tr');
}

function finiteNumber(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Validate raw (query-string / UI) values into a params object valid for this
 * axis and caller. Anything invalid or not permitted is dropped.
 */
export function sanitizeGroupViewParams(
  raw: Record<string, unknown>,
  ctx: { axis: ConsumptionAxis; canReadCost: boolean },
): GroupViewParams {
  const out: GroupViewParams = {};
  const q = typeof raw.q === 'string' ? raw.q.trim().slice(0, MAX_QUERY_LENGTH) : '';
  if (q) out.q = q;

  if (ctx.canReadCost) {
    const min = finiteNumber(raw.costMin);
    const max = finiteNumber(raw.costMax);
    if (min !== undefined) out.costMin = min;
    if (max !== undefined) out.costMax = max;
    if (raw.partialCostOnly === true || raw.partialCostOnly === 'true') out.partialCostOnly = true;
  }
  if (ctx.axis === 'practitioner' && (raw.weakAttributionOnly === true || raw.weakAttributionOnly === 'true')) {
    out.weakAttributionOnly = true;
  }

  const sort = typeof raw.sort === 'string' ? raw.sort : '';
  if ((CONSUMPTION_SORT_KEYS as readonly string[]).includes(sort) && (sort !== 'totalCost' || ctx.canReadCost)) {
    out.sort = sort as ConsumptionSortKey;
    out.order = raw.order === 'desc' ? 'desc' : 'asc';
  }
  return out;
}

function compareLabels(a: string | null, b: string | null): number {
  // An unlabelled row always sorts last, in either direction, so "A→Z" and
  // "Z→A" never bury real names under a block of blanks.
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a.localeCompare(b, 'tr', { sensitivity: 'base' });
}

export function applyGroupView<T extends ViewableGroup>(groups: readonly T[], params: GroupViewParams): T[] {
  const q = params.q ? normalizeText(params.q) : '';
  let rows = groups.filter((g) => {
    if (q && !normalizeText(g.label ?? '').includes(q)) return false;
    if (params.costMin !== undefined && !(g.totalCost !== null && g.totalCost >= params.costMin)) return false;
    if (params.costMax !== undefined && !(g.totalCost !== null && g.totalCost <= params.costMax)) return false;
    if (params.partialCostOnly && g.costBasis.complete) return false;
    if (params.weakAttributionOnly && !(g.attributionQuality.INVENTORY_ACTOR > 0)) return false;
    return true;
  });

  if (params.sort) {
    const dir = params.order === 'desc' ? -1 : 1;
    const sort = params.sort;
    rows = [...rows].sort((a, b) => {
      let primary: number;
      if (sort === 'label') {
        // Direction applies to real names only; blanks stay last.
        if (a.label === null || b.label === null) primary = compareLabels(a.label, b.label);
        else primary = dir * compareLabels(a.label, b.label);
      } else {
        const av = a[sort] ?? 0;
        const bv = b[sort] ?? 0;
        primary = dir * (av - bv);
      }
      if (primary !== 0) return primary;
      // Deterministic tie-break, independent of direction.
      return compareLabels(a.label, b.label) || a.key.localeCompare(b.key);
    });
  }
  return rows;
}
