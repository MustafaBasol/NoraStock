/**
 * ProductStatusSection.tsx — EPIC-05-UX-CONV-001 (user-test remediation, Issue D).
 *
 * The product-level Active / Inactive ("Aktif" / "Pasif") lifecycle, made
 * visible and operable. It is NOT a new lifecycle: it is the canonical
 * `InventoryItem.isActive` column and the existing `PUT /inventory/:id`
 * (`{ isActive }`), which the backend already authorizes per clinic against
 * `inventory.product.manage` and now audits. What was missing was any UI.
 *
 * PRODUCT STATUS IS NOT LOT STATUS. A lot's Aktif / Karantinada / Geri
 * Çağrıldı / Tükendi (InventoryBatch.status) describes one delivery; this
 * describes whether the PRODUCT may be chosen for NEW operations. They are
 * rendered with different vocabulary, on different rows, and neither ever
 * writes the other.
 *
 * Deactivating never deletes anything and never touches stock, lots, serials,
 * custody, invoices or history — the confirmation says so, and says it more
 * loudly when stock remains, because "Pasif" reads as "gone" to an operator.
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import ConfirmDialog from '../common/ConfirmDialog';
import { itemUnitLabel, translateApiError, type InventoryItem } from './inventoryItemShared';

/** The "Pasif" badge for a deactivated product. Renders nothing for an active one. */
export function InactiveProductBadge({ isActive, className = '' }: { isActive: boolean | undefined; className?: string }) {
  const { t } = useTranslation(['inventory']);
  if (isActive !== false) return null;
  return (
    <span
      data-testid="product-inactive-badge"
      className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300 whitespace-nowrap ${className}`}
    >
      {t('inventory:productStatus.inactive')}
    </span>
  );
}

export interface ProductStatusSectionProps {
  item: Pick<InventoryItem, 'id' | 'name' | 'isActive' | 'currentStock' | 'unit' | 'consumptionUnit'>;
  /**
   * Performs the change. Provided ONLY to a caller whose role may manage
   * products in the item's own clinic (the page resolves that with
   * `canManageInventoryProduct(user, item.clinicId)`); without it the section
   * is a read-only status line. The backend re-checks regardless.
   */
  onChangeStatus?: (nextActive: boolean) => Promise<void>;
}

export default function ProductStatusSection({ item, onChangeStatus }: ProductStatusSectionProps) {
  const { t } = useTranslation(['inventory', 'common']);
  const [isActive, setIsActive] = useState(item.isActive !== false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const next = !isActive;
  const hasStock = item.currentStock > 0;

  const confirm = async () => {
    if (!onChangeStatus || busy) return;
    setBusy(true);
    setError('');
    try {
      await onChangeStatus(next);
      setIsActive(next);
      setConfirming(false);
    } catch (err: any) {
      setConfirming(false);
      setError(translateApiError(err, t, 'inventory:productStatus.changeFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      data-testid="product-status-section"
      className="mb-4 rounded-lg border border-gray-200 dark:border-gray-700 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="min-w-0">
          <p className="text-xs font-medium text-gray-500 dark:text-gray-400">{t('inventory:productStatus.label')}</p>
          <p
            data-testid="product-status-value"
            className={`text-sm font-semibold ${isActive ? 'text-green-700 dark:text-green-400' : 'text-gray-600 dark:text-gray-300'}`}
          >
            {isActive ? t('inventory:productStatus.active') : t('inventory:productStatus.inactive')}
          </p>
        </div>
        {onChangeStatus && (
          <button
            type="button"
            data-testid="product-status-toggle"
            onClick={() => { setError(''); setConfirming(true); }}
            disabled={busy}
            className="inline-flex items-center gap-2 px-3 py-1.5 text-sm rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50"
          >
            {busy && <Loader2 size={14} className="animate-spin" />}
            {isActive ? t('inventory:productStatus.deactivate') : t('inventory:productStatus.activate')}
          </button>
        )}
      </div>
      {!isActive && (
        <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">{t('inventory:productStatus.inactiveHint')}</p>
      )}
      {error && <p role="alert" className="mt-2 text-sm text-red-600 dark:text-red-400">{error}</p>}

      <ConfirmDialog
        open={confirming}
        title={next ? t('inventory:productStatus.confirmActivate.title') : t('inventory:productStatus.confirmDeactivate.title')}
        body={
          next
            ? t('inventory:productStatus.confirmActivate.body', { item: item.name })
            : t('inventory:productStatus.confirmDeactivate.body', { item: item.name })
        }
        warnings={
          !next && hasStock
            ? [
                t('inventory:productStatus.confirmDeactivate.stockWarning', {
                  stock: item.currentStock,
                  unit: itemUnitLabel(item as InventoryItem, t),
                }),
              ]
            : undefined
        }
        confirmLabel={next ? t('inventory:productStatus.activate') : t('inventory:productStatus.deactivate')}
        cancelLabel={t('common:cancel')}
        variant="default"
        loading={busy}
        onConfirm={() => void confirm()}
        onCancel={() => setConfirming(false)}
      />
    </section>
  );
}
