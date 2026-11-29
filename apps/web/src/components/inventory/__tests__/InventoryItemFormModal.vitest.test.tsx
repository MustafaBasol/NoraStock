/**
 * InventoryItemFormModal.vitest.test.tsx — EPIC-05-GS1-UDI-001-R5.
 *
 * Focused, isolated coverage of the behaviors R5 adds to the create form
 * itself (independent of how ScanWorkspace wires it up, which is covered
 * end-to-end in gs1UdiScanWorkspace.vitest.test.tsx):
 *
 *   1. PRODUCT NAME DEFAULT POLICY — an EXPLICIT `prefillName` prop, passed
 *      only by ScanWorkspace's in-place unknown-GTIN continuation flow.
 *      "Malzeme Adı" starts equal to it, stays fully editable, and the
 *      operator's exact final edit is what gets submitted — never a guess,
 *      never silently reverted.
 *   2. THE NAME DEFAULT IS **NOT** TIED TO `prefillGtin`. Controller review:
 *      `prefillGtin` is not scan-exclusive — `pages/Inventory.tsx` also sets
 *      it from its own `?action=new-item&gtin=` deep link, a plain,
 *      non-continuation entry point that must NOT gain a name default as a
 *      side effect of this task. Test G below is the direct regression for
 *      that: `prefillGtin` alone, with no `prefillName`, leaves the name
 *      field blank.
 *   3. READ-ONLY PACKAGE CONTEXT — `gs1PackageContext` renders via the
 *      existing Gs1PackageDetails panel and is proven NEVER to leak into the
 *      submit payload (lot/manufacture/expiry/serial are batch-level data,
 *      not InventoryItem fields).
 *
 * Every other entry point into this modal (edit, the plain unknown-barcode
 * prefill, the Pro dashboard quick action, and the generic `prefillGtin`
 * deep link) passes no `prefillName` and these tests prove the name default
 * does not fire for them either.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import ItemFormModal from '../InventoryItemFormModal';
import type { Gs1Parsed } from '../inventoryApiTypes';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const GTIN = '08056591012382';

const PARSED: Gs1Parsed = {
  gtin: GTIN,
  lot: 'LOT-9',
  manufactureDate: '2024-09-12T00:00:00.000Z',
  expiryDate: '2029-09-12T00:00:00.000Z',
  serial: 'SER-1',
  unsupportedAi: null,
};

function renderModal(props: Partial<ComponentProps<typeof ItemFormModal>> = {}) {
  const onSave = vi.fn().mockResolvedValue(undefined);
  const onClose = vi.fn();
  render(
    <ItemFormModal
      initial={null}
      units={[]}
      onSave={onSave}
      onClose={onClose}
      {...props}
    />,
  );
  return { onSave, onClose };
}

describe('EPIC-05-GS1-UDI-001-R5 — InventoryItemFormModal, opened from an unknown-GTIN scan', () => {
  it('1/2. GTIN and Malzeme Adı are BOTH prefilled with the same canonical GTIN', () => {
    renderModal({ prefillGtin: GTIN, prefillName: GTIN, gs1PackageContext: PARSED });
    const modal = within(screen.getByTestId('inventory-item-form-modal'));
    expect((modal.getByLabelText('inventory:itemForm.fields.gtin') as HTMLInputElement).value).toBe(GTIN);
    expect((modal.getByLabelText(/inventory:itemForm.fields.name/) as HTMLInputElement).value).toBe(GTIN);
  });

  it('3. the name field is fully editable — appending text keeps the exact edited value', async () => {
    const { onSave } = renderModal({ prefillGtin: GTIN, prefillName: GTIN, gs1PackageContext: PARSED });
    const modal = within(screen.getByTestId('inventory-item-form-modal'));
    const name = modal.getByLabelText(/inventory:itemForm.fields.name/) as HTMLInputElement;
    fireEvent.change(name, { target: { value: `${GTIN} Implant 4.0x10` } });
    fireEvent.click(modal.getByText('common:save'));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0].name).toBe(`${GTIN} Implant 4.0x10`);
  });

  it('4. the name field can be replaced outright — no trace of the GTIN is forced back in', async () => {
    const { onSave } = renderModal({ prefillGtin: GTIN, prefillName: GTIN, gs1PackageContext: PARSED });
    const modal = within(screen.getByTestId('inventory-item-form-modal'));
    const name = modal.getByLabelText(/inventory:itemForm.fields.name/) as HTMLInputElement;
    fireEvent.change(name, { target: { value: 'Megagen Implant 4.0x10' } });
    fireEvent.click(modal.getByText('common:save'));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0].name).toBe('Megagen Implant 4.0x10');
  });

  it('5. NO GUESSING FROM PRODUCT IDENTITY — category/unit/supplier stay at their plain defaults; tracking type is inferred ONLY from decoded package identifiers (EPIC-05-GS1-UDI-002-R2), never from the GTIN digits, category or name', () => {
    renderModal({ prefillGtin: GTIN, prefillName: GTIN, gs1PackageContext: PARSED });
    const modal = within(screen.getByTestId('inventory-item-form-modal'));
    // EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section G): the supplier field is now
    // a SearchableSelect combobox (typeahead), not a plain input — no value
    // selected renders its placeholder text, never a guessed supplier name.
    expect(modal.getByLabelText('inventory:itemForm.fields.supplier').textContent).toBe('inventory:itemForm.fields.supplier');
    expect((modal.getByLabelText('inventory:itemForm.fields.category') as HTMLSelectElement).value).toBe('consumable');
    expect((modal.getByLabelText('inventory:itemForm.fields.unit') as HTMLSelectElement).value).toBe('piece');
    // PARSED (above) carries an AI (21) serial, so R2 defaults tracking type
    // to SERIALIZED — see InventoryItemFormModal.gs1CreatePrefill.vitest.test.tsx
    // for the full inference matrix (LOT / SERIALIZED / GTIN-only).
    const trackingSelect = screen.getByDisplayValue(/inventory:trackingTypes\..*\.label/) as HTMLSelectElement;
    expect(trackingSelect.value).toBe('SERIALIZED');
  });

  it('6. the read-only "scanned package" panel shows GTIN/lot/manufacture/expiry/serial when creating from a scan', () => {
    renderModal({ prefillGtin: GTIN, prefillName: GTIN, gs1PackageContext: PARSED });
    const modal = within(screen.getByTestId('inventory-item-form-modal'));
    expect(modal.getByTestId('gs1-package-details')).toBeTruthy();
    expect(modal.getByTestId('gs1-field-gtin').textContent).toBe(GTIN);
    expect(modal.getByTestId('gs1-field-lot').textContent).toBe('LOT-9');
    expect(modal.getByTestId('gs1-field-manufactureDate').textContent).toBe('2024-09-12');
    expect(modal.getByTestId('gs1-field-expiryDate').textContent).toBe('2029-09-12');
    expect(modal.getByTestId('gs1-field-serial').textContent).toBe('SER-1');
  });

  it('7. CONTEXT IS NOT PRODUCT DATA — lot/manufacture/expiry/serial never appear in the submit payload', async () => {
    const { onSave } = renderModal({ prefillGtin: GTIN, prefillName: GTIN, gs1PackageContext: PARSED });
    const modal = within(screen.getByTestId('inventory-item-form-modal'));
    fireEvent.click(modal.getByText('common:save'));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const payload = onSave.mock.calls[0][0];
    expect(payload).not.toHaveProperty('lot');
    expect(payload).not.toHaveProperty('lotNo');
    expect(payload).not.toHaveProperty('manufactureDate');
    expect(payload).not.toHaveProperty('expiryDate');
    expect(payload).not.toHaveProperty('serial');
    expect(payload).not.toHaveProperty('serialNo');
    // The GTIN identity itself DOES belong on the item.
    expect(payload.gtin).toBe(GTIN);
  });

  it('8. LEGACY BARCODE is never auto-filled from the GS1 scan — only an explicit prefillBarcode would set it', async () => {
    const { onSave } = renderModal({ prefillGtin: GTIN, prefillName: GTIN, gs1PackageContext: PARSED });
    const modal = within(screen.getByTestId('inventory-item-form-modal'));
    expect((modal.getByLabelText('inventory:itemForm.fields.barcode') as HTMLInputElement).value).toBe('');
    fireEvent.click(modal.getByText('common:save'));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0].barcode).toBeNull();
  });

  it('9. no panel and no name default when there is no GS1 context (plain unknown-barcode / dashboard entry)', () => {
    renderModal({ prefillBarcode: 'PLAIN-CODE-123' });
    const modal = within(screen.getByTestId('inventory-item-form-modal'));
    expect(modal.queryByTestId('gs1-package-details')).toBeNull();
    expect((modal.getByLabelText(/inventory:itemForm.fields.name/) as HTMLInputElement).value).toBe('');
    expect((modal.getByLabelText('inventory:itemForm.fields.barcode') as HTMLInputElement).value).toBe('PLAIN-CODE-123');
  });

  it('10. no panel and no name default when editing an existing item, even if prefillName/prefillGtin/gs1PackageContext are somehow passed', () => {
    renderModal({
      initial: {
        id: 'item-1', clinicId: 'c1', name: 'Existing Product', category: 'consumable', unit: 'piece',
        currentStock: 5, minimumStock: 1, warehouseAvailableStock: 5, isActive: true, isLowStock: false,
        createdAt: '', updatedAt: '',
      } as any,
      prefillGtin: GTIN,
      prefillName: GTIN,
      gs1PackageContext: PARSED,
    });
    const modal = within(screen.getByTestId('inventory-item-form-modal'));
    expect(modal.queryByTestId('gs1-package-details')).toBeNull();
    expect((modal.getByLabelText(/inventory:itemForm.fields.name/) as HTMLInputElement).value).toBe('Existing Product');
  });

  it('G. a GENERIC prefillGtin-only caller (e.g. Inventory.tsx\'s ?action=new-item&gtin= deep link) gets NO name default — prefillGtin is not scan-exclusive', () => {
    // Controller-review regression: prefillGtin alone must never seed the
    // name — only an explicit prefillName may. This is the exact scenario
    // Inventory.tsx's plain deep link produces (prefillGtin set, prefillName
    // never passed), independent of ScanWorkspace and its R5 continuation.
    renderModal({ prefillGtin: GTIN });
    const modal = within(screen.getByTestId('inventory-item-form-modal'));
    expect((modal.getByLabelText('inventory:itemForm.fields.gtin') as HTMLInputElement).value).toBe(GTIN);
    expect((modal.getByLabelText(/inventory:itemForm.fields.name/) as HTMLInputElement).value).toBe('');
  });
});
