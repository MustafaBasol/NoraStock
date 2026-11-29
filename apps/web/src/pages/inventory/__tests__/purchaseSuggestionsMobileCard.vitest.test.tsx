/**
 * purchaseSuggestionsMobileCard.vitest.test.tsx — EPIC-05-UX-MOB-001,
 * reshaped by EPIC-05-INV-PROC-CONSISTENCY-001 (round 4, Additional Defect C).
 *
 * A real-browser audit at 390px found the Purchase Suggestions table's whole
 * point — the "Taslak Oluştur" (create draft) call-to-action, its 7th and
 * last column — scrolled off-screen. A user had to know to scroll a table
 * sideways to discover the only action this screen offers. Below `sm` the
 * table is now replaced by a card list (same `rows` data, same `startDraft`
 * handler); this suite proves the button rendered in a mobile card actually
 * drives the real hand-off to the draft purchase invoice flow, not a inert
 * decorative copy.
 *
 * ROUND 4 correction: `startDraft` used to `navigate('/inventory/purchase-invoices',
 * { state: { purchaseDraftPrefill } })` — a real route change the instant the
 * button was clicked, with the draft form modal only appearing because the
 * DESTINATION page auto-opened it from router state. Production report:
 * the background page silently became Purchase Invoices while the operator
 * was still looking at what they thought was a modal over Purchase
 * Suggestions, so Cancel left them on the wrong page. The control now opens
 * the SAME PurchaseInvoiceFormModal locally, over this page, with no route
 * change at all; a route change is now reserved for AFTER a successful
 * create — the same "go to the new draft's own detail page" destination
 * PurchaseInvoices.tsx's own "+ Yeni Alış Faturası" button already uses.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import PurchaseSuggestions from '../PurchaseSuggestions';

// `t` must be a STABLE function reference across renders: PurchaseSuggestions'
// own `load` is a useCallback keyed on `[t]`, wrapped in
// `useEffect(() => { load(); }, [load])` — a fresh `t` closure every render
// (the naive `useTranslation: () => ({ t: (k) => k })` shape) would make
// `load` a new reference every render and refetch in an infinite loop.
const mockT = (key: string, opts?: { defaultValue?: string; count?: number }) => opts?.defaultValue ?? key;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT }),
}));

vi.mock('../../../context/ClinicPreferencesContext', () => ({
  useClinicPreferences: () => ({
    formatCurrency: (amount: number) => `₺${amount}`,
    formatDate: (d: string) => d,
  }),
}));

// EPIC-05-UX-MOBILE-CLINIC-001-R2 — `load` now depends on selectedClinicId
// (see that file's own clinic-refresh fix), so this page needs useClinic().
vi.mock('../../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: 'clinic-1' }),
}));

const navigateSpy = vi.fn();
vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => navigateSpy };
});

const getSuggestions = vi.fn();
const createInvoice = vi.fn();
const getInventoryItemById = vi.fn();
vi.mock('../../../services/api', () => ({
  purchaseSuggestionService: {
    get: (...args: unknown[]) => getSuggestions(...args),
  },
  purchaseInvoiceService: {
    create: (...args: unknown[]) => createInvoice(...args),
    getLastPrices: vi.fn().mockResolvedValue({ data: { prices: [] } }),
  },
  inventoryService: {
    getById: (...args: unknown[]) => getInventoryItemById(...args),
    getAll: vi.fn().mockResolvedValue({ data: [] }),
  },
  supplierService: {
    getAll: vi.fn().mockResolvedValue({ data: [] }),
    getById: vi.fn(),
  },
  inventoryScanService: { resolve: vi.fn() },
  inventoryBatchService: { getForItem: vi.fn().mockResolvedValue({ data: [] }) },
}));

const row = {
  itemId: 'item-1',
  name: 'Eldiven M',
  severity: 'BELOW_MINIMUM' as const,
  currentStock: 3,
  minimumStock: 20,
  targetStock: 20,
  suggestedQty: 17,
  manualEntryReason: null,
  suggestedPurchaseUnitQty: null,
  purchaseUnit: null,
  baseUnit: { abbreviation: 'piece', name: 'piece' },
  legacyUnitLabel: null,
  requiresLotNoOnPurchase: false,
  requiresSerialNoOnPurchase: false,
  lastPurchase: null,
};

function renderPage() {
  return render(
    <MemoryRouter>
      <PurchaseSuggestions />
    </MemoryRouter>,
  );
}

describe('PurchaseSuggestions — mobile card "Taslak Oluştur" hand-off (EPIC-05-UX-MOB-001, round 4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSuggestions.mockResolvedValue({
      data: { items: [row], returnedCount: 1, criticalStockItemCount: 1, truncated: false, generatedAt: '2026-01-01' },
    });
    getInventoryItemById.mockResolvedValue({
      data: { id: 'item-1', name: 'Eldiven M', trackingType: 'QUANTITY', purchaseUnitId: null, consumptionUnitId: null },
    });
  });

  it('renders the suggestion in both the mobile card list and the desktop table', async () => {
    renderPage();
    const matches = await screen.findAllByText('Eldiven M');
    expect(matches).toHaveLength(2);
    expect(matches[0].closest('.sm\\:hidden')).toBeTruthy();
    expect(matches[1].closest('.hidden.sm\\:block')).toBeTruthy();
  });

  it('clicking "Taslak Oluştur" INSIDE the mobile card opens the draft modal IN PLACE, with NO route change', async () => {
    renderPage();
    const matches = await screen.findAllByText('Eldiven M');
    const mobileCard = matches[0].closest('.sm\\:hidden') as HTMLElement;
    expect(mobileCard).toBeTruthy();

    const createDraftButtons = Array.from(mobileCard.querySelectorAll('button')).filter((b) =>
      b.textContent?.includes('inventory:purchaseSuggestions.createDraft'),
    );
    expect(createDraftButtons).toHaveLength(1);
    fireEvent.click(createDraftButtons[0]);

    // The modal itself is the SAME PurchaseInvoiceFormModal the invoice list
    // uses — its own dialog title is the give-away it actually opened.
    await screen.findByText('inventory:purchaseInvoices.newInvoice');

    // No navigation at all on OPEN — the background page/URL is untouched.
    expect(navigateSpy).not.toHaveBeenCalled();
  });

  it('cancelling the draft modal never navigates and never creates anything', async () => {
    renderPage();
    const matches = await screen.findAllByText('Eldiven M');
    const mobileCard = matches[0].closest('.sm\\:hidden') as HTMLElement;
    const createDraftButtons = Array.from(mobileCard.querySelectorAll('button')).filter((b) =>
      b.textContent?.includes('inventory:purchaseSuggestions.createDraft'),
    );
    fireEvent.click(createDraftButtons[0]);
    await screen.findByText('inventory:purchaseInvoices.newInvoice');

    fireEvent.click(screen.getByLabelText('common:close'));

    await waitFor(() => expect(screen.queryByText('inventory:purchaseInvoices.newInvoice')).toBeNull());
    expect(createInvoice).not.toHaveBeenCalled();
    expect(navigateSpy).not.toHaveBeenCalled();
  });
});
