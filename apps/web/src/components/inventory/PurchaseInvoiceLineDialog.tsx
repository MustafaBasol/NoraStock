/**
 * PurchaseInvoiceLineDialog.tsx — EPIC-05-UX-CONV-001 (user-test remediation).
 *
 * The Add-line / Edit-line dialog of a DRAFT purchase invoice. It hosts the
 * shared PurchaseLineFields editor (the same one the "Yeni Alış Faturası" form
 * renders inline), so a line is edited with identical fields, validation and
 * money maths on both surfaces.
 *
 * ── CONTRACT ─────────────────────────────────────────────────────────────
 * - Works on a COPY of the line. Cancel / Escape / backdrop / X never call
 *   `onSave`, so nothing about the invoice can change unless Save succeeds.
 * - Validation is the invoice-level validator (purchaseInvoiceLines.ts) run
 *   over the candidate line set, so cross-line rules (duplicate QUANTITY item,
 *   duplicate lot, duplicate serial) hold exactly as they do at create time.
 * - `onSave` persists and may reject; the dialog stays open and shows the
 *   translated error, so a refused save never loses the operator's input.
 *
 * ── VIEWPORT ─────────────────────────────────────────────────────────────
 * A dvh-bounded flex column (PaymentForm / F4-PAYMENT-UI-001 pattern): header
 * and footer are pinned, the body is the only scroll container, so Save and
 * Cancel are reachable on a short phone or a landscape tablet. The product
 * dropdown is absolutely positioned INSIDE the body, so it can never escape
 * the dialog or grow the page behind it; the background page is scroll-locked.
 *
 * ── KEYBOARD / FOCUS ─────────────────────────────────────────────────────
 * role="dialog" + aria-modal, labelled by its title. Focus moves into the
 * dialog on open, Tab / Shift+Tab wrap inside it, Escape closes (unless a save
 * is in flight), and focus returns to the control that opened it.
 */

import { useCallback, useEffect, useId, useRef, useState, type MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, X } from 'lucide-react';
import PurchaseLineFields from './PurchaseLineFields';
import { validatePurchaseInvoiceDraft, violationFocusKey, type PurchaseLineViolation } from './purchaseInvoiceLines';
import type { PurchaseLineDraft, PurchaseLineItemMeta } from './purchaseLineDraft';
import { translatePurchaseInvoiceError } from './purchaseInvoiceErrors';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface PurchaseInvoiceLineDialogProps {
  mode: 'add' | 'edit';
  /** The line to edit (prefilled), or an empty line for add. Never mutated. */
  initial: PurchaseLineDraft;
  /** Position of this line in the invoice (existing index for edit, lines.length for add). */
  index: number;
  /** Every OTHER line on the invoice, for the cross-line duplicate rules. */
  otherLines: PurchaseLineDraft[];
  itemMeta: MutableRefObject<Map<string, PurchaseLineItemMeta>>;
  /** Persists the line. Rejecting keeps the dialog open with the error shown. */
  onSave: (line: PurchaseLineDraft) => Promise<void>;
  /** Maps a rejected save to a localized message (never the server's raw text). Defaults to the shared inventory error map. */
  errorMessage?: (err: unknown) => string;
  onClose: () => void;
}

export default function PurchaseInvoiceLineDialog({
  mode,
  initial,
  index,
  otherLines,
  itemMeta,
  onSave,
  errorMessage,
  onClose,
}: PurchaseInvoiceLineDialogProps) {
  const { t } = useTranslation(['inventory', 'common']);
  const titleId = useId();
  const errorId = useId();
  const panelRef = useRef<HTMLDivElement>(null);

  const [draft, setDraft] = useState<PurchaseLineDraft>(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [violation, setViolation] = useState<PurchaseLineViolation | null>(null);

  const fieldNodes = useRef(new Map<string, HTMLElement>());
  const registerField = useCallback(
    (key: string) => (node: HTMLElement | null) => {
      if (node) fieldNodes.current.set(key, node);
      else fieldNodes.current.delete(key);
    },
    [],
  );

  const savingRef = useRef(saving);
  savingRef.current = saving;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Scroll lock, initial focus, Escape, and focus restore — see the header.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const panel = panelRef.current;
    const first = panel?.querySelector<HTMLElement>('[data-autofocus]') ?? panel?.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? panel)?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !savingRef.current) onCloseRef.current();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener('keydown', onKeyDown);
      opener?.focus?.();
    };
  }, []);

  const trapTab = (event: React.KeyboardEvent) => {
    if (event.key !== 'Tab') return;
    const nodes = Array.from(panelRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
    if (nodes.length === 0) return;
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === panelRef.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const patch = useCallback((next: Partial<PurchaseLineDraft>) => {
    setDraft((prev) => ({ ...prev, ...next }));
  }, []);

  const focusViolation = (found: PurchaseLineViolation) => {
    const node = fieldNodes.current.get(violationFocusKey(found));
    if (!node) return;
    if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'center' });
    const focusable = node.querySelector<HTMLElement>('input, select, textarea, button');
    (focusable ?? node).focus?.();
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;

    // The invoice-level rules run over the candidate set (this line in its
    // position among the others). Header fields are irrelevant to a line, so
    // placeholders satisfy the header checks that run first.
    const candidate = [...otherLines];
    candidate.splice(Math.min(index, candidate.length), 0, draft);
    const found: PurchaseLineViolation | null = !draft.inventoryItemId
      ? { key: 'inventory:purchaseInvoices.errors.lineRequired', field: 'lineItem', lineIndex: index }
      : validatePurchaseInvoiceDraft({ supplierId: '-', invoiceNo: '-', lines: candidate });
    if (found) {
      setViolation(found);
      setError(t(found.key, found.values));
      requestAnimationFrame(() => focusViolation(found));
      return;
    }

    setViolation(null);
    setError('');
    setSaving(true);
    try {
      await onSave(draft);
    } catch (err: any) {
      setError(errorMessage ? errorMessage(err) : translatePurchaseInvoiceError(err, t, 'inventory:errors.saveFailed'));
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-2 sm:p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="purchase-line-dialog"
        onKeyDown={trapTab}
        className="bg-white dark:bg-gray-800 rounded-xl shadow-xl w-full max-w-2xl max-h-[calc(100dvh-1rem)] sm:max-h-[calc(100dvh-2rem)] flex flex-col overflow-hidden"
      >
        <div className="shrink-0 flex items-center justify-between gap-3 px-4 sm:px-6 pt-4 sm:pt-5 pb-3 border-b border-gray-100 dark:border-gray-700">
          <h2 id={titleId} className="text-base font-semibold text-gray-900 dark:text-white">
            {mode === 'add' ? t('inventory:purchaseInvoices.lineDialog.addTitle') : t('inventory:purchaseInvoices.lineDialog.editTitle')}
          </h2>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            aria-label={t('common:close')}
            className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
          >
            <X size={18} />
          </button>
        </div>

        <form onSubmit={handleSave} className="flex flex-col flex-1 min-h-0">
          <div data-testid="purchase-line-dialog-body" className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 sm:px-6 py-4">
            <PurchaseLineFields
              line={draft}
              index={index}
              onPatch={patch}
              itemMeta={itemMeta}
              registerField={registerField}
              violation={violation}
              errorId={errorId}
            />
          </div>

          {error && (
            <p
              id={errorId}
              role="alert"
              data-testid="purchase-line-dialog-error"
              className="shrink-0 mx-4 sm:mx-6 mb-2 max-h-24 overflow-y-auto text-sm text-red-600 dark:text-red-400"
            >
              {error}
            </p>
          )}

          <div
            data-testid="purchase-line-dialog-actions"
            className="shrink-0 flex justify-end gap-2 px-4 sm:px-6 py-3 border-t border-gray-100 dark:border-gray-700"
          >
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="px-4 py-2 text-sm rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50"
            >
              {t('common:cancel')}
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {saving && <Loader2 size={14} className="animate-spin" />}
              {saving ? t('common:saving') : t('inventory:purchaseInvoices.lineDialog.save')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
