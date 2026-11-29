/**
 * ConsumptionReport.tsx — EPIC-05-AN-001 "Sarf ve Maliyet İzlenebilirliği",
 * restructured by EPIC-05-UX-CONV-002 into Filters → KPI → Charts → Table.
 *
 * Reads the permission-gated endpoints in
 * server/src/routes/inventoryConsumptionReports.ts. Everything shown here is
 * decided by the BACKEND: cost figures arrive as `null` for a caller without
 * `inventory.cost.read`, and the patient/procedure axes answer 403
 * (`INVENTORY_PATIENT_LINKAGE_DENIED`) for a warehouse or courier role. This
 * page renders that refusal; it never re-decides it, and hiding a tab is
 * never the control.
 *
 * ── THE CHARTS CANNOT DISAGREE WITH THE TABLE ────────────────────────────
 * `summary`, `trend`, `topItemsByQuantity` and `topItemsByCost` arrive in the
 * SAME response as `groups`, folded from the SAME ledger rows, under the same
 * window and the same cost rule (see reportExtras() in that route file). No
 * number on this page is computed in the browser from a different source, and
 * there is no second request that could answer a slightly different question.
 *
 * ── COST HONESTY, PRESERVED VERBATIM ─────────────────────────────────────
 * Two things a naive report would hide, both still shown:
 *   - `costBasis.complete === false` means part of that bucket's quantity was
 *     consumed BEFORE EPIC-05-COST-001 (or with no price on record) and
 *     carries no movement-time cost. The money figure is real but PARTIAL,
 *     and it says so instead of quietly under-reporting. Nothing is ever
 *     backfilled with today's price — see consumptionCostReport.ts's header
 *     for why no honest backfill exists.
 *   - `attributionQuality` says HOW each line was attributed to a
 *     practitioner. Lines counted under `INVENTORY_ACTOR` were attributed
 *     only to whoever recorded the movement — which may not be the treating
 *     clinician — so the row is flagged rather than presented as clinical fact.
 * The charts inherit both: an unpriced line contributes to quantity and to
 * `unpricedQuantity`, and contributes NOTHING to any money series.
 *
 * Deep-linkable: /inventory/consumption-report?itemId=…&from=…&to=… is the
 * drill-down target for the Pro dashboard's consumption card and charts.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { BarChart3, Loader2, AlertTriangle, ShieldAlert, Info, Lock } from 'lucide-react';
import {
  BarChart, Bar, LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid,
} from 'recharts';
import {
  inventoryConsumptionReportService,
  type ConsumptionReportParams,
} from '../../services/api';
import { useClinicPreferences } from '../../context/ClinicPreferencesContext';
import { useClinic } from '../../context/ClinicContext';
import ModuleNotEntitled, { isModuleNotEntitledError } from '../../components/inventory/ModuleNotEntitled';
import DateRangeFilter from '../../components/inventory/DateRangeFilter';
import { ChartFrame, ReportKpi, TruncatedAxisTick } from '../../components/inventory/reportCharts';
import { resolvePreset, type DateRange } from '../../utils/dateRangePresets';
import { buildListSearchParams, nextSortState, readParam, type ListSortState } from '../../utils/listQueryState';
import { applyGroupView, sanitizeGroupViewParams } from '../../utils/consumptionGroupView';
import { ActiveFilterChips, SortableTh, type FilterChip } from '../../components/inventory/ListControls';
import ReportExportControls from '../../components/reports/ReportExportControls';

type Axis = 'group' | 'practitioner' | 'service';

type AttributionSource =
  | 'CUSTODY_PRACTITIONER'
  | 'TREATMENT_CASE_PRACTITIONER'
  | 'INVENTORY_ACTOR'
  | 'UNATTRIBUTED';

type CostBasisSummary = {
  snapshotLines: number;
  unpricedLines: number;
  unpricedQuantity: number;
  complete: boolean;
};

type ConsumptionGroupDto = {
  key: string;
  label: string | null;
  quantity: number;
  totalCost: number | null;
  lineCount: number;
  itemCount: number;
  costBasis: CostBasisSummary;
  attributionQuality: Record<AttributionSource, number>;
};

type TrendPointDto = {
  period: string;
  granularity: 'day' | 'week' | 'month';
  quantity: number;
  cost: number | null;
  lineCount: number;
  unpricedQuantity: number;
};

type ConsumptionReportDto = {
  groupBy: Axis;
  window: { from: string; to: string; timezone: string; truncated: boolean };
  canReadCost: boolean;
  groups: ConsumptionGroupDto[];
  summary: {
    quantity: number;
    totalCost: number | null;
    itemCount: number;
    lineCount: number;
    costBasis: CostBasisSummary;
  };
  trend: TrendPointDto[];
  trendGranularity: 'day' | 'week' | 'month';
  topItemsByQuantity: ConsumptionGroupDto[];
  topItemsByCost: ConsumptionGroupDto[] | null;
};

/** True only for a 403 the backend raised because of the patient-linkage rule. */
function isPatientLinkageDenied(err: unknown): boolean {
  const e = err as { response?: { status?: number; data?: { code?: string } } };
  return e?.response?.status === 403 && e?.response?.data?.code === 'INVENTORY_PATIENT_LINKAGE_DENIED';
}

const FILTER_KEYS = [
  'practitionerId',
  'itemId',
  'batchId',
  'externalGroupRef',
  'externalServiceRef',
  'externalRefType',
  'externalRefId',
] as const;

/**
 * EPIC-05-UX-CONV-001F — table-level filters over the already-aggregated
 * `groups`. The date window is NOT here: the top-level range is canonical and
 * every filter, sort and export inherits it.
 */
export type ViewFilters = {
  q: string;
  costMin: string;
  costMax: string;
  partialCostOnly: boolean;
  weakAttributionOnly: boolean;
};

export const EMPTY_VIEW_FILTERS: ViewFilters = { q: '', costMin: '', costMax: '', partialCostOnly: false, weakAttributionOnly: false };

/**
 * What survives a breakdown switch. The name search is about THIS axis's row
 * labels (a practitioner called "Ayse" is not a patient called "Ayse") and the
 * attribution filter exists on the practitioner axis only, so both are
 * cleared. The cost range and the partial-cost lens mean the same thing on
 * every axis and are kept.
 */
export function filtersAfterAxisChange(filters: ViewFilters): ViewFilters {
  return { ...filters, q: '', weakAttributionOnly: false };
}

/** How many bars the axis chart draws before it stops being readable. */
const AXIS_CHART_TOP_N = 10;

const COLORS = { quantity: '#3B82F6', cost: '#F59E0B' };

export default function ConsumptionReport() {
  const { t } = useTranslation(['inventory', 'common']);
  const { formatCurrency } = useClinicPreferences();
  const { selectedClinicId } = useClinic();
  const [searchParams, setSearchParams] = useSearchParams();

  const [axis, setAxis] = useState<Axis>('practitioner');
  const [viewFilters, setViewFilters] = useState<ViewFilters>(EMPTY_VIEW_FILTERS);
  const [sortState, setSortState] = useState<ListSortState>({ sort: '', order: 'asc' });
  /**
   * The measure the two "top N" charts are read in. Quantity and cost rank
   * DIFFERENTLY — a box of gloves outnumbers an implant by orders of
   * magnitude and costs a fraction of it — so the backend ranks the full
   * item aggregate in both measures and this only picks which list to draw.
   * Re-sorting one list by the other measure would silently omit the
   * expensive items entirely.
   */
  const [measure, setMeasure] = useState<'quantity' | 'cost'>('cost');

  // The window lives in the URL, so a report is shareable, survives a
  // refresh, and is reachable by the browser's back button — and so the Pro
  // dashboard's "bu ayki tüketim" card can deep-link into this exact period.
  const defaultRange = useMemo(() => resolvePreset('last30Days'), []);
  const range: DateRange = {
    from: readParam(searchParams, 'from', defaultRange.from),
    to: readParam(searchParams, 'to', defaultRange.to),
  };

  const [data, setData] = useState<ConsumptionReportDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [denied, setDenied] = useState(false);
  // The group-reference axis is subject-linked: the backend answers 403 INVENTORY_PATIENT_LINKAGE_DENIED for roles
  // without subject-linkage visibility. Once seen, the tab is hidden (reset when the site changes).
  const [groupAxisAllowed, setGroupAxisAllowed] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Drill-down filters arrive in the URL and stay there, so the view is
  // shareable and the browser's back button returns to the wider report.
  const drillFilters = useMemo(() => {
    const out: ConsumptionReportParams = {};
    for (const key of FILTER_KEYS) {
      const value = searchParams.get(key);
      if (value) out[key] = value;
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams.toString()]);

  // EPIC-05-UX-MOBILE-CLINIC-001-R2: `load` did not depend on
  // `selectedClinicId`, so this report kept showing the previous clinic's
  // consumption figures after a switch via the global ClinicSwitcher until a
  // full browser refresh — the axios interceptor already scopes the request
  // to the currently selected clinic, so nothing but a re-run of this fetch
  // was missing. `requestEpochRef` guards against a slower clinic-A response
  // landing after a faster clinic-B one already rendered.
  const requestEpochRef = useRef(0);
  const load = useCallback(async () => {
    const epoch = ++requestEpochRef.current;
    setLoading(true);
    setDenied(false);
    setError(null);
    try {
      const params: ConsumptionReportParams = { from: range.from, to: range.to, ...drillFilters };
      const call =
        axis === 'group'
          ? inventoryConsumptionReportService.byGroup
          : axis === 'service'
            ? inventoryConsumptionReportService.byService
            : inventoryConsumptionReportService.byPractitioner;
      const res = await call(params);
      if (epoch !== requestEpochRef.current) return;
      setData(res.data as ConsumptionReportDto);
    } catch (err) {
      if (epoch !== requestEpochRef.current) return;
      setData(null);
      if (isModuleNotEntitledError(err)) setModuleDisabled(true);
      else if (isPatientLinkageDenied(err)) {
        if (axis === 'group') {
          setGroupAxisAllowed(false);
          setAxis('practitioner');
        } else {
          setDenied(true);
        }
      }
      else setError(t('inventory:consumptionReport.loadFailed'));
    } finally {
      if (epoch === requestEpochRef.current) setLoading(false);
    }
  }, [axis, range.from, range.to, drillFilters, t, selectedClinicId]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    setGroupAxisAllowed(true);
  }, [selectedClinicId]);

  const setRange = useCallback(
    (next: DateRange) => {
      setSearchParams(
        buildListSearchParams(searchParams, { from: next.from, to: next.to }, defaultRange),
        { replace: true },
      );
    },
    [searchParams, setSearchParams, defaultRange],
  );

  const changeAxis = (next: Axis) => {
    if (next === axis) return;
    setAxis(next);
    setViewFilters(filtersAfterAxisChange);
  };

  if (moduleDisabled) return <ModuleNotEntitled />;

  const AXES: { key: Axis; label: string }[] = [
    { key: 'practitioner', label: t('inventory:consumptionReport.axes.practitioner') },
    ...(groupAxisAllowed ? [{ key: 'group' as Axis, label: t('inventory:consumptionReport.axes.group') }] : []),
    { key: 'service', label: t('inventory:consumptionReport.axes.service') },
  ];

  const activeDrills = Object.entries(drillFilters);

  const clearDrill = (key: string) => {
    const next = new URLSearchParams(searchParams);
    next.delete(key);
    setSearchParams(next, { replace: true });
  };

  const clearAllFilters = () => {
    const next = new URLSearchParams(searchParams);
    for (const key of FILTER_KEYS) next.delete(key);
    setSearchParams(next, { replace: true });
    setViewFilters(EMPTY_VIEW_FILTERS);
  };

  const clearChip = (key: string) => {
    if (key.startsWith('view:')) {
      const field = key.slice(5) as keyof ViewFilters;
      setViewFilters((v) => ({ ...v, [field]: typeof v[field] === 'boolean' ? false : '' }));
    } else {
      clearDrill(key);
    }
  };

  const summary = data?.summary;
  const canReadCost = data?.canReadCost ?? false;
  // Cost is the natural measure for a financial report, but a role without
  // `inventory.cost.read` receives no money at all — for them the toggle is
  // meaningless and quantity is the only readable answer.
  const effectiveMeasure = canReadCost ? measure : 'quantity';

  // The table's filter/sort state, validated for this axis and this caller (a
  // role without cost visibility cannot filter or order by a hidden figure).
  // The export receives exactly these params and re-applies them server-side.
  const viewParams = sanitizeGroupViewParams(
    { ...viewFilters, sort: sortState.sort, order: sortState.order },
    { axis, canReadCost },
  );
  const allGroups = data?.groups ?? [];
  const groups = applyGroupView(allGroups, viewParams);
  const filtersActive = Object.keys(viewParams).some((k) => k !== 'sort' && k !== 'order');

  const filterChips: FilterChip[] = [
    ...activeDrills.map(([key, value]) => ({ key, label: `${key}: ${String(value).slice(0, 8)}…` })),
    ...(viewParams.q ? [{ key: 'view:q', label: `"${viewParams.q}"` }] : []),
    ...(viewParams.costMin !== undefined
      ? [{ key: 'view:costMin', label: `${t('inventory:consumptionReport.columns.totalCost')} ≥ ${viewParams.costMin}` }]
      : []),
    ...(viewParams.costMax !== undefined
      ? [{ key: 'view:costMax', label: `${t('inventory:consumptionReport.columns.totalCost')} ≤ ${viewParams.costMax}` }]
      : []),
    ...(viewParams.partialCostOnly ? [{ key: 'view:partialCostOnly', label: t('inventory:consumptionReport.filters.partialOnly') }] : []),
    ...(viewParams.weakAttributionOnly ? [{ key: 'view:weakAttributionOnly', label: t('inventory:consumptionReport.filters.weakOnly') }] : []),
  ];

  const onSort = (column: string) => setSortState((s) => nextSortState(s, column));

  // What the export receives: the same date window, drill filters, breakdown
  // and table filters/sort the user is looking at. clinicId is added by the
  // API client, exactly as for the report's own requests.
  const exportFilters = {
    groupBy: axis,
    from: range.from,
    to: range.to,
    ...drillFilters,
    ...(viewParams.q ? { q: viewParams.q } : {}),
    ...(viewParams.costMin !== undefined ? { costMin: String(viewParams.costMin) } : {}),
    ...(viewParams.costMax !== undefined ? { costMax: String(viewParams.costMax) } : {}),
    ...(viewParams.partialCostOnly ? { partialCostOnly: 'true' } : {}),
    ...(viewParams.weakAttributionOnly ? { weakAttributionOnly: 'true' } : {}),
    ...(viewParams.sort ? { sort: viewParams.sort, order: viewParams.order } : {}),
  } as Record<string, string | undefined>;

  const anyIncomplete = allGroups.some((g) => !g.costBasis.complete);
  const anyWeakAttribution =
    axis === 'practitioner' &&
    allGroups.some((g) => g.attributionQuality.INVENTORY_ACTOR > 0);

  const topItems =
    effectiveMeasure === 'cost' ? (data?.topItemsByCost ?? []) : (data?.topItemsByQuantity ?? []);

  /**
   * Every aggregate this page added is read defensively. The API and the
   * static bundle are two separately-restarted processes on the same host
   * (PM2 + nginx), so during a deploy the browser can briefly hold a build
   * that is newer than the API answering it. A missing aggregate must render
   * an empty chart, never a white screen.
   */
  const trend = data?.trend ?? [];

  // The axis chart draws the SAME `groups` the table below lists, capped at a
  // readable number of bars. It is never a separate query.
  const axisChartRows = groups
    .slice()
    .sort((a, b) =>
      effectiveMeasure === 'cost'
        ? (b.totalCost ?? 0) - (a.totalCost ?? 0)
        : b.quantity - a.quantity,
    )
    .slice(0, AXIS_CHART_TOP_N)
    .map((g) => ({
      name: g.label ?? t('inventory:consumptionReport.unlabelled'),
      value: effectiveMeasure === 'cost' ? (g.totalCost ?? 0) : g.quantity,
      quantity: g.quantity,
      cost: g.totalCost,
      complete: g.costBasis.complete,
    }));

  const measureLabel =
    effectiveMeasure === 'cost'
      ? t('inventory:consumptionReport.measures.cost')
      : t('inventory:consumptionReport.measures.quantity');
  const formatMeasure = (value: number) =>
    effectiveMeasure === 'cost' ? formatCurrency(value) : value.toLocaleString();

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 bg-indigo-100 dark:bg-indigo-900 rounded-xl flex items-center justify-center">
          <BarChart3 size={20} className="text-indigo-600 dark:text-indigo-400" />
        </div>
        <div>
          <h1 className="text-xl font-bold text-gray-900 dark:text-white">
            {t('inventory:consumptionReport.title')}
          </h1>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            {t('inventory:consumptionReport.subtitle')}
          </p>
        </div>
      </div>

      {/* ── 1. Filters ── */}
      <div className="card p-4 flex flex-wrap items-center gap-3">
        <div className="flex gap-2">
          {AXES.map((a) => (
            <button
              key={a.key}
              onClick={() => changeAxis(a.key)}
              className={`px-3 py-2 text-sm font-medium rounded-lg ${
                axis === a.key
                  ? 'bg-blue-600 text-white'
                  : 'bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-600'
              }`}
            >
              {a.label}
            </button>
          ))}
        </div>
        <DateRangeFilter value={range} onChange={setRange} />
        {canReadCost && (
          <div className="flex gap-1 ml-auto">
            {(['cost', 'quantity'] as const).map((m) => (
              <button
                key={m}
                onClick={() => setMeasure(m)}
                className={`px-2.5 py-1.5 text-xs rounded-lg border ${
                  measure === m
                    ? 'border-blue-600 bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300'
                    : 'border-gray-200 dark:border-gray-600 text-gray-500 dark:text-gray-400'
                }`}
              >
                {t(`inventory:consumptionReport.measures.${m}`)}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Table filters + export. The date range above is the ONLY date control. */}
      <div className="card p-4 flex flex-wrap items-end gap-3" data-testid="consumption-view-filters">
        <input
          type="search"
          value={viewFilters.q}
          onChange={(e) => setViewFilters((v) => ({ ...v, q: e.target.value }))}
          placeholder={t(`inventory:consumptionReport.filters.search.${axis}`)}
          aria-label={t(`inventory:consumptionReport.filters.search.${axis}`)}
          className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-700 text-gray-900 dark:text-white w-56"
        />
        {canReadCost && (
          <>
            <label className="text-xs text-gray-500 dark:text-gray-400 flex flex-col gap-1">
              {t('inventory:consumptionReport.filters.costMin')}
              <input
                type="number"
                min={0}
                value={viewFilters.costMin}
                onChange={(e) => setViewFilters((v) => ({ ...v, costMin: e.target.value }))}
                className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-700 text-gray-900 dark:text-white w-28"
              />
            </label>
            <label className="text-xs text-gray-500 dark:text-gray-400 flex flex-col gap-1">
              {t('inventory:consumptionReport.filters.costMax')}
              <input
                type="number"
                min={0}
                value={viewFilters.costMax}
                onChange={(e) => setViewFilters((v) => ({ ...v, costMax: e.target.value }))}
                className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-700 text-gray-900 dark:text-white w-28"
              />
            </label>
            <label className="flex items-center gap-2 text-xs text-gray-600 dark:text-gray-300 pb-2">
              <input
                type="checkbox"
                checked={viewFilters.partialCostOnly}
                onChange={(e) => setViewFilters((v) => ({ ...v, partialCostOnly: e.target.checked }))}
              />
              {t('inventory:consumptionReport.filters.partialOnly')}
            </label>
          </>
        )}
        {axis === 'practitioner' && (
          <label className="flex items-center gap-2 text-xs text-gray-600 dark:text-gray-300 pb-2">
            <input
              type="checkbox"
              checked={viewFilters.weakAttributionOnly}
              onChange={(e) => setViewFilters((v) => ({ ...v, weakAttributionOnly: e.target.checked }))}
            />
            {t('inventory:consumptionReport.filters.weakOnly')}
          </label>
        )}
        <div className="ml-auto">
          <ReportExportControls
            reportKey="inventory-consumption"
            filters={exportFilters}
            disabled={loading || !data || allGroups.length === 0 || denied}
            showPrint={false}
          />
        </div>
      </div>

      <ActiveFilterChips chips={filterChips} onClear={clearChip} onClearAll={clearAllFilters} />
      {filtersActive && (
        <p className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:consumptionReport.filters.scopeHint')}</p>
      )}

      {denied ? (
        <div className="card p-6 flex items-start gap-3 text-sm text-gray-600 dark:text-gray-300">
          <ShieldAlert size={18} className="text-amber-500 shrink-0 mt-0.5" />
          <div>
            <p className="font-medium text-gray-900 dark:text-white">
              {t('inventory:consumptionReport.patientDeniedTitle')}
            </p>
            <p>{t('inventory:consumptionReport.patientDeniedBody')}</p>
          </div>
        </div>
      ) : loading && !data ? (
        <div className="flex items-center justify-center py-16 text-gray-400">
          <Loader2 className="animate-spin" size={24} />
        </div>
      ) : error ? (
        <div className="card p-6 text-center text-sm text-red-600 dark:text-red-400">{error}</div>
      ) : !data || data.groups.length === 0 ? (
        <div className="card p-6 text-center text-gray-500 dark:text-gray-400">
          {t('inventory:consumptionReport.empty')}
        </div>
      ) : (
        <>
          {/* ── 2. KPI summary ──
              Every figure comes from the response's own `summary`, folded
              from the same rows as the table. `itemCount` in particular
              cannot be recovered by summing the groups (two practitioners
              using one item would double-count it), which is exactly why it
              is computed server-side. */}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <ReportKpi
              label={t('inventory:consumptionReport.kpis.totalCost')}
              value={
                summary?.totalCost === null || summary?.totalCost === undefined ? (
                  <Lock size={16} className="text-gray-300 dark:text-gray-600" aria-hidden />
                ) : (
                  formatCurrency(summary.totalCost)
                )
              }
              hint={
                summary && !summary.costBasis.complete
                  ? t('inventory:consumptionReport.kpis.partialCostHint', {
                      lines: summary.costBasis.unpricedLines,
                    })
                  : undefined
              }
              tone={summary && !summary.costBasis.complete ? 'warning' : 'neutral'}
            />
            <ReportKpi
              label={t('inventory:consumptionReport.kpis.totalQuantity')}
              value={(summary?.quantity ?? 0).toLocaleString()}
            />
            <ReportKpi
              label={t('inventory:consumptionReport.kpis.itemCount')}
              value={(summary?.itemCount ?? 0).toLocaleString()}
            />
            <ReportKpi
              label={t('inventory:consumptionReport.kpis.lineCount')}
              value={(summary?.lineCount ?? 0).toLocaleString()}
            />
          </div>

          {/* Caveats the numbers themselves cannot express. */}
          {(anyIncomplete || anyWeakAttribution || data.window.truncated || !data.canReadCost) && (
            <div className="card p-4 space-y-2 text-xs text-gray-600 dark:text-gray-300">
              {!data.canReadCost && (
                <p className="flex items-start gap-2">
                  <Info size={14} className="shrink-0 mt-0.5" />
                  {t('inventory:consumptionReport.noCostPermission')}
                </p>
              )}
              {anyIncomplete && summary && (
                <p className="flex items-start gap-2">
                  <AlertTriangle size={14} className="text-amber-500 shrink-0 mt-0.5" />
                  {/* The exact counts, not a vague warning: an operator has to
                      be able to judge HOW partial the money figure is. Those
                      lines are excluded from every cost figure on this page —
                      never valued at today's price. */}
                  {t('inventory:consumptionReport.partialCostNoticeDetailed', {
                    lines: summary.costBasis.unpricedLines,
                    quantity: summary.costBasis.unpricedQuantity,
                  })}
                </p>
              )}
              {anyWeakAttribution && (
                <p className="flex items-start gap-2">
                  <AlertTriangle size={14} className="text-amber-500 shrink-0 mt-0.5" />
                  {t('inventory:consumptionReport.weakAttributionNotice')}
                </p>
              )}
              {data.window.truncated && (
                <p className="flex items-start gap-2">
                  <AlertTriangle size={14} className="text-amber-500 shrink-0 mt-0.5" />
                  {t('inventory:consumptionReport.truncatedNotice')}
                </p>
              )}
            </div>
          )}

          {/* ── 3. Charts ── */}
          <div className="grid gap-4 lg:grid-cols-2">
            {/* CHART A — the trend. Bucket size is chosen server-side from the
                window (day / week / month), and every point carries the
                granularity it was computed at, so the axis caption states the
                resolution instead of leaving it to be guessed. */}
            <ChartFrame
              title={t('inventory:consumptionReport.charts.trend.title', { measure: measureLabel })}
              subtitle={t(`inventory:consumptionReport.charts.trend.granularity.${data.trendGranularity}`)}
              hasData={trend.some((p) => (effectiveMeasure === 'cost' ? (p.cost ?? 0) : p.quantity) > 0)}
            >
              <ResponsiveContainer width="100%" height={240}>
                <LineChart data={trend} margin={{ left: 8, right: 8 }}>
                  <CartesianGrid strokeDasharray="3 3" className="stroke-gray-200 dark:stroke-gray-700" />
                  <XAxis dataKey="period" tick={{ fontSize: 11 }} />
                  <YAxis tick={{ fontSize: 11 }} width={70} />
                  <Tooltip
                    formatter={(value: unknown) => formatMeasure(Number(value) || 0)}
                    labelFormatter={(label) => String(label)}
                  />
                  <Line
                    type="monotone"
                    dataKey={effectiveMeasure === 'cost' ? 'cost' : 'quantity'}
                    stroke={effectiveMeasure === 'cost' ? COLORS.cost : COLORS.quantity}
                    strokeWidth={2}
                    name={measureLabel}
                    dot={false}
                  />
                </LineChart>
              </ResponsiveContainer>
            </ChartFrame>

            {/* CHART B — top consumed items. Ranked SERVER-side in the chosen
                measure; the two rankings are genuinely different lists. */}
            <ChartFrame
              title={t('inventory:consumptionReport.charts.topItems.title', { measure: measureLabel })}
              hasData={topItems.length > 0}
            >
              <ResponsiveContainer width="100%" height={240}>
                <BarChart
                  data={topItems.map((item) => ({
                    name: item.label ?? t('inventory:consumptionReport.unlabelled'),
                    value: effectiveMeasure === 'cost' ? (item.totalCost ?? 0) : item.quantity,
                    quantity: item.quantity,
                    cost: item.totalCost,
                  }))}
                  layout="vertical"
                  margin={{ left: 8, right: 16 }}
                >
                  <XAxis type="number" tick={{ fontSize: 11 }} />
                  {/* Long Turkish product names are truncated on the axis and
                      recoverable in full from the tooltip — see
                      reportCharts.tsx. */}
                  <YAxis type="category" dataKey="name" width={150} tick={<TruncatedAxisTick />} />
                  <Tooltip
                    formatter={(value: unknown, _name: unknown, entry: any) => [
                      formatMeasure(Number(value) || 0),
                      // Both figures in the tooltip: an operator comparing
                      // items needs "how much" and "how much money" together.
                      entry?.payload?.cost != null && effectiveMeasure === 'quantity'
                        ? `${measureLabel} (${formatCurrency(entry.payload.cost)})`
                        : effectiveMeasure === 'cost'
                          ? `${measureLabel} (${entry?.payload?.quantity ?? 0})`
                          : measureLabel,
                    ]}
                  />
                  <Bar
                    dataKey="value"
                    fill={effectiveMeasure === 'cost' ? COLORS.cost : COLORS.quantity}
                    name={measureLabel}
                  />
                </BarChart>
              </ResponsiveContainer>
            </ChartFrame>

            {/* CHART C — the ACTIVE CONTEXT. Switching the tab above changes
                what this chart is about, because it draws the same `groups`
                the table lists. It is never an independent calculation. */}
            <ChartFrame
              title={t(`inventory:consumptionReport.charts.axis.${axis}`, { measure: measureLabel })}
              hasData={axisChartRows.some((row) => row.value > 0)}
              className="lg:col-span-2"
            >
              <ResponsiveContainer width="100%" height={Math.max(200, axisChartRows.length * 32)}>
                <BarChart data={axisChartRows} layout="vertical" margin={{ left: 8, right: 16 }}>
                  <XAxis type="number" tick={{ fontSize: 11 }} />
                  <YAxis type="category" dataKey="name" width={180} tick={<TruncatedAxisTick />} />
                  <Tooltip
                    formatter={(value: unknown, _name: unknown, entry: any) => [
                      formatMeasure(Number(value) || 0),
                      entry?.payload?.complete === false
                        ? t('inventory:consumptionReport.charts.partialTooltip')
                        : measureLabel,
                    ]}
                  />
                  <Bar
                    dataKey="value"
                    fill={effectiveMeasure === 'cost' ? COLORS.cost : COLORS.quantity}
                    name={measureLabel}
                  />
                </BarChart>
              </ResponsiveContainer>
            </ChartFrame>
          </div>

          {/* ── 4. Detailed table ── */}
          <div className="card overflow-hidden">
            {filtersActive && (
              <p className="px-4 pt-3 text-xs text-gray-500 dark:text-gray-400" data-testid="consumption-filtered-count">
                {t('inventory:consumptionReport.filters.showing', { shown: groups.length, total: allGroups.length })}
              </p>
            )}
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-gray-50 dark:bg-gray-700/50 text-left text-xs uppercase text-gray-500 dark:text-gray-400">
                  <tr>
                    <SortableTh label={t(`inventory:consumptionReport.columns.${axis}`)} column="label" state={sortState} onSort={onSort} />
                    <SortableTh label={t('inventory:consumptionReport.columns.quantity')} column="quantity" state={sortState} onSort={onSort} align="right" />
                    <SortableTh label={t('inventory:consumptionReport.columns.items')} column="itemCount" state={sortState} onSort={onSort} align="right" />
                    <SortableTh label={t('inventory:consumptionReport.columns.lines')} column="lineCount" state={sortState} onSort={onSort} align="right" />
                    {/* No sort affordance without cost visibility: ordering by a hidden figure would leak its ranking. */}
                    <SortableTh
                      label={t('inventory:consumptionReport.columns.totalCost')}
                      column={canReadCost ? 'totalCost' : undefined}
                      state={sortState}
                      onSort={onSort}
                      align="right"
                    />
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                  {groups.length === 0 && (
                    <tr>
                      <td colSpan={5} className="px-4 py-6 text-center text-gray-500 dark:text-gray-400">
                        {t('inventory:consumptionReport.filters.noMatches')}
                      </td>
                    </tr>
                  )}
                  {groups.map((g) => (
                    <tr key={g.key} className="hover:bg-gray-50 dark:hover:bg-gray-700/30">
                      <td className="px-4 py-3">
                        <span className="text-gray-900 dark:text-white">
                          {g.label ?? t('inventory:consumptionReport.unlabelled')}
                        </span>
                        {axis === 'practitioner' && g.attributionQuality.INVENTORY_ACTOR > 0 && (
                          <span
                            className="ml-2 px-1.5 py-0.5 text-[10px] rounded bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300"
                            title={t('inventory:consumptionReport.weakAttributionNotice')}
                          >
                            {t('inventory:consumptionReport.actorOnly', {
                              count: g.attributionQuality.INVENTORY_ACTOR,
                            })}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums">{g.quantity}</td>
                      <td className="px-4 py-3 text-right tabular-nums">{g.itemCount}</td>
                      <td className="px-4 py-3 text-right tabular-nums">{g.lineCount}</td>
                      <td className="px-4 py-3 text-right tabular-nums">
                        {g.totalCost === null ? (
                          <span className="text-gray-400">—</span>
                        ) : (
                          <>
                            {formatCurrency(g.totalCost)}
                            {!g.costBasis.complete && (
                              <span
                                className="ml-1.5 text-amber-600 dark:text-amber-400"
                                title={t('inventory:consumptionReport.unpricedTooltip', {
                                  quantity: g.costBasis.unpricedQuantity,
                                  lines: g.costBasis.unpricedLines,
                                })}
                              >
                                *
                              </span>
                            )}
                          </>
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
    </div>
  );
}
