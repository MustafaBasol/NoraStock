/**
 * PurchaseInvoiceDetail.tsx — US-05.4 draft editor + approve/cancel. A DRAFT
 * invoice's line items are edited THROUGH A DIALOG (EPIC-05-UX-CONV-001): the
 * page shows stable summary rows with explicit Edit / Delete actions, "+ Satır
 * Ekle" opens the shared line editor empty, and "Düzenle" opens the SAME
 * editor prefilled. POST .../approve commits stock per the contract's
 * approvePurchaseInvoice invariants (one transaction, weighted-average cost,
 * batch + custody rows), POST .../cancel reverses without editing history.
 * approved/cancelled invoices are read-only here.
 *
 * WHY A DIALOG INSTEAD OF INLINE EDITING. The previous inline editor put an
 * item picker, unit, quantity, price, VAT and lot/serial inputs in every table
 * row; opening the product dropdown grew the row and shoved the page around,
 * and on a tablet/phone the row could not be operated at all. Editing one line
 * at a time in a viewport-bounded dialog keeps the page stable and lets the
 * editor be the exact same component the new-invoice form uses
 * (PurchaseLineFields) — one field set, one validation, one payload mapping.
 *
 * SAVING A LINE PERSISTS IT. The dialog's Save replaces the invoice's line set
 * through PUT /purchase-invoices/:id (the backend replaces lines wholesale, and
 * recomputes every total server-side) and then re-reads the invoice, so the
 * line, the subtotal, the VAT and the grand total on screen are always the
 * persisted ones. There is therefore no "unsaved edits" state — which also
 * removes the old hazard of pressing Onayla with un-saved edits silently lost.
 * Cancel never calls the API. Every line is re-sent with its unit and serial
 * slots (purchaseLineDraft.ts#lineDraftToPayload); the previous payload
 * omitted both, so a save from this page dropped them.
 *
 * Field names (unitPrice, vatRate, batchLotNo, lineTotal) and the lowercase
 * status enum are copied from the actual server/src/routes/purchaseInvoices.ts
 * + schema.prisma PurchaseInvoiceItem model.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams, useNavigate } from 'react-router-dom';
import { ArrowLeft, Plus, Pencil, Trash2, CheckCircle2, Ban, Printer, Loader2 } from 'lucide-react';
import { purchaseInvoiceService, inventoryService, inventoryCustodyService } from '../../services/api';
import { useClinicPreferences } from '../../context/ClinicPreferencesContext';
import { useClinic } from '../../context/ClinicContext';
import { useAuth } from '../../context/AuthContext';
import ModuleNotEntitled, { isModuleNotEntitledError } from '../../components/inventory/ModuleNotEntitled';
import ConfirmDialog from '../../components/common/ConfirmDialog';
import { canPrintInventoryLabels, canTransferInventoryCustody } from '../../utils/permissions';
import { printCustodyLabels, labelErrorMessageKey } from '../../components/inventory/labelPrinting';
import PurchaseReceiptLabelSelectionModal from '../../components/inventory/PurchaseReceiptLabelSelectionModal';
import PurchaseInvoiceLineDialog from '../../components/inventory/PurchaseInvoiceLineDialog';
import { InactiveProductBadge } from '../../components/inventory/ProductStatusSection';
import {
  purchaseInvoiceErrorMessageKey,
  purchaseInvoiceErrorLineId,
  purchaseInvoiceErrorLineIndex,
  purchaseInvoiceErrorParams,
} from '../../components/inventory/purchaseInvoiceErrors';
import { newMaterializationRequestId } from '../../components/inventory/unitMaterialization';
import {
  lineVatAmount,
  lineGrossTotal,
  grandTotal,
  invoiceVatTotal,
  invoiceGrandTotal,
} from '../../components/inventory/purchaseInvoiceLines';
import {
  emptyPurchaseLine,
  lineDraftFromDto,
  lineDraftToPayload,
  type PurchaseLineDraft,
  type PurchaseLineItemMeta,
} from '../../components/inventory/purchaseLineDraft';
import type { PurchaseInvoiceDto, PurchaseInvoiceLineDto, PurchaseReceiptLabelRecordDto } from '../../components/inventory/inventoryApiTypes';
import { getLocalizedErrorMessage } from '../../utils/errors';

/** Which line the dialog is editing, or that it is adding one. */
type LineDialogState = { mode: 'add' } | { mode: 'edit'; index: number };

export default function PurchaseInvoiceDetail() {
  const { t } = useTranslation(['inventory', 'common']);
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { formatCurrency, formatDate, formatCalendarDate } = useClinicPreferences();
  const { selectedClinicId } = useClinic();

  const [invoice, setInvoice] = useState<PurchaseInvoiceDto | null>(null);
  const [lines, setLines] = useState<PurchaseInvoiceLineDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [showCancelForm, setShowCancelForm] = useState(false);
  const [lineDialog, setLineDialog] = useState<LineDialogState | null>(null);
  const [openingLine, setOpeningLine] = useState<number | null>(null);
  const [deleteIndex, setDeleteIndex] = useState<number | null>(null);
  /** Item metadata by id (units, tracking type) for the line dialog, seeded when a line is opened. */
  const itemMeta = useRef(new Map<string, PurchaseLineItemMeta>());
  // EPIC-05-INV-PROC-CONSISTENCY-001 (Group E) — which line a fail-closed
  // approval refusal named, so it can be scrolled into view and highlighted
  // instead of leaving the operator to guess which row is incomplete.
  const [highlightedLineId, setHighlightedLineId] = useState<string | null>(null);
  const rowNodes = useRef(new Map<string, HTMLElement>());
  const registerRow = useCallback(
    (lineId: string | undefined) => (node: HTMLElement | null) => {
      if (!lineId) return;
      if (node) rowNodes.current.set(lineId, node);
      else rowNodes.current.delete(lineId);
    },
    [],
  );
  const focusLine = useCallback((lineId: string | undefined) => {
    if (!lineId) return;
    setHighlightedLineId(lineId);
    const node = rowNodes.current.get(lineId);
    if (node && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'center' });
  }, []);

  /**
   * EPIC-05-TRACE-UNIT-001-R1, PRODUCTION FINDING D — "print THIS delivery's
   * labels" without leaving the invoice.
   *
   * `receiptLabelRecords` is null until the lookup has answered: null means
   * "not asked yet" (or the role/status makes the question moot), an empty
   * array means "this delivery materialized no printable parcel", and those
   * two must not render the same way — the second is a real, honest empty
   * state.
   *
   * ROUND 4 (EPIC-05-INV-PROC-CONSISTENCY-001, Additional Defect A) — this
   * used to hold only the resolved ids and print all of them unconditionally
   * the moment the button was clicked, with no selection step: an operator
   * whose delivery's expanded label count exceeded the server's 240-per-
   * request cap met a generic refusal with no way to recover except closing
   * the screen. The full records (each carrying the SERVER's own labelCount)
   * are now kept so PurchaseReceiptLabelSelectionModal can let the operator
   * choose a subset before ever sending the request.
   */
  const { user } = useAuth();
  const canPrintLabels = canPrintInventoryLabels(user);
  const canMaterializeUnits = canTransferInventoryCustody(user);
  const [receiptLabelRecords, setReceiptLabelRecords] = useState<PurchaseReceiptLabelRecordDto[] | null>(null);
  const [showLabelSelection, setShowLabelSelection] = useState(false);
  const [printing, setPrinting] = useState(false);

  // G1-PRELAUNCH-AUDIT-002-R1: cleared before fetch (see PatientDetail) —
  // `invoice` must not survive a failed refetch, since the render gate below
  // is `if (loading || !invoice)`: once `loading` flips back to false a
  // non-cleared `invoice` from the PREVIOUS clinic would render even though
  // the fetch for the new clinic never succeeded.
  //
  // R2 (controller review): `requestEpochRef` closes the remaining gap — a
  // slower OLD-clinic fetch can still resolve after a faster NEW-clinic one
  // and overwrite it. Same house pattern as ProDashboard.tsx/CustodyBoard.tsx.
  const requestEpochRef = useRef(0);
  const load = useCallback(async () => {
    if (!id) return;
    const epoch = ++requestEpochRef.current;
    setLoading(true);
    setError(null);
    setInvoice(null);
    setLines([]);
    setReceiptLabelRecords(null);
    setShowCancelForm(false);
    setCancelReason('');
    setLineDialog(null);
    setDeleteIndex(null);
    try {
      const invRes = await purchaseInvoiceService.getById(id);
      if (epoch !== requestEpochRef.current) return;
      const inv: PurchaseInvoiceDto = invRes.data;
      setInvoice(inv);
      setLines(inv.items ?? []);
    } catch (err: any) {
      if (epoch !== requestEpochRef.current) return;
      if (isModuleNotEntitledError(err)) { setModuleDisabled(true); return; }
      // 404/403: the id may belong to the clinic we just switched away
      // from — route back to the list instead of leaving a dead-end panel.
      const status = err?.response?.status;
      if (status === 404 || status === 403) {
        navigate('/inventory/purchase-invoices');
        return;
      }
      setError(getLocalizedErrorMessage(err, t('inventory:errors.saveFailed')));
    } finally {
      if (epoch === requestEpochRef.current) setLoading(false);
    }
  }, [id, t, navigate, selectedClinicId]);

  useEffect(() => { load(); }, [load]);

  /**
   * Re-read the invoice IN PLACE after a line save/delete. Unlike load() this
   * does not blank the page, so the operator keeps their scroll position and
   * the totals simply update to the persisted, server-computed figures.
   */
  const refreshInvoice = useCallback(async () => {
    if (!id) return;
    const invRes = await purchaseInvoiceService.getById(id);
    const inv: PurchaseInvoiceDto = invRes.data;
    setInvoice(inv);
    setLines(inv.items ?? []);
  }, [id]);

  const isDraft = invoice?.status === 'draft';
  const isApproved = invoice?.status === 'approved';

  /**
   * Asks which custody parcels THIS invoice materialized.
   *
   * The backend resolves them from the RECEIVE event's
   * `purchase_invoice:<id>` provenance — never by item, date or recency — and
   * the answer is a list of ALREADY-PERSISTED parcels. Nothing is created:
   * an approved delivery whose units exist answers with them; anything else
   * answers an empty list, which the UI reports honestly rather than
   * "fixing" by minting parcels.
   *
   * Run only for an APPROVED invoice and only for a role that may print, so
   * no request is made that would 403 or be pointless. The route re-enforces
   * both regardless.
   */
  useEffect(() => {
    if (!id || !isApproved || !canPrintLabels) {
      setReceiptLabelRecords(null);
      return;
    }
    let cancelled = false;
    inventoryCustodyService
      .getPurchaseReceiptLabelRecords(id)
      .then((res) => {
        if (!cancelled) setReceiptLabelRecords(res.data?.records ?? []);
      })
      .catch(() => {
        // A failed lookup hides the action rather than offering a button that
        // cannot work; the invoice itself is unaffected.
        if (!cancelled) setReceiptLabelRecords(null);
      });
    return () => { cancelled = true; };
  }, [id, isApproved, canPrintLabels]);

  /**
   * Prints exactly the SELECTED records, through the SAME canonical label
   * endpoint the custody board uses — never the whole delivery unconditionally,
   * and never an id the operator did not tick (PurchaseReceiptLabelSelectionModal
   * only ever hands back a subset of the SERVER-resolved records).
   *
   * The INVOICE is never reloaded: nothing this does changes the delivery, its
   * lines or its totals, and no stock moves. What R4 added — the first print
   * of an aggregate parcel materializing the individual identities it
   * describes — happens on the CUSTODY rows, not on the invoice, and the
   * receipt's own parcel list is resolved fresh each time this screen opens.
   * Printing again reprints the same codes, forever.
   */
  const printReceiptLabels = async (selectedIds: string[]) => {
    if (selectedIds.length === 0) return;
    setPrinting(true);
    setError(null);
    try {
      await printCustodyLabels(selectedIds, newMaterializationRequestId());
      setShowLabelSelection(false);
    } catch (err: any) {
      setError(t(await labelErrorMessageKey(err)));
    } finally {
      setPrinting(false);
    }
  };

  /**
   * A line's facts in the shape purchaseInvoiceLines.ts's shared money
   * functions take (they were written for the create form's text-input state;
   * this page holds persisted numbers, so quantity/unitPrice are stringified
   * for the call). Reusing these — rather than a second copy of the rounding
   * rule — is what makes this screen's numbers agree with what the backend
   * actually persists (US-05.4-E2E131-VAT-001-R1).
   */
  const lineFacts = (line: PurchaseInvoiceLineDto) => ({
    quantity: String(line.quantity),
    unitPrice: String(line.unitPrice),
    vatRate: line.vatRate ?? 0,
  });

  /** A line's VAT amount, cent-rounded the same way computeTotals rounds it. */
  const lineVat = (line: PurchaseInvoiceLineDto): number => lineVatAmount(lineFacts(line)) ?? 0;

  /**
   * A line's gross total. For a DRAFT this is derived from the persisted
   * quantity/unitPrice/vatRate with the shared cent-rounding contract; for an
   * approved/cancelled invoice it is instead the exact persisted `lineTotal` —
   * that figure is the historical record and must never be recomputed.
   */
  const lineGross = (line: PurchaseInvoiceLineDto): number =>
    isDraft ? (lineGrossTotal(lineFacts(line)) ?? 0) : (line.lineTotal ?? 0);

  /**
   * Header subtotal/VAT/grand total. A DRAFT derives these from its persisted
   * lines with the same cent-rounding contract as backend computeTotals (the
   * dialog re-reads the invoice after every save, so this always reflects the
   * saved lines). An approved/cancelled invoice is read-only, so it keeps
   * showing the persisted, authoritative invoice.subtotal/vatAmount/total.
   */
  const headerSubtotal = isDraft ? grandTotal(lines.map(lineFacts)) : (invoice?.subtotal ?? 0);
  const headerVatTotal = isDraft ? invoiceVatTotal(lines.map(lineFacts)) : (invoice?.vatAmount ?? 0);
  const headerTotal = isDraft ? invoiceGrandTotal(lines.map(lineFacts)) : (invoice?.total ?? 0);

  /** Every persisted line as an editable draft, in order. */
  const draftLines = (): PurchaseLineDraft[] => lines.map(lineDraftFromDto);

  /**
   * EPIC-05-INV-PROC-CONSISTENCY-001 (Group E) — never render
   * `err.response.data.error` (the backend's raw English diagnostic, e.g. a
   * "Line <UUID> is for a LOT-tracked item..." message) verbatim. The backend
   * already answers with a stable `code`; this maps it to a localized key and,
   * when the refusal names a specific line, scrolls/highlights that row.
   */
  const reportPurchaseInvoiceError = (err: any) => {
    setHighlightedLineId(null);
    // parseLines's own refusals (PURCHASE_INVOICE_LINE_INVALID/
    // _TRACEABILITY_INVALID) name a 0-based INDEX into the submitted array,
    // not a persisted line id — resolved back to this screen's own `lines`
    // state so the same highlight/scroll behavior applies either way.
    const lineIndex = purchaseInvoiceErrorLineIndex(err);
    const lineId = purchaseInvoiceErrorLineId(err) ?? (lineIndex != null ? lines[lineIndex]?.id : undefined);
    const itemName = lineId ? lines.find((l) => l.id === lineId)?.inventoryItem?.name : undefined;
    setError(t(purchaseInvoiceErrorMessageKey(err), { item: itemName || t('inventory:purchaseInvoices.fields.item'), ...purchaseInvoiceErrorParams(err) }));
    if (lineId) focusLine(lineId);
  };

  /**
   * Opens the editor for one existing line. The invoice DTO carries the item's
   * id, name and tracking type but not its unit configuration, so the item is
   * read once to seed the unit choices before the dialog appears. A failed read
   * still opens the dialog — the line keeps its own unit and every other field;
   * only the unit picker is unavailable.
   */
  const openEdit = async (index: number) => {
    const line = lines[index];
    if (!line) return;
    setError(null);
    setOpeningLine(index);
    try {
      const res = await inventoryService.getById(line.inventoryItemId);
      const item: PurchaseLineItemMeta | undefined = res.data;
      if (item?.id) itemMeta.current.set(item.id, item);
    } catch {
      // Fall through: the dialog degrades to "no unit picker", never to "cannot edit".
    } finally {
      setOpeningLine(null);
    }
    setLineDialog({ mode: 'edit', index });
  };

  /** Persist a full replacement line set, then re-read the invoice in place. */
  const persistLines = async (next: PurchaseLineDraft[]) => {
    if (!id) return;
    setHighlightedLineId(null);
    await purchaseInvoiceService.update(id, { items: next.map(lineDraftToPayload) });
    await refreshInvoice();
  };

  const saveLine = async (draft: PurchaseLineDraft) => {
    if (!lineDialog) return;
    const current = draftLines();
    const next =
      lineDialog.mode === 'edit'
        ? current.map((line, i) => (i === lineDialog.index ? { ...draft, key: line.key } : line))
        : [...current, draft];
    try {
      await persistLines(next);
    } catch (err: any) {
      if (isModuleNotEntitledError(err)) setModuleDisabled(true);
      throw err; // the dialog shows the translated error and stays open
    }
    setLineDialog(null);
  };

  const deleteLine = async () => {
    if (deleteIndex === null) return;
    const next = draftLines().filter((_, i) => i !== deleteIndex);
    setSaving(true);
    setError(null);
    try {
      await persistLines(next);
      setDeleteIndex(null);
    } catch (err: any) {
      setDeleteIndex(null);
      if (isModuleNotEntitledError(err)) setModuleDisabled(true);
      else reportPurchaseInvoiceError(err);
    } finally {
      setSaving(false);
    }
  };

  const approve = async () => {
    if (!id) return;
    setSaving(true);
    setError(null);
    setHighlightedLineId(null);
    try {
      await purchaseInvoiceService.approve(id);
      await load();
    } catch (err: any) {
      if (isModuleNotEntitledError(err)) setModuleDisabled(true);
      else reportPurchaseInvoiceError(err);
    } finally {
      setSaving(false);
    }
  };

  const cancel = async () => {
    if (!id || !cancelReason.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await purchaseInvoiceService.cancel(id, cancelReason.trim());
      setShowCancelForm(false);
      await load();
    } catch (err: any) {
      if (isModuleNotEntitledError(err)) setModuleDisabled(true);
      else reportPurchaseInvoiceError(err);
    } finally {
      setSaving(false);
    }
  };

  if (moduleDisabled) return <ModuleNotEntitled />;
  if (loading || !invoice) {
    return <div className="text-center py-12 text-gray-500 dark:text-gray-400">{t('common:loading')}</div>;
  }

  const editingLine = lineDialog?.mode === 'edit' ? lines[lineDialog.index] : undefined;
  const dialogInitial: PurchaseLineDraft | null = !lineDialog
    ? null
    : lineDialog.mode === 'edit' && editingLine
      ? lineDraftFromDto(editingLine)
      : emptyPurchaseLine();
  const deleteTarget = deleteIndex !== null ? lines[deleteIndex] : undefined;
  // The backend refuses an empty line set (parseLines: "items must be a
  // non-empty array"), so the last remaining line cannot be deleted here — a
  // draft with no lines is cancelled, not emptied.
  const canDeleteLines = lines.length > 1;

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={() => navigate(-1)}
          className="p-2 rounded-lg text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700"
        >
          <ArrowLeft size={18} />
        </button>
        <div className="flex-1 min-w-0">
          <h1 className="text-xl font-bold text-gray-900 dark:text-white break-words">{invoice.invoiceNo}</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400">{formatDate(invoice.invoiceDate)}</p>
        </div>
        <span className="text-xs font-semibold uppercase tracking-wide text-gray-500">
          {t(`inventory:purchaseInvoices.status.${invoice.status}`)}
        </span>
      </div>

      {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}

      {lines.length === 0 ? (
        <div className="card p-8 text-center text-gray-400 text-sm">{t('inventory:purchaseInvoices.noLines')}</div>
      ) : (
        // ONE responsive structure for every width (no table + card duplicate):
        // each line is a row with the product and its actions on top and the
        // figures in an auto-fit grid below. Values are nowrap and every track
        // has a readable minimum, so a 7-digit total can never overlap its
        // neighbour, and the Edit/Delete buttons never leave the row.
        <ul className="space-y-3" data-testid="purchase-invoice-lines">
          {lines.map((line, idx) => {
            const name = line.inventoryItem?.name ?? '';
            const trackingType = line.inventoryItem?.trackingType ?? 'QUANTITY';
            const serials = (line.serialNumbers ?? []).filter((s) => s.trim() !== '');
            return (
              <li
                key={line.id ?? idx}
                ref={registerRow(line.id)}
                data-testid="purchase-invoice-line"
                className={`card p-3 sm:p-4${highlightedLineId && line.id === highlightedLineId ? ' ring-2 ring-red-500' : ''}`}
              >
                <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
                  <div className="min-w-0 flex-1 basis-48">
                    <p className="font-medium text-gray-900 dark:text-white break-words">
                      {name}
                      {isDraft && line.inventoryItem?.isActive === false && (
                        <>
                          {' '}
                          <InactiveProductBadge isActive={false} />
                        </>
                      )}
                    </p>
                    {isDraft && line.inventoryItem?.isActive === false && (
                      <p className="text-xs text-amber-600 dark:text-amber-400">{t('inventory:purchaseInvoices.inactiveLineHint')}</p>
                    )}
                    {trackingType === 'LOT' && (
                      <p className="text-xs text-gray-500 dark:text-gray-400 break-words">
                        {t('inventory:batches.fields.lotNo')}: {line.batchLotNo || '—'}
                        {line.manufactureDate ? ` · ${t('inventory:batches.fields.manufactureDate')}: ${formatCalendarDate(line.manufactureDate)}` : ''}
                        {line.expiryDate ? ` · ${t('inventory:batches.fields.expiryDate')}: ${formatCalendarDate(line.expiryDate)}` : ''}
                      </p>
                    )}
                    {trackingType === 'SERIALIZED' && (
                      <p className="text-xs text-gray-500 dark:text-gray-400 break-words">
                        {t('inventory:batches.fields.serialNo')}: {serials.length > 0 ? serials.join(', ') : line.serialNo || '—'}
                      </p>
                    )}
                  </div>
                  {isDraft && (
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => void openEdit(idx)}
                        disabled={saving || openingLine !== null}
                        aria-label={t('inventory:purchaseInvoices.editLine', { index: idx + 1 })}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50"
                      >
                        {openingLine === idx ? <Loader2 size={14} className="animate-spin" /> : <Pencil size={14} />}
                        {t('inventory:purchaseInvoices.editLineButton')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setDeleteIndex(idx)}
                        disabled={saving || !canDeleteLines}
                        title={canDeleteLines ? undefined : t('inventory:purchaseInvoices.lineDialog.lastLineHint')}
                        aria-label={t('inventory:purchaseInvoices.removeLine', { index: idx + 1 })}
                        className="p-2 rounded-lg text-gray-400 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-900/30 disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-gray-400"
                      >
                        <Trash2 size={16} />
                      </button>
                    </div>
                  )}
                </div>

                <dl className="mt-3 grid grid-cols-[repeat(auto-fit,minmax(7.5rem,1fr))] gap-x-4 gap-y-2 text-sm">
                  <div>
                    <dt className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:transaction.fields.quantity')}</dt>
                    <dd className="text-gray-700 dark:text-gray-300 tabular-nums whitespace-nowrap">
                      {line.quantity}{line.unit?.abbreviation ? ` ${line.unit.abbreviation}` : ''}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:purchaseInvoices.fields.unitPrice')}</dt>
                    <dd className="text-gray-700 dark:text-gray-300 tabular-nums whitespace-nowrap">{formatCurrency(line.unitPrice)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:purchaseInvoices.fields.vatRate')}</dt>
                    <dd className="text-gray-700 dark:text-gray-300 tabular-nums whitespace-nowrap">{`%${Math.round((line.vatRate ?? 0) * 100)}`}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:purchaseInvoices.fields.vatAmount')}</dt>
                    <dd className="text-gray-700 dark:text-gray-300 tabular-nums whitespace-nowrap">{formatCurrency(lineVat(line))}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:purchaseInvoices.fields.lineTotal')}</dt>
                    <dd className="font-semibold text-gray-900 dark:text-white tabular-nums whitespace-nowrap">{formatCurrency(lineGross(line))}</dd>
                  </div>
                </dl>
              </li>
            );
          })}
        </ul>
      )}
      {isDraft && (
        <button
          type="button"
          onClick={() => { setError(null); setLineDialog({ mode: 'add' }); }}
          disabled={saving || openingLine !== null}
          className="flex items-center gap-2 text-sm font-medium text-blue-600 dark:text-blue-400 disabled:opacity-50"
        >
          <Plus size={16} /> {t('inventory:purchaseInvoices.addLine')}
        </button>
      )}

      {/* US-05.4-E2E131-VAT-001-R1 — a DRAFT derives headerSubtotal/
          headerVatTotal/headerTotal from its persisted lines with the same
          cent-rounding contract as backend computeTotals (the dialog re-reads
          the invoice after each save). An approved/cancelled invoice is
          read-only, so these fall back to the loaded invoice DTO's persisted,
          authoritative figures (routes/purchaseInvoices.ts#computeTotals).
          Wrapping flex + nowrap values: a 7-digit total never overlaps. */}
      <div data-testid="purchase-invoice-totals" className="flex flex-wrap justify-end gap-x-6 gap-y-1 text-sm text-gray-600 dark:text-gray-300">
        <span className="whitespace-nowrap">{t('inventory:purchaseInvoices.fields.subtotal')}: <span className="font-medium text-gray-900 dark:text-white tabular-nums">{formatCurrency(headerSubtotal)}</span></span>
        <span className="whitespace-nowrap">{t('inventory:purchaseInvoices.fields.vatTotal')}: <span className="font-medium text-gray-900 dark:text-white tabular-nums">{formatCurrency(headerVatTotal)}</span></span>
        <span className="whitespace-nowrap">{t('inventory:purchaseInvoices.fields.grandTotal')}: <span className="font-semibold text-gray-900 dark:text-white tabular-nums">{formatCurrency(headerTotal)}</span></span>
      </div>

      {isDraft && (
        <div className="flex flex-col sm:flex-row gap-3">
          <button onClick={approve} disabled={saving || lines.length === 0} className="flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold rounded-lg bg-green-600 text-white hover:bg-green-700 disabled:opacity-50">
            <CheckCircle2 size={16} /> {t('inventory:purchaseInvoices.approve')}
          </button>
          <button onClick={() => setShowCancelForm((v) => !v)} disabled={saving} className="flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg border border-red-300 dark:border-red-800 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 disabled:opacity-50">
            <Ban size={16} /> {t('inventory:purchaseInvoices.cancel')}
          </button>
        </div>
      )}

      {lineDialog && dialogInitial && (
        <PurchaseInvoiceLineDialog
          mode={lineDialog.mode}
          initial={dialogInitial}
          index={lineDialog.mode === 'edit' ? lineDialog.index : lines.length}
          otherLines={draftLines().filter((_, i) => !(lineDialog.mode === 'edit' && i === lineDialog.index))}
          itemMeta={itemMeta}
          onSave={saveLine}
          errorMessage={(err) => t(purchaseInvoiceErrorMessageKey(err), { item: t('inventory:purchaseInvoices.fields.item'), ...purchaseInvoiceErrorParams(err) })}
          onClose={() => setLineDialog(null)}
        />
      )}

      <ConfirmDialog
        open={deleteIndex !== null}
        title={t('inventory:purchaseInvoices.deleteLineConfirm.title')}
        body={t('inventory:purchaseInvoices.deleteLineConfirm.body', { item: deleteTarget?.inventoryItem?.name ?? '' })}
        confirmLabel={t('inventory:purchaseInvoices.deleteLineConfirm.confirm')}
        cancelLabel={t('common:cancel')}
        loading={saving}
        onConfirm={() => void deleteLine()}
        onCancel={() => setDeleteIndex(null)}
      />

      {showCancelForm && (
        <div className="card p-4 space-y-3">
          <label className="block text-sm font-medium text-gray-700 dark:text-gray-300">{t('inventory:purchaseInvoices.cancelReasonLabel')}</label>
          <input
            type="text"
            value={cancelReason}
            onChange={(e) => setCancelReason(e.target.value)}
            className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
          />
          <button onClick={cancel} disabled={saving || !cancelReason.trim()} className="px-4 py-2 text-sm font-semibold rounded-lg bg-red-600 text-white hover:bg-red-700 disabled:opacity-50">
            {t('inventory:purchaseInvoices.confirmCancel')}
          </button>
        </div>
      )}

      {invoice.status === 'cancelled' && (
        <p className="text-sm text-red-600 dark:text-red-400">{t('inventory:purchaseInvoices.cancelledNotice')}</p>
      )}
      {invoice.status === 'approved' && (
        <p className="text-sm text-green-600 dark:text-green-400">{t('inventory:purchaseInvoices.approvedNotice')}</p>
      )}

      {/* ── This delivery's labels (EPIC-05-TRACE-UNIT-001-R1, finding D) ──
          Appears only on an APPROVED invoice and only for a role holding
          `inventory.location.read` (the same gate the custody board and the
          label endpoint use). Nothing here creates a parcel or a code: the
          count is the parcels the RECEIPT already materialized, and the sheet
          carries their already-persisted identifiers. Printing it twice is a
          reprint of the same codes, which is why the button says "yazdır" and
          never "oluştur". */}
      {isApproved && canPrintLabels && receiptLabelRecords !== null && (
        <div data-testid="receipt-label-bar" className="card p-4 flex flex-col sm:flex-row sm:items-center gap-3">
          <div className="flex-1">
            <p className="text-sm font-medium text-gray-900 dark:text-white">
              {t('inventory:labels.receipt.title')}
            </p>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              {receiptLabelRecords.length > 0
                ? t('inventory:labels.receipt.count', { count: receiptLabelRecords.length })
                : t('inventory:labels.receipt.empty')}
            </p>
            {receiptLabelRecords.length > 0 && (
              <p className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:labels.reprintHint')}</p>
            )}
          </div>
          {receiptLabelRecords.length > 0 && (
            <button
              type="button"
              onClick={() => setShowLabelSelection(true)}
              disabled={printing}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {printing ? <Loader2 size={16} className="animate-spin" /> : <Printer size={16} />}
              {t('inventory:labels.receipt.print')}
            </button>
          )}
        </div>
      )}

      {showLabelSelection && receiptLabelRecords && (
        <PurchaseReceiptLabelSelectionModal
          records={receiptLabelRecords}
          canMaterializeUnits={canMaterializeUnits}
          printing={printing}
          onClose={() => setShowLabelSelection(false)}
          onPrint={printReceiptLabels}
        />
      )}

      {/* EPIC-05-INV-PROC-CONSISTENCY-001 (round 4, Additional Defect B) — this
          secondary text link had the SAME hardcoded-path bug as the arrow
          above; both are "in-page Back" and must behave identically to
          browser Back, which already restores the list's URL-based filter
          state correctly. */}
      <button onClick={() => navigate(-1)} className="text-sm text-gray-400 hover:text-gray-600 dark:hover:text-gray-200">
        {t('common:back')}
      </button>
    </div>
  );
}
