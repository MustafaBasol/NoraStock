/**
 * ProDashboard.tsx — EPIC-05-UX-001 "Stok ve Tedarik Pro" control-center
 * dashboard. Every card/chart here answers a real operational question; a
 * `null` value from the backend means the current role's permission matrix
 * does not grant that figure (server/src/routes/inventoryDashboard.ts) and
 * renders as a locked state, never a fabricated zero.
 */

import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import {
  BarChart3, Lock, AlertTriangle, Clock3, Wallet, TrendingDown, PackageCheck,
  ScanLine, Receipt, Building2, ClipboardList, ChevronRight, Loader2,
  PackagePlus, FileUp, MapPinned, CheckCircle2, X, Printer, Warehouse, ClipboardCheck,
  ArrowLeftRight, ShieldAlert, Info,
} from 'lucide-react';
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, ComposedChart, Line, Legend } from 'recharts';
import {
  inventoryDashboardService,
  treatmentCostingService,
  inventoryUnitService,
  inventoryService,
  supplierService,
  purchaseInvoiceService,
} from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { useClinic } from '../../context/ClinicContext';
import {
  canViewInventory,
  canViewInventoryLots,
  canViewInventoryCustody,
  canManageInventoryProcurement,
  canViewInventoryCostReports,
  canTransferInventoryCustody,
} from '../../utils/permissions';
import { useClinicPreferences } from '../../context/ClinicPreferencesContext';
import ModuleNotEntitled, { isModuleNotEntitledError } from '../../components/inventory/ModuleNotEntitled';
import InventoryImportModal from '../../components/inventory/InventoryImportModal';
import ItemFormModal from '../../components/inventory/InventoryItemFormModal';
import SupplierFormModal, { type SupplierForm } from '../../components/inventory/SupplierFormModal';
import PurchaseInvoiceFormModal, { type PurchaseInvoiceCreatePayload } from '../../components/inventory/PurchaseInvoiceFormModal';
import CustodyLabelPrintModal from '../../components/inventory/CustodyLabelPrintModal';
import {
  PRO_QUICK_ACTIONS,
  KPI_DRILL_DOWNS,
  consumptionCostDrillDown,
  type ProQuickAction,
  type ModalQuickAction,
  type KpiDrillDown,
} from './proQuickActions';
import type { InventoryUnitLite } from '../inventoryUnitHelpers';
import type {
  InventoryDashboardDto,
  ProfitabilityReportDto,
} from '../../components/inventory/inventoryApiTypes';
import { getLocalizedErrorMessage } from '../../utils/errors';

const CHART_COLORS = { quantity: '#3B82F6', treatmentUse: '#10B981', cost: '#F59E0B', purchasing: '#8B5CF6' };

function formatChartValue(value: unknown): string {
  return typeof value === 'number' ? value.toLocaleString() : String(value ?? '');
}

function LockedValue() {
  return <Lock size={16} className="text-gray-300 dark:text-gray-600" aria-hidden />;
}

/**
 * EPIC-05-UX-CONV-002: a KPI card is OPERATIONAL — clicking it opens the list
 * the number is counting, already filtered to the same predicate the number
 * was counted with (see KPI_DRILL_DOWNS).
 *
 * Two cases are deliberately NOT links:
 *   - `to` omitted: no list corresponds to the figure (total inventory value
 *     is a valuation of everything, so "the filtered list" would be the
 *     unfiltered one), or the role cannot open the destination.
 *   - `locked`: the permission matrix withheld the figure itself, so there is
 *     nothing to drill into and offering a link would promise otherwise.
 */
function KpiCard({
  icon,
  label,
  value,
  tone,
  to,
}: {
  icon: React.ReactNode;
  label: string;
  value: React.ReactNode;
  tone: 'neutral' | 'warning' | 'danger';
  to?: string | null;
}) {
  const toneClasses =
    tone === 'danger'
      ? 'bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-400'
      : tone === 'warning'
        ? 'bg-amber-50 dark:bg-amber-900/20 text-amber-600 dark:text-amber-400'
        : 'bg-blue-50 dark:bg-blue-900/20 text-blue-600 dark:text-blue-400';

  const body = (
    <>
      <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${toneClasses}`}>{icon}</div>
      <div className="min-w-0 flex-1">
        <p className="text-xs font-medium text-gray-500 dark:text-gray-400 truncate">{label}</p>
        <div className="text-xl font-bold text-gray-900 dark:text-white">{value}</div>
      </div>
      {to && <ChevronRight size={16} className="text-gray-300 dark:text-gray-600 shrink-0 self-center" />}
    </>
  );

  if (!to) {
    return <div className="card p-4 flex items-start gap-3">{body}</div>;
  }
  return (
    <Link to={to} className="card p-4 flex items-start gap-3 hover:bg-gray-50 dark:hover:bg-gray-700/40 transition-colors">
      {body}
    </Link>
  );
}

function ActionCenterItem({
  icon,
  label,
  count,
  to,
}: {
  icon: React.ReactNode;
  label: string;
  count: number | null;
  to: string | null;
}) {
  const content = (
    <>
      <div className="flex items-center gap-3 min-w-0">
        <div className="w-8 h-8 rounded-lg bg-gray-100 dark:bg-gray-700 flex items-center justify-center text-gray-500 dark:text-gray-300 shrink-0">
          {icon}
        </div>
        <span className="text-sm text-gray-700 dark:text-gray-200 truncate">{label}</span>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        {count === null ? <LockedValue /> : <span className="text-sm font-semibold text-gray-900 dark:text-white">{count}</span>}
        {to && <ChevronRight size={16} className="text-gray-400" />}
      </div>
    </>
  );

  if (!to) {
    return <div className="flex items-center justify-between px-3 py-2.5 rounded-lg">{content}</div>;
  }
  return (
    <Link to={to} className="flex items-center justify-between px-3 py-2.5 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700/50">
      {content}
    </Link>
  );
}

/**
 * One quick action's styling. Exactly one PRIMARY and one WARNING exist in
 * the whole row (see proQuickActions.ts); everything else is a restrained
 * outline button. Giving every action its own colour would turn a control
 * centre into a colour chart and tell the operator nothing.
 */
const EMPHASIS_CLASSES: Record<ProQuickAction['emphasis'], string> = {
  primary: 'border-blue-600 bg-blue-600 text-white hover:bg-blue-700 hover:border-blue-700',
  warning:
    'border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-900/20 text-amber-700 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/40',
  neutral:
    'border-gray-200 dark:border-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700/50',
};

const QUICK_ACTION_BASE = 'flex items-center gap-2 px-4 py-2.5 rounded-lg border text-sm font-medium';

/**
 * A NAVIGATION quick action. Renders a real <Link>, because it really does
 * take the operator to another page.
 */
function QuickActionLink({
  icon,
  label,
  to,
  emphasis,
}: {
  icon: React.ReactNode;
  label: string;
  to: string;
  emphasis: ProQuickAction['emphasis'];
}) {
  return (
    <Link to={to} className={`${QUICK_ACTION_BASE} ${EMPHASIS_CLASSES[emphasis]}`}>
      {icon}
      {label}
    </Link>
  );
}

/**
 * A MODAL quick action. Renders a <button> and has no `to` at all — which is
 * the point of the fix: this element cannot navigate, so the defect where one
 * click both opened a dialog and left the page is not merely avoided, it is
 * unrepresentable. The route is untouched, and closing the dialog leaves the
 * operator on the Overview.
 */
function QuickActionButton({
  icon,
  label,
  onClick,
  emphasis,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  emphasis: ProQuickAction['emphasis'];
}) {
  return (
    <button type="button" onClick={onClick} className={`${QUICK_ACTION_BASE} ${EMPHASIS_CLASSES[emphasis]}`}>
      {icon}
      {label}
    </button>
  );
}

/** Icon per action id — presentation only; the action table owns everything else. */
const QUICK_ACTION_ICONS: Record<string, React.ReactNode> = {
  newPurchaseInvoice: <Receipt size={16} />,
  newItem: <PackagePlus size={16} />,
  newSupplier: <Building2 size={16} />,
  scan: <ScanLine size={16} />,
  custodyTransfer: <MapPinned size={16} />,
  locationTransfer: <ArrowLeftRight size={16} />,
  custodyOverview: <MapPinned size={16} />,
  importExcel: <FileUp size={16} />,
  printLabels: <Printer size={16} />,
  reviewCriticalStock: <AlertTriangle size={16} />,
  manageLocations: <Warehouse size={16} />,
  physicalCount: <ClipboardCheck size={16} />,
  riskAnalysis: <ShieldAlert size={16} />,
};

export default function ProDashboard() {
  const { t } = useTranslation(['inventory', 'common']);
  const { user } = useAuth();
  const { selectedClinicId } = useClinic();
  const { formatCurrency, formatDate } = useClinicPreferences();
  const [data, setData] = useState<InventoryDashboardDto | null>(null);
  const [profitability, setProfitability] = useState<ProfitabilityReportDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /**
   * EPIC-05-UX-CONV-002 — which quick-action dialog is open, if any.
   *
   * This is the whole of the modal-vs-navigation fix on the state side: the
   * open dialog is COMPONENT state, not a route and not a query parameter.
   * Nothing about the URL changes when one opens, so closing it cannot strand
   * the operator anywhere, a browser back does not have to undo a navigation
   * that was never intended, and a refresh returns a plain Overview rather
   * than silently re-opening a half-filled form.
   */
  const [openModal, setOpenModal] = useState<ModalQuickAction['modal'] | null>(null);
  /** Units for the item form. Fetched once the dialog is actually opened. */
  const [units, setUnits] = useState<InventoryUnitLite[]>([]);
  /** Confirmation banner after an in-place create, since the list is elsewhere. */
  const [flash, setFlash] = useState<string | null>(null);

  // EPIC-05-UX-MOBILE-CLINIC-001-R2: production found this dashboard kept
  // showing the PREVIOUS clinic's KPIs after a switch via the global
  // ClinicSwitcher until a full browser refresh — `load` never depended on
  // `selectedClinicId`, so nothing re-ran it. The axios interceptor already
  // scopes every request to the currently selected clinic (services/api.ts),
  // so the fix is purely "re-issue the fetch", not a backend change.
  // `requestEpochRef` guards the two awaited responses against a second,
  // faster switch landing while the first is still in flight: a load started
  // for clinic A must never overwrite what clinic B's own (later) load put
  // in state.
  const requestEpochRef = useRef(0);
  // RBAC-UX-01 — GET /treatment-costing/profitability needs inventory.report.read: other roles keep the "locked"
  // card without ever issuing the (403) request.
  const canCostReports = canViewInventoryCostReports(user);
  const load = useCallback(async () => {
    const epoch = ++requestEpochRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await inventoryDashboardService.get();
      if (epoch !== requestEpochRef.current) return;
      setData(res.data);

      // Profitability has its own real, tested, permission-gated endpoint
      // (routes/treatmentCosting.ts) — reused directly rather than
      // re-implemented inside the dashboard aggregate. A role without
      // inventory.report.read gets a 403 here, handled as "section hidden",
      // same as every other financial card on this page.
      if (!canCostReports) {
        setProfitability(null);
        return;
      }
      const to = new Date();
      const from = new Date(to.getFullYear(), to.getMonth() - (res.data.windowMonths - 1), 1);
      try {
        const profRes = await treatmentCostingService.getProfitability({
          from: from.toISOString(),
          to: to.toISOString(),
        });
        if (epoch !== requestEpochRef.current) return;
        setProfitability(profRes.data);
      } catch {
        if (epoch === requestEpochRef.current) setProfitability(null);
      }
    } catch (err: any) {
      if (epoch !== requestEpochRef.current) return;
      if (isModuleNotEntitledError(err)) {
        setModuleDisabled(true);
      } else {
        setError(getLocalizedErrorMessage(err, t('inventory:proDashboard.errors.generic')));
      }
    } finally {
      if (epoch === requestEpochRef.current) setLoading(false);
    }
  }, [t, selectedClinicId, canCostReports]);

  useEffect(() => {
    load();
  }, [load]);

  // The item form needs the clinic's units. Fetched only when that dialog is
  // opened — the Overview should not pay for a form nobody asked for.
  useEffect(() => {
    if (openModal !== 'newItem') return;
    let cancelled = false;
    inventoryUnitService
      .getAll({ includeInactive: 'true' })
      .then((res) => { if (!cancelled) setUnits(res.data ?? []); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [openModal, selectedClinicId]);

  /**
   * After an in-place create the Overview shows a short confirmation and
   * refreshes its own figures. It deliberately does NOT navigate to the new
   * record: the operator asked for a dialog on this page, and sending them
   * elsewhere on success would reintroduce exactly the "a modal action also
   * navigated" behaviour this task removed. The confirmation carries the link
   * for anyone who does want to go there.
   */
  const finishModal = useCallback(
    (messageKey: string) => {
      setOpenModal(null);
      setFlash(t(messageKey));
      void load();
    },
    [load, t],
  );

  // EPIC-05-GS1-UDI-002-R1 — same fix as Inventory.tsx's handleSaveItem: this
  // dialog creates a brand-new item, whose clinic is the one currently
  // selected on the Overview, not the caller's home/default clinic.
  const saveItem = useCallback(async (payload: any) => {
    await inventoryService.create(
      selectedClinicId && selectedClinicId !== 'all' ? { ...payload, clinicId: selectedClinicId } : payload,
    );
    finishModal('inventory:proDashboard.created.item');
  }, [finishModal, selectedClinicId]);

  const saveSupplier = useCallback(async (form: SupplierForm) => {
    await supplierService.create({
      name: form.name,
      contactName: form.contactName || null,
      phone: form.phone || null,
      email: form.email || null,
      address: form.address || null,
      taxNumber: form.taxNumber || null,
      taxOffice: form.taxOffice || null,
      paymentTermDays: form.paymentTermDays !== '' ? Number(form.paymentTermDays) : null,
      notes: form.notes || null,
    });
    finishModal('inventory:proDashboard.created.supplier');
  }, [finishModal]);

  const savePurchaseInvoice = useCallback(async (payload: PurchaseInvoiceCreatePayload) => {
    await purchaseInvoiceService.create(payload);
    finishModal('inventory:proDashboard.created.purchaseInvoice');
  }, [finishModal]);

  /**
   * Whether the role may OPEN a KPI's drill-down destination. Mirrors the
   * same frontend predicates the sidebar uses for those pages; each
   * destination re-enforces its own backend gate regardless.
   */
  const canOpenDrillDown = useCallback(
    (drill: KpiDrillDown): boolean => {
      switch (drill.requires) {
        case 'stock': return canViewInventory(user);
        case 'lots': return canViewInventoryLots(user);
        case 'custody': return canViewInventoryCustody(user);
        case 'procurement': return canManageInventoryProcurement(user);
        case 'costReports': return canViewInventoryCostReports(user);
      }
    },
    [user],
  );

  /**
   * A card links only when it has BOTH a real value and a reachable
   * destination. A locked (null) figure is never a link: there is nothing
   * behind it for this role to see.
   */
  const kpiLink = useCallback(
    (key: string, value: number | null | undefined): string | null => {
      if (value === null || value === undefined) return null;
      const drill = KPI_DRILL_DOWNS[key];
      if (!drill || !canOpenDrillDown(drill)) return null;
      return drill.to;
    },
    [canOpenDrillDown],
  );

  if (moduleDisabled) return <ModuleNotEntitled />;

  if (loading && !data) {
    return (
      <div className="flex items-center justify-center py-24 text-gray-400">
        <Loader2 className="animate-spin" size={28} />
      </div>
    );
  }

  if (error) {
    return <div className="card p-6 text-center text-red-600 dark:text-red-400">{error}</div>;
  }

  if (!data) return null;

  const { kpis, charts, actionCenter } = data;
  const topProfitServices = (profitability?.services ?? []).slice(0, 5);
  const visibleActions = PRO_QUICK_ACTIONS.filter((action) => action.gate(user));

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 bg-indigo-100 dark:bg-indigo-900 rounded-xl flex items-center justify-center">
          <BarChart3 size={20} className="text-indigo-600 dark:text-indigo-400" />
        </div>
        <div>
          <h1 className="text-xl font-bold text-gray-900 dark:text-white">{t('inventory:proDashboard.title')}</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400">{t('inventory:proDashboard.subtitle')}</p>
        </div>
      </div>

      {/* Section D — Quick actions.
          EPIC-05-UX-CONV-002: every action is now EITHER a modal or a
          navigation, never both. A modal action renders a <button> that has
          no destination at all, opens its form on this page, and leaves the
          route untouched — so closing it returns the operator here, and the
          back button has no accidental navigation to undo. A navigation
          action renders a <Link> and really is a page workflow.

          Visibility is unchanged from EPIC-05-UX-CONV-001B: each action sits
          behind the predicate mirroring the backend verb its destination
          enforces, so a role is never offered an action it cannot complete.
          That is a usability contract, NOT the access control — every
          destination and every underlying POST re-enforces its own gate
          server-side (requireInventoryPermission).

          The whole table (order, kind, emphasis, group, gate) lives in
          proQuickActions.ts so it can be asserted without rendering. */}
      <div className="flex flex-wrap items-center gap-2">
        {visibleActions.map((action, index) => {
          const previous = visibleActions[index - 1];
          // A hairline between the CREATE group and the OPERATIONS group.
          // Spacing and one divider is the whole of the grouping — no
          // headings, no cards, no second colour.
          const startsNewGroup = previous !== undefined && previous.group !== action.group;
          const label = t(`inventory:proDashboard.quickActions.${action.id}`);
          return (
            <Fragment key={action.id}>
              {startsNewGroup && (
                <span aria-hidden className="hidden sm:block h-6 w-px bg-gray-200 dark:bg-gray-700 mx-1" />
              )}
              {action.kind === 'modal' ? (
                <QuickActionButton
                  icon={QUICK_ACTION_ICONS[action.id]}
                  label={label}
                  emphasis={action.emphasis}
                  onClick={() => { setFlash(null); setOpenModal(action.modal); }}
                />
              ) : (
                <QuickActionLink
                  icon={QUICK_ACTION_ICONS[action.id]}
                  label={label}
                  emphasis={action.emphasis}
                  to={action.to}
                />
              )}
            </Fragment>
          );
        })}
      </div>

      {flash && (
        <div className="card p-3 flex items-center gap-2 text-sm text-green-700 dark:text-green-300 bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-900/50">
          <CheckCircle2 size={16} className="shrink-0" />
          <span className="flex-1">{flash}</span>
          <button
            type="button"
            onClick={() => setFlash(null)}
            aria-label={t('common:close')}
            className="text-green-700/70 dark:text-green-300/70 hover:text-green-900 dark:hover:text-green-100"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* Section A — KPI cards */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <KpiCard
          icon={<Wallet size={18} />}
          label={t('inventory:proDashboard.kpis.totalInventoryValue')}
          value={kpis.totalInventoryValue === null ? <LockedValue /> : formatCurrency(kpis.totalInventoryValue)}
          tone="neutral"
        />
        <KpiCard
          icon={<AlertTriangle size={18} />}
          label={t('inventory:proDashboard.kpis.criticalStockItemCount')}
          value={kpis.criticalStockItemCount}
          tone={kpis.criticalStockItemCount > 0 ? 'danger' : 'neutral'}
          to={kpiLink('criticalStockItemCount', kpis.criticalStockItemCount)}
        />
        <KpiCard
          icon={<Clock3 size={18} />}
          label={t('inventory:proDashboard.kpis.expiringLotsWithin60Days')}
          value={kpis.expiringLotsWithin60Days === null ? <LockedValue /> : kpis.expiringLotsWithin60Days}
          tone={kpis.expiringLotsWithin60Days !== null && kpis.expiringLotsWithin60Days > 0 ? 'warning' : 'neutral'}
          to={kpiLink('expiringLotsWithin60Days', kpis.expiringLotsWithin60Days)}
        />
        <KpiCard
          icon={<TrendingDown size={18} />}
          label={t('inventory:proDashboard.kpis.openSupplierPayable')}
          value={kpis.openSupplierPayable === null ? <LockedValue /> : formatCurrency(kpis.openSupplierPayable)}
          tone="neutral"
          to={kpiLink('openSupplierPayable', kpis.openSupplierPayable)}
        />
        <KpiCard
          icon={<Wallet size={18} />}
          label={t('inventory:proDashboard.kpis.consumptionCostThisMonth')}
          value={kpis.consumptionCostThisMonth === null ? <LockedValue /> : formatCurrency(kpis.consumptionCostThisMonth)}
          tone="neutral"
          /* Not in KPI_DRILL_DOWNS because its filter is a MOVING window:
             "this month" is resolved at click time, since a constant would be
             wrong the moment the month rolled over. */
          to={
            kpis.consumptionCostThisMonth !== null && canViewInventoryCostReports(user)
              ? consumptionCostDrillDown()
              : null
          }
        />
        <KpiCard
          icon={<PackageCheck size={18} />}
          label={t('inventory:proDashboard.kpis.activeCustodyCount')}
          value={kpis.activeCustodyCount === null ? <LockedValue /> : kpis.activeCustodyCount}
          tone="neutral"
          to={kpiLink('activeCustodyCount', kpis.activeCustodyCount)}
        />
      </div>

      {/* Section B — charts */}
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="card p-4">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">{t('inventory:proDashboard.charts.consumptionTrend.title')}</h2>
            {/* EPIC-05-UX-CONV-001E — ConsumptionReport.tsx has always
                described itself as "the drill-down target for the Pro
                dashboard's consumption charts", but no element in src/ ever
                linked to it: /inventory/consumption-report was reachable only
                by typing the URL. This is that missing drill-down. Gated by
                the same report.read mirror the sidebar entry uses. */}
            {canViewInventoryCostReports(user) && (
              <Link
                to="/inventory/consumption-report"
                className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline"
              >
                {t('inventory:proDashboard.charts.consumptionTrend.viewReport')}
                <ChevronRight size={14} />
              </Link>
            )}
          </div>
          {charts.consumptionTrend.every((p) => (p.quantity ?? 0) === 0) ? (
            <p className="text-sm text-gray-400 py-8 text-center">{t('inventory:proDashboard.charts.empty')}</p>
          ) : (
            <ResponsiveContainer width="100%" height={220}>
              <ComposedChart data={charts.consumptionTrend}>
                <XAxis dataKey="month" tick={{ fontSize: 11 }} />
                <YAxis yAxisId="qty" tick={{ fontSize: 11 }} />
                {charts.consumptionTrend[0]?.cost !== null && <YAxis yAxisId="cost" orientation="right" tick={{ fontSize: 11 }} />}
                <Tooltip formatter={formatChartValue} />
                <Legend />
                <Bar yAxisId="qty" dataKey="treatmentUseQuantity" stackId="q" fill={CHART_COLORS.treatmentUse} name={String(t('inventory:proDashboard.charts.consumptionTrend.treatmentUse'))} />
                <Bar yAxisId="qty" dataKey="otherQuantity" stackId="q" fill={CHART_COLORS.quantity} name={String(t('inventory:proDashboard.charts.consumptionTrend.other'))} />
                {charts.consumptionTrend[0]?.cost !== null && (
                  <Line yAxisId="cost" type="monotone" dataKey="cost" stroke={CHART_COLORS.cost} name={String(t('inventory:proDashboard.charts.consumptionTrend.cost'))} />
                )}
              </ComposedChart>
            </ResponsiveContainer>
          )}
        </div>

        <div className="card p-4">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">{t('inventory:proDashboard.charts.topConsumedItems.title')}</h2>
            {/* EPIC-05-INV-ABC-001 — the ranked-by-value analytics behind this
                ranked-by-quantity chart. Same gate as the consumption-report
                link above: both are inventory.report.read surfaces. */}
            {canViewInventoryCostReports(user) && (
              <Link
                to="/inventory/abc-classification"
                className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline"
              >
                {t('inventory:proDashboard.charts.topConsumedItems.viewAbcClassification')}
                <ChevronRight size={14} />
              </Link>
            )}
          </div>
          {charts.topConsumedItems.length === 0 ? (
            <p className="text-sm text-gray-400 py-8 text-center">{t('inventory:proDashboard.charts.empty')}</p>
          ) : (
            <ResponsiveContainer width="100%" height={220}>
              <BarChart data={charts.topConsumedItems} layout="vertical" margin={{ left: 24 }}>
                <XAxis type="number" tick={{ fontSize: 11 }} />
                <YAxis type="category" dataKey="name" width={120} tick={{ fontSize: 11 }} />
                <Tooltip formatter={formatChartValue} />
                <Bar dataKey="quantity" fill={CHART_COLORS.quantity} name={String(t('inventory:proDashboard.charts.topConsumedItems.quantity'))} />
              </BarChart>
            </ResponsiveContainer>
          )}
        </div>

        <div className="card p-4">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-white mb-3 flex items-center gap-1.5">
            {t('inventory:proDashboard.charts.profitability.title')}
            {/* F11-CLINIC-SVC-001 Phase 9C-C — this widget summarizes the SAME
                current-tariff-times-completed-count figures the full
                ServiceCosting.tsx report already discloses inline (see that
                page's currentTariffNotice card); this compact card had no
                equivalent disclosure at all, which risked reading as
                historical realized profit. Reuses the SAME i18n string (no
                new translation keys, no calculation change). */}
            <span title={String(t('inventory:serviceCosting.currentTariffNotice'))} className="inline-flex shrink-0">
              <Info size={13} className="text-gray-400 dark:text-gray-500" aria-hidden="true" />
            </span>
          </h2>
          {profitability === null ? (
            <p className="text-sm text-gray-400 py-8 text-center flex items-center justify-center gap-2"><LockedValue />{t('inventory:proDashboard.charts.locked')}</p>
          ) : topProfitServices.length === 0 ? (
            <p className="text-sm text-gray-400 py-8 text-center">{t('inventory:proDashboard.charts.profitability.empty')}</p>
          ) : (
            <ul className="divide-y divide-gray-100 dark:divide-gray-700">
              {topProfitServices.map((s) => (
                <li key={s.serviceId} className="flex items-center justify-between py-2 text-sm">
                  <span className="text-gray-700 dark:text-gray-200 truncate">{s.name}</span>
                  <span className={`font-semibold ${s.totalGrossProfit < 0 ? 'text-red-600 dark:text-red-400' : 'text-green-600 dark:text-green-400'}`}>
                    {formatCurrency(s.totalGrossProfit)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="card p-4">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-white mb-3">{t('inventory:proDashboard.charts.supplierPurchasing.title')}</h2>
          {charts.supplierPurchasing === null ? (
            <p className="text-sm text-gray-400 py-8 text-center flex items-center justify-center gap-2"><LockedValue />{t('inventory:proDashboard.charts.locked')}</p>
          ) : charts.supplierPurchasing.every((p) => p.invoiceCount === 0) ? (
            <p className="text-sm text-gray-400 py-8 text-center">{t('inventory:proDashboard.charts.empty')}</p>
          ) : (
            <ResponsiveContainer width="100%" height={220}>
              <BarChart data={charts.supplierPurchasing}>
                <XAxis dataKey="month" tick={{ fontSize: 11 }} />
                <YAxis tick={{ fontSize: 11 }} />
                <Tooltip formatter={formatChartValue} />
                <Bar dataKey="total" fill={CHART_COLORS.purchasing} name={String(t('inventory:proDashboard.charts.supplierPurchasing.total'))} />
              </BarChart>
            </ResponsiveContainer>
          )}
        </div>
      </div>

      {/* Section C — action center */}
      <div className="card p-4">
        <h2 className="text-sm font-semibold text-gray-900 dark:text-white mb-2">{t('inventory:proDashboard.actionCenter.title')}</h2>
        <div className="divide-y divide-gray-100 dark:divide-gray-700">
          <ActionCenterItem
            icon={<AlertTriangle size={16} />}
            label={t('inventory:proDashboard.actionCenter.criticalStock')}
            count={actionCenter.criticalStockItemCount}
            to="/inventory/purchase-suggestions"
          />
          <ActionCenterItem
            icon={<Clock3 size={16} />}
            label={t('inventory:proDashboard.actionCenter.expiringLots')}
            count={actionCenter.expiringLotsWithin60Days}
            to={actionCenter.expiringLotsWithin60Days === null ? null : '/inventory/lot-alerts'}
          />
          <ActionCenterItem
            icon={<AlertTriangle size={16} />}
            label={t('inventory:proDashboard.actionCenter.recalledOrQuarantined')}
            count={actionCenter.recalledOrQuarantinedCount}
            to={actionCenter.recalledOrQuarantinedCount === null ? null : '/inventory/lot-alerts'}
          />
          <ActionCenterItem
            icon={<Receipt size={16} />}
            label={t('inventory:proDashboard.actionCenter.pendingPurchaseInvoices')}
            count={actionCenter.pendingPurchaseInvoicesCount}
            to={actionCenter.pendingPurchaseInvoicesCount === null ? null : '/inventory/purchase-invoices'}
          />
          <ActionCenterItem
            icon={<ClipboardList size={16} />}
            label={t('inventory:proDashboard.actionCenter.activeCustody')}
            count={actionCenter.activeCustodyCount}
            to={actionCenter.activeCustodyCount === null ? null : '/inventory/custody'}
          />
        </div>
      </div>

      <p className="text-xs text-gray-400 text-right">
        {t('inventory:proDashboard.generatedAt', { date: formatDate(data.generatedAt) })}
      </p>

      {/* The quick-action dialogs, mounted ON the Overview. Each is the SAME
          component the dedicated page uses — there is no second copy of any
          of these forms — and each closes back to this page. */}
      {openModal === 'newItem' && (
        <ItemFormModal units={units} onSave={saveItem} onClose={() => setOpenModal(null)} canCreateSupplier={canManageInventoryProcurement(user)} />
      )}
      {openModal === 'newSupplier' && (
        <SupplierFormModal onSave={saveSupplier} onClose={() => setOpenModal(null)} />
      )}
      {openModal === 'newPurchaseInvoice' && (
        <PurchaseInvoiceFormModal onCreate={savePurchaseInvoice} onClose={() => setOpenModal(null)} />
      )}
      {/* EPIC-05-TRACE-UNIT-001-R1, production finding E. A MODAL, so opening
          it leaves the route untouched and closing it puts the operator back
          on this Overview — the same either/or rule every other action here
          follows. The PRINT half reuses the canonical label endpoint and
          creates nothing, so unlike the create dialogs it has no onSuccess:
          there is no new record to confirm and no figure on this page that
          changed.

          R3 adds a second, explicitly invoked verb inside it — splitting an
          aggregate parcel into individually identified physical units — which
          DOES create records, and is therefore gated separately and more
          narrowly: `canTransferInventoryCustody` mirrors the backend's
          `inventory.transfer.create` on POST
          /inventory/custody/:id/materialize-units, while the dialog itself is
          reached via `canPrintInventoryLabels` (`inventory.location.read`).
          A DENTIST or ASSISTANT may therefore print labels here and may NOT
          mint identities — the split button simply is not offered to them,
          and the route refuses it regardless. Still no onSuccess: the dialog
          reloads its own list after a split (that is where the change is
          visible), and no KPI on this Overview is a function of how many rows
          one parcel is represented by. */}
      {openModal === 'printLabels' && (
        <CustodyLabelPrintModal
          onClose={() => setOpenModal(null)}
          canMaterializeUnits={canTransferInventoryCustody(user)}
        />
      )}
      {openModal === 'importExcel' && (
        <InventoryImportModal
          selectedClinicId={selectedClinicId}
          onClose={() => setOpenModal(null)}
          onSuccess={() => finishModal('inventory:proDashboard.created.import')}
        />
      )}
    </div>
  );
}
