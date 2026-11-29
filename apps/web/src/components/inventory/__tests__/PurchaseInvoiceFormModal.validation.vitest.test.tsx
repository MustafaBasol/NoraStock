/**
 * PurchaseInvoiceFormModal.validation.vitest.test.tsx
 * — EPIC-05-TRACE-UNIT-001-R1, PRODUCTION FINDING C.
 *
 * Production report: the operator left "Fatura No" blank and pressed the save
 * button. Submission was correctly refused — and from where they were
 * standing (scrolled down to the line items) NOTHING happened. The refusal
 * message renders at the TOP of a dialog that scrolls, so the modal read as
 * frozen and the natural next move was to press the button again.
 *
 * unitTraceabilityUi.test.ts already proves the RULES by executing the
 * central validator, and proves by source that the component wires the focus
 * move. This file proves the part only a real render can: that a refused
 * submit sends NO request, that the message is actually in the document, and
 * that the browser focus really lands on the field at fault with an
 * accessible invalid state pointing at the message.
 *
 * Follows the pattern in CustodyTransferModal.vitest.test.tsx.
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
  supplierService: {
    getAll: (...args: unknown[]) => supplierGetAll(...args),
    getById: vi.fn(),
  },
  inventoryService: {
    getAll: (...args: unknown[]) => inventoryGetAll(...args),
    getById: vi.fn(),
  },
  purchaseInvoiceService: {
    getLastPrices: (...args: unknown[]) => getLastPrices(...args),
  },
}));

/**
 * jsdom implements neither of these; without the stubs the focus move throws
 * and the assertions below would pass for the wrong reason.
 */
beforeEach(() => {
  vi.clearAllMocks();
  supplierGetAll.mockResolvedValue({ data: [] });
  inventoryGetAll.mockResolvedValue({ data: [] });
  getLastPrices.mockResolvedValue({ data: { prices: [] } });
  (Element.prototype as any).scrollIntoView = vi.fn();
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    cb(0);
    return 0;
  });
});

function renderModal(onCreate = vi.fn()) {
  const onClose = vi.fn();
  render(<PurchaseInvoiceFormModal onCreate={onCreate} onClose={onClose} />);
  return { onCreate, onClose };
}

/** The form's submit button (the one that posts the draft). */
function submitButton(): HTMLElement {
  return screen.getByRole('button', { name: 'inventory:purchaseInvoices.createDraft' });
}

describe('PurchaseInvoiceFormModal — a refused submit is never silent', () => {
  it('does NOT send a request when the form is invalid', async () => {
    const { onCreate } = renderModal();
    fireEvent.click(submitButton());
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('shows a visible validation message rather than doing nothing', async () => {
    renderModal();
    fireEvent.click(submitButton());
    // The supplier is the first missing field on an untouched form.
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('inventory:purchaseInvoices.errors.supplierRequired');
  });

  it('a blank invoiceNo refuses the submit, focuses the invoiceNo field and marks it invalid', async () => {
    // Supplier chosen, invoice number left blank — the exact production case.
    // The supplier combobox is a popover, so the value is set the way a user
    // sets it: open it, then pick the one option.
    supplierGetAll.mockResolvedValue({ data: [{ id: 'sup-1', name: 'Implant Tedarik' }] });
    const { onCreate } = renderModal();

    fireEvent.click(screen.getByLabelText('inventory:purchaseInvoices.fields.supplier'));
    const option = await screen.findByText('Implant Tedarik');
    fireEvent.click(option);

    fireEvent.click(submitButton());

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('inventory:purchaseInvoices.errors.invoiceNoRequired');
    expect(onCreate).not.toHaveBeenCalled();

    const invoiceNo = document.getElementById('pi-invoice-no') as HTMLInputElement;
    expect(invoiceNo).toBeTruthy();
    // The whole point: the operator is put in front of the field to fix.
    expect(document.activeElement).toBe(invoiceNo);
    expect(invoiceNo.getAttribute('aria-invalid')).toBe('true');
    // ...and the invalid control points at the message that says why.
    expect(invoiceNo.getAttribute('aria-describedby')).toBe(alert.id);
    expect((Element.prototype as any).scrollIntoView).toHaveBeenCalled();
  });

  it('marks only the offending control invalid, not every field', async () => {
    renderModal();
    fireEvent.click(submitButton());
    await screen.findByRole('alert');
    const invalid = document.querySelectorAll('[aria-invalid="true"]');
    expect(invalid.length).toBeLessThanOrEqual(1);
  });
});

describe('PurchaseInvoiceFormModal — SERIALIZED quantity is an integer control', () => {
  it('a QUANTITY line offers the fractional step it has always offered', async () => {
    renderModal();
    const quantity = await screen.findByLabelText('inventory:purchaseInvoices.lineQuantityLabel');
    expect(quantity.getAttribute('step')).toBe('0.01');
    expect(quantity.getAttribute('min')).toBe('0.01');
  });

  it('a SERIALIZED line renders min=1 and step=1, so the spinner goes 1 -> 2 -> 3', async () => {
    // Production: the spinner went 1 -> 1.01 -> 1.02 on a serialized product.
    inventoryGetAll.mockResolvedValue({
      data: [{ id: 'item-1', name: 'İmplant Komponenti', trackingType: 'SERIALIZED' }],
    });
    renderModal();

    fireEvent.click(screen.getByLabelText('inventory:purchaseInvoices.lineItemLabel'));
    fireEvent.click(await screen.findByText('İmplant Komponenti'));

    await waitFor(() => {
      const quantity = screen.getByLabelText('inventory:purchaseInvoices.lineQuantityLabel');
      expect(quantity.getAttribute('step')).toBe('1');
      expect(quantity.getAttribute('min')).toBe('1');
    });
  });

  it('typing 1.5 into a SERIALIZED line is refused by the control itself, and nothing is posted', async () => {
    // step=1 makes 1.5 a stepMismatch, so the browser refuses the submission
    // outright with its own message — the clearest possible refusal, and the
    // reason the attribute is the fix rather than a cosmetic tweak. jsdom
    // implements the same interactive-validation gate, so this is the real
    // behaviour and not a stand-in for it.
    inventoryGetAll.mockResolvedValue({
      data: [{ id: 'item-1', name: 'İmplant Komponenti', trackingType: 'SERIALIZED' }],
    });
    supplierGetAll.mockResolvedValue({ data: [{ id: 'sup-1', name: 'Implant Tedarik' }] });
    const { onCreate } = renderModal();

    fireEvent.click(screen.getByLabelText('inventory:purchaseInvoices.fields.supplier'));
    fireEvent.click(await screen.findByText('Implant Tedarik'));
    fireEvent.change(document.getElementById('pi-invoice-no')!, { target: { value: 'INV-1' } });

    fireEvent.click(screen.getByLabelText('inventory:purchaseInvoices.lineItemLabel'));
    fireEvent.click(await screen.findByText('İmplant Komponenti'));

    const quantity = (await screen.findByLabelText(
      'inventory:purchaseInvoices.lineQuantityLabel',
    )) as HTMLInputElement;
    await waitFor(() => expect(quantity.getAttribute('step')).toBe('1'));

    fireEvent.change(quantity, { target: { value: '1.5' } });
    fireEvent.change(screen.getByLabelText('inventory:purchaseInvoices.lineUnitPriceLabel'), {
      target: { value: '100' },
    });

    expect(quantity.validity.stepMismatch).toBe(true);
    expect(quantity.checkValidity()).toBe(false);

    fireEvent.click(submitButton());
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('the SAME 1.5 on a QUANTITY line is valid — the refusal is type-specific, not a global integer rule', async () => {
    renderModal();
    const quantity = (await screen.findByLabelText(
      'inventory:purchaseInvoices.lineQuantityLabel',
    )) as HTMLInputElement;
    fireEvent.change(quantity, { target: { value: '1.5' } });
    expect(quantity.validity.stepMismatch).toBe(false);
    expect(quantity.checkValidity()).toBe(true);
  });

  it('a whole SERIALIZED quantity passes the control and really is submitted', async () => {
    // The mirror of the case above: the integer rule must refuse 1.5 WITHOUT
    // also blocking the ordinary "10 adet, 10 seri" receipt.
    inventoryGetAll.mockResolvedValue({
      data: [{ id: 'item-1', name: 'İmplant Komponenti', trackingType: 'SERIALIZED' }],
    });
    supplierGetAll.mockResolvedValue({ data: [{ id: 'sup-1', name: 'Implant Tedarik' }] });
    const { onCreate } = renderModal();

    fireEvent.click(screen.getByLabelText('inventory:purchaseInvoices.fields.supplier'));
    fireEvent.click(await screen.findByText('Implant Tedarik'));
    fireEvent.change(document.getElementById('pi-invoice-no')!, { target: { value: 'INV-1' } });

    fireEvent.click(screen.getByLabelText('inventory:purchaseInvoices.lineItemLabel'));
    fireEvent.click(await screen.findByText('İmplant Komponenti'));

    const quantity = (await screen.findByLabelText(
      'inventory:purchaseInvoices.lineQuantityLabel',
    )) as HTMLInputElement;
    await waitFor(() => expect(quantity.getAttribute('step')).toBe('1'));

    fireEvent.change(quantity, { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('inventory:purchaseInvoices.lineUnitPriceLabel'), {
      target: { value: '100' },
    });
    expect(quantity.checkValidity()).toBe(true);

    fireEvent.click(submitButton());

    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    const payload = onCreate.mock.calls[0][0];
    expect(payload.invoiceNo).toBe('INV-1');
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0].quantity).toBe(3);
    // Three whole units means three serial slots, sent as three entries — an
    // empty one is a deliberate "no manufacturer serial", never a gap.
    expect(payload.items[0].serialNumbers).toEqual(['', '', '']);
  });
});

describe('PurchaseInvoiceFormModal — VAT rate per line and invoice totals (US-05.4-E2E131-VAT-001)', () => {
  it('two lines with different VAT rates: each line keeps its own rate in the submitted payload, and the footer shows Ara Toplam / KDV Toplamı / Genel Toplam', async () => {
    inventoryGetAll.mockResolvedValue({
      data: [
        { id: 'item-1', name: 'Ürün A', trackingType: 'QUANTITY' },
        { id: 'item-2', name: 'Ürün B', trackingType: 'QUANTITY' },
      ],
    });
    supplierGetAll.mockResolvedValue({ data: [{ id: 'sup-1', name: 'Tedarikçi' }] });
    const { onCreate } = renderModal();

    fireEvent.click(screen.getByLabelText('inventory:purchaseInvoices.fields.supplier'));
    fireEvent.click(await screen.findByText('Tedarikçi'));
    fireEvent.change(document.getElementById('pi-invoice-no')!, { target: { value: 'INV-1' } });

    // Line 1: Ürün A, qty 1 (default), price 1000, DEFAULT VAT rate (%20 — untouched).
    fireEvent.click(screen.getAllByLabelText('inventory:purchaseInvoices.lineItemLabel')[0]);
    fireEvent.click(await screen.findByText('Ürün A'));
    fireEvent.change(screen.getAllByLabelText('inventory:purchaseInvoices.lineUnitPriceLabel')[0], {
      target: { value: '1000' },
    });

    // Line 2: Ürün B, qty 1 (default), price 500, VAT rate explicitly changed to %1.
    fireEvent.click(screen.getByText('inventory:purchaseInvoices.addLine'));
    fireEvent.click(screen.getAllByLabelText('inventory:purchaseInvoices.lineItemLabel')[1]);
    fireEvent.click(await screen.findByText('Ürün B'));
    fireEvent.change(screen.getAllByLabelText('inventory:purchaseInvoices.lineUnitPriceLabel')[1], {
      target: { value: '500' },
    });
    fireEvent.change(screen.getAllByLabelText('inventory:purchaseInvoices.lineVatRateLabel')[1], {
      target: { value: '0.01' },
    });

    // Ara Toplam 1500, KDV Toplamı 205 (1000*0.20 + 500*0.01), Genel Toplam 1705 —
    // rendered before submit, since this is the operator's pre-submit preview.
    await waitFor(() => expect(screen.getByText('1705')).toBeTruthy());
    expect(screen.getByText('1500')).toBeTruthy();
    expect(screen.getByText('205')).toBeTruthy();

    fireEvent.click(submitButton());

    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    const payload = onCreate.mock.calls[0][0];
    expect(payload.items).toHaveLength(2);
    expect(payload.items[0].vatRate).toBe(0.2);
    expect(payload.items[1].vatRate).toBe(0.01);
    expect(payload.items[0].unitPrice).toBe(1000);
    expect(payload.items[1].unitPrice).toBe(500);
  });

  it('a rounding-edge line (19.99 x 3 at %10) previews the SAME cent-rounded figures the backend persists (US-05.4-E2E131-VAT-001-R1)', async () => {
    // Net 59.97, VAT 59.97*0.10=5.997 -> rounds UP to 6, gross 65.97 — the
    // exact case server/src/tests/purchaseInvoiceVatCalculation.test.ts
    // section E/F proves against the real backend computeTotals. This proves
    // the create-modal's live preview reaches the identical numbers for the
    // identical inputs, not an independent (and potentially diverging)
    // approximation of them.
    inventoryGetAll.mockResolvedValue({ data: [{ id: 'item-1', name: 'Ürün A', trackingType: 'QUANTITY' }] });
    renderModal();

    fireEvent.click(screen.getByLabelText('inventory:purchaseInvoices.lineItemLabel'));
    fireEvent.click(await screen.findByText('Ürün A'));
    fireEvent.change(screen.getByLabelText('inventory:purchaseInvoices.lineQuantityLabel'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('inventory:purchaseInvoices.lineUnitPriceLabel'), { target: { value: '19.99' } });
    fireEvent.change(screen.getByLabelText('inventory:purchaseInvoices.lineVatRateLabel'), { target: { value: '0.1' } });

    // 65.97 (gross) appears twice for a single line — once as the line's own
    // lineTotal cell, once as the footer's grand total (they're equal here).
    await waitFor(() => expect(screen.getAllByText('65.97').length).toBe(2));
    expect(screen.getByText('59.97')).toBeTruthy();
    // The per-line VAT-amount cell and the footer's KDV Toplamı are both "6"
    // for a single line — two independent renderings of the same lineVatAmount().
    expect(screen.getAllByText('6').length).toBeGreaterThanOrEqual(2);
  });
});

describe('PurchaseInvoiceFormModal — EPIC-05-INV-PROC-CONSISTENCY-001 (D1): any line is removable', () => {
  it('the delete button on the sole remaining (and populated) line is not disabled', async () => {
    inventoryGetAll.mockResolvedValue({
      data: [{ id: 'item-1', name: 'İmplant Komponenti', trackingType: 'QUANTITY' }],
    });
    renderModal();

    fireEvent.click(screen.getByLabelText('inventory:purchaseInvoices.lineItemLabel'));
    fireEvent.click(await screen.findByText('İmplant Komponenti'));
    fireEvent.change(await screen.findByLabelText('inventory:purchaseInvoices.lineQuantityLabel'), {
      target: { value: '5' },
    });
    fireEvent.change(screen.getByLabelText('inventory:purchaseInvoices.lineUnitPriceLabel'), {
      target: { value: '10' },
    });

    const deleteButton = screen.getByLabelText('inventory:purchaseInvoices.removeLine');
    expect(deleteButton).not.toBeDisabled();

    fireEvent.click(deleteButton);

    // Removing the only line leaves zero rows — "+ Satır Ekle" must still be
    // there to start a fresh one, and the item picker for the removed line
    // must be gone (not just cleared).
    expect(screen.queryByLabelText('inventory:purchaseInvoices.lineItemLabel')).toBeNull();
    expect(screen.getByText('inventory:purchaseInvoices.addLine')).toBeTruthy();
  });
});
