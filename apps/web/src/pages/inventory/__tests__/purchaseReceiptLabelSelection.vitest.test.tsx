/**
 * purchaseReceiptLabelSelection.vitest.test.tsx —
 * EPIC-05-INV-PROC-CONSISTENCY-001 (round 4, Additional Defect A).
 *
 * Production report: an approved purchase invoice showing "Bu teslimatta 5
 * fiziksel kayıt var." offered "Bu Teslimatın Etiketlerini Yazdır", but
 * clicking it went straight to a generic "select a valid record (at most 240
 * labels)" failure with NO selection UI ever shown — the button printed every
 * resolved record unconditionally, so a delivery whose expanded label count
 * exceeded the server's cap had no way to recover except leaving the screen.
 *
 * This suite drives the real PurchaseInvoiceDetail screen end-to-end (real
 * child modal, no shallow render) to prove: the click opens a selection
 * dialog instead of printing immediately; eligible records are listed from
 * the backend-authoritative payload; select-all and individual selection
 * both work; an empty selection cannot submit; a selection whose total
 * label count exceeds 240 is refused BEFORE any request; and printing sends
 * only the ids the operator actually selected.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import PurchaseInvoiceDetail from '../PurchaseInvoiceDetail';
import type { PurchaseInvoiceDto, PurchaseReceiptLabelRecordDto } from '../../../components/inventory/inventoryApiTypes';

const mockT = (key: string, opts?: { count?: number; selected?: number; total?: number; max?: number }) => {
  if (opts && 'count' in opts) return `${key}:${opts.count}`;
  if (opts && 'selected' in opts) return `${key}:${opts.selected}/${opts.total}`;
  if (opts && 'max' in opts) return `${key}:${opts.max}`;
  return key;
};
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

// OWNER holds both inventory.location.read (print) and
// inventory.transfer.create (materialize) — see utils/permissions.ts — so
// every row's checkbox is enabled and this suite can focus purely on
// selection/cap behaviour rather than role gating (already covered by J3 in
// unitTraceabilityUi.test.ts and by CustodyLabelPrintModal's own suite).
vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: { role: 'OWNER' } }),
}));

const navigateSpy = vi.fn();
vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return { ...actual, useParams: () => ({ id: 'inv-1' }), useNavigate: () => navigateSpy };
});

const getById = vi.fn();
const getPurchaseReceiptLabelRecords = vi.fn();
const generateLabels = vi.fn();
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
    generateLabels: (...args: unknown[]) => generateLabels(...args),
  },
}));

function invoiceFixture(): PurchaseInvoiceDto {
  return {
    id: 'inv-1',
    invoiceNo: 'INV-1',
    invoiceDate: '2026-01-01',
    dueDate: null,
    status: 'approved',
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

/** Five receipt records — the exact production repro count. */
function fiveRecords(): PurchaseReceiptLabelRecordDto[] {
  return Array.from({ length: 5 }, (_, i) => ({
    id: `custody-${i + 1}`,
    qrCode: `NM-${i + 1}`,
    quantity: 1,
    isActive: true,
    location: 'WAREHOUSE',
    itemId: `item-${i + 1}`,
    itemName: `Ürün ${i + 1}`,
    unitLabel: 'adet',
    trackingType: 'QUANTITY',
    lotNo: null,
    serialNo: null,
    expiryDate: null,
    labelCount: 1,
  }));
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
  generateLabels.mockResolvedValue({ data: new Blob(['pdf']), headers: {} });
  // printCustodyLabels opens a blob in a new tab; jsdom implements neither
  // (see overviewLabelPrintWorkflow.vitest.test.tsx for the same pattern).
  (URL as any).createObjectURL = vi.fn(() => 'blob:labels');
  (URL as any).revokeObjectURL = vi.fn();
  vi.spyOn(window, 'open').mockReturnValue({} as Window);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PurchaseInvoiceDetail — receipt label selection dialog (EPIC-05-INV-PROC-CONSISTENCY-001, round 4, Additional Defect A)', () => {
  it('clicking "Bu Teslimatın Etiketlerini Yazdır" opens a selection dialog instead of printing immediately', async () => {
    getPurchaseReceiptLabelRecords.mockResolvedValue({ data: { records: fiveRecords() } });
    render(page());

    await screen.findByTestId('receipt-label-bar');
    expect(screen.getByTestId('receipt-label-bar')).toHaveTextContent('5');

    fireEvent.click(screen.getByText('inventory:labels.receipt.print'));

    // The dialog opened — no print request fired yet.
    await screen.findByTestId('purchase-receipt-label-selection-modal');
    expect(generateLabels).not.toHaveBeenCalled();

    // Every eligible record is listed.
    for (let i = 1; i <= 5; i++) {
      expect(screen.getByTestId(`purchase-receipt-label-row-custody-${i}`)).toBeTruthy();
    }
  });

  it('all records are selected by default, and printing sends exactly those ids', async () => {
    getPurchaseReceiptLabelRecords.mockResolvedValue({ data: { records: fiveRecords() } });
    render(page());
    await screen.findByTestId('receipt-label-bar');
    fireEvent.click(screen.getByText('inventory:labels.receipt.print'));
    await screen.findByTestId('purchase-receipt-label-selection-modal');

    expect(screen.getByTestId('purchase-receipt-label-selected-count')).toHaveTextContent('5/5');

    fireEvent.click(screen.getByTestId('purchase-receipt-label-print-selected'));

    await waitFor(() => expect(generateLabels).toHaveBeenCalledTimes(1));
    const [sentIds] = generateLabels.mock.calls[0];
    expect(new Set(sentIds)).toEqual(new Set(['custody-1', 'custody-2', 'custody-3', 'custody-4', 'custody-5']));
  });

  it('deselecting a record excludes it from the print request, and the dialog closes on success', async () => {
    getPurchaseReceiptLabelRecords.mockResolvedValue({ data: { records: fiveRecords() } });
    render(page());
    await screen.findByTestId('receipt-label-bar');
    fireEvent.click(screen.getByText('inventory:labels.receipt.print'));
    await screen.findByTestId('purchase-receipt-label-selection-modal');

    const row3 = screen.getByTestId('purchase-receipt-label-row-custody-3');
    fireEvent.click(within(row3).getByRole('checkbox'));
    expect(screen.getByTestId('purchase-receipt-label-selected-count')).toHaveTextContent('4/5');

    fireEvent.click(screen.getByTestId('purchase-receipt-label-print-selected'));
    await waitFor(() => expect(generateLabels).toHaveBeenCalledTimes(1));
    const [sentIds] = generateLabels.mock.calls[0];
    expect(sentIds).not.toContain('custody-3');
    expect(sentIds).toHaveLength(4);

    await waitFor(() =>
      expect(screen.queryByTestId('purchase-receipt-label-selection-modal')).toBeNull(),
    );
  });

  it('deselecting everything disables the print action — an empty selection cannot submit', async () => {
    getPurchaseReceiptLabelRecords.mockResolvedValue({ data: { records: fiveRecords() } });
    render(page());
    await screen.findByTestId('receipt-label-bar');
    fireEvent.click(screen.getByText('inventory:labels.receipt.print'));
    await screen.findByTestId('purchase-receipt-label-selection-modal');

    fireEvent.click(screen.getByTestId('purchase-receipt-label-select-all')); // was fully checked -> unchecks all

    expect(screen.getByTestId('purchase-receipt-label-selected-count')).toHaveTextContent('0/5');
    expect(screen.getByTestId('purchase-receipt-label-print-selected')).toBeDisabled();

    fireEvent.click(screen.getByTestId('purchase-receipt-label-print-selected'));
    expect(generateLabels).not.toHaveBeenCalled();
  });

  it('a selection whose total label count exceeds 240 is refused BEFORE any request', async () => {
    // Two aggregate QUANTITY records whose combined labelCount is 300 — a
    // realistic large delivery, not a contrived row count. The production
    // repro's own "5 fiziksel kayıt" wording is a ROW count, never an
    // expanded-label count, which is exactly the assumption this dialog must
    // not make.
    const records: PurchaseReceiptLabelRecordDto[] = [
      { id: 'agg-1', qrCode: 'NM-A', quantity: 150, isActive: true, location: 'WAREHOUSE', itemId: 'item-1', itemName: 'Büyük Parti A', unitLabel: 'adet', trackingType: 'QUANTITY', lotNo: null, serialNo: null, expiryDate: null, labelCount: 150 },
      { id: 'agg-2', qrCode: 'NM-B', quantity: 150, isActive: true, location: 'WAREHOUSE', itemId: 'item-2', itemName: 'Büyük Parti B', unitLabel: 'adet', trackingType: 'QUANTITY', lotNo: null, serialNo: null, expiryDate: null, labelCount: 150 },
    ];
    getPurchaseReceiptLabelRecords.mockResolvedValue({ data: { records } });
    render(page());
    await screen.findByTestId('receipt-label-bar');
    fireEvent.click(screen.getByText('inventory:labels.receipt.print'));
    await screen.findByTestId('purchase-receipt-label-selection-modal');

    // Both selected by default: 300 > 240.
    expect(screen.getByTestId('purchase-receipt-label-over-cap')).toBeTruthy();
    expect(screen.getByTestId('purchase-receipt-label-print-selected')).toBeDisabled();
    expect(generateLabels).not.toHaveBeenCalled();

    // Deselecting one row brings the total to 150 <= 240 — recoverable
    // in-dialog, unlike the old unconditional print's dead end.
    const row2 = screen.getByTestId('purchase-receipt-label-row-agg-2');
    fireEvent.click(within(row2).getByRole('checkbox'));
    expect(screen.queryByTestId('purchase-receipt-label-over-cap')).toBeNull();
    expect(screen.getByTestId('purchase-receipt-label-print-selected')).not.toBeDisabled();
  });

  it('an empty delivery shows the honest empty state and offers no print action or dialog', async () => {
    getPurchaseReceiptLabelRecords.mockResolvedValue({ data: { records: [] } });
    render(page());
    await screen.findByTestId('receipt-label-bar');
    expect(screen.queryByText('inventory:labels.receipt.print')).toBeNull();
    expect(screen.queryByTestId('purchase-receipt-label-selection-modal')).toBeNull();
  });

  it('cancelling the dialog prints nothing', async () => {
    getPurchaseReceiptLabelRecords.mockResolvedValue({ data: { records: fiveRecords() } });
    render(page());
    await screen.findByTestId('receipt-label-bar');
    fireEvent.click(screen.getByText('inventory:labels.receipt.print'));
    await screen.findByTestId('purchase-receipt-label-selection-modal');

    fireEvent.click(screen.getByLabelText('common:close'));

    await waitFor(() =>
      expect(screen.queryByTestId('purchase-receipt-label-selection-modal')).toBeNull(),
    );
    expect(generateLabels).not.toHaveBeenCalled();
  });
});
