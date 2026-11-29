/**
 * SearchableSelect.tsx — EPIC-05-UX-CONV-002.
 *
 * A type-to-filter combobox for the inventory/procurement surfaces where the
 * option list is DATABASE-BACKED and grows without bound: suppliers,
 * inventory items, staff. A clinic with three thousand stock items cannot be
 * asked to scroll a native `<select>` looking for "Bonding Agent".
 *
 * ── SCOPE ────────────────────────────────────────────────────────────────
 * It lives under components/inventory/ ON PURPOSE. A site-wide Searchable
 * Select / Combobox standardization task exists separately, and this PR is
 * explicitly not it: nothing outside Inventory / Procurement is rewired to
 * use this. When that task lands, this is the component to promote to
 * components/common/ — it was written to be moved, not to be forked.
 *
 * A short, FIXED picklist (status, currency, category, tracking type) keeps
 * its native `<select>`. Searching a five-item enum is friction, not a
 * feature, and a native select is better on mobile than any popover.
 *
 * ── SERVER-SIDE BY DEFAULT ───────────────────────────────────────────────
 * `fetchOptions` is async and is handed the typed query, so filtering
 * happens in the QUERY (`?search=`, bounded by the route's own `limit`) and
 * not by shipping the whole table to the browser to `.filter()` it. Callers
 * that genuinely hold a small, already-loaded array can resolve immediately;
 * the component does not care which.
 *
 * Three things this gets right that a naive debounce does not:
 *   1. LAST WRITE WINS BY REQUEST AGE, NOT BY ARRIVAL. Each fetch carries a
 *      sequence number and a slower earlier response can never overwrite a
 *      faster later one — the classic autocomplete bug where the list ends
 *      up showing results for a prefix of what you typed.
 *   2. THE SELECTED LABEL SURVIVES A SEARCH. `selectedLabel` is rendered
 *      from the caller's own state, so narrowing the option list never blanks
 *      the field, and a value whose row is not in the current page still
 *      displays its name.
 *   3. IT NEVER INVENTS A VALUE. Typing alone changes nothing; only picking
 *      an option (or clearing) calls `onChange`. A half-typed query left in
 *      the box is discarded on close.
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, Loader2, Plus, Search, X } from 'lucide-react';

export interface SearchableOption {
  id: string;
  label: string;
  /** Optional second line — barcode, contact name, remaining stock. */
  sublabel?: string;
  disabled?: boolean;
}

/**
 * Debounce before a keystroke becomes a request. 300 ms sits in the middle of
 * the 250-350 ms band the task specifies: long enough that typing "bonding"
 * is one request rather than seven, short enough that the list feels live.
 */
export const SEARCHABLE_SELECT_DEBOUNCE_MS = 300;

interface Props {
  value: string;
  onChange: (id: string, option: SearchableOption | null) => void;
  /** Resolves the options for a query. Called debounced, and once on open. */
  fetchOptions: (query: string) => Promise<SearchableOption[]>;
  /** Label for the CURRENT value, owned by the caller so it survives filtering. */
  selectedLabel?: string | null;
  placeholder?: string;
  disabled?: boolean;
  /** Shown when the caller's list is legitimately empty (no items exist yet). */
  emptyHint?: string;
  allowClear?: boolean;
  /** Accessible name; use when there is no visible <label htmlFor>. */
  ariaLabel?: string;
  id?: string;
  /** Adds the invalid styling ring without owning the message. */
  invalid?: boolean;
  className?: string;
  /**
   * EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section G) — an optional footer action
   * below the option list ("+ Add new supplier"), for a caller whose entity
   * may not exist yet. Deliberately NOT wired to `onChange`: picking it means
   * "none of these, let me create one", a different outcome than picking an
   * option, so the caller decides what happens (typically: open a nested
   * creation modal) rather than this component guessing at a value.
   */
  createOption?: { label: string; onSelect: () => void };
  /**
   * Opt-in failure state. When set, a `fetchOptions` rejection shows this text
   * (role="alert") instead of the plain empty state, so a caller can tell the
   * user "the lookup failed" rather than "nothing matched". Callers that omit
   * it keep the previous behaviour (a failed lookup renders as empty). Either
   * way the current `value` is untouched — only picking or clearing changes it.
   */
  errorHint?: string;
}

export default function SearchableSelect({
  value,
  onChange,
  fetchOptions,
  selectedLabel,
  placeholder,
  disabled,
  emptyHint,
  allowClear = true,
  ariaLabel,
  id,
  invalid,
  className,
  createOption,
  errorHint,
}: Props) {
  const { t } = useTranslation(['inventory', 'common']);
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const listboxId = `${controlId}-listbox`;

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [options, setOptions] = useState<SearchableOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [highlight, setHighlight] = useState(0);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  /** Monotonic request id — see contract note 1 in this file's header. */
  const requestSeq = useRef(0);
  /** True once unmounted, so a late resolve cannot setState on a dead node. */
  const alive = useRef(true);

  // EPIC-05-PROD-REMEDIATION-BATCH-002-R1 — must RE-ARM `alive` to true on
  // every mount, not just initialize it once via useRef. React 18
  // StrictMode (see src/main.tsx) simulates mount -> cleanup -> remount in
  // development: the cleanup below ran once, permanently latching
  // `alive.current` to false with nothing ever setting it back. Every
  // runFetch()'s `finally` guard (`alive.current && seq === requestSeq.current`)
  // then silently skipped `setLoading(false)` forever after — the component
  // stayed mounted and every request kept succeeding (200), but the
  // "Yükleniyor..." spinner never cleared. Setting it true in the effect
  // body (not just the ref initializer) makes the second StrictMode mount
  // self-heal.
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const runFetch = useCallback(
    async (q: string) => {
      const seq = ++requestSeq.current;
      setLoading(true);
      try {
        const result = await fetchOptions(q);
        // Discard anything that is not the newest request in flight.
        if (!alive.current || seq !== requestSeq.current) return;
        setOptions(result);
        setFailed(false);
        setHighlight(0);
      } catch {
        if (!alive.current || seq !== requestSeq.current) return;
        // A failed lookup shows the empty state, never a stale list that
        // would invite picking an option the server did not just confirm.
        setOptions([]);
        setFailed(true);
      } finally {
        if (alive.current && seq === requestSeq.current) setLoading(false);
      }
    },
    [fetchOptions],
  );

  // Debounced re-query on every keystroke while open. The timer is cleared on
  // unmount and on every change, so a closed popover issues nothing.
  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => { void runFetch(query); }, SEARCHABLE_SELECT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [open, query, runFetch]);

  // Opening fetches immediately (no debounce): the user just asked to see the
  // list and should not wait 300 ms for an empty query's results.
  const openPopover = useCallback(() => {
    if (disabled) return;
    setOpen(true);
    setQuery('');
    void runFetch('');
    // Focus after the input exists.
    setTimeout(() => inputRef.current?.focus(), 0);
  }, [disabled, runFetch]);

  const close = useCallback(() => {
    setOpen(false);
    setQuery('');
  }, []);

  // Close on an outside click or a focus that leaves the control entirely.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) close();
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open, close]);

  const selectable = useMemo(() => options.filter((o) => !o.disabled), [options]);

  const choose = (option: SearchableOption) => {
    if (option.disabled) return;
    onChange(option.id, option);
    close();
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setHighlight((h) => Math.min(h + 1, Math.max(selectable.length - 1, 0)));
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setHighlight((h) => Math.max(h - 1, 0));
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const option = selectable[highlight];
      if (option) choose(option);
    }
  };

  const displayLabel = selectedLabel && value ? selectedLabel : '';

  return (
    <div ref={rootRef} className={`relative ${className ?? ''}`}>
      <div className="flex items-stretch">
        <button
          type="button"
          id={controlId}
          role="combobox"
          aria-expanded={open}
          aria-controls={listboxId}
          aria-haspopup="listbox"
          aria-label={ariaLabel}
          disabled={disabled}
          onClick={() => (open ? close() : openPopover())}
          className={`flex-1 min-w-0 flex items-center justify-between gap-2 border rounded-lg px-3 py-2 text-sm text-left bg-white dark:bg-gray-700 text-gray-900 dark:text-white disabled:opacity-50 ${
            invalid
              ? 'border-red-400 dark:border-red-500'
              : 'border-gray-300 dark:border-gray-600'
          }`}
        >
          <span className={`truncate ${displayLabel ? '' : 'text-gray-400 dark:text-gray-500'}`}>
            {displayLabel || placeholder || t('inventory:shared.select.placeholder')}
          </span>
          <span className="flex items-center gap-1 shrink-0">
            {allowClear && value && !disabled && (
              // A nested <button> is invalid inside a <button>, so the clear
              // affordance is a span with an explicit role — it still gets a
              // tab stop, Enter/Space, and an accessible name.
              <span
                role="button"
                tabIndex={0}
                aria-label={t('inventory:shared.select.clear')}
                onClick={(e) => { e.stopPropagation(); onChange('', null); }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    e.stopPropagation();
                    onChange('', null);
                  }
                }}
                className="p-0.5 rounded text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
              >
                <X size={14} />
              </span>
            )}
            <ChevronDown size={16} className="text-gray-400" />
          </span>
        </button>
      </div>

      {open && (
        <div className="absolute z-50 mt-1 w-full rounded-lg border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-800 shadow-lg">
          <div className="relative border-b border-gray-100 dark:border-gray-700">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onKeyDown}
              aria-label={t('inventory:shared.select.searchLabel')}
              aria-autocomplete="list"
              aria-controls={listboxId}
              placeholder={t('common:typeToSearch')}
              className="w-full pl-8 pr-8 py-2 text-sm bg-transparent text-gray-900 dark:text-white focus:outline-none"
            />
            {loading && (
              <Loader2 size={14} className="absolute right-3 top-1/2 -translate-y-1/2 animate-spin text-gray-400" />
            )}
          </div>

          <ul id={listboxId} role="listbox" className="max-h-60 overflow-y-auto py-1">
            {options.length === 0 ? (
              <li
                role={failed && errorHint && !loading ? 'alert' : undefined}
                className={`px-3 py-6 text-center text-xs ${failed && errorHint && !loading ? 'text-red-600 dark:text-red-400' : 'text-gray-400'}`}
              >
                {loading
                  ? t('common:loading')
                  : failed && errorHint
                    ? errorHint
                    : query
                      ? t('inventory:shared.select.noMatches', { query })
                      : emptyHint || t('inventory:shared.select.empty')}
              </li>
            ) : (
              options.map((option) => {
                const index = selectable.indexOf(option);
                const isHighlighted = index >= 0 && index === highlight;
                return (
                  <li key={option.id} role="option" aria-selected={option.id === value}>
                    <button
                      type="button"
                      disabled={option.disabled}
                      onMouseEnter={() => index >= 0 && setHighlight(index)}
                      onClick={() => choose(option)}
                      className={`w-full text-left px-3 py-2 text-sm flex items-start gap-2 disabled:opacity-40 ${
                        isHighlighted ? 'bg-blue-50 dark:bg-blue-900/30' : ''
                      }`}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-gray-900 dark:text-white">{option.label}</span>
                        {option.sublabel && (
                          <span className="block truncate text-xs text-gray-400">{option.sublabel}</span>
                        )}
                      </span>
                      {option.id === value && <Check size={14} className="text-blue-600 shrink-0 mt-0.5" />}
                    </button>
                  </li>
                );
              })
            )}
          </ul>

          {createOption && (
            <button
              type="button"
              onClick={() => {
                close();
                createOption.onSelect();
              }}
              className="w-full text-left px-3 py-2 text-sm flex items-center gap-2 border-t border-gray-100 dark:border-gray-700 text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/30"
            >
              <Plus size={14} /> {createOption.label}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
