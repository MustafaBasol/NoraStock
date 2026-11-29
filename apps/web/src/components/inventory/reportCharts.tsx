/**
 * reportCharts.tsx — EPIC-05-UX-CONV-002. The chart primitives the two
 * inventory reports share, plus the two presentation problems they exist to
 * solve.
 *
 * ── PROBLEM 1: TURKISH PRODUCT NAMES DO NOT FIT ──────────────────────────
 * A horizontal bar chart's category axis gets a fixed pixel width, and real
 * inventory names ("Kompozit Dolgu Seti A2 — Işıkla Sertleşen") overrun it,
 * where Recharts silently clips them mid-word. Every truncation here is
 * therefore paired with a tooltip carrying the FULL name: the chart is
 * skimmable and the exact label is always one hover away, rather than being
 * lost.
 *
 * ── PROBLEM 2: A CHART OF NOTHING IS WORSE THAN NO CHART ─────────────────
 * A time series with no consumption renders as a flat line at zero, which
 * reads as "we measured, and the answer is zero" — indistinguishable from
 * "there is no data for this period". `ChartFrame` renders an explicit empty
 * state instead whenever the series carries no non-zero value, so a real zero
 * month inside a populated range still plots, but an entirely empty range
 * says so in words.
 */

import { useTranslation } from 'react-i18next';

/** Truncate for an axis label, preserving whole words where it can. */
export function truncateLabel(label: string, max = 22): string {
  if (label.length <= max) return label;
  const cut = label.slice(0, max - 1);
  const lastSpace = cut.lastIndexOf(' ');
  // Only break on a space when that keeps most of the budget — otherwise a
  // long first word would collapse the label to two characters.
  const base = lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${base}…`;
}

/**
 * A card wrapper that owns the "is there anything to draw" decision, so no
 * report re-implements it and no report gets it subtly different.
 *
 * `hasData` is the caller's own predicate rather than `rows.length > 0`: a
 * series of ten buckets that are all zero has rows and no information.
 */
export function ChartFrame({
  title,
  subtitle,
  action,
  hasData,
  emptyLabel,
  className,
  children,
}: {
  title: string;
  subtitle?: string;
  action?: React.ReactNode;
  hasData: boolean;
  emptyLabel?: string;
  className?: string;
  children: React.ReactNode;
}) {
  const { t } = useTranslation(['inventory']);
  return (
    <div className={`card p-4 ${className ?? ''}`}>
      <div className="flex items-start justify-between gap-3 mb-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-gray-900 dark:text-white">{title}</h3>
          {subtitle && <p className="text-xs text-gray-400 mt-0.5">{subtitle}</p>}
        </div>
        {action}
      </div>
      {hasData ? (
        children
      ) : (
        <p className="text-sm text-gray-400 py-10 text-center">
          {emptyLabel ?? t('inventory:shared.charts.empty')}
        </p>
      )}
    </div>
  );
}

/**
 * A KPI tile for the report headers.
 *
 * `value` is a ReactNode so a caller can pass a lock icon for a figure the
 * permission matrix withheld — a locked metric must never render as 0, which
 * would read as a measured zero.
 */
export function ReportKpi({
  label,
  value,
  hint,
  tone = 'neutral',
}: {
  label: string;
  value: React.ReactNode;
  hint?: string;
  tone?: 'neutral' | 'warning' | 'positive' | 'negative';
}) {
  const valueTone =
    tone === 'negative'
      ? 'text-red-600 dark:text-red-400'
      : tone === 'positive'
        ? 'text-green-600 dark:text-green-400'
        : tone === 'warning'
          ? 'text-amber-600 dark:text-amber-400'
          : 'text-gray-900 dark:text-white';
  return (
    <div className="card p-4">
      <p className="text-xs font-medium text-gray-500 dark:text-gray-400">{label}</p>
      <p className={`text-xl font-bold mt-1 tabular-nums ${valueTone}`}>{value}</p>
      {hint && <p className="text-[11px] text-gray-400 mt-1">{hint}</p>}
    </div>
  );
}

/**
 * Recharts' default axis renderer takes a plain string. This one truncates for
 * display and hands the full text to the browser's own tooltip via <title>,
 * so even a user who never hovers the BAR can read the label by hovering the
 * axis text.
 */
export function TruncatedAxisTick(props: any) {
  const { x, y, payload } = props;
  const full = String(payload?.value ?? '');
  return (
    <g transform={`translate(${x},${y})`}>
      <text x={-4} y={0} dy={4} textAnchor="end" fontSize={11} fill="currentColor" className="text-gray-500 dark:text-gray-400">
        {truncateLabel(full)}
        <title>{full}</title>
      </text>
    </g>
  );
}
