import { formatTreatmentCaseLabel } from '../../utils/treatmentCaseNumber';
/**
 * TransactionHistoryTab.tsx — EPIC-05-UX-CONV-001F. Stok Yönetimi → İşlem
 * Geçmişi with SERVER-SIDE paging, sorting and filtering.
 *
 * The ledger only ever grows, so this tab never holds "all" rows: every state
 * change (page / sort / filter) is one bounded request to
 * `GET /inventory/transactions?limit&offset&sort&order&from&to&type&reason&
 * itemId&performedById&search`, the total comes from `X-Total-Count`, and the
 * order is decided by the server (newest first, id tiebreak) — the browser
 * never sorts or slices a page it happens to be holding.
 *
 * ── STATE RULES ──────────────────────────────────────────────────────────
 * - One `view` object owns page + sort + filters. Any filter or sort change
 *   writes page 1 in the SAME update, so a stale page can never be combined
 *   with a new filter/sort.
 * - The view is stamped with the clinic it was made for. Switching clinics
 *   during render replaces it with a fresh default (page 1, no filters — an
 *   item / performer filter names a row of the OLD clinic), and rows are only
 *   rendered when the result was fetched for the CURRENT clinic, so the
 *   previous clinic's rows can never flash or leak.
 * - A response older than the latest request is dropped (epoch guard).
 * - State is local, not in the URL: this tab shares its page with the stock
 *   list, which already owns `page`/`sort`/`order` in the query string.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDownCircle, ArrowUpCircle, Loader2, Search, SlidersHorizontal } from 'lucide-react';
import { inventoryService } from '../../services/api';
import { useClinic } from '../../context/ClinicContext';
import { useClinicPreferences } from '../../context/ClinicPreferencesContext';
import { ActiveFilterChips, Pager, SortableTh, type FilterChip } from './ListControls';
import SearchableSelect, { type SearchableOption } from './SearchableSelect';
import { REASON_KEYS, TRANSACTION_TYPES, TX_COLORS } from './inventoryItemShared';
import { nextSortState, pageCount, type ListSortState } from '../../utils/listQueryState';
import ReportExportControls from '../reports/ReportExportControls';

export const TX_HISTORY_PAGE_SIZE = 25;

type HistoryTx = {
  id: string;
  type: string;
  quantity: number;
  reason?: string | null;
  notes?: string | null;
  createdAt: string;
  quantityInBaseUnit?: number | null;
  unit?: { abbreviation: string } | null;
  item?: { id: string; name: string } | null;
  performedBy?: { id: string; firstName: string; lastName: string } | null;
  treatmentCase?: { id: string; title: string } | null;
};

type View = {
  clinic: string;
  page: number;
  sort: string;
  order: 'asc' | 'desc';
  from: string;
  to: string;
  type: string;
  reason: string;
  itemId: string;
  itemName: string;
  performedById: string;
  performedByName: string;
  search: string;
};

const defaultView = (clinic: string): View => ({
  clinic,
  page: 1,
  sort: '',
  order: 'asc',
  from: '',
  to: '',
  type: '',
  reason: '',
  itemId: '',
  itemName: '',
  performedById: '',
  performedByName: '',
  search: '',
});

/** The query the server receives for a view — pure, so it is unit-testable. */
export function buildHistoryParams(view: View): Record<string, string | number> {
  const params: Record<string, string | number> = {
    limit: TX_HISTORY_PAGE_SIZE,
    offset: (view.page - 1) * TX_HISTORY_PAGE_SIZE,
  };
  if (view.sort) {
    params.sort = view.sort;
    params.order = view.order;
  }
  for (const key of ['from', 'to', 'type', 'reason', 'itemId', 'performedById', 'search'] as const) {
    if (view[key]) params[key] = view[key];
  }
  return params;
}

const FILTER_KEYS = ['from', 'to', 'type', 'reason', 'itemId', 'performedById', 'search'] as const;

/**
 * The query the central export receives for a view (EPIC-05-UX-CONV-001H): the
 * SAME filters and sort as the list request, and deliberately NO paging keys —
 * the export is the whole filtered set, so paging never changes the file. The
 * selected clinic is added by the API client exactly as for the list request.
 */
export function buildHistoryExportFilters(view: View): Record<string, string> {
  const filters: Record<string, string> = {};
  if (view.sort) {
    filters.sort = view.sort;
    filters.order = view.order;
  }
  for (const key of FILTER_KEYS) {
    if (view[key]) filters[key] = view[key];
  }
  return filters;
}

export default function TransactionHistoryTab() {
  const { t } = useTranslation(['inventory', 'common']);
  const { selectedClinicId } = useClinic();
  const { formatDate, formatTime } = useClinicPreferences();
  const clinicKey = selectedClinicId ?? 'all';

  const [view, setView] = useState<View>(() => defaultView(clinicKey));
  const [searchDraft, setSearchDraft] = useState('');
  const [result, setResult] = useState<{ clinic: string; rows: HistoryTx[]; total: number } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const epochRef = useRef(0);

  // Clinic switch: replace the view during render (no effect round-trip, so no
  // request is ever issued with the old clinic's filters).
  if (view.clinic !== clinicKey) {
    setView(defaultView(clinicKey));
    setSearchDraft('');
  }
  const viewClinicMatches = view.clinic === clinicKey;

  useEffect(() => {
    if (!viewClinicMatches) return;
    const epoch = ++epochRef.current;
    setLoading(true);
    setError(false);
    // Wrapped so even a synchronous throw from the client lands in the error state.
    Promise.resolve()
      .then(() => inventoryService.getAllTransactions(buildHistoryParams(view)))
      .then((res: any) => {
        if (epoch !== epochRef.current) return;
        const total = Number(res.headers?.['x-total-count']);
        const rows: HistoryTx[] = res.data ?? [];
        setResult({ clinic: view.clinic, rows, total: Number.isFinite(total) ? total : rows.length });
      })
      .catch(() => {
        if (epoch !== epochRef.current) return;
        setError(true);
        setResult(null);
      })
      .finally(() => {
        if (epoch === epochRef.current) setLoading(false);
      });
  }, [view, viewClinicMatches]);

  const current = result && result.clinic === clinicKey ? result : null;

  // A page past the end (rows deleted / filter narrowed elsewhere) resolves
  // deterministically to the last real page instead of an empty table.
  useEffect(() => {
    if (!current || current.rows.length > 0 || current.total === 0 || view.page <= 1) return;
    setView((v) => ({ ...v, page: pageCount(current.total, TX_HISTORY_PAGE_SIZE) }));
  }, [current, view.page]);

  /** Every filter / sort change resets to page 1 in the same update. */
  const update = useCallback((patch: Partial<View>) => setView((v) => ({ ...v, ...patch, page: 1 })), []);

  const sortState: ListSortState = { sort: view.sort, order: view.order };
  const onSort = (column: string) => {
    const next = nextSortState(sortState, column);
    update({ sort: next.sort, order: next.order });
  };

  const fetchItems = useCallback(
    async (query: string): Promise<SearchableOption[]> => {
      const res = await inventoryService.getAll({ search: query || undefined, limit: 20, isActive: 'all' });
      return (res.data ?? []).map((item: { id: string; name: string; barcode?: string | null }) => ({
        id: item.id,
        label: item.name,
        sublabel: item.barcode ?? undefined,
      }));
    },
    [],
  );

  const chips: FilterChip[] = useMemo(() => {
    const out: FilterChip[] = [];
    if (view.from) out.push({ key: 'from', label: `${t('inventory:shared.dateRange.from')}: ${view.from}` });
    if (view.to) out.push({ key: 'to', label: `${t('inventory:shared.dateRange.to')}: ${view.to}` });
    if (view.type) out.push({ key: 'type', label: t(`inventory:transaction.types.${view.type}`, { defaultValue: view.type }) });
    if (view.reason) out.push({ key: 'reason', label: t(`inventory:transaction.reasons.${view.reason}`, { defaultValue: view.reason }) });
    if (view.itemId) out.push({ key: 'itemId', label: view.itemName || view.itemId });
    if (view.performedById) {
      out.push({ key: 'performedById', label: `${t('inventory:history.performedBy')}: ${view.performedByName || view.performedById}` });
    }
    if (view.search) out.push({ key: 'search', label: `“${view.search}”` });
    return out;
  }, [view, t]);

  const clearOne = (key: string) => {
    const patch: Partial<View> = { [key]: '' };
    if (key === 'itemId') patch.itemName = '';
    if (key === 'performedById') patch.performedByName = '';
    if (key === 'search') setSearchDraft('');
    update(patch);
  };
  const clearAll = () => {
    setSearchDraft('');
    setView((v) => ({ ...defaultView(v.clinic), sort: v.sort, order: v.order }));
  };

  const submitSearch = (e: FormEvent) => {
    e.preventDefault();
    update({ search: searchDraft.trim() });
  };

  const hasFilters = FILTER_KEYS.some((k) => view[k] !== '');
  const inputClass =
    'text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-700 text-gray-900 dark:text-white';

  return (
    <div className="space-y-4" data-testid="transaction-history">
      <div className="card p-4 flex flex-wrap items-end gap-3">
        <label className="text-xs text-gray-500 dark:text-gray-400 flex flex-col gap-1">
          {t('inventory:shared.dateRange.from')}
          <input
            type="date"
            value={view.from}
            max={view.to || undefined}
            onChange={(e) => update({ from: e.target.value })}
            className={inputClass}
            data-testid="history-filter-from"
          />
        </label>
        <label className="text-xs text-gray-500 dark:text-gray-400 flex flex-col gap-1">
          {t('inventory:shared.dateRange.to')}
          <input
            type="date"
            value={view.to}
            min={view.from || undefined}
            onChange={(e) => update({ to: e.target.value })}
            className={inputClass}
            data-testid="history-filter-to"
          />
        </label>
        <SearchableSelect
          className="sm:w-56"
          value={view.itemId}
          selectedLabel={view.itemName}
          ariaLabel={t('inventory:itemForm.fields.name')}
          placeholder={t('inventory:history.filters.allItems')}
          fetchOptions={fetchItems}
          onChange={(id, option) => update({ itemId: id, itemName: option?.label ?? '' })}
        />
        <select
          value={view.type}
          onChange={(e) => update({ type: e.target.value })}
          aria-label={t('inventory:transaction.fields.type')}
          className={inputClass}
          data-testid="history-filter-type"
        >
          <option value="">{t('inventory:history.filters.allTypes')}</option>
          {TRANSACTION_TYPES.map((type) => (
            <option key={type} value={type}>
              {t(`inventory:transaction.types.${type}`, { defaultValue: type })}
            </option>
          ))}
        </select>
        <select
          value={view.reason}
          onChange={(e) => update({ reason: e.target.value })}
          aria-label={t('inventory:transaction.fields.reason')}
          className={inputClass}
          data-testid="history-filter-reason"
        >
          <option value="">{t('inventory:history.filters.allReasons')}</option>
          {REASON_KEYS.map((reason) => (
            <option key={reason} value={reason}>
              {t(`inventory:transaction.reasons.${reason}`, { defaultValue: reason })}
            </option>
          ))}
        </select>
        <form onSubmit={submitSearch} className="flex items-center gap-2" role="search">
          <input
            type="search"
            value={searchDraft}
            onChange={(e) => setSearchDraft(e.target.value)}
            placeholder={t('inventory:history.filters.searchPlaceholder')}
            aria-label={t('inventory:history.filters.searchPlaceholder')}
            className={`${inputClass} w-56`}
            data-testid="history-filter-search"
          />
          <button type="submit" className="btn-secondary p-2" aria-label={t('inventory:history.filters.searchApply')}>
            <Search size={16} />
          </button>
        </form>
        <div className="ml-auto" data-testid="history-export">
          <ReportExportControls
            reportKey="inventory-transaction-history"
            filters={buildHistoryExportFilters(view)}
            disabled={loading || !current || current.total === 0}
            showPrint={false}
          />
        </div>
      </div>

      <ActiveFilterChips chips={chips} onClear={clearOne} onClearAll={clearAll} />

      {error ? (
        <div className="card p-6 text-center text-sm text-red-600 dark:text-red-400">{t('inventory:history.loadFailed')}</div>
      ) : !current ? (
        <div className="flex items-center justify-center py-12 text-gray-400">
          <Loader2 className="animate-spin" size={24} aria-label={t('common:loading')} />
        </div>
      ) : current.rows.length === 0 ? (
        <div className="card p-6 text-center text-gray-500 dark:text-gray-400">
          <SlidersHorizontal size={36} className="mx-auto mb-3 opacity-40" />
          <p>{hasFilters ? t('inventory:history.noResults') : t('inventory:history.empty')}</p>
        </div>
      ) : (
        <div className={`card overflow-hidden ${loading ? 'opacity-60' : ''}`} aria-busy={loading}>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 dark:bg-gray-700/50 text-xs text-gray-500 dark:text-gray-400 uppercase tracking-wide">
                <tr>
                  <SortableTh label={t('common:date')} column="date" state={sortState} onSort={onSort} />
                  <SortableTh label={t('inventory:itemForm.fields.name')} column="item" state={sortState} onSort={onSort} />
                  <SortableTh label={t('inventory:transaction.fields.type')} column="type" state={sortState} onSort={onSort} />
                  <SortableTh label={t('inventory:transaction.fields.reason')} column="reason" state={sortState} onSort={onSort} />
                  <SortableTh label={t('inventory:transaction.fields.quantity')} column="quantity" state={sortState} onSort={onSort} align="center" />
                  <SortableTh
                    label={t('inventory:history.performedBy')}
                    column="performedBy"
                    state={sortState}
                    onSort={onSort}
                    className="hidden md:table-cell"
                  />
                  <SortableTh label={t('inventory:itemForm.fields.notes')} state={sortState} onSort={onSort} className="hidden lg:table-cell" />
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                {current.rows.map((tx) => (
                  <tr key={tx.id} className="hover:bg-gray-50 dark:hover:bg-gray-700/30">
                    <td className="px-4 py-3 text-gray-500 dark:text-gray-400 whitespace-nowrap">
                      {formatDate(tx.createdAt)}
                      <br />
                      <span className="text-xs">{formatTime(tx.createdAt)}</span>
                    </td>
                    <td className="px-4 py-3 text-gray-900 dark:text-white">{tx.item?.name || '-'}</td>
                    <td className="px-4 py-3">
                      <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium ${TX_COLORS[tx.type] || ''}`}>
                        {tx.type === 'in' ? <ArrowUpCircle size={11} /> : tx.type === 'out' ? <ArrowDownCircle size={11} /> : <SlidersHorizontal size={11} />}
                        {t(`inventory:transaction.types.${tx.type}`, { defaultValue: tx.type })}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-gray-600 dark:text-gray-300">
                      {tx.reason ? t(`inventory:transaction.reasons.${tx.reason}`, { defaultValue: tx.reason }) : '-'}
                      {tx.treatmentCase && <span className="text-xs text-gray-400 block">{formatTreatmentCaseLabel(tx.treatmentCase)}</span>}
                    </td>
                    <td className="px-4 py-3 text-center font-semibold text-gray-900 dark:text-white">
                      {tx.quantity}
                      {tx.unit && <span className="text-xs text-gray-400 ml-1">{tx.unit.abbreviation}</span>}
                      {tx.unit && tx.quantityInBaseUnit != null && tx.quantityInBaseUnit !== tx.quantity && (
                        <span className="block text-xs text-gray-400">
                          {t('inventory:transaction.normalizedPreview', { amount: tx.quantityInBaseUnit, unit: '' })}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 hidden md:table-cell text-gray-500 dark:text-gray-400 text-xs">
                      {/* A deleted / inactive user is still a User row (the ledger FK is
                          required), so `performedBy` is present; a null one renders "-". */}
                      {tx.performedBy ? (
                        <button
                          type="button"
                          className="hover:underline text-left"
                          title={t('inventory:history.filters.filterByPerformer')}
                          onClick={() =>
                            update({
                              performedById: tx.performedBy!.id,
                              performedByName: `${tx.performedBy!.firstName} ${tx.performedBy!.lastName}`,
                            })
                          }
                        >
                          {tx.performedBy.firstName} {tx.performedBy.lastName}
                        </button>
                      ) : (
                        '-'
                      )}
                    </td>
                    <td className="px-4 py-3 hidden lg:table-cell text-gray-400 text-xs">{tx.notes || '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {current && (
        <Pager
          page={view.page}
          pageSize={TX_HISTORY_PAGE_SIZE}
          total={current.total}
          loading={loading}
          onPageChange={(page) => setView((v) => ({ ...v, page }))}
        />
      )}
    </div>
  );
}
