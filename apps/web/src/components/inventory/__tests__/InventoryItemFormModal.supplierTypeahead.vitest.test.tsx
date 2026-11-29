/**
 * InventoryItemFormModal.supplierTypeahead.vitest.test.tsx —
 * EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section G).
 *
 * The "Yeni Malzeme" Supplier field used to be a plain free-text input.
 * Production wanted a typeahead against the real Supplier directory with an
 * inline "+ Add New Supplier" affordance that never loses the rest of the
 * form. `InventoryItem.supplier` stays free text on the wire (no schema
 * change — see routes/inventory.ts's own note); this only changes how the
 * value gets INTO that field.
 *
 * Covers: search-scoped suggestions, selecting an existing supplier,
 * cross-role visibility of the create affordance, nested creation with
 * auto-select, cancellation, a failed create, and — the whole point —
 * every other already-entered field surviving the detour.
 */

import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import i18next from 'i18next';
import trErrors from '../../../locales/tr/errors.json';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import ItemFormModal from '../InventoryItemFormModal';

// F3-I18N-ERR-MSG-006. `getLocalizedErrorMessage` reads the bare global i18next
// instance (not react-i18next), so the semantic-code path needs the real
// `errors` bundle loaded even though the component's own `t` is mocked.
beforeAll(async () => {
  await i18next.init({ lng: 'tr', fallbackLng: 'tr', resources: { tr: { errors: trErrors } }, ns: ['errors'], defaultNS: 'errors' });
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const supplierGetAll = vi.fn();
const supplierCreate = vi.fn();
vi.mock('../../../services/api', () => ({
  supplierService: {
    getAll: (...args: unknown[]) => supplierGetAll(...args),
    create: (...args: unknown[]) => supplierCreate(...args),
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  supplierGetAll.mockResolvedValue({ data: [] });
});

function renderModal(props: Partial<Parameters<typeof ItemFormModal>[0]> = {}) {
  const onSave = vi.fn().mockResolvedValue(undefined);
  const onClose = vi.fn();
  render(<ItemFormModal initial={null} units={[]} onSave={onSave} onClose={onClose} {...props} />);
  return { onSave, onClose };
}

function supplierCombobox() {
  return screen.getByLabelText('inventory:itemForm.fields.supplier');
}

/**
 * Several labels in InventoryItemFormModal/SupplierFormModal are visually
 * adjacent to their control but not `htmlFor`-associated (a pre-existing gap
 * in both components, unrelated to this task) — `getByLabelText` cannot find
 * them. This walks to the label's next sibling, which is where every such
 * field's `<input>`/`<textarea>` sits in both components' markup.
 */
function controlAfterLabel(scope: { getByText: (text: string | RegExp) => HTMLElement }, labelText: string | RegExp) {
  return scope.getByText(labelText).nextElementSibling as HTMLInputElement | HTMLTextAreaElement;
}

describe('EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section G) — supplier typeahead', () => {
  it('opening the field fetches suppliers scoped to the typed query', async () => {
    supplierGetAll.mockResolvedValue({ data: [{ id: 'sup-1', name: 'Implant Tedarik', contactName: 'Ayşe' }] });
    renderModal();

    fireEvent.click(supplierCombobox());
    await screen.findByText('Implant Tedarik');
    expect(supplierGetAll).toHaveBeenCalledWith(expect.objectContaining({ search: undefined }));

    fireEvent.change(screen.getByPlaceholderText('common:typeToSearch'), { target: { value: 'implant' } });
    await waitFor(() => expect(supplierGetAll).toHaveBeenCalledWith(expect.objectContaining({ search: 'implant' })), { timeout: 1000 });
  });

  it('selecting an existing supplier fills the field and submits its NAME (free text, no id) as `supplier`', async () => {
    supplierGetAll.mockResolvedValue({ data: [{ id: 'sup-1', name: 'Implant Tedarik' }] });
    const { onSave } = renderModal();

    fireEvent.click(supplierCombobox());
    fireEvent.click(await screen.findByText('Implant Tedarik'));
    expect(supplierCombobox().textContent).toContain('Implant Tedarik');

    fireEvent.change(screen.getByLabelText(/inventory:itemForm.fields.name/), { target: { value: 'Bonding Agent' } });
    fireEvent.click(screen.getByText('common:save'));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0].supplier).toBe('Implant Tedarik');
    expect('supplierId' in onSave.mock.calls[0][0]).toBe(false);
  });

  it('the "+ Add New Supplier" affordance is absent when the caller does not grant canCreateSupplier (fail-closed default)', async () => {
    renderModal(); // canCreateSupplier defaults to false
    fireEvent.click(supplierCombobox());
    await waitFor(() => expect(supplierGetAll).toHaveBeenCalled());
    expect(screen.queryByText('inventory:itemForm.addNewSupplier')).toBeNull();
  });

  it('the "+ Add New Supplier" affordance appears when the caller grants canCreateSupplier', async () => {
    renderModal({ canCreateSupplier: true });
    fireEvent.click(supplierCombobox());
    await waitFor(() => expect(supplierGetAll).toHaveBeenCalled());
    expect(screen.getByText('inventory:itemForm.addNewSupplier')).toBeTruthy();
  });

  it('opening the nested supplier modal preserves every other already-entered field, untouched', async () => {
    renderModal({ canCreateSupplier: true });

    fireEvent.change(screen.getByLabelText(/inventory:itemForm.fields.name/), { target: { value: 'Bonding Agent 5ml' } });
    fireEvent.change(screen.getByLabelText('inventory:itemForm.fields.barcode'), { target: { value: '1234567890' } });
    fireEvent.change(controlAfterLabel(screen, 'inventory:itemForm.fields.notes'), { target: { value: 'kept intact' } });

    fireEvent.click(supplierCombobox());
    fireEvent.click(await screen.findByText('inventory:itemForm.addNewSupplier'));

    // The nested SupplierFormModal is open (its own title renders)...
    expect(screen.getByText('inventory:suppliers.createTitle')).toBeTruthy();
    // ...and the item form underneath still has every value the operator
    // typed. Scoped to the item form's own testid: SupplierFormModal reuses
    // the SAME 'inventory:itemForm.fields.notes' label text for its own
    // notes field, so an unscoped query now matches two elements.
    const outerForm = within(screen.getByTestId('inventory-item-form-modal'));
    expect((outerForm.getByLabelText(/inventory:itemForm.fields.name/) as HTMLInputElement).value).toBe('Bonding Agent 5ml');
    expect((outerForm.getByLabelText('inventory:itemForm.fields.barcode') as HTMLInputElement).value).toBe('1234567890');
    expect((controlAfterLabel(outerForm, 'inventory:itemForm.fields.notes') as HTMLTextAreaElement).value).toBe('kept intact');
  });

  it('creating a supplier from the nested modal auto-selects it, closes the modal, and leaves the rest of the form untouched', async () => {
    supplierCreate.mockResolvedValue({ data: { id: 'sup-new', name: 'Yeni Tedarikçi A.Ş.' } });
    const { onSave } = renderModal({ canCreateSupplier: true });

    fireEvent.change(screen.getByLabelText(/inventory:itemForm.fields.name/), { target: { value: 'Bonding Agent 5ml' } });

    fireEvent.click(supplierCombobox());
    fireEvent.click(await screen.findByText('inventory:itemForm.addNewSupplier'));

    const nestedModal = within(screen.getByText('inventory:suppliers.createTitle').closest('.fixed') as HTMLElement);
    fireEvent.change(controlAfterLabel(nestedModal, /inventory:suppliers.fields.name/), { target: { value: 'Yeni Tedarikçi A.Ş.' } });
    fireEvent.click(nestedModal.getByText('common:save'));

    await waitFor(() => expect(supplierCreate).toHaveBeenCalled());
    // Nested modal closed...
    await waitFor(() => expect(screen.queryByText('inventory:suppliers.createTitle')).toBeNull());
    // ...the new supplier is now shown selected...
    expect(supplierCombobox().textContent).toContain('Yeni Tedarikçi A.Ş.');
    // ...and the earlier field is still exactly what was typed.
    expect((screen.getByLabelText(/inventory:itemForm.fields.name/) as HTMLInputElement).value).toBe('Bonding Agent 5ml');

    fireEvent.click(screen.getByText('common:save'));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0].supplier).toBe('Yeni Tedarikçi A.Ş.');
  });

  it('cancelling the nested supplier modal creates nothing and leaves the item form exactly as it was', async () => {
    renderModal({ canCreateSupplier: true });
    fireEvent.change(screen.getByLabelText(/inventory:itemForm.fields.name/), { target: { value: 'Bonding Agent 5ml' } });

    fireEvent.click(supplierCombobox());
    fireEvent.click(await screen.findByText('inventory:itemForm.addNewSupplier'));
    const nestedModal = within(screen.getByText('inventory:suppliers.createTitle').closest('.fixed') as HTMLElement);
    fireEvent.click(nestedModal.getByText('common:cancel'));

    expect(screen.queryByText('inventory:suppliers.createTitle')).toBeNull();
    expect(supplierCreate).not.toHaveBeenCalled();
    expect((screen.getByLabelText(/inventory:itemForm.fields.name/) as HTMLInputElement).value).toBe('Bonding Agent 5ml');
    // Supplier stayed unselected — the failed/abandoned detour picked nothing.
    expect(supplierCombobox().textContent).toBe('inventory:itemForm.fields.supplier');
  });

  it('a FAILED supplier create (409 SUPPLIER_NAME_DUPLICATE) keeps the nested modal open with the localized specific error, and never touches the item form', async () => {
    supplierCreate.mockRejectedValue({
      response: { status: 409, data: { error: 'A supplier with this name already exists for this clinic', code: 'SUPPLIER_NAME_DUPLICATE' } },
    });
    renderModal({ canCreateSupplier: true });
    fireEvent.change(screen.getByLabelText(/inventory:itemForm.fields.name/), { target: { value: 'Bonding Agent 5ml' } });

    fireEvent.click(supplierCombobox());
    fireEvent.click(await screen.findByText('inventory:itemForm.addNewSupplier'));

    const nestedModal = within(screen.getByText('inventory:suppliers.createTitle').closest('.fixed') as HTMLElement);
    fireEvent.change(controlAfterLabel(nestedModal, /inventory:suppliers.fields.name/), { target: { value: 'Duplicate Co' } });
    fireEvent.click(nestedModal.getByText('common:save'));

    await screen.findByText(trErrors.SUPPLIER_NAME_DUPLICATE);
    expect(screen.queryByText('inventory:errors.saveFailed')).toBeNull();
    expect(screen.queryByText('A supplier with this name already exists for this clinic')).toBeNull();
    // Nested modal stays open so the operator can correct and retry.
    expect(screen.getByText('inventory:suppliers.createTitle')).toBeTruthy();
    // Underlying item form untouched, no supplier selected.
    expect((screen.getByLabelText(/inventory:itemForm.fields.name/) as HTMLInputElement).value).toBe('Bonding Agent 5ml');
    expect(supplierCombobox().textContent).toBe('inventory:itemForm.fields.supplier');
  });

  it('editing an existing item with a legacy free-text supplier value still displays it (no id, opaque sentinel)', () => {
    renderModal({
      initial: {
        id: 'item-1', name: 'Gloves', category: 'consumable', unit: 'piece',
        currentStock: 10, minimumStock: 5, unitCost: null, supplier: 'Legacy Hand-Typed Co',
        barcode: null, gtin: null, notes: null, purchaseUnitId: null, consumptionUnitId: null,
        conversionFactor: null, trackingType: 'QUANTITY',
      } as any,
    });
    expect(supplierCombobox().textContent).toContain('Legacy Hand-Typed Co');
  });
});
