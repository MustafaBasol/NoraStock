/**
 * ItemBatchesModal.tsx — US-05.1 lot/serial/expiry read-only view.
 *
 * Extracted from pages/Inventory.tsx (EPIC-05-LOT-MOVEMENT-UX-001) so the
 * SAME lot list — reachable today from the inventory row's "Lot / Seri
 * Numaralarını Görüntüle" action — can also be opened from
 * InventoryItemFormModal's edit view (Problem B: lot data entered at create
 * time became invisible after creation). No second lot-reading surface: both
 * callers render this one component against the same
 * GET /inventory/items/:itemId/batches read.
 */

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { inventoryBatchService } from '../../services/api';
import { useClinicPreferences } from '../../context/ClinicPreferencesContext';
import type { InventoryBatchDto } from './inventoryApiTypes';
import { getLocalizedErrorMessage } from '../../utils/errors';

export default function ItemBatchesModal({
  item,
  onClose,
}: {
  item: { id: string; name: string; /** ORG-ALL-CLINICS-001: the item's own clinic (lots are read there, not in the session default clinic). */ clinicId?: string | null };
  onClose: () => void;
}) {
  const { t } = useTranslation(['inventory', 'common']);
  const { formatDate, formatCalendarDate } = useClinicPreferences();
  const [batches, setBatches] = useState<InventoryBatchDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    inventoryBatchService
      .getForItem(item.id, { clinicId: item.clinicId ?? undefined })
      .then((res) => {
        if (!cancelled) setBatches(res.data?.batches ?? res.data ?? []);
      })
      .catch((err) => {
        if (!cancelled) setError(getLocalizedErrorMessage(err, t('inventory:batches.errors.loadFailed')));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [item.id, t]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4">
      <div className="bg-white dark:bg-gray-800 rounded-xl shadow-xl w-full max-w-lg p-6 max-h-[85vh] overflow-y-auto">
        <div className="flex justify-between items-center mb-4">
          <h2 className="text-base font-semibold text-gray-900 dark:text-white">
            {t('inventory:batches.modalTitle', { item: item.name })}
          </h2>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200">
            <X size={18} />
          </button>
        </div>
        {error && <p className="text-red-600 text-sm mb-3">{error}</p>}
        {loading ? (
          <div className="text-center py-8 text-gray-500 dark:text-gray-400 text-sm">{t('common:loading')}</div>
        ) : batches.length === 0 ? (
          <div className="text-center py-8 text-gray-400 text-sm">{t('inventory:batches.empty')}</div>
        ) : (
          <div className="space-y-2">
            {batches.map((b) => (
              <div key={b.id} className="border border-gray-100 dark:border-gray-700 rounded-lg px-3 py-2 text-sm">
                <div className="flex items-center justify-between">
                  <div>
                    {b.lotNo && <span className="text-gray-700 dark:text-gray-300">{t('inventory:batches.fields.lotNo')}: {b.lotNo}</span>}
                    {b.serialNo && <span className="text-gray-700 dark:text-gray-300">{t('inventory:batches.fields.serialNo')}: {b.serialNo}</span>}
                    {!b.lotNo && !b.serialNo && <span className="text-gray-400">{t('inventory:batches.noLotOrSerial')}</span>}
                  </div>
                  <span className="font-semibold text-gray-900 dark:text-white">{b.quantity}</span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-gray-400">
                  {b.manufactureDate && (
                    <span>{t('inventory:batches.fields.manufactureDate')}: {formatCalendarDate(b.manufactureDate)}</span>
                  )}
                  {b.expiryDate && (
                    <span>{t('inventory:batches.fields.expiryDate')}: {formatCalendarDate(b.expiryDate)}</span>
                  )}
                  <span>
                    {t('inventory:batches.fields.status')}: {t(`inventory:lotAlerts.statuses.${b.status}`, { defaultValue: b.status })}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
