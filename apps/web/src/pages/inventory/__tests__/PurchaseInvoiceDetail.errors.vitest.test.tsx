/**
 * PurchaseInvoiceDetail.errors.vitest.test.tsx — F3-I18N-ERR-MSG-008.
 *
 * The invoice detail screen renders a coded refusal from approve / cancel /
 * save as the code's own localized message (the i18n KEY is asserted here via
 * an identity `t`; that every key resolves to real tr/en/fr/de copy is proved
 * with the real i18next instance in utils/__tests__/
 * purchaseInvoiceSemanticErrorCodes.vitest.test.ts), keeps pointing at the
 * offending line, and never renders the backend's English sentence.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import PurchaseInvoiceDetail from '../PurchaseInvoiceDetail';
import type { PurchaseInvoiceDto } from '../../../components/inventory/inventoryApiTypes';

// Stable `t` identity — see PurchaseInvoiceDetail.vitest.test.tsx.
const mockT = (key: string, opts?: Record<string, unknown>) =>
  opts && Object.keys(opts).length > 0 && 'expected' in opts ? `${key}|${opts.expected}|${opts.received}` : key;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT }),
}));
vi.mock('../../../context/ClinicPreferencesContext', () => ({
  useClinicPreferences: () => ({ formatCurrency: (n: number) => String(n), formatDate: (d: string) => d }),
}));
vi.mock('../../../context/ClinicContext', () => ({ useClinic: () => ({ selectedClinicId: 'clinic-1' }) }));
vi.mock('../../../context/AuthContext', () => ({ useAuth: () => ({ user: null }) }));

const navigateSpy = vi.fn();
vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return { ...actual, useParams: () => ({ id: 'inv-1' }), useNavigate: () => navigateSpy };
});

const getById = vi.fn();
const updateInvoice = vi.fn();
const approveInvoice = vi.fn();
const cancelInvoice = vi.fn();
vi.mock('../../../services/api', () => ({
  purchaseInvoiceService: {
    getById: (...a: unknown[]) => getById(...a),
    update: (...a: unknown[]) => updateInvoice(...a),
    getLastPrices: vi.fn().mockResolvedValue({ data: { prices: [] } }),
    approve: (...a: unknown[]) => approveInvoice(...a),
    cancel: (...a: unknown[]) => cancelInvoice(...a),
  },
  inventoryService: {
    getAll: vi.fn().mockResolvedValue({ data: [] }),
    getById: vi.fn().mockResolvedValue({ data: { id: 'item-1', name: 'Ürün A', trackingType: 'QUANTITY' } }),
  },
  inventoryScanService: { resolve: vi.fn() },
  inventoryBatchService: { getForItem: vi.fn().mockResolvedValue({ data: [] }) },
  inventoryCustodyService: { getPurchaseReceiptLabelRecords: vi.fn().mockResolvedValue({ data: { records: [] } }) },
}));

function invoiceFixture(): PurchaseInvoiceDto {
  return {
    id: 'inv-1',
    invoiceNo: 'INV-1',
    invoiceDate: '2026-01-01',
    dueDate: null,
    status: 'draft',
    supplierId: 'sup-1',
    subtotal: 300,
    vatAmount: 0,
    total: 300,
    currency: 'TRY',
    notes: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    items: [
      { id: 'li-1', inventoryItemId: 'item-1', quantity: 1, unitPrice: 100, vatRate: 0, lineTotal: 100, inventoryItem: { id: 'item-1', name: 'Ürün A', trackingType: 'QUANTITY' } },
      { id: 'li-2', inventoryItemId: 'item-2', quantity: 2, unitPrice: 100, vatRate: 0, lineTotal: 200, inventoryItem: { id: 'item-2', name: 'Ürün B', trackingType: 'LOT' } },
    ],
  } as PurchaseInvoiceDto;
}

const RAW_ENGLISH = 'Line li-2 is for a LOT-tracked item and must carry a lot number to be approved';

function page() {
  return (
    <MemoryRouter>
      <PurchaseInvoiceDetail />
    </MemoryRouter>
  );
}

async function renderLoaded() {
  render(page());
  await screen.findByText('Ürün B');
}

function ringedCards() {
  return Array.from(document.querySelectorAll('.ring-red-500'));
}

beforeEach(() => {
  vi.clearAllMocks();
  getById.mockResolvedValue({ data: invoiceFixture() });
});

describe('PurchaseInvoiceDetail — coded refusals (MSG-008)', () => {
  it('approve refused with a lot-required code: specific message, the named line is highlighted, raw English never shown', async () => {
    approveInvoice.mockRejectedValue({ response: { status: 400, data: { code: 'PURCHASE_INVOICE_LOT_NUMBER_REQUIRED', error: RAW_ENGLISH, lineId: 'li-2' } } });
    await renderLoaded();
    fireEvent.click(screen.getByText('inventory:purchaseInvoices.approve'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('inventory:purchaseInvoices.errors.lotNumberRequiredApproval');
    expect(screen.queryByText(RAW_ENGLISH)).toBeNull();
    await waitFor(() => expect(ringedCards()).toHaveLength(1));
    expect(ringedCards()[0].textContent).toContain('Ürün B');
  });

  it('a serialized-planner refusal keeps lineId focus AND its own message with the counts', async () => {
    approveInvoice.mockRejectedValue({
      response: { status: 400, data: { code: 'SERIALIZED_SERIAL_COUNT_MISMATCH', error: 'Line li-1: serialNumbers must carry exactly one entry per received unit', lineId: 'li-1', expected: 3, received: 2 } },
    });
    await renderLoaded();
    fireEvent.click(screen.getByText('inventory:purchaseInvoices.approve'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('inventory:purchaseInvoices.errors.serialCountMismatch|3|2');
    await waitFor(() => expect(ringedCards()).toHaveLength(1));
    expect(ringedCards()[0].textContent).toContain('Ürün A');
  });

  it('a parseLines refusal naming a 0-based lineIndex resolves back to that line and highlights it', async () => {
    updateInvoice.mockRejectedValue({
      response: { status: 400, data: { code: 'PURCHASE_INVOICE_LINE_TRACEABILITY_INVALID', error: 'Purchase invoice line traceability data is invalid', lineIndex: 0, details: [{ code: 'EXPIRY_BEFORE_MANUFACTURE' }] } },
    });
    await renderLoaded();
    // Removing line 2 re-saves the remaining set; the mocked backend refuses it and
    // names index 0 of the submitted array (= the first rendered line).
    fireEvent.click(screen.getAllByLabelText('inventory:purchaseInvoices.removeLine')[1]);
    fireEvent.click(await screen.findByText('inventory:purchaseInvoices.deleteLineConfirm.confirm'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('inventory:purchaseInvoices.errors.traceabilityInvalid');
    await waitFor(() => expect(ringedCards()).toHaveLength(1));
    expect(ringedCards()[0].textContent).toContain('Ürün A');
  });

  it('cancel refused because received stock was already used: the specific shortfall message, not generic, not raw', async () => {
    cancelInvoice.mockRejectedValue({ response: { status: 409, data: { code: 'PURCHASE_INVOICE_CANCELLATION_STOCK_SHORTFALL', error: 'Cannot cancel: stock already consumed' } } });
    await renderLoaded();
    fireEvent.click(screen.getByText('inventory:purchaseInvoices.cancel'));
    const reason = await screen.findByRole('textbox');
    fireEvent.change(reason, { target: { value: 'wrong supplier' } });
    fireEvent.click(screen.getByText('inventory:purchaseInvoices.confirmCancel'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('inventory:purchaseInvoices.errors.cancellationStockShortfall');
    expect(screen.queryByText(/Cannot cancel/)).toBeNull();
  });

  it('approve refused for an invalid receiving location: the location message, not generic', async () => {
    approveInvoice.mockRejectedValue({ response: { status: 409, data: { code: 'LOCATION_INACTIVE', error: 'This location is inactive and cannot receive new stock' } } });
    await renderLoaded();
    fireEvent.click(screen.getByText('inventory:purchaseInvoices.approve'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('inventory:purchaseInvoices.errors.locationInactive');
    expect(screen.queryByText(/inactive and cannot receive/)).toBeNull();
  });

  it('an uncoded 500 shows the generic localized message; the raw backend sentence is never rendered', async () => {
    approveInvoice.mockRejectedValue({ response: { status: 500, data: { error: 'Purchase invoice operation failed' } } });
    await renderLoaded();
    fireEvent.click(screen.getByText('inventory:purchaseInvoices.approve'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('inventory:purchaseInvoices.errors.generic');
    expect(screen.queryByText('Purchase invoice operation failed')).toBeNull();
    expect(ringedCards()).toHaveLength(0);
  });
});
