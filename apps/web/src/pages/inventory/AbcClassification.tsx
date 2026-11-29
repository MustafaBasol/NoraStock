/**
 * AbcClassification.tsx — EPIC-05-INV-ABC-001. Read-only ABC (Pareto)
 * inventory analytics: which items account for most of real clinical
 * consumption VALUE, ranked A (the ~80% that matters most) through C (the
 * long tail), with an explicit UNCLASSIFIED bucket for items no honest
 * ranking can place.
 *
 * READ ONLY. There is no edit control anywhere on this page — classification
 * is a derived analytical view, not stock state, and the backend
 * (routes/inventoryAnalytics.ts) exposes no mutation endpoint at all.
 *
 * Money fields (contributionMetric, currentValue) can legitimately be null
 * when the backend has no cost.read to grant — that is a permission
 * decision rendered as "—", the same convention PurchaseSuggestions.tsx and
 * ConsumptionReport.tsx already use, never a loading state.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PieChart, Loader2, Info, Search, AlertTriangle } from 'lucide-react';
import { inventoryAbcClassificationService } from '../../services/api';
import { CATEGORY_KEYS } from '../../components/inventory/inventoryItemShared';
import DateRangeFilter from '../../components/inventory/DateRangeFilter';
import ReportExportControls from '../../components/reports/ReportExportControls';
import { useClinicPreferences } from '../../context/ClinicPreferencesContext';
import { useClinic } from '../../context/ClinicContext';
import ModuleNotEntitled, { isModuleNotEntitledError } from '../../components/inventory/ModuleNotEntitled';
import type { AbcClass, AbcClassificationResponseDto, AbcItemDto } from '../../components/inventory/inventoryApiTypes';
import type { DateRange } from '../../utils/dateRangePresets';

const ABC_CLASSES: AbcClass[] = ['A', 'B', 'C', 'UNCLASSIFIED'];

/** Mirrors services/inventory/abcClassification.ts's ABC_ANALYSIS_DEFAULT_WINDOW_DAYS — the initial range must be resolvable before the first response (which also echoes it back as `window.defaultWindowDays`) arrives. */
const ABC_DEFAULT_WINDOW_DAYS = 365;

const CLASS_BADGE_STYLES: Record<AbcClass, string> = {
  A: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-200',
  B: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  C: 'bg-orange-100 text-orange-800 dark:bg-orange-900 dark:text-orange-200',
  UNCLASSIFIED: 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300',
};

const CLASS_CARD_STYLES: Record<AbcClass, string> = {
  A: 'border-emerald-200 dark:border-emerald-800',
  B: 'border-amber-200 dark:border-amber-800',
  C: 'border-orange-200 dark:border-orange-800',
  UNCLASSIFIED: 'border-gray-200 dark:border-gray-700',
};

/**
 * Last 365 calendar days ENDING TODAY (today counts as one of the 365), as
 * local-calendar day strings — matching the backend's no-query-param default
 * of exactly 365 days (`ABC_ANALYSIS_DEFAULT_WINDOW_DAYS`).
 *
 * Offset is 364, not 365: the backend treats an explicit `to` as INCLUSIVE
 * (exclusive upper bound = the day AFTER `to`,
 * services/inventory/abcClassification.ts's `resolveAbcAnalysisWindow`), so
 * `from = today - 365` would span 366 calendar dates end to end — the same
 * inclusive-range off-by-one `utils/dateRangePresets.ts`'s `last30Days`
 * already documents and avoids with a `-29` offset for a 30-day window
 * (controller review round 1, EPIC-05-INV-ABC-001).
 */
function defaultRange(): DateRange {
  const now = new Date();
  const from = new Date(now);
  from.setDate(from.getDate() - (ABC_DEFAULT_WINDOW_DAYS - 1));
  const pad = (n: number) => String(n).padStart(2, '0');
  const day = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return { from: day(from), to: day(now) };
}

export default function AbcClassification() {
  const { t } = useTranslation(['inventory', 'common']);
  const { formatCurrency, formatNumber } = useClinicPreferences();
  const { selectedClinicId } = useClinic();

  const [range, setRange] = useState<DateRange>(() => defaultRange());
  const [category, setCategory] = useState('');
  const [activeOnly, setActiveOnly] = useState(false);
  const [query, setQuery] = useState('');

  const [data, setData] = useState<AbcClassificationResponseDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // EPIC-05-UX-MOBILE-CLINIC-001-R2 pattern (see PurchaseSuggestions.tsx /
  // ConsumptionReport.tsx): guards a slower clinic-A response landing after a
  // faster clinic-B one already rendered when the global ClinicSwitcher fires.
  const requestEpochRef = useRef(0);
  const load = useCallback(async () => {
    const epoch = ++requestEpochRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await inventoryAbcClassificationService.get({
        from: range.from,
        to: range.to,
        ...(category ? { category } : {}),
        ...(activeOnly ? { activeOnly: true } : {}),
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
        ['INVENTORY_PERMISSION_DENIED', 'INVENTORY_COST_READ_REQUIRED'].includes(
          (err as { response?: { data?: { code?: string } } })?.response?.data?.code ?? '',
        )
      ) {
        setForbidden(true);
      } else {
        setError(t('inventory:abcClassification.loadFailed'));
      }
    } finally {
      if (epoch === requestEpochRef.current) setLoading(false);
    }
  }, [range.from, range.to, category, activeOnly, t, selectedClinicId]);

  useEffect(() => { load(); }, [load]);

  // Every hook above must run on EVERY render, including the moduleDisabled/
  // forbidden ones below — the early returns must come after all hooks, or a
  // state transition into either of them changes the number of hooks called
  // between renders (React's "Rendered fewer hooks than expected").
  const allItems = data?.items ?? [];
  const rows = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return allItems;
    return allItems.filter((row) => row.itemName.toLocaleLowerCase().includes(needle));
  }, [allItems, query]);

  if (moduleDisabled) return <ModuleNotEntitled />;

  if (forbidden) {
    return (
      <div className="card p-8 text-center">
        <div className="w-14 h-14 bg-gray-100 dark:bg-gray-700 rounded-full flex items-center justify-center mx-auto mb-4">
          <PieChart size={26} className="text-gray-400" />
        </div>
        <p className="text-gray-900 dark:text-white font-semibold">{t('inventory:abcClassification.forbiddenTitle')}</p>
        <p className="text-sm text-gray-500 dark:text-gray-400 mt-1 max-w-md mx-auto">
          {t('inventory:abcClassification.forbidden')}
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 bg-indigo-100 dark:bg-indigo-900 rounded-xl flex items-center justify-center">
          <PieChart size={20} className="text-indigo-600 dark:text-indigo-400" />
        </div>
        <div>
          <h1 className="text-xl font-bold text-gray-900 dark:text-white">{t('inventory:abcClassification.title')}</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400">{t('inventory:abcClassification.subtitle')}</p>
        </div>
      </div>

      <div className="card p-3 flex items-start gap-2 text-xs text-gray-500 dark:text-gray-400">
        <Info size={14} className="mt-0.5 shrink-0" />
        <span>{t('inventory:abcClassification.explainerNotice')}</span>
      </div>

      {error && <p className="text-sm text-red-600">{error}</p>}

      {/* Filters */}
      <div className="flex flex-col sm:flex-row gap-3">
        <DateRangeFilter value={range} onChange={setRange} disabled={loading} />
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
          {t('inventory:abcClassification.activeOnly')}
        </label>
        <div className="relative flex-1 min-w-[160px]">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('inventory:abcClassification.searchPlaceholder')}
            className="w-full pl-9 pr-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
          />
        </div>
        {/* EPIC-05-UX-CONV-001F — exports the WHOLE classification for this window /
            category / active-only lens. The search box above is a display lens only:
            an ABC rank is a property of the full set, so a filtered subset would
            carry misleading ranks and percentages. */}
        <ReportExportControls
          reportKey="inventory-abc"
          filters={{ from: range.from, to: range.to, category: category || undefined, activeOnly: activeOnly ? 'true' : undefined }}
          disabled={loading || !data}
          showPrint={false}
        />
      </div>

      {/* Summary cards: A -> B -> C -> Unclassified */}
      {data && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {ABC_CLASSES.map((cls) => {
            const bucket = data.summary.byClass[cls];
            return (
              <div key={cls} className={`card p-4 border-2 ${CLASS_CARD_STYLES[cls]}`}>
                <div className="flex items-center gap-2 mb-1">
                  <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold ${CLASS_BADGE_STYLES[cls]}`}>
                    {cls === 'UNCLASSIFIED' ? t('inventory:abcClassification.classLabel.UNCLASSIFIED') : cls}
                  </span>
                </div>
                <p className="text-2xl font-bold text-gray-900 dark:text-white">{bucket.count}</p>
                <p className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:abcClassification.classExplain.' + cls)}</p>
                {cls !== 'UNCLASSIFIED' && (
                  <p className="text-xs text-gray-400 mt-1">
                    {t('inventory:abcClassification.contributionValue', { value: formatCurrency(bucket.contributionValue) })}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center py-12 text-gray-500 dark:text-gray-400">
          <Loader2 size={18} className="animate-spin mr-2" /> {t('common:loading')}
        </div>
      ) : rows.length === 0 ? (
        <div className="card p-6 text-center text-gray-500 dark:text-gray-400">
          <AlertTriangle size={36} className="mx-auto mb-3 opacity-40" />
          <p>{query.trim() ? t('inventory:abcClassification.emptyFiltered') : t('inventory:abcClassification.empty')}</p>
        </div>
      ) : (
        <>
          {/* Mobile card list */}
          <div className="sm:hidden space-y-3">
            {rows.map((row) => (
              <AbcMobileCard key={row.itemId} row={row} formatCurrency={formatCurrency} formatNumber={formatNumber} t={t} />
            ))}
          </div>

          {/* Table (>= sm) */}
          <div className="hidden sm:block card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-gray-50 dark:bg-gray-700/50 text-xs text-gray-500 dark:text-gray-400 uppercase tracking-wide">
                  <tr>
                    <th className="px-4 py-3 text-left">{t('inventory:abcClassification.columns.item')}</th>
                    <th className="px-4 py-3 text-center">{t('inventory:abcClassification.columns.class')}</th>
                    <th className="px-4 py-3 text-right">{t('inventory:abcClassification.columns.contribution')}</th>
                    <th className="px-4 py-3 text-right">{t('inventory:abcClassification.columns.cumulative')}</th>
                    <th className="px-4 py-3 text-right">{t('inventory:abcClassification.columns.usage')}</th>
                    <th className="px-4 py-3 text-right">{t('inventory:abcClassification.columns.currentStock')}</th>
                    <th className="px-4 py-3 text-left">{t('inventory:abcClassification.columns.category')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                  {rows.map((row) => (
                    <tr key={row.itemId} className="hover:bg-gray-50 dark:hover:bg-gray-700/30 align-top">
                      <td className="px-4 py-3">
                        <div className="font-medium text-gray-900 dark:text-white">{row.itemName}</div>
                        {!row.isActive && (
                          <span className="text-[11px] text-gray-400">{t('inventory:abcClassification.inactiveTag')}</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-center">
                        <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold ${CLASS_BADGE_STYLES[row.abcClass]}`}>
                          {row.abcClass === 'UNCLASSIFIED' ? t('inventory:abcClassification.classLabel.UNCLASSIFIED') : row.abcClass}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right text-gray-900 dark:text-white">
                        {row.abcClass === 'UNCLASSIFIED' ? (
                          <UnclassifiedReason row={row} t={t} />
                        ) : (
                          <>
                            {formatCurrency(row.contributionMetric)}
                            <div className="text-[11px] text-gray-400">{(row.contributionPercentage * 100).toFixed(1)}%</div>
                          </>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right text-gray-500 dark:text-gray-400">
                        {row.cumulativePercentage === null ? '—' : `${(row.cumulativePercentage * 100).toFixed(1)}%`}
                      </td>
                      <td className="px-4 py-3 text-right text-gray-700 dark:text-gray-300">
                        {formatNumber(row.usageQuantity)}
                        <div className="text-[11px] text-gray-400">
                          {t('inventory:abcClassification.usageEvents', { count: row.usageEventCount })}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right text-gray-700 dark:text-gray-300">{formatNumber(row.currentStock)}</td>
                      <td className="px-4 py-3 text-gray-500 dark:text-gray-400">
                        {t(`inventory:categories.${row.category}`, { defaultValue: row.category })}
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
          {t('inventory:abcClassification.windowSummary', { days: data.window.days })}
        </p>
      )}
    </div>
  );
}

function UnclassifiedReason({ row, t }: { row: AbcItemDto; t: (key: string, opts?: any) => string }) {
  const reasonKey =
    row.usageBasis === 'NO_USAGE'
      ? 'noUsage'
      : row.usageBasis === 'FULLY_UNPRICED'
        ? 'fullyUnpriced'
        : row.usageBasis === 'PARTIALLY_PRICED'
          ? 'partiallyPriced'
          : 'noUsage';
  return <span className="text-xs text-gray-400">{t(`inventory:abcClassification.unclassifiedReason.${reasonKey}`)}</span>;
}

function AbcMobileCard({
  row,
  formatCurrency,
  formatNumber,
  t,
}: {
  row: AbcItemDto;
  formatCurrency: (v: number) => string;
  formatNumber: (v: number) => string;
  t: (key: string, opts?: any) => string;
}) {
  return (
    <div className="card p-4 space-y-2">
      <div className="flex items-center justify-between">
        <p className="font-medium text-gray-900 dark:text-white">{row.itemName}</p>
        <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold ${CLASS_BADGE_STYLES[row.abcClass]}`}>
          {row.abcClass === 'UNCLASSIFIED' ? t('inventory:abcClassification.classLabel.UNCLASSIFIED') : row.abcClass}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-3 text-sm">
        <div>
          <p className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:abcClassification.columns.contribution')}</p>
          {row.abcClass === 'UNCLASSIFIED' ? (
            <UnclassifiedReason row={row} t={t} />
          ) : (
            <p className="text-gray-900 dark:text-white">{formatCurrency(row.contributionMetric)}</p>
          )}
        </div>
        <div>
          <p className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:abcClassification.columns.usage')}</p>
          <p className="text-gray-700 dark:text-gray-300">{formatNumber(row.usageQuantity)}</p>
        </div>
        <div>
          <p className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:abcClassification.columns.currentStock')}</p>
          <p className="text-gray-700 dark:text-gray-300">{formatNumber(row.currentStock)}</p>
        </div>
        <div>
          <p className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:abcClassification.columns.category')}</p>
          <p className="text-gray-700 dark:text-gray-300">{t(`inventory:categories.${row.category}`, { defaultValue: row.category })}</p>
        </div>
      </div>
    </div>
  );
}
