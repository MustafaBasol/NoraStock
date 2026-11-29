/**
 * purchaseInvoiceDetailBackNavigation.vitest.test.tsx —
 * EPIC-05-INV-PROC-CONSISTENCY-001 (round 4, Additional Defect B).
 *
 * Production report: selecting a filter (e.g. Status = Draft) on the
 * Purchase Invoices list, opening an invoice, then using the detail
 * screen's own back arrow returned to the list WITHOUT the previous
 * filter — the arrow was a hardcoded `<Link to="/inventory/purchase-invoices">`,
 * which always navigates to the bare path and discards whatever query
 * string (`?status=draft&...`) the list had built via useSearchParams.
 *
 * The list's own filter state already lives entirely in the URL
 * (PurchaseInvoices.tsx reads status/supplierId/q/sort/page from
 * useSearchParams), so the browser's native back navigation already
 * restores it correctly — the bug was the in-page arrow choosing a
 * DIFFERENT, filter-discarding navigation instead of real history back.
 * The fix makes the in-page arrow call `navigate(-1)`, the same pattern
 * this codebase already uses on CustodyAssignmentDetail.tsx's own back
 * arrow, so in-page Back and browser Back are the same action.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import PurchaseInvoiceDetail from '../PurchaseInvoiceDetail';
import type { PurchaseInvoiceDto } from '../../../components/inventory/inventoryApiTypes';

const mockT = (key: string) => key;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT }),
}));

vi.mock('../../../context/ClinicPreferencesContext', () => ({
  useClinicPreferences: () => ({
    formatCurrency: (n: number) => String(n),
    formatDate: (d: string) => d,
  }),
}));

vi.mock('../../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: 'clinic-1' }),
}));

vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: null }),
}));

const navigateSpy = vi.fn();
vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return { ...actual, useParams: () => ({ id: 'inv-1' }), useNavigate: () => navigateSpy };
});

const getById = vi.fn();
const getPurchaseReceiptLabelRecords = vi.fn();
vi.mock('../../../services/api', () => ({
  purchaseInvoiceService: {
    getById: (...args: unknown[]) => getById(...args),
    update: vi.fn(),
    approve: vi.fn(),
    cancel: vi.fn(),
  },
  inventoryService: {
    getAll: vi.fn().mockResolvedValue({ data: [] }),
  },
  inventoryCustodyService: {
    getPurchaseReceiptLabelRecords: (...args: unknown[]) => getPurchaseReceiptLabelRecords(...args),
  },
}));

function invoiceFixture(): PurchaseInvoiceDto {
  return {
    id: 'inv-1',
    invoiceNo: 'INV-1',
    invoiceDate: '2026-01-01',
    dueDate: null,
    status: 'draft',
    supplierId: 'sup-1',
    subtotal: 100,
    vatAmount: 10,
    total: 110,
    currency: 'TRY',
    notes: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    items: [],
  };
}

function page() {
  return (
    <MemoryRouter>
      <PurchaseInvoiceDetail />
    </MemoryRouter>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  getById.mockResolvedValue({ data: invoiceFixture() });
  getPurchaseReceiptLabelRecords.mockResolvedValue({ data: { records: [] } });
});

describe('PurchaseInvoiceDetail — back arrow uses real history back (EPIC-05-INV-PROC-CONSISTENCY-001, Additional Defect B)', () => {
  it('clicking the back arrow calls navigate(-1), never a hardcoded filter-discarding path', async () => {
    render(page());
    await screen.findByText('INV-1');

    const buttons = screen.getAllByRole('button');
    const backButton = buttons[0];
    fireEvent.click(backButton);

    await waitFor(() => expect(navigateSpy).toHaveBeenCalledWith(-1));
    // Never the old hardcoded bare path, which would have discarded the
    // list's own status/supplier/search query string.
    expect(navigateSpy).not.toHaveBeenCalledWith('/inventory/purchase-invoices');
  });

  it('the secondary text "Geri" link at the bottom of the screen also uses navigate(-1), not the old hardcoded path', async () => {
    render(page());
    await screen.findByText('INV-1');

    fireEvent.click(screen.getByText('common:back'));

    await waitFor(() => expect(navigateSpy).toHaveBeenCalledWith(-1));
    expect(navigateSpy).not.toHaveBeenCalledWith('/inventory/purchase-invoices');
  });
});
