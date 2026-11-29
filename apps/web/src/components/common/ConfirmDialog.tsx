import React, { useEffect, useId, useRef } from 'react';
import { Loader2, Trash2 } from 'lucide-react';

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  body: React.ReactNode;
  warnings?: string[];
  confirmLabel: string;
  /**
   * Omit for an informational / acknowledgement dialog: exactly ONE action is
   * rendered (the confirm button), the dialog is exposed as `alertdialog`, and
   * Escape / backdrop dismiss through `onConfirm`, so `onCancel` is optional.
   */
  cancelLabel?: string;
  loading?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  variant?: 'danger' | 'default';
  onConfirm: () => void;
  onCancel?: () => void;
}

/**
 * Shared confirmation dialog for destructive/irreversible actions.
 * Replaces ad-hoc window.confirm() / one-off inline modals across the app.
 */
const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  open,
  title,
  body,
  warnings,
  confirmLabel,
  cancelLabel,
  loading = false,
  disabled = false,
  disabledReason,
  variant = 'danger',
  onConfirm,
  onCancel,
}) => {
  const singleAction = cancelLabel === undefined;
  const dismiss = () => (singleAction ? onConfirm() : onCancel?.());
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);

  const handleTabTrap = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return;
    const panel = dialogRef.current;
    if (!panel) return;
    const nodes = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE));
    if (nodes.length === 0) {
      event.preventDefault();
      panel.focus();
      return;
    }
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === panel)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  useEffect(() => {
    if (!open) return;

    previouslyFocusedRef.current = document.activeElement as HTMLElement | null;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const focusTarget = dialogRef.current?.querySelector<HTMLElement>(
      '[data-autofocus]',
    ) ?? dialogRef.current;
    focusTarget?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !loading) dismiss();
    };
    document.addEventListener('keydown', handleKeyDown);

    // Keyboard focus must not leave the modal (WCAG 2.4.3 / ARIA dialog pattern). The Tab wrap
    // lives on the panel's own onKeyDown; this guard also recovers focus that was already
    // outside (e.g. a pointer click on the backdrop-less page chrome) - but only for the
    // topmost dialog, so nested dialogs do not fight each other.
    const handleFocusIn = (event: FocusEvent) => {
      const panel = dialogRef.current;
      const target = event.target as Node | null;
      if (!panel || !target || panel.contains(target)) return;
      const modals = document.querySelectorAll('[aria-modal="true"]');
      if (modals[modals.length - 1] !== panel) return;
      (panel.querySelector<HTMLElement>('[data-autofocus]') ?? panel).focus();
    };
    document.addEventListener('focusin', handleFocusIn);

    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('focusin', handleFocusIn);
      previouslyFocusedRef.current?.focus?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, loading]);

  if (!open) return null;

  const confirmButtonClasses = variant === 'danger'
    ? 'bg-red-600 hover:bg-red-700 text-white disabled:opacity-50 disabled:cursor-not-allowed'
    : 'btn-primary disabled:opacity-50';

  return (
    <div
      data-testid="confirm-dialog-overlay"
      className="fixed inset-0 !m-0 z-[90] flex items-center justify-center overflow-y-auto bg-black/50 p-4"
      onClick={() => !loading && dismiss()}
    >
      <div
        ref={dialogRef}
        role={singleAction ? 'alertdialog' : 'dialog'}
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        // Viewport-bound panel: header and action bar stay put, only the body scrolls.
        // 100vh is the fallback; the dvh variant wins where supported (mobile browser chrome, zoom).
        className="flex w-full max-w-md max-h-[calc(100vh-2rem)] supports-[height:100dvh]:max-h-[calc(100dvh-2rem)] flex-col overflow-hidden rounded-2xl bg-white dark:bg-gray-800 shadow-2xl outline-none"
        onClick={e => e.stopPropagation()}
        onKeyDown={handleTabTrap}
      >
        <div data-testid="confirm-dialog-header" className="shrink-0 p-4 sm:p-6 border-b border-gray-200 dark:border-gray-700">
          <h2 id={titleId} className="text-lg font-bold text-gray-900 dark:text-white flex items-center gap-2">
            {variant === 'danger' && <Trash2 size={18} className="text-red-500" />}
            {title}
          </h2>
        </div>
        <div data-testid="confirm-dialog-body" className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 sm:p-6 space-y-3">
          <div className="text-sm text-gray-700 dark:text-gray-300">{body}</div>
          {warnings && warnings.length > 0 && (
            <div className="p-3 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 rounded-lg text-xs text-amber-800 dark:text-amber-300 space-y-1">
              {warnings.map((w, i) => <p key={i}>{w}</p>)}
            </div>
          )}
          {disabled && disabledReason && (
            <div className="p-3 bg-gray-50 dark:bg-gray-700/40 border border-gray-200 dark:border-gray-600 rounded-lg text-xs text-gray-600 dark:text-gray-300">
              {disabledReason}
            </div>
          )}
        </div>
        <div data-testid="confirm-dialog-footer" className="shrink-0 px-4 sm:px-6 py-4 border-t border-gray-200 dark:border-gray-700 flex flex-wrap justify-end gap-3">
          {!singleAction && (
            <button
              onClick={onCancel}
              disabled={loading}
              className="px-4 py-2 text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg transition-colors disabled:opacity-50"
            >
              {cancelLabel}
            </button>
          )}
          <button
            onClick={onConfirm}
            data-autofocus={singleAction ? '' : undefined}
            disabled={loading || disabled}
            className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${confirmButtonClasses}`}
          >
            {loading ? <Loader2 size={14} className="animate-spin" /> : (variant === 'danger' && <Trash2 size={14} />)}
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
};

export default ConfirmDialog;
