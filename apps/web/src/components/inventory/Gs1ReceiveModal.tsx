/**
 * Gs1ReceiveModal.tsx — EPIC-05-GS1-UDI-001, the confirmation step.
 *
 * ── WHY A CONFIRMATION STEP EXISTS AT ALL ────────────────────────────────
 * Scanning must never, by itself, create stock. A phone camera fires repeated
 * decode events at one motionless barcode; a keyboard-wedge scanner bounces; a
 * user scans a box just to see what it is. If resolution wrote an
 * InventoryTransaction, every one of those becomes phantom stock that has to
 * be reconciled by hand — and movement history is immutable, so it cannot be
 * cleaned up afterwards, only offset by another movement.
 *
 * So the flow is, and must stay:
 *     SCAN -> PARSE -> RESOLVE PRODUCT -> REVIEW (this modal) -> CONFIRM
 *          -> the EXISTING batch-receipt command
 *
 * ── WHAT THE OPERATOR MAY AND MAY NOT CHANGE ─────────────────────────────
 * The decoded lot identity (lot no, serial, manufacture date, expiry) is shown
 * read-only via Gs1PackageDetails — it is what the physical package says, and
 * a traceability record that disagrees with the package is worse than none.
 * The operator supplies only what the package cannot know: how many arrived,
 * from which supplier, at what cost.
 *
 * ── NO NEW BACKEND CONTRACT ──────────────────────────────────────────────
 * Confirmation calls the pre-existing `POST /inventory/items/:itemId/batches`
 * (`inventory.receive`), which already writes the batch, the 'in' movement,
 * the stock increment and the weighted-average cost in ONE transaction. This
 * modal adds no stock logic of its own; it only decides WHEN that command runs
 * and with which values.
 *
 * ── IDEMPOTENCY ──────────────────────────────────────────────────────────
 * `requestId` is minted ONCE, when the modal opens, and reused for every
 * submit attempt from that instance. A retried confirmation after a dropped
 * response is therefore answered with the receipt that already happened (HTTP
 * 200 + `replayed: true`) instead of receiving the same physical box twice.
 * Reopening the modal for a genuinely new delivery mints a new key, so
 * legitimately receiving the same lot again still works.
 *
 * ── INV-E2E-177-RECEIVE-001: LOT WITHOUT A RESOLVED EXPIRY ───────────────
 * A GS1 element string whose variable-length LOT field (AI 10) lost its
 * group separator is GS1-plausible either way — the whole remaining string
 * could be one long lot with no expiry AI at all, or the tail could be a
 * swallowed expiry the parser correctly refused to guess (see gs1.ts's own
 * design rule). `parsed.lot` present with `parsed.expiryDate` null is
 * therefore never treated as an error, but it also must never be committed
 * to a batch on a bare "Receive" click: that would silently accept whichever
 * of the two possibilities is wrong. When this shape appears, the modal
 * requires the operator to answer two questions against the PHYSICAL box —
 * does it show an expiry date at all, and does the printed lot match the
 * scanned one exactly — before "Receive" is enabled. If the box DOES carry a
 * date the scan missed, this modal refuses to submit at all and hands off to
 * the pre-existing manual stock-in entry (`onRouteToManualEntry`), where the
 * operator types the real lot/expiry themselves. The backend enforces the
 * same rule (routes/inventoryBatches.ts, `INVENTORY_BATCH_LABEL_VERIFICATION_REQUIRED`)
 * so this is not merely a disableable button.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, PackagePlus, X } from 'lucide-react';
import { inventoryBatchService, supplierService } from '../../services/api';
import Gs1PackageDetails from './Gs1PackageDetails';
import HibcPackageDetails from './HibcPackageDetails';
import SearchableSelect, { type SearchableOption } from './SearchableSelect';
import {
  buildGs1ReceivePayload,
  gs1ErrorMessageKey,
  gs1LotExpiryNeedsVerification,
  newGs1RequestId,
  resolveGs1LotIdentity,
  type Gs1ReceiveFormValues,
} from './gs1Scan';
import type { Gs1Parsed, HibcParsed } from './inventoryApiTypes';

const SUPPLIER_PAGE_SIZE = 20;

export interface Gs1ReceiveTarget {
  itemId: string;
  itemName: string;
  /** The raw string the scanner produced — persisted as the batch's manufacturerBarcode. */
  rawCode: string;
  parsed: Gs1Parsed | null;
  /**
   * EPIC-05-AIDC-001E — the HIBC sibling of `parsed`, present instead of it
   * (never alongside — aidcClassifier.ts's precedence makes the two mutually
   * exclusive) when the scanned code decoded as HIBC. This modal — the
   * review-and-confirm receipt step — is reused rather than forked for HIBC:
   * see gs1Scan.ts#buildGs1ReceivePayload's header for why one command
   * builder correctly serves both standards.
   */
  hibcParsed?: HibcParsed | null;
}

export default function Gs1ReceiveModal({
  target,
  onClose,
  onReceived,
  onRouteToManualEntry,
}: {
  target: Gs1ReceiveTarget;
  onClose: () => void;
  onReceived: (result: { replayed: boolean }) => void;
  /**
   * INV-E2E-177-RECEIVE-001 — invoked when the operator says the physical box
   * carries an expiry date (or a lot that does not match) that this scan did
   * not resolve. Expected to close this modal and open the pre-existing
   * manual stock-in entry (pages/Inventory.tsx TransactionModal, Giriş) for
   * the same item, so the operator types what the box actually says instead
   * of this scan's ambiguous read. Optional only so a caller that genuinely
   * has nowhere to route to still renders (no crash) — every real caller
   * today supplies it.
   */
  onRouteToManualEntry?: () => void;
}) {
  const { t } = useTranslation(['inventory', 'common']);

  const [values, setValues] = useState<Gs1ReceiveFormValues>({
    quantity: '1',
    unitCost: '',
    supplierId: '',
    notes: '',
  });
  const [supplierName, setSupplierName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);

  // INV-E2E-177-RECEIVE-001 — the physical-label confirmation. Both start
  // unanswered; the receipt stays blocked until the operator answers both
  // against the box in their hand. Not reset by anything except the modal
  // remounting (a new scan/new target), matching requestId's own lifetime.
  const [lotMatchesLabel, setLotMatchesLabel] = useState<'unknown' | 'yes' | 'no'>('unknown');
  const [boxHasExpiry, setBoxHasExpiry] = useState<'unknown' | 'yes' | 'no'>('unknown');

  const lotIdentity = useMemo(
    () => resolveGs1LotIdentity(target.parsed, target.hibcParsed),
    [target.parsed, target.hibcParsed],
  );
  const needsLabelVerification = useMemo(() => gs1LotExpiryNeedsVerification(lotIdentity), [lotIdentity]);
  // The physical box disagrees with what the scan carries (a date the scan
  // missed, or a lot that does not match) — this scan must never be
  // committed; the only correct action is the manual entry hand-off.
  const labelVerificationBlocked = needsLabelVerification && (boxHasExpiry === 'yes' || lotMatchesLabel === 'no');
  // Both answered, and both say "this scan is safe to commit as-is".
  const labelVerificationConfirmed =
    !needsLabelVerification || (boxHasExpiry === 'no' && lotMatchesLabel === 'yes');

  /**
   * One key per MODAL INSTANCE, not per submit — see the header note. useMemo
   * with an empty dep list is the intent: it must not be regenerated when the
   * quantity or supplier changes, or a retry after an edit would double-receive.
   */
  const requestId = useMemo(() => newGs1RequestId(), []);

  /** Ref, not state: a late response must not setState on an unmounted node. */
  const alive = useRef(true);
  useEffect(() => () => {
    alive.current = false;
  }, []);

  const fetchSuppliers = useCallback(async (query: string): Promise<SearchableOption[]> => {
    const res = await supplierService.getAll({ search: query || undefined, limit: SUPPLIER_PAGE_SIZE });
    const rows = res.data?.suppliers ?? res.data ?? [];
    return (Array.isArray(rows) ? rows : []).map((s: { id: string; name: string }) => ({
      id: s.id,
      label: s.name,
    }));
  }, []);

  const submit = async () => {
    // INV-E2E-177-RECEIVE-001 — defense in depth: the button below is
    // already disabled in this state, but a submit must never fire from
    // stale event handlers/re-renders while the physical-label check is
    // outstanding or failed.
    if (!labelVerificationConfirmed) return;

    setErrorKey(null);
    const payload = buildGs1ReceivePayload({
      parsed: target.parsed,
      hibcParsed: target.hibcParsed,
      rawCode: target.rawCode,
      values,
      requestId,
      ...(needsLabelVerification ? { labelVerified: true as const } : {}),
    });
    if ('error' in payload) {
      setErrorKey('inventory:scan.gs1.errors.quantityInvalid');
      return;
    }

    setSubmitting(true);
    try {
      const res = await inventoryBatchService.receive(target.itemId, payload);
      onReceived({ replayed: res.data?.replayed === true });
    } catch (err: unknown) {
      const response = (err as { response?: { data?: { code?: string } } })?.response;
      if (alive.current) setErrorKey(gs1ErrorMessageKey(response?.data?.code));
    } finally {
      if (alive.current) setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 p-0 sm:p-4">
      <div data-testid="gs1-receive-modal" className="w-full sm:max-w-lg bg-white dark:bg-gray-900 rounded-t-2xl sm:rounded-2xl max-h-[92vh] overflow-y-auto">
        <div className="flex items-start justify-between p-4 border-b border-gray-200 dark:border-gray-700">
          <div className="min-w-0">
            <h2 className="text-base font-bold text-gray-900 dark:text-white">
              {t('inventory:scan.gs1.receiveTitle')}
            </h2>
            <p className="text-sm text-gray-600 dark:text-gray-300 truncate">{target.itemName}</p>
          </div>
          <button
            onClick={onClose}
            aria-label={t('common:close')}
            className="p-2 rounded-lg text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            <X size={18} />
          </button>
        </div>

        <div className="p-4 space-y-4">
          <Gs1PackageDetails parsed={target.parsed} />
          <HibcPackageDetails parsed={target.hibcParsed} />

          <p className="text-xs text-gray-500 dark:text-gray-400">
            {t('inventory:scan.gs1.receiveOperatorHint')}
          </p>

          {needsLabelVerification && (
            <div
              data-testid="gs1-label-verification"
              className="rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/30 p-3 space-y-3"
            >
              <p className="text-xs font-semibold text-amber-800 dark:text-amber-300">
                {t('inventory:scan.gs1.labelCheck.warning')}
              </p>

              <div>
                <p className="text-xs text-gray-700 dark:text-gray-200 mb-1">
                  {t('inventory:scan.gs1.labelCheck.lotMatchQuestion')}
                </p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    data-testid="gs1-label-lot-match-yes"
                    onClick={() => setLotMatchesLabel('yes')}
                    aria-pressed={lotMatchesLabel === 'yes'}
                    className={`flex-1 px-3 py-2 rounded-lg text-xs font-semibold border ${lotMatchesLabel === 'yes' ? 'bg-green-600 text-white border-green-600' : 'bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 border-gray-300 dark:border-gray-600'}`}
                  >
                    {t('common:yes')}
                  </button>
                  <button
                    type="button"
                    data-testid="gs1-label-lot-match-no"
                    onClick={() => setLotMatchesLabel('no')}
                    aria-pressed={lotMatchesLabel === 'no'}
                    className={`flex-1 px-3 py-2 rounded-lg text-xs font-semibold border ${lotMatchesLabel === 'no' ? 'bg-red-600 text-white border-red-600' : 'bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 border-gray-300 dark:border-gray-600'}`}
                  >
                    {t('common:no')}
                  </button>
                </div>
              </div>

              <div>
                <p className="text-xs text-gray-700 dark:text-gray-200 mb-1">
                  {t('inventory:scan.gs1.labelCheck.hasExpiryQuestion')}
                </p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    data-testid="gs1-label-has-expiry-yes"
                    onClick={() => setBoxHasExpiry('yes')}
                    aria-pressed={boxHasExpiry === 'yes'}
                    className={`flex-1 px-3 py-2 rounded-lg text-xs font-semibold border ${boxHasExpiry === 'yes' ? 'bg-red-600 text-white border-red-600' : 'bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 border-gray-300 dark:border-gray-600'}`}
                  >
                    {t('common:yes')}
                  </button>
                  <button
                    type="button"
                    data-testid="gs1-label-has-expiry-no"
                    onClick={() => setBoxHasExpiry('no')}
                    aria-pressed={boxHasExpiry === 'no'}
                    className={`flex-1 px-3 py-2 rounded-lg text-xs font-semibold border ${boxHasExpiry === 'no' ? 'bg-green-600 text-white border-green-600' : 'bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 border-gray-300 dark:border-gray-600'}`}
                  >
                    {t('common:no')}
                  </button>
                </div>
              </div>

              {labelVerificationBlocked && (
                <div data-testid="gs1-label-verification-blocked" className="space-y-2 pt-1">
                  <p className="text-xs text-red-700 dark:text-red-400">
                    {t('inventory:scan.gs1.labelCheck.blocked')}
                  </p>
                  <button
                    type="button"
                    data-testid="gs1-route-to-manual"
                    onClick={() => onRouteToManualEntry?.()}
                    className="w-full px-3 py-2 rounded-lg text-xs font-semibold bg-gray-800 dark:bg-gray-700 text-white hover:bg-gray-900"
                  >
                    {t('inventory:scan.gs1.labelCheck.openManualEntry')}
                  </button>
                </div>
              )}
            </div>
          )}

          <div>
            <label
              htmlFor="gs1-receive-quantity"
              className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
            >
              {t('inventory:scan.gs1.fields.quantity')} *
            </label>
            <input
              id="gs1-receive-quantity"
              type="number"
              min="0"
              step="any"
              value={values.quantity}
              onChange={(e) => setValues((v) => ({ ...v, quantity: e.target.value }))}
              className="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-900 dark:text-white"
            />
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
              {t('inventory:scan.gs1.fields.supplier')}
            </label>
            <SearchableSelect
              value={values.supplierId}
              selectedLabel={supplierName}
              ariaLabel={t('inventory:scan.gs1.fields.supplier')}
              placeholder={t('inventory:purchaseInvoices.selectSupplier')}
              fetchOptions={fetchSuppliers}
              onChange={(id, option) => {
                setValues((v) => ({ ...v, supplierId: id }));
                setSupplierName(option?.label ?? '');
              }}
            />
          </div>

          <div>
            <label
              htmlFor="gs1-receive-unit-cost"
              className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
            >
              {t('inventory:scan.gs1.fields.unitCost')}
            </label>
            <input
              id="gs1-receive-unit-cost"
              type="number"
              min="0"
              step="any"
              value={values.unitCost}
              onChange={(e) => setValues((v) => ({ ...v, unitCost: e.target.value }))}
              className="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-900 dark:text-white"
            />
          </div>

          <div>
            <label
              htmlFor="gs1-receive-notes"
              className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
            >
              {t('inventory:scan.gs1.fields.notes')}
            </label>
            <input
              id="gs1-receive-notes"
              type="text"
              value={values.notes}
              onChange={(e) => setValues((v) => ({ ...v, notes: e.target.value }))}
              className="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-900 dark:text-white"
            />
          </div>

          {errorKey && (
            <p data-testid="gs1-receive-error" className="text-sm text-red-600 dark:text-red-400">
              {t(errorKey)}
            </p>
          )}
        </div>

        <div className="flex gap-2 p-4 border-t border-gray-200 dark:border-gray-700">
          <button
            onClick={onClose}
            className="flex-1 px-4 py-3 rounded-xl text-sm font-semibold bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-200"
          >
            {t('common:cancel')}
          </button>
          <button
            data-testid="gs1-receive-confirm"
            onClick={submit}
            disabled={submitting || !labelVerificationConfirmed}
            className="flex-1 flex items-center justify-center gap-2 px-4 py-3 rounded-xl text-sm font-semibold bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-60"
          >
            {submitting ? <Loader2 size={16} className="animate-spin" /> : <PackagePlus size={16} />}
            {t('inventory:scan.gs1.confirmReceive')}
          </button>
        </div>
      </div>
    </div>
  );
}
