/**
 * PurchaseInvoiceFormModal.tsx — EPIC-05-UX-CONV-002 (line editor shared since EPIC-05-UX-CONV-001).
 *
 * Replaces the single-line "Yeni Taslak" dialog with a real purchase-invoice
 * form: invoice header, N inventory lines, per-line subtotal, grand total.
 *
 * ── WHY MULTI-LINE IS A CORRECTNESS FIX, NOT A CONVENIENCE ───────────────
 * `POST /api/purchase-invoices` has always accepted an ARRAY of lines and has
 * always created them atomically (one nested Prisma `create`, so a failure on
 * line 4 rolls back lines 1-3 and the invoice header with them). The backend
 * was never the limitation — the form was. A real supplier invoice with six
 * products had to be entered as six separate invoices, each needing its own
 * unique invoice number (`@@unique([clinicId, supplierId, invoiceNo])`), so
 * operators were inventing "INV-123-a", "INV-123-b" and the clinic's purchase
 * history stopped matching the paperwork it is supposed to mirror.
 *
 * ── THE UNIT FIELD FIXES A SILENT UN-APPROVABLE DRAFT ────────────────────
 * `purchasing.ts#resolveUnitRole` REQUIRES a `unitId` on a line whose item has
 * a purchase/consumption unit configured, and throws
 * INVENTORY_TRANSACTION_UNIT_REQUIRED otherwise. The old form never sent one.
 * A clinic using the US-05.2 unit model could therefore create a draft that
 * looked fine and then failed at approval, with an error naming a field the
 * form did not have. The per-line unit picker appears exactly when the item
 * has units configured, defaulting to the PURCHASE unit — you buy in koli.
 *
 * ── PRICE AUTO-FILL, AND WHAT IT REFUSES TO GUESS ────────────────────────
 * Selecting an item asks GET /purchase-invoices/last-prices for the most
 * recent APPROVED purchase price. It is applied ONLY when the price's own
 * unit matches the unit this line is being entered in — a price per koli is
 * never divided into a price per adet, because a derived number must not be
 * presented as an observed one. See
 * server/src/services/inventory/purchasePriceSource.ts for why the item's own
 * `unitCost` column is deliberately not consulted at all.
 *
 * The filled value is a DEFAULT: always editable, never read-only, and the
 * moment the operator types in the field this component stops overwriting it.
 *
 * ── DUPLICATE LINES ARE REFUSED WHERE THEY WOULD BE AMBIGUOUS ────────────
 * The backend permits the same item on several lines, and for a LOT or
 * SERIALIZED item that is exactly right — two lots of the same product with
 * different lot numbers and expiries are two lines. For a QUANTITY item there
 * is nothing to tell two lines apart, so they are refused by name instead of
 * silently persisted. Same rule, applied to the distinguishing data: two LOT
 * lines sharing a lot number, or any serial appearing twice anywhere in the
 * invoice, are refused too (Postgres would refuse the serial at approval via
 * `@@unique([clinicId, itemId, serialNo])` — this just says so before the
 * draft exists rather than after).
 *
 * ── LINE EDITING (EPIC-05-UX-CONV-001, user-test remediation) ────────────
 * Each row is rendered by PurchaseLineFields — the SAME line editor the draft
 * invoice's Add/Edit dialog uses — so create and draft-edit share one field
 * set, one payload mapping (purchaseLineDraft.ts#lineDraftToPayload) and one
 * set of money helpers. The dialog is viewport-bounded (dvh flex column: the
 * body is the only scroll container, Save/Cancel are pinned) and widened to
 * `max-w-4xl` so a 4+ digit quantity or a 7-digit KDV never clips.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, X, Loader2 } from 'lucide-react';
import { inventoryService, supplierService } from '../../services/api';
import { useClinicPreferences } from '../../context/ClinicPreferencesContext';
import SearchableSelect, { type SearchableOption } from './SearchableSelect';
import PurchaseLineFields, { fetchSuggestedPrice } from './PurchaseLineFields';
import {
  grandTotal,
  invoiceVatTotal,
  invoiceGrandTotal,
  isStartedLine,
  validatePurchaseInvoiceDraft,
  violationFocusKey,
  type PurchaseLineViolation,
} from './purchaseInvoiceLines';
import {
  emptyPurchaseLine,
  lineDraftToPayload,
  type PurchaseLineDraft,
  type PurchaseLineItemMeta,
} from './purchaseLineDraft';
import type { PurchaseDraftPrefill, SupplierDto } from './inventoryApiTypes';
import { translatePurchaseInvoiceError } from './purchaseInvoiceErrors';

export interface PurchaseInvoiceCreatePayload {
  supplierId: string;
  invoiceNo: string;
  invoiceDate: string;
  notes: string | null;
  items: Array<Record<string, unknown>>;
}

/** How many option rows one searchable-select page requests. */
const OPTION_PAGE_SIZE = 20;

/** The id every invalid control's aria-describedby points at. */
const FORM_ERROR_ID = 'pi-form-error';

export default function PurchaseInvoiceFormModal({
  prefill,
  onCreate,
  onClose,
}: {
  /**
   * EPIC-05-OPS-001: the starter line pre-filled from a critical-stock
   * purchase suggestion. Every field is only a DEFAULT — the operator still
   * confirms and submits, which is what keeps "no automatic ordering" true.
   */
  prefill?: PurchaseDraftPrefill | null;
  onCreate: (payload: PurchaseInvoiceCreatePayload) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useTranslation(['inventory', 'common']);
  const { formatCurrency } = useClinicPreferences();

  const [supplierId, setSupplierId] = useState('');
  const [supplierName, setSupplierName] = useState('');
  const [invoiceNo, setInvoiceNo] = useState('');
  const [invoiceDate, setInvoiceDate] = useState(() => {
    // Local calendar fields, never toISOString() — see utils/dateRangePresets.ts.
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  });
  const [notes, setNotes] = useState('');
  const [lines, setLines] = useState<PurchaseLineDraft[]>(() => [emptyPurchaseLine()]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [prefillPending, setPrefillPending] = useState(Boolean(prefill));
  /**
   * The violation the LAST submit attempt produced, or null. Kept as the whole
   * violation (not a message string) so the offending control can also be
   * marked `aria-invalid` — the banner alone was invisible to an operator who
   * had scrolled down to the line items.
   */
  const [violation, setViolation] = useState<PurchaseLineViolation | null>(null);

  /** The DOM node each validatable control lives in, keyed by violationFocusKey(). */
  const fieldNodes = useRef(new Map<string, HTMLElement>());
  const registerField = useCallback(
    (key: string) => (node: HTMLElement | null) => {
      if (node) fieldNodes.current.set(key, node);
      else fieldNodes.current.delete(key);
    },
    [],
  );

  /**
   * Puts the operator in front of the control they have to fix: scrolls the
   * wrapper into view and focuses the first focusable thing inside it.
   * `scrollIntoView` is feature-checked because jsdom does not implement it.
   */
  const focusViolation = useCallback((next: PurchaseLineViolation) => {
    const node = fieldNodes.current.get(violationFocusKey(next));
    if (!node) return;
    if (typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'center' });
    }
    const focusable = node.querySelector<HTMLElement>('input, select, textarea, button');
    (focusable ?? node).focus?.();
  }, []);

  /** Item metadata by id, accumulated as options are resolved (shared by every line). */
  const itemMeta = useRef(new Map<string, PurchaseLineItemMeta>());

  const patchLine = useCallback((key: string, patch: Partial<PurchaseLineDraft>) => {
    setLines((prev) => prev.map((line) => (line.key === key ? { ...line, ...patch } : line)));
  }, []);

  // Lock background page scroll while the dialog is open (house pattern —
  // PaymentForm / ConfirmDialog).
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previous; };
  }, []);

  const fetchSuppliers = useCallback(async (query: string): Promise<SearchableOption[]> => {
    const res = await supplierService.getAll({ search: query || undefined, limit: OPTION_PAGE_SIZE });
    const rows: SupplierDto[] = Array.isArray(res.data) ? res.data : res.data?.suppliers ?? [];
    return rows.map((s) => ({ id: s.id, label: s.name, sublabel: s.contactName ?? undefined }));
  }, []);

  // ── Prefill from a purchase suggestion ──────────────────────────────────
  // The suggestion carries only ids. Both are re-resolved against the
  // clinic-scoped reads here, and the backend re-validates both again on
  // POST (assertSupplierBelongsToClinic / assertItemsBelongToClinic) — the
  // prefill is a convenience, never a trust boundary.
  useEffect(() => {
    if (!prefill) return;
    let cancelled = false;
    (async () => {
      try {
        if (prefill.supplierId) {
          const res = await supplierService.getById(prefill.supplierId);
          if (!cancelled && res.data?.id) {
            setSupplierId(res.data.id);
            setSupplierName(res.data.name);
          }
        }
        if (prefill.inventoryItemId) {
          const res = await inventoryService.getById(prefill.inventoryItemId);
          const item: PurchaseLineItemMeta | undefined = res.data;
          if (!cancelled && item?.id) {
            itemMeta.current.set(item.id, item);
            const defaultUnitId = item.purchaseUnitId ?? item.consumptionUnitId ?? '';
            const key = lines[0]?.key;
            if (key) {
              patchLine(key, {
                inventoryItemId: item.id,
                itemName: item.name,
                trackingType: item.trackingType ?? 'QUANTITY',
                unitId: defaultUnitId,
                quantity: prefill.quantity != null && prefill.quantity > 0 ? String(prefill.quantity) : '1',
                unitPrice: prefill.unitPrice != null && prefill.unitPrice >= 0 ? String(prefill.unitPrice) : '',
              });
              if (prefill.unitPrice == null) {
                const price = await fetchSuggestedPrice(item.id, defaultUnitId);
                if (price && !cancelled) {
                  setLines((prev) =>
                    prev.map((line) =>
                      line.key === key && !line.unitPrice
                        ? { ...line, unitPrice: String(price.unitPrice), priceIsSuggested: true, priceSourceLabel: price.invoiceNo }
                        : line,
                    ),
                  );
                }
              }
            }
          }
        }
      } finally {
        if (!cancelled) setPrefillPending(false);
      }
    })();
    return () => { cancelled = true; };
    // Runs once for the prefill this modal was opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const startedLines = useMemo(() => lines.filter(isStartedLine), [lines]);
  const subtotal = useMemo(() => grandTotal(startedLines), [startedLines]);
  const vatTotal = useMemo(() => invoiceVatTotal(startedLines), [startedLines]);
  const total = useMemo(() => invoiceGrandTotal(startedLines), [startedLines]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    // Double-submit guard: the button is disabled while saving AND the
    // handler refuses re-entry, because a form can also be submitted with
    // Enter while the button is disabled.
    if (saving) return;

    // Every rule lives in purchaseInvoiceLines.ts, which has no React and no
    // API client, so the rules are tested by EXECUTION. The violation names a
    // translation key AND the control at fault, so this component only has to
    // render one and move the focus to the other.
    const found = validatePurchaseInvoiceDraft({ supplierId, invoiceNo, lines });
    if (found) {
      setViolation(found);
      setError(t(found.key, found.values));
      // After paint, so a field that only appears once the violation is known
      // (a serial slot, say) already exists.
      requestAnimationFrame(() => focusViolation(found));
      return;
    }

    setViolation(null);
    setSaving(true);
    setError('');
    try {
      await onCreate({
        supplierId,
        invoiceNo: invoiceNo.trim(),
        invoiceDate,
        notes: notes.trim() || null,
        items: startedLines.map(lineDraftToPayload),
      });
    } catch (err: any) {
      // A direct-API-only refusal must still reach the operator in their own
      // language, not as the server's raw English/Turkish string.
      setError(translatePurchaseInvoiceError(err, t, 'inventory:errors.saveFailed'));
      setSaving(false);
    }
  };

  const invoiceNoInvalid = violation !== null && violationFocusKey(violation) === 'invoiceNo';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      {/* Viewport-bounded flex column (PaymentForm pattern): header and footer
          are pinned, the form body is the only scroll container, so Save /
          Cancel stay reachable however many lines the invoice has. */}
      <div
        data-testid="purchase-invoice-form-panel"
        role="dialog"
        aria-modal="true"
        aria-label={t('inventory:purchaseInvoices.newInvoice')}
        className="bg-white dark:bg-gray-800 rounded-xl shadow-xl w-full max-w-4xl max-h-[calc(100dvh-2rem)] flex flex-col overflow-hidden"
      >
        <div className="shrink-0 flex justify-between items-center px-4 sm:px-6 pt-4 sm:pt-6 pb-3">
          <h2 className="text-base font-semibold text-gray-900 dark:text-white">
            {t('inventory:purchaseInvoices.newInvoice')}
          </h2>
          <button onClick={onClose} aria-label={t('common:close')} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200">
            <X size={18} />
          </button>
        </div>

        {/* The banner an invalid control points at with aria-describedby.
            role="alert" makes a screen reader announce it the moment it
            appears. */}
        {error && <p id={FORM_ERROR_ID} role="alert" className="shrink-0 px-4 sm:px-6 text-red-600 text-sm mb-2">{error}</p>}

        {prefillPending ? (
          <div className="flex items-center justify-center py-16 text-gray-400">
            <Loader2 className="animate-spin" size={22} />
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="flex flex-col flex-1 min-h-0">
            <div data-testid="purchase-invoice-form-body" className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 sm:px-6 py-2 space-y-5">
              {/* ── Fatura Bilgileri ── */}
              <section className="space-y-3">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-400">
                  {t('inventory:purchaseInvoices.sections.header')}
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div ref={registerField('supplier')}>
                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                      {t('inventory:purchaseInvoices.fields.supplier')} *
                    </label>
                    <SearchableSelect
                      value={supplierId}
                      selectedLabel={supplierName}
                      ariaLabel={t('inventory:purchaseInvoices.fields.supplier')}
                      placeholder={t('inventory:purchaseInvoices.selectSupplier')}
                      emptyHint={t('inventory:purchaseInvoices.noSuppliers')}
                      fetchOptions={fetchSuppliers}
                      onChange={(id, option) => { setSupplierId(id); setSupplierName(option?.label ?? ''); }}
                    />
                  </div>
                  <div>
                    <label htmlFor="pi-invoice-no" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                      {t('inventory:purchaseInvoices.fields.invoiceNo')} *
                    </label>
                    {/* NOT auto-generated, deliberately: this is the SUPPLIER's
                        own invoice number and the clinic's purchase history has
                        to mirror the paper document. The fix for a blank one is
                        to say so and put the cursor here, never to invent it. */}
                    <input
                      id="pi-invoice-no"
                      ref={registerField('invoiceNo')}
                      type="text"
                      value={invoiceNo}
                      onChange={(e) => setInvoiceNo(e.target.value)}
                      {...(invoiceNoInvalid ? { 'aria-invalid': true, 'aria-describedby': FORM_ERROR_ID } : {})}
                      className={`w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white${
                        invoiceNoInvalid ? ' border-red-500 ring-1 ring-red-500' : ''
                      }`}
                    />
                  </div>
                  <div>
                    <label htmlFor="pi-invoice-date" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                      {t('inventory:purchaseInvoices.fields.invoiceDate')}
                    </label>
                    <input
                      id="pi-invoice-date"
                      type="date"
                      value={invoiceDate}
                      onChange={(e) => setInvoiceDate(e.target.value)}
                      className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                    />
                  </div>
                </div>
              </section>

              {/* ── Fatura Kalemleri ── */}
              <section className="space-y-3">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-400">
                  {t('inventory:purchaseInvoices.sections.lines')}
                </h3>

                <div className="space-y-3">
                  {lines.map((line, index) => (
                    <div key={line.key} className="rounded-lg border border-gray-200 dark:border-gray-700 p-3">
                      <PurchaseLineFields
                        line={line}
                        index={index}
                        onPatch={(patch) => patchLine(line.key, patch)}
                        itemMeta={itemMeta}
                        registerField={registerField}
                        violation={violation}
                        errorId={FORM_ERROR_ID}
                        onRemove={() => setLines((prev) => prev.filter((l) => l.key !== line.key))}
                      />
                    </div>
                  ))}
                </div>

                <div className="flex flex-wrap items-start justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => setLines((prev) => [...prev, emptyPurchaseLine()])}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-sm rounded-lg border border-dashed border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700"
                  >
                    <Plus size={14} /> {t('inventory:purchaseInvoices.addLine')}
                  </button>
                  {/* US-05.4-E2E131-VAT-001 — the full breakdown an operator
                      needs BEFORE submitting: net subtotal, total VAT, and the
                      VAT-inclusive grand total. A live PREVIEW — the backend
                      recomputes and persists the authoritative figures — but it
                      applies the EXACT SAME cent-rounding contract as
                      computeTotals, so the number shown always equals what gets
                      persisted. Values are nowrap and the block wraps as a
                      whole, so a 7-digit total never overlaps its label. */}
                  <div className="ml-auto text-right space-y-1" data-testid="purchase-invoice-totals">
                    <div>
                      <span className="text-xs text-gray-400">{t('inventory:purchaseInvoices.fields.subtotal')}: </span>
                      <span className="text-sm text-gray-700 dark:text-gray-300 tabular-nums whitespace-nowrap">{formatCurrency(subtotal)}</span>
                    </div>
                    <div>
                      <span className="text-xs text-gray-400">{t('inventory:purchaseInvoices.fields.vatTotal')}: </span>
                      <span className="text-sm text-gray-700 dark:text-gray-300 tabular-nums whitespace-nowrap">{formatCurrency(vatTotal)}</span>
                    </div>
                    <div>
                      <span className="block text-xs text-gray-400">{t('inventory:purchaseInvoices.fields.grandTotal')}</span>
                      <span className="block text-lg font-bold text-gray-900 dark:text-white tabular-nums whitespace-nowrap">
                        {formatCurrency(total)}
                      </span>
                    </div>
                  </div>
                </div>
              </section>

              <div>
                <label htmlFor="pi-notes" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  {t('inventory:itemForm.fields.notes')}
                </label>
                <input
                  id="pi-notes"
                  type="text"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder={t('inventory:optional')}
                  className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                />
              </div>
            </div>

            <div data-testid="purchase-invoice-form-actions" className="shrink-0 flex justify-end gap-2 px-4 sm:px-6 py-3 border-t border-gray-100 dark:border-gray-700">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-sm rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                {t('common:cancel')}
              </button>
              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {saving && <Loader2 size={14} className="animate-spin" />}
                {/* The lifecycle is genuinely draft-first (status defaults to
                    'draft'; stock and supplier debt move only at approval), so
                    the SAVE button still says draft even though the action
                    that opened this modal is called "Yeni Alış Faturası". */}
                {saving ? t('common:saving') : t('inventory:purchaseInvoices.createDraft')}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
