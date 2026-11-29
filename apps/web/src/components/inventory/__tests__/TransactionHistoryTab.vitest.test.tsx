/**
 * TransactionHistoryTab.vitest.test.tsx — EPIC-05-UX-CONV-001F.
 *
 * Server-side paging / sorting / filtering of Stok Yönetimi → İşlem Geçmişi.
 * The service boundary is stubbed and every assertion is on the REQUEST the tab
 * sends (limit/offset/sort/order/filters) and on what it renders from the
 * response — the browser never sorts or slices rows itself.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within, act } from '@testing-library/react';
import React from 'react';
import TransactionHistoryTab, { buildHistoryParams, TX_HISTORY_PAGE_SIZE } from '../TransactionHistoryTab';

const mockT = (key: string, opts?: Record<string, unknown>) => (opts?.defaultValue as string | undefined) ?? key;
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockT }) }));
vi.mock('../../../context/ClinicPreferencesContext', () => ({
  useClinicPreferences: () => ({ formatDate: (d: string) => `D:${d.slice(0, 10)}`, formatTime: () => 'T' }),
}));

let selectedClinicId: string | null = 'clinic-1';
vi.mock('../../../context/ClinicContext', () => ({ useClinic: () => ({ selectedClinicId }) }));

const getAllTransactions = vi.fn();
const getAll = vi.fn();
vi.mock('../../../services/api', () => ({
  inventoryService: {
    getAllTransactions: (...a: unknown[]) => getAllTransactions(...a),
    getAll: (...a: unknown[]) => getAll(...a),
  },
}));

type Row = Record<string, unknown>;
const row = (id: string, extra: Row = {}): Row => ({
  id,
  type: 'in',
  quantity: 3,
  reason: 'purchase',
  notes: null,
  createdAt: '2026-03-10T10:00:00.000Z',
  item: { id: 'item-1', name: `Item ${id}` },
  performedBy: { id: 'user-1', firstName: 'Ayse', lastName: 'Demir' },
  ...extra,
});

/** A page of `count` rows named after their offset, so "page 2" is visibly distinct. */
function serve(total: number) {
  getAllTransactions.mockImplementation(async (params: { limit: number; offset: number }) => {
    const rows = Array.from({ length: Math.max(0, Math.min(params.limit, total - params.offset)) }, (_, i) => row(`r${params.offset + i}`));
    return { data: rows, headers: { 'x-total-count': String(total) } };
  });
}

const lastParams = () => getAllTransactions.mock.calls[getAllTransactions.mock.calls.length - 1][0] as Record<string, unknown>;
const renderTab = () => render(<TransactionHistoryTab />);
const goNext = () => fireEvent.click(screen.getByRole('button', { name: 'inventory:shared.pagination.next' }));

describe('TransactionHistoryTab — server-side paging, sorting, filters', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectedClinicId = 'clinic-1';
    getAll.mockResolvedValue({ data: [{ id: 'item-9', name: 'Glove', barcode: null }] });
    serve(120);
  });

  it('loads the first bounded page with the default (server-owned) order', async () => {
    renderTab();
    await screen.findByText('Item r0');
    expect(lastParams()).toEqual({ limit: TX_HISTORY_PAGE_SIZE, offset: 0 });
    expect(screen.getAllByRole('row')).toHaveLength(TX_HISTORY_PAGE_SIZE + 1);
    expect(screen.getByText('inventory:shared.pagination.summary')).toBeInTheDocument();
  });

  it('page 2 requests the next window and shows distinct rows', async () => {
    renderTab();
    await screen.findByText('Item r0');
    goNext();
    await screen.findByText('Item r25');
    expect(lastParams()).toEqual({ limit: 25, offset: 25 });
    expect(screen.queryByText('Item r0')).toBeNull();
  });

  it('a filter change requests page 1 (offset 0) even from page 3', async () => {
    renderTab();
    await screen.findByText('Item r0');
    goNext();
    await screen.findByText('Item r25');
    goNext();
    await screen.findByText('Item r50');
    fireEvent.change(screen.getByTestId('history-filter-type'), { target: { value: 'out' } });
    await waitFor(() => expect(lastParams()).toEqual({ limit: 25, offset: 0, type: 'out' }));
  });

  it('a sort change requests page 1 and sends sort + order', async () => {
    renderTab();
    await screen.findByText('Item r0');
    goNext();
    await screen.findByText('Item r25');
    fireEvent.click(within(screen.getByRole('table')).getByRole('button', { name: /transaction\.fields\.quantity/ }));
    await waitFor(() => expect(lastParams()).toEqual({ limit: 25, offset: 0, sort: 'quantity', order: 'asc' }));
    fireEvent.click(within(screen.getByRole('table')).getByRole('button', { name: /transaction\.fields\.quantity/ }));
    await waitFor(() => expect(lastParams()).toMatchObject({ sort: 'quantity', order: 'desc', offset: 0 }));
  });

  it('pagination preserves filters AND sort (filter -> sort -> page 2 sends the same query, offset 25)', async () => {
    renderTab();
    await screen.findByText('Item r0');
    fireEvent.change(screen.getByTestId('history-filter-type'), { target: { value: 'out' } });
    fireEvent.change(screen.getByTestId('history-filter-reason'), { target: { value: 'treatment_use' } });
    fireEvent.change(screen.getByTestId('history-filter-from'), { target: { value: '2026-03-01' } });
    fireEvent.change(screen.getByTestId('history-filter-to'), { target: { value: '2026-03-31' } });
    await waitFor(() => expect(lastParams()).toMatchObject({ type: 'out', reason: 'treatment_use', from: '2026-03-01', to: '2026-03-31' }));
    fireEvent.click(within(screen.getByRole('table')).getByRole('button', { name: /common:date/ }));
    await waitFor(() => expect(lastParams()).toMatchObject({ sort: 'date', order: 'asc' }));
    await screen.findByText('Item r0');
    goNext();
    await waitFor(() =>
      expect(lastParams()).toEqual({
        limit: 25, offset: 25, sort: 'date', order: 'asc', type: 'out', reason: 'treatment_use', from: '2026-03-01', to: '2026-03-31',
      }),
    );
  });

  it('every sortable column sends its whitelisted key; notes is not sortable', async () => {
    renderTab();
    await screen.findByText('Item r0');
    const table = screen.getByRole('table');
    const expected: Array<[RegExp, string]> = [
      [/common:date/, 'date'],
      [/itemForm\.fields\.name/, 'item'],
      [/transaction\.fields\.type/, 'type'],
      [/transaction\.fields\.reason/, 'reason'],
      [/transaction\.fields\.quantity/, 'quantity'],
      [/history\.performedBy/, 'performedBy'],
    ];
    for (const [label, key] of expected) {
      fireEvent.click(within(table).getByRole('button', { name: label }));
      await waitFor(() => expect(lastParams()).toMatchObject({ sort: key, order: 'asc' }));
    }
    const headers = within(table).getAllByRole('columnheader');
    expect(within(headers[headers.length - 1]).queryByRole('button')).toBeNull();
  });

  it('text search is applied on submit (not per keystroke) and reset to page 1', async () => {
    renderTab();
    await screen.findByText('Item r0');
    const calls = getAllTransactions.mock.calls.length;
    fireEvent.change(screen.getByTestId('history-filter-search'), { target: { value: '  gloves ' } });
    expect(getAllTransactions.mock.calls.length).toBe(calls);
    fireEvent.submit(screen.getByRole('search'));
    await waitFor(() => expect(lastParams()).toMatchObject({ search: 'gloves', offset: 0 }));
  });

  it('item filter (searchable) sends itemId; the chip shows the product name', async () => {
    renderTab();
    await screen.findByText('Item r0');
    fireEvent.click(screen.getByRole('combobox', { name: 'inventory:itemForm.fields.name' }));
    fireEvent.click(await screen.findByText('Glove'));
    await waitFor(() => expect(lastParams()).toMatchObject({ itemId: 'item-9', offset: 0 }));
    expect(screen.getAllByText('Glove').length).toBeGreaterThan(0);
  });

  it('clicking a performer filters by that user and shows a chip', async () => {
    renderTab();
    await screen.findByText('Item r0');
    fireEvent.click(screen.getAllByRole('button', { name: 'Ayse Demir' })[0]);
    await waitFor(() => expect(lastParams()).toMatchObject({ performedById: 'user-1', offset: 0 }));
    expect(screen.getByText('inventory:history.performedBy: Ayse Demir')).toBeInTheDocument();
  });

  it('"Filtreleri Temizle" removes every filter, keeps the sort, and returns to page 1', async () => {
    renderTab();
    await screen.findByText('Item r0');
    fireEvent.click(within(screen.getByRole('table')).getByRole('button', { name: /transaction\.fields\.quantity/ }));
    fireEvent.change(screen.getByTestId('history-filter-type'), { target: { value: 'out' } });
    fireEvent.change(screen.getByTestId('history-filter-search'), { target: { value: 'x' } });
    fireEvent.submit(screen.getByRole('search'));
    await waitFor(() => expect(lastParams()).toMatchObject({ type: 'out', search: 'x' }));
    fireEvent.click(screen.getByRole('button', { name: 'inventory:shared.filters.clearAll' }));
    await waitFor(() => expect(lastParams()).toEqual({ limit: 25, offset: 0, sort: 'quantity', order: 'asc' }));
    expect((screen.getByTestId('history-filter-search') as HTMLInputElement).value).toBe('');
    expect((screen.getByTestId('history-filter-type') as HTMLSelectElement).value).toBe('');
  });

  it('empty result renders the empty state; empty WITH filters renders the no-match state', async () => {
    serve(0);
    renderTab();
    await screen.findByText('inventory:history.empty');
    fireEvent.change(screen.getByTestId('history-filter-type'), { target: { value: 'out' } });
    await screen.findByText('inventory:history.noResults');
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('a page beyond the range resolves deterministically to the last real page', async () => {
    getAllTransactions.mockImplementation(async (params: { limit: number; offset: number }) => ({
      data: params.offset >= 30 ? [] : Array.from({ length: Math.min(25, 30 - params.offset) }, (_, i) => row(`r${params.offset + i}`)),
      headers: { 'x-total-count': '30' },
    }));
    renderTab();
    await screen.findByText('Item r0');
    goNext();
    await screen.findByText('Item r25');
    // total shrinks server-side while the user sits on page 2 (rows removed by a filter elsewhere)
    getAllTransactions.mockImplementation(async (params: { limit: number; offset: number }) => ({
      data: params.offset >= 25 ? [] : Array.from({ length: 25 }, (_, i) => row(`s${i}`)),
      headers: { 'x-total-count': '25' },
    }));
    fireEvent.change(screen.getByTestId('history-filter-type'), { target: { value: 'in' } });
    await screen.findByText('Item s0');
    expect(lastParams()).toMatchObject({ offset: 0 });
  });

  it('a load failure shows an error state, not stale rows', async () => {
    getAllTransactions.mockRejectedValue(new Error('boom'));
    renderTab();
    await screen.findByText('inventory:history.loadFailed');
  });

  it('a slower stale response never overwrites a newer one', async () => {
    let releaseSlow: (v: unknown) => void = () => {};
    getAllTransactions.mockImplementationOnce(() => new Promise((res) => { releaseSlow = res; }));
    renderTab();
    serve(120);
    fireEvent.change(screen.getByTestId('history-filter-type'), { target: { value: 'out' } });
    await screen.findByText('Item r0');
    await act(async () => releaseSlow({ data: [row('STALE')], headers: { 'x-total-count': '1' } }));
    expect(screen.queryByText('Item STALE')).toBeNull();
    expect(screen.getByText('Item r0')).toBeInTheDocument();
  });

  it('selected-clinic change: no stale rows, page and filters reset, and the new clinic is fetched from page 1', async () => {
    const { rerender } = renderTab();
    await screen.findByText('Item r0');
    goNext();
    await screen.findByText('Item r25');
    fireEvent.change(screen.getByTestId('history-filter-type'), { target: { value: 'out' } });
    await waitFor(() => expect(lastParams()).toMatchObject({ type: 'out' }));

    getAllTransactions.mockImplementation(async () => ({ data: [row('B0', { item: { id: 'i', name: 'Clinic B item' } })], headers: { 'x-total-count': '1' } }));
    selectedClinicId = 'clinic-2';
    rerender(<TransactionHistoryTab />);

    await screen.findByText('Clinic B item');
    expect(lastParams()).toEqual({ limit: 25, offset: 0 });
    expect(screen.queryByText('Item r25')).toBeNull();
    expect((screen.getByTestId('history-filter-type') as HTMLSelectElement).value).toBe('');
  });

  it('a deleted / inactive user reference (null performedBy) renders without crashing', async () => {
    getAllTransactions.mockResolvedValue({ data: [row('x1', { performedBy: null, item: null, reason: null })], headers: { 'x-total-count': '1' } });
    renderTab();
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(2));
  });

  it('buildHistoryParams omits blanks and defaults', () => {
    const base = {
      clinic: 'c', page: 2, sort: '', order: 'asc' as const, from: '', to: '', type: '', reason: '',
      itemId: '', itemName: '', performedById: '', performedByName: '', search: '',
    };
    expect(buildHistoryParams(base)).toEqual({ limit: 25, offset: 25 });
    expect(buildHistoryParams({ ...base, page: 1, sort: 'item', order: 'desc', type: 'in' })).toEqual({
      limit: 25, offset: 0, sort: 'item', order: 'desc', type: 'in',
    });
  });
});
