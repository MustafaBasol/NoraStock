/**
 * TransactionHistoryTab.export.vitest.test.tsx — EPIC-05-UX-CONV-001H.
 *
 * The İşlem Geçmişi export control: it goes through the CENTRAL export client
 * (unsupported key `inventory-transaction-history` — no backend export route — so the control is hidden).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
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
vi.mock('../../../services/reportExportApi', async (importActual) => ({
  ...(await importActual<typeof import('../../../services/reportExportApi')>()),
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
  });

  it('offers no export: the NoraStock backend has no inventory-transaction-history export route, so the control is hidden', async () => {
    render(<TransactionHistoryTab />);
    await screen.findByText('Item r0');
    expect(screen.queryByRole('button', { name: /exportControls\.exportExcel/ })).toBeNull();
    expect(downloadReportExport).not.toHaveBeenCalled();
  });
});
