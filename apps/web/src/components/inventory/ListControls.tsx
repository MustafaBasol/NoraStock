/**
 * ListControls.tsx — EPIC-05-UX-CONV-002. The three small presentational
 * pieces every inventory list page grew at once: a sortable column header, an
 * active-filter chip row, and a pager.
 *
 * They live together because they are the same feature seen from three
 * angles, and separately from any page because five pages render them
 * identically — a sort arrow that points a different way on the supplier list
 * than on the stock list is the kind of inconsistency this task exists to
 * remove.
 *
 * All the DECISIONS (what the next click does, which filters count as
 * active, what page range to show) live in utils/listQueryState.ts, pure and
 * tested. These components only draw the answer.
 */

import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronLeft, ChevronRight, X } from 'lucide-react';
import { pageCount, pageRange, sortIndicator, type ListSortState } from '../../utils/listQueryState';

/**
 * A column header that sorts. Renders a real `<button>` inside the `<th>`, so
 * the control is reachable by keyboard and announces itself, and sets
 * `aria-sort` on the header cell so a screen reader gets the same "sorted
 * ascending" the arrow shows sighted users.
 *
 * A column with no `column` key renders as a plain header — used for
 * Actions and icon-only columns, which have nothing meaningful to order by.
 */
export function SortableTh({
  label,
  column,
  state,
  onSort,
  align = 'left',
  className = '',
}: {
  label: string;
  column?: string;
  state: ListSortState;
  onSort: (column: string) => void;
  align?: 'left' | 'right' | 'center';
  className?: string;
}) {
  const alignClass = align === 'right' ? 'text-right' : align === 'center' ? 'text-center' : 'text-left';

  if (!column) {
    return <th className={`px-4 py-3 ${alignClass} ${className}`}>{label}</th>;
  }

  const indicator = sortIndicator(state, column);
  const ariaSort = indicator === 'asc' ? 'ascending' : indicator === 'desc' ? 'descending' : 'none';

  return (
    <th aria-sort={ariaSort} className={`px-4 py-3 ${alignClass} ${className}`}>
      <button
        type="button"
        onClick={() => onSort(column)}
        className={`inline-flex items-center gap-1 uppercase tracking-wide hover:text-gray-700 dark:hover:text-gray-200 ${
          indicator === 'none' ? '' : 'text-blue-600 dark:text-blue-400'
        } ${align === 'right' ? 'flex-row-reverse' : ''}`}
      >
        {label}
        {indicator === 'asc' ? (
          <ArrowUp size={12} />
        ) : indicator === 'desc' ? (
          <ArrowDown size={12} />
        ) : (
          <ArrowUpDown size={12} className="opacity-40" />
        )}
      </button>
    </th>
  );
}

export interface FilterChip {
  key: string;
  label: string;
}

/**
 * The active-filter chip row plus "Filtreleri Temizle".
 *
 * Renders nothing at all when no filter deviates from its default — an empty
 * bar that says "no filters" is chrome, not information.
 */
export function ActiveFilterChips({
  chips,
  onClear,
  onClearAll,
}: {
  chips: FilterChip[];
  onClear: (key: string) => void;
  onClearAll: () => void;
}) {
  const { t } = useTranslation(['inventory']);
  if (chips.length === 0) return null;

  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:shared.filters.active')}</span>
      {chips.map((chip) => (
        <button
          key={chip.key}
          type="button"
          onClick={() => onClear(chip.key)}
          className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded-full bg-blue-50 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/60"
        >
          {chip.label}
          <X size={12} />
        </button>
      ))}
      <button
        type="button"
        onClick={onClearAll}
        className="text-xs text-gray-500 dark:text-gray-400 underline hover:text-gray-700 dark:hover:text-gray-200"
      >
        {t('inventory:shared.filters.clearAll')}
      </button>
    </div>
  );
}

/**
 * Pager for a server-paginated list.
 *
 * Deliberately a prev/next pair with a "1–20 / 137" summary rather than
 * numbered page links: the counts come from `X-Total-Count`, so the total is
 * exact, and numbered links buy nothing for a list whose user is looking for
 * one row and will reach for the filter bar long before page 7.
 *
 * Renders nothing when everything fits on one page.
 */
export function Pager({
  page,
  pageSize,
  total,
  onPageChange,
  loading,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPageChange: (page: number) => void;
  loading?: boolean;
}) {
  const { t } = useTranslation(['inventory']);
  const pages = pageCount(total, pageSize);
  if (pages <= 1) return null;

  const range = pageRange(page, pageSize, total);

  return (
    <div className="flex items-center justify-between gap-3 px-1">
      <p className="text-xs text-gray-500 dark:text-gray-400">
        {range
          ? t('inventory:shared.pagination.summary', { first: range.first, last: range.last, total })
          : t('inventory:shared.pagination.empty')}
      </p>
      <div className="flex items-center gap-1">
        <button
          type="button"
          disabled={page <= 1 || loading}
          onClick={() => onPageChange(page - 1)}
          aria-label={t('inventory:shared.pagination.previous')}
          className="p-1.5 rounded-lg border border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-300 disabled:opacity-40 hover:bg-gray-50 dark:hover:bg-gray-700"
        >
          <ChevronLeft size={16} />
        </button>
        <span className="text-xs text-gray-500 dark:text-gray-400 px-1 tabular-nums">
          {t('inventory:shared.pagination.page', { page, pages })}
        </span>
        <button
          type="button"
          disabled={page >= pages || loading}
          onClick={() => onPageChange(page + 1)}
          aria-label={t('inventory:shared.pagination.next')}
          className="p-1.5 rounded-lg border border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-300 disabled:opacity-40 hover:bg-gray-50 dark:hover:bg-gray-700"
        >
          <ChevronRight size={16} />
        </button>
      </div>
    </div>
  );
}
