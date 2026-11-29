/**
 * CustodyBoard.tsx — US-05.5 "where is everything / who has what". Filters
 * by location and custodian, backed by GET /api/inventory/custody. Every row
 * states location + holder in plain language (custodyLabels helpers).
 *
 * GET /api/inventory/custody returns a raw ARRAY of CustodyRecordDto (see
 * server/src/services/inventory/custodyService.ts's listCustodyRecords) —
 * not wrapped in `{ records: [...] }`.
 *
 * ── EPIC-05-TRACE-UNIT-001-R5: THE DEFAULT VIEW IS AGGREGATED ────────────
 * Once R4's one-click labeling started working, this board became unusable in
 * exactly the clinics using the feature. Ten boxes of bonding agent correctly
 * became ten persistent quantity-1 identities, and the board rendered them as
 * ten indistinguishable rows:
 *
 *     Bonding Ajanı  qty1        (× 10)
 *
 * Nobody asks "which of my ten identical boxes is this". They ask "do I have
 * ten, and where are they". Worse, a clinic with a few hundred labeled units
 * blew straight past the endpoint's 200-row cap, so the board became both
 * unreadable AND silently incomplete at the same moment labeling started
 * working.
 *
 * So the board now opens on an AGGREGATED summary — one line per product (per
 * batch for LOT/SERIALIZED), from GET /inventory/custody/summary:
 *
 *     Bonding Ajanı · Toplam 10 · Depoda 9 · Zimmetli 1
 *
 * ── AGGREGATION REMOVES PAGE SPAM, NEVER CONTROL ─────────────────────────
 * The per-unit ledger is untouched, and every individual parcel stays
 * reachable. The row table below is not deleted — it is the DETAIL view, one
 * click away, and "Tekil kayıtlar" on a summary line drills into exactly that
 * product's rows with the same table, the same actions and the same handlers.
 * A unit is also still reachable by QR scan, from assignment detail, and from
 * history.
 *
 * ── WHY THE TOTALS COME FROM A SECOND ENDPOINT ───────────────────────────
 * Summing the rows already on screen would have produced a confidently WRONG
 * number, because those rows are a capped page. The summary is a groupBy in
 * the database over every matching row, so the totals are the clinic's real
 * totals. That is the whole reason it is a new endpoint rather than a
 * client-side `reduce`.
 *
 * ── THE STATUS FILTER NOW DEFAULTS TO OPEN ───────────────────────────────
 * R4's full materialization retires the aggregate it split (quantity 0,
 * isActive false) to preserve provenance, and this board's unset status filter
 * meant "show open AND closed", so production saw the tombstone offered a
 * print button:
 *
 *     Bonding Ajanı · Miktar 0 · Depo · [Etiket Yazdır] [Geçmiş]
 *
 * The default is now `open`, which is the question the operational board is
 * for. "Kapalı" and "Tümü" remain in the dropdown, so history stays one
 * selection away and nothing is hidden from anyone who asks for it — and the
 * server independently excludes quantity-0 rows from its own active view, so
 * a tombstone cannot come back through either the summary or the detail list.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { MapPinned, RefreshCcw, History, PackageCheck, ScanLine, Printer, BarChart3 } from 'lucide-react';
import { PieChart, Pie, Cell, BarChart, Bar, XAxis, YAxis, Tooltip, Legend, ResponsiveContainer } from 'recharts';
import { inventoryCustodyService, inventoryService, userService } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { useClinic } from '../../context/ClinicContext';
import SearchableSelect, { type SearchableOption } from '../../components/inventory/SearchableSelect';
import { ActiveFilterChips } from '../../components/inventory/ListControls';
import { canReceiveCustodyReturn, canScanInventory, canPrintInventoryLabels, canManageInventoryProduct } from '../../utils/permissions';
import CustodyHistoryModal from '../../components/inventory/CustodyHistoryModal';
import ModuleNotEntitled, { isModuleNotEntitledError } from '../../components/inventory/ModuleNotEntitled';
import {
  CUSTODY_LOCATIONS,
  custodyLocationLabelKey,
  custodyLocationTone,
  custodyHolderDisplay,
  type CustodyLocation,
} from '../../components/inventory/custodyLabels';
import { printCustodyLabels, labelErrorMessageKey } from '../../components/inventory/labelPrinting';
import {
  newMaterializationRequestId,
  physicalUnitCount,
  willCreateIdentitiesOnPrint,
} from '../../components/inventory/unitMaterialization';
import type {
  CustodyRecordDto,
  CustodySummaryRowDto,
  CustodyCompositionAnalyticsDto,
  CustodianAnalyticsResponseDto,
} from '../../components/inventory/inventoryApiTypes';
import { getLocalizedErrorMessage } from '../../utils/errors';

/**
 * EPIC-05-INV-CUSTODY-UX-RBAC-001-R2 (Section F) — manager-analytics chart
 * colors. Distinct from CustodyBoard's own location TONE_CLASSES below, which
 * color per-row status badges rather than chart series.
 */
const ANALYTICS_CHART_COLORS = { depoda: '#3B82F6', zimmette: '#10B981', karantinada: '#F59E0B', custodian: '#6366F1' };

/**
 * EPIC-05-TRACE-UNIT-001-R5 — the board opens on OPEN custody, not on "open
 * and closed". See the file header: an unset status filter is what put a
 * retired quantity-0 materialization source on the operational board with a
 * print button next to it. Named rather than inlined because three places have
 * to agree on it — the initial state, "clear all", and the chip that must not
 * appear while it is merely the default.
 */
const DEFAULT_ACTIVE_FILTER = 'true';

const TONE_CLASSES: Record<string, string> = {
  neutral: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-200',
  info: 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200',
  success: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200',
  warning: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  danger: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
};

export default function CustodyBoard() {
  const { t } = useTranslation(['inventory', 'common']);
  const [records, setRecords] = useState<CustodyRecordDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [locationFilter, setLocationFilter] = useState<CustodyLocation | ''>('');
  /**
   * EPIC-05-UX-CONV-002 — the board's filters are SERVER-side now.
   *
   * The custodian box used to be a free-text `.filter()` over whatever the
   * capped 200-row response happened to contain, so searching for a person
   * whose parcels fell outside that window silently found nothing. Picking a
   * real person (and a real item) sends `custodianUserId` / `itemId` to
   * `GET /inventory/custody`, which has always accepted both, so the filter
   * now searches every record rather than the page in hand.
   *
   * `isActive` answers a question the board could not ask at all: "who is
   * holding something RIGHT NOW", as opposed to everything ever held.
   */
  const [custodianId, setCustodianId] = useState('');
  const [custodianName, setCustodianName] = useState('');
  const [itemId, setItemId] = useState('');
  const [itemName, setItemName] = useState('');
  /**
   * EPIC-05-TRACE-UNIT-001-R5 — defaults to `'true'` (open) rather than unset.
   * See the file header: an unset filter meant "open AND closed", which is how
   * a retired quantity-0 materialization source ended up on the operational
   * board offering a print button. "Kapalı" and "Tümü" are still selectable,
   * so history is one dropdown away and nothing is hidden from anyone asking.
   */
  const [activeFilter, setActiveFilter] = useState(DEFAULT_ACTIVE_FILTER);
  /**
   * EPIC-05-TRACE-UNIT-001-R5 — `summary` is one line per product; `detail` is
   * the per-parcel table this board has always had. Summary is the DEFAULT
   * because ten identical quantity-1 rows are noise, not information; detail
   * is one click away and is what a drill-down opens.
   */
  const [viewMode, setViewMode] = useState<'summary' | 'detail'>('summary');
  const [summaryRows, setSummaryRows] = useState<CustodySummaryRowDto[]>([]);
  const [summaryCapped, setSummaryCapped] = useState(false);
  const [historyRecordId, setHistoryRecordId] = useState<string | null>(null);
  const [actingOn, setActingOn] = useState<string | null>(null);
  // EPIC-05-TRACE-UNIT-001 — label selection. Purely local: nothing about a
  // parcel changes because it is ticked, and nothing is persisted about
  // whether its label was ever printed.
  const [selectedForLabels, setSelectedForLabels] = useState<Set<string>>(new Set());
  const [printing, setPrinting] = useState(false);

  const { user } = useAuth();
  const { selectedClinicId } = useClinic();
  // Mirrors the backend gate on POST /api/inventory/custody/return/receive
  // (`inventory.return.receive`). Hiding the button for a role that lacks it
  // avoids offering an action that would 403; the route enforces it regardless.
  const canReceiveReturn = canReceiveCustodyReturn(user);
  const canScan = canScanInventory(user);
  // Mirrors the backend gate on POST /api/inventory/custody/labels
  // (`inventory.location.read`) — the same permission this board's own list
  // already requires, so no role sees a print button for a list it could
  // not read anyway. The route re-enforces it regardless.
  const canPrintLabels = canPrintInventoryLabels(user);

  // EPIC-05-INV-CUSTODY-UX-RBAC-001-R2 (Section F) — mirrors the backend gate
  // on both GET /inventory/custody/analytics/* routes (`inventory.product.manage`,
  // held by OWNER/ORG_ADMIN/CLINIC_MANAGER/WAREHOUSE_MANAGER only). Resolved
  // against the selected clinic exactly like every other predicate on this
  // page; with no single clinic selected ("Tüm klinikler") there is no
  // well-defined clinic-scoped answer, so the section stays hidden rather
  // than guessing.
  const analyticsClinicId = selectedClinicId && selectedClinicId !== 'all' ? selectedClinicId : undefined;
  const canViewManagerAnalytics = analyticsClinicId ? canManageInventoryProduct(user, analyticsClinicId) : false;
  const [composition, setComposition] = useState<CustodyCompositionAnalyticsDto | null>(null);
  const [custodianRanking, setCustodianRanking] = useState<CustodianAnalyticsResponseDto | null>(null);
  const [analyticsLoading, setAnalyticsLoading] = useState(false);

  // EPIC-05-UX-MOBILE-CLINIC-001-R2: `load` did not depend on
  // `selectedClinicId`, so this board kept showing the previous clinic's
  // custody picture after a switch via the global ClinicSwitcher until a
  // full browser refresh — the axios interceptor already scopes every
  // request to the currently selected clinic, so nothing but a re-run of
  // this fetch was missing. `requestEpochRef` guards against a slower
  // clinic-A response landing after a faster clinic-B one already rendered.
  //
  // A custodian/item filter is chosen from THIS clinic's own staff/item
  // picker (see fetchStaff/fetchItems below, both scoped by `clinicId`); a
  // raw id selected under clinic A means nothing under clinic B and must
  // never reach a request made for clinic B. `prevClinicIdRef` detects the
  // switch INSIDE this same callback (rather than in a second effect keyed
  // on `selectedClinicId`) specifically so the very first request issued
  // after a switch already omits the stale filter — a separate reset effect
  // would still clear the state correctly, but only on the render AFTER
  // this one, letting one request slip out combining the NEW clinic with
  // the OLD custodian/item id.
  const requestEpochRef = useRef(0);
  const prevClinicIdRef = useRef(selectedClinicId);
  const load = useCallback(async () => {
    const clinicChanged = prevClinicIdRef.current !== selectedClinicId;
    prevClinicIdRef.current = selectedClinicId;
    const effectiveCustodianId = clinicChanged ? '' : custodianId;
    const effectiveItemId = clinicChanged ? '' : itemId;
    if (clinicChanged) {
      setCustodianId('');
      setCustodianName('');
      setItemId('');
      setItemName('');
    }

    const epoch = ++requestEpochRef.current;
    setLoading(true);
    setError(null);
    try {
      // The SAME three filters drive both views, so switching between them
      // never silently changes what is being looked at — only how it is
      // summarised. `isActive` is detail-only: the summary is defined as the
      // live custody picture and the server pins `isActive: true` there
      // itself, so there is no closed-summary to ask for.
      if (viewMode === 'summary') {
        const params: { location?: string; custodianUserId?: string; itemId?: string } = {};
        if (locationFilter) params.location = locationFilter;
        if (effectiveCustodianId) params.custodianUserId = effectiveCustodianId;
        if (effectiveItemId) params.itemId = effectiveItemId;
        const res = await inventoryCustodyService.getSummary(params);
        if (epoch !== requestEpochRef.current) return;
        setSummaryRows(Array.isArray(res.data?.rows) ? res.data.rows : []);
        setSummaryCapped(Boolean(res.data?.capped));
      } else {
        const params: { location?: string; custodianUserId?: string; itemId?: string; isActive?: string } = {};
        if (locationFilter) params.location = locationFilter;
        if (effectiveCustodianId) params.custodianUserId = effectiveCustodianId;
        if (effectiveItemId) params.itemId = effectiveItemId;
        if (activeFilter) params.isActive = activeFilter;
        const res = await inventoryCustodyService.getAll(params);
        if (epoch !== requestEpochRef.current) return;
        setRecords(Array.isArray(res.data) ? res.data : res.data?.records ?? []);
      }
    } catch (err: any) {
      if (epoch !== requestEpochRef.current) return;
      if (isModuleNotEntitledError(err)) {
        setModuleDisabled(true);
      } else {
        setError(getLocalizedErrorMessage(err, t('inventory:custody.errors.generic')));
      }
    } finally {
      if (epoch === requestEpochRef.current) setLoading(false);
    }
  }, [viewMode, locationFilter, custodianId, itemId, activeFilter, selectedClinicId]);

  /**
   * "Tekil kayıtlar" on a summary line — the drill-down. Narrows to that exact
   * product (and its batch's parcels come with it, since a batch belongs to
   * one item) and switches to the per-parcel table, which is the unchanged
   * view with its unchanged actions. Aggregation removed page spam; this is
   * where the individual control it never removed lives.
   */
  const drillDown = useCallback((row: CustodySummaryRowDto) => {
    setItemId(row.itemId);
    setItemName(row.itemName);
    setViewMode('detail');
  }, []);

  /**
   * Warehouse accepts a physical return. Reuses the canonical endpoint — the
   * return LEG is derived server-side from the parcel's current location by
   * custodyService.returnCustody, so the client never picks a target state and
   * no custody state machine logic is duplicated here.
   */
  const receiveReturn = useCallback(
    async (custodyRecordId: string) => {
      setActingOn(custodyRecordId);
      setError(null);
      try {
        const res = await inventoryCustodyService.receiveReturn([custodyRecordId]);
        const failure = (res.data?.results ?? []).find((r: { ok: boolean }) => !r.ok);
        if (failure) setError(failure.message || t('inventory:custody.errors.generic'));
        await load();
      } catch (err: any) {
        setError(getLocalizedErrorMessage(err, t('inventory:custody.errors.generic')));
      } finally {
        setActingOn(null);
      }
    },
    [load, t],
  );

  /**
   * Downloads an A4 label sheet for every physical unit the named parcels
   * represent.
   *
   * STOCK NEVER MOVES. No inventory transaction, batch quantity or
   * currentStock is touched by printing. What R4 changed is narrower: the
   * FIRST print of an aggregate parcel materializes the individual identities
   * it describes (server-side, in one audited transaction), so thirty boxes
   * yield thirty different persisted codes instead of one sticker. Every
   * print after that is a pure reprint of those same codes.
   *
   * The board therefore reloads when — and only when — the server reports
   * that something was created, or will not say either way. A reprint still
   * changes nothing and still does not reload.
   */
  const printLabels = useCallback(
    async (custodyRecordIds: string[]) => {
      if (custodyRecordIds.length === 0) return;
      setPrinting(true);
      setError(null);
      try {
        // The ONE client-side label path — shared with the approved purchase
        // invoice and the Pro overview, so no surface can grow a second one.
        const outcome = await printCustodyLabels(custodyRecordIds, newMaterializationRequestId());
        setSelectedForLabels(new Set());
        // `null` is UNKNOWN, not zero: reload rather than assert nothing moved.
        if (outcome.materializedCount === null || outcome.materializedCount > 0) await load();
      } catch (err: any) {
        setError(t(await labelErrorMessageKey(err)));
      } finally {
        setPrinting(false);
      }
    },
    [load, t],
  );

  const toggleLabelSelection = useCallback((id: string) => {
    setSelectedForLabels((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  /**
   * EPIC-05-INV-CUSTODY-UX-RBAC-001-R2 (Section F) — the two manager charts.
   * Independent of the board's own filters/viewMode (the charts always show
   * the WHOLE clinic's current picture, never a filtered slice — a manager
   * asking "where is everything" should not have to first clear an
   * item/custodian filter to see the honest total). Re-fetches only on a
   * clinic switch or a permission change, not on every board filter tweak.
   */
  useEffect(() => {
    if (!canViewManagerAnalytics || !analyticsClinicId) {
      setComposition(null);
      setCustodianRanking(null);
      return;
    }
    let cancelled = false;
    setAnalyticsLoading(true);
    Promise.all([
      inventoryCustodyService.getCompositionAnalytics(),
      inventoryCustodyService.getTopCustodianAnalytics(),
    ])
      .then(([compositionRes, custodianRes]) => {
        if (cancelled) return;
        setComposition(compositionRes.data ?? null);
        setCustodianRanking(custodianRes.data ?? null);
      })
      .catch(() => {
        if (!cancelled) {
          setComposition(null);
          setCustodianRanking(null);
        }
      })
      .finally(() => {
        if (!cancelled) setAnalyticsLoading(false);
      });
    return () => { cancelled = true; };
  }, [canViewManagerAnalytics, analyticsClinicId]);

  /**
   * The server already applied every filter, so this is the response itself.
   * Kept as a named value because the label-selection logic below depends on
   * "currently visible" being one definition, and because a future
   * presentation-only narrowing would belong here rather than in `records`.
   */
  const filteredRecords = records;

  const clinicId = selectedClinicId && selectedClinicId !== 'all' ? selectedClinicId : undefined;

  const fetchStaff = useCallback(async (query: string): Promise<SearchableOption[]> => {
    if (!clinicId) return [];
    // EPIC-05-PROD-REMEDIATION-BATCH-002 (Defect B) — getClinicStaff is the
    // TRANSFER target picker and deliberately EXCLUDES handover-eligible
    // roles (DENTIST/ASSISTANT — see server/src/routes/users.ts's own header
    // on that endpoint), which is why a dentist search here previously
    // returned nothing. This board's custodian filter needs every active
    // clinic member, undifferentiated by role.
    const res = await userService.getClinicCustodyDirectory(clinicId);
    const needle = query.trim().toLocaleLowerCase();
    return (res.data ?? [])
      .map((u: { id: string; firstName: string; lastName: string }) => ({
        id: u.id,
        label: `${u.firstName} ${u.lastName}`.trim(),
      }))
      .filter((o: SearchableOption) => !needle || o.label.toLocaleLowerCase().includes(needle))
      .slice(0, 25);
  }, [clinicId]);

  const fetchItems = useCallback(async (query: string): Promise<SearchableOption[]> => {
    // EPIC-05-UX-CONV-001 — this picks a product to FILTER existing custody by, so a Pasif
    // (inactive) product must stay selectable: its parcels are still on the board.
    const res = await inventoryService.getAll({ search: query || undefined, limit: 20, isActive: 'all' });
    return (res.data ?? []).map((item: { id: string; name: string }) => ({ id: item.id, label: item.name }));
  }, []);

  const activeKeys = [
    ...(locationFilter ? ['location'] : []),
    ...(custodianId ? ['custodian'] : []),
    ...(itemId ? ['item'] : []),
    // The status filter is a chip only when it DIFFERS from the default, and
    // only in the view that applies it. R5 made 'true' the default, so
    // chipping it would show a permanent "Açık" chip on an unfiltered board
    // — and, worse, "temizle" on that chip would clear to "Tümü" and bring
    // the retired quantity-0 sources back, which is the exact production
    // defect the default exists to close.
    ...(viewMode === 'detail' && activeFilter !== DEFAULT_ACTIVE_FILTER ? ['status'] : []),
  ];

  const clearAllFilters = () => {
    setLocationFilter('');
    setCustodianId('');
    setCustodianName('');
    setItemId('');
    setItemName('');
    setActiveFilter(DEFAULT_ACTIVE_FILTER);
  };

  /**
   * Only the parcels that are BOTH ticked and currently visible. A filter
   * change must never silently print a row the operator can no longer see —
   * they would get stickers for boxes that are not in front of them.
   */
  const selectedLabelCount = useMemo(
    () =>
      filteredRecords
        .filter((r) => selectedForLabels.has(r.id))
        .reduce((total, r) => total + physicalUnitCount(r), 0),
    [filteredRecords, selectedForLabels],
  );
  /** True when at least one ticked row's first print would MINT identities. */
  const selectionCreatesIdentities = useMemo(
    () =>
      filteredRecords.some((r) => selectedForLabels.has(r.id) && willCreateIdentitiesOnPrint(r)),
    [filteredRecords, selectedForLabels],
  );
  const labelSelectionIds = useMemo(
    () => filteredRecords.filter((r) => selectedForLabels.has(r.id)).map((r) => r.id),
    [filteredRecords, selectedForLabels],
  );
  const allVisibleSelected =
    filteredRecords.length > 0 && labelSelectionIds.length === filteredRecords.length;

  if (moduleDisabled) return <ModuleNotEntitled />;

  return (
    <div className="space-y-6">
      {/* Stacks below `sm` — at 390px wide this row used to force the "QR /
          Barkod İşlemleri" link into a squeezed 3-line wrap fighting the
          title block for the same row. */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 bg-blue-100 dark:bg-blue-900 rounded-xl flex items-center justify-center shrink-0">
            <MapPinned size={20} className="text-blue-600 dark:text-blue-400" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-gray-900 dark:text-white">{t('inventory:custody.boardTitle')}</h1>
            <p className="text-sm text-gray-500 dark:text-gray-400">{t('inventory:custody.boardSubtitle')}</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {/* EPIC-05-UX-CONV-001C — contextual scan entry point. The custody
              board is where a warehouse user stands when they have a physical
              parcel in hand, so this is the operationally useful place to
              offer the scanner. It links to the EXISTING ScanWorkspace route;
              no second scanner surface and no new scan service. */}
          {canScan && (
            <Link
              to="/inventory/scan"
              className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-600 px-3 py-2 text-sm font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700/50 whitespace-nowrap"
            >
              <ScanLine size={16} />
              {t('inventory:nav.pro.scan')}
            </Link>
          )}
          {/* EPIC-05-TRACE-UNIT-001-R5 — summary is the default; detail is the
              unchanged per-parcel table. Both read the same filters, so
              switching never changes WHAT is being looked at. */}
          <div className="inline-flex rounded-lg border border-gray-200 dark:border-gray-600 overflow-hidden">
            {(['summary', 'detail'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                data-testid={`custody-board-view-${mode}`}
                aria-pressed={viewMode === mode}
                onClick={() => setViewMode(mode)}
                className={`px-3 py-2 text-sm font-medium ${
                  viewMode === mode
                    ? 'bg-blue-600 text-white'
                    : 'bg-white dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-600'
                }`}
              >
                {t(`inventory:custody.views.${mode}`)}
              </button>
            ))}
          </div>
          <button
            onClick={load}
            title={t('common:refresh')}
            className="p-2 rounded-lg text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700 shrink-0"
          >
            <RefreshCcw size={18} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {/* EPIC-05-INV-CUSTODY-UX-RBAC-001-R2 (Section F) — manager-only
          analytics. `canViewManagerAnalytics` mirrors the backend gate
          (`inventory.product.manage`); the routes re-enforce it regardless,
          so this section is a visibility convenience, never the authority. */}
      {canViewManagerAnalytics && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="card p-4">
            <div className="flex items-center gap-2 mb-3">
              <BarChart3 size={16} className="text-indigo-600 dark:text-indigo-400" />
              <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
                {t('inventory:custody.analytics.composition.title')}
              </h2>
            </div>
            <p className="text-xs text-gray-500 dark:text-gray-400 mb-2">
              {t('inventory:custody.analytics.composition.subtitle')}
            </p>
            {analyticsLoading ? (
              <p className="text-sm text-gray-400 py-8 text-center">{t('common:loading')}</p>
            ) : !composition || composition.total === 0 ? (
              <p className="text-sm text-gray-400 py-8 text-center">{t('inventory:custody.analytics.empty')}</p>
            ) : (
              <ResponsiveContainer width="100%" height={220}>
                <PieChart>
                  <Pie
                    data={[
                      { key: 'depoda', name: t('inventory:custody.analytics.composition.depoda'), value: composition.depoda },
                      { key: 'zimmette', name: t('inventory:custody.analytics.composition.zimmette'), value: composition.zimmette },
                      { key: 'karantinada', name: t('inventory:custody.analytics.composition.karantinada'), value: composition.karantinada },
                    ].filter((d) => d.value > 0)}
                    dataKey="value"
                    nameKey="name"
                    innerRadius={40}
                    outerRadius={80}
                  >
                    <Cell fill={ANALYTICS_CHART_COLORS.depoda} />
                    <Cell fill={ANALYTICS_CHART_COLORS.zimmette} />
                    <Cell fill={ANALYTICS_CHART_COLORS.karantinada} />
                  </Pie>
                  {/* R3 doc-cleanup fix: a bare number on hover ("Depoda: 12")
                      reads exactly like a stock quantity. Appending the
                      localized unit word ("kayıt"/"records"/...) makes every
                      hover explicit that this is a COUNT of tracked custody
                      records, never a total stock quantity — copy only, the
                      underlying value is untouched. */}
                  <Tooltip
                    formatter={(value: unknown) =>
                      typeof value === 'number'
                        ? `${value.toLocaleString()} ${t('inventory:custody.analytics.composition.unit')}`
                        : String(value)
                    }
                  />
                  <Legend />
                </PieChart>
              </ResponsiveContainer>
            )}
          </div>

          <div className="card p-4">
            <div className="flex items-center gap-2 mb-3">
              <BarChart3 size={16} className="text-indigo-600 dark:text-indigo-400" />
              <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
                {t('inventory:custody.analytics.custodians.title')}
              </h2>
            </div>
            <p className="text-xs text-gray-500 dark:text-gray-400 mb-2">
              {t('inventory:custody.analytics.custodians.subtitle')}
            </p>
            {analyticsLoading ? (
              <p className="text-sm text-gray-400 py-8 text-center">{t('common:loading')}</p>
            ) : !custodianRanking || custodianRanking.totalRecords === 0 ? (
              <p className="text-sm text-gray-400 py-8 text-center">{t('inventory:custody.analytics.empty')}</p>
            ) : (
              <ResponsiveContainer width="100%" height={220}>
                <BarChart
                  data={[
                    ...custodianRanking.top.map((c) => ({
                      name: [c.firstName, c.lastName].filter(Boolean).join(' ') || t('inventory:custody.analytics.custodians.unknown'),
                      count: c.count,
                    })),
                    ...(custodianRanking.otherCustodianCount > 0
                      ? [{
                          name: t('inventory:custody.analytics.custodians.other', { count: custodianRanking.otherCustodianCount }),
                          count: custodianRanking.otherCount,
                        }]
                      : []),
                  ]}
                  layout="vertical"
                  margin={{ left: 24 }}
                >
                  <XAxis type="number" tick={{ fontSize: 11 }} allowDecimals={false} />
                  <YAxis type="category" dataKey="name" width={120} tick={{ fontSize: 11 }} />
                  <Tooltip formatter={(value: unknown) => (typeof value === 'number' ? value.toLocaleString() : String(value))} />
                  <Bar dataKey="count" fill={ANALYTICS_CHART_COLORS.custodian} name={String(t('inventory:custody.analytics.custodians.count'))} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>
      )}

      {/* Filters. `location` is the LOGICAL custody state the domain already
          models (WAREHOUSE / STAFF / PRACTITIONER / IN_TRANSIT /
          PENDING_RETURN) — it is deliberately NOT a physical warehouse
          selector, which is the separate EPIC-05-INV-WAREHOUSE-001
          foundation and is not being anticipated here. */}
      <div className="space-y-3">
        <div className="flex flex-col sm:flex-row gap-3">
          <select
            value={locationFilter}
            onChange={(e) => setLocationFilter(e.target.value as CustodyLocation | '')}
            aria-label={t('inventory:custody.filters.allLocations')}
            className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
          >
            <option value="">{t('inventory:custody.filters.allLocations')}</option>
            {CUSTODY_LOCATIONS.map((loc) => (
              <option key={loc} value={loc}>{t(custodyLocationLabelKey(loc))}</option>
            ))}
          </select>
          <SearchableSelect
            className="flex-1"
            value={custodianId}
            selectedLabel={custodianName}
            ariaLabel={t('inventory:custody.filters.custodianSearch')}
            placeholder={t('inventory:custody.filters.custodianSearch')}
            fetchOptions={fetchStaff}
            onChange={(id, option) => { setCustodianId(id); setCustodianName(option?.label ?? ''); }}
          />
          <SearchableSelect
            className="flex-1"
            value={itemId}
            selectedLabel={itemName}
            ariaLabel={t('inventory:custody.filters.itemSearch')}
            placeholder={t('inventory:custody.filters.itemSearch')}
            fetchOptions={fetchItems}
            onChange={(id, option) => { setItemId(id); setItemName(option?.label ?? ''); }}
          />
          {/* Detail-only: the summary IS the live custody picture (the server
              pins isActive there), so there is no closed summary to ask for.
              Offering the control in summary mode would be offering a filter
              that does nothing. */}
          {viewMode === 'detail' && (
            <select
              value={activeFilter}
              onChange={(e) => setActiveFilter(e.target.value)}
              aria-label={t('inventory:custody.filters.status')}
              className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
            >
              <option value="">{t('inventory:custody.filters.allStatuses')}</option>
              <option value="true">{t('inventory:custody.filters.statuses.open')}</option>
              <option value="false">{t('inventory:custody.filters.statuses.closed')}</option>
            </select>
          )}
        </div>

        <ActiveFilterChips
          chips={activeKeys.map((key) => ({
            key,
            label:
              key === 'location'
                ? t(custodyLocationLabelKey(locationFilter as CustodyLocation))
                : key === 'custodian'
                  ? custodianName
                  : key === 'item'
                    ? itemName
                    : activeFilter === ''
                      ? t('inventory:custody.filters.allStatuses')
                      : t(`inventory:custody.filters.statuses.${activeFilter === 'true' ? 'open' : 'closed'}`),
          }))}
          onClear={(key) => {
            if (key === 'location') setLocationFilter('');
            else if (key === 'custodian') { setCustodianId(''); setCustodianName(''); }
            else if (key === 'item') { setItemId(''); setItemName(''); }
            // Back to the DEFAULT (open), never to "all statuses": clearing a
            // filter must return the board to how it opens, and how it opens
            // is deliberately without the retired quantity-0 tombstones.
            else setActiveFilter(DEFAULT_ACTIVE_FILTER);
          }}
          onClearAll={clearAllFilters}
        />
      </div>

      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}

      {/* ── SUMMARY (default) — one line per product, totals computed in the
          database over EVERY matching row, not over a capped page. ───────── */}
      {viewMode === 'summary' ? (
        loading ? (
          <div className="text-center py-12 text-gray-500 dark:text-gray-400">{t('common:loading')}</div>
        ) : summaryRows.length === 0 ? (
          <div className="card p-6 text-center text-gray-500 dark:text-gray-400">
            <MapPinned size={36} className="mx-auto mb-3 opacity-40" />
            {activeKeys.length > 0 ? (
              <>
                <p>{t('inventory:custody.emptyFiltered')}</p>
                <button
                  type="button"
                  onClick={clearAllFilters}
                  className="mt-3 px-3 py-1.5 text-sm rounded-lg border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700"
                >
                  {t('inventory:shared.filters.clearAll')}
                </button>
              </>
            ) : (
              <p>{t('inventory:custody.empty')}</p>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            {summaryCapped && (
              <p
                data-testid="custody-summary-capped"
                className="rounded-lg border border-amber-200 dark:border-amber-900/50 bg-amber-50 dark:bg-amber-900/20 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
              >
                {t('inventory:custody.summary.capped')}
              </p>
            )}
            {summaryRows.map((row) => (
              <div
                key={row.groupKey}
                data-testid={`custody-summary-row-${row.groupKey}`}
                className="card p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <p className="font-medium text-gray-900 dark:text-white break-words">{row.itemName}</p>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    {t(`inventory:trackingTypes.${row.trackingType}.label`)}
                    {row.lotNo ? ` · LOT ${row.lotNo}` : ''}
                    {row.serialNo ? ` · SN ${row.serialNo}` : ''}
                    {/* How many physical parcels this ONE line stands for —
                        the honest disclosure that aggregation happened, so an
                        operator knows there are individual units behind it. */}
                    {' · '}
                    {t('inventory:custody.summary.recordCount', { count: row.recordCount })}
                  </p>
                  <p
                    data-testid={`custody-summary-totals-${row.groupKey}`}
                    className="mt-1 text-sm text-gray-700 dark:text-gray-200"
                  >
                    {t('inventory:custody.summary.total', { count: row.totalActiveQuantity })}
                    {' · '}
                    {t('inventory:custody.summary.warehouse', { count: row.warehouseQuantity })}
                    {' · '}
                    {t('inventory:custody.summary.assigned', { count: row.assignedQuantity })}
                    {row.inTransitQuantity > 0
                      ? ` · ${t('inventory:custody.summary.inTransit', { count: row.inTransitQuantity })}`
                      : ''}
                    {row.returnPendingQuantity > 0
                      ? ` · ${t('inventory:custody.summary.returnPending', { count: row.returnPendingQuantity })}`
                      : ''}
                  </p>
                  {row.custodians.length > 0 && (
                    <p className="mt-1 text-xs text-gray-500 dark:text-gray-400 break-words">
                      {row.custodians
                        .map((c) => `${[c.firstName, c.lastName].filter(Boolean).join(' ') || '—'} (${c.quantity})`)
                        .join(' · ')}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  data-testid={`custody-summary-drilldown-${row.groupKey}`}
                  onClick={() => drillDown(row)}
                  className="shrink-0 inline-flex items-center gap-1.5 px-3 py-2 text-sm rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700"
                >
                  <PackageCheck size={14} />
                  {t('inventory:custody.summary.drillDown')}
                </button>
              </div>
            ))}
          </div>
        )
      ) : loading ? (
        <div className="text-center py-12 text-gray-500 dark:text-gray-400">{t('common:loading')}</div>
      ) : filteredRecords.length === 0 ? (
        <div className="card p-6 text-center text-gray-500 dark:text-gray-400">
          <MapPinned size={36} className="mx-auto mb-3 opacity-40" />
          {activeKeys.length > 0 ? (
            <>
              <p>{t('inventory:custody.emptyFiltered')}</p>
              <button
                type="button"
                onClick={clearAllFilters}
                className="mt-3 px-3 py-1.5 text-sm rounded-lg border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                {t('inventory:shared.filters.clearAll')}
              </button>
            </>
          ) : (
            <p>{t('inventory:custody.empty')}</p>
          )}
        </div>
      ) : (
        <>
          {/* Mobile card list (< sm) — same `filteredRecords` data and the
              same action handlers as the table below. A 6-column table with
              only overflow-x-auto left the Actions column (receive-return /
              history) scrolled off-screen on a narrow phone. */}
          <div className="sm:hidden space-y-3">
            {filteredRecords.map((r) => {
              const holder = custodyHolderDisplay({
                location: r.location,
                custodianName: r.custodian ? `${r.custodian.firstName} ${r.custodian.lastName}` : null,
              });
              return (
                <div key={r.id} className="card p-4 space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <p className="font-medium text-gray-900 dark:text-white break-words">{r.item.name}</p>
                    <span className={`shrink-0 inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${TONE_CLASSES[custodyLocationTone(r.location)]}`}>
                      {t(custodyLocationLabelKey(r.location))}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500 dark:text-gray-400">
                    {(r.batch?.lotNo || r.batch?.serialNo) && (
                      <span>{t('inventory:batches.fields.lotNo')}/{t('inventory:batches.fields.serialNo')}: {r.batch?.lotNo || r.batch?.serialNo}</span>
                    )}
                    <span>{t('inventory:transaction.fields.quantity')}: {r.quantity}</span>
                    <span>{t('inventory:custody.fields.holder')}: {holder.custodianName ?? t(holder.labelKey)}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-gray-100 dark:border-gray-700">
                    {canReceiveReturn && r.location === 'RETURN_PENDING' && (
                      <button
                        type="button"
                        onClick={() => void receiveReturn(r.id)}
                        disabled={actingOn === r.id}
                        className="inline-flex items-center gap-1 rounded-lg border border-gray-200 dark:border-gray-600 px-3 py-2 text-xs font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700/50 disabled:opacity-50"
                      >
                        <PackageCheck size={14} />
                        {t('inventory:custody.actions.receiveReturn')}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setHistoryRecordId(r.id)}
                      className="inline-flex items-center gap-1 rounded-lg border border-gray-200 dark:border-gray-600 px-3 py-2 text-xs font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700/50"
                    >
                      <History size={14} />
                      {t('inventory:custody.actions.history')}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {/* EPIC-05-TRACE-UNIT-001 — bulk label printing. Appears only once
              something is ticked, so the board is unchanged for anyone who
              never prints. The wording is deliberately "print", never
              "create": the sheet carries each parcel's ALREADY-PERSISTED
              code, so printing it a second time is a reprint of the same
              identifier and produces no new record. */}
          {canPrintLabels && labelSelectionIds.length > 0 && (
            <div
              data-testid="custody-label-bar"
              className="hidden sm:flex items-center justify-between gap-3 rounded-xl border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-900/20 px-4 py-3"
            >
              <div className="min-w-0">
                <p className="text-sm font-medium text-blue-900 dark:text-blue-200">
                  {t('inventory:labels.selectedCount', { count: labelSelectionIds.length })}
                  {' · '}
                  {/* How many STICKERS, not how many rows — the number the
                      operator is actually asking for, and the one the cap
                      applies to. Ticking three aggregate parcels is three
                      rows and can be four hundred and fifty labels.
                      `physicalUnitCount` mirrors the server's own expansion
                      rule, so the number here is the number that comes off
                      the printer. The group modal gets this figure from the
                      server; this surface still prints BY ROW, so it is the
                      one place the client-side mirror is still the answer. */}
                  {t('inventory:labels.selectedLabelCount', { count: selectedLabelCount })}
                </p>
                <p className="text-xs text-blue-800/80 dark:text-blue-300/80">
                  {/* EPIC-05-TRACE-UNIT-001-R5 — the honest sentence for THIS
                      selection. R4 moved identity creation into the first
                      print, so "printing produces no new record" stopped being
                      universally true: it holds for a reprint and for a row
                      that already IS one unit, and does NOT hold for an
                      aggregate parcel, whose first print creates one identity
                      per box. The board said the reassuring thing
                      unconditionally, which was wrong exactly when it
                      mattered. `willCreateIdentitiesOnPrint` is the same
                      mirror of the server rule the label count uses, so the
                      two cannot disagree about which case this is. */}
                  {t(
                    selectionCreatesIdentities
                      ? 'inventory:labels.rowAggregateHint'
                      : 'inventory:labels.reprintHint',
                  )}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setSelectedForLabels(new Set())}
                  className="rounded-lg border border-blue-200 dark:border-blue-700 px-3 py-2 text-xs font-medium text-blue-900 dark:text-blue-200 hover:bg-blue-100 dark:hover:bg-blue-900/40"
                >
                  {t('inventory:labels.clearSelection')}
                </button>
                <button
                  type="button"
                  onClick={() => void printLabels(labelSelectionIds)}
                  disabled={printing}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  <Printer size={14} />
                  {printing ? t('inventory:labels.printing') : t('inventory:labels.print')}
                </button>
              </div>
            </div>
          )}

          {/* Table (>= sm) — unchanged desktop/tablet behavior. */}
          <div className="hidden sm:block card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 dark:bg-gray-700/50 text-xs text-gray-500 dark:text-gray-400 uppercase tracking-wide">
                <tr>
                  {canPrintLabels && (
                    <th className="px-4 py-3 w-10">
                      <input
                        type="checkbox"
                        aria-label={t('inventory:labels.selectAll')}
                        checked={allVisibleSelected}
                        onChange={() =>
                          setSelectedForLabels(
                            allVisibleSelected ? new Set() : new Set(filteredRecords.map((r) => r.id)),
                          )
                        }
                        className="rounded border-gray-300 dark:border-gray-600"
                      />
                    </th>
                  )}
                  <th className="px-4 py-3 text-left">{t('inventory:itemForm.fields.name')}</th>
                  <th className="px-4 py-3 text-left">{t('inventory:batches.fields.lotNo')}/{t('inventory:batches.fields.serialNo')}</th>
                  <th className="px-4 py-3 text-center">{t('inventory:transaction.fields.quantity')}</th>
                  <th className="px-4 py-3 text-left">{t('inventory:custody.fields.location')}</th>
                  <th className="px-4 py-3 text-left">{t('inventory:custody.fields.holder')}</th>
                  <th className="px-4 py-3 text-right">{t('common:actions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                {filteredRecords.map((r) => {
                  const holder = custodyHolderDisplay({
                    location: r.location,
                    custodianName: r.custodian ? `${r.custodian.firstName} ${r.custodian.lastName}` : null,
                  });
                  return (
                    <tr key={r.id} className="hover:bg-gray-50 dark:hover:bg-gray-700/30">
                      {canPrintLabels && (
                        <td className="px-4 py-3">
                          <input
                            type="checkbox"
                            aria-label={`${t('inventory:labels.printOne')} — ${r.item.name}`}
                            checked={selectedForLabels.has(r.id)}
                            onChange={() => toggleLabelSelection(r.id)}
                            className="rounded border-gray-300 dark:border-gray-600"
                          />
                        </td>
                      )}
                      <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">{r.item.name}</td>
                      <td className="px-4 py-3 text-gray-500 dark:text-gray-400 text-xs">
                        {r.batch?.lotNo || r.batch?.serialNo || '—'}
                      </td>
                      <td className="px-4 py-3 text-center text-gray-700 dark:text-gray-300">{r.quantity}</td>
                      <td className="px-4 py-3">
                        <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${TONE_CLASSES[custodyLocationTone(r.location)]}`}>
                          {t(custodyLocationLabelKey(r.location))}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-gray-700 dark:text-gray-300">
                        {holder.custodianName ?? t(holder.labelKey)}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center justify-end gap-2">
                          {/* EPIC-05-UX-CONV-001D — the board is an operational
                              action center, not a read-only list. Each entry
                              point reuses a canonical endpoint; WHAT the target
                              screen returns stays server-enforced. */}
                          {canReceiveReturn && r.location === 'RETURN_PENDING' && (
                            <button
                              type="button"
                              onClick={() => void receiveReturn(r.id)}
                              disabled={actingOn === r.id}
                              className="inline-flex items-center gap-1 rounded-lg border border-gray-200 dark:border-gray-600 px-2.5 py-1.5 text-xs font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700/50 disabled:opacity-50"
                            >
                              <PackageCheck size={14} />
                              {t('inventory:custody.actions.receiveReturn')}
                            </button>
                          )}
                          {/* Single-parcel print. Same READ endpoint as the
                              bulk bar; the label carries this parcel's own
                              persisted code, so pressing it twice yields two
                              identical stickers, never a second parcel. */}
                          {canPrintLabels && (
                            <button
                              type="button"
                              onClick={() => void printLabels([r.id])}
                              disabled={printing}
                              title={t('inventory:labels.reprintHint')}
                              className="inline-flex items-center gap-1 rounded-lg border border-gray-200 dark:border-gray-600 px-2.5 py-1.5 text-xs font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700/50 disabled:opacity-50"
                            >
                              <Printer size={14} />
                              {t('inventory:labels.printOne')}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setHistoryRecordId(r.id)}
                            className="inline-flex items-center gap-1 rounded-lg border border-gray-200 dark:border-gray-600 px-2.5 py-1.5 text-xs font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700/50"
                          >
                            <History size={14} />
                            {t('inventory:custody.actions.history')}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          </div>
        </>
      )}

      {historyRecordId && (
        <CustodyHistoryModal custodyRecordId={historyRecordId} onClose={() => setHistoryRecordId(null)} />
      )}
    </div>
  );
}
