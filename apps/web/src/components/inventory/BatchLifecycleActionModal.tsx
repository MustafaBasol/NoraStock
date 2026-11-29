/**
 * BatchLifecycleActionModal.tsx — EPIC-05-INV-CUSTODY-UX-RBAC-001-R2
 * (Section E). The confirmation dialog behind the Lot/Seri/SKT surface's
 * three lifecycle actions: "Karantinaya Al", "Karantinadan Çıkar / Serbest
 * Bırak", "Geri Çağır".
 *
 * ONE modal, three modes, because all three share the exact same shape: name
 * the lot, require an explicit reason (or recall reference), confirm, show a
 * server error verbatim (never invent a nicer one), and tell the caller to
 * refresh the row on success. Backend remains authoritative for every rule
 * (transition validity, reason requirement) — this dialog only decides which
 * fields to show; a mismatched attempt still comes back as the server's own
 * error, rendered as-is.
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X, ShieldAlert, ShieldCheck, AlertTriangle } from 'lucide-react';
import { inventoryBatchService, inventoryLotRecallService } from '../../services/api';
import type { InventoryBatchDto } from './inventoryApiTypes';
import { getLocalizedErrorMessage } from '../../utils/errors';

export type BatchLifecycleAction = 'quarantine' | 'release' | 'recall';

const ACTION_ICON: Record<BatchLifecycleAction, typeof ShieldAlert> = {
  quarantine: ShieldAlert,
  release: ShieldCheck,
  recall: AlertTriangle,
};

export default function BatchLifecycleActionModal({
  batch,
  action,
  onClose,
  onSuccess,
}: {
  batch: InventoryBatchDto;
  action: BatchLifecycleAction;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const { t } = useTranslation(['inventory', 'common']);
  const [reason, setReason] = useState('');
  const [recallReference, setRecallReference] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const Icon = ACTION_ICON[action];
  const identity = batch.lotNo || batch.serialNo || batch.id;

  const submit = async () => {
    setSubmitting(true);
    setError(null);
    try {
      if (action === 'quarantine') {
        await inventoryBatchService.quarantine(batch.id, reason.trim());
      } else if (action === 'release') {
        await inventoryBatchService.release(batch.id, reason.trim());
      } else {
        await inventoryLotRecallService.register({
          batchId: batch.id,
          recallReference: recallReference.trim(),
          reason: reason.trim() || null,
        });
      }
      onSuccess();
    } catch (err: any) {
      setError(getLocalizedErrorMessage(err, t('inventory:lotAlerts.actions.errors.generic')));
    } finally {
      setSubmitting(false);
    }
  };

  const canSubmit =
    action === 'recall' ? recallReference.trim().length > 0 : reason.trim().length > 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true">
      <div className="w-full max-w-md rounded-xl bg-white dark:bg-gray-800 shadow-xl">
        <div className="flex items-center justify-between border-b border-gray-200 dark:border-gray-700 px-5 py-4">
          <div className="flex items-center gap-2">
            <Icon size={18} className="text-amber-600 dark:text-amber-400" />
            <h2 className="text-base font-semibold text-gray-900 dark:text-white">
              {t(`inventory:lotAlerts.actions.${action}.title`)}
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

        <div className="px-5 py-4 space-y-4">
          <div className="rounded-lg bg-gray-50 dark:bg-gray-700/40 px-4 py-3 text-sm">
            <p className="font-medium text-gray-900 dark:text-white">{batch.item?.name ?? '—'}</p>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              {t('inventory:lotAlerts.lotOrSerial')}: {identity}
            </p>
          </div>

          <p className="text-sm text-gray-600 dark:text-gray-300">
            {t(`inventory:lotAlerts.actions.${action}.confirm`)}
          </p>

          {action === 'recall' && (
            <label className="block">
              <span className="text-xs font-medium text-gray-700 dark:text-gray-300">
                {t('inventory:lotAlerts.actions.recall.referenceLabel')}
              </span>
              <input
                type="text"
                value={recallReference}
                onChange={(e) => setRecallReference(e.target.value)}
                autoFocus
                className="mt-1 w-full rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              />
            </label>
          )}

          <label className="block">
            <span className="text-xs font-medium text-gray-700 dark:text-gray-300">
              {t(
                action === 'recall'
                  ? 'inventory:lotAlerts.actions.reasonLabelOptional'
                  : 'inventory:lotAlerts.actions.reasonLabel',
              )}
            </span>
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              autoFocus={action !== 'recall'}
              rows={3}
              className="mt-1 w-full rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
            />
          </label>

          {error && (
            <p className="rounded-lg bg-red-50 dark:bg-red-900/30 px-3 py-2 text-sm text-red-700 dark:text-red-300">
              {error}
            </p>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-gray-200 dark:border-gray-700 px-5 py-4">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-sm font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50"
          >
            {t('common:cancel')}
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={submitting || !canSubmit}
            className="rounded-lg bg-amber-600 px-3 py-2 text-sm font-semibold text-white hover:bg-amber-700 disabled:opacity-50"
          >
            {submitting ? t('common:saving') : t(`inventory:lotAlerts.actions.${action}.confirmButton`)}
          </button>
        </div>
      </div>
    </div>
  );
}
