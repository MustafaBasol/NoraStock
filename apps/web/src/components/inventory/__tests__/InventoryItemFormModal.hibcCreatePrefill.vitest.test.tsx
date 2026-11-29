/**
 * InventoryItemFormModal.hibcCreatePrefill.vitest.test.tsx — EPIC-05-AIDC-001F-R2.
 *
 * Production evidence (real Android device): an unmapped HIBC scan —
 *
 *   LIC EBRM, PCN BSKY4008, unit-of-measure 0, lot 856231,
 *   manufacture 2024-08-23, expiry 2029-07-31
 *
 * — decodes correctly and the "HIBC kimliği tanımlı değil" card shows every
 * value. Tapping "Ürünü Tanımla" -> "Yeni Malzeme Oluştur" opens THIS modal,
 * but with no `hibcPackageContext` wiring at all: no read-only confirmation
 * of the decoded package, `trackingType` stayed QUANTITY, and the
 * opening-stock section started empty. This is the exact gap
 * EPIC-05-GS1-UDI-001-R5/002-R2 already closed for the GS1 sibling flow
 * (InventoryItemFormModal.gs1CreatePrefill.vitest.test.tsx) — AIDC-001F only
 * wired the post-creation `mapHibc()` identity write (proven by
 * gs1UdiScanWorkspace.vitest.test.tsx's own EPIC-05-AIDC-001F-R1 suite); it
 * never extended the create form's own display/prefill continuity to HIBC.
 *
 * `lic`/`pcn`/`unitOfMeasure` are the product IDENTITY — deliberately never
 * read into `form` or sent as a create field here (mirrors `gtin` staying out
 * of `openingBatch` on the GS1 side): the identity write happens exactly
 * once, via ScanWorkspace.tsx's own follow-up `mapHibc()` call after `onSave`
 * resolves, never through this component.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import ItemFormModal from '../InventoryItemFormModal';
import type { HibcParsed } from '../inventoryApiTypes';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const byId = (id: string) => document.getElementById(id) as HTMLInputElement | null;
const trackingSelect = () =>
  screen.getByDisplayValue(/inventory:trackingTypes\..*\.label/) as HTMLSelectElement;

/** The exact production package (LIC/PCN/UOM/lot/dates), lot-shaped (no serial). */
const PRODUCTION_LOT_PACKAGE: HibcParsed = {
  lic: 'EBRM',
  pcn: 'BSKY4008',
  unitOfMeasure: '0',
  lot: '856231',
  serial: null,
  manufactureDate: '2024-08-23T00:00:00.000Z',
  expiryDate: '2029-07-31T00:00:00.000Z',
  quantity: null,
};

const SERIALIZED_PACKAGE: HibcParsed = {
  lic: 'A123',
  pcn: 'PCN01',
  unitOfMeasure: '1',
  lot: null,
  serial: 'SER-9',
  manufactureDate: null,
  expiryDate: null,
  quantity: null,
};

const IDENTITY_ONLY_PACKAGE: HibcParsed = {
  lic: 'A123',
  pcn: 'PCN01',
  unitOfMeasure: '1',
  lot: null,
  serial: null,
  manufactureDate: null,
  expiryDate: null,
  quantity: null,
};

function renderModal(props: Partial<ComponentProps<typeof ItemFormModal>> = {}) {
  const onSave = vi.fn().mockResolvedValue(undefined);
  const onClose = vi.fn();
  const utils = render(
    <ItemFormModal initial={null} units={[]} onSave={onSave} onClose={onClose} {...props} />,
  );
  return { onSave, onClose, ...utils };
}

describe('EPIC-05-AIDC-001F-R2 — the read-only HIBC panel', () => {
  it('renders HibcPackageDetails with the decoded LIC/PCN/lot/dates when hibcPackageContext is present', () => {
    renderModal({ hibcPackageContext: PRODUCTION_LOT_PACKAGE });
    const panel = within(screen.getByTestId('hibc-package-details'));
    expect(panel.getByTestId('hibc-field-lic').textContent).toBe('EBRM');
    expect(panel.getByTestId('hibc-field-pcn').textContent).toBe('BSKY4008');
    expect(panel.getByTestId('hibc-field-lot').textContent).toBe('856231');
  });

  it('never renders when hibcPackageContext is absent (manual create / plain barcode / dashboard) — byte-for-byte unchanged', () => {
    renderModal({ prefillBarcode: 'PLAIN-123' });
    expect(screen.queryByTestId('hibc-package-details')).toBeNull();
  });

  it('never renders while editing an existing item, regardless of what hibcPackageContext carries', () => {
    renderModal({
      initial: {
        id: 'item-1', clinicId: 'c1', name: 'Existing', category: 'implant', unit: 'piece',
        currentStock: 4, minimumStock: 1, warehouseAvailableStock: 4, isActive: true, isLowStock: false,
        createdAt: '', updatedAt: '', trackingType: 'QUANTITY',
      } as any,
      hibcPackageContext: PRODUCTION_LOT_PACKAGE,
    });
    expect(screen.queryByTestId('hibc-package-details')).toBeNull();
  });

  it('gs1PackageContext takes precedence when (hypothetically) both are supplied — the GS1 panel renders, not the HIBC one', () => {
    renderModal({
      gs1PackageContext: { gtin: '07630031707048', lot: null, manufactureDate: null, expiryDate: null, serial: null, unsupportedAi: null },
      hibcPackageContext: PRODUCTION_LOT_PACKAGE,
    });
    expect(screen.getByTestId('gs1-package-details')).toBeTruthy();
    expect(screen.queryByTestId('hibc-package-details')).toBeNull();
  });
});

describe('EPIC-05-AIDC-001F-R2 — tracking-type inference from the decoded HIBC package', () => {
  it('a LOT package (lot + manufacture + expiry, no serial) defaults to LOT', () => {
    renderModal({ hibcPackageContext: PRODUCTION_LOT_PACKAGE });
    expect(trackingSelect().value).toBe('LOT');
  });

  it('a package carrying a serial defaults to SERIALIZED', () => {
    renderModal({ hibcPackageContext: SERIALIZED_PACKAGE });
    expect(trackingSelect().value).toBe('SERIALIZED');
  });

  it('an identity-only package (LIC/PCN/UOM, no lot/serial/dates) leaves the pre-existing QUANTITY default untouched — identity never drives tracking type', () => {
    renderModal({ hibcPackageContext: IDENTITY_ONLY_PACKAGE });
    expect(trackingSelect().value).toBe('QUANTITY');
  });

  it('no hibcPackageContext at all leaves QUANTITY untouched', () => {
    renderModal({ prefillBarcode: 'PLAIN-123' });
    expect(trackingSelect().value).toBe('QUANTITY');
  });
});

describe('EPIC-05-AIDC-001F-R2 — opening-stock section seeded from the decoded HIBC package', () => {
  it('LOT: lot number, manufacture date and expiry are prefilled; quantity stays operator-entered (blank); no serial field', () => {
    renderModal({ hibcPackageContext: PRODUCTION_LOT_PACKAGE });
    expect(byId('opening-stock-lot')!.value).toBe('856231');
    expect(byId('opening-stock-manufacture-date')!.value).toBe('2024-08-23');
    expect(byId('opening-stock-expiry-date')!.value).toBe('2029-07-31');
    expect(byId('opening-stock-quantity')!.value).toBe('');
    expect(byId('opening-stock-serial')).toBeNull();
  });

  it('SERIALIZED: the serial is prefilled, quantity pinned to a max of 1', () => {
    renderModal({ hibcPackageContext: SERIALIZED_PACKAGE });
    expect(byId('opening-stock-serial')!.value).toBe('SER-9');
    expect(byId('opening-stock-quantity')!.max).toBe('1');
  });

  it('identity-only package: the opening-stock section shows only the plain quantity box — no lot/date/serial fields to leak nothing into', () => {
    renderModal({ hibcPackageContext: IDENTITY_ONLY_PACKAGE });
    expect(byId('opening-stock-quantity')).toBeTruthy();
    expect(byId('opening-stock-lot')).toBeNull();
    expect(byId('opening-stock-serial')).toBeNull();
    expect(byId('opening-stock-manufacture-date')).toBeNull();
    expect(byId('opening-stock-expiry-date')).toBeNull();
  });

  it('LIC/PCN/unitOfMeasure (the identity) are never read into form or sent as a create field — only lot/serial/dates seed openingBatch', async () => {
    const { onSave } = renderModal({ hibcPackageContext: PRODUCTION_LOT_PACKAGE });
    const modal = within(screen.getByTestId('inventory-item-form-modal'));
    fireEvent.change(modal.getByLabelText(/inventory:itemForm.fields.name/), { target: { value: 'HIBC Ürünü' } });
    fireEvent.change(byId('opening-stock-quantity')!, { target: { value: '7' } });
    fireEvent.click(modal.getByText('common:save'));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const payload = onSave.mock.calls[0][0];
    expect(payload.gtin).toBeNull();
    expect(payload.barcode).toBeNull();
    expect(payload).not.toHaveProperty('lic');
    expect(payload).not.toHaveProperty('pcn');
    expect(payload).not.toHaveProperty('unitOfMeasure');
    expect(payload.openingBatch).toEqual({
      quantity: 7,
      lotNumber: '856231',
      manufactureDate: '2024-08-23',
      expiryDate: '2029-07-31',
    });
  });

  it('the operator may edit a prefilled lot/date field, and the EDITED value is what gets submitted', async () => {
    const { onSave } = renderModal({ hibcPackageContext: PRODUCTION_LOT_PACKAGE });
    const modal = within(screen.getByTestId('inventory-item-form-modal'));
    fireEvent.change(modal.getByLabelText(/inventory:itemForm.fields.name/), { target: { value: 'HIBC Ürünü' } });
    fireEvent.change(byId('opening-stock-lot')!, { target: { value: 'CORRECTED-LOT' } });
    fireEvent.change(byId('opening-stock-quantity')!, { target: { value: '3' } });
    fireEvent.click(modal.getByText('common:save'));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0].openingBatch).toEqual({
      quantity: 3,
      lotNumber: 'CORRECTED-LOT',
      manufactureDate: '2024-08-23',
      expiryDate: '2029-07-31',
    });
  });
});
