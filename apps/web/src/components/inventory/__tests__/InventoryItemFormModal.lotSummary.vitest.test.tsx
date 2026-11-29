/**
 * InventoryItemFormModal.lotSummary.vitest.test.tsx — EPIC-05-LOT-MOVEMENT-UX-001.
 *
 * Problem B: LOT data entered at create time (lot number, manufacture date,
 * expiry date) is genuinely persisted onto InventoryBatch, but "Malzeme
 * Düzenle" showed no trace of it — the operator could not tell whether it
 * had been saved at all. This proves the edit modal now surfaces a lot
 * count and a working link into the existing read-only lot detail view
 * (ItemBatchesModal), without duplicating lotNumber/manufactureDate/
 * expiryDate as product-level fields (the product's own `form` state is
 * never touched by the fetched batch data).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import ItemFormModal from '../InventoryItemFormModal';
import type { InventoryItem } from '../inventoryItemShared';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key) }),
}));

vi.mock('../../../context/ClinicPreferencesContext', () => ({
  useClinicPreferences: () => ({ formatDate: (v: string) => v, formatCurrency: (v: number) => String(v), formatTime: (v: string) => v }),
}));

const getForItem = vi.fn();
vi.mock('../../../services/api', () => ({
  supplierService: { getAll: vi.fn().mockResolvedValue({ data: [] }) },
  inventoryBatchService: { getForItem: (...args: unknown[]) => getForItem(...args) },
}));

beforeEach(() => {
  getForItem.mockReset();
});

const LOT_ITEM: InventoryItem = {
  id: 'item-1',
  clinicId: 'clinic-1',
  name: 'BROWSER TEST LOT 20260912-1',
  category: 'consumable',
  unit: 'piece',
  currentStock: 3,
  minimumStock: 0,
  isActive: true,
  isLowStock: false,
  warehouseAvailableStock: 3,
  createdAt: '2026-09-12T00:00:00.000Z',
  updatedAt: '2026-09-12T00:00:00.000Z',
  trackingType: 'LOT',
};

const QUANTITY_ITEM: InventoryItem = { ...LOT_ITEM, id: 'item-2', trackingType: 'QUANTITY' };

function renderEdit(item: InventoryItem) {
  const onSave = vi.fn().mockResolvedValue(undefined);
  const onClose = vi.fn();
  render(<ItemFormModal initial={item} units={[]} onSave={onSave} onClose={onClose} />);
  return { onSave, onClose };
}

describe('EPIC-05-LOT-MOVEMENT-UX-001 — Malzeme Düzenle lot visibility', () => {
  it('a LOT-tracked item fetches its batches and shows the count', async () => {
    getForItem.mockResolvedValueOnce({ data: { batches: [{ id: 'b1' }] } });
    renderEdit(LOT_ITEM);

    // ORG-ALL-CLINICS-001: the lots are read in the edited item's OWN clinic.
    expect(getForItem).toHaveBeenCalledWith('item-1', { clinicId: LOT_ITEM.clinicId });
    await waitFor(() =>
      expect(screen.getByText('inventory:itemForm.lotSummary.count:{"count":1}')).toBeTruthy(),
    );
  });

  it('zero batches renders the empty-state copy, not a false zero-count claim', async () => {
    getForItem.mockResolvedValueOnce({ data: { batches: [] } });
    renderEdit(LOT_ITEM);
    await waitFor(() => expect(screen.getByText('inventory:itemForm.lotSummary.empty')).toBeTruthy());
  });

  it('clicking "Lot / Seri Numaralarını Görüntüle" opens the lot detail modal', async () => {
    getForItem.mockResolvedValue({ data: { batches: [{ id: 'b1', lotNo: 'TEST-LOT-20260912', quantity: 3 }] } });
    renderEdit(LOT_ITEM);
    await waitFor(() => expect(screen.getByText(/lotSummary\.count/)).toBeTruthy());

    fireEvent.click(screen.getByText('inventory:batches.viewBatches'));

    await waitFor(() => expect(screen.getByText('inventory:batches.modalTitle:{"item":"BROWSER TEST LOT 20260912-1"}')).toBeTruthy());
    // The lot list is the SAME read as the row's own viewer — no duplicate fetch shape.
    // ORG-ALL-CLINICS-001: the lots are read in the edited item's OWN clinic.
    expect(getForItem).toHaveBeenCalledWith('item-1', { clinicId: LOT_ITEM.clinicId });
  });

  it('a QUANTITY-tracked item never fetches or renders a lot summary', () => {
    renderEdit(QUANTITY_ITEM);
    expect(getForItem).not.toHaveBeenCalled();
    expect(screen.queryByText('inventory:itemForm.lotSummary.title')).toBeNull();
  });

  it('the fetched batch data never gets merged into the product form fields', async () => {
    getForItem.mockResolvedValueOnce({
      data: { batches: [{ id: 'b1', lotNo: 'SHOULD-NOT-LEAK', quantity: 3 }] },
    });
    renderEdit(LOT_ITEM);
    await waitFor(() => expect(getForItem).toHaveBeenCalled());
    const modal = within(screen.getByTestId('inventory-item-form-modal'));
    expect(modal.queryByDisplayValue('SHOULD-NOT-LEAK')).toBeNull();
  });
});
