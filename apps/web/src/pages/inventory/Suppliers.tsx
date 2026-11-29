/**
 * Suppliers.tsx — US-05.4 supplier directory (light-touch per the contract:
 * "build the screens, keep them simple"). GET/POST/PUT /api/suppliers.
 *
 * Field names and the raw-array response shape are copied from the actual
 * server/src/routes/suppliers.ts (landed by WS-E in this same checkout while
 * this page was being built): taxNumber/taxOffice/paymentTermDays, not a
 * generic "taxId"; GET returns the array directly.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { Truck, Plus, Pencil, Search } from 'lucide-react';
import { supplierService } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { useClinic } from '../../context/ClinicContext';
import { canManageInventory } from '../../utils/permissions';
import ModuleNotEntitled, { isModuleNotEntitledError } from '../../components/inventory/ModuleNotEntitled';
import SupplierFormModal, { type SupplierForm } from '../../components/inventory/SupplierFormModal';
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
import type { SupplierDto } from '../../components/inventory/inventoryApiTypes';

const SUPPLIER_PAGE_SIZE = 25;

/** Nothing equal to a default is written to the URL — see utils/listQueryState.ts. */
const SUPPLIER_VIEW_DEFAULTS = { q: '', status: '', sort: '', order: 'asc', page: 1 };

/**
 * The supplier lifecycle, as `routes/suppliers.ts` models it. There is
 * deliberately NO delete route — a supplier referenced by an invoice must
 * never vanish — so "pasif" is the end state, and the filter offers it
 * explicitly rather than pretending inactive suppliers do not exist.
 */
const SUPPLIER_STATUSES = ['active', 'inactive'] as const;

export default function Suppliers() {
  const { t } = useTranslation(['inventory', 'common']);
  const { user } = useAuth();
  const isAdmin = canManageInventory(user);
  const { selectedClinicId } = useClinic();
  const [searchParams, setSearchParams] = useSearchParams();

  const [suppliers, setSuppliers] = useState<SupplierDto[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [editSupplier, setEditSupplier] = useState<SupplierDto | null>(null);

  const search = readParam(searchParams, 'q');
  // '' means the route's own default, which is active-only. 'inactive' asks
  // for the deactivated ones; the backend takes `isActive` as a boolean, so
  // this maps rather than passing the word through.
  const status = readParam(searchParams, 'status');
  const sortState: ListSortState = readSortState(searchParams);
  const page = readPage(searchParams);
  const [searchDraft, setSearchDraft] = useState(search);

  // EPIC-05-UX-MOBILE-CLINIC-001-R2: `load` did not depend on
  // `selectedClinicId`, so this directory kept showing the previous clinic's
  // suppliers after a switch via the global ClinicSwitcher until a full
  // browser refresh — the axios interceptor already scopes the request to
  // the currently selected clinic, so nothing but a re-run of this fetch was
  // missing. `requestEpochRef` guards against a slower clinic-A response
  // landing after a faster clinic-B one already rendered.
  const requestEpochRef = useRef(0);
  const load = useCallback(async () => {
    const epoch = ++requestEpochRef.current;
    setLoading(true);
    try {
      const params: Record<string, string | number> = {
        limit: SUPPLIER_PAGE_SIZE,
        offset: (page - 1) * SUPPLIER_PAGE_SIZE,
      };
      if (search) params.search = search;
      if (status) params.isActive = status === 'active' ? 'true' : 'false';
      if (sortState.sort) {
        params.sort = sortState.sort;
        params.order = sortState.order;
      }
      const res = await supplierService.getAll(params);
      if (epoch !== requestEpochRef.current) return;
      const rows = Array.isArray(res.data) ? res.data : res.data?.suppliers ?? [];
      setSuppliers(rows);
      const count = Number(res.headers?.['x-total-count']);
      setTotal(Number.isFinite(count) ? count : rows.length);
    } catch (err) {
      if (epoch !== requestEpochRef.current) return;
      if (isModuleNotEntitledError(err)) setModuleDisabled(true);
    } finally {
      if (epoch === requestEpochRef.current) setLoading(false);
    }
  }, [search, status, sortState.sort, sortState.order, page, selectedClinicId]);

  useEffect(() => { load(); }, [load]);

  const updateView = useCallback(
    (values: Record<string, string | number | null>, opts?: { keepPage?: boolean }) => {
      setSearchParams(
        buildListSearchParams(searchParams, { ...values, ...(opts?.keepPage ? {} : { page: 1 }) }, SUPPLIER_VIEW_DEFAULTS),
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
        buildListSearchParams(searchParams, { sort: next.sort, order: next.order, page: 1 }, SUPPLIER_VIEW_DEFAULTS),
        { replace: true },
      );
    },
    [sortState, searchParams, setSearchParams],
  );

  const handleSave = async (data: SupplierForm) => {
    const payload = {
      name: data.name,
      contactName: data.contactName || null,
      phone: data.phone || null,
      email: data.email || null,
      address: data.address || null,
      taxNumber: data.taxNumber || null,
      taxOffice: data.taxOffice || null,
      paymentTermDays: data.paymentTermDays !== '' ? Number(data.paymentTermDays) : null,
      notes: data.notes || null,
      isActive: data.isActive,
    };
    if (editSupplier) await supplierService.update(editSupplier.id, payload);
    else await supplierService.create(payload);
    setEditSupplier(null);
    setShowForm(false);
    load();
  };

  const activeKeys = activeFilterKeys({ q: search, status }, SUPPLIER_VIEW_DEFAULTS);
  const clearAll = () => updateView({ q: '', status: '' });

  if (moduleDisabled) return <ModuleNotEntitled />;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 bg-blue-100 dark:bg-blue-900 rounded-xl flex items-center justify-center">
            <Truck size={20} className="text-blue-600 dark:text-blue-400" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-gray-900 dark:text-white">{t('inventory:suppliers.title')}</h1>
            <p className="text-sm text-gray-500 dark:text-gray-400">{t('inventory:suppliers.subtitle')}</p>
          </div>
        </div>
        {isAdmin && (
          <button onClick={() => { setEditSupplier(null); setShowForm(true); }} className="flex items-center gap-2 px-4 py-2 bg-blue-600 text-white text-sm rounded-lg hover:bg-blue-700 shrink-0">
            <Plus size={16} /> {t('inventory:suppliers.newSupplier')}
          </button>
        )}
      </div>

      {/* Filters — search is SERVER-side (routes/suppliers.ts already matched
          name/contact/tax number), so it searches the whole directory rather
          than the page currently loaded. */}
      <div className="space-y-3">
        <div className="flex flex-col sm:flex-row gap-3">
          <div className="relative flex-1">
            <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              type="text"
              value={searchDraft}
              onChange={(e) => setSearchDraft(e.target.value)}
              placeholder={t('inventory:suppliers.filters.searchPlaceholder')}
              className="w-full pl-9 pr-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
            />
          </div>
          <select
            value={status}
            onChange={(e) => updateView({ status: e.target.value })}
            aria-label={t('inventory:suppliers.filters.status')}
            className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
          >
            <option value="">{t('inventory:suppliers.filters.defaultStatus')}</option>
            {SUPPLIER_STATUSES.map((v) => (
              <option key={v} value={v}>{t(`inventory:suppliers.filters.statuses.${v}`)}</option>
            ))}
          </select>
        </div>

        <ActiveFilterChips
          chips={activeKeys.map((key) => ({
            key,
            label: key === 'q' ? `${t('common:search')} ${search}` : t(`inventory:suppliers.filters.statuses.${status}`),
          }))}
          onClear={(key) => updateView({ [key]: '' })}
          onClearAll={clearAll}
        />
      </div>

      {loading && suppliers.length === 0 ? (
        <div className="text-center py-12 text-gray-500 dark:text-gray-400">{t('common:loading')}</div>
      ) : suppliers.length === 0 ? (
        <div className="card p-6 text-center text-gray-500 dark:text-gray-400">
          <Truck size={36} className="mx-auto mb-3 opacity-40" />
          {activeKeys.length > 0 ? (
            <>
              <p>{t('inventory:suppliers.emptyFiltered')}</p>
              <button
                type="button"
                onClick={clearAll}
                className="mt-3 px-3 py-1.5 text-sm rounded-lg border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                {t('inventory:shared.filters.clearAll')}
              </button>
            </>
          ) : (
            <p>{t('inventory:suppliers.empty')}</p>
          )}
        </div>
      ) : (
        <>
          <div className="card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-gray-50 dark:bg-gray-700/50 text-xs text-gray-500 dark:text-gray-400 uppercase tracking-wide">
                  <tr>
                    <SortableTh label={t('inventory:suppliers.fields.name')} column="name" state={sortState} onSort={onSortColumn} />
                    <SortableTh label={t('inventory:suppliers.fields.contactName')} column="contactName" state={sortState} onSort={onSortColumn} className="hidden md:table-cell" />
                    <SortableTh label={t('inventory:suppliers.fields.phone')} state={sortState} onSort={onSortColumn} />
                    <SortableTh label={t('inventory:suppliers.fields.email')} state={sortState} onSort={onSortColumn} className="hidden lg:table-cell" />
                    <SortableTh label={t('inventory:suppliers.fields.paymentTermDays')} column="paymentTermDays" state={sortState} onSort={onSortColumn} align="right" className="hidden lg:table-cell" />
                    {isAdmin && <SortableTh label={t('common:actions')} state={sortState} onSort={onSortColumn} align="center" />}
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                  {suppliers.map((s) => (
                    <tr key={s.id} className={`hover:bg-gray-50 dark:hover:bg-gray-700/30 ${s.isActive === false ? 'opacity-60' : ''}`}>
                      <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">
                        {s.name}
                        {s.isActive === false && (
                          <span className="ml-2 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300">
                            {t('inventory:suppliers.filters.statuses.inactive')}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 hidden md:table-cell text-gray-500 dark:text-gray-400">{s.contactName || '—'}</td>
                      <td className="px-4 py-3 text-gray-600 dark:text-gray-300">{s.phone || '—'}</td>
                      <td className="px-4 py-3 hidden lg:table-cell text-gray-500 dark:text-gray-400">{s.email || '—'}</td>
                      <td className="px-4 py-3 hidden lg:table-cell text-right text-gray-500 dark:text-gray-400 tabular-nums">
                        {s.paymentTermDays != null ? s.paymentTermDays : '—'}
                      </td>
                      {isAdmin && (
                        <td className="px-4 py-3 text-center">
                          <button onClick={() => { setEditSupplier(s); setShowForm(true); }} title={t('common:edit')} className="p-1.5 rounded-lg text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-700">
                            <Pencil size={16} />
                          </button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <Pager
            page={page}
            pageSize={SUPPLIER_PAGE_SIZE}
            total={total}
            loading={loading}
            onPageChange={(next) => updateView({ page: next }, { keepPage: true })}
          />
        </>
      )}

      {showForm && (
        <SupplierFormModal initial={editSupplier} onSave={handleSave} onClose={() => { setShowForm(false); setEditSupplier(null); }} />
      )}
    </div>
  );
}
