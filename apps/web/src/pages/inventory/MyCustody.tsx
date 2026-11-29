/**
 * MyCustody.tsx — US-05.5 "what is assigned to ME": the practitioner's and
 * courier's home screen. GET /api/inventory/custody/mine, then accept a
 * pending handover, consume (optionally referencing an external
 * record), or return. Errors are shown in plain language via
 * custodyErrorMessageKey, never a raw status code.
 *
 * Wired against the real backend (server/src/routes/inventoryCustody.ts +
 * services/inventory/custodyService.ts): /custody/mine returns a raw ARRAY;
 * a pending handover is `pendingAcceptanceForUserId === me`; every mutation
 * is a batch call (`custodyRecordIds: string[]`, even for one id) that
 * responds `{ results: [...] }` with a per-parcel ok/code/message.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PackageCheck, RefreshCcw, CheckCircle2, Undo2, Syringe, X, Sparkles } from 'lucide-react';
import { inventoryCustodyService, inventoryBatchService } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { useClinic } from '../../context/ClinicContext';
import ModuleNotEntitled, { isModuleNotEntitledError } from '../../components/inventory/ModuleNotEntitled';
import { custodyErrorMessageKey, custodyLocationLabelKey, custodyLocationTone, parseCustodyQuantityInput } from '../../components/inventory/custodyLabels';
import type { CustodyRecordDto, CustodyMutationResult, FefoRecommendationDto } from '../../components/inventory/inventoryApiTypes';
import { ConsumeExternalRefFields } from '../../components/inventory/ConsumeLinkageFields';
import { EMPTY_CONSUME_LINKAGE, consumeLinkageBody, externalRefIncomplete, type ConsumeLinkageState } from '../../components/inventory/consumeLinkage';
import { useClinicPreferences } from '../../context/ClinicPreferencesContext';
import { getLocalizedErrorMessage } from '../../utils/errors';

const TONE_CLASSES: Record<string, string> = {
  neutral: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-200',
  info: 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200',
  success: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200',
  warning: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  danger: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
};

/** Extracts the single result out of a `{ results: [...] }` batch response for a one-id call. */
function firstResult(results: CustodyMutationResult[]): CustodyMutationResult | undefined {
  return results[0];
}

function ConsumeModal({
  record,
  onClose,
  onSubmit,
}: {
  record: CustodyRecordDto;
  onClose: () => void;
  onSubmit: (data: {
    custodyRecordIds: string[];
    externalRefType?: string | null;
    externalRefId?: string | null;
    externalGroupRef?: string | null;
    reason?: string | null;
    quantities?: Record<string, number>;
  }) => Promise<void>;
}) {
  const { t } = useTranslation(['inventory', 'common']);
  // Optional free-text external reference (what the stock was consumed for).
  const [linkage, setLinkage] = useState<ConsumeLinkageState>(EMPTY_CONSUME_LINKAGE);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [reason, setReason] = useState('');
  // EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 2) — the doctor could not
  // previously choose how many units to consume; this always consumed the
  // record's FULL held quantity. SERIALIZED never shows this (one physical
  // unit is always exactly quantity 1, mirrors the same isSplittable
  // convention already used by CustodyTransferModal/WarehouseCustodyMine).
  const isSplittable = record.item.trackingType !== 'SERIALIZED';
  const [quantity, setQuantity] = useState(() => (record.quantity ? String(record.quantity) : ''));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const quantityInvalid = isSplittable && parseCustodyQuantityInput(quantity, record.quantity).kind === 'invalid';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (externalRefIncomplete(linkage)) return setError(t('inventory:custody.consume.errors.externalRefTypeRequired'));
    const parsedQuantity = isSplittable ? parseCustodyQuantityInput(quantity, record.quantity) : { kind: 'blank' as const };
    if (parsedQuantity.kind === 'invalid') return;
    const quantities = parsedQuantity.kind === 'valid' && parsedQuantity.value < record.quantity ? { [record.id]: parsedQuantity.value } : undefined;
    setSaving(true);
    setError('');
    try {
      await onSubmit({
        custodyRecordIds: [record.id],
        ...consumeLinkageBody(linkage),
        reason: reason || null,
        quantities,
      });
      onClose();
    } catch (err: any) {
      if (isModuleNotEntitledError(err)) {
        setError(t('inventory:errors.moduleNotEntitled'));
      } else {
        setError(t(custodyErrorMessageKey(err?.response?.data?.code)));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4">
      <div className="bg-white dark:bg-gray-800 rounded-xl shadow-xl w-full max-w-md p-6 max-h-[90vh] overflow-y-auto">
        <div className="flex justify-between items-center mb-4">
          <h2 className="text-base font-semibold text-gray-900 dark:text-white">
            {t('inventory:custody.consume.title', { item: record.item.name })}
          </h2>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"><X size={18} /></button>
        </div>

        {error && <p className="text-red-600 text-sm mb-3">{error}</p>}

        <form onSubmit={handleSubmit} className="space-y-4">
          {isSplittable ? (
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                {t('inventory:custody.consume.fields.quantity', { max: record.quantity })}
              </label>
              <input
                type="number"
                min={1}
                max={record.quantity}
                step="any"
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
                aria-invalid={quantityInvalid}
                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              />
              {quantityInvalid && (
                <p className="text-xs text-red-600 dark:text-red-400 mt-1">
                  {t('inventory:custody.transferModal.quantityInvalid', { max: record.quantity })}
                </p>
              )}
            </div>
          ) : (
            <p className="text-sm text-gray-500 dark:text-gray-400">
              {t('inventory:transaction.fields.quantity')}: <span className="font-semibold text-gray-900 dark:text-white">{record.quantity}</span>
            </p>
          )}

          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            className="text-xs font-medium text-blue-600 dark:text-blue-400"
          >
            {showAdvanced ? t('inventory:custody.consume.hideAdvanced') : t('inventory:custody.consume.showAdvanced')}
          </button>

          {showAdvanced && (
            <ConsumeExternalRefFields value={linkage} onChange={setLinkage} disabled={saving} />
          )}

          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('inventory:itemForm.fields.notes')}</label>
            <input type="text" value={reason} onChange={(e) => setReason(e.target.value)} className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white" placeholder={t('inventory:optional')} />
          </div>

          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={onClose} className="px-4 py-2 text-sm rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700">
              {t('common:cancel')}
            </button>
            <button type="submit" disabled={saving || quantityInvalid} className="px-4 py-2 text-sm rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50">
              {saving ? t('common:saving') : t('inventory:custody.consume.submit')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default function MyCustody() {
  const { t } = useTranslation(['inventory', 'common']);
  const { user } = useAuth();
  const { formatDate, formatCalendarDate } = useClinicPreferences();
  const { selectedClinicId } = useClinic();
  const [records, setRecords] = useState<CustodyRecordDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rowError, setRowError] = useState<Record<string, string>>({});
  const [busyRow, setBusyRow] = useState<string | null>(null);
  const [consumeRecord, setConsumeRecord] = useState<CustodyRecordDto | null>(null);
  /** US-05.1-FEFO-R1 — FEFO recommendation per itemId, fetched for whatever
   * LOT/SERIALIZED items are currently held. A missing/failed entry simply
   * shows no badge — this is advisory, never blocking. */
  const [recommendations, setRecommendations] = useState<Record<string, FefoRecommendationDto | null>>({});

  // EPIC-05-UX-MOBILE-CLINIC-001-R2: `load` did not depend on
  // `selectedClinicId`, so this list kept showing the previous clinic's held
  // custody after a switch via the global ClinicSwitcher until a full
  // browser refresh — the axios interceptor already scopes `getMine()` to
  // the currently selected clinic (or every accessible clinic under "Tüm
  // Klinikler"), so nothing but a re-run of this fetch was missing.
  // `requestEpochRef` guards against a slower clinic-A response landing
  // after a faster clinic-B one already rendered.
  const requestEpochRef = useRef(0);
  const load = useCallback(async () => {
    const epoch = ++requestEpochRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await inventoryCustodyService.getMine();
      if (epoch !== requestEpochRef.current) return;
      const fetched: CustodyRecordDto[] = Array.isArray(res.data) ? res.data : res.data?.records ?? [];
      setRecords(fetched);

      const trackedItemIds = Array.from(
        new Set(
          fetched
            .filter((r) => r.item.trackingType !== 'QUANTITY' && r.batch)
            .map((r) => r.itemId),
        ),
      );
      const entries = await Promise.all(
        trackedItemIds.map(async (itemId) => {
          try {
            const rec = await inventoryBatchService.getFefoRecommendation(itemId);
            return [itemId, rec.data?.recommendation ?? null] as const;
          } catch {
            // Advisory only (e.g. a courier role without inventory.read) —
            // never let a recommendation lookup block the custody list.
            return [itemId, null] as const;
          }
        }),
      );
      if (epoch !== requestEpochRef.current) return;
      setRecommendations(Object.fromEntries(entries));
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
  }, [t, selectedClinicId]);

  useEffect(() => {
    load();
  }, [load]);

  const runAction = async (recordId: string, fn: () => Promise<{ data: { results: CustodyMutationResult[] } }>) => {
    setBusyRow(recordId);
    setRowError((prev) => ({ ...prev, [recordId]: '' }));
    try {
      const res = await fn();
      const result = firstResult(res.data.results);
      if (result && !result.ok) {
        setRowError((prev) => ({ ...prev, [recordId]: t(custodyErrorMessageKey(result.code)) }));
        return;
      }
      await load();
    } catch (err: any) {
      if (isModuleNotEntitledError(err)) {
        setModuleDisabled(true);
      } else {
        setRowError((prev) => ({ ...prev, [recordId]: t(custodyErrorMessageKey(err?.response?.data?.code)) }));
      }
    } finally {
      setBusyRow(null);
    }
  };

  if (moduleDisabled) return <ModuleNotEntitled />;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 bg-blue-100 dark:bg-blue-900 rounded-xl flex items-center justify-center">
            <PackageCheck size={20} className="text-blue-600 dark:text-blue-400" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-gray-900 dark:text-white">{t('inventory:custody.mineTitle')}</h1>
            <p className="text-sm text-gray-500 dark:text-gray-400">{t('inventory:custody.mineSubtitle')}</p>
          </div>
        </div>
        <button onClick={load} title={t('common:refresh')} className="p-2 rounded-lg text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700">
          <RefreshCcw size={18} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>

      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}

      {loading ? (
        <div className="text-center py-12 text-gray-500 dark:text-gray-400">{t('common:loading')}</div>
      ) : records.length === 0 ? (
        <div className="card p-6 text-center text-gray-500 dark:text-gray-400">
          <PackageCheck size={36} className="mx-auto mb-3 opacity-40" />
          <p>{t('inventory:custody.mineEmpty')}</p>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {records.map((r) => {
            const pendingAcceptance = Boolean(user?.id) && r.pendingAcceptanceForUserId === user!.id;
            // US-05.1-FEFO-R1 — recommendation only, never forced: the user
            // can still consume ANY of their held records, this just flags
            // which one FEFO says to use next.
            const recommendation = recommendations[r.itemId];
            const isRecommended = Boolean(r.batch && recommendation && recommendation.batchId === r.batch.id);
            return (
              <div key={r.id} className="card p-4 space-y-3">
                <div className="flex items-start justify-between">
                  <div className="min-w-0">
                    <p className="font-semibold text-gray-900 dark:text-white text-sm truncate">{r.item.name}</p>
                    <p className="text-xs text-gray-400">{r.batch?.lotNo || r.batch?.serialNo || `${r.quantity} ${t('inventory:custody.fields.units')}`}</p>
                    {isRecommended && recommendation && (
                      <p className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                        <Sparkles size={12} />
                        {t('inventory:custody.fefo.recommended', {
                          lot: recommendation.lotNo || recommendation.serialNo || '—',
                          expiry: recommendation.expiryDate ? formatCalendarDate(recommendation.expiryDate) : t('inventory:custody.fefo.noExpiry'),
                        })}
                      </p>
                    )}
                  </div>
                  <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium shrink-0 ${TONE_CLASSES[custodyLocationTone(r.location)]}`}>
                    {t(custodyLocationLabelKey(r.location))}
                  </span>
                </div>

                {rowError[r.id] && <p className="text-xs text-red-600 dark:text-red-400">{rowError[r.id]}</p>}

                <div className="flex flex-wrap gap-2">
                  {pendingAcceptance && (
                    <button
                      disabled={busyRow === r.id}
                      onClick={() => runAction(r.id, () => inventoryCustodyService.acceptHandover([r.id]))}
                      className="flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg bg-green-600 text-white hover:bg-green-700 disabled:opacity-50"
                    >
                      <CheckCircle2 size={14} /> {t('inventory:custody.actions.accept')}
                    </button>
                  )}
                  {!pendingAcceptance && (
                    <>
                      <button
                        disabled={busyRow === r.id}
                        onClick={() => setConsumeRecord(r)}
                        className="flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
                      >
                        <Syringe size={14} /> {t('inventory:custody.actions.consume')}
                      </button>
                      <button
                        disabled={busyRow === r.id}
                        onClick={() => runAction(r.id, () => inventoryCustodyService.initiateReturn({ custodyRecordIds: [r.id] }))}
                        className="flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50"
                      >
                        <Undo2 size={14} /> {t('inventory:custody.actions.return')}
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {consumeRecord && (
        <ConsumeModal
          record={consumeRecord}
          onClose={() => setConsumeRecord(null)}
          onSubmit={async (data) => {
            const res = await inventoryCustodyService.consume(data);
            const result = firstResult(res.data.results);
            if (result && !result.ok) {
              throw { response: { data: { code: result.code } } };
            }
            await load();
          }}
        />
      )}
    </div>
  );
}
