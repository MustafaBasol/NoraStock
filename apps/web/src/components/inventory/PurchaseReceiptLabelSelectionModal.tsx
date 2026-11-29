/**
 * PurchaseReceiptLabelSelectionModal.tsx — EPIC-05-INV-PROC-CONSISTENCY-001
 * (round 4, Additional Defect A).
 *
 * ── THE PRODUCTION DEFECT ─────────────────────────────────────────────────
 * An approved purchase invoice's "Bu Teslimatın Etiketlerini Yazdır" button
 * printed EVERY resolved receipt record in one unconditional request, with no
 * selection step at all. The operator was never shown which records existed
 * before the button either opened a print dialog or, whenever the delivery's
 * expanded label count exceeded the server's 240-per-request cap, failed with
 * the same generic "select a valid set of records" refusal CustodyLabelPrintModal
 * already disables its own buttons to avoid ever showing. There was no
 * selection UI to fall back to — the button had no remedy for its own error.
 *
 * ── THE FIX ────────────────────────────────────────────────────────────────
 * This dialog is the receipt-scoped counterpart of CustodyLabelPrintModal's
 * own product-group list: it renders the records
 * GET /inventory/custody/by-purchase-invoice/:invoiceId already resolved
 * (PurchaseInvoiceDetail.tsx fetches them; this component prints nothing and
 * fetches nothing itself), lets the operator select all/individual rows, and
 * disables printing before the request whenever the SELECTED label count would
 * exceed the server's cap — never after a refusal with no way to recover
 * except closing the dialog and trying to guess a smaller set.
 *
 * Every row's `labelCount` is the SERVER's own count (see
 * custodyService.ts#resolvePurchaseReceiptLabelRecords), never a client-side
 * re-derivation — "one invoice line is not one label" (an aggregate QUANTITY
 * receipt of 40 boxes is 40 labels) is exactly the assumption this dialog must
 * not make on its own.
 *
 * Printing itself is unchanged: PurchaseInvoiceDetail.tsx still calls the ONE
 * canonical `printCustodyLabels()` (labelPrinting.ts) with the ids this dialog
 * hands back — this component is presentation/selection only, so it names no
 * endpoint and mints nothing.
 */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, Printer, X } from 'lucide-react';
import { MAX_LABEL_SELECTION } from './labelPrinting';
import type { PurchaseReceiptLabelRecordDto } from './inventoryApiTypes';

export default function PurchaseReceiptLabelSelectionModal({
  records,
  /**
   * Same rule as CustodyLabelPrintModal's own `canMaterializeUnits` — printing
   * an active aggregate row (labelCount > 1) brings new physical identities
   * into existence, which is the narrower `inventory.transfer.create`
   * authority rather than the `inventory.location.read` this dialog is gated
   * on. A row needing that authority is shown, not hidden, but its checkbox
   * is disabled with the reason stated, so nobody selects something the
   * server would 403 on print.
   */
  canMaterializeUnits,
  printing,
  onClose,
  onPrint,
}: {
  records: PurchaseReceiptLabelRecordDto[];
  canMaterializeUnits: boolean;
  printing: boolean;
  onClose: () => void;
  onPrint: (selectedIds: string[]) => void;
}) {
  const { t } = useTranslation(['inventory', 'common']);

  const selectableIds = useMemo(
    () => records.filter((r) => !(r.isActive && r.labelCount > 1) || canMaterializeUnits).map((r) => r.id),
    [records, canMaterializeUnits],
  );
  const [selected, setSelected] = useState<Set<string>>(() => new Set(selectableIds));

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const allSelected = selectableIds.length > 0 && selectableIds.every((id) => selected.has(id));
  const toggleAll = () => {
    setSelected(allSelected ? new Set() : new Set(selectableIds));
  };

  const byId = useMemo(() => new Map(records.map((r) => [r.id, r])), [records]);
  const selectedLabelCount = useMemo(
    () => Array.from(selected).reduce((sum, id) => sum + (byId.get(id)?.labelCount ?? 0), 0),
    [selected, byId],
  );
  const overCap = selectedLabelCount > MAX_LABEL_SELECTION;
  const canSubmit = selected.size > 0 && !overCap && !printing;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4">
      <div
        data-testid="purchase-receipt-label-selection-modal"
        className="bg-white dark:bg-gray-800 rounded-xl shadow-xl w-full max-w-2xl p-6 max-h-[92vh] flex flex-col"
      >
        <div className="flex justify-between items-start mb-3">
          <h2 className="text-base font-semibold text-gray-900 dark:text-white">
            {t('inventory:labels.receipt.selection.title')}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common:close')}
            className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
          >
            <X size={18} />
          </button>
        </div>

        <label className="flex items-center gap-2 mb-2 text-sm text-gray-700 dark:text-gray-300">
          <input
            type="checkbox"
            data-testid="purchase-receipt-label-select-all"
            checked={allSelected}
            disabled={selectableIds.length === 0}
            onChange={toggleAll}
          />
          {t('inventory:labels.receipt.selection.selectAll')}
        </label>

        <div className="flex-1 overflow-y-auto border border-gray-200 dark:border-gray-700 rounded-lg divide-y divide-gray-100 dark:divide-gray-700">
          {records.map((record) => {
            const needsCreate = record.isActive && record.labelCount > 1;
            const disabledRow = needsCreate && !canMaterializeUnits;
            return (
              <label
                key={record.id}
                data-testid={`purchase-receipt-label-row-${record.id}`}
                className={`flex items-start gap-3 px-3 py-2 text-sm ${disabledRow ? 'opacity-50' : ''}`}
              >
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={selected.has(record.id)}
                  disabled={disabledRow}
                  onChange={() => toggle(record.id)}
                />
                <span className="flex-1">
                  <span className="block font-medium text-gray-900 dark:text-white">{record.itemName}</span>
                  <span className="block text-xs text-gray-500 dark:text-gray-400">
                    {record.lotNo ? `LOT ${record.lotNo} · ` : ''}
                    {record.serialNo ? `SN ${record.serialNo} · ` : ''}
                    {t('inventory:labels.receipt.selection.recordCount', { count: record.labelCount })}
                  </span>
                  {disabledRow && (
                    <span className="block text-xs text-amber-700 dark:text-amber-300">
                      {t('inventory:labels.materialize.aggregateNoticeNoPermission', { quantity: record.labelCount })}
                    </span>
                  )}
                </span>
              </label>
            );
          })}
        </div>

        <div className="mt-3 flex items-center justify-between text-xs text-gray-500 dark:text-gray-400">
          <span data-testid="purchase-receipt-label-selected-count">
            {t('inventory:labels.receipt.selection.selectedCount', { selected: selected.size, total: records.length })}
          </span>
          <span>{t('inventory:labels.receipt.selection.maxPerOperation', { max: MAX_LABEL_SELECTION })}</span>
        </div>

        {overCap && (
          <p
            role="alert"
            data-testid="purchase-receipt-label-over-cap"
            className="mt-2 text-xs text-red-700 dark:text-red-300"
          >
            {t('inventory:labels.errors.selectionOverCap', { max: MAX_LABEL_SELECTION })}
          </p>
        )}

        <div className="flex items-center justify-end gap-3 pt-4">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-sm rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700"
          >
            {t('common:cancel')}
          </button>
          <button
            type="button"
            data-testid="purchase-receipt-label-print-selected"
            disabled={!canSubmit}
            onClick={() => onPrint(Array.from(selected))}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-semibold rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {printing ? <Loader2 className="animate-spin" size={14} /> : <Printer size={14} />}
            {t('inventory:labels.receipt.selection.printSelected', { count: selected.size })}
          </button>
        </div>
      </div>
    </div>
  );
}
