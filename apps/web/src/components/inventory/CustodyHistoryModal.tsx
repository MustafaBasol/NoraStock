/**
 * CustodyHistoryModal.tsx — EPIC-05-UX-CONV-001D. The custody chain of ONE
 * parcel, rendered from the canonical, already-existing endpoint
 * GET /api/inventory/custody/:id (inventoryCustodyService.getOne).
 *
 * There is no client-side filtering here, deliberately. WHICH events the
 * caller may read is decided entirely server-side by their clinic-effective
 * role (server/src/services/inventory/custodyHistoryVisibility.ts): a DENTIST
 * or ASSISTANT is served only the legs they took part in, warehouse and
 * management roles get the whole chain, and patient identity is never even
 * SELECTED for a role without patient linkage. This component renders what it
 * is given; it must never try to re-derive or widen that decision, and an
 * empty list is a legitimate answer rather than an error.
 *
 * No new custody state and no mutation happens here — it is a read surface
 * over the append-only InventoryCustodyEvent history.
 */

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X, Loader2, History, ShieldAlert } from 'lucide-react';
import { inventoryCustodyService } from '../../services/api';
import { useClinicPreferences } from '../../context/ClinicPreferencesContext';
import {
  custodyEventLabelKey,
  custodyEventTone,
  custodyParticipantName,
  custodyHistoryEmptyKey,
  isOverrideEvent,
} from './custodyEventLabels';
import { custodyLocationLabelKey, type CustodyLocation } from './custodyLabels';
import type { CustodyDetailDto } from './inventoryApiTypes';
import { getLocalizedErrorMessage } from '../../utils/errors';

const TONE_CLASSES: Record<string, string> = {
  neutral: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-200',
  info: 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200',
  success: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200',
  warning: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  danger: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
};

export default function CustodyHistoryModal({
  custodyRecordId,
  onClose,
}: {
  custodyRecordId: string;
  onClose: () => void;
}) {
  const { t } = useTranslation(['inventory', 'common']);
  const { formatDate, formatTime } = useClinicPreferences();
  const [detail, setDetail] = useState<CustodyDetailDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await inventoryCustodyService.getOne(custodyRecordId);
      setDetail(res.data);
    } catch (err: any) {
      // A 404 here is the deliberate fail-closed answer for an id the caller
      // may not read (including one from another clinic) — it is shown as
      // "not found", never as a distinguishable "forbidden", so the dialog
      // cannot be used to probe which record ids exist.
      setError(
        err?.response?.status === 404
          ? t('inventory:custodyHistory.errors.notFound')
          : getLocalizedErrorMessage(err, t('inventory:custodyHistory.errors.generic')),
      );
    } finally {
      setLoading(false);
    }
  }, [custodyRecordId, t]);

  useEffect(() => {
    load();
  }, [load]);

  const record = detail?.record;
  const events = detail?.events ?? [];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true">
      <div className="w-full max-w-2xl max-h-[85vh] overflow-y-auto rounded-xl bg-white dark:bg-gray-800 shadow-xl">
        <div className="flex items-center justify-between border-b border-gray-200 dark:border-gray-700 px-5 py-4">
          <div className="flex items-center gap-2">
            <History size={18} className="text-indigo-600 dark:text-indigo-400" />
            <h2 className="text-base font-semibold text-gray-900 dark:text-white">
              {t('inventory:custodyHistory.title')}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common:close')}
            className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
          >
            <X size={20} />
          </button>
        </div>

        <div className="px-5 py-4">
          {loading && (
            <div className="flex items-center justify-center py-12 text-gray-400">
              <Loader2 className="animate-spin" size={24} />
            </div>
          )}

          {!loading && error && (
            <div className="rounded-lg bg-red-50 dark:bg-red-900/30 px-4 py-3 text-sm text-red-700 dark:text-red-300">
              {error}
            </div>
          )}

          {!loading && !error && record && (
            <>
              <div className="mb-4 rounded-lg bg-gray-50 dark:bg-gray-700/40 px-4 py-3">
                <div className="text-sm font-medium text-gray-900 dark:text-white">{record.item?.name}</div>
                <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500 dark:text-gray-400">
                  {record.batch?.lotNo && <span>{t('inventory:custodyHistory.lot', { value: record.batch.lotNo })}</span>}
                  {record.batch?.serialNo && <span>{t('inventory:custodyHistory.serial', { value: record.batch.serialNo })}</span>}
                  <span>{t('inventory:custodyHistory.qrCode', { value: record.qrCode })}</span>
                  <span>{t(custodyLocationLabelKey(record.location as CustodyLocation))}</span>
                </div>
              </div>

              {events.length === 0 ? (
                <div className="rounded-lg border border-dashed border-gray-300 dark:border-gray-600 px-4 py-8 text-center">
                  <p className="text-sm text-gray-600 dark:text-gray-300">{t(custodyHistoryEmptyKey())}</p>
                </div>
              ) : (
                <ol className="space-y-3">
                  {events.map((ev) => {
                    const from = custodyParticipantName(ev.fromCustodian);
                    const to = custodyParticipantName(ev.toCustodian);
                    const actor = custodyParticipantName(ev.actor);
                    return (
                      <li
                        key={ev.id}
                        className="rounded-lg border border-gray-200 dark:border-gray-700 px-4 py-3"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`rounded px-2 py-0.5 text-xs font-medium ${TONE_CLASSES[custodyEventTone(ev.type)]}`}
                          >
                            {t(custodyEventLabelKey(ev.type))}
                          </span>
                          {isOverrideEvent(ev) && (
                            <span className="inline-flex items-center gap-1 rounded bg-amber-100 dark:bg-amber-900 px-2 py-0.5 text-xs font-medium text-amber-800 dark:text-amber-200">
                              <ShieldAlert size={12} />
                              {t('inventory:custodyHistory.override')}
                            </span>
                          )}
                          <span className="ml-auto text-xs text-gray-500 dark:text-gray-400">
                            {formatDate(ev.createdAt)} {formatTime(ev.createdAt)}
                          </span>
                        </div>

                        <div className="mt-2 text-sm text-gray-700 dark:text-gray-200">
                          {t('inventory:custodyHistory.movement', {
                            from: from ?? t(custodyLocationLabelKey((ev.fromLocation ?? 'WAREHOUSE') as CustodyLocation)),
                            to: to ?? t(custodyLocationLabelKey(ev.toLocation as CustodyLocation)),
                          })}
                        </div>

                        <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500 dark:text-gray-400">
                          {actor && <span>{t('inventory:custodyHistory.actor', { name: actor })}</span>}
                          <span>{t('inventory:custodyHistory.quantity', { value: ev.quantity })}</span>
                          {ev.reason && <span>{t('inventory:custodyHistory.reason', { value: ev.reason })}</span>}
                          {ev.overrideReason && (
                            <span>{t('inventory:custodyHistory.overrideReason', { value: ev.overrideReason })}</span>
                          )}
                          {/* The external reference is shown only when the server selected it for this caller. */}
                          {ev.externalRefType && ev.externalRefId && (
                            <span>
                              {t('inventory:custodyHistory.externalRef', {
                                name: `${ev.externalRefType}: ${ev.externalRefId}`,
                              })}
                            </span>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ol>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
