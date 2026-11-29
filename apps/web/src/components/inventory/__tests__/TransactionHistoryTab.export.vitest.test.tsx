/**
 * TransactionHistoryTab.export.vitest.test.tsx — EPIC-05-UX-CONV-001H.
 *
 * The İşlem Geçmişi export control: it goes through the CENTRAL export client
 * (downloadReportExport -> /reports/export/inventory-transaction-history), sends
 * the tab's current filters + sort, and never the current page.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import React from 'react';
import TransactionHistoryTab, { buildHistoryExportFilters } from '../TransactionHistoryTab';

const mockT = (key: string, opts?: Record<string, unknown>) => (opts?.defaultValue as string | undefined) ?? key;
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockT, i18n: { language: 'en' } }) }));
vi.mock('../../../context/ClinicPreferencesContext', () => ({
  useClinicPreferences: () => ({ formatDate: (d: string) => `D:${d.slice(0, 10)}`, formatTime: () => 'T' }),
}));
vi.mock('../../../context/ClinicContext', () => ({ useClinic: () => ({ selectedClinicId: 'clinic-1' }) }));

const getAllTransactions = vi.fn();
vi.mock('../../../services/api', () => ({
  inventoryService: {
    getAllTransactions: (...a: unknown[]) => getAllTransactions(...a),
    getAll: vi.fn().mockResolvedValue({ data: [] }),
  },
}));

const downloadReportExport = vi.fn();
vi.mock('../../../services/reportExportApi', () => ({
  downloadReportExport: (...a: unknown[]) => downloadReportExport(...a),
  getReportExportError: vi.fn().mockResolvedValue({ code: null, message: 'boom' }),
}));

const row = (id: string) => ({
  id,
  type: 'in',
  quantity: 3,
  reason: 'purchase',
  notes: null,
  createdAt: '2026-03-10T10:00:00.000Z',
  item: { id: 'item-1', name: `Item ${id}` },
  performedBy: { id: 'user-1', firstName: 'Ayse', lastName: 'Demir' },
});

function serve(total: number) {
  getAllTransactions.mockImplementation(async (params: { limit: number; offset: number }) => ({
    data: Array.from({ length: Math.max(0, Math.min(params.limit, total - params.offset)) }, (_, i) => row(`r${params.offset + i}`)),
    headers: { 'x-total-count': String(total) },
  }));
}

const exportButton = () => screen.getByRole('button', { name: /exportControls\.exportExcel/ }) as HTMLButtonElement;

describe('buildHistoryExportFilters', () => {
  const base = {
    clinic: 'c', page: 4, sort: '', order: 'asc' as const, from: '', to: '', type: '', reason: '',
    itemId: '', itemName: '', performedById: '', performedByName: '', search: '',
  };

  it('carries the filters and sort, never paging, and never display-only names', () => {
    expect(
      buildHistoryExportFilters({
        ...base, sort: 'quantity', order: 'desc', from: '2026-03-01', to: '2026-03-31', type: 'out', reason: 'usage',
        itemId: 'i1', itemName: 'Glove', performedById: 'u1', performedByName: 'Ayse D', search: 'lot',
      }),
    ).toEqual({
      sort: 'quantity', order: 'desc', from: '2026-03-01', to: '2026-03-31', type: 'out', reason: 'usage',
      itemId: 'i1', performedById: 'u1', search: 'lot',
    });
  });

  it('an untouched view exports with no filters and no sort (server default order)', () => {
    expect(buildHistoryExportFilters(base)).toEqual({});
  });
});

describe('TransactionHistoryTab — export control', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    serve(120);
    downloadReportExport.mockResolvedValue({ blob: new Blob(['x']), filename: 'f.xlsx' });
    (URL as any).createObjectURL = vi.fn(() => 'blob:x');
    (URL as any).revokeObjectURL = vi.fn();
  });

  it('exports through the central report key with the current filters, on Excel only (no print button)', async () => {
    render(<TransactionHistoryTab />);
    await screen.findByText('Item r0');
    fireEvent.change(screen.getByTestId('history-filter-type'), { target: { value: 'in' } });
    await waitFor(() => expect(getAllTransactions).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'in' })));
    await screen.findByText('Item r0');

    fireEvent.click(exportButton());
    await waitFor(() => expect(downloadReportExport).toHaveBeenCalledTimes(1));
    const [reportKey, format, filters] = downloadReportExport.mock.calls[0];
    expect(reportKey).toBe('inventory-transaction-history');
    expect(format).toBe('xlsx');
    expect(filters).toEqual({ type: 'in' });
    expect(screen.queryByRole('button', { name: /exportControls\.print/ })).toBeNull();
  });

  it('paging does not change the exported dataset (no limit/offset/page is ever forwarded)', async () => {
    render(<TransactionHistoryTab />);
    await screen.findByText('Item r0');
    fireEvent.click(screen.getByRole('button', { name: 'inventory:shared.pagination.next' }));
    await screen.findByText('Item r25');

    fireEvent.click(exportButton());
    await waitFor(() => expect(downloadReportExport).toHaveBeenCalledTimes(1));
    const filters = downloadReportExport.mock.calls[0][2] as Record<string, unknown>;
    expect(filters).toEqual({});
    for (const key of ['limit', 'offset', 'page']) expect(filters).not.toHaveProperty(key);
  });

  it('is disabled while there is nothing to export', async () => {
    serve(0);
    render(<TransactionHistoryTab />);
    await screen.findByText('inventory:history.empty');
    expect(exportButton().disabled).toBe(true);
  });

  it('surfaces an export failure inline without disturbing the table', async () => {
    downloadReportExport.mockRejectedValue(new Error('nope'));
    render(<TransactionHistoryTab />);
    await screen.findByText('Item r0');
    fireEvent.click(exportButton());
    await screen.findByText('boom');
    expect(screen.getByText('Item r0')).toBeInTheDocument();
  });
});
