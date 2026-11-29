/**
 * InventoryItemFormModal.gs1CreatePrefill.vitest.test.tsx — EPIC-05-GS1-UDI-002-R2.
 *
 * Production evidence (ClickUp 869eycv9g): a physical GS1 scan of a real
 * Straumann implant package —
 *
 *   (01)07630031707048 (11)250324 (17)300323 (10)MFGP2
 *
 * — decodes correctly (GTIN 07630031707048, LOT MFGP2, manufacture
 * 2025-03-24, expiry 2030-03-23) and the "GTIN tanımlı değil" card shows all
 * four values correctly. Tapping "Ürünü Tanımla" opens THIS modal with the
 * GTIN prefilled (R5) — but the tracking type stayed QUANTITY and the
 * opening-stock section (base EPIC-05-GS1-UDI-002) started completely empty:
 * the same lot/manufacture/expiry the read-only panel right above it was
 * already showing had to be retyped by hand, or the create silently produced
 * a QUANTITY item with no traceability at all for a lot-controlled implant.
 *
 * ── SEPARATE FROM THE OTHER TWO MODAL SUITES ──────────────────────────────
 * InventoryItemFormModal.vitest.test.tsx (R5) pins the read-only panel and
 * the name-default policy and is updated only to assert R2's tracking-type
 * default (test 5) — it does not re-test the seeding rules below.
 * InventoryItemFormModal.openingStock.vitest.test.tsx (base
 * EPIC-05-GS1-UDI-002) pins the opening-stock section's rendering/payload
 * rules for a MANUAL entry with no GS1 context. This file is the third leg:
 * what happens when BOTH already-shipped features meet — a GS1 continuation
 * create whose opening-stock section must start pre-populated, not empty.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import ItemFormModal from '../InventoryItemFormModal';
import type { Gs1Parsed } from '../inventoryApiTypes';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const byId = (id: string) => document.getElementById(id) as HTMLInputElement | null;
const trackingSelect = () =>
  screen.getByDisplayValue(/inventory:trackingTypes\..*\.label/) as HTMLSelectElement;

/** The exact physical production package from ClickUp 869eycv9g. */
const STRAUMANN_LOT_PACKAGE: Gs1Parsed = {
  gtin: '07630031707048',
  lot: 'MFGP2',
  manufactureDate: '2025-03-24T00:00:00.000Z',
  expiryDate: '2030-03-23T00:00:00.000Z',
  serial: null,
  unsupportedAi: null,
};

const SERIALIZED_PACKAGE: Gs1Parsed = {
  gtin: '07630031743299',
  lot: 'LOT-7',
  manufactureDate: '2024-01-01T00:00:00.000Z',
  expiryDate: '2029-01-01T00:00:00.000Z',
  serial: 'SN-42',
  unsupportedAi: null,
};

const GTIN_ONLY_PACKAGE: Gs1Parsed = {
  gtin: '07630031743299',
  lot: null,
  manufactureDate: null,
  expiryDate: null,
  serial: null,
  unsupportedAi: null,
};

function renderModal(props: Partial<ComponentProps<typeof ItemFormModal>> = {}) {
  const onSave = vi.fn().mockResolvedValue(undefined);
  const onClose = vi.fn();
  const utils = render(
    <ItemFormModal initial={null} units={[]} onSave={onSave} onClose={onClose} {...props} />,
  );
  return { onSave, onClose, ...utils };
}

describe('EPIC-05-GS1-UDI-002-R2 — tracking-type inference (form.trackingType)', () => {
  it('a LOT package (lot + manufacture + expiry, no serial) defaults to LOT', () => {
    renderModal({ prefillGtin: STRAUMANN_LOT_PACKAGE.gtin!, gs1PackageContext: STRAUMANN_LOT_PACKAGE });
    expect(trackingSelect().value).toBe('LOT');
  });

  it('a package carrying an AI (21) serial defaults to SERIALIZED, even alongside a lot', () => {
    renderModal({ prefillGtin: SERIALIZED_PACKAGE.gtin!, gs1PackageContext: SERIALIZED_PACKAGE });
    expect(trackingSelect().value).toBe('SERIALIZED');
  });

  it('a GTIN-only package (no lot/manufacture/expiry/serial) leaves the pre-existing QUANTITY default untouched', () => {
    renderModal({ prefillGtin: GTIN_ONLY_PACKAGE.gtin!, gs1PackageContext: GTIN_ONLY_PACKAGE });
    expect(trackingSelect().value).toBe('QUANTITY');
  });

  it('no gs1PackageContext at all (manual create / plain barcode / dashboard) is byte-for-byte unchanged: QUANTITY', () => {
    renderModal({ prefillBarcode: 'PLAIN-123' });
    expect(trackingSelect().value).toBe('QUANTITY');
  });

  it('never inferred from category, name, manufacturer, REF or barcode length — only from the decoded package', () => {
    // A package with no traceability AIs at all must stay QUANTITY regardless
    // of what the operator later types into name/category — those fields are
    // set AFTER mount and never re-run the inference.
    renderModal({ prefillGtin: GTIN_ONLY_PACKAGE.gtin!, prefillName: 'İmplant Motoru Pro', gs1PackageContext: GTIN_ONLY_PACKAGE });
    const modal = within(screen.getByTestId('inventory-item-form-modal'));
    fireEvent.change(modal.getByLabelText(/inventory:itemForm\.fields\.category/), { target: { value: 'implant' } });
    expect(trackingSelect().value).toBe('QUANTITY');
  });
});

describe('EPIC-05-GS1-UDI-002-R2 — opening-stock section seeded from the decoded package', () => {
  it('LOT: lot number, manufacture date and expiry are prefilled; quantity stays operator-entered (blank)', () => {
    renderModal({ prefillGtin: STRAUMANN_LOT_PACKAGE.gtin!, gs1PackageContext: STRAUMANN_LOT_PACKAGE });
    expect(byId('opening-stock-lot')!.value).toBe('MFGP2');
    expect(byId('opening-stock-manufacture-date')!.value).toBe('2025-03-24');
    expect(byId('opening-stock-expiry-date')!.value).toBe('2030-03-23');
    expect(byId('opening-stock-quantity')!.value).toBe('');
    expect(byId('opening-stock-serial')).toBeNull(); // LOT never shows a serial field
  });

  it('SERIALIZED: the serial is prefilled, and lot/dates are ALSO carried (a serialized device can be lot-controlled too)', () => {
    renderModal({ prefillGtin: SERIALIZED_PACKAGE.gtin!, gs1PackageContext: SERIALIZED_PACKAGE });
    expect(byId('opening-stock-serial')!.value).toBe('SN-42');
    expect(byId('opening-stock-lot')!.value).toBe('LOT-7');
    expect(byId('opening-stock-manufacture-date')!.value).toBe('2024-01-01');
    expect(byId('opening-stock-expiry-date')!.value).toBe('2029-01-01');
    expect(byId('opening-stock-quantity')!.value).toBe('');
    expect(byId('opening-stock-quantity')!.max).toBe('1');
  });

  it('GTIN-only: the opening-stock section shows only the plain quantity box — no lot/date/serial fields to leak nothing into', () => {
    renderModal({ prefillGtin: GTIN_ONLY_PACKAGE.gtin!, gs1PackageContext: GTIN_ONLY_PACKAGE });
    expect(byId('opening-stock-quantity')).toBeTruthy();
    expect(byId('opening-stock-lot')).toBeNull();
    expect(byId('opening-stock-serial')).toBeNull();
    expect(byId('opening-stock-manufacture-date')).toBeNull();
    expect(byId('opening-stock-expiry-date')).toBeNull();
  });

  it('editing an existing item ignores gs1PackageContext completely — no opening-stock section at all, regardless of what it carries', () => {
    renderModal({
      initial: {
        id: 'item-1', clinicId: 'c1', name: 'Existing', category: 'implant', unit: 'piece',
        currentStock: 4, minimumStock: 1, warehouseAvailableStock: 4, isActive: true, isLowStock: false,
        createdAt: '', updatedAt: '', trackingType: 'QUANTITY',
      } as any,
      gs1PackageContext: STRAUMANN_LOT_PACKAGE,
    });
    expect(screen.queryByTestId('opening-stock-section')).toBeNull();
    expect(trackingSelect().value).toBe('QUANTITY'); // the EXISTING item's own value, not LOT
  });
});

describe('EPIC-05-GS1-UDI-002-R2 — operator editability: prefill is a default, never a lock', () => {
  it('the operator may change the inferred tracking type away from LOT before submitting', async () => {
    const { onSave } = renderModal({ prefillGtin: STRAUMANN_LOT_PACKAGE.gtin!, prefillName: 'Test', gs1PackageContext: STRAUMANN_LOT_PACKAGE });
    fireEvent.change(trackingSelect(), { target: { value: 'QUANTITY' } });
    fireEvent.change(byId('opening-stock-quantity')!, { target: { value: '5' } });
    fireEvent.click(screen.getByText('common:save'));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const payload = onSave.mock.calls[0][0];
    expect(payload.trackingType).toBe('QUANTITY');
    expect(payload.currentStock).toBe(5);
    expect(payload.openingBatch).toBeUndefined();
  });

  it('the operator may edit a prefilled lot/date field, and the EDITED value is what gets submitted', async () => {
    const { onSave } = renderModal({ prefillGtin: STRAUMANN_LOT_PACKAGE.gtin!, prefillName: 'Test', gs1PackageContext: STRAUMANN_LOT_PACKAGE });
    fireEvent.change(byId('opening-stock-lot')!, { target: { value: 'CORRECTED-LOT' } });
    fireEvent.change(byId('opening-stock-quantity')!, { target: { value: '10' } });
    fireEvent.click(screen.getByText('common:save'));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0].openingBatch).toEqual({
      quantity: 10,
      lotNumber: 'CORRECTED-LOT',
      manufactureDate: '2025-03-24',
      expiryDate: '2030-03-23',
    });
  });

  it('a re-render with a NEW (but same-content) gs1PackageContext object does not reset the operator\'s already-changed fields', () => {
    const { rerender } = renderModal({ prefillGtin: STRAUMANN_LOT_PACKAGE.gtin!, prefillName: 'Test', gs1PackageContext: STRAUMANN_LOT_PACKAGE });
    fireEvent.change(byId('opening-stock-lot')!, { target: { value: 'OPERATOR-TYPED' } });
    fireEvent.change(trackingSelect(), { target: { value: 'SERIALIZED' } });

    const onSave = vi.fn().mockResolvedValue(undefined);
    // A fresh object, same field values — exactly what a parent re-render
    // (e.g. ScanWorkspace re-rendering for an unrelated state change) would
    // pass, since it is never memoized against row identity.
    rerender(
      <ItemFormModal
        initial={null}
        units={[]}
        onSave={onSave}
        onClose={vi.fn()}
        prefillGtin={STRAUMANN_LOT_PACKAGE.gtin!}
        prefillName="Test"
        gs1PackageContext={{ ...STRAUMANN_LOT_PACKAGE }}
      />,
    );

    expect(byId('opening-stock-lot')!.value).toBe('OPERATOR-TYPED');
    expect(trackingSelect().value).toBe('SERIALIZED');
  });
});

describe('EPIC-05-GS1-UDI-002-R2 — full pipeline against the exact production package (ClickUp 869eycv9g)', () => {
  it('LOT: create modal state matches the physical package, and submitting sends the correct openingBatch', async () => {
    const { onSave } = renderModal({
      prefillGtin: STRAUMANN_LOT_PACKAGE.gtin!,
      prefillName: STRAUMANN_LOT_PACKAGE.gtin!,
      gs1PackageContext: STRAUMANN_LOT_PACKAGE,
    });
    const modal = within(screen.getByTestId('inventory-item-form-modal'));

    // A. Modal opens already matching the brief's expected initial state.
    expect((modal.getByLabelText('inventory:itemForm.fields.gtin') as HTMLInputElement).value).toBe('07630031707048');
    expect(trackingSelect().value).toBe('LOT');
    expect(byId('opening-stock-lot')!.value).toBe('MFGP2');
    expect(byId('opening-stock-manufacture-date')!.value).toBe('2025-03-24');
    expect(byId('opening-stock-expiry-date')!.value).toBe('2030-03-23');

    // C. Operator enters the opening quantity (the one thing the package
    // cannot know) and D. saves.
    fireEvent.change(byId('opening-stock-quantity')!, { target: { value: '20' } });
    fireEvent.click(modal.getByText('common:save'));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const payload = onSave.mock.calls[0][0];
    expect(payload.gtin).toBe('07630031707048');
    expect(payload.trackingType).toBe('LOT');
    expect(payload.currentStock).toBe(0);
    expect(payload.openingBatch).toEqual({
      quantity: 20,
      lotNumber: 'MFGP2',
      manufactureDate: '2025-03-24',
      expiryDate: '2030-03-23',
    });
  });

  it('SERIALIZED: the serial survives into openingBatch alongside a pinned quantity of 1', async () => {
    const { onSave } = renderModal({
      prefillGtin: SERIALIZED_PACKAGE.gtin!,
      prefillName: SERIALIZED_PACKAGE.gtin!,
      gs1PackageContext: SERIALIZED_PACKAGE,
    });
    const modal = within(screen.getByTestId('inventory-item-form-modal'));
    fireEvent.change(byId('opening-stock-quantity')!, { target: { value: '1' } });
    fireEvent.click(modal.getByText('common:save'));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const payload = onSave.mock.calls[0][0];
    expect(payload.trackingType).toBe('SERIALIZED');
    expect(payload.openingBatch).toEqual({
      quantity: 1,
      lotNumber: 'LOT-7',
      manufactureDate: '2024-01-01',
      expiryDate: '2029-01-01',
      serialNumber: 'SN-42',
    });
  });

  it('GTIN-only: no fake lot/date/serial is ever sent, and the item saves as an ordinary QUANTITY create', async () => {
    const { onSave } = renderModal({
      prefillGtin: GTIN_ONLY_PACKAGE.gtin!,
      prefillName: GTIN_ONLY_PACKAGE.gtin!,
      gs1PackageContext: GTIN_ONLY_PACKAGE,
    });
    const modal = within(screen.getByTestId('inventory-item-form-modal'));
    fireEvent.change(byId('opening-stock-quantity')!, { target: { value: '3' } });
    fireEvent.click(modal.getByText('common:save'));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const payload = onSave.mock.calls[0][0];
    expect(payload.trackingType).toBe('QUANTITY');
    expect(payload.currentStock).toBe(3);
    expect(payload.openingBatch).toBeUndefined();
  });

  it('backend canonical validation stays authoritative: an incompatible edit is refused client-side before any network call, never silently discarded', async () => {
    // Operator removes the required expiry from a LOT package before saving —
    // buildOpeningStockPayload (the same canonical function
    // openingStockTraceability.vitest.test.ts pins) refuses it visibly.
    const { onSave } = renderModal({
      prefillGtin: STRAUMANN_LOT_PACKAGE.gtin!,
      prefillName: STRAUMANN_LOT_PACKAGE.gtin!,
      gs1PackageContext: STRAUMANN_LOT_PACKAGE,
    });
    const modal = within(screen.getByTestId('inventory-item-form-modal'));
    fireEvent.change(byId('opening-stock-quantity')!, { target: { value: '5' } });
    fireEvent.change(byId('opening-stock-expiry-date')!, { target: { value: '' } });
    fireEvent.click(modal.getByText('common:save'));

    await waitFor(() =>
      expect(modal.getByText('inventory:itemForm.openingStock.errors.expiryRequired')).toBeTruthy(),
    );
    expect(onSave).not.toHaveBeenCalled();
  });
});
