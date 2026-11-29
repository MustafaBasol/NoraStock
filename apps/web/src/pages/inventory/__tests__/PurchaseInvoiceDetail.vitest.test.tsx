/**
 * PurchaseInvoiceDetail.vitest.test.tsx — US-05.4-E2E131-VAT-001-R1, re-based
 * on the dialog editor by EPIC-05-UX-CONV-001 (user-test remediation).
 *
 * The draft invoice page no longer edits lines inline. It shows stable summary
 * rows with explicit Edit / Delete actions, "+ Satır Ekle" opens the shared
 * line editor empty, and Edit opens the SAME editor prefilled. The properties
 * pinned by the earlier version of this file are kept, re-expressed through
 * that flow:
 *
 *  - a historical VAT rate (%8 / %18, outside the current %0/%1/%10/%20 set)
 *    opens showing itself, survives an unrelated edit, and is never rewritten
 *    unless the operator picks another rate;
 *  - header totals are the shared cent-rounded figures and refresh from the
 *    PERSISTED invoice after a save — never a mix of old and new numbers;
 *  - an approved invoice is read-only and shows its persisted figures.
 *
 * New in this file: the dialog contract (empty vs prefilled, Cancel/Escape
 * never mutate, Save persists and refreshes, failure keeps the dialog open),
 * the unit/serial round-trip that the old inline Save silently dropped, delete
 * rules, product-selector lifecycle scoping, and the layout contract that keeps
 * 4-digit quantities and 7-digit amounts from clipping or overlapping.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import PurchaseInvoiceDetail from '../PurchaseInvoiceDetail';
import type { PurchaseInvoiceDto } from '../../../components/inventory/inventoryApiTypes';

// `t` must be a STABLE function reference across renders: PurchaseInvoiceDetail's
// `load` (useCallback) depends on it, and its effect is `useEffect(() => {
// load(); }, [load])` — a fresh `t` on every render would give `load` a new
// identity every render and re-fire that effect forever (see
// purchaseSuggestionsMobileCard.vitest.test.tsx for the same note).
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

// No printable role: keeps the receipt-label lookup/effect entirely out of
// the way of these assertions.
vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: null }),
}));

// A STABLE navigate identity across renders (see load()'s dependency list).
const navigateSpy = vi.fn();
vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return { ...actual, useParams: () => ({ id: 'inv-1' }), useNavigate: () => navigateSpy };
});

const getById = vi.fn();
const updateInvoice = vi.fn();
const inventoryGetAll = vi.fn();
const inventoryGetById = vi.fn();
const getLastPrices = vi.fn();
const getPurchaseReceiptLabelRecords = vi.fn();
vi.mock('../../../services/api', () => ({
  purchaseInvoiceService: {
    getById: (...args: unknown[]) => getById(...args),
    update: (...args: unknown[]) => updateInvoice(...args),
    getLastPrices: (...args: unknown[]) => getLastPrices(...args),
    approve: vi.fn(),
    cancel: vi.fn(),
  },
  inventoryService: {
    getAll: (...args: unknown[]) => inventoryGetAll(...args),
    getById: (...args: unknown[]) => inventoryGetById(...args),
  },
  inventoryScanService: { resolve: vi.fn() },
  inventoryBatchService: { getForItem: vi.fn().mockResolvedValue({ data: [] }) },
  inventoryCustodyService: {
    getPurchaseReceiptLabelRecords: (...args: unknown[]) => getPurchaseReceiptLabelRecords(...args),
  },
}));

const EDIT = 'inventory:purchaseInvoices.editLine';
const REMOVE = 'inventory:purchaseInvoices.removeLine';
const SAVE_LINE = 'inventory:purchaseInvoices.lineDialog.save';
const QTY = 'inventory:purchaseInvoices.lineQuantityLabel';
const PRICE = 'inventory:purchaseInvoices.lineUnitPriceLabel';
const VAT = 'inventory:purchaseInvoices.lineVatRateLabel';
const ITEM = 'inventory:purchaseInvoices.lineItemLabel';

/** One line at a HISTORICAL rate (%8, outside the current %0/%1/%10/%20 set) plus one at a current rate. */
function invoiceFixture(overrides: Partial<PurchaseInvoiceDto> = {}): PurchaseInvoiceDto {
  return {
    id: 'inv-1',
    invoiceNo: 'INV-1',
    invoiceDate: '2026-01-01',
    dueDate: null,
    status: 'draft',
    supplierId: 'sup-1',
    subtotal: 1200,
    vatAmount: 120,
    total: 1320,
    currency: 'TRY',
    notes: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    items: [
      {
        id: 'li-1',
        inventoryItemId: 'item-1',
        quantity: 10,
        unitPrice: 100,
        vatRate: 0.08,
        lineTotal: 1080, // net 1000, vat 80 (historical %8 rate)
        inventoryItem: { id: 'item-1', name: 'Ürün A', trackingType: 'QUANTITY' },
      },
      {
        id: 'li-2',
        inventoryItemId: 'item-2',
        quantity: 5,
        unitPrice: 40,
        vatRate: 0.2,
        lineTotal: 240, // net 200, vat 40
        inventoryItem: { id: 'item-2', name: 'Ürün B', trackingType: 'QUANTITY' },
      },
    ],
    ...overrides,
  };
}

function page() {
  return (
    <MemoryRouter>
      <PurchaseInvoiceDetail />
    </MemoryRouter>
  );
}

async function openEditor(lineIndex: number) {
  fireEvent.click(screen.getAllByLabelText(EDIT)[lineIndex]);
  return screen.findByRole('dialog');
}

/** The saved invoice the page re-reads after a PUT: quantity 20 on line 1 -> net 2000, vat 160; header 2200 / 200 / 2400. */
function savedInvoiceQty20(): PurchaseInvoiceDto {
  const base = invoiceFixture();
  return invoiceFixture({
    subtotal: 2200,
    vatAmount: 200,
    total: 2400,
    items: [{ ...base.items[0], quantity: 20, lineTotal: 2160 }, base.items[1]],
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  document.body.style.overflow = '';
  inventoryGetAll.mockResolvedValue({ data: [] });
  inventoryGetById.mockResolvedValue({ data: { id: 'item-1', name: 'Ürün A', trackingType: 'QUANTITY' } });
  getLastPrices.mockResolvedValue({ data: { prices: [] } });
  updateInvoice.mockResolvedValue({ data: {} });
  // getRole(null) defaults to 'ASSISTANT' (utils/permissions.ts), which
  // canPrintInventoryLabels allows — so the receipt-label lookup effect DOES
  // fire for an approved invoice even with `user: null`. Resolved harmlessly.
  getPurchaseReceiptLabelRecords.mockResolvedValue({ data: { records: [] } });
});

describe('PurchaseInvoiceDetail — historical VAT rate compatibility (US-05.4-E2E131-VAT-001-R1)', () => {
  it('a persisted %8 line (outside the current %0/%1/%10/%20 set) shows %8 in the row and opens showing %8, not blanked and not converted to %0', async () => {
    getById.mockResolvedValue({ data: invoiceFixture() });
    render(page());
    await screen.findByText('INV-1');
    expect(screen.getAllByText('%8').length).toBeGreaterThan(0);

    const dialog = await openEditor(0);
    expect((within(dialog).getByLabelText(VAT) as HTMLSelectElement).value).toBe('0.08');
  });

  it('a persisted %18 line opens showing %18, not blanked and not converted to a canonical rate', async () => {
    getById.mockResolvedValue({
      data: invoiceFixture({
        items: [
          {
            id: 'li-1',
            inventoryItemId: 'item-1',
            quantity: 10,
            unitPrice: 100,
            vatRate: 0.18,
            lineTotal: 1180,
            inventoryItem: { id: 'item-1', name: 'Ürün A', trackingType: 'QUANTITY' },
          },
        ],
      }),
    });
    render(page());
    await screen.findByText('INV-1');

    const dialog = await openEditor(0);
    expect((within(dialog).getByLabelText(VAT) as HTMLSelectElement).value).toBe('0.18');
  });

  it('opening a line and saving it untouched re-submits %8 unchanged (and %20 on the other line)', async () => {
    getById.mockResolvedValue({ data: invoiceFixture() });
    render(page());
    await screen.findByText('INV-1');

    const dialog = await openEditor(0);
    fireEvent.click(within(dialog).getByText(SAVE_LINE));

    await waitFor(() => expect(updateInvoice).toHaveBeenCalledTimes(1));
    const [invoiceId, payload] = updateInvoice.mock.calls[0];
    expect(invoiceId).toBe('inv-1');
    expect(payload.items[0].vatRate).toBe(0.08);
    expect(payload.items[1].vatRate).toBe(0.2);
  });

  it('editing an unrelated field (quantity) on the historical-rate line preserves its %8 rate', async () => {
    getById.mockResolvedValueOnce({ data: invoiceFixture() }).mockResolvedValue({ data: savedInvoiceQty20() });
    render(page());
    await screen.findByText('INV-1');

    const dialog = await openEditor(0);
    fireEvent.change(within(dialog).getByLabelText(QTY), { target: { value: '25' } });
    expect((within(dialog).getByLabelText(VAT) as HTMLSelectElement).value).toBe('0.08');

    fireEvent.click(within(dialog).getByText(SAVE_LINE));
    await waitFor(() => expect(updateInvoice).toHaveBeenCalledTimes(1));
    const [, payload] = updateInvoice.mock.calls[0];
    expect(payload.items[0].quantity).toBe(25);
    expect(payload.items[0].vatRate).toBe(0.08);
  });

  it('explicitly changing a historical-rate line to a current canonical rate (%20) works and is what gets saved', async () => {
    getById.mockResolvedValue({ data: invoiceFixture() });
    render(page());
    await screen.findByText('INV-1');

    const dialog = await openEditor(0);
    fireEvent.change(within(dialog).getByLabelText(VAT), { target: { value: '0.2' } });
    fireEvent.click(within(dialog).getByText(SAVE_LINE));

    await waitFor(() => expect(updateInvoice).toHaveBeenCalledTimes(1));
    expect(updateInvoice.mock.calls[0][1].items[0].vatRate).toBe(0.2);
  });

  it('an APPROVED invoice (read-only) renders its exact persisted %8 rate as text, with no Edit/Delete/Add controls', async () => {
    getById.mockResolvedValue({ data: invoiceFixture({ status: 'approved' }) });
    render(page());
    await screen.findByText('INV-1');

    expect(screen.getAllByText('%8').length).toBeGreaterThan(0);
    expect(screen.queryAllByLabelText(EDIT).length).toBe(0);
    expect(screen.queryAllByLabelText(REMOVE).length).toBe(0);
    expect(screen.queryByText('inventory:purchaseInvoices.addLine')).toBeNull();
    expect(document.querySelector('input[type="number"]')).toBeNull();
  });
});

describe('PurchaseInvoiceDetail — totals follow the persisted invoice (US-05.4-E2E131-VAT-001-R1)', () => {
  it('on load, the header totals already equal the persisted figures (no jump)', async () => {
    getById.mockResolvedValue({ data: invoiceFixture() });
    render(page());
    await screen.findByText('INV-1');

    await waitFor(() => expect(screen.getByText('1320')).toBeTruthy());
    expect(screen.getByText('1200')).toBeTruthy();
    expect(screen.getByText('120')).toBeTruthy();
  });

  it('saving a line refreshes the line total AND the subtotal / VAT / grand total from the persisted invoice; the stale numbers disappear', async () => {
    getById.mockResolvedValueOnce({ data: invoiceFixture() }).mockResolvedValue({ data: savedInvoiceQty20() });
    render(page());
    await screen.findByText('1320');

    const dialog = await openEditor(0);
    fireEvent.change(within(dialog).getByLabelText(QTY), { target: { value: '20' } });
    fireEvent.click(within(dialog).getByText(SAVE_LINE));

    await waitFor(() => expect(screen.getByText('2400')).toBeTruthy());
    expect(screen.getByText('2200')).toBeTruthy();
    expect(screen.getByText('200')).toBeTruthy();
    expect(screen.getAllByText('2160').length).toBeGreaterThan(0);
    expect(screen.queryByText('1320')).toBeNull();
    expect(screen.queryByText('1200')).toBeNull();
    expect(screen.queryAllByText('1080').length).toBe(0);
    // The dialog closed and the page was refreshed in place — not blanked and reloaded.
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('the editor previews the line total live with the shared cent-rounding contract (net+VAT of the CURRENT inputs)', async () => {
    getById.mockResolvedValue({ data: invoiceFixture() });
    render(page());
    await screen.findByText('1320');

    const dialog = await openEditor(0);
    fireEvent.change(within(dialog).getByLabelText(QTY), { target: { value: '20' } });

    // net 2000, vat 160, gross 2160 — computed by purchaseInvoiceLines.ts, not re-derived here.
    await waitFor(() => expect(within(dialog).getByText('2160')).toBeTruthy());
    expect(within(dialog).getByText('160')).toBeTruthy();
    // Nothing was persisted or changed on the page behind the dialog.
    expect(updateInvoice).not.toHaveBeenCalled();
    expect(screen.getByText('1320')).toBeTruthy();
  });

  it('an APPROVED (read-only) invoice always shows the persisted header totals, never a live recomputation', async () => {
    getById.mockResolvedValue({ data: invoiceFixture({ status: 'approved' }) });
    render(page());
    await screen.findByText('INV-1');

    await waitFor(() => expect(screen.getByText('1320')).toBeTruthy());
    expect(screen.getByText('1200')).toBeTruthy();
    expect(screen.getByText('120')).toBeTruthy();
  });
});

describe('PurchaseInvoiceDetail — line dialog contract (EPIC-05-UX-CONV-001)', () => {
  it('the draft page shows read-only summary rows: no inline inputs, no selects, one Edit and one Delete per line', async () => {
    getById.mockResolvedValue({ data: invoiceFixture() });
    render(page());
    await screen.findByText('INV-1');

    const list = screen.getByTestId('purchase-invoice-lines');
    expect(list.querySelectorAll('input, select, textarea').length).toBe(0);
    expect(screen.getAllByLabelText(EDIT).length).toBe(2);
    expect(screen.getAllByLabelText(REMOVE).length).toBe(2);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('"+ Satır Ekle" opens an EMPTY editor: no item, default quantity 1, blank price', async () => {
    getById.mockResolvedValue({ data: invoiceFixture() });
    render(page());
    await screen.findByText('INV-1');

    fireEvent.click(screen.getByText('inventory:purchaseInvoices.addLine'));
    const dialog = await screen.findByRole('dialog');

    expect(within(dialog).getByText('inventory:purchaseInvoices.lineDialog.addTitle')).toBeTruthy();
    expect(within(dialog).getByText('inventory:purchaseInvoices.selectItem')).toBeTruthy();
    expect((within(dialog).getByLabelText(QTY) as HTMLInputElement).value).toBe('1');
    expect((within(dialog).getByLabelText(PRICE) as HTMLInputElement).value).toBe('');
  });

  it('Edit opens the SAME editor PREFILLED with the line\'s current values', async () => {
    getById.mockResolvedValue({ data: invoiceFixture() });
    render(page());
    await screen.findByText('INV-1');

    const dialog = await openEditor(0);

    expect(within(dialog).getByText('inventory:purchaseInvoices.lineDialog.editTitle')).toBeTruthy();
    expect(within(dialog).getByText('Ürün A')).toBeTruthy();
    expect((within(dialog).getByLabelText(QTY) as HTMLInputElement).value).toBe('10');
    expect((within(dialog).getByLabelText(PRICE) as HTMLInputElement).value).toBe('100');
    expect((within(dialog).getByLabelText(VAT) as HTMLSelectElement).value).toBe('0.08');
  });

  it('Cancel, the X button, Escape and a backdrop click each close the dialog WITHOUT calling the API or touching the totals', async () => {
    getById.mockResolvedValue({ data: invoiceFixture() });
    render(page());
    await screen.findByText('1320');

    // Cancel
    let dialog = await openEditor(0);
    fireEvent.change(within(dialog).getByLabelText(QTY), { target: { value: '999' } });
    fireEvent.click(within(dialog).getByText('common:cancel'));
    expect(screen.queryByRole('dialog')).toBeNull();

    // X
    dialog = await openEditor(0);
    fireEvent.click(within(dialog).getByLabelText('common:close'));
    expect(screen.queryByRole('dialog')).toBeNull();

    // Escape
    await openEditor(0);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();

    // Backdrop
    dialog = await openEditor(0);
    fireEvent.mouseDown(dialog.parentElement as HTMLElement);
    expect(screen.queryByRole('dialog')).toBeNull();

    expect(updateInvoice).not.toHaveBeenCalled();
    expect(getById).toHaveBeenCalledTimes(1); // never re-read either
    expect(screen.getByText('1320')).toBeTruthy();
    // Reopening shows the ORIGINAL quantity, not the discarded 999.
    dialog = await openEditor(0);
    expect((within(dialog).getByLabelText(QTY) as HTMLInputElement).value).toBe('10');
  });

  it('is an accessible modal: role=dialog, aria-modal, labelled by its title, focus moves inside, Tab wraps, focus returns to the opener, page scroll is locked and restored', async () => {
    getById.mockResolvedValue({ data: invoiceFixture() });
    render(page());
    await screen.findByText('INV-1');

    const opener = screen.getAllByLabelText(EDIT)[0];
    opener.focus();
    const dialog = await openEditor(0);

    expect(dialog.getAttribute('aria-modal')).toBe('true');
    const titleId = dialog.getAttribute('aria-labelledby')!;
    expect(document.getElementById(titleId)?.textContent).toBe('inventory:purchaseInvoices.lineDialog.editTitle');
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.body.style.overflow).toBe('hidden');

    // Tab from the last focusable wraps to the first.
    const focusables = Array.from(
      dialog.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled])'),
    );
    focusables[focusables.length - 1].focus();
    fireEvent.keyDown(focusables[focusables.length - 1], { key: 'Tab' });
    expect(document.activeElement).toBe(focusables[0]);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.body.style.overflow).toBe('');
    expect(document.activeElement).toBe(opener);
  });

  it('keeps Save/Cancel outside the scroll body of a viewport-bounded panel (reachable on short screens)', async () => {
    getById.mockResolvedValue({ data: invoiceFixture() });
    render(page());
    await screen.findByText('INV-1');
    const dialog = await openEditor(0);

    const body = screen.getByTestId('purchase-line-dialog-body');
    const actions = screen.getByTestId('purchase-line-dialog-actions');
    expect(dialog.className).toContain('max-h-[calc(100dvh');
    expect(dialog.className).toContain('flex-col');
    expect(body.className).toContain('overflow-y-auto');
    expect(body.contains(actions)).toBe(false);
    expect(actions.className).toContain('shrink-0');
    expect(within(actions).getByText(SAVE_LINE)).toBeTruthy();
    expect(within(actions).getByText('common:cancel')).toBeTruthy();
  });

  it('adds a line through the product selector, persists all three lines, and keeps existing lines\' unit and serial slots (the old inline Save dropped both)', async () => {
    const base = invoiceFixture();
    getById.mockResolvedValue({
      data: invoiceFixture({
        items: [
          { ...base.items[0], unitId: 'unit-koli' },
          {
            ...base.items[1],
            quantity: 2,
            inventoryItem: { id: 'item-2', name: 'Ürün B', trackingType: 'SERIALIZED' },
            serialNumbers: ['SN-1', ''],
          },
        ],
      }),
    });
    inventoryGetAll.mockResolvedValue({
      data: [{ id: 'item-9', name: 'Yeni Ürün', trackingType: 'QUANTITY', barcode: '999' }],
    });
    render(page());
    await screen.findByText('INV-1');

    fireEvent.click(screen.getByText('inventory:purchaseInvoices.addLine'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByLabelText(ITEM));
    fireEvent.click(await screen.findByText('Yeni Ürün'));
    fireEvent.change(within(dialog).getByLabelText(PRICE), { target: { value: '12.5' } });
    fireEvent.click(within(dialog).getByText(SAVE_LINE));

    await waitFor(() => expect(updateInvoice).toHaveBeenCalledTimes(1));
    const items = updateInvoice.mock.calls[0][1].items;
    expect(items).toHaveLength(3);
    expect(items[0].unitId).toBe('unit-koli');
    expect(items[1].serialNumbers).toEqual(['SN-1', '']);
    expect(items[2]).toMatchObject({ inventoryItemId: 'item-9', quantity: 1, unitPrice: 12.5 });
  });

  it('the product selector asks only for ACTIVE products (an inactive product is not offered on a new line)', async () => {
    getById.mockResolvedValue({ data: invoiceFixture() });
    render(page());
    await screen.findByText('INV-1');

    fireEvent.click(screen.getByText('inventory:purchaseInvoices.addLine'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByLabelText(ITEM));

    await waitFor(() => expect(inventoryGetAll).toHaveBeenCalled());
    expect(inventoryGetAll.mock.calls[0][0]).toMatchObject({ isActive: 'true' });
  });

  it('a refused save keeps the dialog open with the translated error, keeps the operator\'s input, and leaves the page untouched', async () => {
    getById.mockResolvedValue({ data: invoiceFixture() });
    updateInvoice.mockRejectedValue({ response: { status: 400, data: { code: 'PURCHASE_INVOICE_LINE_INVALID', error: 'raw' } } });
    render(page());
    await screen.findByText('1320');

    const dialog = await openEditor(0);
    fireEvent.change(within(dialog).getByLabelText(QTY), { target: { value: '33' } });
    fireEvent.click(within(dialog).getByText(SAVE_LINE));

    await waitFor(() => expect(screen.getByTestId('purchase-line-dialog-error')).toBeTruthy());
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect((within(dialog).getByLabelText(QTY) as HTMLInputElement).value).toBe('33');
    expect(screen.getByText('1320')).toBeTruthy();
    expect(getById).toHaveBeenCalledTimes(1);
  });

  it('client validation runs before any request: a blank price is refused in the dialog', async () => {
    getById.mockResolvedValue({ data: invoiceFixture() });
    render(page());
    await screen.findByText('INV-1');

    const dialog = await openEditor(0);
    fireEvent.change(within(dialog).getByLabelText(PRICE), { target: { value: '' } });
    fireEvent.click(within(dialog).getByText(SAVE_LINE));

    await waitFor(() => expect(screen.getByTestId('purchase-line-dialog-error')).toBeTruthy());
    expect(updateInvoice).not.toHaveBeenCalled();
    expect(within(dialog).getByLabelText(PRICE).getAttribute('aria-invalid')).toBe('true');
  });

  it('a duplicate QUANTITY product is refused by the same cross-line rule the create form applies', async () => {
    getById.mockResolvedValue({ data: invoiceFixture() });
    inventoryGetAll.mockResolvedValue({ data: [{ id: 'item-1', name: 'Ürün A', trackingType: 'QUANTITY' }] });
    render(page());
    await screen.findByText('INV-1');

    fireEvent.click(screen.getByText('inventory:purchaseInvoices.addLine'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByLabelText(ITEM));
    fireEvent.click(await screen.findByText('Ürün A', { selector: 'span.block' }));
    fireEvent.change(within(dialog).getByLabelText(PRICE), { target: { value: '5' } });
    fireEvent.click(within(dialog).getByText(SAVE_LINE));

    await waitFor(() => expect(screen.getByTestId('purchase-line-dialog-error')).toBeTruthy());
    expect(updateInvoice).not.toHaveBeenCalled();
  });
});

describe('PurchaseInvoiceDetail — delete line', () => {
  it('asks for confirmation, then persists the remaining lines', async () => {
    getById.mockResolvedValue({ data: invoiceFixture() });
    render(page());
    await screen.findByText('INV-1');

    fireEvent.click(screen.getAllByLabelText(REMOVE)[1]);
    expect(updateInvoice).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByText('inventory:purchaseInvoices.deleteLineConfirm.confirm'));

    await waitFor(() => expect(updateInvoice).toHaveBeenCalledTimes(1));
    const items = updateInvoice.mock.calls[0][1].items;
    expect(items).toHaveLength(1);
    expect(items[0].inventoryItemId).toBe('item-1');
  });

  it('cancelling the confirmation deletes nothing', async () => {
    getById.mockResolvedValue({ data: invoiceFixture() });
    render(page());
    await screen.findByText('INV-1');

    fireEvent.click(screen.getAllByLabelText(REMOVE)[0]);
    const confirmTitle = await screen.findByText('inventory:purchaseInvoices.deleteLineConfirm.title');
    const confirmDialog = confirmTitle.closest('[role="dialog"]') as HTMLElement;
    fireEvent.click(within(confirmDialog).getByText('common:cancel'));

    expect(updateInvoice).not.toHaveBeenCalled();
    expect(screen.getAllByLabelText(REMOVE).length).toBe(2);
  });

  it('the only remaining line cannot be deleted (the backend refuses an empty line set)', async () => {
    getById.mockResolvedValue({ data: invoiceFixture({ items: [invoiceFixture().items[0]] }) });
    render(page());
    await screen.findByText('INV-1');

    expect((screen.getByLabelText(REMOVE) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('PurchaseInvoiceDetail — high-value layout contract (EPIC-05-UX-CONV-001)', () => {
  const HIGH_INVOICE = () =>
    invoiceFixture({
      subtotal: 3000000,
      vatAmount: 600000,
      total: 3600000,
      items: [
        {
          id: 'li-1',
          inventoryItemId: 'item-1',
          quantity: 1000,
          unitPrice: 3000,
          vatRate: 0.2,
          lineTotal: 3600000,
          inventoryItem: { id: 'item-1', name: 'Ürün A', trackingType: 'QUANTITY' },
        },
      ],
    });

  it('renders a 4-digit quantity, a 4-digit price, and 6-7 digit KDV / line total / header totals in full (no truncation, no rounding of the display)', async () => {
    getById.mockResolvedValue({ data: HIGH_INVOICE() });
    render(page());
    await screen.findByText('INV-1');

    const row = screen.getByTestId('purchase-invoice-line');
    expect(within(row).getByText('1000')).toBeTruthy();
    expect(within(row).getByText('3000')).toBeTruthy();
    expect(within(row).getByText('600000')).toBeTruthy(); // KDV Tutarı
    expect(within(row).getByText('3600000')).toBeTruthy(); // Satır Toplamı
    const totals = screen.getByTestId('purchase-invoice-totals');
    expect(within(totals).getByText('3000000')).toBeTruthy();
    expect(within(totals).getByText('600000')).toBeTruthy();
    expect(within(totals).getByText('3600000')).toBeTruthy();
  });

  it('every figure is nowrap tabular text in a track with a readable minimum, so neighbours cannot overlap', async () => {
    getById.mockResolvedValue({ data: HIGH_INVOICE() });
    render(page());
    await screen.findByText('INV-1');

    const row = screen.getByTestId('purchase-invoice-line');
    const figures = row.querySelectorAll('dd');
    expect(figures.length).toBe(5);
    figures.forEach((dd) => {
      expect(dd.className).toContain('whitespace-nowrap');
      expect(dd.className).toContain('tabular-nums');
    });
    // Auto-fit tracks with a minimum — NOT fixed 1/12 column spans (the root cause of the clipping).
    expect(row.querySelector('dl')!.className).toContain('grid-cols-[repeat(auto-fit,minmax(');
    expect(row.querySelector('dl')!.className).not.toMatch(/col-span-1\b/);
  });

  it('in the editor, quantity/price inputs are full-width in auto-fit tracks and the derived KDV / total are nowrap, so 1000 x 3000 stays readable', async () => {
    getById.mockResolvedValue({ data: HIGH_INVOICE() });
    render(page());
    await screen.findByText('INV-1');

    const dialog = await openEditor(0);
    const qty = within(dialog).getByLabelText(QTY) as HTMLInputElement;
    const price = within(dialog).getByLabelText(PRICE) as HTMLInputElement;
    expect(qty.value).toBe('1000');
    expect(price.value).toBe('3000');
    expect(qty.className).toContain('w-full');
    expect(price.className).toContain('w-full');
    expect(qty.parentElement!.parentElement!.className).toContain('grid-cols-[repeat(auto-fit,minmax(');

    const kdv = within(dialog).getByText('600000');
    const total = within(dialog).getByText('3600000');
    expect(kdv.className).toContain('whitespace-nowrap');
    expect(total.className).toContain('whitespace-nowrap');

    // A larger quantity still recomputes correctly (4 digits -> 5 digits).
    fireEvent.change(qty, { target: { value: '12000' } });
    await waitFor(() => expect(within(dialog).getByText('43200000')).toBeTruthy());
    expect(within(dialog).getByText('7200000')).toBeTruthy();
  });

  it('labels stay associated with their controls (getByLabelText by the visible label resolves the input)', async () => {
    getById.mockResolvedValue({ data: invoiceFixture() });
    render(page());
    await screen.findByText('INV-1');
    const dialog = await openEditor(0);

    const qtyLabel = within(dialog).getByText('inventory:transaction.fields.quantity *');
    expect(qtyLabel.getAttribute('for')).toBe(within(dialog).getByLabelText(QTY).id);
  });
});
