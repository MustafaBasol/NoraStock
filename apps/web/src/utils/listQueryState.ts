/**
 * listQueryState.ts — EPIC-05-UX-CONV-002. Pure helpers for the inventory
 * lists' sort/filter/page state, and for keeping that state in the URL.
 *
 * ── WHY THE URL ──────────────────────────────────────────────────────────
 * "Kritik stoktaki 40 kalemi ürün adına göre sıralanmış olarak gör" is a
 * VIEW, and a view that lives only in component state cannot be bookmarked,
 * shared with a colleague, reached by the browser's back button, or survived
 * across a refresh. Putting it in the query string makes all four work for
 * free — and it is what lets a dashboard KPI card deep-link into an
 * already-filtered list instead of dropping the user on an unfiltered page
 * and asking them to re-derive the filter.
 *
 * ── THE ONE INVARIANT ────────────────────────────────────────────────────
 * A DEFAULT VALUE IS NEVER WRITTEN TO THE URL. `?sort=&order=asc&page=1` is
 * noise that makes every link longer and every history entry look distinct
 * when nothing changed. `buildListSearchParams` omits anything equal to its
 * default, so an untouched list has a clean URL and only real deviations
 * show up.
 *
 * Everything here is pure and framework-free (it takes and returns
 * URLSearchParams / plain objects), so it is testable without a router.
 */

export type SortDirection = 'asc' | 'desc';

export interface ListSortState {
  /** Column key, or '' for "the endpoint's own default ordering". */
  sort: string;
  order: SortDirection;
}

/**
 * The tri-state click cycle on a column header.
 *
 * ascending -> descending -> OFF (back to the list's natural order), rather
 * than toggling forever between asc and desc. The third state matters: once
 * a user has sorted by "Birim Maliyet" there is otherwise no way back to the
 * category/name grouping the page opens with, short of reloading it.
 */
export function nextSortState(current: ListSortState, column: string): ListSortState {
  if (current.sort !== column) return { sort: column, order: 'asc' };
  if (current.order === 'asc') return { sort: column, order: 'desc' };
  return { sort: '', order: 'asc' };
}

/** How a header should render itself for the current sort state. */
export function sortIndicator(current: ListSortState, column: string): 'asc' | 'desc' | 'none' {
  if (current.sort !== column) return 'none';
  return current.order;
}

/**
 * Serialize a view into query params, omitting every default.
 *
 * `defaults` names the value each key falls back to; a key whose value equals
 * its default (or is empty/null/undefined) is dropped entirely. Keys already
 * present in `base` but absent from `values` are preserved — so writing the
 * sort state does not silently discard an unrelated `?itemId=` drill-down
 * another part of the page owns.
 */
export function buildListSearchParams(
  base: URLSearchParams,
  values: Record<string, string | number | null | undefined>,
  defaults: Record<string, string | number> = {},
): URLSearchParams {
  const next = new URLSearchParams(base);
  for (const [key, raw] of Object.entries(values)) {
    const value = raw === null || raw === undefined ? '' : String(raw);
    const fallback = defaults[key] === undefined ? '' : String(defaults[key]);
    if (value === '' || value === fallback) next.delete(key);
    else next.set(key, value);
  }
  return next;
}

/** Read a param, falling back when absent or blank. */
export function readParam(params: URLSearchParams, key: string, fallback = ''): string {
  const value = params.get(key);
  return value === null || value === '' ? fallback : value;
}

/** Read a 1-based page number, clamped to >= 1. Any garbage reads as page 1. */
export function readPage(params: URLSearchParams, key = 'page'): number {
  const raw = Number(params.get(key));
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1;
}

/** Read a sort pair, normalizing an unknown direction to ascending. */
export function readSortState(params: URLSearchParams): ListSortState {
  return {
    sort: readParam(params, 'sort'),
    order: params.get('order') === 'desc' ? 'desc' : 'asc',
  };
}

/**
 * How many results the current page covers, for a "1–20 / 137" summary.
 * Returns nulls for an empty result set so the caller can render its own
 * empty state rather than "0–0 / 0".
 */
export function pageRange(page: number, pageSize: number, total: number): { first: number; last: number } | null {
  if (total <= 0) return null;
  const first = (page - 1) * pageSize + 1;
  if (first > total) return null;
  return { first, last: Math.min(page * pageSize, total) };
}

export function pageCount(total: number, pageSize: number): number {
  if (pageSize <= 0) return 1;
  return Math.max(1, Math.ceil(total / pageSize));
}

/**
 * The filter keys that currently deviate from their defaults — what the
 * "aktif filtreler" chips render, and what tells "no results at all" apart
 * from "no results for THIS filter" so each can get its own empty state.
 */
export function activeFilterKeys(
  values: Record<string, string | number | null | undefined>,
  defaults: Record<string, string | number> = {},
): string[] {
  return Object.entries(values)
    .filter(([key, raw]) => {
      const value = raw === null || raw === undefined ? '' : String(raw);
      const fallback = defaults[key] === undefined ? '' : String(defaults[key]);
      return value !== '' && value !== fallback;
    })
    .map(([key]) => key);
}
