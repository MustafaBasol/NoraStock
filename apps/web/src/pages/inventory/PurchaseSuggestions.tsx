/**
 * PurchaseSuggestions.tsx — EPIC-05-OPS-001.
 *
 * The drill-down behind the Pro dashboard's "critical stock" KPI and action
 * centre. Turns the passive low-stock warning into an explainable purchase
 * decision: what is short, by how much, from whom it was last bought and at
 * what price — then a single button that opens the EXISTING draft purchase
 * invoice form (PurchaseInvoices.tsx) with that line pre-filled.
 *
 * It never places an order. The only mutation reachable from this page is the
 * operator submitting the draft form themselves, on the next screen.
 *
 * Every financial/supplier cell can legitimately be null: the backend nulls
 * those fields for a caller without inventory.cost.read /
 * inventory.supplier.manage rather than hiding them client-side, so "—" here
 * is the correct rendering of a permission decision, not a loading state.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { AlertTriangle, PackageX, ShoppingCart, Loader2, Info, Search } from 'lucide-react';
import { purchaseInvoiceService, purchaseSuggestionService } from '../../services/api';
import { ActiveFilterChips } from '../../components/inventory/ListControls';
import { CATEGORY_KEYS } from '../../components/inventory/inventoryItemShared';
import { useClinicPreferences } from '../../context/ClinicPreferencesContext';
import { useClinic } from '../../context/ClinicContext';
import ModuleNotEntitled, { isModuleNotEntitledError } from '../../components/inventory/ModuleNotEntitled';
import PurchaseInvoiceFormModal, { type PurchaseInvoiceCreatePayload } from '../../components/inventory/PurchaseInvoiceFormModal';
import type {
  CriticalStockSeverity,
  PurchaseDraftPrefill,
  PurchaseSuggestionDto,
  PurchaseSuggestionResponseDto,
} from '../../components/inventory/inventoryApiTypes';

/**
 * EPIC-05-UX-CONV-002 — the severity order an operator escalates through, and
 * the order this page's filter offers.
 */
const SEVERITIES: CriticalStockSeverity[] = ['OUT_OF_STOCK', 'BELOW_MINIMUM', 'AT_MINIMUM'];

const SEVERITY_STYLES: Record<CriticalStockSeverity, string> = {
  OUT_OF_STOCK: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
  BELOW_MINIMUM: 'bg-orange-100 text-orange-800 dark:bg-orange-900 dark:text-orange-200',
  AT_MINIMUM: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
};

function unitLabel(row: PurchaseSuggestionDto): string {
  return row.baseUnit?.abbreviation || row.baseUnit?.name || row.legacyUnitLabel || '';
}

export default function PurchaseSuggestions() {
  const { t } = useTranslation(['inventory', 'common']);
  const navigate = useNavigate();
  const { formatCurrency, formatDate } = useClinicPreferences();
  const { selectedClinicId } = useClinic();
  const [data, setData] = useState<PurchaseSuggestionResponseDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /**
   * These three filters are applied IN THE BROWSER, and that is deliberate —
   * unlike the stock list, the invoice list and the lot list, all of which
   * filter in the query.
   *
   * The difference is what the endpoint returns. `GET
   * /inventory/purchase-suggestions` is not a list of everything; it is the
   * already-computed, server-CAPPED set of items that are actually below
   * their minimum, and it reports `truncated` when the cap bites. It is a
   * short worklist by construction, so narrowing it here costs one pass over
   * a few dozen rows and adds no round trip — whereas paginating a
   * thousands-of-rows table client-side, which the other pages would have had
   * to do, is the thing this task exists to stop.
   */
  const [severity, setSeverity] = useState<CriticalStockSeverity | ''>('');
  const [category, setCategory] = useState('');
  const [query, setQuery] = useState('');

  // EPIC-05-INV-PROC-CONSISTENCY-001 (round 4, Additional Defect C) — the
  // draft form now opens IN PLACE, as local modal state. It used to be a
  // `navigate('/inventory/purchase-invoices', { state: { purchaseDraftPrefill } })`
  // that silently changed the background route to Purchase Invoices the
  // instant "Taslak Oluştur" was clicked — the modal appeared, but the page
  // underneath had already changed out from under the operator, so a Cancel
  // left them on the invoice list instead of back on this worklist with its
  // filters/scroll intact. Nothing here mutates anything: the only write is
  // still the operator's own explicit submit inside the modal.
  const [draftPrefill, setDraftPrefill] = useState<PurchaseDraftPrefill | null>(null);

  // EPIC-05-UX-MOBILE-CLINIC-001-R2: `load` did not depend on
  // `selectedClinicId`, so this worklist kept showing the previous clinic's
  // critical-stock suggestions after a switch via the global ClinicSwitcher
  // until a full browser refresh — the axios interceptor already scopes the
  // request to the currently selected clinic, so nothing but a re-run of
  // this fetch was missing. `requestEpochRef` guards against a slower
  // clinic-A response landing after a faster clinic-B one already rendered.
  const requestEpochRef = useRef(0);
  const load = useCallback(async () => {
    const epoch = ++requestEpochRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await purchaseSuggestionService.get();
      if (epoch !== requestEpochRef.current) return;
      setData(res.data);
    } catch (err: unknown) {
      if (epoch !== requestEpochRef.current) return;
      if (isModuleNotEntitledError(err)) {
        setModuleDisabled(true);
      } else if ((err as { response?: { data?: { code?: string } } })?.response?.data?.code === 'INVENTORY_PERMISSION_DENIED') {
        setForbidden(true);
      } else {
        setError(t('inventory:purchaseSuggestions.loadFailed'));
      }
    } finally {
      if (epoch === requestEpochRef.current) setLoading(false);
    }
  }, [t, selectedClinicId]);

  useEffect(() => { load(); }, [load]);

  /**
   * Opens the existing draft purchasing form AS A MODAL, over THIS page —
   * no route change. The prefill is a convenience only, never trusted: the
   * server re-validates the item and supplier against the caller's clinic
   * when the draft is actually posted.
   */
  const startDraft = (row: PurchaseSuggestionDto) => {
    setDraftPrefill({
      inventoryItemId: row.itemId,
      itemName: row.name,
      quantity: row.suggestedQty,
      unitPrice: row.lastPurchase?.unitPrice ?? null,
      supplierId: row.lastPurchase?.supplierId ?? null,
    });
  };

  /**
   * Mirrors PurchaseInvoices.tsx's own handleCreate exactly: one POST, then
   * navigate to the new draft's OWN detail page — the same post-create
   * destination the "+ Yeni Alış Faturası" button already uses, so a draft
   * started from a suggestion and one started from the invoice list land in
   * the same place. Cancelling the modal (onClose) never calls this and never
   * navigates anywhere — the operator stays on this worklist.
   */
  const createDraftFromSuggestion = async (payload: PurchaseInvoiceCreatePayload) => {
    const res = await purchaseInvoiceService.create(payload);
    setDraftPrefill(null);
    const newId = res.data?.id;
    navigate(newId ? `/inventory/purchase-invoices/${newId}` : '/inventory/purchase-invoices');
  };

  // EPIC-05-INV-UI-HOOK-001: this must stay above the `moduleDisabled` /
  // `forbidden` early returns below. A later render that flips either flag
  // to true after an earlier render reached this hook would otherwise call
  // fewer hooks than before, which is a Rules-of-Hooks violation ("Rendered
  // fewer hooks than expected during this update").
  const allRows = data?.items ?? [];
  const rows = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return allRows.filter((row) => {
      if (severity && row.severity !== severity) return false;
      if (category && row.category !== category) return false;
      if (needle && !row.name.toLocaleLowerCase().includes(needle)) return false;
      return true;
    });
  }, [allRows, severity, category, query]);

  if (moduleDisabled) return <ModuleNotEntitled />;

  if (forbidden) {
    return (
      <div className="card p-8 text-center">
        <div className="w-14 h-14 bg-gray-100 dark:bg-gray-700 rounded-full flex items-center justify-center mx-auto mb-4">
          <PackageX size={26} className="text-gray-400" />
        </div>
        <p className="text-gray-900 dark:text-white font-semibold">{t('inventory:purchaseSuggestions.forbiddenTitle')}</p>
        <p className="text-sm text-gray-500 dark:text-gray-400 mt-1 max-w-md mx-auto">
          {t('inventory:purchaseSuggestions.forbidden')}
        </p>
      </div>
    );
  }

  const activeKeys = [
    ...(severity ? ['severity'] : []),
    ...(category ? ['category'] : []),
    ...(query.trim() ? ['query'] : []),
  ];
  const clearAllFilters = () => { setSeverity(''); setCategory(''); setQuery(''); };

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 bg-orange-100 dark:bg-orange-900 rounded-xl flex items-center justify-center">
          <ShoppingCart size={20} className="text-orange-600 dark:text-orange-400" />
        </div>
        <div>
          <h1 className="text-xl font-bold text-gray-900 dark:text-white">{t('inventory:purchaseSuggestions.title')}</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400">{t('inventory:purchaseSuggestions.subtitle')}</p>
        </div>
      </div>

      <div className="card p-3 flex items-start gap-2 text-xs text-gray-500 dark:text-gray-400">
        <Info size={14} className="mt-0.5 shrink-0" />
        <span>{t('inventory:purchaseSuggestions.noAutoOrderNotice')}</span>
      </div>

      {error && <p className="text-sm text-red-600">{error}</p>}

      {/* Filters. Urgency leads because it is how this worklist is actually
          worked: out of stock first, then below minimum. */}
      {allRows.length > 0 && (
        <div className="space-y-3">
          <div className="flex flex-col sm:flex-row gap-3">
            <div className="relative flex-1">
              <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('inventory:purchaseSuggestions.filters.searchPlaceholder')}
                className="w-full pl-9 pr-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              />
            </div>
            <select
              value={severity}
              onChange={(e) => setSeverity(e.target.value as CriticalStockSeverity | '')}
              aria-label={t('inventory:purchaseSuggestions.filters.severity')}
              className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
            >
              <option value="">{t('inventory:purchaseSuggestions.filters.allSeverities')}</option>
              {SEVERITIES.map((v) => (
                <option key={v} value={v}>{t(`inventory:purchaseSuggestions.severity.${v}`)}</option>
              ))}
            </select>
            <select
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              aria-label={t('inventory:itemForm.fields.category')}
              className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
            >
              <option value="">{t('inventory:filters.allCategories')}</option>
              {CATEGORY_KEYS.map((v) => (
                <option key={v} value={v}>{t(`inventory:categories.${v}`, { defaultValue: v })}</option>
              ))}
            </select>
          </div>

          <ActiveFilterChips
            chips={activeKeys.map((key) => ({
              key,
              label:
                key === 'severity'
                  ? t(`inventory:purchaseSuggestions.severity.${severity}`)
                  : key === 'category'
                    ? t(`inventory:categories.${category}`, { defaultValue: category })
                    : `${t('common:search')} ${query}`,
            }))}
            onClear={(key) => {
              if (key === 'severity') setSeverity('');
              else if (key === 'category') setCategory('');
              else setQuery('');
            }}
            onClearAll={clearAllFilters}
          />
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center py-12 text-gray-500 dark:text-gray-400">
          <Loader2 size={18} className="animate-spin mr-2" /> {t('common:loading')}
        </div>
      ) : rows.length === 0 ? (
        <div className="card p-6 text-center text-gray-500 dark:text-gray-400">
          <AlertTriangle size={36} className="mx-auto mb-3 opacity-40" />
          {/* "Nothing is short" is good news; "your filter matched nothing"
              is a dead end. They must not read the same. */}
          {activeKeys.length > 0 ? (
            <>
              <p>{t('inventory:purchaseSuggestions.emptyFiltered')}</p>
              <button
                type="button"
                onClick={clearAllFilters}
                className="mt-3 px-3 py-1.5 text-sm rounded-lg border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                {t('inventory:shared.filters.clearAll')}
              </button>
            </>
          ) : (
            <p>{t('inventory:purchaseSuggestions.empty')}</p>
          )}
        </div>
      ) : (
        <>
          {/* Mobile card list (< sm) — same `rows` data and the same
              startDraft() handler as the table below. A 7-column table left
              the "Taslak Oluştur" call-to-action scrolled off-screen on a
              phone, which is the whole point of this screen. */}
          <div className="sm:hidden space-y-3">
            {rows.map((row) => (
              <div key={row.itemId} className="card p-4 space-y-3">
                <div>
                  <p className="font-medium text-gray-900 dark:text-white">{row.name}</p>
                  <div className="mt-1 flex flex-wrap items-center gap-1">
                    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${SEVERITY_STYLES[row.severity]}`}>
                      {t(`inventory:purchaseSuggestions.severity.${row.severity}`)}
                    </span>
                    {row.requiresLotNoOnPurchase && (
                      <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs bg-blue-50 text-blue-700 dark:bg-blue-900 dark:text-blue-200">
                        {t('inventory:purchaseSuggestions.requiresLot')}
                      </span>
                    )}
                    {row.requiresSerialNoOnPurchase && (
                      <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs bg-blue-50 text-blue-700 dark:bg-blue-900 dark:text-blue-200">
                        {t('inventory:purchaseSuggestions.requiresSerial')}
                      </span>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3 text-sm">
                  <div>
                    <p className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:purchaseSuggestions.columns.currentStock')}</p>
                    <p className="text-gray-900 dark:text-white">{row.currentStock} <span className="text-xs text-gray-400">{unitLabel(row)}</span></p>
                  </div>
                  <div>
                    <p className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:purchaseSuggestions.columns.minimumStock')}</p>
                    <p className="text-gray-500 dark:text-gray-400">{row.minimumStock} <span className="text-xs text-gray-400">{unitLabel(row)}</span></p>
                  </div>
                </div>

                <div>
                  <p className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:purchaseSuggestions.columns.suggestedQty')}</p>
                  {row.suggestedQty === null ? (
                    <>
                      <span className="text-xs font-medium text-amber-700 dark:text-amber-300">
                        {t('inventory:purchaseSuggestions.manualQuantity')}
                      </span>
                      <div className="text-[11px] text-gray-400 mt-0.5">
                        {t(`inventory:purchaseSuggestions.manualReason.${row.manualEntryReason ?? 'NO_TARGET_STOCK'}`)}
                      </div>
                    </>
                  ) : (
                    <>
                      <span className="font-semibold text-gray-900 dark:text-white">
                        {row.suggestedQty} <span className="text-xs font-normal text-gray-400">{unitLabel(row)}</span>
                      </span>
                      <div className="text-[11px] text-gray-400 mt-0.5">
                        {t('inventory:purchaseSuggestions.basisExplained', {
                          target: row.targetStock,
                          current: row.currentStock,
                        })}
                      </div>
                      {row.suggestedPurchaseUnitQty !== null && row.purchaseUnit && (
                        <div className="text-[11px] text-gray-400">
                          {t('inventory:purchaseSuggestions.inPurchaseUnits', {
                            qty: row.suggestedPurchaseUnitQty,
                            unit: row.purchaseUnit.abbreviation || row.purchaseUnit.name,
                          })}
                        </div>
                      )}
                    </>
                  )}
                </div>

                {(row.lastPurchase?.supplierName || row.lastPurchase?.unitPrice != null) && (
                  <div className="flex items-center justify-between text-xs text-gray-500 dark:text-gray-400">
                    <span>
                      {row.lastPurchase?.supplierName ?? '—'}
                      {row.lastPurchase && <span className="block">{formatDate(row.lastPurchase.invoiceDate)}</span>}
                    </span>
                    {row.lastPurchase?.unitPrice != null && (
                      <span className="text-right text-gray-900 dark:text-white">
                        {formatCurrency(row.lastPurchase.unitPrice)}
                        {row.lastPurchase.unit && (
                          <span className="block text-[11px] text-gray-400">
                            {t('inventory:purchaseSuggestions.perUnit', {
                              unit: row.lastPurchase.unit.abbreviation || row.lastPurchase.unit.name,
                            })}
                          </span>
                        )}
                      </span>
                    )}
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => startDraft(row)}
                  className="w-full flex items-center justify-center gap-1.5 px-3 py-2.5 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700"
                >
                  <ShoppingCart size={14} /> {t('inventory:purchaseSuggestions.createDraft')}
                </button>
              </div>
            ))}
          </div>

          {/* Table (>= sm) — unchanged desktop/tablet behavior. */}
          <div className="hidden sm:block card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 dark:bg-gray-700/50 text-xs text-gray-500 dark:text-gray-400 uppercase tracking-wide">
                <tr>
                  <th className="px-4 py-3 text-left">{t('inventory:purchaseSuggestions.columns.item')}</th>
                  <th className="px-4 py-3 text-right">{t('inventory:purchaseSuggestions.columns.currentStock')}</th>
                  <th className="px-4 py-3 text-right">{t('inventory:purchaseSuggestions.columns.minimumStock')}</th>
                  <th className="px-4 py-3 text-right">{t('inventory:purchaseSuggestions.columns.suggestedQty')}</th>
                  <th className="px-4 py-3 text-left">{t('inventory:purchaseSuggestions.columns.lastSupplier')}</th>
                  <th className="px-4 py-3 text-right">{t('inventory:purchaseSuggestions.columns.lastPrice')}</th>
                  <th className="px-4 py-3 text-right">{t('inventory:purchaseSuggestions.columns.action')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                {rows.map((row) => (
                  <tr key={row.itemId} className="hover:bg-gray-50 dark:hover:bg-gray-700/30 align-top">
                    <td className="px-4 py-3">
                      <div className="font-medium text-gray-900 dark:text-white">{row.name}</div>
                      <div className="mt-1 flex flex-wrap items-center gap-1">
                        <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${SEVERITY_STYLES[row.severity]}`}>
                          {t(`inventory:purchaseSuggestions.severity.${row.severity}`)}
                        </span>
                        {row.requiresLotNoOnPurchase && (
                          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs bg-blue-50 text-blue-700 dark:bg-blue-900 dark:text-blue-200">
                            {t('inventory:purchaseSuggestions.requiresLot')}
                          </span>
                        )}
                        {row.requiresSerialNoOnPurchase && (
                          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs bg-blue-50 text-blue-700 dark:bg-blue-900 dark:text-blue-200">
                            {t('inventory:purchaseSuggestions.requiresSerial')}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right text-gray-900 dark:text-white">
                      {row.currentStock} <span className="text-xs text-gray-400">{unitLabel(row)}</span>
                    </td>
                    <td className="px-4 py-3 text-right text-gray-500 dark:text-gray-400">
                      {row.minimumStock} <span className="text-xs text-gray-400">{unitLabel(row)}</span>
                    </td>
                    <td className="px-4 py-3 text-right">
                      {row.suggestedQty === null ? (
                        <div>
                          <span className="text-xs font-medium text-amber-700 dark:text-amber-300">
                            {t('inventory:purchaseSuggestions.manualQuantity')}
                          </span>
                          <div className="text-[11px] text-gray-400 mt-0.5">
                            {t(`inventory:purchaseSuggestions.manualReason.${row.manualEntryReason ?? 'NO_TARGET_STOCK'}`)}
                          </div>
                        </div>
                      ) : (
                        <div>
                          <span className="font-semibold text-gray-900 dark:text-white">
                            {row.suggestedQty} <span className="text-xs font-normal text-gray-400">{unitLabel(row)}</span>
                          </span>
                          <div className="text-[11px] text-gray-400 mt-0.5">
                            {t('inventory:purchaseSuggestions.basisExplained', {
                              target: row.targetStock,
                              current: row.currentStock,
                            })}
                          </div>
                          {row.suggestedPurchaseUnitQty !== null && row.purchaseUnit && (
                            <div className="text-[11px] text-gray-400">
                              {t('inventory:purchaseSuggestions.inPurchaseUnits', {
                                qty: row.suggestedPurchaseUnitQty,
                                unit: row.purchaseUnit.abbreviation || row.purchaseUnit.name,
                              })}
                            </div>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-gray-700 dark:text-gray-300">
                      {row.lastPurchase?.supplierName ?? '—'}
                      {row.lastPurchase && (
                        <div className="text-[11px] text-gray-400">{formatDate(row.lastPurchase.invoiceDate)}</div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right text-gray-900 dark:text-white">
                      {row.lastPurchase?.unitPrice == null ? (
                        '—'
                      ) : (
                        <div>
                          {formatCurrency(row.lastPurchase.unitPrice)}
                          {row.lastPurchase.unit && (
                            <div className="text-[11px] text-gray-400">
                              {t('inventory:purchaseSuggestions.perUnit', {
                                unit: row.lastPurchase.unit.abbreviation || row.lastPurchase.unit.name,
                              })}
                            </div>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        type="button"
                        onClick={() => startDraft(row)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-blue-600 text-white text-xs rounded-lg hover:bg-blue-700"
                      >
                        <ShoppingCart size={13} /> {t('inventory:purchaseSuggestions.createDraft')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </div>
        </>
      )}

      {data?.truncated && (
        <p className="text-xs text-amber-600 dark:text-amber-400">
          {t('inventory:purchaseSuggestions.truncated', { shown: data.returnedCount, total: data.criticalStockItemCount })}
        </p>
      )}
      {data && (
        <p className="text-xs text-gray-400 text-right">
          {t('inventory:purchaseSuggestions.generatedAt', { date: formatDate(data.generatedAt) })}
        </p>
      )}

      {draftPrefill && (
        <PurchaseInvoiceFormModal
          prefill={draftPrefill}
          onCreate={createDraftFromSuggestion}
          onClose={() => setDraftPrefill(null)}
        />
      )}
    </div>
  );
}
