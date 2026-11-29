// Ported from NoraMedi server/src/services/inventory/listQuery.ts @35fe2b53 — verbatim (pure)..
/**
 * listQuery.ts — EPIC-05-UX-CONV-002. The PURE shaping layer behind every
 * inventory/procurement list endpoint's `?sort=&order=&limit=&offset=` and
 * stock-status filtering.
 *
 * WHY THIS EXISTS AS ITS OWN MODULE
 * ---------------------------------
 * The UX task this belongs to requires that sorting and filtering happen at
 * the QUERY layer, never over "the 20 rows the browser happens to be
 * holding". That means three separate routes (inventory items, purchase
 * invoices, suppliers) each grew the same four concerns: an allow-list of
 * sortable columns, a direction, a bounded page, and a total count. Writing
 * that three times invites three subtly different answers to "what does an
 * unknown ?sort= do" — the exact class of drift that later reads as a
 * security question (does an unknown column throw? does it leak the column
 * list? does it silently return unsorted rows?).
 *
 * So the decisions live here, once, with no Prisma client and no Express
 * types imported — which makes every one of them exhaustively unit-testable
 * without a database (services/inventory/consumptionCostReport.ts's pure
 * helpers set the same precedent).
 *
 * THE THREE RULES THIS FILE FIXES
 * -------------------------------
 * 1. AN UNKNOWN SORT KEY IS NOT AN ERROR — it falls back to the endpoint's
 *    documented default ordering. A 400 here would turn a stale bookmark
 *    (`?sort=oldColumnName`) into a broken page, and the value never reaches
 *    the database either way: `resolveSort()` maps a key to a Prisma
 *    `orderBy` fragment the ROUTE declares, so a caller can never name a
 *    column the route did not offer. There is no string interpolation into
 *    SQL anywhere in this file.
 *
 * 2. EVERY LIST IS BOUNDED. `resolvePage()` clamps `limit` into
 *    [1, maxLimit] and refuses a negative offset. A caller that supplies
 *    neither still gets `defaultLimit`, so "forgot to paginate" cannot
 *    become "streamed the whole clinic".
 *
 * 3. A SECOND SORT KEY IS ALWAYS APPENDED. Postgres does not promise a
 *    stable order for rows that tie on the sort column, so a paginated list
 *    ordered by (say) `category` alone can show the same row on page 1 and
 *    page 2 and omit another entirely. Every ordering this module builds
 *    ends in a unique-ish tiebreaker chosen by the route.
 */

/** Sort direction as it arrives on the wire. */
export type SortOrder = 'asc' | 'desc';

/**
 * One row of a route's sort allow-list: the wire key a client may send, and
 * the Prisma `orderBy` fragment it means. The fragment is a function of the
 * direction so a route can express a multi-column ordering (e.g. sort by
 * supplier name, then invoice date) for a single wire key.
 */
export type SortSpec<TOrderBy> = {
  /** The `?sort=` value. */
  key: string;
  /** Builds the Prisma orderBy fragment(s) for this key in the given direction. */
  build: (order: SortOrder) => TOrderBy[];
  /**
   * When set, a caller lacking this capability may not sort by this column.
   * Used for `unitCost`: the value itself is already stripped from the
   * response for a role without `inventory.cost.read`
   * (utils/inventoryPermissions.ts#projectInventoryCost), and letting that
   * same role order BY it would hand back the ranking the projection just
   * removed. Falls back to the default ordering rather than erroring.
   */
  requiresCapability?: string;
};

export function parseSortOrder(raw: unknown, fallback: SortOrder = 'asc'): SortOrder {
  return raw === 'desc' ? 'desc' : raw === 'asc' ? 'asc' : fallback;
}

/**
 * Resolve `?sort=&order=` against a route's allow-list.
 *
 * Returns the route's `defaultOrderBy` (plus no `appliedSort`) whenever the
 * key is absent, unknown, or gated behind a capability the caller lacks —
 * see rule 1 above. `appliedSort` is echoed back to the client so the UI can
 * render the active-column indicator from the SERVER's answer rather than
 * from what it hoped it asked for.
 */
export function resolveSort<TOrderBy>(params: {
  sort: unknown;
  order: unknown;
  specs: ReadonlyArray<SortSpec<TOrderBy>>;
  defaultOrderBy: TOrderBy[];
  /** Appended after the resolved sort so ties order deterministically. */
  tiebreaker?: TOrderBy;
  /** Capabilities the CALLER holds; a spec's `requiresCapability` is checked against this. */
  capabilities?: ReadonlySet<string>;
  defaultOrder?: SortOrder;
}): { orderBy: TOrderBy[]; appliedSort: string | null; appliedOrder: SortOrder } {
  const order = parseSortOrder(params.order, params.defaultOrder ?? 'asc');
  const key = typeof params.sort === 'string' ? params.sort.trim() : '';
  const spec = key ? params.specs.find((s) => s.key === key) : undefined;

  const permitted =
    spec !== undefined &&
    (spec.requiresCapability === undefined || params.capabilities?.has(spec.requiresCapability) === true);

  if (!permitted) {
    return { orderBy: params.defaultOrderBy, appliedSort: null, appliedOrder: order };
  }

  const orderBy = [...spec.build(order)];
  if (params.tiebreaker) orderBy.push(params.tiebreaker);
  return { orderBy, appliedSort: spec.key, appliedOrder: order };
}

export type ResolvedPage = { limit: number; offset: number };

/**
 * Clamp `?limit=&offset=` into a bounded, non-negative page. A NaN, a
 * negative, a zero or a value above `maxLimit` all resolve to something the
 * database can serve — never to an unbounded scan.
 */
export function resolvePage(params: {
  limit: unknown;
  offset: unknown;
  defaultLimit: number;
  maxLimit: number;
}): ResolvedPage {
  const rawLimit = Number(params.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(Math.floor(rawLimit), params.maxLimit)
    : params.defaultLimit;

  const rawOffset = Number(params.offset);
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;

  return { limit, offset };
}

/**
 * The stock-status lens offered by the Stock Management filter bar.
 *
 * `critical` is deliberately IDENTICAL to the definition the Pro dashboard's
 * "Kritik Stok" KPI already counts (routes/inventoryDashboard.ts:
 * `minimumStock > 0 AND currentStock <= minimumStock`) and to
 * `GET /inventory/alerts`. That equality is the whole point of the card's
 * drill-down: the number on the card and the number of rows the filter
 * produces must be the same number, or the drill-down is a lie.
 *
 * These three values are a LENS, not a partition: an item sitting at zero
 * with a minimum of five is both `critical` and `out`. Forcing them apart
 * (by excluding zero from `critical`) would have made the KPI and its own
 * drill-down disagree, which is strictly worse than an honest overlap.
 */
export const STOCK_STATUSES = ['critical', 'normal', 'out'] as const;
export type StockStatus = (typeof STOCK_STATUSES)[number];

export function parseStockStatus(raw: unknown): StockStatus | null {
  return typeof raw === 'string' && (STOCK_STATUSES as readonly string[]).includes(raw)
    ? (raw as StockStatus)
    : null;
}

/**
 * The Prisma `where` fragment for one stock status.
 *
 * `minimumStockField` is a Prisma FIELD REFERENCE
 * (`prisma.inventoryItem.fields.minimumStock`) — passed in rather than
 * imported so this module stays free of the Prisma client and remains
 * unit-testable. Using a field reference is what keeps this a structured
 * query: the alternative, comparing two columns in raw SQL, would need a
 * `tenancy/rawSqlAuditRegistry.ts` entry and would be invisible to the F3
 * tenant guard.
 */
export function stockStatusWhere(status: StockStatus, minimumStockField: unknown): Record<string, unknown> {
  switch (status) {
    case 'critical':
      return { minimumStock: { gt: 0 }, currentStock: { lte: minimumStockField } };
    case 'out':
      return { currentStock: { lte: 0 } };
    case 'normal':
      return { currentStock: { gt: minimumStockField } };
  }
}

/**
 * Inclusive numeric range filter (`amountMin`/`amountMax` on the purchase
 * invoice list). Returns null when neither bound is a usable number, so the
 * caller can spread it without emitting an empty `{}` that Prisma would
 * still have to reason about.
 */
export function numericRangeWhere(min: unknown, max: unknown): { gte?: number; lte?: number } | null {
  const lo = Number(min);
  const hi = Number(max);
  const hasLo = min !== undefined && min !== null && min !== '' && Number.isFinite(lo);
  const hasHi = max !== undefined && max !== null && max !== '' && Number.isFinite(hi);
  if (!hasLo && !hasHi) return null;
  return { ...(hasLo && { gte: lo }), ...(hasHi && { lte: hi }) };
}

/**
 * A free-text search term, trimmed and length-capped.
 *
 * The cap is not cosmetic: `contains` on an unbounded string is an unbounded
 * pattern for Postgres to match against every row, and a search box wired to
 * a debounce still lets a paste of arbitrary length through. 120 characters
 * is far longer than any real product or supplier name.
 */
export const MAX_SEARCH_TERM_LENGTH = 120;

export function normalizeSearchTerm(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  return trimmed.slice(0, MAX_SEARCH_TERM_LENGTH);
}
