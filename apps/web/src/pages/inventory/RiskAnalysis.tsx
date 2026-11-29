/**
 * RiskAnalysis.tsx — EPIC-05-INV-RISK-001. Read-only, unified inventory risk
 * summary: EXPIRED + EXPIRING_SOON + DEAD_STOCK + UNKNOWN_EXPIRY together, one
 * screen, one explanation per row.
 *
 * READ ONLY. There is no edit/dispose/adjust control anywhere on this page —
 * routes/inventoryAnalytics.ts's GET /inventory-analytics/risk exposes no
 * mutation endpoint at all, and this page never calls anything else.
 *
 * NOT a second lot browser: expiry-risk rows link OUT to the existing
 * LotAlerts.tsx screen (full lot/expiry detail browsing already lives there)
 * rather than duplicating its row-level UI here.
 *
 * Money (`exposureValue`) and expiry (`expiryDate`/`daysToExpiry`) fields can
 * legitimately be ABSENT — a permission decision rendered as "no field",
 * following the same convention AbcClassification.tsx already uses for its
 * own permission-gated money fields.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { ShieldAlert, Loader2, Info, Search, AlertTriangle, ExternalLink } from 'lucide-react';
import { inventoryRiskAnalyticsService } from '../../services/api';
import { CATEGORY_KEYS } from '../../components/inventory/inventoryItemShared';
import { useClinicPreferences } from '../../context/ClinicPreferencesContext';
import { useClinic } from '../../context/ClinicContext';
import ModuleNotEntitled, { isModuleNotEntitledError } from '../../components/inventory/ModuleNotEntitled';
import type { InventoryRiskResponseDto, InventoryRiskRowDto, InventoryRiskType } from '../../components/inventory/inventoryApiTypes';

const RISK_TYPES: InventoryRiskType[] = ['EXPIRED', 'EXPIRING_SOON', 'DEAD_STOCK', 'UNKNOWN_EXPIRY'];

const SEVERITY_BADGE_STYLES: Record<string, string> = {
  CRITICAL: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
  WARNING: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  INFO: 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200',
};

const CARD_BORDER: Record<InventoryRiskType, string> = {
  EXPIRED: 'border-red-200 dark:border-red-800',
  EXPIRING_SOON: 'border-amber-200 dark:border-amber-800',
  DEAD_STOCK: 'border-slate-200 dark:border-slate-700',
  UNKNOWN_EXPIRY: 'border-blue-200 dark:border-blue-800',
};

function isExpiryLikeRow(row: InventoryRiskRowDto): boolean {
  return row.riskType === 'EXPIRED' || row.riskType === 'EXPIRING_SOON' || row.riskType === 'UNKNOWN_EXPIRY';
}

export default function RiskAnalysis() {
  const { t } = useTranslation(['inventory', 'common']);
  const { formatCurrency, formatNumber, formatDate } = useClinicPreferences();
  const { selectedClinicId } = useClinic();

  const [category, setCategory] = useState('');
  const [activeOnly, setActiveOnly] = useState(false);
  const [riskTypeFilter, setRiskTypeFilter] = useState<InventoryRiskType | ''>('');
  const [query, setQuery] = useState('');

  const [data, setData] = useState<InventoryRiskResponseDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // EPIC-05-UX-MOBILE-CLINIC-001-R2 pattern (see AbcClassification.tsx /
  // PurchaseSuggestions.tsx / LotAlerts.tsx): guards a slower clinic-A
  // response landing after a faster clinic-B one already rendered when the
  // global ClinicSwitcher fires.
  const requestEpochRef = useRef(0);
  const load = useCallback(async () => {
    const epoch = ++requestEpochRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await inventoryRiskAnalyticsService.get({
        ...(category ? { category } : {}),
        ...(activeOnly ? { activeOnly: true } : {}),
        ...(riskTypeFilter ? { riskType: riskTypeFilter } : {}),
      });
      if (epoch !== requestEpochRef.current) return;
      setData(res.data);
      setForbidden(false);
      setModuleDisabled(false);
    } catch (err: unknown) {
      if (epoch !== requestEpochRef.current) return;
      if (isModuleNotEntitledError(err)) {
        setModuleDisabled(true);
      } else if (
        (err as { response?: { data?: { code?: string } } })?.response?.data?.code === 'INVENTORY_PERMISSION_DENIED'
      ) {
        setForbidden(true);
      } else {
        setError(t('inventory:riskAnalysis.loadFailed'));
      }
    } finally {
      if (epoch === requestEpochRef.current) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [category, activeOnly, riskTypeFilter, t, selectedClinicId]);

  useEffect(() => { load(); }, [load]);

  // Every hook above must run on EVERY render, including the moduleDisabled/
  // forbidden ones below — an early return before them would change the
  // number of hooks called between renders.
  const allRisks = data?.risks ?? [];
  const rows = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return allRisks;
    return allRisks.filter((row) => row.itemName.toLocaleLowerCase().includes(needle));
  }, [allRisks, query]);

  const explain = useCallback(
    (row: InventoryRiskRowDto): string => {
      if (row.riskType === 'EXPIRED') {
        return row.daysToExpiry != null
          ? t('inventory:riskAnalysis.reasons.expired', { days: Math.abs(row.daysToExpiry) })
          : t('inventory:riskAnalysis.reasons.expiredNoDetail');
      }
      if (row.riskType === 'EXPIRING_SOON') {
        return row.daysToExpiry != null
          ? t('inventory:riskAnalysis.reasons.expiringSoon', { days: row.daysToExpiry })
          : t('inventory:riskAnalysis.reasons.expiringSoonNoDetail');
      }
      if (row.riskType === 'UNKNOWN_EXPIRY') {
        return t('inventory:riskAnalysis.reasons.unknownExpiry');
      }
      // DEAD_STOCK
      if (row.lastClinicalConsumptionAt) {
        return t('inventory:riskAnalysis.reasons.deadStockConsumed', {
          days: row.daysSinceConsumption,
          date: formatDate(row.lastClinicalConsumptionAt),
        });
      }
      return t('inventory:riskAnalysis.reasons.deadStockNeverConsumed', { days: row.daysSinceConsumption });
    },
    [t, formatDate],
  );

  if (moduleDisabled) return <ModuleNotEntitled />;

  if (forbidden) {
    return (
      <div className="card p-8 text-center">
        <div className="w-14 h-14 bg-gray-100 dark:bg-gray-700 rounded-full flex items-center justify-center mx-auto mb-4">
          <ShieldAlert size={26} className="text-gray-400" />
        </div>
        <p className="text-gray-900 dark:text-white font-semibold">{t('inventory:riskAnalysis.forbiddenTitle')}</p>
        <p className="text-sm text-gray-500 dark:text-gray-400 mt-1 max-w-md mx-auto">
          {t('inventory:riskAnalysis.forbidden')}
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 bg-red-100 dark:bg-red-900 rounded-xl flex items-center justify-center">
          <ShieldAlert size={20} className="text-red-600 dark:text-red-400" />
        </div>
        <div>
          <h1 className="text-xl font-bold text-gray-900 dark:text-white">{t('inventory:riskAnalysis.title')}</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400">{t('inventory:riskAnalysis.subtitle')}</p>
        </div>
      </div>

      <div className="card p-3 flex items-start gap-2 text-xs text-gray-500 dark:text-gray-400">
        <Info size={14} className="mt-0.5 shrink-0" />
        <span>{t('inventory:riskAnalysis.explainerNotice')}</span>
      </div>

      {error && <p className="text-sm text-red-600">{error}</p>}

      {/* Filters */}
      <div className="flex flex-col sm:flex-row flex-wrap gap-3">
        <select
          value={riskTypeFilter}
          onChange={(e) => setRiskTypeFilter(e.target.value as InventoryRiskType | '')}
          aria-label={t('inventory:riskAnalysis.filters.riskType')}
          className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
        >
          <option value="">{t('inventory:riskAnalysis.filters.allRiskTypes')}</option>
          {RISK_TYPES.map((rt) => (
            <option key={rt} value={rt}>{t(`inventory:riskAnalysis.riskTypeLabel.${rt}`)}</option>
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
        <label className="inline-flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300 px-1">
          <input
            type="checkbox"
            checked={activeOnly}
            onChange={(e) => setActiveOnly(e.target.checked)}
            className="rounded border-gray-300 dark:border-gray-600"
          />
          {t('inventory:riskAnalysis.filters.activeOnly')}
        </label>
        <div className="relative flex-1 min-w-[160px]">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('inventory:riskAnalysis.searchPlaceholder')}
            className="w-full pl-9 pr-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
          />
        </div>
      </div>

      {/* Summary cards */}
      {data && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {RISK_TYPES.map((rt) => {
            const count =
              rt === 'EXPIRED' ? data.summary.expiredCount :
              rt === 'EXPIRING_SOON' ? data.summary.expiringSoonCount :
              rt === 'DEAD_STOCK' ? data.summary.deadStockCount :
              data.summary.unknownExpiryCount;
            return (
              <div key={rt} className={`card p-4 border-2 ${CARD_BORDER[rt]}`}>
                <div className="flex items-center gap-2 mb-1">
                  <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold ${SEVERITY_BADGE_STYLES[severityFor(rt)]}`}>
                    {t(`inventory:riskAnalysis.riskTypeLabel.${rt}`)}
                  </span>
                </div>
                <p className="text-2xl font-bold text-gray-900 dark:text-white">{count}</p>
                <p className="text-xs text-gray-500 dark:text-gray-400">{t(`inventory:riskAnalysis.cardExplain.${rt}`)}</p>
              </div>
            );
          })}
          {data.summary.exposureValue !== undefined && (
            <div className="card p-4 border-2 border-gray-200 dark:border-gray-700 col-span-2 lg:col-span-4">
              <p className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:riskAnalysis.exposureValueLabel')}</p>
              <p className="text-xl font-bold text-gray-900 dark:text-white">{formatCurrency(data.summary.exposureValue)}</p>
              {data.summary.exposureValueComplete === false && (
                <p className="text-xs text-amber-600 dark:text-amber-400 mt-1">
                  {t('inventory:riskAnalysis.exposureValuePartialNote')}
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center py-12 text-gray-500 dark:text-gray-400">
          <Loader2 size={18} className="animate-spin mr-2" /> {t('common:loading')}
        </div>
      ) : rows.length === 0 ? (
        <div className="card p-6 text-center text-gray-500 dark:text-gray-400">
          <AlertTriangle size={36} className="mx-auto mb-3 opacity-40" />
          <p>{query.trim() ? t('inventory:riskAnalysis.emptyFiltered') : t('inventory:riskAnalysis.empty')}</p>
        </div>
      ) : (
        <>
          {/* Mobile card list */}
          <div className="sm:hidden space-y-3">
            {rows.map((row, idx) => (
              <RiskMobileCard
                key={`${row.itemId}-${row.riskType}-${row.batchId ?? idx}`}
                row={row}
                explain={explain}
                formatNumber={formatNumber}
                formatCurrency={formatCurrency}
                t={t}
              />
            ))}
          </div>

          {/* Table (>= sm) */}
          <div className="hidden sm:block card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-gray-50 dark:bg-gray-700/50 text-xs text-gray-500 dark:text-gray-400 uppercase tracking-wide">
                  <tr>
                    <th className="px-4 py-3 text-left">{t('inventory:riskAnalysis.columns.item')}</th>
                    <th className="px-4 py-3 text-center">{t('inventory:riskAnalysis.columns.riskType')}</th>
                    <th className="px-4 py-3 text-left">{t('inventory:riskAnalysis.columns.reason')}</th>
                    <th className="px-4 py-3 text-right">{t('inventory:riskAnalysis.columns.stock')}</th>
                    <th className="px-4 py-3 text-right">{t('inventory:riskAnalysis.columns.exposure')}</th>
                    <th className="px-4 py-3 text-left">{t('inventory:riskAnalysis.columns.category')}</th>
                    <th className="px-4 py-3 text-center">{t('inventory:riskAnalysis.columns.detail')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                  {rows.map((row, idx) => (
                    <tr key={`${row.itemId}-${row.riskType}-${row.batchId ?? idx}`} className="hover:bg-gray-50 dark:hover:bg-gray-700/30 align-top">
                      <td className="px-4 py-3">
                        <div className="font-medium text-gray-900 dark:text-white">{row.itemName}</div>
                        {!row.isActive && (
                          <span className="text-[11px] text-gray-400">{t('inventory:riskAnalysis.inactiveTag')}</span>
                        )}
                        {row.lotNo && (
                          <div className="text-[11px] text-gray-400">{t('inventory:riskAnalysis.lotLabel', { lotNo: row.lotNo })}</div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-center">
                        <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold ${SEVERITY_BADGE_STYLES[row.severity]}`}>
                          {t(`inventory:riskAnalysis.riskTypeLabel.${row.riskType}`)}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-gray-700 dark:text-gray-300 max-w-xs">{explain(row)}</td>
                      <td className="px-4 py-3 text-right text-gray-700 dark:text-gray-300">
                        {formatNumber(row.batchRemainingQty ?? row.currentStock)}
                      </td>
                      <td className="px-4 py-3 text-right text-gray-900 dark:text-white">
                        {row.exposureValue === undefined ? '—' : row.exposureValue === null ? '—' : formatCurrency(row.exposureValue)}
                      </td>
                      <td className="px-4 py-3 text-gray-500 dark:text-gray-400">
                        {t(`inventory:categories.${row.category}`, { defaultValue: row.category })}
                      </td>
                      <td className="px-4 py-3 text-center">
                        {isExpiryLikeRow(row) ? (
                          <Link
                            to={`/inventory/lot-alerts?q=${encodeURIComponent(row.itemName)}`}
                            className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline"
                          >
                            {t('inventory:riskAnalysis.viewLots')}
                            <ExternalLink size={12} />
                          </Link>
                        ) : (
                          <span className="text-gray-300 dark:text-gray-600">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {data && (
        <p className="text-xs text-gray-400 text-right">
          {t('inventory:riskAnalysis.thresholdSummary', {
            expiryDays: data.summary.expiryThresholdDays,
            deadStockDays: data.summary.deadStockThresholdDays,
          })}
        </p>
      )}
    </div>
  );
}

function severityFor(riskType: InventoryRiskType): 'CRITICAL' | 'WARNING' | 'INFO' {
  if (riskType === 'EXPIRED') return 'CRITICAL';
  if (riskType === 'UNKNOWN_EXPIRY') return 'INFO';
  return 'WARNING';
}

function RiskMobileCard({
  row,
  explain,
  formatNumber,
  formatCurrency,
  t,
}: {
  row: InventoryRiskRowDto;
  explain: (row: InventoryRiskRowDto) => string;
  formatNumber: (v: number) => string;
  formatCurrency: (v: number) => string;
  t: (key: string, opts?: any) => string;
}) {
  return (
    <div className="card p-4 space-y-2">
      <div className="flex items-center justify-between">
        <p className="font-medium text-gray-900 dark:text-white">{row.itemName}</p>
        <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold ${SEVERITY_BADGE_STYLES[row.severity]}`}>
          {t(`inventory:riskAnalysis.riskTypeLabel.${row.riskType}`)}
        </span>
      </div>
      <p className="text-sm text-gray-600 dark:text-gray-300">{explain(row)}</p>
      <div className="grid grid-cols-2 gap-3 text-sm">
        <div>
          <p className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:riskAnalysis.columns.stock')}</p>
          <p className="text-gray-700 dark:text-gray-300">{formatNumber(row.batchRemainingQty ?? row.currentStock)}</p>
        </div>
        <div>
          <p className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:riskAnalysis.columns.exposure')}</p>
          <p className="text-gray-700 dark:text-gray-300">
            {row.exposureValue === undefined || row.exposureValue === null ? '—' : formatCurrency(row.exposureValue)}
          </p>
        </div>
        <div>
          <p className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:riskAnalysis.columns.category')}</p>
          <p className="text-gray-700 dark:text-gray-300">{t(`inventory:categories.${row.category}`, { defaultValue: row.category })}</p>
        </div>
        <div>
          {isExpiryLikeRow(row) && (
            <Link
              to={`/inventory/lot-alerts?q=${encodeURIComponent(row.itemName)}`}
              className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline"
            >
              {t('inventory:riskAnalysis.viewLots')}
              <ExternalLink size={12} />
            </Link>
          )}
        </div>
      </div>
    </div>
  );
}
