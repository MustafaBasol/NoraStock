/**
 * ServiceCosting.tsx — US-05.3 "Maliyet ve Kârlılık", restructured by
 * EPIC-05-UX-CONV-002 into Filters → KPI → Charts → Detailed data.
 *
 * ── TWO DIFFERENT QUESTIONS, KEPT DIFFERENT ──────────────────────────────
 * This screen reads two endpoints, and conflating them would be the easiest
 * way to publish a wrong number:
 *
 *   GET /treatment-costing/services      — UNIT economics. What ONE unit of
 *     each service costs and earns at today's tariff. Period-independent by
 *     definition, so the date range does NOT apply to it, and the table at
 *     the bottom is that table, unchanged.
 *
 *   GET /treatment-costing/profitability — PERIOD economics. Completed
 *     procedures in the window x that unit economics. Everything above the
 *     table (KPIs, all four charts) reads this, and only this.
 *
 * ── THE HONEST SIMPLIFICATION, STATED ON SCREEN ──────────────────────────
 * The backend's own header says it: profitability aggregates the CURRENT
 * tariff price/cost times the count of procedures completed in the window. It
 * does NOT reconstruct the price that was in effect on each completion date,
 * because this report intentionally uses the CURRENT tariff rather than the
 * snapshot price recorded on each `TreatmentPlanProcedure`. So a service
 * repriced last week reprices its whole history here.
 *
 * That is a real limitation of the data, not of the query, and it is stated
 * in the UI rather than left for a reader to discover — the same principle
 * the consumption report applies to its missing cost snapshots. What is NOT
 * done is inventing the missing history.
 *
 * ── WHY THERE IS NO PRACTITIONER PROFITABILITY CHART ─────────────────────
 * §12 offered one "only if existing attribution semantics make this correct".
 * They do not, in the way that chart would imply: the endpoint's
 * `practitionerId` filter resolves through `TreatmentCase.practitionerId` —
 * the clinician a CASE is assigned to — and a procedure has no performer
 * column of its own (see consumptionCostReport.ts's practitioner semantics
 * note, which documents exactly this gap). A bar chart headed "practitioner
 * profitability" would therefore be presenting case assignment as clinical
 * performance. It is deliberately not built.
 *
 * Loss-making rows are still marked in red — an explicit US-05.3 acceptance
 * criterion, not polish.
 */

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { Calculator, AlertTriangle, Info, Loader2 } from 'lucide-react';
import {
  BarChart, Bar, LineChart, Line, XAxis, YAxis, Tooltip, Legend, ResponsiveContainer, CartesianGrid,
} from 'recharts';
import { treatmentCostingService } from '../../services/api';
import { useClinicPreferences } from '../../context/ClinicPreferencesContext';
import { useClinic } from '../../context/ClinicContext';
import ModuleNotEntitled, { isModuleNotEntitledError } from '../../components/inventory/ModuleNotEntitled';
import DateRangeFilter from '../../components/inventory/DateRangeFilter';
import ReportExportControls from '../../components/reports/ReportExportControls';
import { ChartFrame, ReportKpi, TruncatedAxisTick } from '../../components/inventory/reportCharts';
import { resolvePreset, type DateRange } from '../../utils/dateRangePresets';
import { buildListSearchParams, readParam } from '../../utils/listQueryState';
import type { ServiceCostRowDto } from '../../components/inventory/inventoryApiTypes';
import { getLocalizedErrorMessage } from '../../utils/errors';

type ProfitabilityService = {
  serviceId: string;
  name: string;
  completedCount: number;
  totalRevenue: number;
  totalCost: number;
  totalGrossProfit: number;
};

type ProfitabilityTrendPoint = {
  period: string;
  granularity: 'day' | 'week' | 'month';
  revenue: number;
  cost: number;
  grossProfit: number;
  marginRate: number | null;
  procedureCount: number;
};

type ProfitabilityDto = {
  period: { from: string | null; to: string | null; timezone?: string };
  // Additive (Phase 9D R4-A): services with no comparable current tariff are
  // listed here and are NOT part of `services`/`totals`/`trend`.
  reportingCurrency?: string;
  nonComparableServices?: { serviceId: string; name: string; completedCount: number }[];
  services: ProfitabilityService[];
  trend: ProfitabilityTrendPoint[];
  trendGranularity: 'day' | 'week' | 'month';
  totals: {
    totalRevenue: number;
    totalCost: number;
    totalGrossProfit: number;
    marginRate: number | null;
    lossMakingServiceCount: number;
    completedProcedureCount: number;
  };
};

const TOP_N = 8;
const COLORS = { revenue: '#3B82F6', cost: '#F59E0B', profit: '#10B981', margin: '#8B5CF6' };

export default function ServiceCosting() {
  const { t } = useTranslation(['inventory', 'common']);
  const { formatCurrency } = useClinicPreferences();
  const { selectedClinicId } = useClinic();
  const [searchParams, setSearchParams] = useSearchParams();

  const [rows, setRows] = useState<ServiceCostRowDto[]>([]);
  const [profitability, setProfitability] = useState<ProfitabilityDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  // The window lives in the URL so the view is shareable and survives a
  // refresh. "Bu Ay" here means exactly what it means on the consumption
  // report: both send `YYYY-MM-DD` calendar days, and both backends resolve
  // them in the CLINIC's timezone with an inclusive final day.
  const defaultRange = useMemo(() => resolvePreset('thisMonth'), []);
  const range: DateRange = {
    from: readParam(searchParams, 'from', defaultRange.from),
    to: readParam(searchParams, 'to', defaultRange.to),
  };

  // EPIC-05-UX-MOBILE-CLINIC-001-R2: `load` did not depend on
  // `selectedClinicId`, so this report kept showing the previous clinic's
  // costing figures after a switch via the global ClinicSwitcher until a
  // full browser refresh — the axios interceptor already scopes both
  // requests to the currently selected clinic, so nothing but a re-run of
  // this fetch was missing. `requestEpochRef` guards against a slower
  // clinic-A response landing after a faster clinic-B one already rendered.
  const requestEpochRef = useRef(0);
  const load = useCallback(async () => {
    const epoch = ++requestEpochRef.current;
    setLoading(true);
    setError(null);
    try {
      const [servicesRes, profitRes] = await Promise.all([
        treatmentCostingService.getServices(),
        // A 403 here is not fatal: the unit-cost table needs
        // inventory.cost.read while the period report needs
        // inventory.report.read, and a role can hold the first without the
        // second. That role keeps the table and simply gets no period layer.
        treatmentCostingService
          .getProfitability({ from: range.from, to: range.to })
          .catch(() => null),
      ]);
      if (epoch !== requestEpochRef.current) return;
      setRows(Array.isArray(servicesRes.data) ? servicesRes.data : servicesRes.data?.services ?? []);
      setProfitability((profitRes?.data as ProfitabilityDto) ?? null);
    } catch (err: any) {
      if (epoch !== requestEpochRef.current) return;
      if (isModuleNotEntitledError(err)) setModuleDisabled(true);
      else setError(getLocalizedErrorMessage(err, t('inventory:serviceCosting.errors.loadFailed')));
    } finally {
      if (epoch === requestEpochRef.current) setLoading(false);
    }
  }, [range.from, range.to, t, selectedClinicId]);

  useEffect(() => { load(); }, [load]);

  const setRange = useCallback(
    (next: DateRange) => {
      setSearchParams(
        buildListSearchParams(searchParams, { from: next.from, to: next.to }, defaultRange),
        { replace: true },
      );
    },
    [searchParams, setSearchParams, defaultRange],
  );

  if (moduleDisabled) return <ModuleNotEntitled />;

  const lossMakingCount = rows.filter((r) => r.isLossMaking).length;
  const totals = profitability?.totals;
  const services = profitability?.services ?? [];

  // Two DIFFERENT top-N lists over the same period rows: the most profitable
  // and the most expensive. They are not each other's reverse — a
  // high-volume, high-cost service can lead both.
  const mostProfitable = [...services]
    .sort((a, b) => b.totalGrossProfit - a.totalGrossProfit)
    .slice(0, TOP_N);
  const highestCost = [...services]
    .sort((a, b) => b.totalCost - a.totalCost)
    .slice(0, TOP_N);

  const trend = profitability?.trend ?? [];
  const hasPeriodData = (totals?.completedProcedureCount ?? 0) > 0;

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 bg-blue-100 dark:bg-blue-900 rounded-xl flex items-center justify-center">
          <Calculator size={20} className="text-blue-600 dark:text-blue-400" />
        </div>
        <div>
          <h1 className="text-xl font-bold text-gray-900 dark:text-white">{t('inventory:serviceCosting.title')}</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400">{t('inventory:serviceCosting.subtitle')}</p>
        </div>
      </div>

      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}

      {/* ── 1. Filters ── */}
      <div className="card p-4 flex flex-wrap items-center gap-3">
        <DateRangeFilter value={range} onChange={setRange} />
        <p className="text-xs text-gray-400">{t('inventory:serviceCosting.periodScopeHint')}</p>
        {/* EPIC-05-UX-CONV-001G — exports the PERIOD report (the same
            /treatment-costing/profitability data the KPIs and charts read) for
            the range on screen, server-side through the central export. The
            clinic is the one the request already resolves to (axios interceptor),
            never a value chosen here. Disabled while there is no period layer to
            export: still loading, the role got no period report (403 above), or
            no procedure was completed in the window. */}
        <div className="ml-auto">
          <ReportExportControls
            reportKey="service-costing"
            filters={{ from: range.from, to: range.to }}
            disabled={loading || !profitability || !hasPeriodData}
            showPrint={false}
          />
        </div>
      </div>

      {loading && rows.length === 0 ? (
        <div className="flex items-center justify-center py-16 text-gray-400">
          <Loader2 className="animate-spin" size={24} />
        </div>
      ) : (
        <>
          {/* ── 2. KPI summary (period) ── */}
          {profitability && (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <ReportKpi
                label={t('inventory:serviceCosting.kpis.revenue')}
                value={formatCurrency(totals?.totalRevenue ?? 0)}
                hint={t('inventory:serviceCosting.kpis.procedureCount', {
                  count: totals?.completedProcedureCount ?? 0,
                })}
              />
              <ReportKpi
                label={t('inventory:serviceCosting.kpis.cost')}
                value={formatCurrency(totals?.totalCost ?? 0)}
              />
              <ReportKpi
                label={t('inventory:serviceCosting.kpis.grossProfit')}
                value={formatCurrency(totals?.totalGrossProfit ?? 0)}
                tone={(totals?.totalGrossProfit ?? 0) < 0 ? 'negative' : 'positive'}
              />
              <ReportKpi
                label={t('inventory:serviceCosting.kpis.marginRate')}
                value={
                  totals?.marginRate == null
                    ? '—'
                    : `${(totals.marginRate * 100).toFixed(1)}%`
                }
                tone={totals?.marginRate != null && totals.marginRate < 0 ? 'negative' : 'neutral'}
                // A margin over zero revenue is undefined, not 0% — the KPI
                // shows an em dash rather than a number nobody can act on.
                hint={totals?.marginRate == null ? t('inventory:serviceCosting.kpis.marginUndefined') : undefined}
              />
            </div>
          )}

          {/* The limitation, stated where the numbers are, not in a doc. */}
          {profitability && (
            <div className="card p-4 flex items-start gap-2 text-xs text-gray-600 dark:text-gray-300">
              <Info size={14} className="shrink-0 mt-0.5" />
              <span>{t('inventory:serviceCosting.currentTariffNotice')}</span>
            </div>
          )}

          {profitability && (profitability.nonComparableServices?.length ?? 0) > 0 && (
            <div className="card p-4 flex items-start gap-2 text-xs text-amber-700 dark:text-amber-300">
              <Info size={14} className="shrink-0 mt-0.5" />
              <span>{t('inventory:serviceCosting.nonComparableNotice', { count: profitability.nonComparableServices?.length })}</span>
            </div>
          )}

          {lossMakingCount > 0 && (
            <div className="flex items-center gap-2 text-sm text-red-600 dark:text-red-400 font-medium">
              <AlertTriangle size={16} />
              <span>{t('inventory:serviceCosting.lossMakingCount', { count: lossMakingCount })}</span>
            </div>
          )}

          {/* ── 3. Charts (period) ── */}
          {profitability && (
            <div className="grid gap-4 lg:grid-cols-2">
              <ChartFrame
                title={t('inventory:serviceCosting.charts.trend.title')}
                subtitle={t(`inventory:consumptionReport.charts.trend.granularity.${profitability.trendGranularity}`)}
                hasData={hasPeriodData && trend.length > 0}
                className="lg:col-span-2"
              >
                <ResponsiveContainer width="100%" height={260}>
                  <LineChart data={trend} margin={{ left: 8, right: 8 }}>
                    <CartesianGrid strokeDasharray="3 3" className="stroke-gray-200 dark:stroke-gray-700" />
                    <XAxis dataKey="period" tick={{ fontSize: 11 }} />
                    <YAxis tick={{ fontSize: 11 }} width={80} />
                    <Tooltip formatter={(v: unknown) => formatCurrency(Number(v) || 0)} />
                    <Legend />
                    <Line type="monotone" dataKey="revenue" stroke={COLORS.revenue} strokeWidth={2} dot={false} name={String(t('inventory:serviceCosting.kpis.revenue'))} />
                    <Line type="monotone" dataKey="cost" stroke={COLORS.cost} strokeWidth={2} dot={false} name={String(t('inventory:serviceCosting.kpis.cost'))} />
                    <Line type="monotone" dataKey="grossProfit" stroke={COLORS.profit} strokeWidth={2} dot={false} name={String(t('inventory:serviceCosting.kpis.grossProfit'))} />
                  </LineChart>
                </ResponsiveContainer>
              </ChartFrame>

              <ChartFrame
                title={t('inventory:serviceCosting.charts.marginTrend.title')}
                hasData={hasPeriodData && trend.some((p) => p.marginRate != null)}
              >
                <ResponsiveContainer width="100%" height={220}>
                  <LineChart data={trend.map((p) => ({ ...p, marginPct: p.marginRate == null ? null : p.marginRate * 100 }))} margin={{ left: 8, right: 8 }}>
                    <CartesianGrid strokeDasharray="3 3" className="stroke-gray-200 dark:stroke-gray-700" />
                    <XAxis dataKey="period" tick={{ fontSize: 11 }} />
                    <YAxis tick={{ fontSize: 11 }} width={50} unit="%" />
                    <Tooltip formatter={(v: unknown) => (v == null ? '—' : `${Number(v).toFixed(1)}%`)} />
                    {/* `connectNulls` is deliberately OFF: a period with no
                        revenue has an UNDEFINED margin, and drawing a line
                        through it would invent a value between two real ones. */}
                    <Line type="monotone" dataKey="marginPct" stroke={COLORS.margin} strokeWidth={2} dot={false} connectNulls={false} name={String(t('inventory:serviceCosting.kpis.marginRate'))} />
                  </LineChart>
                </ResponsiveContainer>
              </ChartFrame>

              <ChartFrame
                title={t('inventory:serviceCosting.charts.mostProfitable.title')}
                hasData={mostProfitable.length > 0}
              >
                <ResponsiveContainer width="100%" height={Math.max(200, mostProfitable.length * 30)}>
                  <BarChart data={mostProfitable} layout="vertical" margin={{ left: 8, right: 16 }}>
                    <XAxis type="number" tick={{ fontSize: 11 }} />
                    <YAxis type="category" dataKey="name" width={150} tick={<TruncatedAxisTick />} />
                    <Tooltip
                      formatter={(value: unknown, _n: unknown, entry: any) => [
                        formatCurrency(Number(value) || 0),
                        t('inventory:serviceCosting.charts.tooltipProfit', {
                          count: entry?.payload?.completedCount ?? 0,
                        }),
                      ]}
                    />
                    <Bar dataKey="totalGrossProfit" fill={COLORS.profit} name={String(t('inventory:serviceCosting.kpis.grossProfit'))} />
                  </BarChart>
                </ResponsiveContainer>
              </ChartFrame>

              <ChartFrame
                title={t('inventory:serviceCosting.charts.highestCost.title')}
                hasData={highestCost.length > 0}
                className="lg:col-span-2"
              >
                <ResponsiveContainer width="100%" height={Math.max(200, highestCost.length * 30)}>
                  <BarChart data={highestCost} layout="vertical" margin={{ left: 8, right: 16 }}>
                    <XAxis type="number" tick={{ fontSize: 11 }} />
                    <YAxis type="category" dataKey="name" width={150} tick={<TruncatedAxisTick />} />
                    <Tooltip
                      formatter={(value: unknown, _n: unknown, entry: any) => [
                        formatCurrency(Number(value) || 0),
                        t('inventory:serviceCosting.charts.tooltipCost', {
                          count: entry?.payload?.completedCount ?? 0,
                        }),
                      ]}
                    />
                    <Bar dataKey="totalCost" fill={COLORS.cost} name={String(t('inventory:serviceCosting.kpis.cost'))} />
                  </BarChart>
                </ResponsiveContainer>
              </ChartFrame>
            </div>
          )}

          {/* ── 4. Detailed data (UNIT economics, period-independent) ── */}
          <div className="space-y-2">
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
              {t('inventory:serviceCosting.unitTableTitle')}
            </h2>
            <p className="text-xs text-gray-400">{t('inventory:serviceCosting.unitTableHint')}</p>

            {rows.length === 0 ? (
              <div className="card p-6 text-center text-gray-500 dark:text-gray-400">
                <Calculator size={36} className="mx-auto mb-3 opacity-40" />
                <p>{t('inventory:serviceCosting.empty')}</p>
              </div>
            ) : (
              <div className="card overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50 dark:bg-gray-700/50 text-xs text-gray-500 dark:text-gray-400 uppercase tracking-wide">
                      <tr>
                        <th className="px-4 py-3 text-left">{t('inventory:serviceCosting.fields.service')}</th>
                        <th className="px-4 py-3 text-right">{t('inventory:serviceCosting.fields.materialCost')}</th>
                        <th className="px-4 py-3 text-right hidden md:table-cell">{t('inventory:serviceCosting.fields.laborCost')}</th>
                        <th className="px-4 py-3 text-right hidden md:table-cell">{t('inventory:serviceCosting.fields.overheadCost')}</th>
                        <th className="px-4 py-3 text-right">{t('inventory:serviceCosting.fields.totalCost')}</th>
                        <th className="px-4 py-3 text-right">{t('inventory:serviceCosting.fields.price')}</th>
                        <th className="px-4 py-3 text-right">{t('inventory:serviceCosting.fields.margin')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                      {rows.map((row) => {
                        const isLoss = row.isLossMaking;
                        return (
                          <Fragment key={row.serviceId}>
                            <tr
                              onClick={() => setExpanded((prev) => (prev === row.serviceId ? null : row.serviceId))}
                              className={`cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-700/30 ${isLoss ? 'bg-red-50/60 dark:bg-red-900/20' : ''}`}
                            >
                              <td className="px-4 py-3">
                                <div className="flex items-center gap-2">
                                  {isLoss && <AlertTriangle size={14} className="text-red-500 shrink-0" />}
                                  <span className={`font-medium ${isLoss ? 'text-red-700 dark:text-red-300' : 'text-gray-900 dark:text-white'}`}>
                                    {row.name}
                                  </span>
                                </div>
                              </td>
                              <td className="px-4 py-3 text-right text-gray-700 dark:text-gray-300">{formatCurrency(row.materialCost)}</td>
                              <td className="px-4 py-3 text-right hidden md:table-cell text-gray-500 dark:text-gray-400">{formatCurrency(row.laborCost)}</td>
                              <td className="px-4 py-3 text-right hidden md:table-cell text-gray-500 dark:text-gray-400">{formatCurrency(row.overheadCost)}</td>
                              <td className={`px-4 py-3 text-right font-semibold ${isLoss ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-white'}`}>
                                {formatCurrency(row.totalCost)}
                              </td>
                              <td className="px-4 py-3 text-right text-gray-700 dark:text-gray-300">
                                {row.price != null ? formatCurrency(row.price) : '—'}
                              </td>
                              <td className={`px-4 py-3 text-right font-semibold ${isLoss ? 'text-red-600 dark:text-red-400' : 'text-green-600 dark:text-green-400'}`}>
                                {row.marginRate != null ? `${(row.marginRate * 100).toFixed(1)}%` : '—'}
                              </td>
                            </tr>
                            {expanded === row.serviceId && row.components.length > 0 && (
                              <tr>
                                <td colSpan={7} className="px-4 pb-3 pt-0 bg-gray-50/60 dark:bg-gray-900/30">
                                  <div className="text-xs text-gray-500 dark:text-gray-400 space-y-1 pl-6">
                                    {row.components.map((c) => (
                                      <div key={c.inventoryItemId} className="flex justify-between max-w-md">
                                        <span>{c.name} × {c.quantity}</span>
                                        <span>{formatCurrency(c.lineCost)}</span>
                                      </div>
                                    ))}
                                  </div>
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
