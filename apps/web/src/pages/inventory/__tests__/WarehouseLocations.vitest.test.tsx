/**
 * WarehouseLocations.vitest.test.tsx — EPIC-05-INV-WAREHOUSE-001.
 *
 * Mocks at the services/api module boundary (per
 * reference_frontend_test_mocks_break_on_new_transitive_imports — mocking
 * deeper than the module the page actually imports has broken on new
 * transitive imports before), following the pattern of
 * ClinicUnitPanel.vitest.test.tsx (list/create/inline-edit) and
 * proDashboardClinicRefresh.vitest.test.tsx (the requestEpochRef-guarded
 * clinic-switch fetch discard).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import React from 'react';

const mockT = (key: string) => key;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT }),
}));

let mockSelectedClinicId = 'clinic-1';
vi.mock('../../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: mockSelectedClinicId }),
}));

let currentUser: { role: string } = { role: 'OWNER' };
vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: currentUser }),
}));

vi.mock('../../../services/api', () => ({
  inventoryLocationService: {
    getAll: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    setDefault: vi.fn(),
  },
}));

import { inventoryLocationService } from '../../../services/api';
import WarehouseLocations from '../WarehouseLocations';

const svc = inventoryLocationService as unknown as Record<string, ReturnType<typeof vi.fn>>;

function loc(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'loc-1',
    clinicId: 'clinic-1',
    name: 'Ana Depo',
    normalizedName: 'ana depo',
    isActive: true,
    isDefault: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

const LOCATIONS = [
  loc({ id: 'loc-1', name: 'Ana Depo', isDefault: true, isActive: true }),
  loc({ id: 'loc-2', name: 'Şube Deposu', isDefault: false, isActive: true }),
  loc({ id: 'loc-3', name: 'Eski Depo', isDefault: false, isActive: false }),
];

beforeEach(() => {
  vi.clearAllMocks();
  mockSelectedClinicId = 'clinic-1';
  currentUser = { role: 'OWNER' };
  svc.getAll.mockResolvedValue({ data: LOCATIONS });
  svc.create.mockResolvedValue({ data: loc({ id: 'loc-4', name: 'Yeni Depo', isDefault: false, isActive: true }) });
  svc.update.mockImplementation(async (id: string, data: unknown) => ({ data: { ...loc({ id }), ...(data as object) } }));
  svc.setDefault.mockImplementation(async (id: string) => ({ data: loc({ id, isDefault: true }) }));
});

describe('WarehouseLocations', () => {
  it('lists locations with name/default/inactive badges', async () => {
    render(<WarehouseLocations />);
    await waitFor(() => expect(screen.getByTestId('warehouse-location-row-loc-1')).toBeInTheDocument());

    const row1 = screen.getByTestId('warehouse-location-row-loc-1');
    expect(row1).toHaveTextContent('Ana Depo');
    expect(within(row1).getByTestId('warehouse-location-default-badge')).toBeInTheDocument();

    const row2 = screen.getByTestId('warehouse-location-row-loc-2');
    expect(within(row2).queryByTestId('warehouse-location-default-badge')).toBeNull();
    expect(within(row2).queryByTestId('warehouse-location-inactive-badge')).toBeNull();

    const row3 = screen.getByTestId('warehouse-location-row-loc-3');
    expect(within(row3).getByTestId('warehouse-location-inactive-badge')).toBeInTheDocument();
  });

  it('a manage-capable role (WAREHOUSE_MANAGER) sees the create form and per-row action buttons', async () => {
    currentUser = { role: 'WAREHOUSE_MANAGER' };
    render(<WarehouseLocations />);
    await waitFor(() => expect(screen.getByTestId('warehouse-location-row-loc-1')).toBeInTheDocument());

    expect(screen.getByTestId('warehouse-location-name-input')).toBeInTheDocument();
    expect(screen.getByTestId('warehouse-location-create-button')).toBeInTheDocument();
    const row2 = screen.getByTestId('warehouse-location-row-loc-2');
    expect(within(row2).getByTestId('warehouse-location-edit-loc-2')).toBeInTheDocument();
    expect(within(row2).getByTestId('warehouse-location-toggle-active-loc-2')).toBeInTheDocument();
    expect(within(row2).getByTestId('warehouse-location-set-default-loc-2')).toBeInTheDocument();
  });

  it('a read-only role (WAREHOUSE_STAFF) sees the list but no create form and no action buttons', async () => {
    currentUser = { role: 'WAREHOUSE_STAFF' };
    render(<WarehouseLocations />);
    await waitFor(() => expect(screen.getByTestId('warehouse-location-row-loc-1')).toBeInTheDocument());

    expect(screen.queryByTestId('warehouse-location-name-input')).toBeNull();
    expect(screen.queryByTestId('warehouse-location-create-button')).toBeNull();
    const row2 = screen.getByTestId('warehouse-location-row-loc-2');
    expect(within(row2).queryByTestId('warehouse-location-edit-loc-2')).toBeNull();
    expect(within(row2).queryByTestId('warehouse-location-toggle-active-loc-2')).toBeNull();
    expect(within(row2).queryByTestId('warehouse-location-set-default-loc-2')).toBeNull();
  });

  it('a PRACTITIONER (also read-only) sees no action buttons either', async () => {
    currentUser = { role: 'PRACTITIONER' };
    render(<WarehouseLocations />);
    await waitFor(() => expect(screen.getByTestId('warehouse-location-row-loc-1')).toBeInTheDocument());
    expect(screen.queryByTestId('warehouse-location-create-button')).toBeNull();
  });

  it('empty name on create shows the required-field error and never calls the API', async () => {
    currentUser = { role: 'OWNER' };
    render(<WarehouseLocations />);
    await waitFor(() => expect(screen.getByTestId('warehouse-location-row-loc-1')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('warehouse-location-create-button'));

    await waitFor(() =>
      expect(screen.getByTestId('warehouse-location-message')).toHaveTextContent(
        'inventory:warehouseLocations.errors.nameRequired',
      ),
    );
    expect(svc.create).not.toHaveBeenCalled();
  });

  it('a duplicate name (409 LOCATION_NAME_DUPLICATE) shows that specific message', async () => {
    svc.create.mockRejectedValueOnce({ response: { data: { code: 'LOCATION_NAME_DUPLICATE' } } });
    currentUser = { role: 'OWNER' };
    render(<WarehouseLocations />);
    await waitFor(() => expect(screen.getByTestId('warehouse-location-row-loc-1')).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('warehouse-location-name-input'), { target: { value: 'Ana Depo' } });
    fireEvent.click(screen.getByTestId('warehouse-location-create-button'));

    await waitFor(() =>
      expect(screen.getByTestId('warehouse-location-message')).toHaveTextContent(
        'inventory:warehouseLocations.errors.nameDuplicate',
      ),
    );
  });

  it('a successful create reloads the list', async () => {
    currentUser = { role: 'OWNER' };
    render(<WarehouseLocations />);
    await waitFor(() => expect(screen.getByTestId('warehouse-location-row-loc-1')).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('warehouse-location-name-input'), { target: { value: 'Yeni Depo' } });
    fireEvent.click(screen.getByTestId('warehouse-location-create-button'));

    await waitFor(() => expect(svc.create).toHaveBeenCalledWith({ name: 'Yeni Depo' }));
    await waitFor(() => expect(svc.getAll).toHaveBeenCalledTimes(2));
  });

  it('the default location\'s Deactivate button is disabled', async () => {
    currentUser = { role: 'OWNER' };
    render(<WarehouseLocations />);
    await waitFor(() => expect(screen.getByTestId('warehouse-location-row-loc-1')).toBeInTheDocument());

    const defaultRow = screen.getByTestId('warehouse-location-row-loc-1');
    expect(within(defaultRow).getByTestId('warehouse-location-toggle-active-loc-1')).toBeDisabled();

    const nonDefaultRow = screen.getByTestId('warehouse-location-row-loc-2');
    expect(within(nonDefaultRow).getByTestId('warehouse-location-toggle-active-loc-2')).not.toBeDisabled();
  });

  it('an edge-case direct 409 on deactivate (bypassing the disabled button) surfaces LOCATION_CANNOT_DEACTIVATE_DEFAULT distinctly', async () => {
    svc.update.mockRejectedValueOnce({ response: { data: { code: 'LOCATION_CANNOT_DEACTIVATE_DEFAULT' } } });
    currentUser = { role: 'OWNER' };
    render(<WarehouseLocations />);
    await waitFor(() => expect(screen.getByTestId('warehouse-location-row-loc-1')).toBeInTheDocument());

    // loc-2 is active and non-default, so its toggle button is enabled in the
    // UI; this test forces the rare race where the backend still refuses.
    fireEvent.click(screen.getByTestId('warehouse-location-toggle-active-loc-2'));

    await waitFor(() =>
      expect(screen.getByTestId('warehouse-location-message')).toHaveTextContent(
        'inventory:warehouseLocations.errors.cannotDeactivateDefault',
      ),
    );
  });

  it('setting a non-default active location as default calls setDefault and reloads', async () => {
    currentUser = { role: 'OWNER' };
    render(<WarehouseLocations />);
    await waitFor(() => expect(screen.getByTestId('warehouse-location-row-loc-1')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('warehouse-location-set-default-loc-2'));

    await waitFor(() => expect(svc.setDefault).toHaveBeenCalledWith('loc-2'));
    await waitFor(() => expect(svc.getAll).toHaveBeenCalledTimes(2));
  });

  it('the "set as default" button is disabled for an inactive location', async () => {
    currentUser = { role: 'OWNER' };
    render(<WarehouseLocations />);
    await waitFor(() => expect(screen.getByTestId('warehouse-location-row-loc-1')).toBeInTheDocument());

    const inactiveRow = screen.getByTestId('warehouse-location-row-loc-3');
    expect(within(inactiveRow).getByTestId('warehouse-location-set-default-loc-3')).toBeDisabled();
  });

  it('clinic switch discards a stale response from the previous clinic (requestEpochRef guard)', async () => {
    let resolveClinicA: ((v: unknown) => void) | undefined;
    svc.getAll
      .mockImplementationOnce(() => new Promise((res) => { resolveClinicA = res; }))
      .mockResolvedValueOnce({ data: [loc({ id: 'loc-b', name: 'Clinic B Depot', isDefault: true, isActive: true })] });

    const { rerender } = render(<WarehouseLocations />);

    // Clinic A's fetch is still pending when the operator switches to B.
    mockSelectedClinicId = 'clinic-2';
    rerender(<WarehouseLocations />);

    await waitFor(() => expect(screen.getByTestId('warehouse-location-row-loc-b')).toBeInTheDocument());

    // The stale clinic-A response finally arrives — it must never clobber
    // clinic B's already-rendered rows.
    resolveClinicA?.({ data: LOCATIONS });
    await waitFor(() => expect(screen.getByTestId('warehouse-location-row-loc-b')).toBeInTheDocument());
    expect(screen.queryByTestId('warehouse-location-row-loc-1')).toBeNull();
  });

  it('NORA-VEM-UX-AUDIT-001: a create of the previous clinic that answers after the switch leaves the new clinic\'s form and message alone; a typed name is dropped on the switch', async () => {
    let finishCreate: ((v: unknown) => void) | undefined;
    svc.create.mockImplementationOnce(() => new Promise((res) => { finishCreate = res; }));
    const { rerender } = render(<WarehouseLocations />);
    await waitFor(() => expect(screen.getByTestId('warehouse-location-row-loc-1')).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('warehouse-location-name-input'), { target: { value: 'Clinic A Depot' } });
    fireEvent.click(screen.getByTestId('warehouse-location-create-button'));
    await waitFor(() => expect(svc.create).toHaveBeenCalledTimes(1));
    svc.getAll.mockResolvedValue({ data: [loc({ id: 'loc-b', name: 'Clinic B Depot', isDefault: true, isActive: true })] });
    mockSelectedClinicId = 'clinic-2';
    rerender(<WarehouseLocations />);
    await waitFor(() => expect(screen.getByTestId('warehouse-location-row-loc-b')).toBeInTheDocument());
    expect(screen.getByTestId('warehouse-location-name-input')).toHaveValue('');
    fireEvent.change(screen.getByTestId('warehouse-location-name-input'), { target: { value: 'Typing in B' } });
    const loads = svc.getAll.mock.calls.length;
    finishCreate?.({ data: loc({ id: 'loc-a-new', name: 'Clinic A Depot' }) });
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getByTestId('warehouse-location-name-input')).toHaveValue('Typing in B');
    expect(screen.queryByText('inventory:warehouseLocations.saveSuccess')).toBeNull();
    expect(svc.getAll.mock.calls.length).toBe(loads);
    expect(screen.getByTestId('warehouse-location-create-button')).not.toBeDisabled();
  });
});
