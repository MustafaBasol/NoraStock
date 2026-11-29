/**
 * inventorySelectedClinicPropagation.vitest.test.tsx — EPIC-05-GS1-UDI-002-R1.
 *
 * PRODUCTION FAILURE (release 5d826c08ef5459a82c5ae4a712b376a03f968444):
 * operator selected clinic "DentalLineClinic" in the global ClinicSwitcher,
 * created a new GS1 LOT item on the Stock Management page, and it did not
 * appear in the list. DB evidence proved the item, its opening batch and its
 * opening transaction were all written into the operator's HOME clinic
 * ("Gebze Diş Dünyası"), not the selected one — because
 * `pages/Inventory.tsx`'s `handleSaveItem` called `inventoryService.create(data)`
 * with no `clinicId`, and `POST /inventory` (routes/inventory.ts) resolved the
 * effective clinic from `req.body.clinicId` ONLY. The global axios interceptor
 * (services/api.ts) stamps every request's QUERY string with the selected
 * clinic, never the body, so the create silently fell back to the caller's
 * default clinic every time.
 *
 * This suite pins the frontend half of the R1 fix: the create payload now
 * carries `clinicId` explicitly, sourced from `useClinic().selectedClinicId`
 * — never from the user's home/default clinic. GET /inventory's own
 * clinic-scoping is untouched (it already read `req.query.clinicId`, which
 * the interceptor already supplied) — that side of the contract is proven at
 * the source level in server/src/tests/inventoryTenantIsolation.test.ts and
 * server/src/tests/inventoryListQueryContract.test.ts, not here: this file
 * cannot observe the real interceptor because `services/api` is fully mocked
 * (the same convention every sibling Inventory.tsx suite uses).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import Inventory from '../Inventory';

const mockT = (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT }),
}));

// EPIC-05-INV-CUSTODY-UX-RBAC-001-R3 controller review: Section A made the
// per-row Edit button's gate (canManageInventoryProduct) clinic-scoped via
// getEffectiveRoleForClinic(user, item.clinicId), which resolves `null` for
// a mock lacking canAccessAllClinics/clinics/allowedClinicIds — this
// fixture predates that change and never set it, silently hiding the edit
// action this suite exercises.
const mockUser = { id: 'me', role: 'OWNER', modules: { inventory: true }, canAccessAllClinics: true };
vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: mockUser }),
}));

// Mutable, like proDashboardClinicRefresh.vitest.test.tsx — lets one test
// simulate "home clinic A, operator switches the global selector to B" via a
// rerender rather than a fresh mount.
let mockSelectedClinicId = 'clinic-A';
vi.mock('../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: mockSelectedClinicId, availableClinics: [], usableClinics: [], setSelectedClinicId: () => {}, isAggregateView: mockSelectedClinicId === 'all' }),
}));

vi.mock('../../context/ClinicPreferencesContext', () => ({
  useClinicPreferences: () => ({
    formatCurrency: (amount: number) => `₺${amount}`,
    formatDate: (d: string) => d,
    formatTime: (d: string) => d,
  }),
}));

// Not under test here.
vi.mock('../../components/inventory/CustodyTransferModal', () => ({ default: () => null }));
vi.mock('../../components/inventory/InventoryImportModal', () => ({ default: () => null }));

function item(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'item-1',
    name: 'Eldiven M',
    category: 'consumable',
    unit: 'piece',
    currentStock: 3,
    minimumStock: 20,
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

const create = vi.fn().mockResolvedValue({ data: item() });
const update = vi.fn().mockResolvedValue({ data: item() });
const getAll = vi.fn();
const getAlerts = vi.fn().mockResolvedValue({ data: { items: [] } });
const unitsGetAll = vi.fn().mockResolvedValue({ data: [] });
const getExpiring = vi.fn().mockResolvedValue({ data: { batches: [] } });
const getExpired = vi.fn().mockResolvedValue({ data: { batches: [] } });

vi.mock('../../services/api', () => ({
  inventoryService: {
    getAll: (...args: unknown[]) => getAll(...args),
    getById: vi.fn(),
    getAlerts: (...args: unknown[]) => getAlerts(...args),
    getTransactions: () => Promise.resolve({ data: [] }),
    addTransaction: () => Promise.resolve({ data: {} }),
    update: (...args: unknown[]) => update(...args),
    create: (...args: unknown[]) => create(...args),
    getSupplierNames: () => Promise.resolve({ data: { suppliers: [], truncated: false } }),
  },
  inventoryUnitService: {
    getAll: (...args: unknown[]) => unitsGetAll(...args),
    create: vi.fn(),
    update: vi.fn(),
  },
  inventoryBatchService: {
    getExpiring: (...args: unknown[]) => getExpiring(...args),
    getExpired: (...args: unknown[]) => getExpired(...args),
  },
}));

function renderInventory() {
  return render(
    <MemoryRouter>
      <Inventory />
    </MemoryRouter>,
  );
}

async function openNewItemForm() {
  const button = await screen.findByText('inventory:actions.newItem');
  fireEvent.click(button);
  return screen.findByLabelText('inventory:itemForm.fields.name *');
}

async function submitNewItem(name: string) {
  const nameInput = await openNewItemForm();
  fireEvent.change(nameInput, { target: { value: name } });
  fireEvent.click(screen.getByText('common:save'));
  await waitFor(() => expect(create).toHaveBeenCalled());
}

describe('Inventory.tsx — selected-clinic propagation on create (EPIC-05-GS1-UDI-002-R1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSelectedClinicId = 'clinic-A';
    getAll.mockResolvedValue({ data: [] });
    getAlerts.mockResolvedValue({ data: { items: [] } });
    create.mockResolvedValue({ data: item() });
  });

  it('a brand-new item is created with the CURRENTLY SELECTED clinic explicitly in the payload, not the (mocked-out) home clinic', async () => {
    mockSelectedClinicId = 'clinic-B';
    renderInventory();
    await submitNewItem('DEPLOY TEST GS1 LOT 20260907');

    expect(create).toHaveBeenCalledTimes(1);
    const [payload] = create.mock.calls[0];
    expect(payload).toMatchObject({ name: 'DEPLOY TEST GS1 LOT 20260907', clinicId: 'clinic-B' });
  });

  it('switching the global clinic selector from A to B changes which clinic the create payload carries', async () => {
    // Home/default clinic is A; the operator's WORKING clinic for this
    // session becomes B before they open the form — exactly the production
    // scenario (home = Gebze Diş Dünyası, selected UI clinic = DentalLineClinic).
    mockSelectedClinicId = 'clinic-A';
    const { rerender } = renderInventory();
    await screen.findByText('inventory:actions.newItem');

    mockSelectedClinicId = 'clinic-B';
    rerender(
      <MemoryRouter>
        <Inventory />
      </MemoryRouter>,
    );

    await submitNewItem('Implant Kit B');
    const [payload] = create.mock.calls[0];
    expect(payload.clinicId).toBe('clinic-B');
    expect(payload.clinicId).not.toBe('clinic-A');
  });

  it('a concrete clinic shows no per-row aggregate chip for its own items', async () => {
    mockSelectedClinicId = 'clinic-A';
    getAll.mockResolvedValue({ data: [item({ id: 'item-8', name: 'Chip Yok' })] });
    renderInventory();
    await screen.findAllByText('Chip Yok');
    expect(screen.queryByTestId('inventory-item-clinic-item-8')).toBeNull();
  });

  it('editing an EXISTING item never injects clinicId — PUT /inventory/:id derives its clinic from the row itself, and that contract is untouched by this fix', async () => {
    getAll.mockResolvedValue({ data: [item({ id: 'item-9', name: 'Var Olan Ürün' })] });
    mockSelectedClinicId = 'clinic-B'; // deliberately NOT this item's own clinic-A
    renderInventory();

    const rows = await screen.findAllByText('Var Olan Ürün');
    expect(rows.length).toBeGreaterThan(0);
    const editButtons = screen.getAllByTitle('common:edit');
    fireEvent.click(editButtons[0]);

    const nameInput = await screen.findByLabelText('inventory:itemForm.fields.name *');
    fireEvent.change(nameInput, { target: { value: 'Var Olan Ürün (güncellendi)' } });
    fireEvent.click(screen.getByText('common:save'));

    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(create).not.toHaveBeenCalled();
    const [, payload] = update.mock.calls[0];
    expect(payload.clinicId).toBeUndefined();
  });

  it('CREATE FOLLOWED BY LIST: after a successful create the stock list is re-fetched, so the new row can appear without a manual refresh or clinic switch', async () => {
    mockSelectedClinicId = 'clinic-B';
    renderInventory();
    await waitFor(() => expect(getAll).toHaveBeenCalledTimes(1));

    await submitNewItem('DEPLOY TEST GS1 LOT 20260907');
    await waitFor(() => expect(getAll).toHaveBeenCalledTimes(2));
  });
});
