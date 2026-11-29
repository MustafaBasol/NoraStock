import { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { Package, Plus, AlertTriangle, ArrowUpCircle, SlidersHorizontal, Search, X, Pencil, Ruler, CalendarClock, Layers, FileUp, Users } from 'lucide-react';
import { inventoryService, inventoryUnitService, inventoryBatchService, supplierService } from '../services/api';
import { useAuth } from '../context/AuthContext';
import { useClinic } from '../context/ClinicContext';
import { useClinicPreferences } from '../context/ClinicPreferencesContext';
import {
  canManageInventory,
  canManageInventoryProduct,
  canManageInventoryProcurement,
  canImportInventoryStock,
  canTransferInventoryCustody,
  canRecordInventoryTransaction,
  canRecordInventoryStockIn,
  canRecordInventoryStockOut,
  canAdjustInventoryStock,
  canViewInventoryUnits,
  canManageInventoryUnits,
  canViewInventoryLots,
} from '../utils/permissions';
import { computeBaseUnitPreview, selectableTransactionUnits, type InventoryUnitLite } from './inventoryUnitHelpers';
import ModuleNotEntitled, { isModuleNotEntitledError } from '../components/inventory/ModuleNotEntitled';
import InventoryImportModal from '../components/inventory/InventoryImportModal';
import CustodyTransferModal from '../components/inventory/CustodyTransferModal';
import ItemFormModal from '../components/inventory/InventoryItemFormModal';
import { InactiveProductBadge } from '../components/inventory/ProductStatusSection';
import ItemBatchesModal from '../components/inventory/ItemBatchesModal';
import StockOutSourceSelector from '../components/inventory/StockOutSourceSelector';
import { selectionIsComplete } from '../components/inventory/stockOutSourceSelection';
import { newMaterializationRequestId } from '../components/inventory/unitMaterialization';
import type { ManualStockMovementSourceSelection } from '../components/inventory/inventoryApiTypes';
import { openingStockFields, type OpeningTrackingType } from '../components/inventory/openingStockTraceability';
import {
  EMPTY_RECEIVE_BATCH_FORM,
  buildReceiveBatchPayload,
  type ReceiveBatchFormValues,
} from '../components/inventory/inventoryReceiveBatch';
import { isQuantityPrecisionValid, quantityInputMin, quantityInputStep, resolveQuantityPrecision } from '../components/inventory/quantityPrecision';
import { SortableTh, ActiveFilterChips, Pager } from '../components/inventory/ListControls';
import SearchableSelect, { type SearchableOption } from '../components/inventory/SearchableSelect';
import TransactionHistoryTab from '../components/inventory/TransactionHistoryTab';
import {
  EXPIRY_WARNING_WITHIN_DAYS,
  CATEGORY_KEYS,
  TRANSACTION_TYPES,
  CATEGORY_COLORS,
  translateApiError,
  itemUnitLabel,
  type InventoryItem,
} from '../components/inventory/inventoryItemShared';
import {
  nextSortState,
  buildListSearchParams,
  readParam,
  readPage,
  readSortState,
  activeFilterKeys,
  type ListSortState,
} from '../utils/listQueryState';
import type { InventoryBatchDto } from '../components/inventory/inventoryApiTypes';

interface Transaction {
  id: string;
  type: string;
  quantity: number;
  unitCost?: number | null;
  reason?: string | null;
  notes?: string | null;
  createdAt: string;
  performedBy?: { id: string; firstName: string; lastName: string } | null;
  treatmentCase?: { id: string; title: string } | null;
  unitId?: string | null;
  unit?: InventoryUnitLite | null;
  quantityInBaseUnit?: number | null;
  /** Only populated by the clinic-wide feed (getAllTransactions) — the per-item endpoint's caller already knows which item it asked about. */
  item?: { id: string; name: string } | null;
}

// ── Unit Form ─────────────────────────────────────────────────────────────────
function UnitFormModal({
  initial,
  onSave,
  onClose,
}: {
  initial?: InventoryUnitLite | null;
  onSave: (data: any) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useTranslation(['inventory', 'common']);
  const [form, setForm] = useState({
    name: initial?.name ?? '',
    abbreviation: initial?.abbreviation ?? '',
    isActive: initial?.isActive ?? true,
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.name.trim() || !form.abbreviation.trim()) {
      return setError(t('inventory:errors.unitFieldsRequired'));
    }
    setSaving(true);
    setError('');
    try {
      await onSave(form);
      onClose();
    } catch (err: any) {
      setError(translateApiError(err, t, 'inventory:errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div className="bg-white dark:bg-gray-800 rounded-xl shadow-xl w-full max-w-sm mx-4 p-6">
        <div className="flex justify-between items-center mb-4">
          <h2 className="text-base font-semibold text-gray-900 dark:text-white">
            {initial ? t('inventory:unitManagement.editTitle') : t('inventory:unitManagement.createTitle')}
          </h2>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"><X size={18} /></button>
        </div>

        {error && <p className="text-red-600 text-sm mb-3">{error}</p>}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('inventory:unitManagement.fields.name')} *</label>
            <input
              type="text"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              placeholder={t('inventory:unitManagement.placeholders.name')}
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('inventory:unitManagement.fields.abbreviation')} *</label>
            <input
              type="text"
              value={form.abbreviation}
              onChange={(e) => setForm({ ...form, abbreviation: e.target.value })}
              className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              placeholder={t('inventory:unitManagement.placeholders.abbreviation')}
            />
          </div>
          {initial && (
            <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
              <input
                type="checkbox"
                checked={form.isActive}
                onChange={(e) => setForm({ ...form, isActive: e.target.checked })}
              />
              {t('inventory:unitManagement.status.active')}
            </label>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={onClose} className="px-4 py-2 text-sm rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700">
              {t('common:cancel')}
            </button>
            <button type="submit" disabled={saving} className="px-4 py-2 text-sm rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50">
              {saving ? t('common:saving') : t('common:save')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ── Transaction Modal ─────────────────────────────────────────────────────────
const EMPTY_SOURCE_SELECTION: ManualStockMovementSourceSelection = { custodyRecordIds: [], unlabeledQuantity: 0, unlabeledBatchId: null };

export function TransactionModal({
  item,
  onSave,
  onClose,
  initialType,
  moduleEnabled = false,
  canStockIn,
  canStockOut,
  canAdjust,
}: {
  item: InventoryItem;
  onSave: (itemId: string, data: any) => Promise<void>;
  onClose: () => void;
  /** EPIC-05-UX-CONV-001C-R2: preselects the type when opened via the scan-result action handoff deep link (?action=stock-in|stock-out|stock-adjust). Defaults to 'in' for every pre-existing caller. */
  initialType?: 'in' | 'out' | 'adjustment';
  /**
   * EPIC-05-TRACE-UNIT-001-R6: whether the Pro inventory module (custody /
   * physical identities) is on for this clinic. Only then can a negative
   * movement have labeled physical units to reconcile, and only then is the
   * physical-source selector rendered. Off → the modal sends exactly the
   * pre-R6 request body.
   */
  moduleEnabled?: boolean;
  /**
   * EPIC-05-TRACE-UNIT-001-R6-R2 — the caller's frozen, verb-specific role
   * matrix (src/utils/permissions.ts canRecordInventoryStockIn/StockOut/
   * canAdjustInventoryStock, resolved against `item.clinicId`'s per-clinic
   * EFFECTIVE role — never the caller's raw global role). UX only: hides an
   * operation button the backend would 403 on.
   *
   * Controller review fix (EPIC-05-TRACE-UNIT-001-R6-R2): these are
   * REQUIRED, with no default. A permission mirror that fails OPEN when a
   * prop is merely forgotten silently shows an operation the backend will
   * refuse; TypeScript now refuses to compile a call site that omits any of
   * the three (proven at compile time — see
   * `transactionModalPermissionProps.typecheck.tsx`), which is a stronger
   * guarantee than a runtime `false` default could give.
   */
  canStockIn: boolean;
  canStockOut: boolean;
  canAdjust: boolean;
}) {
  const { t } = useTranslation(['inventory', 'common']);
  const { formatCalendarDate } = useClinicPreferences();
  const [form, setForm] = useState({
    type: (initialType ?? 'in') as 'in' | 'out' | 'adjustment',
    quantity: '',
    reason: initialType === 'out' ? 'usage' : initialType === 'adjustment' ? 'adjustment' : 'purchase',
    notes: '',
    unitId: item.consumptionUnitId || '',
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  // R6 — the physical source of a NEGATIVE movement, and the command key.
  // The key is minted ONCE per modal intent and reused across retries, so a
  // timed-out-but-committed request cannot consume stock twice; the server
  // answers the retry from the committed movement (`replayed: true`).
  const [sourceSelection, setSourceSelection] = useState<ManualStockMovementSourceSelection>(EMPTY_SOURCE_SELECTION);
  // EPIC-05-LOT-MOVEMENT-UX-001 — the new lot/serial identity a tracked
  // item's Giriş receives (POST /inventory/items/:itemId/batches). Distinct
  // state from `sourceSelection` above: that one NAMES an existing lot to
  // remove FROM; this one DESCRIBES the new lot arriving. The two never
  // apply to the same submit (Giriş vs. Çıkış/negative Düzeltme).
  const [receiveBatch, setReceiveBatch] = useState<ReceiveBatchFormValues>(EMPTY_RECEIVE_BATCH_FORM);
  const requestIdRef = useRef<string>(newMaterializationRequestId());
  /**
   * EPIC-05-PROD-REMEDIATION-BATCH-002 (Defect E) — LOT-tracked Giriş only
   * (never SERIALIZED, whose lotNumber field is optional free text with no
   * "existing lot" concept — serial uniqueness stays strict either way).
   * 'existing' pre-fills lotNumber/manufactureDate/expiryDate (read-only)
   * from a previously-received lot the operator picks; the receipt itself
   * still submits through the exact same POST /inventory/items/:itemId/batches
   * command with a fresh requestId — SAME_LOT_RECEIPT_STORAGE_MODEL = A (this
   * backend always creates a NEW InventoryBatch row per receipt, never
   * increments one; see inventoryReceiveBatch.ts's own header) — so this mode
   * is a UI convenience only, no backend contract change.
   */
  const [lotReceiveMode, setLotReceiveMode] = useState<'new' | 'existing'>('new');
  const [existingLots, setExistingLots] = useState<InventoryBatchDto[] | null>(null);
  const [existingLotsLoading, setExistingLotsLoading] = useState(false);
  const [existingLotsError, setExistingLotsError] = useState(false);
  const [selectedExistingBatchId, setSelectedExistingBatchId] = useState('');
  // EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 8) — SERIALIZED multi-unit
  // receive. Receiving N serialized units is still canonically N separate
  // POST /inventory/items/:itemId/batches calls (quantity is fixed at 1 per
  // serialized batch, and the backend's duplicate-serial uniqueness
  // constraint is untouched and remains the authority) — this queue only
  // removes the need to close and reopen the modal N times. Lot/expiry/
  // cost/notes/reason (receiveBatch above) are SHARED across the whole
  // queue — one physical receiving event, several individually-identified
  // units of it; only the serial varies per queue entry.
  const [serialQueue, setSerialQueue] = useState<string[]>([]);
  const [serialQueueInput, setSerialQueueInput] = useState('');
  const [serialQueueError, setSerialQueueError] = useState('');
  const [serialQueueResults, setSerialQueueResults] = useState<{ serial: string; ok: boolean; message?: string }[] | null>(null);

  // A LOT/SERIALIZED item's Giriş has no generic path: the legacy
  // transactions route refuses any movement on a tracked item other than an
  // 'out' naming a physical source (TrackedItemGenericMovementError). Giriş
  // instead receives a NEW lot through the pre-existing batch-receipt
  // command — see inventoryReceiveBatch.ts's header for why this is not a
  // second lot architecture.
  const trackingType: OpeningTrackingType | null =
    item.trackingType && item.trackingType !== 'QUANTITY' ? (item.trackingType as OpeningTrackingType) : null;
  const isTrackedEntry = trackingType !== null && form.type === 'in';
  const trackedEntryFields = trackingType !== null ? openingStockFields(trackingType) : null;
  // EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 8) — the multi-unit serial
  // queue replaces the single serialNumber field/quantity=1 pair ONLY for a
  // SERIALIZED Giriş; LOT and QUANTITY entries are entirely unaffected.
  const isSerializedEntry = isTrackedEntry && trackingType === 'SERIALIZED';
  // EPIC-05-PROD-REMEDIATION-BATCH-002 (Defect E) — the "Mevcut Lota Ekle" /
  // "Yeni Lot Oluştur" toggle applies to LOT only. Never SERIALIZED: a
  // serial's lotNumber is optional free text with no "existing lot" concept,
  // and serial uniqueness must stay strict either way (unaffected by this).
  const isLotEntry = isTrackedEntry && trackingType === 'LOT';

  // Fetches the item's existing lots the FIRST time the operator switches to
  // 'existing' mode (never eagerly — the common case is a brand-new lot, and
  // most items never need this list at all). Reuses the exact same
  // GET /inventory/items/:itemId/batches StockOutSourceSelector already
  // calls — no new endpoint. Filtered to 'active' status only: a
  // quarantined/recalled/depleted lot is not a legitimate template for a new
  // delivery of the same identity.
  useEffect(() => {
    if (!isLotEntry || lotReceiveMode !== 'existing' || existingLots !== null) return;
    let cancelled = false;
    setExistingLotsLoading(true);
    setExistingLotsError(false);
    inventoryBatchService
      // ORG-ALL-CLINICS-001: the item's OWN clinic (in the aggregate view the session default may be another clinic).
      .getForItem(item.id, item.clinicId ? { clinicId: item.clinicId } : undefined)
      .then((res: { data?: InventoryBatchDto[] }) => {
        if (cancelled) return;
        const active = (res.data ?? []).filter((b) => b.status === 'active');
        setExistingLots(active);
        // Single-eligible-lot auto-select — same convention as
        // StockOutSourceSelector.tsx and PhysicalCountWorkspace's own eligible-
        // batch picker (Finding 6B, production-verified).
        if (active.length === 1) setSelectedExistingBatchId(active[0].id);
      })
      .catch(() => {
        if (cancelled) return;
        setExistingLots([]);
        setExistingLotsError(true);
      })
      .finally(() => {
        if (!cancelled) setExistingLotsLoading(false);
      });
    return () => { cancelled = true; };
  }, [isLotEntry, lotReceiveMode, existingLots, item.id]);

  // Pre-fills the identity fields (read-only display) from the selected
  // existing lot. Submission is UNCHANGED — buildReceiveBatchPayload reads
  // these same receiveBatch fields exactly as it does for a brand-new lot,
  // through the same POST .../batches command with a fresh requestId
  // (SAME_LOT_RECEIPT_STORAGE_MODEL = A: a new InventoryBatch row every time).
  useEffect(() => {
    if (lotReceiveMode !== 'existing' || !selectedExistingBatchId || !existingLots) return;
    const selected = existingLots.find((b) => b.id === selectedExistingBatchId);
    if (!selected) return;
    setReceiveBatch((v) => ({
      ...v,
      lotNumber: selected.lotNo ?? '',
      manufactureDate: selected.manufactureDate ? selected.manufactureDate.slice(0, 10) : '',
      expiryDate: selected.expiryDate ? selected.expiryDate.slice(0, 10) : '',
    }));
  }, [lotReceiveMode, selectedExistingBatchId, existingLots]);

  const addSerialToQueue = (raw: string) => {
    const value = raw.trim();
    if (!value) return;
    if (serialQueue.includes(value)) {
      setSerialQueueError(t('inventory:transaction.receive.serialQueue.duplicateInQueue', { serial: value }));
      return;
    }
    setSerialQueue((prev) => [...prev, value]);
    setSerialQueueInput('');
    setSerialQueueError('');
  };
  const removeSerialFromQueue = (value: string) => {
    setSerialQueue((prev) => prev.filter((s) => s !== value));
  };

  // EPIC-05-LOT-MOVEMENT-UX-001-R2 (Finding 3) — same rule the backend
  // enforces on the exact same base-unit quantity this modal is about to
  // submit (routes/inventory.ts / routes/inventoryBatches.ts).
  const quantityPrecisionSubject = { unit: item.unit, consumptionUnit: item.consumptionUnit ?? null };

  const unitChoices = selectableTransactionUnits({
    purchaseUnit: item.purchaseUnit,
    consumptionUnit: item.consumptionUnit,
    transactionType: form.type,
  });
  const hasUnitChoices = unitChoices.length > 0;

  const qtyNumber = Number(form.quantity);
  const basePreview = hasUnitChoices
    ? computeBaseUnitPreview({
        quantity: qtyNumber,
        selectedUnitId: form.unitId || null,
        purchaseUnitId: item.purchaseUnitId ?? null,
        conversionFactor: item.conversionFactor ?? null,
      })
    : null;
  const isPurchaseUnitSelected = Boolean(form.unitId && form.unitId === item.purchaseUnitId);

  // R6 — the quantity LEAVING stock in the item's base unit, or 0 when this
  // movement removes nothing. Çıkış: the (converted) entered quantity.
  // Düzeltme: max(0, current − target) — a positive adjustment shows no
  // selector and asks for no identity, exactly R5's unlabeled behaviour.
  const normalizedQty = isPurchaseUnitSelected && basePreview != null ? basePreview : qtyNumber;
  const negativeQuantity =
    !Number.isFinite(normalizedQty) || normalizedQty <= 0
      ? 0
      : form.type === 'out'
      ? normalizedQty
      : form.type === 'adjustment' && normalizedQty < item.currentStock
      ? item.currentStock - normalizedQty
      : 0;
  const showSourceSelector = moduleEnabled && negativeQuantity > 0;
  // EPIC-05-TRACE-UNIT-001-R6-R2 — Düzeltme is an ABSOLUTE TARGET stock
  // entry, never a +/- delta. The operator must see current/new/fark BEFORE
  // Save, for every case (positive, negative, and the no-op where the two
  // are equal) — not only when the R6 source selector happens to render.
  const isAdjustmentTypeWithQuantity = form.type === 'adjustment' && Number.isFinite(normalizedQty) && normalizedQty > 0;
  const adjustmentDelta = isAdjustmentTypeWithQuantity ? normalizedQty - item.currentStock : 0;
  const isZeroDeltaAdjustment = isAdjustmentTypeWithQuantity && Math.abs(adjustmentDelta) < 1e-9;
  // A Düzeltme is an absolute target with no identity of its own (unlike
  // Çıkış/negative Düzeltme, which already name the exact lot losing stock
  // via sourceSelection). A tracked item has no "the increase belongs to
  // lot X" answer from a bare target number, so a RAISING correction is
  // refused client-side and the operator is pointed at Giriş (new-lot
  // receipt), which does carry that identity.
  const isTrackedPositiveAdjustment = trackingType !== null && isAdjustmentTypeWithQuantity && adjustmentDelta > 0;
  // The verb-specific matrix the caller resolved from the role (UX only —
  // the backend independently re-enforces every one of these).
  const allowedTypes = TRANSACTION_TYPES.filter(
    (t) => (t === 'in' && canStockIn) || (t === 'out' && canStockOut) || (t === 'adjustment' && canAdjust),
  );
  // The selector reports the real quantity behind the selected identities (a
  // 2.5 kg container is one identity carrying 2.5); the server re-derives it
  // under the item lock regardless — this only gates the Save button.
  const sourceSelectedQuantity = sourceSelection.selectedPhysicalQuantity ?? sourceSelection.custodyRecordIds.length;
  const sourceComplete = !showSourceSelector || selectionIsComplete(sourceSelectedQuantity, sourceSelection.unlabeledQuantity, negativeQuantity);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    // Giriş on a LOT/SERIALIZED item is a NEW-LOT RECEIPT, not a generic
    // transaction — different command, different endpoint, different body.
    // See inventoryReceiveBatch.ts for why.
    // EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 8) — a SERIALIZED Giriş
    // submits the whole queue as N independent quantity=1 receipts, one
    // POST per serial, so a duplicate-serial refusal on ONE unit never
    // blocks the others. Sequential (not parallel): each call mints its own
    // requestId, and the shared lot/expiry/cost/notes/reason fields apply
    // identically to every unit in the queue.
    if (isSerializedEntry) {
      if (serialQueue.length === 0) return setError(t('inventory:transaction.receive.serialQueue.empty'));
      if (!isQuantityPrecisionValid(1, quantityPrecisionSubject)) {
        return setError(t('inventory:transaction.errors.quantityPrecisionInvalid'));
      }
      setSaving(true);
      setError('');
      setSerialQueueResults(null);
      const results: { serial: string; ok: boolean; message?: string }[] = [];
      for (const serial of serialQueue) {
        const result = buildReceiveBatchPayload(trackingType!, 1, { ...receiveBatch, serialNumber: serial }, newMaterializationRequestId());
        if ('error' in result) {
          results.push({ serial, ok: false, message: t(result.error) });
          continue;
        }
        try {
          await onSave(item.id, { kind: 'inventoryBatchReceive', ...result.payload });
          results.push({ serial, ok: true });
        } catch (err: any) {
          results.push({ serial, ok: false, message: translateApiError(err, t, 'inventory:transaction.errors.actionFailed') });
        }
      }
      setSaving(false);
      const failed = results.filter((r) => !r.ok);
      if (failed.length === 0) {
        onClose();
        return;
      }
      // Partial (or full) failure — never lose a unit the operator hasn't
      // fixed yet: succeeded serials leave the queue, failed ones (with
      // their own error, e.g. a duplicate-serial refusal) stay for a retry,
      // exactly like the brief's "duplicate rejected, others still received"
      // requirement.
      setSerialQueue(failed.map((r) => r.serial));
      setSerialQueueResults(results);
      return;
    }
    if (isTrackedEntry) {
      // EPIC-05-LOT-MOVEMENT-UX-001-R2 (Finding 3) — a new-lot receipt is
      // canonically base-unit only (see the hint rendered above this field),
      // so `form.quantity` IS the base-unit quantity here, unlike the plain
      // path below which may still need purchase-unit conversion.
      if (!isQuantityPrecisionValid(Number(form.quantity), quantityPrecisionSubject)) {
        return setError(t('inventory:transaction.errors.quantityPrecisionInvalid'));
      }
      const result = buildReceiveBatchPayload(trackingType!, Number(form.quantity), receiveBatch, requestIdRef.current);
      if ('error' in result) return setError(t(result.error));
      setSaving(true);
      setError('');
      try {
        await onSave(item.id, { kind: 'inventoryBatchReceive', ...result.payload });
        requestIdRef.current = newMaterializationRequestId();
        onClose();
      } catch (err: any) {
        setError(translateApiError(err, t, 'inventory:transaction.errors.actionFailed'));
      } finally {
        setSaving(false);
      }
      return;
    }

    if (isTrackedPositiveAdjustment) {
      return setError(t('inventory:transaction.errors.trackedPositiveAdjustmentBlocked'));
    }

    const qty = Number(form.quantity);
    const unitLabel = itemUnitLabel(item, t);
    if (!qty || qty <= 0) return setError(t('inventory:transaction.errors.quantityPositive'));
    // EPIC-05-LOT-MOVEMENT-UX-001-R2 (Finding 3) — validated in the BASE
    // unit (normalizedQty — the exact same value routes/inventory.ts derives
    // and persists), not the raw entered quantity: a purchase-unit entry
    // that converts to a whole number of base units is fine even if the
    // purchase-unit quantity itself looked fractional, and vice versa.
    if (!isQuantityPrecisionValid(normalizedQty, quantityPrecisionSubject)) {
      return setError(t('inventory:transaction.errors.quantityPrecisionInvalid'));
    }
    if (form.type === 'out') {
      const normalized = isPurchaseUnitSelected && basePreview != null ? basePreview : qty;
      if (normalized > item.currentStock) {
        return setError(t('inventory:transaction.errors.insufficientStock', { current: item.currentStock, unit: unitLabel }));
      }
    }
    setSaving(true);
    setError('');
    try {
      await onSave(item.id, {
        type: form.type,
        quantity: qty,
        reason: form.reason || null,
        notes: form.notes || null,
        unitId: hasUnitChoices && form.unitId ? form.unitId : undefined,
        requestId: requestIdRef.current,
        // R6 — only a negative movement under the Pro module names its
        // physical source; every other request body is byte-identical to
        // the pre-R6 one (the server refuses a selection on an 'in').
        ...(showSourceSelector
          ? {
              custodyRecordIds: sourceSelection.custodyRecordIds,
              unlabeledQuantity: sourceSelection.unlabeledQuantity,
              unlabeledBatchId: sourceSelection.unlabeledBatchId,
            }
          : {}),
      });
      requestIdRef.current = newMaterializationRequestId();
      onClose();
    } catch (err: any) {
      setError(translateApiError(err, t, 'inventory:transaction.errors.actionFailed'));
    } finally {
      setSaving(false);
    }
  };

  const reasonOptions =
    form.type === 'in'
      ? ['purchase', 'return']
      : form.type === 'out'
      ? ['usage', 'treatment_use', 'wastage']
      : ['adjustment'];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      {/* EPIC-05-PROD-REMEDIATION-BATCH-002 (Defect F) — viewport-safe panel:
          bounded to 90% of the viewport height, header/footer pinned, only
          the body (including a long serial queue) scrolls. Matches the
          existing InventoryImportModal.tsx / CustodyLabelPrintModal.tsx
          convention rather than inventing a new one. */}
      <div className="bg-white dark:bg-gray-800 rounded-xl shadow-xl w-full max-w-sm mx-4 max-h-[90vh] flex flex-col">
        <div className="flex justify-between items-center p-6 pb-4">
          <h2 className="text-base font-semibold text-gray-900 dark:text-white">
            {t('inventory:transaction.title', { item: item.name })}
          </h2>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"><X size={18} /></button>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col flex-1 min-h-0">
        <div className="flex-1 overflow-y-auto px-6 space-y-4">
        {error && <p className="text-red-600 text-sm">{error}</p>}
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('inventory:transaction.fields.type')}</label>
            <div className="flex gap-2">
              {allowedTypes.map((type) => (
                <button
                  key={type}
                  type="button"
                  onClick={() => {
                    const nextUnitId = type === 'adjustment' && form.unitId === item.purchaseUnitId ? (item.consumptionUnitId || '') : form.unitId;
                    setForm({ ...form, type, reason: type === 'in' ? 'purchase' : type === 'out' ? 'usage' : 'adjustment', unitId: nextUnitId, quantity: '', notes: '' });
                    setSourceSelection(EMPTY_SOURCE_SELECTION);
                    setReceiveBatch(EMPTY_RECEIVE_BATCH_FORM);
                    setLotReceiveMode('new');
                    setExistingLots(null);
                    setSelectedExistingBatchId('');
                    setSerialQueue([]);
                    setSerialQueueInput('');
                    setSerialQueueError('');
                    setSerialQueueResults(null);
                    setError('');
                  }}
                  className={`flex-1 py-2 text-sm rounded-lg border font-medium transition-colors ${
                    form.type === type
                      ? 'bg-blue-600 text-white border-blue-600'
                      : 'border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700'
                  }`}
                >
                  {t(`inventory:transaction.types.${type}`)}
                </button>
              ))}
            </div>
          </div>

          {hasUnitChoices && !isTrackedEntry && (
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('inventory:transaction.fields.unit')}</label>
              <select
                value={form.unitId}
                onChange={(e) => setForm({ ...form, unitId: e.target.value })}
                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              >
                {unitChoices.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.abbreviation})</option>)}
              </select>
            </div>
          )}

          {/* EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 8) — a SERIALIZED
              Giriş has no single "quantity" to enter: each physical unit is
              always exactly 1, and how many units are being received is the
              serial queue's own length, shown there instead. */}
          {!isSerializedEntry && (
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                {t(form.type === 'adjustment' ? 'inventory:transaction.adjustment.quantityLabel' : 'inventory:transaction.quantityLabel', {
                  unit: hasUnitChoices && form.unitId
                    ? (unitChoices.find((u) => u.id === form.unitId)?.abbreviation ?? itemUnitLabel(item, t))
                    : itemUnitLabel(item, t),
                  current: item.currentStock,
                })}
              </label>
              <input
                type="number"
                min={quantityInputMin(quantityPrecisionSubject)}
                step={quantityInputStep(quantityPrecisionSubject)}
                value={form.quantity}
                onChange={(e) => setForm({ ...form, quantity: e.target.value })}
                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              />
              {isPurchaseUnitSelected && basePreview != null && (
                <p className="text-xs text-gray-400 mt-1">
                  {t('inventory:transaction.normalizedPreview', { amount: basePreview, unit: itemUnitLabel(item, t) })}
                </p>
              )}
              {!resolveQuantityPrecision(quantityPrecisionSubject).allowsFractional && (
                <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                  {t('inventory:transaction.integerOnlyUnitHint')}
                </p>
              )}
              {form.type === 'adjustment' && (
                <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">{t('inventory:transaction.adjustment.helpText')}</p>
              )}
            </div>
          )}

          {isTrackedEntry && !moduleEnabled && (
            <div className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-200 px-3 py-2 text-sm">
              {t('inventory:transaction.receive.moduleRequired')}
            </div>
          )}

          {isTrackedEntry && moduleEnabled && trackedEntryFields && (
            <div className="space-y-3 rounded-lg border border-gray-200 dark:border-gray-700 p-3">
              <p className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:transaction.receive.hint')}</p>

              {/*
                Controller review round 1 (BLOCKER 3): a new-lot receipt
                (POST /inventory/items/:itemId/batches) is canonically
                base-unit only — the same contract openingBatch and
                Gs1ReceiveModal already use, neither of which has ever
                offered a purchase-unit selector or conversion either. The
                quantity field above already locks form.unitId to
                item.consumptionUnitId while isTrackedEntry (the purchase-
                unit <select> is hidden, so isPurchaseUnitSelected can never
                be true here) — this hint makes that base-unit-only contract
                explicit to the operator instead of leaving it implicit,
                only when the item actually has a distinct purchase unit to
                be confused with.
              */}
              {hasUnitChoices && (
                <p className="text-xs text-amber-600 dark:text-amber-400">
                  {t('inventory:transaction.receive.baseUnitOnly', {
                    unit: item.consumptionUnit?.abbreviation ?? itemUnitLabel(item, t),
                  })}
                </p>
              )}

              {/* EPIC-05-PROD-REMEDIATION-BATCH-002 (Defect E) — LOT only. A
                  later genuine delivery of an already-known lot is a legal,
                  distinct receipt (never deduplicated by (item, lot) — see
                  inventoryReceiveBatch.ts's header); this toggle makes that
                  explicit instead of leaving every receipt looking like a
                  brand-new lot. */}
              {isLotEntry && (
                <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label={t('inventory:transaction.receive.lotMode.label')}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={lotReceiveMode === 'new'}
                    data-testid="lot-receive-mode-new"
                    onClick={() => {
                      setLotReceiveMode('new');
                      setSelectedExistingBatchId('');
                      setReceiveBatch((v) => ({ ...v, lotNumber: '', manufactureDate: '', expiryDate: '' }));
                    }}
                    className={`px-3 py-2 text-xs font-semibold rounded-lg border ${
                      lotReceiveMode === 'new'
                        ? 'bg-blue-600 border-blue-600 text-white'
                        : 'border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200'
                    }`}
                  >
                    {t('inventory:transaction.receive.lotMode.new')}
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={lotReceiveMode === 'existing'}
                    data-testid="lot-receive-mode-existing"
                    onClick={() => {
                      setLotReceiveMode('existing');
                      setReceiveBatch((v) => ({ ...v, lotNumber: '', manufactureDate: '', expiryDate: '' }));
                    }}
                    className={`px-3 py-2 text-xs font-semibold rounded-lg border ${
                      lotReceiveMode === 'existing'
                        ? 'bg-blue-600 border-blue-600 text-white'
                        : 'border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200'
                    }`}
                  >
                    {t('inventory:transaction.receive.lotMode.existing')}
                  </button>
                </div>
              )}

              {isLotEntry && lotReceiveMode === 'existing' ? (
                <div data-testid="existing-lot-picker" className="space-y-1">
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                    {t('inventory:itemForm.openingStock.fields.lotNumber')} *
                  </label>
                  {existingLotsLoading ? (
                    <p className="text-xs text-gray-500 dark:text-gray-400 flex items-center gap-1.5" data-testid="existing-lot-loading">
                      {t('common:loading')}
                    </p>
                  ) : existingLotsError ? (
                    <p className="text-xs text-red-600 dark:text-red-400" data-testid="existing-lot-load-error">
                      {t('inventory:transaction.receive.lotMode.loadError')}
                    </p>
                  ) : !existingLots || existingLots.length === 0 ? (
                    <p className="text-xs text-red-600 dark:text-red-400" data-testid="existing-lot-empty">
                      {t('inventory:transaction.receive.lotMode.noExisting')}
                    </p>
                  ) : existingLots.length === 1 ? (
                    // CASE B — exactly one eligible lot: shown read-only, same
                    // convention as StockOutSourceSelector.tsx and
                    // PhysicalCountWorkspace's own eligible-batch picker.
                    <p className="input-field bg-gray-50 dark:bg-gray-700/50 text-gray-700 dark:text-gray-200" data-testid="existing-lot-auto">
                      {existingLots[0].lotNo}
                      {existingLots[0].expiryDate ? ` · ${t('inventory:custody.transferModal.lot.expiry', { date: formatCalendarDate(existingLots[0].expiryDate) })}` : ''}
                    </p>
                  ) : (
                    <select
                      data-testid="existing-lot-select"
                      value={selectedExistingBatchId}
                      onChange={(e) => setSelectedExistingBatchId(e.target.value)}
                      className="input-field"
                    >
                      <option value="">{t('inventory:transaction.receive.lotMode.selectPlaceholder')}</option>
                      {existingLots.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.lotNo}
                          {b.expiryDate ? ` · ${t('inventory:custody.transferModal.lot.expiry', { date: formatCalendarDate(b.expiryDate) })}` : ''}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              ) : (
                trackedEntryFields.lotNumber && (
                  <div>
                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                      {t('inventory:itemForm.openingStock.fields.lotNumber')}{trackedEntryFields.lotRequired ? ' *' : ''}
                    </label>
                    <input
                      type="text"
                      value={receiveBatch.lotNumber}
                      onChange={(e) => setReceiveBatch((v) => ({ ...v, lotNumber: e.target.value }))}
                      placeholder={t('inventory:itemForm.openingStock.placeholders.lotNumber')}
                      className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                    />
                  </div>
                )
              )}

              {/* EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 8) — receiving
                  multiple serialized units still means one canonical batch
                  per serial (quantity always 1, the backend's duplicate-
                  serial uniqueness constraint untouched); this queue only
                  removes the need to close and reopen the modal per unit.
                  Manual typing AND scanning both just add to the queue —
                  same input, same Enter-to-add flow either way. */}
              {trackedEntryFields.serialNumber && (
                <div data-testid="serial-queue" className="space-y-2">
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                    {t('inventory:itemForm.openingStock.fields.serialNumber')}{trackedEntryFields.serialRequired ? ' *' : ''}
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      data-testid="serial-queue-input"
                      value={serialQueueInput}
                      onChange={(e) => { setSerialQueueInput(e.target.value); setSerialQueueError(''); }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          addSerialToQueue(serialQueueInput);
                        }
                      }}
                      placeholder={t('inventory:itemForm.openingStock.placeholders.serialNumber')}
                      className="flex-1 border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                    />
                    <button
                      type="button"
                      data-testid="serial-queue-add"
                      onClick={() => addSerialToQueue(serialQueueInput)}
                      className="px-3 py-2 text-sm font-semibold rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700"
                    >
                      {t('inventory:transaction.receive.serialQueue.add')}
                    </button>
                  </div>
                  {serialQueueError && <p className="text-xs text-red-600 dark:text-red-400">{serialQueueError}</p>}
                  {serialQueue.length > 0 ? (
                    <ul className="space-y-1 max-h-48 overflow-y-auto">
                      {serialQueue.map((serial) => {
                        const failedResult = serialQueueResults?.find((r) => r.serial === serial && !r.ok);
                        return (
                          <li
                            key={serial}
                            data-testid="serial-queue-item"
                            className="flex items-center justify-between gap-2 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-1.5 text-sm"
                          >
                            <div className="min-w-0">
                              <span className="text-gray-900 dark:text-white">{serial}</span>
                              {failedResult?.message && (
                                <p className="text-xs text-red-600 dark:text-red-400">{failedResult.message}</p>
                              )}
                            </div>
                            <button
                              type="button"
                              onClick={() => removeSerialFromQueue(serial)}
                              className="text-gray-400 hover:text-red-600 shrink-0"
                              aria-label={t('inventory:transaction.receive.serialQueue.remove')}
                            >
                              <X size={14} />
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <p className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:transaction.receive.serialQueue.empty')}</p>
                  )}
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    {t('inventory:transaction.receive.serialQueue.count', { count: serialQueue.length })}
                  </p>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 items-start">
                {trackedEntryFields.manufactureDate && (
                  <div>
                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1 sm:min-h-[2.5em] sm:flex sm:items-end">
                      {t('inventory:itemForm.openingStock.fields.manufactureDate')}
                    </label>
                    <input
                      type="date"
                      value={receiveBatch.manufactureDate}
                      onChange={(e) => setReceiveBatch((v) => ({ ...v, manufactureDate: e.target.value }))}
                      // Defect E — read-only once an existing lot's identity
                      // is selected: this is the SELECTED lot's own recorded
                      // date, not a value for THIS receipt to redefine.
                      readOnly={isLotEntry && lotReceiveMode === 'existing'}
                      className={`w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm text-gray-900 dark:text-white ${
                        isLotEntry && lotReceiveMode === 'existing' ? 'bg-gray-50 dark:bg-gray-700/50' : 'bg-white dark:bg-gray-700'
                      }`}
                    />
                  </div>
                )}
                {trackedEntryFields.expiryDate && (
                  <div>
                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1 sm:min-h-[2.5em] sm:flex sm:items-end">
                      {t('inventory:itemForm.openingStock.fields.expiryDate')}{trackedEntryFields.expiryRequired ? ' *' : ''}
                    </label>
                    <input
                      type="date"
                      value={receiveBatch.expiryDate}
                      onChange={(e) => setReceiveBatch((v) => ({ ...v, expiryDate: e.target.value }))}
                      readOnly={isLotEntry && lotReceiveMode === 'existing'}
                      className={`w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm text-gray-900 dark:text-white ${
                        isLotEntry && lotReceiveMode === 'existing' ? 'bg-gray-50 dark:bg-gray-700/50' : 'bg-white dark:bg-gray-700'
                      }`}
                    />
                  </div>
                )}
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('inventory:itemForm.fields.unitCost')}</label>
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  value={receiveBatch.unitCost}
                  onChange={(e) => setReceiveBatch((v) => ({ ...v, unitCost: e.target.value }))}
                  placeholder={t('inventory:optional')}
                  className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('inventory:itemForm.fields.notes')}</label>
                <input
                  type="text"
                  value={receiveBatch.notes}
                  onChange={(e) => setReceiveBatch((v) => ({ ...v, notes: e.target.value }))}
                  placeholder={t('inventory:optional')}
                  className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                />
              </div>
            </div>
          )}

          {isTrackedPositiveAdjustment && (
            <div className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-200 px-3 py-2 text-sm">
              {t('inventory:transaction.errors.trackedPositiveAdjustmentBlocked')}
            </div>
          )}

          {isAdjustmentTypeWithQuantity && (
            <div
              className={`rounded-lg border px-3 py-2 text-sm ${
                isZeroDeltaAdjustment
                  ? 'border-gray-200 dark:border-gray-700 text-gray-500 dark:text-gray-400'
                  : 'border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-900/20 text-blue-800 dark:text-blue-200'
              }`}
              data-testid="adjustment-summary"
            >
              <div className="flex items-center justify-between">
                <span>{t('inventory:transaction.adjustment.currentLabel')}</span>
                <span className="font-semibold">{item.currentStock}</span>
              </div>
              <div className="flex items-center justify-between">
                <span>{t('inventory:transaction.adjustment.newLabel')}</span>
                <span className="font-semibold">{normalizedQty}</span>
              </div>
              <div className="flex items-center justify-between">
                <span>{t('inventory:transaction.adjustment.deltaLabel')}</span>
                <span className="font-semibold">{adjustmentDelta > 0 ? `+${adjustmentDelta}` : adjustmentDelta}</span>
              </div>
              {isZeroDeltaAdjustment && (
                <p className="mt-1 text-xs">{t('inventory:transaction.adjustment.noChange')}</p>
              )}
            </div>
          )}

          {/*
            EPIC-05-LOT-MOVEMENT-UX-001 controller review round 1 — a tracked
            Giriş still needs a reason (purchase vs. return); it was hidden
            entirely alongside the rest of the generic-movement fields, which
            silently forced every tracked receipt to 'purchase'
            (routes/inventoryBatches.ts's pre-fix hardcoded default). Reads
            from/writes to `receiveBatch.reason` for a tracked entry so the
            selection survives into buildReceiveBatchPayload; from/to
            `form.reason` otherwise, unchanged.
          */}
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('inventory:transaction.fields.reason')}</label>
            <select
              value={isTrackedEntry ? receiveBatch.reason : form.reason}
              onChange={(e) =>
                isTrackedEntry
                  ? setReceiveBatch((v) => ({ ...v, reason: e.target.value === 'return' ? 'return' : 'purchase' }))
                  : setForm({ ...form, reason: e.target.value })
              }
              className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
            >
              {reasonOptions.map((r) => <option key={r} value={r}>{t(`inventory:transaction.reasons.${r}`)}</option>)}
            </select>
          </div>

          {showSourceSelector && (
            <StockOutSourceSelector
              // Remount on a type switch so the selector's own UI state
              // (typed quantity, scan message, surface) resets together with
              // sourceSelection — the component stays mounted otherwise
              // because negativeQuantity can remain > 0 across the switch.
              key={form.type}
              itemId={item.id}
              requiredQuantity={negativeQuantity}
              mode={form.type === 'adjustment' ? 'adjustment' : 'out'}
              adjustment={form.type === 'adjustment' ? { current: item.currentStock, target: normalizedQty } : undefined}
              allowsFractionalQuantity={resolveQuantityPrecision(quantityPrecisionSubject).allowsFractional}
              value={sourceSelection}
              onChange={setSourceSelection}
              disabled={saving}
            />
          )}

          {!isTrackedEntry && (
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('inventory:itemForm.fields.notes')}</label>
              <input
                type="text"
                value={form.notes}
                onChange={(e) => setForm({ ...form, notes: e.target.value })}
                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                placeholder={t('inventory:optional')}
              />
            </div>
          )}
        </div>

          <div className="flex justify-end gap-2 p-6 pt-4">
            <button type="button" onClick={onClose} className="px-4 py-2 text-sm rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700">
              {t('common:cancel')}
            </button>
            {/* EPIC-05-PROD-REMEDIATION-BATCH-002 (Defect E) — the final
                OR-term below: 'existing' lot-receive mode with no lot yet
                selected must never submit (it would just round-trip to a
                lotRequired error from the server). */}
            <button
              type="submit"
              disabled={
                saving ||
                !sourceComplete ||
                isZeroDeltaAdjustment ||
                isTrackedPositiveAdjustment ||
                (isTrackedEntry && !moduleEnabled) ||
                (isSerializedEntry && serialQueue.length === 0) ||
                (isLotEntry && lotReceiveMode === 'existing' && !receiveBatch.lotNumber)
              }
              className="px-4 py-2 text-sm rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {saving ? t('common:saving') : t('common:save')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ── Main Page ─────────────────────────────────────────────────────────────────
type Tab = 'list' | 'alerts' | 'history' | 'units' | 'batches';

/**
 * EPIC-05-UX-CONV-002 — rows per page on the server-paginated stock list.
 * Large enough that a typical clinic's whole catalogue is one or two pages,
 * small enough that the request stays cheap for a clinic with thousands.
 */
const STOCK_PAGE_SIZE = 25;

/**
 * The stock list's default view. A value equal to its default is never
 * written to the URL (see utils/listQueryState.ts), so an untouched list has
 * a clean `/inventory` address and only real deviations are visible.
 */
const STOCK_VIEW_DEFAULTS = { q: '', category: '', supplier: '', stockStatus: '', productStatus: '', sort: '', order: 'asc', page: 1 };

/** The stock-status lens values the backend accepts (services/inventory/listQuery.ts). */
const STOCK_STATUS_KEYS = ['critical', 'normal', 'out'] as const;

/**
 * EPIC-05-UX-CONV-001 — PRODUCT status lens (InventoryItem.isActive), a separate axis from
 * the stock-status lens above and from any lot status. `''` is the default and means Aktif;
 * it is never written to the URL. Maps onto GET /inventory's `isActive` param.
 */
const PRODUCT_STATUS_KEYS = ['inactive', 'all'] as const;

export default function Inventory() {
  const { user } = useAuth();
  const { selectedClinicId } = useClinic();
  const { t } = useTranslation(['inventory', 'common']);
  const { formatCurrency, formatDate, formatCalendarDate } = useClinicPreferences();
  const isAdmin = canManageInventory(user);
  // RBAC-UX-01 — batches/expiring + batches/expired need inventory.expiry.read; other roles would 403 on both.
  const canViewLots = canViewInventoryLots(user);
  const canImportStock = canImportInventoryStock(user);
  // EPIC-05-PROD-REMEDIATION-BATCH-001-R1 (controller review, Finding 7) —
  // narrower than isAdmin: also admits WAREHOUSE_MANAGER for unit
  // create/edit, mirroring backend MANAGE_ROLES in
  // server/src/routes/inventoryUnits.ts. Deliberately NOT used for any other
  // isAdmin-gated action on this page (item CRUD, procurement, etc.) — only
  // the Units tab's contract changed.
  const canManageUnits = canManageInventoryUnits(user, selectedClinicId === 'all' ? '' : selectedClinicId);

  const [activeTab, setActiveTab] = useState<Tab>('list');
  const [items, setItems] = useState<InventoryItem[]>([]);
  const [alertItems, setAlertItems] = useState<InventoryItem[]>([]);
  const [units, setUnits] = useState<InventoryUnitLite[]>([]);
  // EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 7) — a 403 here is a real
  // permission denial, not "this clinic has no units"; the empty-state copy
  // must not claim the latter when it is actually the former.
  const [unitsForbidden, setUnitsForbidden] = useState(false);
  const [loading, setLoading] = useState(false);

  const [searchParams, setSearchParams] = useSearchParams();

  /**
   * EPIC-05-UX-CONV-002 — the stock list's view (search, filters, sort, page)
   * lives in the URL, not in component state.
   *
   * That is what makes the Pro dashboard's KPI drill-down possible at all:
   * "Kritik Stok" links to `/inventory?stockStatus=critical`, and the list
   * opens already filtered instead of dropping the user on an unfiltered page
   * with a number to re-derive. It also makes the view shareable, survivable
   * across a refresh, and reachable with the browser's back button — none of
   * which local state can do.
   *
   * `search` is the ONE exception: it is mirrored into local state so typing
   * stays responsive, and pushed into the URL on a debounce. Writing a
   * history entry per keystroke would make the back button useless.
   */
  const [searchDraft, setSearchDraft] = useState(() => readParam(searchParams, 'q'));
  const search = readParam(searchParams, 'q');
  const categoryFilter = readParam(searchParams, 'category');
  const supplierFilter = readParam(searchParams, 'supplier');
  const stockStatusFilter = readParam(searchParams, 'stockStatus');
  // Only the two non-default values are honoured; anything else falls back to Aktif.
  const productStatusRaw = readParam(searchParams, 'productStatus');
  const productStatusFilter = (PRODUCT_STATUS_KEYS as readonly string[]).includes(productStatusRaw) ? productStatusRaw : '';
  const sortState: ListSortState = readSortState(searchParams);
  const page = readPage(searchParams);
  const [totalItems, setTotalItems] = useState(0);
  const [supplierOptions, setSupplierOptions] = useState<string[]>([]);

  const [showItemForm, setShowItemForm] = useState(false);
  const [editItem, setEditItem] = useState<InventoryItem | null>(null);
  const [txItem, setTxItem] = useState<InventoryItem | null>(null);
  const [txInitialType, setTxInitialType] = useState<'in' | 'out' | 'adjustment'>('in');
  const [showUnitForm, setShowUnitForm] = useState(false);
  const [editUnit, setEditUnit] = useState<InventoryUnitLite | null>(null);
  const [batchesItem, setBatchesItem] = useState<InventoryItem | null>(null);
  const [transferItem, setTransferItem] = useState<InventoryItem | null>(null);
  const [expiringBatches, setExpiringBatches] = useState<InventoryBatchDto[]>([]);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [newItemPrefillBarcode, setNewItemPrefillBarcode] = useState('');
  /** EPIC-05-GS1-UDI-001 — the GTIN carried in from an unknown-GTIN scan result. */
  const [newItemPrefillGtin, setNewItemPrefillGtin] = useState('');

  // Lot/serial/expiry (US-05.1) is NEW module functionality — unlike the
  // rest of this page (the pre-existing legacy stock feature), it must stay
  // hidden for a clinic without the entitlement rather than being shown and
  // then erroring out. See routes/inventory.ts's top-of-file comment.
  const inventoryModuleEnabled = user?.modules?.inventory === true;
  // ORG-ALL-CLINICS-001 — a new item / an import started in All Clinics asks for a concrete clinic first (the same gate as the buttons).
  // Single-site standalone product: creates always target the selected site (no aggregate view to choose from).
  const createTarget = { run: (action: () => void) => action(), picker: null as React.ReactNode };

  // EPIC-05-UX-CONV-001B — the Pro dashboard's "Yeni Stok Kalemi" / "Excel'den
  // İçe Aktar" quick actions deep-link here with ?action=new-item|import so a
  // quick action lands on the FORM, not merely on the page. The same
  // permission the in-page button is gated by is re-checked here (isAdmin /
  // canImportStock) so a hand-typed URL cannot open a form the role may not
  // use — and the underlying POST is independently gated server-side either
  // way. The param is consumed once and stripped from the URL so a refresh or
  // a back-navigation does not reopen the modal.
  //
  // EPIC-05-UX-CONV-001C-R1 — the scan workspace's "unknown barcode" result
  // reuses this exact same mechanism, adding ?barcode=<code> so the new-item
  // form opens pre-filled with the code the user just scanned instead of
  // requiring it to be retyped.
  //
  // EPIC-05-UX-CONV-001C-R2 — the single-scan result card's action handoff
  // (Stok Girişi/Çıkışı/Düzeltme, Ürün Detayı) deep-links here the same way
  // with ?action=stock-in|stock-out|stock-adjust|item-detail&itemId=<id>,
  // instead of ScanWorkspace duplicating TransactionModal/ItemFormModal or
  // their business rules. The item is re-fetched by id (GET /inventory/:id,
  // already tenant-scoped) rather than trusting anything scan-derived.
  // Controller review fix: this gate used to reuse canViewInventory()
  // (menu-visibility, far broader than the backend route accepts — it also
  // admits WAREHOUSE_MANAGER, WAREHOUSE_STAFF, DENTIST, ASSISTANT and
  // BILLING), so a hand-typed ?action=stock-in URL could open a form for a
  // role whose POST /inventory/:id/transactions call would then 403.
  // canRecordInventoryTransaction() mirrors that route's authorize() list
  // exactly; isAdmin for edit/detail is unchanged (mirrors the item-update
  // route, which was already correct).
  //
  // EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section A) — PUT /inventory/:id now also
  // accepts WAREHOUSE_MANAGER (routes/inventory.ts), so the two in-page Edit
  // buttons below use canManageInventoryProduct(user, item.clinicId) instead
  // of this isAdmin, not because this comment's URL re-check was wrong but
  // because the underlying route contract itself changed. "new-item"/import
  // and this deep-link's edit/detail gate are otherwise unaffected: item
  // CREATION (POST /inventory) stays OWNER/ORG_ADMIN/CLINIC_MANAGER-only.
  //
  // EPIC-05-CUSTODY-QUANTITY-001 adds ?action=custody-transfer&itemId=<id>,
  // the scan surfaces' handoff into THIS page's CustodyTransferModal. Same
  // mechanism, same one-shot consume, and gated by exactly the pair the
  // in-page row button is gated by (inventoryModuleEnabled &&
  // canTransferInventoryCustody) — so a hand-typed URL can never open an
  // assignment surface a role's own row button would have hidden. The
  // backend re-enforces `inventory.transfer.create` on every underlying call
  // regardless; this gate is usability, not access control. The handoff
  // carries only the item ID: the item is re-fetched here by id (GET
  // /inventory/:id, already tenant-scoped), never trusted from the scan.
  useEffect(() => {
    const action = searchParams.get('action');
    if (!action) return;

    if (action === 'new-item' || action === 'import') {
      if (action === 'new-item' && isAdmin) {
        setEditItem(null);
        setNewItemPrefillBarcode(searchParams.get('barcode') ?? '');
        // EPIC-05-GS1-UDI-001 — the scan workspace's unknown-GTIN "create a
        // new product" exit reuses this SAME one-shot mechanism, adding
        // ?gtin=<canonical GTIN-14> so the new product is mapped from birth.
        // Consumed and stripped below exactly like ?barcode=.
        setNewItemPrefillGtin(searchParams.get('gtin') ?? '');
        createTarget.run(() => setShowItemForm(true));
      } else if (action === 'import' && inventoryModuleEnabled && canImportStock) {
        createTarget.run(() => setIsImportOpen(true));
      }
      const next = new URLSearchParams(searchParams);
      next.delete('action');
      next.delete('barcode');
      next.delete('gtin');
      setSearchParams(next, { replace: true });
      return;
    }

    const STOCK_ACTION_TYPES: Record<string, 'in' | 'out' | 'adjustment'> = {
      'stock-in': 'in',
      'stock-out': 'out',
      'stock-adjust': 'adjustment',
    };
    const itemId = searchParams.get('itemId');
    if (!itemId || (!STOCK_ACTION_TYPES[action] && action !== 'item-detail' && action !== 'custody-transfer')) return;

    const consume = () => {
      const next = new URLSearchParams(searchParams);
      next.delete('action');
      next.delete('itemId');
      setSearchParams(next, { replace: true });
    };

    if (action === 'item-detail') {
      // EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section A) — same "fetch first, then
      // gate on the item's OWN clinicId" pattern as the stock-in/out/adjust
      // deep-link below: WAREHOUSE_MANAGER's edit access is per-clinic
      // (canManageInventoryProduct), not the org-wide isAdmin this used to
      // check, which would have kept this deep link 403-silent for a role
      // whose in-page Edit button now works.
      inventoryService
        .getById(itemId)
        .then((res) => {
          if (!canManageInventoryProduct(user, res.data.clinicId)) return;
          setEditItem(res.data);
          setShowItemForm(true);
        })
        .catch(() => {})
        .finally(consume);
      return;
    }

    if (action === 'custody-transfer') {
      if (!inventoryModuleEnabled || selectedClinicId === 'all' || !canTransferInventoryCustody(user)) { consume(); return; }
      inventoryService
        .getById(itemId)
        .then((res) => { setTransferItem(res.data); })
        .catch(() => {})
        .finally(consume);
      return;
    }

    const requestedType = STOCK_ACTION_TYPES[action];
    // EPIC-05-TRACE-UNIT-001-R6-R2 controller review: the permission check
    // needs the item's OWN clinicId (the actor's per-clinic effective role,
    // same as the backend), which is only known once the item is fetched —
    // so fetch FIRST, then gate, rather than gating on the global role alone.
    inventoryService
      .getById(itemId)
      .then((res) => {
        const item = res.data;
        const canRecordType =
          requestedType === 'adjustment' ? canAdjustInventoryStock(user, item.clinicId)
          : requestedType === 'out' ? canRecordInventoryStockOut(user, item.clinicId)
          : canRecordInventoryStockIn(user, item.clinicId);
        if (!canRecordType) return;
        setTxInitialType(requestedType);
        setTxItem(item);
      })
      .catch(() => {})
      .finally(consume);
  }, [searchParams, setSearchParams, isAdmin, canImportStock, inventoryModuleEnabled, user, selectedClinicId]);

  /**
   * EPIC-05-UX-CONV-002 — every filter, the sort AND the page are sent to the
   * SERVER. Nothing below is re-sorted or re-filtered in the browser: with
   * thousands of items, ordering "the 25 rows this page happens to hold" is
   * not a sort, and filtering them is not a filter.
   *
   * `X-Total-Count` carries the number of rows matching the filter before
   * paging, which is what the pager and the "1–25 / 340" summary read.
   */
  const loadItems = useCallback(async () => {
    setLoading(true);
    try {
      const params: Record<string, string | number> = {
        limit: STOCK_PAGE_SIZE,
        offset: (page - 1) * STOCK_PAGE_SIZE,
      };
      if (search) params.search = search;
      if (categoryFilter) params.category = categoryFilter;
      if (supplierFilter) params.supplier = supplierFilter;
      if (stockStatusFilter) params.stockStatus = stockStatusFilter;
      // Omitted = the server's default (active products only).
      if (productStatusFilter === 'inactive') params.isActive = 'false';
      else if (productStatusFilter === 'all') params.isActive = 'all';
      if (sortState.sort) {
        params.sort = sortState.sort;
        params.order = sortState.order;
      }
      const res = await inventoryService.getAll(params);
      setItems(res.data);
      const total = Number(res.headers?.['x-total-count']);
      setTotalItems(Number.isFinite(total) ? total : res.data.length);
    } catch (e) {
      if (isModuleNotEntitledError(e)) setModuleDisabled(true);
      else console.error(e);
    } finally {
      setLoading(false);
    }
  }, [search, categoryFilter, supplierFilter, stockStatusFilter, productStatusFilter, sortState.sort, sortState.order, page]);

  /**
   * Push a view change into the URL. Every filter change also resets to page
   * 1 — staying on page 7 of a list that just became four rows long shows an
   * empty table and reads as "no results".
   */
  const updateView = useCallback(
    (values: Record<string, string | number | null>, opts?: { keepPage?: boolean }) => {
      const next = buildListSearchParams(
        searchParams,
        { ...values, ...(opts?.keepPage ? {} : { page: 1 }) },
        STOCK_VIEW_DEFAULTS,
      );
      setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams],
  );

  // Debounced search -> URL. 300 ms, the same band the searchable selects
  // use, so the whole module feels consistent under the keyboard.
  useEffect(() => {
    if (searchDraft === search) return;
    const timer = setTimeout(() => updateView({ q: searchDraft }), 300);
    return () => clearTimeout(timer);
  }, [searchDraft, search, updateView]);

  // Keep the box in step when the URL changes from outside (a back
  // navigation, or "Filtreleri Temizle").
  useEffect(() => { setSearchDraft(search); }, [search]);

  // The distinct free-text supplier values this clinic's items actually
  // carry. `InventoryItem.supplier` is not a Supplier FK, so the directory
  // cannot supply this list — see GET /inventory/supplier-names.
  useEffect(() => {
    let cancelled = false;
    inventoryService
      .getSupplierNames()
      .then((res) => { if (!cancelled) setSupplierOptions(res.data?.suppliers ?? []); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [selectedClinicId]);

  const loadAlerts = useCallback(async () => {
    setLoading(true);
    try {
      const res = await inventoryService.getAlerts();
      setAlertItems(res.data.items || []);
    } catch (e) {
      if (isModuleNotEntitledError(e)) setModuleDisabled(true);
      else console.error(e);
    } finally {
      setLoading(false);
    }
  }, []);

  // "Son Kullanma / Lot" report = expiring-soon UNION already-expired — the
  // two are separate endpoints (isExpiringSoon deliberately excludes an
  // already-expired batch, per batchService.ts), so a combined view merges
  // both responses rather than reading one.
  const loadExpiringBatches = useCallback(async () => {
    if (!canViewLots) return;
    setLoading(true);
    try {
      const [expiringRes, expiredRes] = await Promise.all([
        inventoryBatchService.getExpiring(EXPIRY_WARNING_WITHIN_DAYS),
        inventoryBatchService.getExpired(),
      ]);
      setExpiringBatches([...(expiredRes.data?.batches ?? []), ...(expiringRes.data?.batches ?? [])]);
    } catch (e) {
      if (isModuleNotEntitledError(e)) setModuleDisabled(true);
      else console.error(e);
    } finally {
      setLoading(false);
    }
  }, [canViewLots]);

  const loadUnits = useCallback(async () => {
    try {
      const res = await inventoryUnitService.getAll({ includeInactive: 'true' });
      setUnits(res.data);
      setUnitsForbidden(false);
    } catch (e: any) {
      console.error(e);
      setUnitsForbidden(e?.response?.status === 403);
    }
  }, []);

  useEffect(() => {
    if (activeTab === 'list') loadItems();
    else if (activeTab === 'alerts') loadAlerts();
    else if (activeTab === 'units') loadUnits();
    else if (activeTab === 'batches') loadExpiringBatches();
  }, [activeTab, loadItems, loadAlerts, loadUnits, loadExpiringBatches, selectedClinicId]);

  // Units are needed by the item form regardless of the active tab.
  useEffect(() => {
    loadUnits();
  }, [loadUnits, selectedClinicId]);

  // Expiry badges on the stock list need the expiring-batches set even when
  // the user hasn't opened the "Son Kullanma / Lot" tab yet. This is NEW
  // module functionality (routes/inventoryBatches.ts, entitlement-gated),
  // unlike the rest of this page — skip the call entirely for a clinic
  // without the module, rather than firing a request that only ever 403s.
  useEffect(() => {
    if (!inventoryModuleEnabled || !canViewLots) return;
    Promise.all([
      inventoryBatchService.getExpiring(EXPIRY_WARNING_WITHIN_DAYS),
      inventoryBatchService.getExpired(),
    ])
      .then(([expiringRes, expiredRes]) =>
        setExpiringBatches([...(expiredRes.data?.batches ?? []), ...(expiringRes.data?.batches ?? [])]),
      )
      .catch(() => {});
  }, [selectedClinicId, inventoryModuleEnabled, canViewLots]);

  const expiringItemIds = new Set(expiringBatches.map((b) => b.item?.id).filter((id): id is string => Boolean(id)));
  const expiredItemIds = new Set(
    expiringBatches.filter((b) => b.isExpired).map((b) => b.item?.id).filter((id): id is string => Boolean(id)),
  );

  // EPIC-05-GS1-UDI-002-R1 — a NEW item has no clinic of its own yet, so its
  // clinic is the one the operator currently has selected. The global axios
  // interceptor already stamps `?clinicId=` on this request (services/api.ts),
  // but the backend's create route reads the BODY first (see
  // routes/inventory.ts) — passing it explicitly here is what production
  // evidence showed was missing (item 58fe3f87-3674-4fc8-8feb-b1f85f36e915
  // landed in the caller's home clinic instead of the selected
  // DentalLineClinic). 'all' is never sent: it names no single clinic to
  // create the item in, so the pre-existing home-clinic fallback applies, same
  // as every other clinicId-bearing call in this file.
  //
  // Edit is deliberately untouched — PUT /inventory/:id derives its clinic
  // from the EXISTING row's ownership (accessibleIds), never from the request.
  const handleSaveItem = async (data: any) => {
    if (editItem) {
      await inventoryService.update(editItem.id, data);
    } else {
      await inventoryService.create(
        selectedClinicId && selectedClinicId !== 'all' ? { ...data, clinicId: selectedClinicId } : data,
      );
    }
    setEditItem(null);
    setShowItemForm(false);
    loadItems();
  };

  /**
   * EPIC-05-UX-CONV-001 — Aktif <-> Pasif for the product being edited. Reuses the
   * existing PUT /inventory/:id (`isActive` only); the backend authorizes it per
   * clinic and audits the transition. The list is re-read so the row leaves (or
   * joins) the current status view.
   */
  const handleChangeItemStatus = async (nextActive: boolean) => {
    if (!editItem) return;
    await inventoryService.update(editItem.id, { isActive: nextActive });
    loadItems();
  };

  const handleAddTransaction = async (itemId: string, data: any) => {
    // EPIC-05-LOT-MOVEMENT-UX-001 — Giriş on a LOT/SERIALIZED item is a new
    // lot receipt, which is a different endpoint than a generic transaction
    // (see TransactionModal's handleSubmit / inventoryReceiveBatch.ts).
    if (data.kind === 'inventoryBatchReceive') {
      const { kind, ...payload } = data;
      await inventoryBatchService.receive(itemId, payload, txItem?.clinicId ? { clinicId: txItem.clinicId } : undefined);
    } else {
      await inventoryService.addTransaction(itemId, data);
    }
    loadItems();
    if (activeTab === 'alerts') loadAlerts();
  };

  const handleSaveUnit = async (data: any) => {
    if (editUnit) {
      await inventoryUnitService.update(editUnit.id, data);
    } else {
      await inventoryUnitService.create(data);
    }
    setEditUnit(null);
    setShowUnitForm(false);
    loadUnits();
  };

  /**
   * A header click walks asc -> desc -> off (see nextSortState), then writes
   * the result to the URL and lets the list re-query. Changing the sort also
   * returns to page 1: the row you were looking at on page 3 is not on page 3
   * of a differently-ordered list.
   */
  const onSortColumn = useCallback(
    (column: string) => {
      const next = nextSortState(sortState, column);
      const params = buildListSearchParams(
        searchParams,
        { sort: next.sort, order: next.order, page: 1 },
        STOCK_VIEW_DEFAULTS,
      );
      setSearchParams(params, { replace: true });
    },
    [sortState, searchParams, setSearchParams],
  );

  const hasActiveStockFilter =
    activeFilterKeys(
      { q: search, category: categoryFilter, supplier: supplierFilter, stockStatus: stockStatusFilter, productStatus: productStatusFilter },
      STOCK_VIEW_DEFAULTS,
    ).length > 0;

  const categoryLabel = (key: string) => t(`inventory:categories.${key}`, { defaultValue: key });

  const tabs = [
    { id: 'list' as Tab, label: t('inventory:tabs.list'), icon: <Package size={16} /> },
    {
      id: 'alerts' as Tab,
      label: `${t('inventory:tabs.alerts')}${alertItems.length > 0 ? ` (${alertItems.length})` : ''}`,
      icon: <AlertTriangle size={16} />,
    },
    { id: 'history' as Tab, label: t('inventory:tabs.history'), icon: <SlidersHorizontal size={16} /> },
    // EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 7) — canViewInventory()
    // (menu-visibility) admits WAREHOUSE_STAFF/ASSISTANT to this whole page,
    // but neither holds a permission that depends on reading unit
    // definitions; GET /inventory-units genuinely 403s them. A hidden tab is
    // the correct fix, not an empty/forbidden state behind a tab they should
    // never have seen in the first place.
    ...(canViewInventoryUnits(user, selectedClinicId === 'all' ? '' : selectedClinicId)
      ? [{ id: 'units' as Tab, label: t('inventory:tabs.units'), icon: <Ruler size={16} /> }]
      : []),
    ...(inventoryModuleEnabled && canViewLots
      ? [
          {
            id: 'batches' as Tab,
            label: `${t('inventory:tabs.batches')}${expiringBatches.length > 0 ? ` (${expiringBatches.length})` : ''}`,
            icon: <CalendarClock size={16} />,
          },
        ]
      : []),
  ];

  // Pre-fetch alert count on mount, and again on a clinic switch
  // (G1-PRELAUNCH-AUDIT-002-R1 follow-up — this was keyed on `[]`, so the
  // previous clinic's stock-alert badge count stayed on screen after a
  // switch even though every other effect on this page already refetches).
  useEffect(() => {
    inventoryService.getAlerts().then((r) => setAlertItems(r.data.items || [])).catch(() => {});
  }, [selectedClinicId]);

  // G1-PRELAUNCH-AUDIT-002-R1 Class-6 follow-up: every list-fetch effect on
  // this page already refetches on selectedClinicId, but any tenant-bound
  // modal/form left open across a clinic switch (item create/edit, a stock
  // transaction, a unit form, the batches drill-in, or a custody transfer)
  // stayed open and bound to the previous clinic's record — still
  // submittable against the clinic just left. Skips the mount render so it
  // never fights the deep-link ?action= effect above or the initial fetch.
  const didMountClinicRef = useRef(false);
  useEffect(() => {
    if (!didMountClinicRef.current) {
      didMountClinicRef.current = true;
      return;
    }
    setShowItemForm(false);
    setEditItem(null);
    setNewItemPrefillBarcode('');
    setNewItemPrefillGtin('');
    setTxItem(null);
    setShowUnitForm(false);
    setEditUnit(null);
    setBatchesItem(null);
    setTransferItem(null);
    setIsImportOpen(false);
  }, [selectedClinicId]);

  if (moduleDisabled) {
    return (
      <div className="p-4 sm:p-6">
        <ModuleNotEntitled />
      </div>
    );
  }

  return (
    <div className="p-4 sm:p-6 space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 bg-blue-100 dark:bg-blue-900 rounded-xl flex items-center justify-center shrink-0">
            <Package size={20} className="text-blue-600 dark:text-blue-400" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-gray-900 dark:text-white">{t('inventory:title')}</h1>
            <p className="text-sm text-gray-500 dark:text-gray-400">{t('inventory:subtitle')}</p>
          </div>
        </div>
        {canManageUnits && activeTab === 'units' ? (
          <button
            onClick={() => { setEditUnit(null); setShowUnitForm(true); }}
            className="flex items-center justify-center gap-2 px-4 py-2 bg-blue-600 text-white text-sm rounded-lg hover:bg-blue-700 transition-colors"
          >
            <Plus size={16} /> {t('inventory:unitManagement.newUnit')}
          </button>
        ) : isAdmin && activeTab === 'list' ? (
          <div className="flex flex-wrap items-center gap-2">
            {inventoryModuleEnabled && canImportStock && (
              <button
                onClick={() => createTarget.run(() => setIsImportOpen(true))}
                className="flex items-center justify-center gap-2 px-4 py-2 bg-green-50 hover:bg-green-100 text-green-700 font-medium rounded-lg border border-green-200 transition-colors text-sm"
              >
                <FileUp size={16} />
                {t('inventory:actions.importExcel')}
              </button>
            )}
            <button
              onClick={() => createTarget.run(() => { setEditItem(null); setShowItemForm(true); })}
              className="flex items-center justify-center gap-2 px-4 py-2 bg-blue-600 text-white text-sm rounded-lg hover:bg-blue-700 transition-colors"
            >
              <Plus size={16} /> {t('inventory:actions.newItem')}
            </button>
          </div>
        ) : isAdmin && (
          <button
            onClick={() => createTarget.run(() => { setEditItem(null); setShowItemForm(true); })}
            className="flex items-center justify-center gap-2 px-4 py-2 bg-blue-600 text-white text-sm rounded-lg hover:bg-blue-700 transition-colors"
          >
            <Plus size={16} /> {t('inventory:actions.newItem')}
          </button>
        )}
      </div>

      {/* Tabs — horizontally scrollable so a narrow viewport can still reach
          every tab (the shared <main> shell clips, rather than scrolls, any
          overflow that doesn't opt in itself: see MainLayout.tsx's
          `overflow-x-hidden`). Each button is `shrink-0` so its label never
          gets squeezed/wrapped by the flex row — the row scrolls instead. */}
      <div className="border-b border-gray-200 dark:border-gray-700">
        <div className="flex gap-1 overflow-x-auto">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={`shrink-0 whitespace-nowrap flex items-center gap-1.5 px-4 py-2.5 text-sm font-medium border-b-2 transition-colors ${
                activeTab === tab.id
                  ? 'border-blue-600 text-blue-600 dark:text-blue-400'
                  : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200'
              } ${tab.id === 'alerts' && alertItems.length > 0 && activeTab !== 'alerts' ? 'text-orange-500 dark:text-orange-400' : ''}`}
            >
              {tab.icon} {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* ── Stok Listesi ── */}
      {activeTab === 'list' && (
        <div className="space-y-4">
          {/* Filters — EPIC-05-UX-CONV-002.
              The three most-used controls sit on the bar (search, stock
              status, category); the supplier picker is a SEARCHABLE select
              because the value set is free text and grows with the catalogue,
              while status/category stay native selects because both are short
              fixed picklists where a popover would be pure friction. */}
          <div className="flex flex-col sm:flex-row gap-3">
            <div className="relative flex-1">
              <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
              <input
                type="text"
                placeholder={t('inventory:filters.searchPlaceholder')}
                value={searchDraft}
                onChange={(e) => setSearchDraft(e.target.value)}
                className="w-full pl-9 pr-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              />
            </div>
            <select
              value={stockStatusFilter}
              onChange={(e) => updateView({ stockStatus: e.target.value })}
              aria-label={t('inventory:filters.stockStatus')}
              className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
            >
              <option value="">{t('inventory:filters.allStockStatuses')}</option>
              {STOCK_STATUS_KEYS.map((v) => (
                <option key={v} value={v}>{t(`inventory:filters.stockStatuses.${v}`)}</option>
              ))}
            </select>
            <select
              value={categoryFilter}
              onChange={(e) => updateView({ category: e.target.value })}
              aria-label={t('inventory:itemForm.fields.category')}
              className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
            >
              <option value="">{t('inventory:filters.allCategories')}</option>
              {CATEGORY_KEYS.map((v) => <option key={v} value={v}>{categoryLabel(v)}</option>)}
            </select>
            {/* PRODUCT status (Aktif / Pasif / Tümü). Deliberately its own control:
                it is NOT the stock-status lens and NOT a lot status. */}
            <select
              value={productStatusFilter}
              onChange={(e) => updateView({ productStatus: e.target.value })}
              aria-label={t('inventory:filters.productStatus')}
              className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
            >
              <option value="">{t('inventory:productStatus.filter.active')}</option>
              <option value="inactive">{t('inventory:productStatus.filter.inactive')}</option>
              <option value="all">{t('inventory:productStatus.filter.all')}</option>
            </select>
            <SearchableSelect
              className="sm:w-56"
              value={supplierFilter}
              selectedLabel={supplierFilter}
              ariaLabel={t('inventory:itemForm.fields.supplier')}
              placeholder={t('inventory:filters.allSuppliers')}
              emptyHint={t('inventory:filters.noSupplierValues')}
              onChange={(value) => updateView({ supplier: value })}
              fetchOptions={async (query) => {
                const needle = query.trim().toLocaleLowerCase();
                // EPIC-05-INV-PROC-CONSISTENCY-001 (B2) — the clinic's registered
                // Supplier directory (server-side search, clinic-scoped) must be
                // discoverable here even before any item has ever been typed/
                // chosen with that name; the free-text values already carried on
                // InventoryItem.supplier (supplierOptions, legacy/imported names
                // that may not exist as a Supplier record) are merged in too so
                // neither source silently hides the other.
                let directoryNames: string[] = [];
                try {
                  // Aggregate view: no single directory applies (the server would answer for the default clinic) - legacy names only.
                  const res = await supplierService.getAll({ search: query.trim() || undefined, limit: 50 });
                  directoryNames = (res.data ?? []).map((s: { name: string }) => s.name);
                } catch {
                  // Fall back to the free-text list alone if the directory lookup fails.
                }
                const legacyNames = supplierOptions.filter(
                  (name) => !needle || name.toLocaleLowerCase().includes(needle),
                );
                const merged = Array.from(new Set([...directoryNames, ...legacyNames]));
                return merged.slice(0, 50).map<SearchableOption>((name) => ({ id: name, label: name }));
              }}
            />
          </div>

          <ActiveFilterChips
            chips={activeFilterKeys(
              { q: search, category: categoryFilter, supplier: supplierFilter, stockStatus: stockStatusFilter, productStatus: productStatusFilter },
              STOCK_VIEW_DEFAULTS,
            ).map((key) => ({
              key,
              label:
                key === 'q'
                  ? `${t('common:search')} ${search}`
                  : key === 'category'
                    ? categoryLabel(categoryFilter)
                    : key === 'supplier'
                      ? supplierFilter
                      : key === 'productStatus'
                        ? t(`inventory:productStatus.filter.${productStatusFilter}`)
                        : t(`inventory:filters.stockStatuses.${stockStatusFilter}`),
            }))}
            onClear={(key) => updateView({ [key]: '' })}
            onClearAll={() => updateView({ q: '', category: '', supplier: '', stockStatus: '', productStatus: '' })}
          />

          {loading && items.length === 0 ? (
            <div className="text-center py-12 text-gray-500 dark:text-gray-400">{t('common:loading')}</div>
          ) : items.length === 0 ? (
            /* Two DIFFERENT empty states: "this clinic has no stock yet" is an
               onboarding moment, "your filter matched nothing" is a dead end
               with an obvious way out. Conflating them told a user with 3000
               items that they had none. */
            <div className="card p-6 text-center text-gray-500 dark:text-gray-400">
              <Package size={40} className="mx-auto mb-3 opacity-40" />
              {hasActiveStockFilter ? (
                <>
                  <p>{t('inventory:empty.noFilterMatches')}</p>
                  <button
                    type="button"
                    onClick={() => updateView({ q: '', category: '', supplier: '', stockStatus: '', productStatus: '' })}
                    className="mt-3 px-3 py-1.5 text-sm rounded-lg border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700"
                  >
                    {t('inventory:shared.filters.clearAll')}
                  </button>
                </>
              ) : (
                <>
                  <p>{t('inventory:empty.noItems')}</p>
                  {isAdmin && <p className="text-sm mt-1">{t('inventory:empty.addItemHint')}</p>}
                </>
              )}
            </div>
          ) : (
            <>
              {/* Mobile card list (< sm) — same `items` data and the same
                  action handlers as the table below; only the presentation
                  differs. A 7-column table with only overflow-x-auto left
                  the Actions column (and often Category/Stock too) scrolled
                  off-screen on a narrow phone, so below `sm` this renders
                  cards instead of forcing horizontal table scrolling. */}
              <div className="sm:hidden space-y-3">
                {items.map((item) => (
                  <div
                    key={item.id}
                    className={`card p-4 space-y-3 ${item.isLowStock ? 'bg-orange-50/40 dark:bg-orange-900/10 border-orange-200 dark:border-orange-900/40' : ''}`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {item.isLowStock && (
                            <span title={t('inventory:list.lowStockTitle')}>
                              <AlertTriangle size={14} className="text-orange-500 shrink-0" />
                            </span>
                          )}
                          <span className="font-medium text-gray-900 dark:text-white break-words">{item.name}</span>
                          <InactiveProductBadge isActive={item.isActive} />
                          {expiredItemIds.has(item.id) && (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-red-100 text-red-700 dark:bg-red-900 dark:text-red-200">
                              <CalendarClock size={10} /> {t('inventory:batches.expiredBadge')}
                            </span>
                          )}
                          {!expiredItemIds.has(item.id) && expiringItemIds.has(item.id) && (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-100 text-amber-700 dark:bg-amber-900 dark:text-amber-200">
                              <CalendarClock size={10} /> {t('inventory:batches.expiringSoonBadge')}
                            </span>
                          )}
                        </div>
                        {item.barcode && <p className="text-xs text-gray-400 mt-0.5">{item.barcode}</p>}
                      </div>
                      <span className={`shrink-0 inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${CATEGORY_COLORS[item.category] || CATEGORY_COLORS.other}`}>
                        {categoryLabel(item.category)}
                      </span>
                    </div>

                    <div className="flex items-center gap-4 text-sm">
                      <div>
                        <span className={`font-semibold ${item.isLowStock ? 'text-orange-600 dark:text-orange-400' : 'text-gray-900 dark:text-white'}`}>
                          {item.currentStock}
                        </span>
                        <span className="text-xs text-gray-400 ml-1">{itemUnitLabel(item, t)}</span>
                        <span className="text-xs text-gray-400"> / {t('inventory:list.minimumStock')} {item.minimumStock}</span>
                      </div>
                    </div>
                    {inventoryModuleEnabled && (
                      <p className="text-[11px] text-gray-400 dark:text-gray-500 -mt-2">
                        {t('inventory:list.warehouseAvailable', { value: item.warehouseAvailableStock })}
                      </p>
                    )}
                    {(item.unitCost != null || item.supplier) && (
                      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500 dark:text-gray-400">
                        {item.unitCost != null && (
                          <span>{t('inventory:itemForm.fields.unitCost')}: {formatCurrency(item.unitCost)}</span>
                        )}
                        {item.supplier && <span>{t('inventory:itemForm.fields.supplier')}: {item.supplier}</span>}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-gray-100 dark:border-gray-700">
                      {canRecordInventoryTransaction(user, item.clinicId) && (
                        <button
                          onClick={() => { setTxInitialType('in'); setTxItem(item); }}
                          className="flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg text-blue-600 bg-blue-50 hover:bg-blue-100 dark:text-blue-400 dark:bg-blue-900/30 dark:hover:bg-blue-900/50"
                        >
                          <ArrowUpCircle size={14} /> {t('inventory:actions.addTransaction')}
                        </button>
                      )}
                      {inventoryModuleEnabled && (
                        <button
                          onClick={() => setBatchesItem(item)}
                          className="flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg text-gray-600 bg-gray-100 hover:bg-gray-200 dark:text-gray-300 dark:bg-gray-700 dark:hover:bg-gray-600"
                        >
                          <Layers size={14} /> {t('inventory:batches.viewBatches')}
                        </button>
                      )}
                      {inventoryModuleEnabled && selectedClinicId !== 'all' && canTransferInventoryCustody(user) && (
                        <button
                          onClick={() => setTransferItem(item)}
                          className="flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg text-indigo-600 bg-indigo-50 hover:bg-indigo-100 dark:text-indigo-400 dark:bg-indigo-900/30 dark:hover:bg-indigo-900/50"
                        >
                          <Users size={14} /> {t('inventory:actions.transferCustody')}
                        </button>
                      )}
                      {canManageInventoryProduct(user, item.clinicId) && (
                        <button
                          onClick={() => { setEditItem(item); setShowItemForm(true); }}
                          className="flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg text-gray-600 bg-gray-100 hover:bg-gray-200 dark:text-gray-300 dark:bg-gray-700 dark:hover:bg-gray-600"
                        >
                          <Pencil size={14} /> {t('common:edit')}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              {/* Table (>= sm) — unchanged desktop/tablet behavior. */}
              <div className="hidden sm:block card overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  {/* EPIC-05-UX-CONV-002: sorting is SERVER-side (the header
                      writes ?sort=&order= and the list re-queries), so it
                      orders every matching row and not just the page on
                      screen. "İşlemler" carries no `column` and is therefore
                      rendered as a plain header — there is nothing to order
                      an actions cell by. */}
                  <thead className="bg-gray-50 dark:bg-gray-700/50 text-xs text-gray-500 dark:text-gray-400 uppercase tracking-wide">
                    <tr>
                      <SortableTh label={t('inventory:itemForm.fields.name')} column="name" state={sortState} onSort={onSortColumn} />
                      <SortableTh label={t('inventory:itemForm.fields.category')} column="category" state={sortState} onSort={onSortColumn} />
                      <SortableTh label={t('inventory:list.currentStock')} column="currentStock" state={sortState} onSort={onSortColumn} align="center" />
                      <SortableTh label={t('inventory:list.minimumStock')} column="minimumStock" state={sortState} onSort={onSortColumn} align="center" />
                      <SortableTh label={t('inventory:itemForm.fields.unitCost')} column="unitCost" state={sortState} onSort={onSortColumn} align="right" className="hidden md:table-cell" />
                      <SortableTh label={t('inventory:itemForm.fields.supplier')} column="supplier" state={sortState} onSort={onSortColumn} className="hidden lg:table-cell" />
                      <SortableTh label={t('common:actions')} state={sortState} onSort={onSortColumn} align="center" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                    {items.map((item) => (
                      <tr key={item.id} className={`hover:bg-gray-50 dark:hover:bg-gray-700/30 transition-colors ${item.isLowStock ? 'bg-orange-50/40 dark:bg-orange-900/10' : ''}`}>
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-2">
                            {item.isLowStock && (
                              <span title={t('inventory:list.lowStockTitle')}>
                                <AlertTriangle size={14} className="text-orange-500 shrink-0" />
                              </span>
                            )}
                            <span className="font-medium text-gray-900 dark:text-white">{item.name}</span>
                            <InactiveProductBadge isActive={item.isActive} />
                            {expiredItemIds.has(item.id) && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-red-100 text-red-700 dark:bg-red-900 dark:text-red-200">
                                <CalendarClock size={10} /> {t('inventory:batches.expiredBadge')}
                              </span>
                            )}
                            {!expiredItemIds.has(item.id) && expiringItemIds.has(item.id) && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-100 text-amber-700 dark:bg-amber-900 dark:text-amber-200">
                                <CalendarClock size={10} /> {t('inventory:batches.expiringSoonBadge')}
                              </span>
                            )}
                          </div>
                          {item.barcode && <span className="text-xs text-gray-400">{item.barcode}</span>}
                        </td>
                        <td className="px-4 py-3">
                          <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${CATEGORY_COLORS[item.category] || CATEGORY_COLORS.other}`}>
                            {categoryLabel(item.category)}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-center">
                          <span className={`font-semibold ${item.isLowStock ? 'text-orange-600 dark:text-orange-400' : 'text-gray-900 dark:text-white'}`}>
                            {item.currentStock}
                          </span>
                          <span className="text-xs text-gray-400 ml-1">{itemUnitLabel(item, t)}</span>
                          {inventoryModuleEnabled && (
                            <p className="text-[11px] text-gray-400 dark:text-gray-500 mt-0.5">
                              {t('inventory:list.warehouseAvailable', { value: item.warehouseAvailableStock })}
                            </p>
                          )}
                        </td>
                        <td className="px-4 py-3 text-center text-gray-500 dark:text-gray-400">
                          {item.minimumStock} <span className="text-xs">{itemUnitLabel(item, t)}</span>
                        </td>
                        <td className="px-4 py-3 text-right hidden md:table-cell text-gray-700 dark:text-gray-300">
                          {item.unitCost != null ? formatCurrency(item.unitCost) : '—'}
                        </td>
                        <td className="px-4 py-3 hidden lg:table-cell text-gray-500 dark:text-gray-400 text-xs">
                          {item.supplier || '—'}
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center justify-center gap-1">
                            {canRecordInventoryTransaction(user, item.clinicId) && (
                              <button
                                onClick={() => { setTxInitialType('in'); setTxItem(item); }}
                                title={t('inventory:actions.addTransaction')}
                                className="p-1.5 rounded-lg text-blue-600 hover:bg-blue-50 dark:text-blue-400 dark:hover:bg-blue-900/30"
                              >
                                <ArrowUpCircle size={16} />
                              </button>
                            )}
                            {inventoryModuleEnabled && (
                              <button
                                onClick={() => setBatchesItem(item)}
                                title={t('inventory:batches.viewBatches')}
                                className="p-1.5 rounded-lg text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-700"
                              >
                                <Layers size={16} />
                              </button>
                            )}
                            {inventoryModuleEnabled && selectedClinicId !== 'all' && canTransferInventoryCustody(user) && (
                              <button
                                onClick={() => setTransferItem(item)}
                                title={t('inventory:actions.transferCustody')}
                                className="p-1.5 rounded-lg text-indigo-600 hover:bg-indigo-50 dark:text-indigo-400 dark:hover:bg-indigo-900/30"
                              >
                                <Users size={16} />
                              </button>
                            )}
                            {canManageInventoryProduct(user, item.clinicId) && (
                              <button
                                onClick={() => { setEditItem(item); setShowItemForm(true); }}
                                title={t('common:edit')}
                                className="p-1.5 rounded-lg text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-700"
                              >
                                <Pencil size={16} />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              </div>

              <Pager
                page={page}
                pageSize={STOCK_PAGE_SIZE}
                total={totalItems}
                loading={loading}
                onPageChange={(next) => updateView({ page: next }, { keepPage: true })}
              />
            </>
          )}
        </div>
      )}

      {/* ── Düşük Stok Uyarıları ── */}
      {activeTab === 'alerts' && (
        <div className="space-y-4">
          {loading ? (
            <div className="text-center py-12 text-gray-500 dark:text-gray-400">{t('common:loading')}</div>
          ) : alertItems.length === 0 ? (
            <div className="card p-6 text-center">
              <div className="w-12 h-12 bg-green-100 dark:bg-green-900 rounded-full flex items-center justify-center mx-auto mb-3">
                <Package size={24} className="text-green-600 dark:text-green-400" />
              </div>
              <p className="text-gray-700 dark:text-gray-300 font-medium">{t('inventory:alerts.emptyTitle')}</p>
              <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">{t('inventory:alerts.emptyDescription')}</p>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2 text-sm text-orange-600 dark:text-orange-400 font-medium">
                <AlertTriangle size={16} />
                <span>{t('inventory:alerts.countMessage', { count: alertItems.length })}</span>
              </div>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {alertItems.map((item) => (
                  <div key={item.id} className="card p-4 border-l-4 border-orange-400">
                    <div className="flex justify-between items-start">
                      <div>
                        <p className="font-semibold text-gray-900 dark:text-white text-sm">{item.name}</p>
                        <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium mt-1 ${CATEGORY_COLORS[item.category] || CATEGORY_COLORS.other}`}>
                          {categoryLabel(item.category)}
                        </span>
                      </div>
                      {canRecordInventoryStockIn(user, item.clinicId) && (
                        <button
                          onClick={() => { setTxInitialType('in'); setTxItem(item); }}
                          className="p-1.5 rounded-lg bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 hover:bg-blue-100"
                          title={t('inventory:actions.addStockIn')}
                        >
                          <ArrowUpCircle size={16} />
                        </button>
                      )}
                    </div>
                    <div className="mt-3 flex items-center gap-2 text-sm">
                      <span className="text-orange-600 dark:text-orange-400 font-bold">{item.currentStock}</span>
                      <span className="text-gray-400">/ min {item.minimumStock}</span>
                      <span className="text-xs text-gray-400">{itemUnitLabel(item, t)}</span>
                    </div>
                    {item.supplier && <p className="text-xs text-gray-400 mt-1">{t('inventory:itemForm.fields.supplier')}: {item.supplier}</p>}
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}

      {/* ── İşlem Geçmişi ── EPIC-05-UX-CONV-001F: server-side paging/sort/filters,
          owned by TransactionHistoryTab (the ledger only grows). */}
      {activeTab === 'history' && <TransactionHistoryTab />}

      {/* ── Birimler ── */}
      {activeTab === 'units' && (
        <div className="space-y-4">
          {units.length === 0 ? (
            <div className="card p-6 text-center text-gray-500 dark:text-gray-400" data-testid="unit-management-empty">
              <Ruler size={36} className="mx-auto mb-3 opacity-40" />
              <p>{unitsForbidden ? t('inventory:unitManagement.forbidden') : t('inventory:unitManagement.empty')}</p>
            </div>
          ) : (
            <div className="card overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-gray-50 dark:bg-gray-700/50 text-xs text-gray-500 dark:text-gray-400 uppercase tracking-wide">
                    <tr>
                      <th className="px-4 py-3 text-left">{t('inventory:unitManagement.fields.name')}</th>
                      <th className="px-4 py-3 text-left">{t('inventory:unitManagement.fields.abbreviation')}</th>
                      <th className="px-4 py-3 text-center">{t('inventory:unitManagement.fields.status')}</th>
                      <th className="px-4 py-3 text-center">{t('common:actions')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                    {units.map((u) => (
                      <tr key={u.id} className="hover:bg-gray-50 dark:hover:bg-gray-700/30">
                        <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">{u.name}</td>
                        <td className="px-4 py-3 text-gray-600 dark:text-gray-300">{u.abbreviation}</td>
                        <td className="px-4 py-3 text-center">
                          <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${u.isActive ? 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200' : 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300'}`}>
                            {u.isActive ? t('inventory:unitManagement.status.active') : t('inventory:unitManagement.status.inactive')}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-center">
                          {canManageUnits && (
                            <button
                              onClick={() => { setEditUnit(u); setShowUnitForm(true); }}
                              title={t('common:edit')}
                              className="p-1.5 rounded-lg text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-700"
                            >
                              <Pencil size={16} />
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ── Son Kullanma / Lot Raporu (US-05.1) ── */}
      {activeTab === 'batches' && (
        <div className="space-y-4">
          {loading ? (
            <div className="text-center py-12 text-gray-500 dark:text-gray-400">{t('common:loading')}</div>
          ) : expiringBatches.length === 0 ? (
            <div className="card p-6 text-center">
              <div className="w-12 h-12 bg-green-100 dark:bg-green-900 rounded-full flex items-center justify-center mx-auto mb-3">
                <CalendarClock size={24} className="text-green-600 dark:text-green-400" />
              </div>
              <p className="text-gray-700 dark:text-gray-300 font-medium">{t('inventory:batches.reportEmptyTitle')}</p>
              <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
                {t('inventory:batches.reportEmptyDescription', { days: EXPIRY_WARNING_WITHIN_DAYS })}
              </p>
            </div>
          ) : (
            <div className="card overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-gray-50 dark:bg-gray-700/50 text-xs text-gray-500 dark:text-gray-400 uppercase tracking-wide">
                    <tr>
                      <th className="px-4 py-3 text-left">{t('inventory:itemForm.fields.name')}</th>
                      <th className="px-4 py-3 text-left">{t('inventory:batches.fields.lotNo')}/{t('inventory:batches.fields.serialNo')}</th>
                      <th className="px-4 py-3 text-left">{t('inventory:batches.fields.expiryDate')}</th>
                      <th className="px-4 py-3 text-center">{t('inventory:transaction.fields.quantity')}</th>
                      <th className="px-4 py-3 text-center">{t('inventory:batches.fields.status')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                    {expiringBatches.map((b) => (
                      <tr key={b.id} className={`hover:bg-gray-50 dark:hover:bg-gray-700/30 ${b.isExpired ? 'bg-red-50/40 dark:bg-red-900/10' : ''}`}>
                        <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">
                          {b.item?.name ?? '—'}
                        </td>
                        <td className="px-4 py-3 text-gray-500 dark:text-gray-400 text-xs">{b.lotNo || b.serialNo || '—'}</td>
                        <td className="px-4 py-3 text-gray-700 dark:text-gray-300">{b.expiryDate ? formatCalendarDate(b.expiryDate) : '—'}</td>
                        <td className="px-4 py-3 text-center text-gray-700 dark:text-gray-300">{b.quantity}</td>
                        <td className="px-4 py-3 text-center">
                          <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${
                            b.isExpired
                              ? 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200'
                              : 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200'
                          }`}>
                            {b.isExpired ? t('inventory:batches.expiredBadge') : t('inventory:batches.expiringSoonBadge')}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Modals */}
      {createTarget.picker}
      {batchesItem && (
        <ItemBatchesModal item={batchesItem} onClose={() => setBatchesItem(null)} />
      )}
      {showItemForm && (
        <ItemFormModal
          initial={editItem}
          units={units}
          onSave={handleSaveItem}
          onChangeStatus={editItem && canManageInventoryProduct(user, editItem.clinicId) ? handleChangeItemStatus : undefined}
          canCreateSupplier={canManageInventoryProcurement(user)}
          prefillBarcode={newItemPrefillBarcode}
          prefillGtin={newItemPrefillGtin}
          // EPIC-05-GS1-UDI-001 (PR review): BOTH prefills must be cleared. A
          // stale `gtin` left behind after a create-from-GTIN would prefill the
          // NEXT new-item form — mapping a product to an identity the operator
          // never scanned for it, which is the one mistake this whole feature
          // exists to prevent.
          onClose={() => { setShowItemForm(false); setEditItem(null); setNewItemPrefillBarcode(''); setNewItemPrefillGtin(''); }}
        />
      )}
      {txItem && (
        <TransactionModal
          item={txItem}
          initialType={txInitialType}
          moduleEnabled={inventoryModuleEnabled}
          canStockIn={canRecordInventoryStockIn(user, txItem.clinicId)}
          canStockOut={canRecordInventoryStockOut(user, txItem.clinicId)}
          canAdjust={canAdjustInventoryStock(user, txItem.clinicId)}
          onSave={handleAddTransaction}
          onClose={() => setTxItem(null)}
        />
      )}
      {showUnitForm && (
        <UnitFormModal
          initial={editUnit}
          onSave={handleSaveUnit}
          onClose={() => { setShowUnitForm(false); setEditUnit(null); }}
        />
      )}
      {isImportOpen && (
        <InventoryImportModal
          onClose={() => setIsImportOpen(false)}
          onSuccess={() => {
            setIsImportOpen(false);
            loadItems();
          }}
          selectedClinicId={selectedClinicId}
        />
      )}
      {transferItem && (
        <CustodyTransferModal
          item={transferItem}
          clinicId={selectedClinicId}
          onClose={() => setTransferItem(null)}
        />
      )}
    </div>
  );
}
