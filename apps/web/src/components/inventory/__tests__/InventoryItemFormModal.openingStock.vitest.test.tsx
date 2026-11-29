/**
 * InventoryItemFormModal.openingStock.vitest.test.tsx — EPIC-05-GS1-UDI-002.
 *
 * The "Yeni Malzeme" form's conditional Opening Stock / Traceability section.
 *
 * ── A SEPARATE FILE, DELIBERATELY ─────────────────────────────────────────
 * InventoryItemFormModal.vitest.test.tsx belongs to EPIC-05-GS1-UDI-001-R5 and
 * pins the unknown-GTIN continuation flow (the `prefillName` policy and the
 * read-only scanned-package panel). Those are a different concern with a
 * different failure mode, and folding this task's cases into that file would
 * make a future R5 change and a future traceability change indistinguishable
 * in the diff. R5's test 7 in particular — "lot/manufacture/expiry/serial
 * never appear in the submit payload" — is the ownership rule this task must
 * not break, and it is still asserted, unchanged, over there.
 *
 * ── WHAT THIS SUITE IS FOR ────────────────────────────────────────────────
 * openingStockTraceability.vitest.test.ts already proves the PAYLOAD is built
 * correctly from a set of values. It cannot prove the two things that only
 * exist once the component is mounted:
 *
 *   1. that a simple consumable's form did not get longer — the whole point of
 *      making the section conditional is that a clinic entering gloves still
 *      sees one quantity box, and a test that only exercised the implant path
 *      would let the consumable path regress unnoticed;
 *   2. that what the operator TYPES reaches `onSave` under the right ownership
 *      — a field rendered but wired to the wrong state object would satisfy
 *      every rendering assertion and still drop the lot number.
 *
 * `t` is mocked to the identity function (the established pattern in this
 * directory), so assertions are on i18n KEYS, never on translated copy that a
 * copy edit would break.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import React from 'react';
import ItemFormModal from '../InventoryItemFormModal';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const onSave = vi.fn();
const onClose = vi.fn();

beforeEach(() => {
  onSave.mockReset();
  onSave.mockResolvedValue(undefined);
  onClose.mockReset();
});

function renderForm(props: Record<string, unknown> = {}) {
  render(<ItemFormModal units={[]} onSave={onSave} onClose={onClose} {...(props as any)} />);
  return within(screen.getByTestId('inventory-item-form-modal'));
}

/** Sets the tracking-mode <select>, which is what drives the whole section. */
function selectTrackingType(value: string) {
  const select = screen.getByDisplayValue(/inventory:trackingTypes\..*\.label/) as HTMLSelectElement;
  fireEvent.change(select, { target: { value } });
  return select;
}

const byId = (id: string) => document.getElementById(id) as HTMLInputElement | null;

function typeName(modal: ReturnType<typeof renderForm>, value: string) {
  fireEvent.change(modal.getByLabelText(/inventory:itemForm\.fields\.name/), { target: { value } });
}

describe('conditional rendering by tracking mode', () => {
  it('QUANTITY shows an opening quantity and NO traceability fields', () => {
    renderForm();
    expect(screen.getByTestId('opening-stock-section')).toBeTruthy();
    expect(byId('opening-stock-quantity')).toBeTruthy();
    expect(byId('opening-stock-lot')).toBeNull();
    expect(byId('opening-stock-serial')).toBeNull();
    expect(byId('opening-stock-manufacture-date')).toBeNull();
    expect(byId('opening-stock-expiry-date')).toBeNull();
  });

  it('LOT reveals lot, manufacture date and expiry — but not a serial', () => {
    renderForm();
    selectTrackingType('LOT');
    expect(byId('opening-stock-lot')).toBeTruthy();
    expect(byId('opening-stock-manufacture-date')).toBeTruthy();
    expect(byId('opening-stock-expiry-date')).toBeTruthy();
    expect(byId('opening-stock-serial')).toBeNull();
  });

  it('SERIALIZED reveals a serial and caps the quantity input at one', () => {
    renderForm();
    selectTrackingType('SERIALIZED');
    expect(byId('opening-stock-serial')).toBeTruthy();
    expect(byId('opening-stock-quantity')!.max).toBe('1');
    // A serialized device is routinely lot-controlled too.
    expect(byId('opening-stock-lot')).toBeTruthy();
  });

  it('switching back to QUANTITY hides the traceability fields again', () => {
    renderForm();
    selectTrackingType('LOT');
    expect(byId('opening-stock-lot')).toBeTruthy();
    selectTrackingType('QUANTITY');
    expect(byId('opening-stock-lot')).toBeNull();
  });

  it('the whole section is hidden when EDITING — batches are received elsewhere', () => {
    renderForm({
      initial: {
        id: 'i1',
        clinicId: 'c1',
        name: 'Mevcut',
        category: 'implant',
        unit: 'piece',
        currentStock: 4,
        minimumStock: 1,
        isActive: true,
        isLowStock: false,
        warehouseAvailableStock: 4,
        createdAt: '',
        updatedAt: '',
        trackingType: 'LOT',
      },
    });
    expect(screen.queryByTestId('opening-stock-section')).toBeNull();
    expect(byId('opening-stock-lot')).toBeNull();
  });
});

describe('what the operator types reaches onSave under the right ownership', () => {
  it('a QUANTITY item still sends a bare currentStock and no openingBatch', async () => {
    const modal = renderForm();
    typeName(modal, 'Eldiven');
    fireEvent.change(byId('opening-stock-quantity')!, { target: { value: '12' } });
    fireEvent.click(modal.getByText('common:save'));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const payload = onSave.mock.calls[0][0];
    expect(payload.currentStock).toBe(12);
    expect(payload.openingBatch).toBeUndefined();
  });

  it('a LOT item sends the parcel under openingBatch and nothing lot-shaped on the product', async () => {
    const modal = renderForm();
    typeName(modal, 'Bio Implant X');
    selectTrackingType('LOT');
    fireEvent.change(byId('opening-stock-quantity')!, { target: { value: '10' } });
    fireEvent.change(byId('opening-stock-lot')!, { target: { value: 'AXWW8' } });
    fireEvent.change(byId('opening-stock-manufacture-date')!, { target: { value: '2023-11-01' } });
    fireEvent.change(byId('opening-stock-expiry-date')!, { target: { value: '2028-10-31' } });
    fireEvent.click(modal.getByText('common:save'));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const payload = onSave.mock.calls[0][0];
    expect(payload.openingBatch).toEqual({
      quantity: 10,
      lotNumber: 'AXWW8',
      manufactureDate: '2023-11-01',
      expiryDate: '2028-10-31',
    });
    expect(payload.trackingType).toBe('LOT');
    expect(payload.currentStock).toBe(0);
    // The ownership guard — the same one R5's test 7 pins from the other side.
    for (const key of ['lotNumber', 'serialNumber', 'manufactureDate', 'expiryDate', 'lotNo', 'serialNo']) {
      expect(payload).not.toHaveProperty(key);
    }
  });

  it('a SERIALIZED item sends its serial under openingBatch', async () => {
    const modal = renderForm();
    typeName(modal, 'Motor');
    selectTrackingType('SERIALIZED');
    fireEvent.change(byId('opening-stock-quantity')!, { target: { value: '1' } });
    fireEvent.change(byId('opening-stock-serial')!, { target: { value: 'SN-0001' } });
    fireEvent.click(modal.getByText('common:save'));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0].openingBatch).toEqual({ quantity: 1, serialNumber: 'SN-0001' });
  });

  it('the GTIN stays a PRODUCT field, never part of the parcel', async () => {
    const modal = renderForm();
    typeName(modal, 'Bio Implant X');
    fireEvent.change(modal.getByLabelText('inventory:itemForm.fields.gtin'), {
      target: { value: '07630031743299' },
    });
    selectTrackingType('LOT');
    fireEvent.change(byId('opening-stock-quantity')!, { target: { value: '2' } });
    fireEvent.change(byId('opening-stock-lot')!, { target: { value: 'L1' } });
    fireEvent.change(byId('opening-stock-expiry-date')!, { target: { value: '2029-01-31' } });
    fireEvent.click(modal.getByText('common:save'));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const payload = onSave.mock.calls[0][0];
    expect(payload.gtin).toBe('07630031743299');
    expect(payload.openingBatch).not.toHaveProperty('gtin');
  });
});

describe('invalid combinations are refused before any network call', () => {
  const cases: { label: string; setup: () => void; errorKey: string }[] = [
    {
      label: 'LOT with a quantity but no lot number',
      setup: () => {
        selectTrackingType('LOT');
        fireEvent.change(byId('opening-stock-quantity')!, { target: { value: '5' } });
        fireEvent.change(byId('opening-stock-expiry-date')!, { target: { value: '2029-01-31' } });
      },
      errorKey: 'inventory:itemForm.openingStock.errors.lotRequired',
    },
    {
      label: 'LOT with a quantity but no expiry',
      setup: () => {
        selectTrackingType('LOT');
        fireEvent.change(byId('opening-stock-quantity')!, { target: { value: '5' } });
        fireEvent.change(byId('opening-stock-lot')!, { target: { value: 'L1' } });
      },
      errorKey: 'inventory:itemForm.openingStock.errors.expiryRequired',
    },
    {
      label: 'SERIALIZED with no serial',
      setup: () => {
        selectTrackingType('SERIALIZED');
        fireEvent.change(byId('opening-stock-quantity')!, { target: { value: '1' } });
      },
      errorKey: 'inventory:itemForm.openingStock.errors.serialRequired',
    },
    {
      label: 'an expiry that precedes the manufacture date',
      setup: () => {
        selectTrackingType('LOT');
        fireEvent.change(byId('opening-stock-quantity')!, { target: { value: '1' } });
        fireEvent.change(byId('opening-stock-lot')!, { target: { value: 'L1' } });
        fireEvent.change(byId('opening-stock-manufacture-date')!, { target: { value: '2029-01-01' } });
        fireEvent.change(byId('opening-stock-expiry-date')!, { target: { value: '2028-01-01' } });
      },
      errorKey: 'inventory:itemForm.openingStock.errors.expiryBeforeManufacture',
    },
  ];

  for (const c of cases) {
    it(`refuses ${c.label} and never calls onSave`, async () => {
      const modal = renderForm();
      typeName(modal, 'Test Ürün');
      c.setup();
      fireEvent.click(modal.getByText('common:save'));

      await waitFor(() => expect(modal.getByText(c.errorKey)).toBeTruthy());
      expect(onSave).not.toHaveBeenCalled();
    });
  }

  /**
   * SERIALIZED + quantity > 1 is refused at THREE layers, and the outermost
   * one fires first: `max={1}` makes the input rangeOverflow, so the browser
   * (and jsdom) blocks form submission before `handleSubmit` runs — which is
   * why this case asserts "nothing was submitted" rather than a message.
   * The other two layers have their own tests:
   *   - buildOpeningStockPayload -> serializedQuantityMustBeOne
   *     (openingStockTraceability.vitest.test.ts)
   *   - the server -> INVENTORY_BATCH_SERIALIZED_QUANTITY_INVALID
   *     (dbVerification/inventoryTraceabilityParityDb.test.ts, N5)
   */
  it('refuses SERIALIZED with more than one unit at the input constraint, before submit', async () => {
    const modal = renderForm();
    typeName(modal, 'Motor');
    selectTrackingType('SERIALIZED');
    const quantity = byId('opening-stock-quantity')!;
    fireEvent.change(quantity, { target: { value: '3' } });
    fireEvent.change(byId('opening-stock-serial')!, { target: { value: 'SN-1' } });

    expect(quantity.max).toBe('1');
    expect(quantity.validity.rangeOverflow).toBe(true);

    fireEvent.click(modal.getByText('common:save'));
    await waitFor(() => expect(quantity.validity.rangeOverflow).toBe(true));
    expect(onSave).not.toHaveBeenCalled();
  });

  it('a tracked item with NO opening quantity saves fine — an empty catalog entry', async () => {
    const modal = renderForm();
    typeName(modal, 'Boş İmplant');
    selectTrackingType('LOT');
    fireEvent.click(modal.getByText('common:save'));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const payload = onSave.mock.calls[0][0];
    expect(payload.currentStock).toBe(0);
    expect(payload.openingBatch).toBeUndefined();
  });

  // EPIC-05-LOT-MOVEMENT-UX-001-R2 — production Finding 1. Item
  // 07630031707049-deneme was created LOT-tracked with a lot number
  // apparently entered, yet has zero InventoryBatch rows: the operator left
  // the opening quantity blank, and the form used to submit the create
  // silently, as if the typed lot data had been saved. It must instead be
  // refused BEFORE any network call, with the typed data still on screen.
  it('refuses to submit — never silently — when a lot number is typed but the opening quantity is left blank', async () => {
    const modal = renderForm();
    typeName(modal, '07630031707049-deneme');
    selectTrackingType('LOT');
    fireEvent.change(byId('opening-stock-lot')!, { target: { value: 'AXWW8' } });
    // opening-stock-quantity is deliberately left blank, matching production.
    fireEvent.click(modal.getByText('common:save'));

    await waitFor(() =>
      expect(modal.getByText('inventory:itemForm.openingStock.errors.traceabilityWithoutQuantity')).toBeTruthy(),
    );
    expect(onSave).not.toHaveBeenCalled();
    // The operator's typed lot number is still there — nothing was cleared.
    expect(byId('opening-stock-lot')!.value).toBe('AXWW8');
  });

  it('refuses to submit when a serial number is typed but the opening quantity is left at zero', async () => {
    const modal = renderForm();
    typeName(modal, 'Deneme Implant');
    selectTrackingType('SERIALIZED');
    fireEvent.change(byId('opening-stock-quantity')!, { target: { value: '0' } });
    fireEvent.change(byId('opening-stock-serial')!, { target: { value: 'SN-0001' } });
    fireEvent.click(modal.getByText('common:save'));

    await waitFor(() =>
      expect(modal.getByText('inventory:itemForm.openingStock.errors.traceabilityWithoutQuantity')).toBeTruthy(),
    );
    expect(onSave).not.toHaveBeenCalled();
  });
});
