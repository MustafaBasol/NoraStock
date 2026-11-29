/**
 * StockOutSourceSelector.tsx — EPIC-05-TRACE-UNIT-001-R6.
 *
 * The "Çıkacak fiziksel ürünler" half of the stock-movement modal. Shown
 * only when a movement REMOVES stock (Çıkış, or a Düzeltme whose new
 * quantity is below the current one) and the Pro inventory module is on.
 *
 * ── THE RULE IT ENFORCES (client half; the server is authoritative) ──────
 * A labeled physical unit must never disappear anonymously. So the operator
 * names the physical source of exactly the removed quantity:
 *
 *     Σ quantity(selected NM units) + unlabeledQuantity === requiredQuantity
 *
 * Selected units come from (a) a QR scan — resolved through the EXISTING
 * POST /inventory/scan/resolve, the same endpoint the scan workspace and the
 * keyboard-wedge/camera paths already feed, never a second scanner
 * subsystem — cross-checked against the server's own eligible list; or (b)
 * an explicit pick from that list. The unlabeled quantity is typed, bounded
 * by the UNBACKED stock the server reports (stock with no custody row). The
 * selector never guesses: when both labeled units and unlabeled stock
 * exist, nothing is pre-filled — the operator's physical action decides.
 *
 * Nothing here mutates anything. The parent sends the selection with the
 * ordinary POST /inventory/:id/transactions, whose server re-resolves every
 * id under the item lock and refuses over/under/duplicate selection.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, QrCode, ListChecks, Camera, X } from 'lucide-react';
import { inventoryCustodyService, inventoryScanService } from '../../services/api';
import ScanInput from './ScanInput';
import CameraScanner from './CameraScanner';
import type { ManualOutSourcesDto, ManualOutEligibleUnitDto, ManualStockMovementSourceSelection } from './inventoryApiTypes';
import { selectionIsComplete, OUT_SOURCES_LIST_LIMIT } from './stockOutSourceSelection';


export interface StockOutSourceSelectorProps {
  itemId: string;
  /** The quantity leaving stock, in the item's base unit (already converted by the parent). */
  requiredQuantity: number;
  mode: 'out' | 'adjustment';
  /** For 'adjustment': the numbers behind the "Mevcut / Yeni / Fark" line. */
  adjustment?: { current: number; target: number };
  value: ManualStockMovementSourceSelection;
  onChange: (next: ManualStockMovementSourceSelection) => void;
  disabled?: boolean;
  /**
   * EPIC-05-LOT-MOVEMENT-UX-001-R2 (Finding 3) — whether the item's unit
   * allows a fractional unlabeled-draw quantity. Optional, defaulting to
   * `true` (the pre-task behaviour), so every existing caller is unaffected.
   * A presentation-level courtesy only (bounds the spinner's own `step`,
   * same as every other quantity input this task touches) — the backend
   * independently re-validates the same rule on the actual movement.
   */
  allowsFractionalQuantity?: boolean;
}

const EPSILON = 1e-9;

export default function StockOutSourceSelector({
  itemId,
  requiredQuantity,
  mode,
  adjustment,
  value,
  onChange,
  disabled = false,
  allowsFractionalQuantity = true,
}: StockOutSourceSelectorProps) {
  const { t } = useTranslation(['inventory', 'common']);
  const [sources, setSources] = useState<ManualOutSourcesDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [surface, setSurface] = useState<'scan' | 'pick'>('scan');
  const [cameraOn, setCameraOn] = useState(false);
  const [scanMessage, setScanMessage] = useState('');
  const [unlabeledInput, setUnlabeledInput] = useState(value.unlabeledQuantity > 0 ? String(value.unlabeledQuantity) : '');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError('');
    inventoryCustodyService
      .getOutSources(itemId)
      .then((res) => {
        if (cancelled) return;
        setSources(res.data as ManualOutSourcesDto);
      })
      .catch(() => {
        if (!cancelled) setLoadError(t('inventory:transaction.source.loadFailed'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [itemId, t]);

  // The ONE case with nothing to decide: a QUANTITY item with no labeled unit
  // at all has exactly one physical source (the anonymous shelf), so the
  // whole quantity is unlabeled — the pre-R6 behaviour, stated explicitly in
  // the request instead of inferred by the server. When labeled units exist
  // NOTHING is pre-filled: the operator's physical action decides.
  //
  // EPIC-05-INV-QUANTITY-GHOST-PACKAGE-001 — `sources.units.length === 0`
  // ("no labeled unit") is NOT the same fact as "the anonymous shelf can
  // cover the whole exit". A purchase receipt that has not been split into
  // per-unit labels yet still leaves ZERO rows in `sources.units` (it is an
  // AGGREGATE/"koli" custody row, counted in `sources.aggregateQuantity`,
  // not a physical identity), so this effect used to auto-fill the FULL
  // `requiredQuantity` into unlabeledQuantity even when the item's true
  // unbacked (never-received-as-a-parcel) remainder was smaller — e.g.
  // currentStock 20 = 10 unbacked + 10 still sitting in an unlabeled carton,
  // exit 16 silently offered "16 from unlabeled stock" with only 10 actually
  // free. Only pre-fill when the unbacked remainder alone truly covers the
  // exit; otherwise leave the field for the operator (bounded by
  // handleUnlabeledChange's own clamp to unlabeledCapacity below), so the
  // selector correctly reports "incomplete" instead of a false "complete".
  useEffect(() => {
    if (!sources || sources.trackingType !== 'QUANTITY' || sources.units.length > 0) return;
    if (requiredQuantity > sources.unbackedQuantity) return;
    if (value.custodyRecordIds.length === 0 && !selectionIsComplete(0, value.unlabeledQuantity, requiredQuantity)) {
      setUnlabeledInput(String(requiredQuantity));
      onChange({ custodyRecordIds: [], unlabeledQuantity: requiredQuantity, unlabeledBatchId: null, selectedPhysicalQuantity: 0 });
    }
  }, [sources, requiredQuantity, value.custodyRecordIds.length, value.unlabeledQuantity, onChange]);

  const unitsById = useMemo(() => {
    const map = new Map<string, ManualOutEligibleUnitDto>();
    for (const unit of sources?.units ?? []) map.set(unit.custodyRecordId, unit);
    return map;
  }, [sources]);

  const selectedUnits = useMemo(
    () => value.custodyRecordIds.map((id) => unitsById.get(id)).filter((u): u is ManualOutEligibleUnitDto => Boolean(u)),
    [value.custodyRecordIds, unitsById],
  );
  const selectedQuantity = selectedUnits.reduce((sum, u) => sum + u.quantity, 0);
  const complete = selectionIsComplete(selectedQuantity, value.unlabeledQuantity, requiredQuantity);

  // Once the exact required selection is reached (typically the moment a
  // scan completes it), the camera has nothing further to do — close it so
  // the stream doesn't sit running in the background. A stale `cameraOn`
  // from before completion is harmless (setState to the same value bails).
  useEffect(() => {
    if (complete) setCameraOn(false);
  }, [complete]);

  const isTracked = sources ? sources.trackingType !== 'QUANTITY' : false;
  // EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 9) — SERIALIZED is NOT LOT.
  // `isTracked` used to gate the whole "unlabeled draw from an eligible lot"
  // block for BOTH, but that concept (an anonymous, unlabeled remainder you
  // can draw from a named lot without identifying the exact physical unit)
  // does not exist for SERIALIZED: every serialized batch has quantity=1 and
  // is either fully picked via `sources.units` or not eligible at all, so its
  // `unbackedQuantity` is always 0 by construction — the old code rendered a
  // permanent, spurious "no eligible lot" warning for every SERIALIZED
  // stock-out regardless of whether the operator had already picked the
  // exact required units. `isLot`/`isSerialized` below replace every place
  // that block used to branch on the broader `isTracked`.
  const isLot = sources?.trackingType === 'LOT';
  const isSerialized = sources?.trackingType === 'SERIALIZED';
  const selectedBatchIds = new Set(selectedUnits.map((u) => u.batchId));
  const unlabeledCapacity = !sources || isSerialized
    ? 0
    : !isTracked
    ? sources.unbackedQuantity
    : (sources.batches.find((b) => b.batchId === value.unlabeledBatchId)?.unbackedQuantity ?? 0);

  const emit = useCallback(
    (next: Omit<ManualStockMovementSourceSelection, 'selectedPhysicalQuantity'>) => {
      const quantity = next.custodyRecordIds.reduce((sum, id) => sum + (unitsById.get(id)?.quantity ?? 0), 0);
      onChange({ ...next, selectedPhysicalQuantity: quantity });
    },
    [unitsById, onChange],
  );

  // EPIC-05-LOT-MOVEMENT-UX-001-R2 (Finding 2) — the unlabeled-draw LOT(s)
  // eligible for THIS item RIGHT NOW: the server's own out-sources read
  // (already clinic/tenant/status/quantity filtered — see custodyService.ts's
  // readManualOutSources) narrowed by whatever labeled units are already
  // picked, exactly like the dropdown's own option list below — picking a
  // unit off lot A already narrows the unlabeled draw to lot A (a mixed
  // unlabeled-from-lot-B would be refused server-side as MIXED_BATCHES), so
  // eligibility recomputes as that selection changes (C8).
  const eligibleBatches = useMemo(
    () => sources?.batches.filter((b) => b.unbackedQuantity > 0 && (selectedBatchIds.size === 0 || selectedBatchIds.has(b.batchId))) ?? [],
    [sources, selectedBatchIds],
  );

  // CASE B — exactly one eligible source: bind it automatically rather than
  // forcing the operator to open a dropdown with a single row. The exact
  // canonical batchId is still what gets submitted (rendered read-only below,
  // never a synthetic/blank choice), and the server independently
  // revalidates it under the item lock regardless — this is a UX default,
  // never an authority. Guarded so it only fires ONCE per distinct eligible
  // set: re-running on every render would fight an operator who explicitly
  // clears the field (not offered today, but keeps this effect inert once
  // its own write lands).
  useEffect(() => {
    if (!isLot || eligibleBatches.length !== 1) return;
    const onlyBatchId = eligibleBatches[0].batchId;
    if (value.unlabeledBatchId !== onlyBatchId) {
      emit({ ...value, unlabeledBatchId: onlyBatchId });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLot, eligibleBatches.length, eligibleBatches[0]?.batchId]);

  const addUnit = useCallback(
    (unit: ManualOutEligibleUnitDto) => {
      if (value.custodyRecordIds.includes(unit.custodyRecordId)) {
        setScanMessage(t('inventory:transaction.source.scanErrors.duplicate'));
        return;
      }
      if (selectedQuantity + value.unlabeledQuantity + unit.quantity > requiredQuantity + EPSILON) {
        setScanMessage(t('inventory:transaction.source.scanErrors.tooMany'));
        return;
      }
      setScanMessage('');
      emit({ ...value, custodyRecordIds: [...value.custodyRecordIds, unit.custodyRecordId] });
    },
    [value, emit, selectedQuantity, requiredQuantity, t],
  );

  const removeUnit = (id: string) => {
    emit({ ...value, custodyRecordIds: value.custodyRecordIds.filter((x) => x !== id) });
  };

  // A scan goes through the EXISTING resolver (clinic-scoped server-side), and
  // the resolved custodyRecordId must ALSO be in the server's eligible list
  // for this item — a code from another clinic resolves to nothing, a unit of
  // another product or one held by a practitioner is not in the list.
  const handleScan = useCallback(
    async (code: string) => {
      if (disabled) return;
      try {
        const res = await inventoryScanService.resolve(code);
        const match = res.data as { kind: string; custodyRecordId?: string | null };
        if (match.kind !== 'custody_qr' || !match.custodyRecordId) {
          setScanMessage(t('inventory:transaction.source.scanErrors.notFound'));
          return;
        }
        const unit = unitsById.get(match.custodyRecordId);
        if (!unit) {
          setScanMessage(t('inventory:transaction.source.scanErrors.notEligible'));
          return;
        }
        addUnit(unit);
      } catch {
        setScanMessage(t('inventory:transaction.source.scanErrors.notFound'));
      }
    },
    [disabled, unitsById, addUnit, t],
  );

  // Bounded to the server-reported unbacked capacity so the Save gate can
  // never report "complete" for a quantity the server would refuse with
  // INVENTORY_OUT_UNLABELED_INSUFFICIENT; the clamp is reflected back into
  // the input. The server re-derives the ceiling under the item lock anyway.
  const handleUnlabeledChange = (raw: string) => {
    const parsed = raw.trim() === '' ? 0 : Number(raw);
    const bounded = Number.isFinite(parsed) && parsed >= 0 ? Math.min(parsed, unlabeledCapacity) : 0;
    setUnlabeledInput(raw.trim() === '' ? '' : bounded === parsed ? raw : String(bounded));
    emit({ ...value, unlabeledQuantity: bounded });
  };

  // Changing the lot changes the ceiling: re-clamp what is already typed.
  const handleUnlabeledBatchChange = (batchId: string | null) => {
    const nextCapacity = sources?.batches.find((b) => b.batchId === batchId)?.unbackedQuantity ?? 0;
    const bounded = Math.min(value.unlabeledQuantity, nextCapacity);
    if (bounded !== value.unlabeledQuantity) setUnlabeledInput(bounded > 0 ? String(bounded) : '');
    emit({ ...value, unlabeledBatchId: batchId, unlabeledQuantity: bounded });
  };

  const title = mode === 'adjustment' ? t('inventory:transaction.source.adjustmentTitle') : t('inventory:transaction.source.title');

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400" data-testid="stock-out-source-loading">
        <Loader2 size={14} className="animate-spin" /> {t('inventory:transaction.source.loading')}
      </div>
    );
  }
  if (loadError || !sources) {
    return <p className="text-sm text-red-600" data-testid="stock-out-source-error">{loadError || t('inventory:transaction.source.loadFailed')}</p>;
  }

  const hasLabeled = sources.units.length > 0;
  // EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 9) — SERIALIZED-specific
  // insufficiency: there is no unlabeled/lot fallback to fall back on, so if
  // even picking every still-eligible physical unit could not reach
  // requiredQuantity, say so explicitly instead of leaving the operator with
  // only the generic "incomplete" status line and no explanation why.
  const remainingEligibleSerializedCount = sources.units.filter((u) => !value.custodyRecordIds.includes(u.custodyRecordId)).length;
  const serializedInsufficient = isSerialized && selectedQuantity + remainingEligibleSerializedCount < requiredQuantity;

  return (
    <div className="space-y-3 rounded-lg border border-gray-200 dark:border-gray-700 p-3" data-testid="stock-out-source-selector">
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium text-gray-800 dark:text-gray-100">{title}</span>
        <span
          className={`text-xs font-semibold ${complete ? 'text-green-600 dark:text-green-400' : 'text-amber-600 dark:text-amber-400'}`}
          data-testid="stock-out-source-count"
        >
          {t('inventory:transaction.source.selected', { selected: selectedQuantity + value.unlabeledQuantity, required: requiredQuantity })}
        </span>
      </div>

      {mode === 'adjustment' && adjustment && (
        <p className="text-xs text-gray-600 dark:text-gray-300">
          {t('inventory:transaction.source.summary', {
            current: adjustment.current,
            target: adjustment.target,
            delta: `-${requiredQuantity}`,
          })}
        </p>
      )}

      <div className="text-xs text-gray-600 dark:text-gray-300 space-y-0.5">
        <p>{t('inventory:transaction.source.labeledCount', { count: sources.units.length })}</p>
        {!isTracked && <p>{t('inventory:transaction.source.unlabeledAvailable', { count: sources.unbackedQuantity })}</p>}
        {sources.aggregateQuantity > 0 && (
          <p className="text-amber-700 dark:text-amber-300">
            {t('inventory:transaction.source.aggregateNotice', { count: sources.aggregateQuantity })}
          </p>
        )}
        {/*
          EPIC-05-INV-QUANTITY-GHOST-PACKAGE-001 — for a QUANTITY item this
          copy promises "the entire quantity will be deducted from unlabeled
          stock"; that is only true when the unbacked remainder alone covers
          requiredQuantity (mirrors the pre-fill effect's own guard above).
          Unaffected for LOT/SERIALIZED, whose unlabeled draw is a named-batch
          concept this message never described.
        */}
        {!hasLabeled && (isTracked || requiredQuantity <= sources.unbackedQuantity) && (
          <p>{t('inventory:transaction.source.noLabeled')}</p>
        )}
      </div>

      {hasLabeled && (
        <>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => {
                // "QR Okut" reads as an immediate scan action, not a passive
                // surface toggle — it must open the camera itself, not just
                // switch to a surface that already defaulted to 'scan' (see
                // EPIC-05-TRACE-UNIT-001-R6-R1: production found this click
                // did nothing when the surface was already 'scan').
                setSurface('scan');
                setCameraOn(true);
              }}
              className={`flex-1 inline-flex items-center justify-center gap-1 py-1.5 text-xs rounded-lg border ${
                surface === 'scan' ? 'bg-blue-600 text-white border-blue-600' : 'border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300'
              }`}
              data-testid="stock-out-source-scan"
            >
              <QrCode size={14} /> {t('inventory:transaction.source.scan')}
            </button>
            <button
              type="button"
              onClick={() => setSurface('pick')}
              className={`flex-1 inline-flex items-center justify-center gap-1 py-1.5 text-xs rounded-lg border ${
                surface === 'pick' ? 'bg-blue-600 text-white border-blue-600' : 'border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300'
              }`}
              data-testid="stock-out-source-pick"
            >
              <ListChecks size={14} /> {t('inventory:transaction.source.pick')}
            </button>
          </div>

          {surface === 'scan' && (
            <div className="space-y-2">
              <ScanInput onScan={(code) => void handleScan(code)} disabled={disabled} autoFocus={false} />
              <button
                type="button"
                onClick={() => setCameraOn((v) => !v)}
                className="inline-flex items-center gap-1 text-xs text-blue-600 dark:text-blue-400"
              >
                <Camera size={14} /> {cameraOn ? t('inventory:transaction.source.closeCamera') : t('inventory:transaction.source.camera')}
              </button>
              {cameraOn && <CameraScanner onScan={(code) => void handleScan(code)} active={cameraOn} mode="batch" locked={false} />}
            </div>
          )}

          {surface === 'pick' && (
            <ul className="max-h-40 overflow-y-auto divide-y divide-gray-100 dark:divide-gray-700 text-xs" data-testid="stock-out-source-list">
              {sources.units.filter((u) => !value.custodyRecordIds.includes(u.custodyRecordId)).length === 0 && (
                <li className="py-1 text-gray-500">{t('inventory:transaction.source.listEmpty')}</li>
              )}
              {sources.units
                .filter((u) => !value.custodyRecordIds.includes(u.custodyRecordId))
                .map((unit) => (
                  <li key={unit.custodyRecordId} className="flex items-center justify-between py-1">
                    <span className="font-mono truncate">
                      {unit.qrCode}
                      {unit.quantity !== 1 && <span className="ml-1 text-gray-500">× {unit.quantity}</span>}
                      {unit.lotNo || unit.serialNo ? (
                        <span className="ml-2 text-gray-500">{t('inventory:transaction.source.unitBatch', { lot: unit.serialNo ?? unit.lotNo })}</span>
                      ) : null}
                    </span>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => addUnit(unit)}
                      className="ml-2 px-2 py-0.5 rounded border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700"
                    >
                      +
                    </button>
                  </li>
                ))}
              {sources.units.length >= OUT_SOURCES_LIST_LIMIT && (
                <li className="py-1 text-amber-600">{t('inventory:transaction.source.listCapped', { limit: OUT_SOURCES_LIST_LIMIT })}</li>
              )}
            </ul>
          )}

          {scanMessage && <p className="text-xs text-red-600" data-testid="stock-out-source-scan-message">{scanMessage}</p>}

          {selectedUnits.length > 0 && (
            <ul className="space-y-1 text-xs" data-testid="stock-out-source-selected">
              {selectedUnits.map((unit) => (
                <li key={unit.custodyRecordId} className="flex items-center justify-between rounded bg-gray-50 dark:bg-gray-700/50 px-2 py-1">
                  <span className="font-mono truncate">
                    {unit.qrCode}
                    {unit.quantity !== 1 && <span className="ml-1 text-gray-500">× {unit.quantity}</span>}
                  </span>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => removeUnit(unit.custodyRecordId)}
                    className="ml-2 text-gray-400 hover:text-red-600"
                    title={t('inventory:transaction.source.remove')}
                  >
                    <X size={12} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {/*
        EPIC-05-LOT-MOVEMENT-UX-001-R2 (Finding 2, CASE A) — a LOT item with
        NO eligible unlabeled source at all (every lot is quarantined,
        recalled, exhausted, or simply has none left) gets a clear, explicit
        refusal here instead of silently offering an empty dropdown next to
        an "incomplete" status the operator has no way to resolve.
        EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 9) — this is LOT-only.
        SERIALIZED never has an "unlabeled lot" concept at all (every
        serialized batch has quantity=1 and is always fully backed by its own
        custody record, so `eligibleBatches` is unconditionally empty for
        SERIALIZED) — showing this warning there was a permanent false
        positive even when the operator had already picked the exact required
        physical units. See serializedInsufficient below for the SERIALIZED-
        specific equivalent.
      */}
      {isLot && eligibleBatches.length === 0 && (
        <p className="text-xs text-red-600" data-testid="stock-out-source-no-eligible-batch">
          {t('inventory:transaction.source.noEligibleBatch')}
        </p>
      )}

      {isSerialized && serializedInsufficient && (
        <p className="text-xs text-red-600" data-testid="stock-out-source-serialized-insufficient">
          {t('inventory:transaction.source.serializedInsufficient', { required: requiredQuantity })}
        </p>
      )}

      {(!isTracked ? sources.unbackedQuantity > 0 : isLot && eligibleBatches.length > 0) && (
        <div className="space-y-1">
          {isLot && (
            <div>
              <label className="block text-xs text-gray-600 dark:text-gray-300 mb-0.5">{t('inventory:transaction.source.batchLabel')}</label>
              {/*
                CASE B — exactly one eligible source: shown read-only rather
                than as an open dropdown with a single row the operator must
                still click through. The auto-selected batchId (see the effect
                above) is exactly what gets submitted; the backend re-resolves
                and revalidates it under the item lock regardless.
              */}
              {eligibleBatches.length === 1 ? (
                <p
                  className="w-full border border-gray-200 dark:border-gray-600 rounded-lg px-2 py-1 text-xs bg-gray-50 dark:bg-gray-700/50 text-gray-700 dark:text-gray-200"
                  data-testid="stock-out-source-batch-auto"
                >
                  {t('inventory:transaction.source.batchAutoSelected', {
                    lot: eligibleBatches[0].serialNo ?? eligibleBatches[0].lotNo ?? eligibleBatches[0].batchId,
                  })}
                </p>
              ) : (
                <select
                  value={value.unlabeledBatchId ?? ''}
                  disabled={disabled}
                  onChange={(e) => handleUnlabeledBatchChange(e.target.value || null)}
                  className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1 text-xs bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                  data-testid="stock-out-source-batch"
                >
                  <option value="">{t('inventory:transaction.source.batchPlaceholder')}</option>
                  {eligibleBatches.map((b) => (
                    <option key={b.batchId} value={b.batchId}>
                      {t('inventory:transaction.source.batchOption', { lot: b.serialNo ?? b.lotNo ?? b.batchId, count: b.unbackedQuantity })}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}
          <label className="block text-xs text-gray-600 dark:text-gray-300 mb-0.5">{t('inventory:transaction.source.unlabeledLabel')}</label>
          <input
            type="number"
            min={0}
            max={unlabeledCapacity}
            step={allowsFractionalQuantity ? '0.01' : '1'}
            value={unlabeledInput}
            disabled={disabled}
            onChange={(e) => handleUnlabeledChange(e.target.value)}
            className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1 text-xs bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
            data-testid="stock-out-source-unlabeled"
          />
        </div>
      )}

      <p className={`text-xs ${complete ? 'text-green-600 dark:text-green-400' : 'text-amber-600 dark:text-amber-400'}`} data-testid="stock-out-source-status">
        {complete ? t('inventory:transaction.source.complete') : t('inventory:transaction.source.incomplete', { required: requiredQuantity })}
      </p>
    </div>
  );
}
