/**
 * LotAlerts.tsx — the "Lot / Seri / SKT" screen. Backed by the SAME
 * permission gate (inventory.expiry.read) as the sibling batch reads.
 *
 * ── EPIC-05-UX-CONV-002 ──────────────────────────────────────────────────
 * This page used to be three FIXED buckets ("expiring soon", "recalled",
 * "quarantined") over a capped, unfilterable read. Two consequences:
 *
 *   - ALREADY-EXPIRED STOCK WAS UNREACHABLE. `isExpiringSoon` deliberately
 *     excludes an expired lot (so the two buckets never double-count one
 *     batch), and nothing else on the page showed expired stock — so the one
 *     question an operator most needs to ask here, "what is already expired
 *     and still on my shelf", had no answer.
 *   - NO WAY TO FIND ONE LOT. An operator holding a physical box with a lot
 *     number printed on it had to scan 100 rows by eye.
 *
 * The three buckets survive as PRESETS over one filterable query, which is
 * strictly more than they were: same three answers, one click each, plus
 * "expired", plus an arbitrary date range, plus item / lot / serial search,
 * plus category, plus server-side sorting and paging.
 *
 * The preset counts still come from GET /inventory/batches/attention, which
 * is unchanged — the badge on each chip is the same number it always was.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Clock3, AlertTriangle, ShieldAlert, ShieldCheck, Loader2, Search, CalendarX2, Package } from 'lucide-react';
import { inventoryBatchService } from '../../services/api';
import { useClinicPreferences } from '../../context/ClinicPreferencesContext';
import { useClinic } from '../../context/ClinicContext';
import { useAuth } from '../../context/AuthContext';
import { canManageInventoryProduct } from '../../utils/permissions';
import ModuleNotEntitled, { isModuleNotEntitledError } from '../../components/inventory/ModuleNotEntitled';
import { SortableTh, ActiveFilterChips, Pager } from '../../components/inventory/ListControls';
import { CATEGORY_KEYS } from '../../components/inventory/inventoryItemShared';
import { InactiveProductBadge } from '../../components/inventory/ProductStatusSection';
import BatchLifecycleActionModal, {
  type BatchLifecycleAction,
} from '../../components/inventory/BatchLifecycleActionModal';
import {
  nextSortState,
  buildListSearchParams,
  readParam,
  readPage,
  readSortState,
  activeFilterKeys,
  type ListSortState,
} from '../../utils/listQueryState';
import type { BatchAttentionResponseDto, InventoryBatchDto } from '../../components/inventory/inventoryApiTypes';

const LOT_PAGE_SIZE = 25;

/** Nothing equal to a default is written to the URL — see utils/listQueryState.ts. */
const LOT_VIEW_DEFAULTS = { q: '', expiry: '', status: '', productStatus: '', category: '', from: '', to: '', sort: '', order: 'asc', page: 1 };

/**
 * The quick presets, in the order an operator escalates through them:
 * already gone, then closest first. `expired` and the three windows are
 * mutually exclusive VALUES of one filter, so choosing one always replaces
 * the last rather than intersecting with it.
 */
const EXPIRY_PRESETS = ['expired', '30', '60', '90'] as const;

/** Batch lifecycle values, mirroring InventoryBatch.status in schema.prisma. */
const BATCH_STATUSES = ['active', 'quarantined', 'recalled', 'depleted'] as const;

/**
 * EPIC-05-UX-CONV-001 — PRODUCT status (InventoryItem.isActive), a SEPARATE axis from the lot
 * status above. `''` (Tümü) is the default and applies no constraint — a deactivated product's
 * lots are still physical stock and still expire, so they keep appearing unless asked otherwise.
 */
const PRODUCT_STATUSES = ['active', 'inactive'] as const;

export default function LotAlerts() {
  const { t } = useTranslation(['inventory', 'common']);
  const { formatDate, formatCalendarDate } = useClinicPreferences();
  const { selectedClinicId } = useClinic();
  const { user } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();

  const [batches, setBatches] = useState<InventoryBatchDto[]>([]);
  const [total, setTotal] = useState(0);
  const [attention, setAttention] = useState<BatchAttentionResponseDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  /** EPIC-05-INV-CUSTODY-UX-RBAC-001-R2 (Section E) — the active lifecycle
   * action dialog, if any. `null` when no dialog is open. */
  const [lifecycleTarget, setLifecycleTarget] = useState<{
    batch: InventoryBatchDto;
    action: BatchLifecycleAction;
  } | null>(null);
  // Mirrors the backend gate on the three lifecycle mutations
  // (`inventory.product.manage`, PATCH .../quarantine, PATCH .../release,
  // POST /inventory/recall/register). Hiding the buttons for a role that
  // lacks it avoids offering an action that would 403; the routes
  // re-enforce it regardless.
  const canManageLifecycle = selectedClinicId && selectedClinicId !== 'all'
    ? canManageInventoryProduct(user, selectedClinicId)
    : false;

  const search = readParam(searchParams, 'q');
  const expiry = readParam(searchParams, 'expiry');
  const status = readParam(searchParams, 'status');
  const productStatusRaw = readParam(searchParams, 'productStatus');
  const productStatus = (PRODUCT_STATUSES as readonly string[]).includes(productStatusRaw) ? productStatusRaw : '';
  const category = readParam(searchParams, 'category');
  const from = readParam(searchParams, 'from');
  const to = readParam(searchParams, 'to');
  const sortState: ListSortState = readSortState(searchParams);
  const page = readPage(searchParams);
  const [searchDraft, setSearchDraft] = useState(search);

  // EPIC-05-UX-MOBILE-CLINIC-001-R2: neither `load` nor the badge-count
  // effect below depended on `selectedClinicId`, so this screen kept showing
  // the previous clinic's lots/badges after a switch via the global
  // ClinicSwitcher until a full browser refresh — the axios interceptor
  // already scopes both requests to the currently selected clinic, so
  // nothing but a re-run of each fetch was missing. `requestEpochRef` guards
  // `load` against a slower clinic-A response landing after a faster
  // clinic-B one already rendered; the badge effect already had its own
  // `cancelled` guard.
  const requestEpochRef = useRef(0);
  const load = useCallback(async () => {
    const epoch = ++requestEpochRef.current;
    setLoading(true);
    try {
      const params: Record<string, string | number> = {
        limit: LOT_PAGE_SIZE,
        offset: (page - 1) * LOT_PAGE_SIZE,
      };
      if (search) params.search = search;
      if (expiry) params.expiry = expiry;
      if (status) params.status = status;
      if (productStatus) params.productStatus = productStatus;
      if (category) params.category = category;
      if (from) params.expiryFrom = from;
      if (to) params.expiryTo = to;
      if (sortState.sort) {
        params.sort = sortState.sort;
        params.order = sortState.order;
      }
      const res = await inventoryBatchService.search(params);
      if (epoch !== requestEpochRef.current) return;
      setBatches(res.data?.batches ?? []);
      const count = Number(res.headers?.['x-total-count']);
      setTotal(Number.isFinite(count) ? count : (res.data?.total ?? 0));
    } catch (err) {
      if (epoch !== requestEpochRef.current) return;
      if (isModuleNotEntitledError(err)) setModuleDisabled(true);
    } finally {
      if (epoch === requestEpochRef.current) setLoading(false);
    }
  }, [search, expiry, status, productStatus, category, from, to, sortState.sort, sortState.order, page, selectedClinicId]);

  useEffect(() => { load(); }, [load]);

  // The preset badge counts. Same unchanged endpoint the page always used.
  useEffect(() => {
    let cancelled = false;
    inventoryBatchService
      .getAttention()
      .then((res) => { if (!cancelled) setAttention(res.data); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [selectedClinicId]);

  const updateView = useCallback(
    (values: Record<string, string | number | null>, opts?: { keepPage?: boolean }) => {
      setSearchParams(
        buildListSearchParams(searchParams, { ...values, ...(opts?.keepPage ? {} : { page: 1 }) }, LOT_VIEW_DEFAULTS),
        { replace: true },
      );
    },
    [searchParams, setSearchParams],
  );

  useEffect(() => {
    if (searchDraft === search) return;
    const timer = setTimeout(() => updateView({ q: searchDraft }), 300);
    return () => clearTimeout(timer);
  }, [searchDraft, search, updateView]);

  useEffect(() => { setSearchDraft(search); }, [search]);

  const onSortColumn = useCallback(
    (column: string) => {
      const next = nextSortState(sortState, column);
      setSearchParams(
        buildListSearchParams(searchParams, { sort: next.sort, order: next.order, page: 1 }, LOT_VIEW_DEFAULTS),
        { replace: true },
      );
    },
    [sortState, searchParams, setSearchParams],
  );

  if (moduleDisabled) return <ModuleNotEntitled />;

  const activeKeys = activeFilterKeys({ q: search, expiry, status, productStatus, category, from, to }, LOT_VIEW_DEFAULTS);
  const clearAll = () => updateView({ q: '', expiry: '', status: '', productStatus: '', category: '', from: '', to: '' });

  const chipLabel = (key: string): string => {
    switch (key) {
      case 'q': return `${t('common:search')} ${search}`;
      case 'expiry': return t(`inventory:lotAlerts.presets.${expiry}`);
      case 'status': return t(`inventory:lotAlerts.statuses.${status}`);
      case 'productStatus': return t(`inventory:productStatus.filter.${productStatus}`);
      case 'category': return t(`inventory:categories.${category}`, { defaultValue: category });
      case 'from': return `${t('inventory:shared.dateRange.from')} ${from}`;
      default: return `${t('inventory:shared.dateRange.to')} ${to}`;
    }
  };

  /** Preset badge counts, from the unchanged attention endpoint. */
  const presetCount = (preset: string): number | null => {
    if (!attention) return null;
    if (preset === '60') return attention.expiringSoon.batches.length;
    return null; // 30/90/expired have no precomputed bucket; the chip stays unbadged
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 bg-amber-100 dark:bg-amber-900 rounded-xl flex items-center justify-center">
          <Clock3 size={20} className="text-amber-600 dark:text-amber-400" />
        </div>
        <div>
          <h1 className="text-xl font-bold text-gray-900 dark:text-white">{t('inventory:lotAlerts.title')}</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400">{t('inventory:lotAlerts.subtitle')}</p>
        </div>
      </div>

      {/* Presets — the three original buckets, plus the "already expired" one
          the page could not previously answer. Each is one value of one
          filter, so a second click always replaces the first. */}
      <div className="flex flex-wrap items-center gap-2">
        {EXPIRY_PRESETS.map((preset) => {
          const count = presetCount(preset);
          const active = expiry === preset;
          return (
            <button
              key={preset}
              type="button"
              onClick={() => updateView({ expiry: active ? '' : preset, status: '' })}
              className={`inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium rounded-lg border ${
                active
                  ? 'border-amber-500 bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300'
                  : 'border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700'
              }`}
            >
              {preset === 'expired' ? <CalendarX2 size={14} /> : <Clock3 size={14} />}
              {t(`inventory:lotAlerts.presets.${preset}`)}
              {count !== null && <span className="opacity-70">({count})</span>}
            </button>
          );
        })}
        {(['recalled', 'quarantined'] as const).map((s) => {
          const active = status === s;
          const count = attention ? attention[s].batches.length : null;
          return (
            <button
              key={s}
              type="button"
              onClick={() => updateView({ status: active ? '' : s, expiry: '' })}
              className={`inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium rounded-lg border ${
                active
                  ? 'border-red-400 bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300'
                  : 'border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700'
              }`}
            >
              {s === 'recalled' ? <AlertTriangle size={14} /> : <ShieldAlert size={14} />}
              {t(`inventory:lotAlerts.tabs.${s}`)}
              {count !== null && <span className="opacity-70">({count})</span>}
            </button>
          );
        })}
      </div>

      {/* Filters */}
      <div className="flex flex-col sm:flex-row gap-3">
        <div className="relative flex-1">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input
            type="text"
            value={searchDraft}
            onChange={(e) => setSearchDraft(e.target.value)}
            placeholder={t('inventory:lotAlerts.filters.searchPlaceholder')}
            className="w-full pl-9 pr-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
          />
        </div>
        <select
          value={category}
          onChange={(e) => updateView({ category: e.target.value })}
          aria-label={t('inventory:itemForm.fields.category')}
          className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
        >
          <option value="">{t('inventory:filters.allCategories')}</option>
          {CATEGORY_KEYS.map((v) => (
            <option key={v} value={v}>{t(`inventory:categories.${v}`, { defaultValue: v })}</option>
          ))}
        </select>
        <select
          value={status}
          onChange={(e) => updateView({ status: e.target.value })}
          aria-label={t('inventory:lotAlerts.filters.status')}
          className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
        >
          <option value="">{t('inventory:lotAlerts.filters.allStatuses')}</option>
          {BATCH_STATUSES.map((v) => (
            <option key={v} value={v}>{t(`inventory:lotAlerts.statuses.${v}`)}</option>
          ))}
        </select>
        {/* PRODUCT status — its own control, never merged with the lot status above. */}
        <select
          value={productStatus}
          onChange={(e) => updateView({ productStatus: e.target.value })}
          aria-label={t('inventory:filters.productStatus')}
          className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
        >
          <option value="">{t('inventory:productStatus.filter.all')}</option>
          {PRODUCT_STATUSES.map((v) => (
            <option key={v} value={v}>{t(`inventory:productStatus.filter.${v}`)}</option>
          ))}
        </select>
        <label className="flex items-center gap-1 text-xs text-gray-500 dark:text-gray-400">
          {t('inventory:shared.dateRange.from')}
          <input
            type="date" value={from} max={to || undefined}
            onChange={(e) => updateView({ from: e.target.value, expiry: '' })}
            className="border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
          />
        </label>
        <label className="flex items-center gap-1 text-xs text-gray-500 dark:text-gray-400">
          {t('inventory:shared.dateRange.to')}
          <input
            type="date" value={to} min={from || undefined}
            onChange={(e) => updateView({ to: e.target.value, expiry: '' })}
            className="border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
          />
        </label>
      </div>

      <ActiveFilterChips
        chips={activeKeys.map((key) => ({ key, label: chipLabel(key) }))}
        onClear={(key) => updateView({ [key]: '' })}
        onClearAll={clearAll}
      />

      {loading && batches.length === 0 ? (
        <div className="flex items-center justify-center py-16 text-gray-400"><Loader2 className="animate-spin" size={24} /></div>
      ) : batches.length === 0 ? (
        <div className="card p-6 text-center text-gray-500 dark:text-gray-400">
          <Package size={36} className="mx-auto mb-3 opacity-40" />
          {activeKeys.length > 0 ? (
            <>
              <p>{t('inventory:lotAlerts.emptyFiltered')}</p>
              <button
                type="button"
                onClick={clearAll}
                className="mt-3 px-3 py-1.5 text-sm rounded-lg border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                {t('inventory:shared.filters.clearAll')}
              </button>
            </>
          ) : (
            <p>{t('inventory:lotAlerts.empty')}</p>
          )}
        </div>
      ) : (
        <>
          <div className="card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-gray-50 dark:bg-gray-700/50 text-xs text-gray-500 dark:text-gray-400 uppercase tracking-wide">
                  <tr>
                    <SortableTh label={t('inventory:itemForm.fields.name')} column="item" state={sortState} onSort={onSortColumn} />
                    <SortableTh label={t('inventory:lotAlerts.lotOrSerial')} column="lotNo" state={sortState} onSort={onSortColumn} />
                    <SortableTh label={t('inventory:transaction.fields.quantity')} column="quantity" state={sortState} onSort={onSortColumn} align="right" />
                    <SortableTh label={t('inventory:batches.fields.expiryDate')} column="expiryDate" state={sortState} onSort={onSortColumn} />
                    <SortableTh label={t('inventory:lotAlerts.filters.status')} column="status" state={sortState} onSort={onSortColumn} align="center" />
                    {canManageLifecycle && (
                      <th className="px-4 py-3 text-right">{t('common:actions')}</th>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                  {batches.map((b) => {
                    // Frontend hides an impossible action based on the row's
                    // OWN current status; the backend remains authoritative
                    // (PATCH .../quarantine and .../release each re-check the
                    // real current status under the row's own transaction —
                    // see routes/inventoryBatches.ts). A `recalled` lot is
                    // terminal here: no action is offered for it.
                    const canQuarantine = b.status === 'active';
                    const canRelease = b.status === 'quarantined';
                    const canRecall = b.status === 'active' || b.status === 'quarantined';
                    return (
                    <tr key={b.id} className={`hover:bg-gray-50 dark:hover:bg-gray-700/30 ${b.isExpired ? 'bg-red-50/50 dark:bg-red-900/10' : ''}`}>
                      <td className="px-4 py-3 text-gray-900 dark:text-white">
                        <span className="inline-flex flex-wrap items-center gap-1.5">
                          {b.item?.name ?? '—'}
                          <InactiveProductBadge isActive={b.item?.isActive} />
                        </span>
                      </td>
                      <td className="px-4 py-3 text-gray-700 dark:text-gray-300">{b.lotNo || b.serialNo || '—'}</td>
                      <td className="px-4 py-3 text-right text-gray-700 dark:text-gray-300 tabular-nums">{b.quantity}</td>
                      <td className="px-4 py-3 text-gray-500 dark:text-gray-400">
                        {b.expiryDate ? formatCalendarDate(b.expiryDate) : '—'}
                        {b.isExpired && (
                          <span className="ml-2 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-red-100 text-red-700 dark:bg-red-900 dark:text-red-200">
                            {t('inventory:batches.expiredBadge')}
                          </span>
                        )}
                        {!b.isExpired && b.isExpiringSoon && (
                          <span className="ml-2 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-100 text-amber-700 dark:bg-amber-900 dark:text-amber-200">
                            {t('inventory:batches.expiringSoonBadge')}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-center text-xs text-gray-500 dark:text-gray-400">
                        {t(`inventory:lotAlerts.statuses.${b.status}`, { defaultValue: b.status })}
                      </td>
                      {canManageLifecycle && (
                        <td className="px-4 py-3">
                          <div className="flex items-center justify-end gap-2">
                            {canQuarantine && (
                              <button
                                type="button"
                                onClick={() => setLifecycleTarget({ batch: b, action: 'quarantine' })}
                                className="inline-flex items-center gap-1 rounded-lg border border-gray-200 dark:border-gray-600 px-2.5 py-1.5 text-xs font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700/50"
                              >
                                <ShieldAlert size={14} />
                                {t('inventory:lotAlerts.actions.quarantine.button')}
                              </button>
                            )}
                            {canRelease && (
                              <button
                                type="button"
                                onClick={() => setLifecycleTarget({ batch: b, action: 'release' })}
                                className="inline-flex items-center gap-1 rounded-lg border border-gray-200 dark:border-gray-600 px-2.5 py-1.5 text-xs font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700/50"
                              >
                                <ShieldCheck size={14} />
                                {t('inventory:lotAlerts.actions.release.button')}
                              </button>
                            )}
                            {canRecall && (
                              <button
                                type="button"
                                onClick={() => setLifecycleTarget({ batch: b, action: 'recall' })}
                                className="inline-flex items-center gap-1 rounded-lg border border-red-200 dark:border-red-800 px-2.5 py-1.5 text-xs font-medium text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-900/30"
                              >
                                <AlertTriangle size={14} />
                                {t('inventory:lotAlerts.actions.recall.button')}
                              </button>
                            )}
                          </div>
                        </td>
                      )}
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          <Pager
            page={page}
            pageSize={LOT_PAGE_SIZE}
            total={total}
            loading={loading}
            onPageChange={(next) => updateView({ page: next }, { keepPage: true })}
          />
        </>
      )}

      {lifecycleTarget && (
        <BatchLifecycleActionModal
          batch={lifecycleTarget.batch}
          action={lifecycleTarget.action}
          onClose={() => setLifecycleTarget(null)}
          onSuccess={() => {
            setLifecycleTarget(null);
            load();
          }}
        />
      )}
    </div>
  );
}
