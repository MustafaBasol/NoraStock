/**
 * ScanInput.tsx — the keyboard-wedge scan surface (US-05.5). USB/Bluetooth 2D
 * scanners behave as keyboards: they type a code fast and press Enter. This
 * input:
 *   - auto-focuses on mount and re-focuses itself after every scan without
 *     the user clicking, surviving the surrounding list re-rendering (the
 *     buffer and DOM node live in refs, not React state, so a parent re-render
 *     from a resolved scan never resets the field or drops focus);
 *   - accepts a burst of characters terminated by Enter and classifies it via
 *     scanBurstDetector so callers can tell a scanner submission apart from
 *     slow human typing;
 *   - always submits on Enter regardless of burst/human classification —
 *     manual barcode entry (typed slowly, then Enter) must work too.
 *
 * G1-USER-REPORTED-UX-20260923-001 #5 — focus ownership. Every reclaim path
 * (blur, window focus, tab visibility) used to re-focus this field
 * unconditionally. Global search opens and focuses its own input ~50ms after
 * the shortcut; the blur reclaim fired in the same window and won, so text
 * typed or pasted into global search landed here instead — and the same
 * happened to any field inside a modal. A reclaim now only happens when
 * nothing else owns the keyboard (see canReclaimFocus), and a DOM observer
 * resumes scanning once a covering dialog/overlay is dismissed.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScanLine } from 'lucide-react';
import { ScanKeystrokeBuffer } from './scanBurstDetector';

export interface ScanInputProps {
  onScan: (code: string, meta: { isBurst: boolean }) => void;
  /** Disables the field entirely (e.g. the workspace has been torn down). Does NOT throttle during network calls — scans should keep queuing. */
  disabled?: boolean;
  autoFocus?: boolean;
  className?: string;
  /**
   * EPIC-05-PROD-REMEDIATION-BATCH-002 (Defect A) — whether a blur reclaims
   * focus after 50ms (see handleBlur below). Defaults to true, preserving the
   * exact pre-existing behavior for a scanner-only screen (ScanWorkspace):
   * the field is the ONLY input on the page, so winning back focus after any
   * blur is correct there — there is nothing else the operator could be
   * trying to type into.
   *
   * A MIXED-input screen (PhysicalCountWorkspace: item search, counted
   * quantity, reconciliation reason all coexist with this field) must pass
   * `false` — production found the same reclaim yanking focus away from
   * those fields within 50ms of every click, making manual keyboard entry
   * practically unusable. Mount-time autoFocus and the window-focus/
   * visibilitychange reclaim (tab away and back) are UNCHANGED by this prop
   * either way — only the per-blur reclaim is caller-controlled. An explicit
   * click back into this field still focuses and scans/types normally.
   */
  reclaimFocusOnBlur?: boolean;
}

/** Anything that accepts typed text on its own. */
function isEditable(el: Element | null): boolean {
  if (!el || !(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return true;
  if (el instanceof HTMLInputElement) {
    return !['button', 'checkbox', 'radio', 'submit', 'reset', 'file', 'image', 'range', 'color'].includes(el.type);
  }
  return false;
}

const DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]';

/**
 * True when a dialog, or any overlay painted on top of the scan field (many
 * of this app's modals are plain `fixed inset-0` divs with no dialog role),
 * is open. The occlusion probe is skipped where layout is unavailable
 * (jsdom has no elementFromPoint), falling back to the role check alone.
 */
function isCoveredByDialog(input: HTMLInputElement): boolean {
  const dialogs = Array.from(document.querySelectorAll(DIALOG_SELECTOR));
  if (dialogs.some((dialog) => !dialog.contains(input))) return true;
  if (typeof document.elementFromPoint !== 'function') return false;
  const rect = input.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return false;
  const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
  return top !== null && top !== input && !input.contains(top);
}

/**
 * Whether the scan field may take focus back right now. Never from another
 * control that accepts text (global search, a filter, a modal's field), never
 * from anything inside a dialog, and never while a dialog/overlay covers the
 * field. A plain button on the page (e.g. a row's "remove") does NOT keep
 * focus: on this scanner-first screen leaving it focused would let the next
 * scan's Enter click it again, so the original reclaim still applies there.
 */
export function canReclaimFocus(input: HTMLInputElement | null): boolean {
  if (!input || input.disabled || !input.isConnected) return false;
  const active = document.activeElement;
  if (active && active !== input && active !== document.body && active !== document.documentElement) {
    if (isEditable(active)) return false;
    if (active.closest(DIALOG_SELECTOR)) return false;
  }
  return !isCoveredByDialog(input);
}

export default function ScanInput({
  onScan,
  disabled = false,
  autoFocus = true,
  className = '',
  reclaimFocusOnBlur = true,
}: ScanInputProps) {
  const { t } = useTranslation('inventory');
  const inputRef = useRef<HTMLInputElement>(null);
  const bufferRef = useRef(new ScanKeystrokeBuffer());
  const [lastCode, setLastCode] = useState<string | null>(null);
  /** Set when the pending buffer came (partly) from a paste — never a scanner burst. */
  const pastedRef = useRef(false);

  const refocus = useCallback(() => {
    if (disabled) return;
    // Deferred so it wins any race against a click handler triggered by the
    // scan that just completed (e.g. a "remove" button on the new list row).
    // Re-checked at fire time: whatever opened in the meantime (global
    // search, a modal) keeps the keyboard.
    requestAnimationFrame(() => {
      const input = inputRef.current;
      if (input && canReclaimFocus(input)) input.focus({ preventScroll: true });
    });
  }, [disabled]);

  useEffect(() => {
    if (autoFocus) refocus();
  }, [autoFocus, refocus]);

  // Tablets/phones re-show the page (screen wake, app switch back) without
  // remounting this component — reclaim focus so the wedge keeps working.
  useEffect(() => {
    const handleWindowFocus = () => refocus();
    window.addEventListener('focus', handleWindowFocus);
    document.addEventListener('visibilitychange', handleWindowFocus);
    return () => {
      window.removeEventListener('focus', handleWindowFocus);
      document.removeEventListener('visibilitychange', handleWindowFocus);
    };
  }, [refocus]);

  // Resume scanning after a dialog/overlay closes. Dismissal (Escape, a close
  // button, picking a global-search result) unmounts the element that held
  // focus, which leaves focus on <body> WITHOUT a blur on this field — so the
  // blur reclaim below never sees it. Observe the DOM instead and reclaim once
  // nothing owns the keyboard, coalesced to one check per frame. Scanner-first
  // screens only: a mixed-input screen opts out via reclaimFocusOnBlur.
  useEffect(() => {
    if (!reclaimFocusOnBlur || disabled || typeof MutationObserver === 'undefined') return undefined;
    let scheduled = false;
    const observer = new MutationObserver(() => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        const input = inputRef.current;
        if (input && document.activeElement !== input && canReclaimFocus(input)) {
          input.focus({ preventScroll: true });
        }
      });
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [reclaimFocusOnBlur, disabled]);

  const submit = useCallback(() => {
    const result = bufferRef.current.submit();
    const wasPasted = pastedRef.current;
    pastedRef.current = false;
    if (inputRef.current) inputRef.current.value = '';
    // VERBATIM — EPIC-05-AIDC-001E-R5. `result.code` is the buffered printable
    // characters exactly as typed, Enter excluded (it is the out-of-band
    // submit trigger, never buffered — see ScanKeystrokeBuffer). A legal HIBC
    // message's Modulo-43 check character can be SPACE, so it must reach
    // `onScan` unmodified. The emptiness check below reads a TRIMMED copy —
    // rejecting a whitespace-only submission — without replacing what is
    // actually submitted.
    if (result.code.trim().length === 0) return;
    setLastCode(result.code);
    onScan(result.code, { isBurst: wasPasted ? false : result.isBurst });
    refocus();
  }, [onScan, refocus]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
      return;
    }
    // A shortcut chord (Ctrl+K opens global search) is not a character: it
    // must not leave a stray "k" in front of the next scan. AltGr arrives as
    // Ctrl+Alt on Windows and DOES type characters a wedge scanner may emit
    // on a Turkish Q layout ('$' is AltGr+4), so Ctrl+Alt still counts.
    if ((e.ctrlKey || e.metaKey) && !e.altKey) return;
    // Track only single printable characters for burst timing — ignore Shift,
    // Backspace, arrow keys, etc. so they don't skew the interval measurement.
    if (e.key.length === 1) {
      bufferRef.current.push(e.key, performance.now());
    }
  };

  // A paste fires no keydown, so pasted text reached the field's value but
  // not the keystroke buffer, and Enter then submitted nothing. Feed it to
  // the buffer verbatim (like typed characters) and mark it so it is never
  // reported as a scanner burst. A trailing line break (a cell copied from a
  // sheet) is the submit trigger, not part of the code — same as Enter.
  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData('text/plain');
    if (!text) return;
    const lines = text.split(/\r\n|\r|\n/);
    const now = performance.now();
    for (const char of lines[0]) bufferRef.current.push(char, now);
    pastedRef.current = true;
    if (lines.length > 1) {
      e.preventDefault();
      submit();
    }
  };

  const handleBlur = () => {
    if (disabled || !reclaimFocusOnBlur) return;
    // Give a same-screen button click (e.g. "remove row") a chance to
    // register before reclaiming focus, so the wedge stays live without the
    // user ever needing to click back into the field.
    window.setTimeout(refocus, 50);
  };

  return (
    <div className={className}>
      <label htmlFor="inventory-scan-input" className="sr-only">
        {t('scan.inputLabel')}
      </label>
      <div className="relative">
        <ScanLine size={20} className="absolute left-4 top-1/2 -translate-y-1/2 text-blue-500 pointer-events-none" />
        <input
          id="inventory-scan-input"
          ref={inputRef}
          type="text"
          inputMode="text"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          disabled={disabled}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onBlur={handleBlur}
          placeholder={t('scan.inputPlaceholder')}
          data-testid="scan-input"
          className="w-full pl-11 pr-4 py-4 text-lg font-mono border-2 border-blue-300 dark:border-blue-700 rounded-xl bg-blue-50/40 dark:bg-blue-950/20 text-gray-900 dark:text-white focus:outline-none focus:ring-4 focus:ring-blue-200 dark:focus:ring-blue-900 disabled:opacity-50"
        />
      </div>
      {lastCode && (
        <p className="mt-1.5 text-xs text-gray-400">{t('scan.lastScanned', { code: lastCode })}</p>
      )}
    </div>
  );
}
