/**
 * Inventory.productStatus.vitest.test.tsx — EPIC-05-UX-CONV-001 (Issue D).
 *
 * The stock list's PRODUCT status lens (Aktif / Pasif / Tümü), the "Pasif"
 * badge, and the Aktif <-> Pasif control in the product edit dialog.
 *
 * Product status (InventoryItem.isActive) is deliberately a different axis
 * from the stock-status lens and from any lot status; these tests pin that
 * the three never leak into one another's request parameters.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import React from 'react';
import Inventory from '../Inventory';

const mockT = (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT }),
}));

let mockUser: Record<string, unknown> = { id: 'me', role: 'OWNER', modules: { inventory: true }, canAccessAllClinics: true };
vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: mockUser }),
}));
vi.mock('../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: 'clinic-A', availableClinics: [], usableClinics: [], setSelectedClinicId: () => {}, isAggregateView: false }),
}));
vi.mock('../../context/ClinicPreferencesContext', () => ({
  useClinicPreferences: () => ({
    formatCurrency: (amount: number) => `TRY${amount}`,
    formatDate: (d: string) => d,
    formatTime: (d: string) => d,
  }),
}));
vi.mock('../../components/inventory/CustodyTransferModal', () => ({ default: () => null }));
vi.mock('../../components/inventory/InventoryImportModal', () => ({ default: () => null }));

function item(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'item-1',
    name: 'Aktif Ürün',
    category: 'consumable',
    unit: 'piece',
    currentStock: 3,
    minimumStock: 1,
    unitCost: null,
    supplier: null,
    barcode: null,
    notes: null,
    isActive: true,
    isLowStock: false,
    warehouseAvailableStock: 3,
    clinicId: 'clinic-A',
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
    ...overrides,
  };
}

const getAll = vi.fn();
const update = vi.fn();
vi.mock('../../services/api', () => ({
  inventoryService: {
    getAll: (...args: unknown[]) => getAll(...args),
    getById: vi.fn(),
    getAlerts: () => Promise.resolve({ data: { items: [] } }),
    getTransactions: () => Promise.resolve({ data: [] }),
    addTransaction: () => Promise.resolve({ data: {} }),
    update: (...args: unknown[]) => update(...args),
    create: vi.fn(),
    getSupplierNames: () => Promise.resolve({ data: { suppliers: [], truncated: false } }),
  },
  inventoryUnitService: { getAll: () => Promise.resolve({ data: [] }), create: vi.fn(), update: vi.fn() },
  inventoryBatchService: {
    getExpiring: () => Promise.resolve({ data: { batches: [] } }),
    getExpired: () => Promise.resolve({ data: { batches: [] } }),
  },
}));

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location-search">{location.search}</div>;
}

function renderInventory(entry = '/inventory') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Inventory />
      <LocationProbe />
    </MemoryRouter>,
  );
}

const PRODUCT_STATUS_SELECT = 'inventory:filters.productStatus';

beforeEach(() => {
  vi.clearAllMocks();
  mockUser = { id: 'me', role: 'OWNER', modules: { inventory: true }, canAccessAllClinics: true };
  getAll.mockResolvedValue({ data: [item()], headers: {} });
  update.mockResolvedValue({ data: item() });
});

describe('Inventory — product status filter (Aktif / Pasif / Tümü)', () => {
  it('defaults to Aktif: no isActive param is sent (the server default is active-only) and the URL stays clean', async () => {
    renderInventory();
    await waitFor(() => expect(getAll).toHaveBeenCalled());

    expect(getAll.mock.calls[0][0]).not.toHaveProperty('isActive');
    expect((screen.getByLabelText(PRODUCT_STATUS_SELECT) as HTMLSelectElement).value).toBe('');
    expect(screen.getByTestId('location-search').textContent).toBe('');
  });

  it('choosing Pasif re-queries with isActive=false and records the view in the URL', async () => {
    renderInventory();
    await waitFor(() => expect(getAll).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByLabelText(PRODUCT_STATUS_SELECT), { target: { value: 'inactive' } });

    await waitFor(() => expect(getAll.mock.calls.some(([p]) => p.isActive === 'false')).toBe(true));
    expect(screen.getByTestId('location-search').textContent).toContain('productStatus=inactive');
    // The active-filter chip names it too.
    expect(screen.getAllByText('inventory:productStatus.filter.inactive').length).toBeGreaterThan(0);
  });

  it('choosing Tümü re-queries with isActive=all', async () => {
    renderInventory();
    await waitFor(() => expect(getAll).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByLabelText(PRODUCT_STATUS_SELECT), { target: { value: 'all' } });

    await waitFor(() => expect(getAll.mock.calls.some(([p]) => p.isActive === 'all')).toBe(true));
    expect(screen.getByTestId('location-search').textContent).toContain('productStatus=all');
  });

  it('a deep link restores the view (?productStatus=inactive)', async () => {
    renderInventory('/inventory?productStatus=inactive');
    await waitFor(() => expect(getAll).toHaveBeenCalled());
    expect(getAll.mock.calls[0][0]).toMatchObject({ isActive: 'false' });
    expect((screen.getByLabelText(PRODUCT_STATUS_SELECT) as HTMLSelectElement).value).toBe('inactive');
  });

  it('an unknown value falls back to Aktif rather than sending a junk isActive', async () => {
    renderInventory('/inventory?productStatus=bogus');
    await waitFor(() => expect(getAll).toHaveBeenCalled());
    expect(getAll.mock.calls[0][0]).not.toHaveProperty('isActive');
    expect((screen.getByLabelText(PRODUCT_STATUS_SELECT) as HTMLSelectElement).value).toBe('');
  });

  it('is independent of the stock-status lens: changing one never sends or clears the other', async () => {
    renderInventory('/inventory?stockStatus=critical');
    await waitFor(() => expect(getAll).toHaveBeenCalled());
    expect(getAll.mock.calls[0][0]).toMatchObject({ stockStatus: 'critical' });
    expect(getAll.mock.calls[0][0]).not.toHaveProperty('isActive');

    fireEvent.change(screen.getByLabelText(PRODUCT_STATUS_SELECT), { target: { value: 'inactive' } });
    await waitFor(() => expect(getAll.mock.calls.some(([p]) => p.isActive === 'false' && p.stockStatus === 'critical')).toBe(true));
  });
});

describe('Inventory — "Pasif" badge', () => {
  it('marks an inactive product on every row presentation, and never marks an active one', async () => {
    getAll.mockResolvedValue({
      data: [item({ id: 'a', name: 'Aktif Ürün' }), item({ id: 'p', name: 'Pasif Ürün', isActive: false })],
      headers: {},
    });
    renderInventory('/inventory?productStatus=all');
    await screen.findAllByText('Pasif Ürün');

    // One badge per presentation (mobile card + desktop row) of the inactive product only.
    const badges = screen.getAllByTestId('product-inactive-badge');
    expect(badges).toHaveLength(2);
    for (const badge of badges) {
      expect(badge.textContent).toBe('inventory:productStatus.inactive');
      expect(badge.parentElement!.textContent).toContain('Pasif Ürün');
      expect(badge.parentElement!.textContent).not.toContain('Aktif Ürün');
    }
  });
});

describe('Inventory — Aktif <-> Pasif in the product dialog', () => {
  async function openEdit() {
    await screen.findAllByText('Aktif Ürün');
    fireEvent.click(screen.getAllByTitle('common:edit')[0]);
    return screen.findByTestId('product-status-section');
  }

  it('an OWNER sees the status and a "Pasife Al" action; confirming sends ONLY { isActive: false } and re-reads the list', async () => {
    renderInventory();
    const section = await openEdit();

    expect(within(section).getByTestId('product-status-value').textContent).toBe('inventory:productStatus.active');
    fireEvent.click(within(section).getByTestId('product-status-toggle'));
    const dialog = await screen.findByRole('dialog');
    // The item has stock (3): the warning is shown before anything is sent.
    expect(within(dialog).getByText('inventory:productStatus.confirmDeactivate.stockWarning')).toBeTruthy();
    expect(update).not.toHaveBeenCalled();

    const callsBefore = getAll.mock.calls.length;
    fireEvent.click(within(dialog).getByText('inventory:productStatus.deactivate'));

    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update).toHaveBeenCalledWith('item-1', { isActive: false });
    await waitFor(() => expect(getAll.mock.calls.length).toBeGreaterThan(callsBefore));
    await waitFor(() => expect(within(section).getByTestId('product-status-value').textContent).toBe('inventory:productStatus.inactive'));
  });

  it('reactivating an inactive product sends ONLY { isActive: true }', async () => {
    getAll.mockResolvedValue({ data: [item({ isActive: false })], headers: {} });
    renderInventory('/inventory?productStatus=inactive');
    const section = await openEdit();

    expect(within(section).getByTestId('product-status-value').textContent).toBe('inventory:productStatus.inactive');
    fireEvent.click(within(section).getByTestId('product-status-toggle'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByText('inventory:productStatus.activate'));

    await waitFor(() => expect(update).toHaveBeenCalledWith('item-1', { isActive: true }));
  });

  it('a WAREHOUSE_MANAGER (holds inventory.product.manage) gets the control; nothing about the role matrix was widened', async () => {
    mockUser = { id: 'me', role: 'WAREHOUSE_MANAGER', modules: { inventory: true }, canAccessAllClinics: true };
    renderInventory();
    const section = await openEdit();
    expect(within(section).getByTestId('product-status-toggle')).toBeTruthy();
  });

  it.each(['FRONT_DESK', 'WAREHOUSE_STAFF', 'PRACTITIONER', 'ASSISTANT', 'FINANCE'])(
    'a %s has no way to open the product dialog, so no status control exists for them',
    async (role) => {
      mockUser = { id: 'me', role, modules: { inventory: true }, canAccessAllClinics: true };
      renderInventory();
      await waitFor(() => expect(getAll).toHaveBeenCalled());
      await screen.findAllByText('Aktif Ürün');
      expect(screen.queryAllByTitle('common:edit')).toHaveLength(0);
      expect(screen.queryByTestId('product-status-section')).toBeNull();
    },
  );
});
