/**
 * Inventory.clinicSwitch.vitest.test.tsx — G1-PRELAUNCH-AUDIT-002-R1
 * controller-correction round (Class-6: list-page create/edit modal
 * leakage on a clinic switch).
 *
 * Every list-fetch effect on this page was already correctly keyed on
 * selectedClinicId (SAFE_EXISTING for the stale-DATA class; see the
 * sibling EPIC-05-GS1-UDI-002-R1 fix in
 * inventorySelectedClinicPropagation.vitest.test.tsx, unrelated to this
 * suite). The gap this suite proves fixed is narrower: the item
 * create/edit modal (ItemFormModal) left open while the global
 * ClinicSwitcher fires stayed open and bound to the previous clinic's
 * item, still submittable against the clinic just left.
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
// getEffectiveRoleForClinic(user, item.clinicId), which resolves `null`
// (no access) for a mock lacking canAccessAllClinics/clinics/allowedClinicIds
// — this fixture predates that change and never set it, silently hiding the
// edit button this whole suite is about. `canAccessAllClinics: true` matches
// how a real multi-clinic OWNER is represented elsewhere in this codebase,
// and is exactly right for a suite that switches between two clinics.
const mockUser = { id: 'me', role: 'OWNER', modules: { inventory: true }, canAccessAllClinics: true };
vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: mockUser }),
}));

let mockSelectedClinicId = 'clinic-A';
vi.mock('../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: mockSelectedClinicId, availableClinics: [], usableClinics: [], setSelectedClinicId: () => {}, isAggregateView: false }),
}));

vi.mock('../../context/ClinicPreferencesContext', () => ({
  useClinicPreferences: () => ({
    formatCurrency: (amount: number) => `TRY${amount}`,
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
    name: 'Clinic A Item',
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

beforeEach(() => {
  vi.clearAllMocks();
  mockSelectedClinicId = 'clinic-A';
  getAll.mockResolvedValue({ data: [item()] });
  getAlerts.mockResolvedValue({ data: { items: [] } });
  create.mockResolvedValue({ data: item() });
});

describe('Inventory — Class-6: item create/edit modal closes on clinic switch', () => {
  it('an open edit modal bound to a Clinic A item closes synchronously on switch', async () => {
    const { rerender } = renderInventory();
    // Inventory.tsx renders the same row twice (a desktop table row + a
    // mobile card), distinguished only by CSS breakpoints jsdom does not
    // apply — findAllByText is the correct query here, matching the
    // convention already used by the sibling inventorySelectedClinicPropagation
    // suite for the same reason.
    await screen.findAllByText('Clinic A Item');
    const editButtons = screen.getAllByTitle('common:edit');
    fireEvent.click(editButtons[0]);
    await screen.findByDisplayValue('Clinic A Item');

    mockSelectedClinicId = 'clinic-B';
    rerender(
      <MemoryRouter>
        <Inventory />
      </MemoryRouter>,
    );

    expect(screen.queryByDisplayValue('Clinic A Item')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('inventory:itemForm.fields.name *')).not.toBeInTheDocument();
  });

  it('an open create modal closes on switch', async () => {
    const { rerender } = renderInventory();
    const newButton = await screen.findByText('inventory:actions.newItem');
    fireEvent.click(newButton);
    await screen.findByLabelText('inventory:itemForm.fields.name *');

    mockSelectedClinicId = 'clinic-B';
    rerender(
      <MemoryRouter>
        <Inventory />
      </MemoryRouter>,
    );

    expect(screen.queryByLabelText('inventory:itemForm.fields.name *')).not.toBeInTheDocument();
  });

  it('rapid A->B->C switching leaves the modal closed', async () => {
    const { rerender } = renderInventory();
    fireEvent.click(await screen.findByText('inventory:actions.newItem'));
    await screen.findByLabelText('inventory:itemForm.fields.name *');

    mockSelectedClinicId = 'clinic-B';
    rerender(<MemoryRouter><Inventory /></MemoryRouter>);
    mockSelectedClinicId = 'clinic-C';
    rerender(<MemoryRouter><Inventory /></MemoryRouter>);

    expect(screen.queryByLabelText('inventory:itemForm.fields.name *')).not.toBeInTheDocument();
    await waitFor(() => expect(getAll).toHaveBeenCalled());
  });

  it('a re-render with the SAME clinic selected does not close an open modal', async () => {
    const { rerender } = renderInventory();
    fireEvent.click(await screen.findByText('inventory:actions.newItem'));
    await screen.findByLabelText('inventory:itemForm.fields.name *');

    rerender(<MemoryRouter><Inventory /></MemoryRouter>);

    expect(screen.getByLabelText('inventory:itemForm.fields.name *')).toBeInTheDocument();
  });
});
