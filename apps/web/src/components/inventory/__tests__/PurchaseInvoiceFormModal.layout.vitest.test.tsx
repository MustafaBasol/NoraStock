/**
 * PurchaseInvoiceFormModal.layout.vitest.test.tsx — EPIC-05-UX-CONV-001
 * (user-test remediation, Issue A / C).
 *
 * Production report on "Yeni Alış Faturası": at 3-4 digit quantities the
 * quantity input clipped its own value, and large unit prices produced
 * 5-7 digit KDV / line-total figures that overlapped their neighbours. Root
 * cause: a 12-column grid inside a `max-w-3xl` dialog gave Quantity, KDV Tutarı
 * and Satır Toplamı ONE column (~55 px) each.
 *
 * jsdom has no layout engine, so this pins what jsdom CAN prove:
 *   1. the arithmetic for realistic high-value lines is exact and the whole
 *      figure reaches the DOM (nothing rounded or elided for display);
 *   2. the STRUCTURAL contract that makes the layout safe — content-sized
 *      auto-fit tracks instead of fixed 1/12 spans, nowrap figures, a wrapping
 *      derived-amount row, a wider dialog;
 *   3. the dialog is viewport-bounded with pinned Save/Cancel and a scroll lock;
 *   4. the create form and the draft dialog share ONE line editor and ONE wire
 *      mapping (unit + serial slots included);
 *   5. the product selector asks for ACTIVE products only.
 * Real rendering at 1440/1280/1024/768/390 is verified in the browser and
 * recorded in the evidence document.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';
import PurchaseInvoiceFormModal from '../PurchaseInvoiceFormModal';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../../../context/ClinicPreferencesContext', () => ({
  useClinicPreferences: () => ({ formatCurrency: (n: number) => String(n) }),
}));

const supplierGetAll = vi.fn();
const inventoryGetAll = vi.fn();
const getLastPrices = vi.fn();
vi.mock('../../../services/api', () => ({
  supplierService: { getAll: (...a: unknown[]) => supplierGetAll(...a), getById: vi.fn() },
  inventoryService: { getAll: (...a: unknown[]) => inventoryGetAll(...a), getById: vi.fn() },
  purchaseInvoiceService: { getLastPrices: (...a: unknown[]) => getLastPrices(...a) },
  inventoryScanService: { resolve: vi.fn() },
  inventoryBatchService: { getForItem: vi.fn().mockResolvedValue({ data: [] }) },
}));

const ITEM = 'inventory:purchaseInvoices.lineItemLabel';
const QTY = 'inventory:purchaseInvoices.lineQuantityLabel';
const PRICE = 'inventory:purchaseInvoices.lineUnitPriceLabel';
const VAT = 'inventory:purchaseInvoices.lineVatRateLabel';

beforeEach(() => {
  vi.clearAllMocks();
  document.body.style.overflow = '';
  supplierGetAll.mockResolvedValue({ data: [{ id: 'sup-1', name: 'Tedarikçi' }] });
  inventoryGetAll.mockResolvedValue({
    data: [{ id: 'item-1', name: 'Ürün A', trackingType: 'QUANTITY' }],
  });
  getLastPrices.mockResolvedValue({ data: { prices: [] } });
  (Element.prototype as any).scrollIntoView = vi.fn();
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    cb(0);
    return 0;
  });
});

async function pickItemAndEnter(quantity: string, price: string, vatRate = '0.2') {
  fireEvent.click(screen.getByLabelText(ITEM));
  fireEvent.click(await screen.findByText('Ürün A'));
  fireEvent.change(screen.getByLabelText(QTY), { target: { value: quantity } });
  fireEvent.change(screen.getByLabelText(PRICE), { target: { value: price } });
  fireEvent.change(screen.getByLabelText(VAT), { target: { value: vatRate } });
}

describe('PurchaseInvoiceFormModal — high-value lines stay exact and fully rendered', () => {
  it.each([
    // quantity, unit price, vat rate, expected net, expected VAT, expected gross
    ['300', '3000', '0.2', '900000', '180000', '1080000'],
    ['1000', '3000', '0.2', '3000000', '600000', '3600000'],
    ['12500', '4499.99', '0.1', '56249875', '5624987.5', '61874862.5'],
  ])('quantity %s x %s at VAT %s -> net %s, KDV %s, total %s (line row AND footer agree)', async (qty, price, rate, net, vat, gross) => {
    render(<PurchaseInvoiceFormModal onCreate={vi.fn()} onClose={vi.fn()} />);
    await pickItemAndEnter(qty, price, rate);

    const line = screen.getByTestId('purchase-line-fields');
    const totals = screen.getByTestId('purchase-invoice-totals');
    await waitFor(() => expect(line.textContent).toContain(gross));
    // The line's own KDV and total, and the footer's Ara / KDV / Genel Toplam.
    expect(line.textContent).toContain(vat);
    expect(totals.textContent).toContain(net);
    expect(totals.textContent).toContain(vat);
    expect(totals.textContent).toContain(gross);
    // The typed quantity is still the input's value — never clipped/normalised away.
    expect((screen.getByLabelText(QTY) as HTMLInputElement).value).toBe(qty);
  });

  it('the submitted payload carries the exact high-value numbers (layout work changed no semantics)', async () => {
    const onCreate = vi.fn().mockResolvedValue(undefined);
    render(<PurchaseInvoiceFormModal onCreate={onCreate} onClose={vi.fn()} />);
    fireEvent.click(screen.getByLabelText('inventory:purchaseInvoices.fields.supplier'));
    fireEvent.click(await screen.findByText('Tedarikçi'));
    fireEvent.change(document.getElementById('pi-invoice-no')!, { target: { value: 'INV-BIG' } });
    await pickItemAndEnter('1000', '3000');

    fireEvent.click(screen.getByRole('button', { name: 'inventory:purchaseInvoices.createDraft' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(onCreate.mock.calls[0][0].items[0]).toMatchObject({
      inventoryItemId: 'item-1',
      quantity: 1000,
      unitPrice: 3000,
      vatRate: 0.2,
    });
  });
});

describe('PurchaseInvoiceFormModal — structural layout contract', () => {
  it('sizes the numeric inputs by CONTENT (auto-fit tracks with a minimum), not by fixed 1/12 column spans', () => {
    render(<PurchaseInvoiceFormModal onCreate={vi.fn()} onClose={vi.fn()} />);
    const qty = screen.getByLabelText(QTY);
    const track = qty.parentElement!.parentElement!;
    expect(track.className).toContain('grid-cols-[repeat(auto-fit,minmax(');
    // The old layout's tell: a single-column span squeezing quantity / KDV / total.
    const fields = screen.getByTestId('purchase-line-fields');
    expect(fields.innerHTML).not.toMatch(/sm:col-span-1\b/);
    expect(fields.innerHTML).not.toMatch(/grid-cols-12/);
    expect(qty.className).toContain('w-full');
  });

  it('derived KDV and line total are nowrap tabular figures in a WRAPPING row, so a long figure moves its sibling instead of overlapping it', async () => {
    render(<PurchaseInvoiceFormModal onCreate={vi.fn()} onClose={vi.fn()} />);
    await pickItemAndEnter('1000', '3000');

    const line = screen.getByTestId('purchase-line-fields');
    const total = Array.from(line.querySelectorAll('span')).find((s) => s.textContent === '3600000')!;
    const kdv = Array.from(line.querySelectorAll('span')).find((s) => s.textContent === '600000')!;
    for (const el of [total, kdv]) {
      expect(el.className).toContain('whitespace-nowrap');
      expect(el.className).toContain('tabular-nums');
    }
    expect(total.parentElement!.parentElement!.className).toContain('flex-wrap');
  });

  it('the footer totals block uses nowrap figures too', async () => {
    render(<PurchaseInvoiceFormModal onCreate={vi.fn()} onClose={vi.fn()} />);
    await pickItemAndEnter('1000', '3000');
    const totals = screen.getByTestId('purchase-invoice-totals');
    Array.from(totals.querySelectorAll('span'))
      .filter((s) => /^\d+$/.test(s.textContent ?? ''))
      .forEach((s) => expect(s.className).toContain('whitespace-nowrap'));
  });

  it('is a wider (max-w-4xl), viewport-bounded dialog: header/footer pinned, the body is the only scroll container, page scroll locked and restored', () => {
    const { unmount } = render(<PurchaseInvoiceFormModal onCreate={vi.fn()} onClose={vi.fn()} />);
    const panel = screen.getByTestId('purchase-invoice-form-panel');
    const body = screen.getByTestId('purchase-invoice-form-body');
    const actions = screen.getByTestId('purchase-invoice-form-actions');

    expect(panel.className).toContain('max-w-4xl');
    expect(panel.className).toContain('max-h-[calc(100dvh');
    expect(panel.className).toContain('flex-col');
    expect(body.className).toContain('overflow-y-auto');
    expect(body.contains(actions)).toBe(false);
    expect(actions.className).toContain('shrink-0');
    expect(panel.getAttribute('role')).toBe('dialog');
    expect(panel.getAttribute('aria-modal')).toBe('true');
    expect(document.body.style.overflow).toBe('hidden');

    unmount();
    expect(document.body.style.overflow).toBe('');
  });

  it('labels are associated with their inputs (label[for] -> input#id) for quantity, price and VAT rate', () => {
    render(<PurchaseInvoiceFormModal onCreate={vi.fn()} onClose={vi.fn()} />);
    for (const [labelText, control] of [
      ['inventory:transaction.fields.quantity *', screen.getByLabelText(QTY)],
      ['inventory:purchaseInvoices.fields.unitPrice *', screen.getByLabelText(PRICE)],
      ['inventory:purchaseInvoices.fields.vatRate', screen.getByLabelText(VAT)],
    ] as const) {
      const label = screen.getByText(labelText);
      expect(label.getAttribute('for')).toBe(control.id);
      expect(control.id).not.toBe('');
    }
  });
});

describe('PurchaseInvoiceFormModal — product selector and wire mapping', () => {
  it('asks the product list for ACTIVE products only (an inactive product is never offered on a new invoice)', async () => {
    render(<PurchaseInvoiceFormModal onCreate={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(screen.getByLabelText(ITEM));
    await waitFor(() => expect(inventoryGetAll).toHaveBeenCalled());
    expect(inventoryGetAll.mock.calls[0][0]).toMatchObject({ isActive: 'true' });
  });

  it('a unit-configured item posts its unitId and a SERIALIZED line posts one serial slot per unit (same mapping the draft dialog persists)', async () => {
    inventoryGetAll.mockResolvedValue({
      data: [
        {
          id: 'item-1',
          name: 'Ürün A',
          trackingType: 'SERIALIZED',
          purchaseUnitId: 'u-koli',
          purchaseUnit: { id: 'u-koli', name: 'Koli', abbreviation: 'kl', isActive: true },
          consumptionUnitId: 'u-adet',
          consumptionUnit: { id: 'u-adet', name: 'Adet', abbreviation: 'ad', isActive: true },
        },
      ],
    });
    const onCreate = vi.fn().mockResolvedValue(undefined);
    render(<PurchaseInvoiceFormModal onCreate={onCreate} onClose={vi.fn()} />);
    fireEvent.click(screen.getByLabelText('inventory:purchaseInvoices.fields.supplier'));
    fireEvent.click(await screen.findByText('Tedarikçi'));
    fireEvent.change(document.getElementById('pi-invoice-no')!, { target: { value: 'INV-S' } });
    fireEvent.click(screen.getByLabelText(ITEM));
    fireEvent.click(await screen.findByText('Ürün A'));
    fireEvent.change(screen.getByLabelText(QTY), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText(PRICE), { target: { value: '100' } });
    await waitFor(() => expect(screen.getAllByLabelText('inventory:purchaseInvoices.serials.slotLabel')).toHaveLength(2));
    fireEvent.change(screen.getAllByLabelText('inventory:purchaseInvoices.serials.slotLabel')[0], { target: { value: ' SN-1 ' } });

    fireEvent.click(screen.getByRole('button', { name: 'inventory:purchaseInvoices.createDraft' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(onCreate.mock.calls[0][0].items[0]).toMatchObject({
      unitId: 'u-koli',
      serialNumbers: ['SN-1', ''],
    });
  });
});
