/**
 * SearchableSelect.vitest.test.tsx — EPIC-05-PROD-REMEDIATION-BATCH-002-R1.
 *
 * Async lifecycle of the shared combobox (Custody Board's custodian search,
 * Physical Count's item search, and every other current consumer): request
 * start/completion, stale-request suppression, loading-flag reset, and
 * open/close/unmount behavior.
 *
 * The controller-review root cause: `alive.current` (a `useRef(true)`) was
 * only ever set to `false` (on unmount) and never reset to `true` on mount.
 * React 18 StrictMode (src/main.tsx) simulates mount -> cleanup -> remount
 * in development; the simulated unmount's cleanup permanently latched
 * `alive.current` false with nothing to re-arm it, so every subsequent
 * `runFetch()`'s `finally` guard silently skipped `setLoading(false)`
 * forever — the API kept succeeding (200) but "Yükleniyor..." never
 * cleared. `renderStrict()` below reproduces that exact mount cycle.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import React from 'react';
import SearchableSelect, { type SearchableOption, SEARCHABLE_SELECT_DEBOUNCE_MS } from '../SearchableSelect';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: any) => {
      if (key === 'inventory:shared.select.noMatches' && opts?.query) return `No results matching "${opts.query}"`;
      const map: Record<string, string> = {
        'inventory:shared.select.placeholder': 'Select',
        'inventory:shared.select.clear': 'Clear selection',
        'inventory:shared.select.searchLabel': 'Search the list',
        'inventory:shared.select.empty': 'Nothing to show',
        'common:loading': 'Loading...',
        'common:typeToSearch': 'Type to search...',
      };
      return map[key] ?? key;
    },
  }),
}));

const OPTIONS: SearchableOption[] = [
  { id: 'dr-1', label: 'Dr. Ayşe Yılmaz' },
  { id: 'dr-2', label: 'Dr. Mehmet Demir' },
];

function renderSelect(fetchOptions: (q: string) => Promise<SearchableOption[]>, props: Partial<React.ComponentProps<typeof SearchableSelect>> = {}) {
  return render(
    <SearchableSelect
      value=""
      onChange={vi.fn()}
      fetchOptions={fetchOptions}
      ariaLabel="custodian search"
      {...props}
    />,
  );
}

/**
 * Renders under React.StrictMode, which double-invokes effects (mount ->
 * cleanup -> mount) in development — the exact cycle that exposed the
 * `alive.current` latch bug. Mirrors src/main.tsx's real root wrapper.
 */
function renderSelectStrict(fetchOptions: (q: string) => Promise<SearchableOption[]>, props: Partial<React.ComponentProps<typeof SearchableSelect>> = {}) {
  return render(
    <React.StrictMode>
      <SearchableSelect value="" onChange={vi.fn()} fetchOptions={fetchOptions} ariaLabel="custodian search" {...props} />
    </React.StrictMode>,
  );
}

function openDropdown() {
  fireEvent.click(screen.getByRole('combobox', { name: 'custodian search' }));
}

function typeQuery(q: string) {
  fireEvent.change(screen.getByLabelText('Search the list'), { target: { value: q } });
}

function listbox() {
  return screen.getByRole('listbox');
}

async function waitForLoadingToClear() {
  await waitFor(() => expect(within(listbox()).queryByText('Loading...')).not.toBeInTheDocument());
}

describe('SearchableSelect — async lifecycle', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it('a successful async search exits the loading state and renders results', async () => {
    const fetchOptions = vi.fn().mockResolvedValue(OPTIONS);
    renderSelect(fetchOptions);
    openDropdown();

    expect(within(listbox()).getByText('Loading...')).toBeInTheDocument();
    await waitForLoadingToClear();
    expect(screen.getByText('Dr. Ayşe Yılmaz')).toBeInTheDocument();
  });

  it('a zero-result search exits the loading state and shows the empty/no-matches state', async () => {
    const fetchOptions = vi.fn().mockResolvedValue([]);
    renderSelect(fetchOptions);
    openDropdown();
    await waitForLoadingToClear();
    expect(within(listbox()).getByText('Nothing to show')).toBeInTheDocument();

    typeQuery('nobody');
    await waitFor(() => expect(fetchOptions).toHaveBeenCalledWith('nobody'), { timeout: SEARCHABLE_SELECT_DEBOUNCE_MS + 500 });
    await waitForLoadingToClear();
    expect(within(listbox()).getByText('No results matching "nobody"')).toBeInTheDocument();
  });

  it('an API error exits the loading state and shows the empty state instead of a stale list', async () => {
    const fetchOptions = vi.fn().mockRejectedValue(new Error('network down'));
    renderSelect(fetchOptions);
    openDropdown();
    await waitForLoadingToClear();
    expect(within(listbox()).getByText('Nothing to show')).toBeInTheDocument();
  });

  it('rapid query changes cannot leave loading stuck — only the final query is ever fetched and resolved', async () => {
    const fetchOptions = vi.fn().mockImplementation(async (q: string) => (q === 'ays' ? OPTIONS.slice(0, 1) : []));
    renderSelect(fetchOptions);
    openDropdown();
    await waitForLoadingToClear();

    typeQuery('a');
    typeQuery('ay');
    typeQuery('ays');

    await waitFor(() => expect(fetchOptions).toHaveBeenCalledWith('ays'), { timeout: SEARCHABLE_SELECT_DEBOUNCE_MS + 500 });
    await waitForLoadingToClear();
    expect(screen.getByText('Dr. Ayşe Yılmaz')).toBeInTheDocument();
    // Only the settled, final query's fetch — no orphaned intermediate calls.
    expect(fetchOptions).not.toHaveBeenCalledWith('a');
    expect(fetchOptions).not.toHaveBeenCalledWith('ay');
  });

  it('no stale-result overwrite — a slow earlier response can never clobber a faster later one', async () => {
    let resolveFirst: ((v: SearchableOption[]) => void) | undefined;
    const fetchOptions = vi.fn().mockImplementation((q: string) => {
      if (q === '') return new Promise<SearchableOption[]>((res) => { resolveFirst = res; });
      return Promise.resolve(OPTIONS.slice(1)); // 'mehmet' -> Dr. Mehmet Demir
    });
    renderSelect(fetchOptions);
    openDropdown(); // fires the immediate '' fetch, left pending

    typeQuery('mehmet');
    await waitFor(() => expect(fetchOptions).toHaveBeenCalledWith('mehmet'), { timeout: SEARCHABLE_SELECT_DEBOUNCE_MS + 500 });
    await waitForLoadingToClear();
    expect(screen.getByText('Dr. Mehmet Demir')).toBeInTheDocument();

    // The stale '' request finally resolves — must not overwrite the newer result.
    resolveFirst?.(OPTIONS);
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByText('Dr. Mehmet Demir')).toBeInTheDocument();
    expect(screen.queryByText('Dr. Ayşe Yılmaz')).not.toBeInTheDocument();
  });

  it('dropdown close/reopen works — reopening issues a fresh request and resolves loading again', async () => {
    const fetchOptions = vi.fn().mockResolvedValue(OPTIONS);
    renderSelect(fetchOptions);
    openDropdown();
    await waitForLoadingToClear();
    expect(screen.getByText('Dr. Ayşe Yılmaz')).toBeInTheDocument();

    // Close (Escape), then reopen.
    fireEvent.keyDown(screen.getByLabelText('Search the list'), { key: 'Escape' });
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();

    openDropdown();
    await waitForLoadingToClear();
    expect(screen.getByText('Dr. Ayşe Yılmaz')).toBeInTheDocument();
    expect(fetchOptions).toHaveBeenCalledTimes(2);
  });

  it('unmounting mid-request never throws and never updates state after unmount', async () => {
    let resolve: ((v: SearchableOption[]) => void) | undefined;
    const fetchOptions = vi.fn().mockImplementation(() => new Promise<SearchableOption[]>((res) => { resolve = res; }));
    const { unmount } = renderSelect(fetchOptions);
    openDropdown();
    expect(() => unmount()).not.toThrow();
    expect(() => resolve?.(OPTIONS)).not.toThrow();
    await new Promise((r) => setTimeout(r, 10));
  });

  describe('React 18 StrictMode double-mount (EPIC-05-PROD-REMEDIATION-BATCH-002-R1 root cause)', () => {
    it('loading resolves after the simulated mount -> cleanup -> remount cycle, on the very first open', async () => {
      const fetchOptions = vi.fn().mockResolvedValue(OPTIONS);
      renderSelectStrict(fetchOptions);
      openDropdown();

      // Before the fix, `alive.current` was permanently latched false by
      // StrictMode's simulated unmount, so this would time out stuck on
      // "Loading...".
      await waitForLoadingToClear();
      expect(screen.getByText('Dr. Ayşe Yılmaz')).toBeInTheDocument();
    });

    it('loading resolves on a SECOND search after the double-mount cycle too', async () => {
      const fetchOptions = vi.fn().mockImplementation(async (q: string) => (q === 'mehmet' ? OPTIONS.slice(1) : OPTIONS));
      renderSelectStrict(fetchOptions);
      openDropdown();
      await waitForLoadingToClear();

      typeQuery('mehmet');
      await waitFor(() => expect(fetchOptions).toHaveBeenCalledWith('mehmet'), { timeout: SEARCHABLE_SELECT_DEBOUNCE_MS + 500 });
      await waitForLoadingToClear();
      expect(screen.getByText('Dr. Mehmet Demir')).toBeInTheDocument();
    });

    it('a zero-result search under StrictMode still exits loading (not just a success response)', async () => {
      const fetchOptions = vi.fn().mockResolvedValue([]);
      renderSelectStrict(fetchOptions);
      openDropdown();
      await waitForLoadingToClear();
      expect(within(listbox()).getByText('Nothing to show')).toBeInTheDocument();
    });
  });
});
