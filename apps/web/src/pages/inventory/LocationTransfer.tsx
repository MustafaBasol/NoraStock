/**
 * LocationTransfer.tsx — EPIC-05-INV-TRANSFER-001. Physical InventoryLocation
 * -> InventoryLocation transfer (warehouse shelf A -> shelf B), reached from
 * the Pro dashboard's `locationTransfer` quick action.
 *
 * DIFFERENT VERB from CustodyTransferModal.tsx: that one assigns custody to a
 * PERSON (POST /inventory/custody/transfer, WAREHOUSE -> STAFF). This page
 * moves a parcel's PHYSICAL SHELF while it stays WAREHOUSE custody the whole
 * time (POST /inventory/custody/transfer-location) — it never touches
 * InventoryItem.currentStock, InventoryBatch.quantity, or any
 * InventoryTransaction. See custodyService.ts#transferPhysicalLocation for
 * the full backend contract.
 *
 * ── WHY A SOURCE-LOCATION-SCOPED PARCEL LIST, NOT A PRODUCT PICKER ────────
 * The operator's real question is "what is on THIS shelf that I can move",
 * not "which product". Picking a source location first and listing the
 * WAREHOUSE parcels actually attributed to it (`GET /inventory/custody?
 * physicalLocationId=`) means every listed row is guaranteed transferable —
 * never a synthetic/guessed entry the backend would then refuse.
 *
 * ── THE UNSUPPORTED-QUANTITY CASE IS AN HONEST EMPTY STATE, NOT A CRASH ───
 * A QUANTITY item whose stock was never physically received into a specific
 * location (manual stock-in, Excel import, GS1/UDI scan receipt before this
 * task) has NO custody record with `physicalLocationId` set, so it simply
 * never appears in ANY location's parcel list here — there is nothing this
 * page could offer that the backend would accept, so it offers nothing,
 * with an explicit explanatory hint rather than a silent gap.
 *
 * ── IDEMPOTENCY KEY LIFECYCLE ──────────────────────────────────────────────
 * `requestIdRef` is generated lazily on first submit and reused across a
 * retry of the EXACT SAME command (so a request that actually committed
 * before a network timeout is answered as a replay, not moved twice) but
 * reset to null the moment the operator changes the selected parcel,
 * destination, or quantity — a genuinely different command must never reuse
 * a key already bound to a different one (LOCATION_TRANSFER_REQUEST_ID_CONFLICT).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeftRight, Loader2, PackageX, CheckCircle2, Lock } from 'lucide-react';
import { inventoryCustodyService, inventoryLocationService } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { useClinic } from '../../context/ClinicContext';
import { canTransferInventoryCustody } from '../../utils/permissions';
import SearchableSelect, { type SearchableOption } from '../../components/inventory/SearchableSelect';
import ModuleNotEntitled, { isModuleNotEntitledError } from '../../components/inventory/ModuleNotEntitled';
import { custodyErrorMessageKey, parseCustodyQuantityInput } from '../../components/inventory/custodyLabels';
import type { CustodyRecordDto, InventoryLocationDto } from '../../components/inventory/inventoryApiTypes';

type Phase = 'loadingLocations' | 'loadError' | 'ready' | 'submitting' | 'success' | 'error';

type SuccessInfo = {
  itemLabel: string;
  quantity: number;
  fromLabel: string;
  toLabel: string;
};

function locationLabel(loc: InventoryLocationDto, t: (key: string) => string): string {
  return loc.isActive ? loc.name : `${loc.name} ${t('inventory:locationTransfer.inactiveSuffix')}`;
}

function parcelLabel(record: CustodyRecordDto, t: (key: string, opts?: any) => string): string {
  if (record.batch?.lotNo) return `${t('inventory:batches.fields.lotNo')}: ${record.batch.lotNo}`;
  if (record.batch?.serialNo) return `${t('inventory:batches.fields.serialNo')}: ${record.batch.serialNo}`;
  return record.qrCode;
}

export default function LocationTransfer() {
  const { t } = useTranslation(['inventory', 'common']);
  const { user } = useAuth();
  const { selectedClinicId } = useClinic();
  const canTransfer = canTransferInventoryCustody(user);

  const [phase, setPhase] = useState<Phase>('loadingLocations');
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [locations, setLocations] = useState<InventoryLocationDto[]>([]);
  const [sourceLocationId, setSourceLocationId] = useState('');
  const [sourceLocationLabel, setSourceLocationLabel] = useState<string | null>(null);
  const [records, setRecords] = useState<CustodyRecordDto[]>([]);
  const [recordsLoading, setRecordsLoading] = useState(false);
  const [selectedRecordId, setSelectedRecordId] = useState('');
  const [destLocationId, setDestLocationId] = useState('');
  const [destLocationLabel, setDestLocationLabel] = useState<string | null>(null);
  const [quantityInput, setQuantityInput] = useState('');
  const [reason, setReason] = useState('');
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [successInfo, setSuccessInfo] = useState<SuccessInfo | null>(null);

  const hasConcreteClinic = Boolean(selectedClinicId && selectedClinicId !== 'all');

  /** Idempotency key — see this file's header. Cleared whenever the command
   * (parcel/destination/quantity) changes so a distinct command never reuses
   * a key already bound to a different one. */
  const requestIdRef = useRef<string | null>(null);
  const invalidateRequestId = () => { requestIdRef.current = null; };

  const requestEpochRef = useRef(0);
  const loadLocations = useCallback(async () => {
    const epoch = ++requestEpochRef.current;
    setPhase('loadingLocations');
    setSourceLocationId('');
    setSourceLocationLabel(null);
    setRecords([]);
    setSelectedRecordId('');
    setDestLocationId('');
    setDestLocationLabel(null);
    setQuantityInput('');
    setReason('');
    setErrorKey(null);
    setSuccessInfo(null);
    invalidateRequestId();
    if (!canTransfer || !hasConcreteClinic) {
      setPhase('loadError');
      return;
    }
    try {
      const res = await inventoryLocationService.getAll({ includeInactive: 'true' });
      if (epoch !== requestEpochRef.current) return;
      setLocations(Array.isArray(res.data) ? res.data : []);
      setModuleDisabled(false);
      setPhase('ready');
    } catch (err) {
      if (epoch !== requestEpochRef.current) return;
      if (isModuleNotEntitledError(err)) setModuleDisabled(true);
      setPhase('loadError');
    }
  }, [canTransfer, hasConcreteClinic, selectedClinicId]);

  useEffect(() => { loadLocations(); }, [loadLocations]);

  const loadRecordsForSource = useCallback(async (locationId: string) => {
    const epoch = ++requestEpochRef.current;
    setRecordsLoading(true);
    setRecords([]);
    setSelectedRecordId('');
    setDestLocationId('');
    setDestLocationLabel(null);
    setQuantityInput('');
    setReason('');
    setErrorKey(null);
    setSuccessInfo(null);
    invalidateRequestId();
    try {
      const res = await inventoryCustodyService.getAll({ physicalLocationId: locationId, location: 'WAREHOUSE', isActive: 'true' });
      if (epoch !== requestEpochRef.current) return;
      setRecords(Array.isArray(res.data) ? res.data.filter((r: CustodyRecordDto) => r.quantity > 0) : []);
    } catch {
      if (epoch !== requestEpochRef.current) return;
      setRecords([]);
    } finally {
      if (epoch === requestEpochRef.current) setRecordsLoading(false);
    }
  }, []);

  const fetchLocationOptions = useCallback(
    (includeInactive: boolean, excludeId?: string) =>
      async (query: string): Promise<SearchableOption[]> => {
        const q = query.trim().toLowerCase();
        return locations
          .filter((loc) => (includeInactive || loc.isActive) && loc.id !== excludeId)
          .filter((loc) => q === '' || loc.name.toLowerCase().includes(q))
          .map((loc) => ({ id: loc.id, label: locationLabel(loc, t), disabled: false }));
      },
    [locations, t],
  );

  const selectedRecord = useMemo(() => records.find((r) => r.id === selectedRecordId) ?? null, [records, selectedRecordId]);
  const isSerialized = selectedRecord?.item?.trackingType === 'SERIALIZED';
  const isSplittable = Boolean(selectedRecord) && !isSerialized && (selectedRecord?.quantity ?? 0) > 1;

  /**
   * A BLANK quantity input means "move the whole record" — same convention
   * as CustodyTransferModal.tsx's parseCustodyQuantityInput contract — so it
   * is a submittable state, not a validation failure. Only 'invalid' (a
   * non-blank value outside `(0, record.quantity]`) blocks submission.
   */
  const quantityResult = useMemo(() => {
    if (!selectedRecord) return null;
    if (!isSplittable) return { kind: 'valid' as const, value: selectedRecord.quantity };
    return parseCustodyQuantityInput(quantityInput, selectedRecord.quantity);
  }, [selectedRecord, isSplittable, quantityInput]);

  const effectiveQuantity = useMemo(() => {
    if (!quantityResult || !selectedRecord) return null;
    if (quantityResult.kind === 'valid') return quantityResult.value;
    if (quantityResult.kind === 'blank') return selectedRecord.quantity;
    return null;
  }, [quantityResult, selectedRecord]);

  const canSubmit =
    phase === 'ready' &&
    Boolean(selectedRecordId) &&
    Boolean(destLocationId) &&
    destLocationId !== sourceLocationId &&
    effectiveQuantity !== null;

  const handleSubmit = async () => {
    if (!canSubmit || !selectedRecord || effectiveQuantity === null) return;
    setPhase('submitting');
    setErrorKey(null);
    if (!requestIdRef.current) requestIdRef.current = crypto.randomUUID();
    try {
      await inventoryCustodyService.transferLocation({
        custodyRecordId: selectedRecord.id,
        fromLocationId: sourceLocationId,
        toLocationId: destLocationId,
        quantity: effectiveQuantity < selectedRecord.quantity ? effectiveQuantity : undefined,
        requestId: requestIdRef.current,
        reason: reason.trim() ? reason.trim() : null,
      });
      requestIdRef.current = null;
      setSuccessInfo({
        itemLabel: selectedRecord.item?.name ?? parcelLabel(selectedRecord, t),
        quantity: effectiveQuantity,
        fromLabel: sourceLocationLabel ?? '',
        toLabel: destLocationLabel ?? '',
      });
      setPhase('success');
    } catch (err: any) {
      setErrorKey(custodyErrorMessageKey(err?.response?.data?.code));
      setPhase('error');
    }
  };

  /**
   * "Transfer another parcel" — re-fetches the source location's parcel list
   * (the just-transferred parcel, or its reduced remainder, must not still be
   * offered at the stale pre-transfer quantity) rather than clearing
   * `successInfo` eagerly right after a successful submit, which would wipe
   * the success message the operator is still looking at.
   */
  const resetForAnother = () => {
    setSuccessInfo(null);
    setPhase('ready');
    loadRecordsForSource(sourceLocationId);
  };

  if (moduleDisabled) return <ModuleNotEntitled />;

  if (!canTransfer) {
    return (
      <div className="max-w-md mx-auto p-6 text-center" data-testid="location-transfer-access-denied">
        <Lock size={28} className="mx-auto mb-3 text-gray-400" />
        <p className="text-sm text-gray-500 dark:text-gray-400">{t('inventory:errors.permissionDenied')}</p>
      </div>
    );
  }

  return (
    <div className="max-w-2xl mx-auto p-4 sm:p-6 space-y-5">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 rounded-xl bg-indigo-100 dark:bg-indigo-900/30 flex items-center justify-center shrink-0">
          <ArrowLeftRight size={20} className="text-indigo-600 dark:text-indigo-400" />
        </div>
        <div>
          <h1 className="text-lg font-semibold text-gray-900 dark:text-white">{t('inventory:locationTransfer.title')}</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400">{t('inventory:locationTransfer.subtitle')}</p>
        </div>
      </div>

      {phase === 'loadingLocations' && (
        <div className="py-10 flex items-center justify-center text-gray-400">
          <Loader2 size={24} className="animate-spin" />
        </div>
      )}

      {phase === 'loadError' && (
        <div className="py-8 text-center text-sm text-red-600 dark:text-red-400">
          {t(hasConcreteClinic ? 'inventory:locationTransfer.errors.loadFailed' : 'inventory:locationTransfer.errors.noClinic')}
        </div>
      )}

      {phase !== 'loadingLocations' && phase !== 'loadError' && (
        <div className="space-y-5">
          {phase === 'success' && successInfo && (
            <div className="rounded-xl border border-green-200 dark:border-green-800 bg-green-50 dark:bg-green-900/20 p-4 flex items-start gap-3">
              <CheckCircle2 size={20} className="text-green-600 dark:text-green-400 shrink-0 mt-0.5" />
              <div className="flex-1">
                <p className="text-sm font-medium text-gray-900 dark:text-white">
                  {t('inventory:locationTransfer.success.summary', {
                    quantity: successInfo.quantity,
                    item: successInfo.itemLabel,
                    from: successInfo.fromLabel,
                    to: successInfo.toLabel,
                  })}
                </p>
                <button
                  type="button"
                  onClick={resetForAnother}
                  className="mt-2 text-sm font-medium text-indigo-600 dark:text-indigo-400 hover:underline"
                >
                  {t('inventory:locationTransfer.success.another')}
                </button>
              </div>
            </div>
          )}

          {phase !== 'success' && (
            <>
              <div>
                <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">
                  {t('inventory:locationTransfer.sourceLabel')}
                </label>
                <SearchableSelect
                  value={sourceLocationId}
                  selectedLabel={sourceLocationLabel}
                  onChange={(id, option) => {
                    setSourceLocationId(id);
                    setSourceLocationLabel(option?.label ?? null);
                    if (id) loadRecordsForSource(id);
                    else { setRecords([]); setSelectedRecordId(''); }
                  }}
                  fetchOptions={fetchLocationOptions(true)}
                  placeholder={t('inventory:locationTransfer.sourcePlaceholder')}
                  disabled={phase === 'submitting'}
                  ariaLabel={t('inventory:locationTransfer.sourceLabel')}
                />
              </div>

              {sourceLocationId && (
                <div>
                  <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">
                    {t('inventory:locationTransfer.parcelsLabel')}
                  </label>
                  {recordsLoading && (
                    <div className="py-6 flex items-center justify-center text-gray-400">
                      <Loader2 size={20} className="animate-spin" />
                    </div>
                  )}
                  {!recordsLoading && records.length === 0 && (
                    <div className="py-6 text-center text-gray-400 dark:text-gray-500">
                      <PackageX size={28} className="mx-auto mb-2 opacity-50" />
                      <p className="text-sm">{t('inventory:locationTransfer.emptyParcels')}</p>
                      <p className="text-xs mt-1 text-gray-400 dark:text-gray-500">{t('inventory:locationTransfer.emptyParcelsHint')}</p>
                    </div>
                  )}
                  {!recordsLoading && records.length > 0 && (
                    <ul className="divide-y divide-gray-100 dark:divide-gray-700 max-h-56 overflow-y-auto border border-gray-100 dark:border-gray-700 rounded-lg">
                      {records.map((record) => (
                        <li key={record.id} className="flex flex-col gap-2 px-3 py-2.5">
                          <label className="flex items-center gap-3 cursor-pointer">
                            <input
                              type="radio"
                              name="location-transfer-parcel"
                              checked={selectedRecordId === record.id}
                              onChange={() => {
                                setSelectedRecordId(record.id);
                                setQuantityInput('');
                                invalidateRequestId();
                              }}
                              disabled={phase === 'submitting'}
                            />
                            <span className="flex-1 min-w-0 text-sm">
                              <span className="block text-gray-900 dark:text-white truncate">
                                {record.item?.name ?? parcelLabel(record, t)} — {parcelLabel(record, t)}
                              </span>
                              <span className="block text-xs text-gray-400">
                                {t('inventory:custody.transferModal.quantity', { count: record.quantity })}
                              </span>
                            </span>
                          </label>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {selectedRecord && (
                <>
                  {isSplittable && (
                    <div>
                      <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">
                        {t('inventory:custody.transferModal.quantityInputLabel', { max: selectedRecord.quantity })}
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={selectedRecord.quantity}
                        step="any"
                        placeholder={String(selectedRecord.quantity)}
                        value={quantityInput}
                        onChange={(e) => { setQuantityInput(e.target.value); invalidateRequestId(); }}
                        disabled={phase === 'submitting'}
                        aria-invalid={quantityResult?.kind === 'invalid'}
                        className="w-32 text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                      />
                      {quantityResult?.kind === 'invalid' && (
                        <p className="text-xs text-red-600 dark:text-red-400 mt-1">
                          {t('inventory:custody.transferModal.quantityInvalid', { max: selectedRecord.quantity })}
                        </p>
                      )}
                    </div>
                  )}

                  <div>
                    <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">
                      {t('inventory:locationTransfer.destinationLabel')}
                    </label>
                    <SearchableSelect
                      value={destLocationId}
                      selectedLabel={destLocationLabel}
                      onChange={(id, option) => {
                        setDestLocationId(id);
                        setDestLocationLabel(option?.label ?? null);
                        invalidateRequestId();
                      }}
                      fetchOptions={fetchLocationOptions(false, sourceLocationId)}
                      placeholder={t('inventory:locationTransfer.destinationPlaceholder')}
                      disabled={phase === 'submitting'}
                      ariaLabel={t('inventory:locationTransfer.destinationLabel')}
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">
                      {t('inventory:locationTransfer.reasonLabel')}
                    </label>
                    <input
                      type="text"
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      disabled={phase === 'submitting'}
                      placeholder={t('inventory:locationTransfer.reasonPlaceholder')}
                      className="w-full text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                    />
                  </div>

                  {phase === 'error' && errorKey && (
                    <p className="text-sm text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/20 rounded-lg px-3 py-2">
                      {t(errorKey)}
                    </p>
                  )}

                  <button
                    type="button"
                    onClick={handleSubmit}
                    disabled={!canSubmit}
                    className="w-full flex items-center justify-center gap-2 px-4 py-3 text-sm font-semibold rounded-xl bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50"
                  >
                    <ArrowLeftRight size={18} />
                    {phase === 'submitting' ? t('common:loading') : t('inventory:locationTransfer.confirm')}
                  </button>
                </>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
