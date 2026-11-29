/**
 * PurchaseInvoices.tsx — US-05.4 purchase invoice list + creator.
 *
 * ── EPIC-05-UX-CONV-002 ──────────────────────────────────────────────────
 * Three changes, all of them user-facing rather than domain changes:
 *
 *  1. TERMINOLOGY. The primary action said "Yeni Taslak" — a word about the
 *     system's own lifecycle, not about what the operator is doing. It is now
 *     "Yeni Alış Faturası". The DOMAIN is untouched: the row is still created
 *     with `status: 'draft'`, stock and supplier debt still move only at
 *     approval, and no backend status or enum was renamed. The save button
 *     therefore still says "Taslağı Kaydet" — that IS what it does, and
 *     hiding the draft step behind a "Create" button would promise a
 *     stock-affecting write this action does not perform.
 *
 *  2. MULTI-LINE. The creator moved to components/inventory/
 *     PurchaseInvoiceFormModal.tsx, which collects N lines instead of one.
 *     See that file's header for why one line was a correctness problem and
 *     not merely a convenience one.
 *
 *  3. LIST CONTROLS. Supplier, status, date range, amount range and search
 *     are QUERY parameters, sorting is server-side, and the page state lives
 *     in the URL. An invoice list only grows, so filtering it in the browser
 *     was never going to hold.
 *
 * GET/POST /api/purchase-invoices. Approve and cancel live on the detail
 * screen (PurchaseInvoiceDetail.tsx).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Receipt, Plus, Search, SlidersHorizontal } from 'lucide-react';
import { purchaseInvoiceService, supplierService } from '../../services/api';
import { useClinicPreferences } from '../../context/ClinicPreferencesContext';
import { useClinic } from '../../context/ClinicContext';
import { getLocalizedErrorMessage } from '../../utils/errors';
import ModuleNotEntitled, { isModuleNotEntitledError } from '../../components/inventory/ModuleNotEntitled';
import PurchaseInvoiceFormModal, { type PurchaseInvoiceCreatePayload } from '../../components/inventory/PurchaseInvoiceFormModal';
import SearchableSelect, { type SearchableOption } from '../../components/inventory/SearchableSelect';
import { SortableTh, ActiveFilterChips, Pager } from '../../components/inventory/ListControls';
import {
  nextSortState,
  buildListSearchParams,
  readParam,
  readPage,
  readSortState,
  activeFilterKeys,
  type ListSortState,
} from '../../utils/listQueryState';
import type { PurchaseInvoiceDto, PurchaseInvoiceStatus, SupplierDto } from '../../components/inventory/inventoryApiTypes';

const STATUS_COLORS: Record<PurchaseInvoiceStatus, string> = {
  draft: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-200',
  approved: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200',
  cancelled: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
};

const INVOICE_STATUSES: PurchaseInvoiceStatus[] = ['draft', 'approved', 'cancelled'];

/**
 * EPIC-05-INV-PROC-CONSISTENCY-001 (D2) — compact "first 2-3 product names +
 * N ürün" summary, same overflow convention as payments.json's
 * `moreInstallments` (see PaymentPlanForm.tsx). Reads only `itemNames`
 * (capped to 3 server-side) and `itemCount` — never triggers a per-row fetch.
 */
function itemsSummaryText(inv: PurchaseInvoiceDto, t: (key: string, opts?: any) => string): string {
  const names = inv.itemNames ?? [];
  if (names.length === 0) return '';
  const extra = (inv.itemCount ?? names.length) - names.length;
  return extra > 0 ? `${names.join(', ')} ${t('inventory:purchaseInvoices.moreItems', { count: extra })}` : names.join(', ');
}

const INVOICE_PAGE_SIZE = 25;

/** Nothing equal to a default is written to the URL — see utils/listQueryState.ts. */
const INVOICE_VIEW_DEFAULTS = {
  q: '', supplierId: '', status: '', from: '', to: '', amountMin: '', amountMax: '',
  sort: '', order: 'asc', page: 1,
};

export default function PurchaseInvoices() {
  const { t } = useTranslation(['inventory', 'common']);
  const navigate = useNavigate();
  const { formatCurrency, formatDate } = useClinicPreferences();
  const { selectedClinicId } = useClinic();
  const [searchParams, setSearchParams] = useSearchParams();

  const [invoices, setInvoices] = useState<PurchaseInvoiceDto[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [supplierName, setSupplierName] = useState('');

  const search = readParam(searchParams, 'q');
  const supplierId = readParam(searchParams, 'supplierId');
  const status = readParam(searchParams, 'status');
  const from = readParam(searchParams, 'from');
  const to = readParam(searchParams, 'to');
  const amountMin = readParam(searchParams, 'amountMin');
  const amountMax = readParam(searchParams, 'amountMax');
  const sortState: ListSortState = readSortState(searchParams);
  const page = readPage(searchParams);
  const [searchDraft, setSearchDraft] = useState(search);

  // EPIC-05-UX-MOBILE-CLINIC-001-R2: `load` did not depend on
  // `selectedClinicId`, so this list kept showing the previous clinic's
  // invoices after a switch via the global ClinicSwitcher until a full
  // browser refresh — the axios interceptor already scopes the request to
  // the currently selected clinic, so nothing but a re-run of this fetch was
  // missing. `requestEpochRef` guards against a slower clinic-A response
  // landing after a faster clinic-B one already rendered.
  const requestEpochRef = useRef(0);
  const load = useCallback(async () => {
    const epoch = ++requestEpochRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const params: Record<string, string | number> = {
        limit: INVOICE_PAGE_SIZE,
        offset: (page - 1) * INVOICE_PAGE_SIZE,
      };
      if (search) params.search = search;
      if (supplierId) params.supplierId = supplierId;
      if (status) params.status = status;
      if (from) params.from = from;
      if (to) params.to = to;
      if (amountMin) params.amountMin = amountMin;
      if (amountMax) params.amountMax = amountMax;
      if (sortState.sort) {
        params.sort = sortState.sort;
        params.order = sortState.order;
      }
      const res = await purchaseInvoiceService.getAll(params);
      if (epoch !== requestEpochRef.current) return;
      const rows = Array.isArray(res.data) ? res.data : res.data?.invoices ?? [];
      setInvoices(rows);
      const count = Number(res.headers?.['x-total-count']);
      setTotal(Number.isFinite(count) ? count : rows.length);
    } catch (err) {
      if (epoch !== requestEpochRef.current) return;
      if (isModuleNotEntitledError(err)) {
        setModuleDisabled(true);
      } else {
        // A failed fresh request must not leave the previous rows looking like
        // confirmed current data: drop them and say the load failed. The
        // resolver only ever returns a localized code message or this fallback.
        setInvoices([]);
        setTotal(0);
        setLoadError(getLocalizedErrorMessage(err, t('inventory:purchaseInvoices.loadFailed')));
      }
    } finally {
      if (epoch === requestEpochRef.current) setLoading(false);
    }
  }, [search, supplierId, status, from, to, amountMin, amountMax, sortState.sort, sortState.order, page, selectedClinicId, t]);

  useEffect(() => { load(); }, [load]);

  const updateView = useCallback(
    (values: Record<string, string | number | null>, opts?: { keepPage?: boolean }) => {
      setSearchParams(
        buildListSearchParams(
          searchParams,
          { ...values, ...(opts?.keepPage ? {} : { page: 1 }) },
          INVOICE_VIEW_DEFAULTS,
        ),
        { replace: true },
      );
    },
    [searchParams, setSearchParams],
  );

  // EPIC-05-UX-MOBILE-CLINIC-001-R2 — a supplier filter is chosen from THIS
  // clinic's own supplier directory (the SearchableSelect below); a
  // supplierId selected under clinic A means nothing under clinic B and must
  // not silently keep filtering the newly-loaded clinic-B list. Only fires
  // when a filter is actually active, so an ordinary clinic switch with no
  // supplier chosen never touches the URL.
  useEffect(() => {
    if (!supplierId) return;
    setSupplierName('');
    updateView({ supplierId: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedClinicId]);

  useEffect(() => {
    if (searchDraft === search) return;
    const timer = setTimeout(() => updateView({ q: searchDraft }), 300);
    return () => clearTimeout(timer);
  }, [searchDraft, search, updateView]);

  useEffect(() => { setSearchDraft(search); }, [search]);

  const fetchSuppliers = useCallback(async (query: string): Promise<SearchableOption[]> => {
    const res = await supplierService.getAll({ search: query || undefined, limit: 20 });
    const rows: SupplierDto[] = Array.isArray(res.data) ? res.data : res.data?.suppliers ?? [];
    return rows.map((s) => ({ id: s.id, label: s.name, sublabel: s.contactName ?? undefined }));
  }, []);

  const onSortColumn = useCallback(
    (column: string) => {
      const next = nextSortState(sortState, column);
      setSearchParams(
        buildListSearchParams(searchParams, { sort: next.sort, order: next.order, page: 1 }, INVOICE_VIEW_DEFAULTS),
        { replace: true },
      );
    },
    [sortState, searchParams, setSearchParams],
  );

  const handleCreate = async (payload: PurchaseInvoiceCreatePayload) => {
    // ATOMIC BY CONSTRUCTION: one POST carries every line, and the backend
    // creates the invoice and all of its lines in a single nested Prisma
    // create. There is no client-side loop that could leave an invoice
    // holding three of five lines because the fourth was rejected.
    const res = await purchaseInvoiceService.create(payload);
    setShowForm(false);
    const newId = res.data?.id;
    if (newId) navigate(`/inventory/purchase-invoices/${newId}`);
    else load();
  };

  const filterValues = { q: search, supplierId, status, from, to, amountMin, amountMax };
  const activeKeys = activeFilterKeys(filterValues, INVOICE_VIEW_DEFAULTS);
  const chipLabel = (key: string): string => {
    switch (key) {
      case 'q': return `${t('common:search')} ${search}`;
      case 'supplierId': return supplierName || t('inventory:purchaseInvoices.fields.supplier');
      case 'status': return t(`inventory:purchaseInvoices.status.${status}`);
      case 'from': return `${t('inventory:shared.dateRange.from')} ${from}`;
      case 'to': return `${t('inventory:shared.dateRange.to')} ${to}`;
      case 'amountMin': return `${t('inventory:purchaseInvoices.filters.amountMin')} ${amountMin}`;
      default: return `${t('inventory:purchaseInvoices.filters.amountMax')} ${amountMax}`;
    }
  };

  if (moduleDisabled) return <ModuleNotEntitled />;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 bg-blue-100 dark:bg-blue-900 rounded-xl flex items-center justify-center">
            <Receipt size={20} className="text-blue-600 dark:text-blue-400" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-gray-900 dark:text-white">{t('inventory:purchaseInvoices.title')}</h1>
            <p className="text-sm text-gray-500 dark:text-gray-400">{t('inventory:purchaseInvoices.subtitle')}</p>
          </div>
        </div>
        {/* No longer disabled on an empty item list: the item picker is a
            server-searched select now, so "we have not loaded any items" is
            not a reason to withhold the action. The form's own validation
            still refuses an invoice with no line. */}
        <button
          onClick={() => setShowForm(true)}
          className="flex items-center gap-2 px-4 py-2 bg-blue-600 text-white text-sm rounded-lg hover:bg-blue-700 shrink-0"
        >
          <Plus size={16} /> {t('inventory:purchaseInvoices.newInvoice')}
        </button>
      </div>

      {/* Filters — the three most common inline, the rest behind a toggle. */}
      <div className="space-y-3">
        <div className="flex flex-col sm:flex-row gap-3">
          <div className="relative flex-1">
            <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              type="text"
              value={searchDraft}
              onChange={(e) => setSearchDraft(e.target.value)}
              placeholder={t('inventory:purchaseInvoices.filters.searchPlaceholder')}
              className="w-full pl-9 pr-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
            />
          </div>
          <SearchableSelect
            className="sm:w-56"
            value={supplierId}
            selectedLabel={supplierName}
            ariaLabel={t('inventory:purchaseInvoices.fields.supplier')}
            placeholder={t('inventory:purchaseInvoices.filters.allSuppliers')}
            fetchOptions={fetchSuppliers}
            onChange={(id, option) => { setSupplierName(option?.label ?? ''); updateView({ supplierId: id }); }}
          />
          <select
            value={status}
            onChange={(e) => updateView({ status: e.target.value })}
            aria-label={t('inventory:purchaseInvoices.fields.status')}
            className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
          >
            <option value="">{t('inventory:purchaseInvoices.filters.allStatuses')}</option>
            {INVOICE_STATUSES.map((s) => (
              <option key={s} value={s}>{t(`inventory:purchaseInvoices.status.${s}`)}</option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            aria-expanded={showAdvanced}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-sm rounded-lg border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 shrink-0"
          >
            <SlidersHorizontal size={14} /> {t('inventory:shared.filters.title')}
          </button>
        </div>

        {showAdvanced && (
          <div className="card p-3 grid grid-cols-2 sm:grid-cols-4 gap-3">
            <label className="flex flex-col text-xs text-gray-500 dark:text-gray-400">
              {t('inventory:shared.dateRange.from')}
              <input
                type="date" value={from} max={to || undefined}
                onChange={(e) => updateView({ from: e.target.value })}
                className="mt-1 border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              />
            </label>
            <label className="flex flex-col text-xs text-gray-500 dark:text-gray-400">
              {t('inventory:shared.dateRange.to')}
              <input
                type="date" value={to} min={from || undefined}
                onChange={(e) => updateView({ to: e.target.value })}
                className="mt-1 border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              />
            </label>
            <label className="flex flex-col text-xs text-gray-500 dark:text-gray-400">
              {t('inventory:purchaseInvoices.filters.amountMin')}
              <input
                type="number" min={0} step="0.01" value={amountMin}
                onChange={(e) => updateView({ amountMin: e.target.value })}
                className="mt-1 border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              />
            </label>
            <label className="flex flex-col text-xs text-gray-500 dark:text-gray-400">
              {t('inventory:purchaseInvoices.filters.amountMax')}
              <input
                type="number" min={0} step="0.01" value={amountMax}
                onChange={(e) => updateView({ amountMax: e.target.value })}
                className="mt-1 border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              />
            </label>
          </div>
        )}

        <ActiveFilterChips
          chips={activeKeys.map((key) => ({ key, label: chipLabel(key) }))}
          onClear={(key) => { if (key === 'supplierId') setSupplierName(''); updateView({ [key]: '' }); }}
          onClearAll={() => { setSupplierName(''); updateView({ q: '', supplierId: '', status: '', from: '', to: '', amountMin: '', amountMax: '' }); }}
        />
      </div>

      {loadError && !loading ? (
        <div role="alert" className="card p-6 text-center text-red-600 dark:text-red-400">{loadError}</div>
      ) : loading && invoices.length === 0 ? (
        <div className="text-center py-12 text-gray-500 dark:text-gray-400">{t('common:loading')}</div>
      ) : invoices.length === 0 ? (
        <div className="card p-6 text-center text-gray-500 dark:text-gray-400">
          <Receipt size={36} className="mx-auto mb-3 opacity-40" />
          {/* "No invoices at all" and "no invoices matching your filter" are
              different situations and get different text — the second one
              also gets a way out. */}
          {activeKeys.length > 0 ? (
            <>
              <p>{t('inventory:purchaseInvoices.emptyFiltered')}</p>
              <button
                type="button"
                onClick={() => { setSupplierName(''); updateView({ q: '', supplierId: '', status: '', from: '', to: '', amountMin: '', amountMax: '' }); }}
                className="mt-3 px-3 py-1.5 text-sm rounded-lg border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                {t('inventory:shared.filters.clearAll')}
              </button>
            </>
          ) : (
            <p>{t('inventory:purchaseInvoices.empty')}</p>
          )}
        </div>
      ) : (
        <>
          {/* Mobile card list (< sm) — same `invoices` data as the table
              below. A long supplier name wrapped to several lines while the
              Toplam/Durum columns scrolled off-screen on a phone. */}
          <div className="sm:hidden space-y-3">
            {invoices.map((inv) => (
              <Link
                key={inv.id}
                to={`/inventory/purchase-invoices/${inv.id}`}
                className="card p-4 space-y-2 block hover:bg-gray-50 dark:hover:bg-gray-700/30"
              >
                <div className="flex items-start justify-between gap-2">
                  <span className="font-medium text-blue-600 dark:text-blue-400">{inv.invoiceNo}</span>
                  <span className={`shrink-0 inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${STATUS_COLORS[inv.status]}`}>
                    {t(`inventory:purchaseInvoices.status.${inv.status}`)}
                  </span>
                </div>
                <p className="text-sm text-gray-700 dark:text-gray-300 break-words">{inv.supplier?.name || '—'}</p>
                {itemsSummaryText(inv, t) && (
                  <p className="text-xs text-gray-500 dark:text-gray-400 break-words">{itemsSummaryText(inv, t)}</p>
                )}
                <div className="flex items-center justify-between text-sm">
                  <span className="text-gray-500 dark:text-gray-400">{formatDate(inv.invoiceDate)}</span>
                  <span className="font-medium text-gray-900 dark:text-white">{formatCurrency(inv.total)}</span>
                </div>
              </Link>
            ))}
          </div>

          {/* Table (>= sm) */}
          <div className="hidden sm:block card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-gray-50 dark:bg-gray-700/50 text-xs text-gray-500 dark:text-gray-400 uppercase tracking-wide">
                  <tr>
                    <SortableTh label={t('inventory:purchaseInvoices.fields.invoiceNo')} column="invoiceNo" state={sortState} onSort={onSortColumn} />
                    <SortableTh label={t('inventory:purchaseInvoices.fields.supplier')} column="supplier" state={sortState} onSort={onSortColumn} />
                    <th className="px-4 py-3 text-left">{t('inventory:purchaseInvoices.fields.items')}</th>
                    <SortableTh label={t('inventory:purchaseInvoices.fields.invoiceDate')} column="invoiceDate" state={sortState} onSort={onSortColumn} />
                    <SortableTh label={t('inventory:purchaseInvoices.fields.total')} column="total" state={sortState} onSort={onSortColumn} align="right" />
                    <SortableTh label={t('inventory:purchaseInvoices.fields.status')} column="status" state={sortState} onSort={onSortColumn} align="center" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                  {invoices.map((inv) => (
                    <tr key={inv.id} className="hover:bg-gray-50 dark:hover:bg-gray-700/30">
                      <td className="px-4 py-3">
                        <Link to={`/inventory/purchase-invoices/${inv.id}`} className="font-medium text-blue-600 dark:text-blue-400 hover:underline">
                          {inv.invoiceNo}
                        </Link>
                      </td>
                      <td className="px-4 py-3 text-gray-700 dark:text-gray-300">{inv.supplier?.name || '—'}</td>
                      <td className="px-4 py-3 text-gray-500 dark:text-gray-400 max-w-xs truncate" title={itemsSummaryText(inv, t)}>
                        {itemsSummaryText(inv, t) || '—'}
                      </td>
                      <td className="px-4 py-3 text-gray-500 dark:text-gray-400">{formatDate(inv.invoiceDate)}</td>
                      <td className="px-4 py-3 text-right text-gray-900 dark:text-white font-medium tabular-nums">{formatCurrency(inv.total)}</td>
                      <td className="px-4 py-3 text-center">
                        <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${STATUS_COLORS[inv.status]}`}>
                          {t(`inventory:purchaseInvoices.status.${inv.status}`)}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <Pager
            page={page}
            pageSize={INVOICE_PAGE_SIZE}
            total={total}
            loading={loading}
            onPageChange={(next) => updateView({ page: next }, { keepPage: true })}
          />
        </>
      )}

      {showForm && (
        <PurchaseInvoiceFormModal
          onCreate={handleCreate}
          onClose={() => setShowForm(false)}
        />
      )}
    </div>
  );
}
