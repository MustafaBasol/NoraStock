/**
 * PhysicalCountWorkspace.tsx — EPIC-05-INV-CYCLE-001 Physical Inventory Count
 * & Reconciliation: the session workspace (count entry, scan, submit,
 * approve, approved read-only view).
 *
 * GET /api/inventory/count/sessions/:sessionId, POST .../lines, POST
 * .../scan (reuses the canonical ScanInput component + scanResolver via the
 * backend — no second barcode parser), POST .../submit, POST .../approve,
 * POST .../cancel.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Camera, CheckCircle2, ClipboardCheck, Loader2, ScanLine, Plus, X } from 'lucide-react';
import { inventoryCountService, inventoryService } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { useClinicPreferences } from '../../context/ClinicPreferencesContext';
import { useClinic } from '../../context/ClinicContext';
import { canApproveInventoryCount, canCountInventory } from '../../utils/permissions';
import ModuleNotEntitled, { isModuleNotEntitledError } from '../../components/inventory/ModuleNotEntitled';
import SearchableSelect, { type SearchableOption } from '../../components/inventory/SearchableSelect';
import ScanInput from '../../components/inventory/ScanInput';
import CameraScanner from '../../components/inventory/CameraScanner';
import type { InventoryCountSessionDto, EligibleCountBatchDto } from '../../components/inventory/inventoryApiTypes';

type Message = { type: 'success' | 'error'; text: string } | null;

const OPTION_PAGE_SIZE = 20;

export default function PhysicalCountWorkspace() {
  const { t } = useTranslation(['inventory', 'common']);
  const { formatCalendarDate } = useClinicPreferences();
  const { sessionId } = useParams<{ sessionId: string }>();
  const { user } = useAuth();
  const canCount = canCountInventory(user);
  const canApprove = canApproveInventoryCount(user);
  const { selectedClinicId } = useClinic();
  const navigate = useNavigate();

  const [session, setSession] = useState<InventoryCountSessionDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<Message>(null);

  const [selectedItem, setSelectedItem] = useState<SearchableOption | null>(null);
  const [batchId, setBatchId] = useState('');
  const [countedQuantity, setCountedQuantity] = useState('');
  // F3-EPIC05-PROD-REMEDIATION-BATCH-001 (Finding 1) — the canonical eligible
  // lot/serial list for the item currently selected in the manual-entry form.
  // `null` batches means "not a LOT/SERIALIZED item, or nothing loaded yet";
  // an empty array is the real, loaded "no eligible batch" answer.
  const [eligibleBatches, setEligibleBatches] = useState<EligibleCountBatchDto[] | null>(null);
  const [batchesLoading, setBatchesLoading] = useState(false);
  const [batchesError, setBatchesError] = useState(false);
  const [reconciliationReason, setReconciliationReason] = useState('');
  const [cameraOpen, setCameraOpen] = useState(false);
  // EPIC-05-INV-CYCLE-001-R2 — a ref, not the `saving` state, gates against a
  // duplicate mutation: two onScan invocations fired back-to-back (a real
  // camera misread producing two accepted frames before React re-renders) both
  // close over the SAME `saving === false` from this render, so the state
  // check alone would let both through. The ref is set synchronously before
  // the first `await`, so the second call sees it already true.
  const scanInFlightRef = useRef(false);
  // Guards a slower response for a previously-selected item/clinic landing
  // after a faster one for whatever is selected now (EPIC-05-UX-MOBILE-
  // CLINIC-001-R2 pattern, reused here for the eligible-batches fetch).
  const batchRequestEpochRef = useRef(0);

  // EPIC-05-UX-MOBILE-CLINIC-001-R2 pattern — discard a stale response from a
  // previous clinic/session after a switch.
  const requestEpochRef = useRef(0);
  const load = useCallback(async () => {
    if (!sessionId) return;
    const epoch = ++requestEpochRef.current;
    setLoading(true);
    setMessage(null);
    try {
      const res = await inventoryCountService.getSession(sessionId);
      if (epoch !== requestEpochRef.current) return;
      setSession(res.data);
      setModuleDisabled(false);
    } catch (err) {
      if (epoch !== requestEpochRef.current) return;
      if (isModuleNotEntitledError(err)) {
        setModuleDisabled(true);
      } else {
        setMessage({ type: 'error', text: t('inventory:physicalCount.loadError') });
      }
    } finally {
      if (epoch === requestEpochRef.current) setLoading(false);
    }
  }, [sessionId, selectedClinicId, t]);

  useEffect(() => { load(); }, [load]);

  // A session leaving 'open' (submit/approve/cancel) or the actor losing
  // canCount must not leave a live camera mutation surface mounted — the scan
  // panel below already unmounts CameraScanner entirely in that case (which
  // releases its stream), but this also drops the toggle back to closed so
  // reopening the session for a fresh count never resumes with a stale
  // "camera open" UI state.
  useEffect(() => {
    if (session?.status !== 'open' || !canCount) setCameraOpen(false);
  }, [session?.status, canCount]);

  const fetchItems = useCallback(async (query: string): Promise<SearchableOption[]> => {
    // EPIC-05-UX-CONV-001 — a physical count reconciles stock that is actually on the shelf. A
    // Pasif (inactive) product can still have stock, so it must stay countable.
    const res = await inventoryService.getAll({ search: query || undefined, limit: OPTION_PAGE_SIZE, isActive: 'all' });
    const rows: any[] = res.data ?? [];
    return rows.map((item) => ({ id: item.id, label: item.name, sublabel: item.trackingType !== 'QUANTITY' ? item.trackingType : undefined }));
  }, []);

  // F3-EPIC05-PROD-REMEDIATION-BATCH-001 (Finding 1) — load the canonical
  // eligible lot/serial list whenever the selected item (or the item's own
  // tracking type, via `sublabel` from fetchItems above) changes. `sublabel`
  // is undefined for a QUANTITY item, so this never fires — and never should,
  // per the "no batch selector for QUANTITY" requirement — a request for one.
  // A stale selection is cleared IMMEDIATELY (not just after the new list
  // arrives), so switching items can never submit the PREVIOUS item's batch.
  useEffect(() => {
    setBatchId('');
    if (!sessionId || !selectedItem || !selectedItem.sublabel) {
      setEligibleBatches(null);
      setBatchesError(false);
      return;
    }
    const epoch = ++batchRequestEpochRef.current;
    setBatchesLoading(true);
    setBatchesError(false);
    inventoryCountService
      .getEligibleBatches(sessionId, selectedItem.id)
      .then((res) => {
        if (epoch !== batchRequestEpochRef.current) return;
        const batches: EligibleCountBatchDto[] = res.data?.batches ?? [];
        setEligibleBatches(batches);
        // CASE B — exactly one eligible batch: bind it automatically, same UX
        // convention as StockOutSourceSelector.tsx's own single-match case.
        // The server independently re-validates this id at submit time.
        if (batches.length === 1) setBatchId(batches[0].batchId);
      })
      .catch(() => {
        if (epoch !== batchRequestEpochRef.current) return;
        setEligibleBatches([]);
        setBatchesError(true);
      })
      .finally(() => {
        if (epoch === batchRequestEpochRef.current) setBatchesLoading(false);
      });
    // selectedClinicId is not read here directly, but a clinic switch always
    // clears selectedItem in the caller's own effect (App-level clinic-switch
    // convention), so this effect re-runs and clears/refetches as a result.
  }, [sessionId, selectedItem]);

  function batchOptionLabel(b: EligibleCountBatchDto): string {
    const identity = b.serialNo ?? b.lotNo ?? b.batchId.slice(0, 8);
    const parts = [identity];
    if (b.status !== 'active') parts.push(t(`inventory:lotAlerts.statuses.${b.status}`, { defaultValue: b.status }));
    if (b.expiryDate) parts.push(formatCalendarDate(b.expiryDate));
    parts.push(t('inventory:physicalCount.workspace.batchOptionQuantity', { count: b.quantity, defaultValue: String(b.quantity) }));
    return parts.join(' · ');
  }

  function mapErrorCode(code: string | undefined): string {
    switch (code) {
      case 'INVENTORY_COUNT_ITEM_NOT_FOUND': return t('inventory:physicalCount.workspace.errors.itemNotFound');
      case 'INVENTORY_COUNT_BATCH_NOT_FOUND': return t('inventory:physicalCount.workspace.errors.batchNotFound');
      case 'INVENTORY_COUNT_BATCH_REQUIRED': return t('inventory:physicalCount.workspace.errors.batchRequired');
      case 'INVENTORY_COUNT_BATCH_NOT_APPLICABLE': return t('inventory:physicalCount.workspace.errors.batchNotApplicable');
      case 'INVENTORY_COUNT_CATEGORY_MISMATCH': return t('inventory:physicalCount.workspace.errors.categoryMismatch');
      case 'INVENTORY_COUNT_LOCATION_SCOPE_UNSUPPORTED_TRACKING_TYPE': return t('inventory:physicalCount.workspace.errors.locationUnsupportedTracking');
      case 'INVENTORY_COUNT_LOCATION_MISMATCH': return t('inventory:physicalCount.workspace.errors.locationMismatch');
      case 'INVENTORY_COUNT_QUANTITY_NEGATIVE':
      case 'INVENTORY_COUNT_QUANTITY_INVALID': return t('inventory:physicalCount.workspace.errors.quantityInvalid');
      case 'INVENTORY_COUNT_SERIALIZED_QUANTITY_INVALID': return t('inventory:physicalCount.workspace.errors.serializedQuantityInvalid');
      case 'INVENTORY_COUNT_SCAN_UNRESOLVED': return t('inventory:physicalCount.workspace.errors.scanUnresolved');
      case 'INVENTORY_COUNT_INVALID_STATE': return t('inventory:physicalCount.workspace.errors.invalidState');
      case 'INVENTORY_COUNT_REASON_REQUIRED': return t('inventory:physicalCount.workspace.errors.reasonRequired');
      case 'INVENTORY_COUNT_STALE': return t('inventory:physicalCount.workspace.errors.stale');
      case 'INVENTORY_COUNT_CUSTODY_CONFLICT': return t('inventory:physicalCount.workspace.errors.custodyConflict');
      case 'INVENTORY_COUNT_LOCATION_ADJUSTMENT_UNSUPPORTED': return t('inventory:physicalCount.workspace.errors.locationAdjustmentUnsupported');
      default: return t('inventory:physicalCount.workspace.errors.generic');
    }
  }

  // A LOT/SERIALIZED item (selectedItem.sublabel set) with no batch chosen —
  // either nothing loaded/selected yet, or the eligible list came back empty
  // — must never submit; the backend would refuse it anyway
  // (INVENTORY_COUNT_BATCH_REQUIRED), but the Add button reflects it up
  // front rather than round-tripping to find out.
  const batchSelectionMissing = Boolean(selectedItem?.sublabel) && !batchId;

  const handleAddLine = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sessionId || saving || !selectedItem || batchSelectionMissing) return;
    const qty = Number(countedQuantity);
    if (!Number.isFinite(qty)) {
      setMessage({ type: 'error', text: t('inventory:physicalCount.workspace.errors.quantityInvalid') });
      return;
    }
    setSaving(true);
    setMessage(null);
    try {
      await inventoryCountService.upsertLine(sessionId, {
        itemId: selectedItem.id,
        batchId: batchId.trim() || null,
        countedQuantity: qty,
      });
      setMessage({ type: 'success', text: t('inventory:physicalCount.workspace.lineSaved') });
      setCountedQuantity('');
      load();
    } catch (err: any) {
      setMessage({ type: 'error', text: mapErrorCode(err?.response?.data?.code) });
    } finally {
      setSaving(false);
    }
  };

  const handleScan = async (code: string) => {
    // Controller review round 1: `saving` alone is not enough for the camera
    // path (two onScan invocations in the same tick close over the same
    // `saving === false` snapshot — see scanInFlightRef's own comment above),
    // and scanInFlightRef alone is not enough for the OTHER mutations this
    // workspace makes (handleAddLine/handleSubmit/handleApprove/handleCancel
    // each set `saving` but do not touch scanInFlightRef) — CameraScanner
    // stays mounted/active and batch mode ignores `locked` while, say, a
    // manual line save or submit is in flight, so a camera scan landing mid-
    // mutation must still be refused. Both guards are required together.
    if (!sessionId || saving || scanInFlightRef.current) return;
    scanInFlightRef.current = true;
    setSaving(true);
    setMessage(null);
    try {
      await inventoryCountService.scan(sessionId, code);
      setMessage({ type: 'success', text: t('inventory:physicalCount.workspace.scanSuccess') });
      load();
    } catch (err: any) {
      setMessage({ type: 'error', text: mapErrorCode(err?.response?.data?.code) });
    } finally {
      setSaving(false);
      scanInFlightRef.current = false;
    }
  };

  // Camera path feeds the exact same handleScan -> inventoryCountService.scan
  // -> scanResolver contract as the keyboard-wedge ScanInput above; no second
  // decode/resolve path. `mode="batch"` is CameraScanner's re-arm-gated
  // continuous mode (scanStability.ts): a barcode held in frame commits once
  // and will not commit again until it leaves frame and reappears, which is
  // exactly the "don't double-count one held item" behavior a physical count
  // session needs while still letting the operator move straight to the next
  // item without an explicit "Scan Again" tap.
  const handleCameraScan = (code: string) => {
    void handleScan(code);
  };

  const handleSubmit = async () => {
    if (!sessionId || saving) return;
    setSaving(true);
    setMessage(null);
    try {
      await inventoryCountService.submit(sessionId, { reconciliationReason: reconciliationReason.trim() || undefined });
      setMessage({ type: 'success', text: t('inventory:physicalCount.workspace.submitSuccess') });
      load();
    } catch (err: any) {
      setMessage({ type: 'error', text: mapErrorCode(err?.response?.data?.code) });
    } finally {
      setSaving(false);
    }
  };

  const handleApprove = async () => {
    if (!sessionId || saving) return;
    if (!window.confirm(t('inventory:physicalCount.workspace.approveConfirm'))) return;
    setSaving(true);
    setMessage(null);
    try {
      await inventoryCountService.approve(sessionId, { reconciliationReason: reconciliationReason.trim() || undefined });
      setMessage({ type: 'success', text: t('inventory:physicalCount.workspace.approveSuccess') });
      load();
    } catch (err: any) {
      setMessage({ type: 'error', text: mapErrorCode(err?.response?.data?.code) });
    } finally {
      setSaving(false);
    }
  };

  const handleCancel = async () => {
    if (!sessionId || saving) return;
    if (!window.confirm(t('inventory:physicalCount.workspace.cancelConfirm'))) return;
    setSaving(true);
    setMessage(null);
    try {
      await inventoryCountService.cancel(sessionId);
      navigate('/inventory/count');
    } catch (err: any) {
      setMessage({ type: 'error', text: mapErrorCode(err?.response?.data?.code) });
    } finally {
      setSaving(false);
    }
  };

  if (moduleDisabled) return <ModuleNotEntitled />;
  if (loading && !session) {
    return (
      <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
        <Loader2 className="animate-spin" size={16} />
        {t('common:loading')}
      </div>
    );
  }
  if (!session) return null;

  const lines = session.lines ?? [];
  const variantLines = lines.filter((l) => l.countedQuantity !== l.expectedQuantity);
  const isOpen = session.status === 'open';
  const isSubmitted = session.status === 'submitted';
  const isApproved = session.status === 'approved';

  return (
    <div className="space-y-6" data-testid="physical-count-workspace">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Link to="/inventory/count" className="text-gray-400 hover:text-gray-600" data-testid="physical-count-back">
            <ArrowLeft size={18} />
          </Link>
          <div className="w-10 h-10 bg-blue-100 dark:bg-blue-900 rounded-xl flex items-center justify-center">
            <ClipboardCheck size={20} className="text-blue-600 dark:text-blue-400" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-gray-900 dark:text-white">{t('inventory:physicalCount.workspace.title')}</h1>
            <p className="text-sm text-gray-500 dark:text-gray-400">
              {t(`inventory:physicalCount.status.${session.status}`)} ·{' '}
              {session.scopeType === 'LOCATION' ? (session.location?.name ?? t('inventory:physicalCount.scopeLocation')) : t('inventory:physicalCount.scopeClinic')}
            </p>
          </div>
        </div>
      </div>

      {message && (
        <p className={`text-sm ${message.type === 'error' ? 'text-red-600' : 'text-green-600'}`} data-testid="physical-count-workspace-message">
          {message.text}
        </p>
      )}

      {isApproved && (
        <div className="card p-4 bg-green-50 dark:bg-green-900/20 flex items-center gap-2 text-sm text-green-700 dark:text-green-300" data-testid="physical-count-approved-notice">
          <CheckCircle2 size={16} />
          {t('inventory:physicalCount.workspace.approvedNotice')}
        </div>
      )}

      {isOpen && canCount && (
        <>
          <div className="card p-6 space-y-4" data-testid="physical-count-scan-panel">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-gray-900 dark:text-white">
                <ScanLine size={16} />
                {t('inventory:physicalCount.workspace.scanTitle')}
              </h2>
              <button
                type="button"
                data-testid="physical-count-camera-toggle"
                onClick={() => setCameraOpen((v) => !v)}
                aria-pressed={cameraOpen}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border-2 border-blue-300 dark:border-blue-700 text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-900/20"
              >
                {cameraOpen ? <X size={14} /> : <Camera size={14} />}
                {cameraOpen
                  ? t('inventory:physicalCount.workspace.cameraCloseButton')
                  : t('inventory:physicalCount.workspace.cameraButton')}
              </button>
            </div>
            {/* EPIC-05-PROD-REMEDIATION-BATCH-002 (Defect A) — this workspace
                mixes ScanInput with the item SearchableSelect, counted-
                quantity input and reconciliation-reason textarea below, so
                the field must not reclaim focus every time the operator
                clicks into one of those (see ScanInput.tsx's own comment on
                reclaimFocusOnBlur). Mount-time autofocus and window-focus/
                visibilitychange reclaim are unaffected — only the per-blur
                yank is disabled here. */}
            <ScanInput onScan={(code) => handleScan(code)} disabled={saving} reclaimFocusOnBlur={false} />
            {cameraOpen && (
              <div data-testid="physical-count-camera-panel">
                <CameraScanner active={cameraOpen} mode="batch" locked={false} onScan={handleCameraScan} />
              </div>
            )}
          </div>

          <form onSubmit={handleAddLine} className="card p-6 space-y-4" data-testid="physical-count-manual-form">
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">{t('inventory:physicalCount.workspace.manualEntryTitle')}</h2>
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1">
                <label className="text-xs font-semibold text-gray-600 dark:text-gray-300">{t('inventory:physicalCount.workspace.itemLabel')}</label>
                <SearchableSelect
                  value={selectedItem?.id ?? ''}
                  onChange={(id, option) => setSelectedItem(option ?? null)}
                  fetchOptions={fetchItems}
                  selectedLabel={selectedItem?.label}
                  placeholder={t('inventory:physicalCount.workspace.itemPlaceholder')}
                  ariaLabel={t('inventory:physicalCount.workspace.itemLabel')}
                  id="physical-count-item-select"
                />
              </div>
              {/* F3-EPIC05-PROD-REMEDIATION-BATCH-001 (Finding 1) — QUANTITY
                  (selectedItem.sublabel unset) shows no batch field at all;
                  LOT/SERIALIZED shows the canonical eligible-batch picker,
                  never a free-text id. */}
              {selectedItem?.sublabel && (
                <div className="space-y-1">
                  <label htmlFor="physical-count-batch-select" className="text-xs font-semibold text-gray-600 dark:text-gray-300">
                    {t('inventory:physicalCount.workspace.batchLabel')}
                  </label>
                  {batchesLoading ? (
                    <p className="text-xs text-gray-500 dark:text-gray-400 flex items-center gap-1.5" data-testid="physical-count-batch-loading">
                      <Loader2 className="animate-spin" size={12} /> {t('common:loading')}
                    </p>
                  ) : batchesError ? (
                    <p className="text-xs text-red-600 dark:text-red-400" data-testid="physical-count-batch-load-error">
                      {t('inventory:physicalCount.workspace.batchLoadError')}
                    </p>
                  ) : !eligibleBatches || eligibleBatches.length === 0 ? (
                    <p className="text-xs text-red-600 dark:text-red-400" data-testid="physical-count-batch-empty">
                      {t('inventory:physicalCount.workspace.batchNoEligible')}
                    </p>
                  ) : eligibleBatches.length === 1 ? (
                    // CASE B — exactly one eligible batch: shown read-only,
                    // same convention as StockOutSourceSelector.tsx. The
                    // auto-selected id (see the effect above) is what submits.
                    <p
                      className="input-field bg-gray-50 dark:bg-gray-700/50 text-gray-700 dark:text-gray-200"
                      data-testid="physical-count-batch-auto"
                    >
                      {batchOptionLabel(eligibleBatches[0])}
                    </p>
                  ) : (
                    <select
                      id="physical-count-batch-select"
                      data-testid="physical-count-batch-select"
                      className="input-field"
                      value={batchId}
                      onChange={(e) => setBatchId(e.target.value)}
                    >
                      <option value="">{t('inventory:physicalCount.workspace.batchPlaceholder')}</option>
                      {eligibleBatches.map((b) => (
                        <option key={b.batchId} value={b.batchId}>{batchOptionLabel(b)}</option>
                      ))}
                    </select>
                  )}
                </div>
              )}
              <div className="space-y-1">
                <label htmlFor="physical-count-quantity-input" className="text-xs font-semibold text-gray-600 dark:text-gray-300">
                  {t('inventory:physicalCount.workspace.countedLabel')}
                </label>
                <input
                  id="physical-count-quantity-input"
                  data-testid="physical-count-quantity-input"
                  type="number"
                  min={0}
                  step="any"
                  className="input-field"
                  value={countedQuantity}
                  onChange={(e) => setCountedQuantity(e.target.value)}
                />
              </div>
            </div>
            <button type="submit" data-testid="physical-count-add-line" disabled={saving || !selectedItem || batchSelectionMissing} className="btn-primary inline-flex items-center gap-1.5">
              {saving ? <Loader2 className="animate-spin" size={16} /> : <Plus size={16} />}
              {t('inventory:physicalCount.workspace.saveLine')}
            </button>
          </form>
        </>
      )}

      <div className="card p-6">
        <h2 className="mb-3 text-sm font-semibold text-gray-900 dark:text-white">
          {t('inventory:physicalCount.workspace.progressTitle', { count: lines.length, variant: variantLines.length })}
        </h2>
        {lines.length === 0 ? (
          <p className="text-sm text-gray-500 dark:text-gray-400" data-testid="physical-count-lines-empty">
            {t('inventory:physicalCount.workspace.noLines')}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-gray-100 dark:divide-gray-700 text-sm">
              <thead>
                <tr className="text-left text-xs font-semibold uppercase text-gray-500 dark:text-gray-400">
                  <th className="py-2 pr-3">{t('inventory:physicalCount.workspace.columns.item')}</th>
                  <th className="py-2 pr-3">{t('inventory:physicalCount.workspace.columns.batch')}</th>
                  <th className="py-2 pr-3">{t('inventory:physicalCount.workspace.columns.expected')}</th>
                  <th className="py-2 pr-3">{t('inventory:physicalCount.workspace.columns.counted')}</th>
                  <th className="py-2 pr-3">{t('inventory:physicalCount.workspace.columns.difference')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                {lines.map((line) => {
                  const variance = line.countedQuantity - line.expectedQuantity;
                  return (
                    <tr key={line.id} data-testid={`physical-count-line-${line.id}`}>
                      <td className="py-2 pr-3">{line.item?.name ?? line.itemId}</td>
                      <td className="py-2 pr-3">{line.batch?.lotNo ?? line.batch?.serialNo ?? '—'}</td>
                      <td className="py-2 pr-3">{line.expectedQuantity}</td>
                      <td className="py-2 pr-3">{line.countedQuantity}</td>
                      <td className={`py-2 pr-3 font-semibold ${variance === 0 ? 'text-gray-500' : variance > 0 ? 'text-green-600' : 'text-red-600'}`}>
                        {variance > 0 ? `+${variance}` : variance}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {isOpen && canCount && (
        <div className="card p-6 space-y-3" data-testid="physical-count-submit-panel">
          {variantLines.length > 0 && (
            <div className="space-y-1">
              <label htmlFor="physical-count-reason-input" className="text-xs font-semibold text-gray-600 dark:text-gray-300">
                {t('inventory:physicalCount.workspace.submitReasonLabel')}
              </label>
              <textarea
                id="physical-count-reason-input"
                data-testid="physical-count-reason-input"
                className="input-field"
                rows={2}
                value={reconciliationReason}
                onChange={(e) => setReconciliationReason(e.target.value)}
              />
            </div>
          )}
          <p className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:physicalCount.workspace.submitNotice')}</p>
          <div className="flex gap-2">
            <button type="button" data-testid="physical-count-submit" onClick={handleSubmit} disabled={saving} className="btn-primary">
              {t('inventory:physicalCount.workspace.submitButton')}
            </button>
            <button
              type="button"
              data-testid="physical-count-cancel-session"
              onClick={handleCancel}
              disabled={saving}
              className="rounded-lg border border-gray-200 px-3 py-1.5 text-sm font-semibold text-gray-600 hover:bg-gray-50"
            >
              {t('inventory:physicalCount.workspace.cancelButton')}
            </button>
          </div>
        </div>
      )}

      {isSubmitted && (
        <div className="card p-6 space-y-3" data-testid="physical-count-approve-panel">
          <p className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:physicalCount.workspace.varianceSummary', { count: variantLines.length })}</p>
          {canApprove ? (
            <>
              {variantLines.length > 0 && !session.reconciliationReason && (
                <div className="space-y-1">
                  <label htmlFor="physical-count-approve-reason-input" className="text-xs font-semibold text-gray-600 dark:text-gray-300">
                    {t('inventory:physicalCount.workspace.submitReasonLabel')}
                  </label>
                  <textarea
                    id="physical-count-approve-reason-input"
                    data-testid="physical-count-approve-reason-input"
                    className="input-field"
                    rows={2}
                    value={reconciliationReason}
                    onChange={(e) => setReconciliationReason(e.target.value)}
                  />
                </div>
              )}
              <p className="text-xs text-amber-600 dark:text-amber-400">{t('inventory:physicalCount.workspace.approveNotice')}</p>
              <button type="button" data-testid="physical-count-approve" onClick={handleApprove} disabled={saving} className="btn-primary inline-flex items-center gap-1.5">
                {saving ? <Loader2 className="animate-spin" size={16} /> : <CheckCircle2 size={16} />}
                {t('inventory:physicalCount.workspace.approveButton')}
              </button>
            </>
          ) : (
            <p className="text-sm text-gray-500 dark:text-gray-400" data-testid="physical-count-approve-restricted">
              {t('inventory:physicalCount.workspace.approveRestricted')}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
