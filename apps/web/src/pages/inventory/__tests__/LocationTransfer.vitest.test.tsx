/**
 * LocationTransfer.vitest.test.tsx — EPIC-05-INV-TRANSFER-001.
 *
 * Mocks at the services/api module boundary (per
 * reference_frontend_test_mocks_break_on_new_transitive_imports) and stubs
 * SearchableSelect as a plain <select> populated from its own fetchOptions
 * call — same "one-click stub" precedent as custodyBoardClinicRefresh.vitest.test.tsx,
 * extended to actually resolve the caller's fetchOptions so this suite can
 * assert WHICH locations each of the two selects offers (same-location
 * exclusion, inactive-destination exclusion) rather than only firing a fixed
 * pair.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';

const mockT = (key: string, opts?: Record<string, unknown>) => {
  if (!opts) return key;
  return `${key}:${JSON.stringify(opts)}`;
};
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT }),
}));

let mockSelectedClinicId = 'clinic-1';
vi.mock('../../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: mockSelectedClinicId }),
}));

let currentUser: { role: string } = { role: 'WAREHOUSE_STAFF' };
vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: currentUser }),
}));

const getAllLocations = vi.fn();
const getAllCustody = vi.fn();
const transferLocation = vi.fn();

vi.mock('../../../services/api', () => ({
  inventoryLocationService: {
    getAll: (...a: unknown[]) => getAllLocations(...a),
  },
  inventoryCustodyService: {
    getAll: (...a: unknown[]) => getAllCustody(...a),
    transferLocation: (...a: unknown[]) => transferLocation(...a),
  },
}));

/** Resolves the real fetchOptions('') so a test can assert on the OFFERED
 * option set, not just fire a hard-coded pick. */
vi.mock('../../../components/inventory/SearchableSelect', () => ({
  default: ({ onChange, ariaLabel, fetchOptions }: any) => {
    const [options, setOptions] = React.useState<{ id: string; label: string }[]>([]);
    React.useEffect(() => {
      let alive = true;
      fetchOptions('').then((opts: any) => { if (alive) setOptions(opts); });
      return () => { alive = false; };
    }, [fetchOptions]);
    return (
      <select
        aria-label={ariaLabel}
        data-testid={`select-${ariaLabel}`}
        onChange={(e) => {
          const opt = options.find((o) => o.id === e.target.value) ?? null;
          onChange(e.target.value, opt);
        }}
      >
        <option value="">--</option>
        {options.map((o) => (
          <option key={o.id} value={o.id}>{o.label}</option>
        ))}
      </select>
    );
  },
}));

import LocationTransfer from '../LocationTransfer';

function loc(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'loc-1', clinicId: 'clinic-1', name: 'Shelf A', normalizedName: 'shelf a',
    isActive: true, isDefault: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function record(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'rec-1', clinicId: 'clinic-1', itemId: 'item-1', batchId: null,
    qrCode: 'NM-1', location: 'WAREHOUSE', physicalLocationId: 'loc-1',
    custodianUserId: null, quantity: 10, isActive: true, pendingAcceptanceForUserId: null,
    lastEventAt: '2026-01-01T00:00:00.000Z',
    item: { id: 'item-1', name: 'Bonding Agent', trackingType: 'QUANTITY', unit: 'piece' },
    batch: null, custodian: null,
    ...overrides,
  };
}

const LOCATIONS = [
  loc({ id: 'loc-1', name: 'Shelf A', isActive: true }),
  loc({ id: 'loc-2', name: 'Shelf B', isActive: true }),
  loc({ id: 'loc-3', name: 'Retired Shelf', isActive: false }),
];

beforeEach(() => {
  vi.clearAllMocks();
  mockSelectedClinicId = 'clinic-1';
  currentUser = { role: 'WAREHOUSE_STAFF' };
  getAllLocations.mockResolvedValue({ data: LOCATIONS });
  getAllCustody.mockResolvedValue({ data: [record()] });
  transferLocation.mockResolvedValue({ data: { custodyRecordId: 'rec-1', sourceRecordId: 'rec-1', destinationRecordId: 'rec-1', fromLocationId: 'loc-1', toLocationId: 'loc-2', quantity: 10, eventId: 'evt-1', replayed: false } });
});

describe('LocationTransfer', () => {
  it('a role without inventory.transfer.create sees an access-denied state and never calls the API', async () => {
    currentUser = { role: 'PRACTITIONER' };
    render(<LocationTransfer />);
    await waitFor(() => expect(screen.getByTestId('location-transfer-access-denied')).toBeInTheDocument());
    expect(getAllLocations).not.toHaveBeenCalled();
  });

  it('WAREHOUSE_STAFF loads the location list and can pick a source', async () => {
    render(<LocationTransfer />);
    await waitFor(() => expect(getAllLocations).toHaveBeenCalledWith({ includeInactive: 'true' }));
    const sourceSelect = await screen.findByTestId('select-inventory:locationTransfer.sourceLabel');
    // Source picker offers ALL locations, including the inactive one (out-of-inactive evacuation).
    await waitFor(() => expect(sourceSelect.querySelectorAll('option').length).toBe(4)); // placeholder + 3
    expect(sourceSelect.textContent).toContain('Retired Shelf inventory:locationTransfer.inactiveSuffix');
  });

  it('selecting a source location fetches its own parcels via physicalLocationId', async () => {
    render(<LocationTransfer />);
    const sourceSelect = await screen.findByTestId('select-inventory:locationTransfer.sourceLabel');
    await waitFor(() => expect(sourceSelect.querySelectorAll('option').length).toBeGreaterThan(1));
    fireEvent.change(sourceSelect, { target: { value: 'loc-1' } });
    await waitFor(() =>
      expect(getAllCustody).toHaveBeenCalledWith({ physicalLocationId: 'loc-1', location: 'WAREHOUSE', isActive: 'true' }),
    );
    await waitFor(() => expect(screen.getByText(/Bonding Agent/)).toBeInTheDocument());
  });

  it('an empty source location shows the explanatory empty state, not a silent gap', async () => {
    getAllCustody.mockResolvedValue({ data: [] });
    render(<LocationTransfer />);
    const sourceSelect = await screen.findByTestId('select-inventory:locationTransfer.sourceLabel');
    await waitFor(() => expect(sourceSelect.querySelectorAll('option').length).toBeGreaterThan(1));
    fireEvent.change(sourceSelect, { target: { value: 'loc-1' } });
    await waitFor(() => expect(screen.getByText('inventory:locationTransfer.emptyParcels')).toBeInTheDocument());
    expect(screen.getByText('inventory:locationTransfer.emptyParcelsHint')).toBeInTheDocument();
  });

  it('the destination picker excludes the chosen source AND every inactive location', async () => {
    render(<LocationTransfer />);
    const sourceSelect = await screen.findByTestId('select-inventory:locationTransfer.sourceLabel');
    await waitFor(() => expect(sourceSelect.querySelectorAll('option').length).toBeGreaterThan(1));
    fireEvent.change(sourceSelect, { target: { value: 'loc-1' } });
    await waitFor(() => expect(screen.getByText(/Bonding Agent/)).toBeInTheDocument());

    const radio = screen.getByRole('radio');
    fireEvent.click(radio);

    const destSelect = await screen.findByTestId('select-inventory:locationTransfer.destinationLabel');
    await waitFor(() => {
      const labels = Array.from(destSelect.querySelectorAll('option')).map((o) => o.textContent);
      // Neither the source (loc-1/Shelf A) nor the inactive location appears.
      expect(labels).not.toContain('Shelf A');
      expect(labels.some((l) => l?.includes('Retired Shelf'))).toBe(false);
      expect(labels).toContain('Shelf B');
    });
  });

  it('submitting a full transfer calls transferLocation with the expected payload and shows the success summary', async () => {
    render(<LocationTransfer />);
    const sourceSelect = await screen.findByTestId('select-inventory:locationTransfer.sourceLabel');
    await waitFor(() => expect(sourceSelect.querySelectorAll('option').length).toBeGreaterThan(1));
    fireEvent.change(sourceSelect, { target: { value: 'loc-1' } });
    await waitFor(() => expect(screen.getByText(/Bonding Agent/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('radio'));

    const destSelect = await screen.findByTestId('select-inventory:locationTransfer.destinationLabel');
    await waitFor(() => expect(destSelect.querySelectorAll('option').length).toBeGreaterThan(1));
    fireEvent.change(destSelect, { target: { value: 'loc-2' } });

    const confirmBtn = screen.getByText('inventory:locationTransfer.confirm');
    await waitFor(() => expect(confirmBtn).not.toBeDisabled());
    fireEvent.click(confirmBtn);

    await waitFor(() =>
      expect(transferLocation).toHaveBeenCalledWith(
        expect.objectContaining({
          custodyRecordId: 'rec-1',
          fromLocationId: 'loc-1',
          toLocationId: 'loc-2',
          quantity: undefined, // a full move (record.quantity === 10, not splittable in this fixture) sends no explicit quantity
        }),
      ),
    );
    await waitFor(() => expect(screen.getByText(/inventory:locationTransfer\.success\.summary/)).toBeInTheDocument());
  });

  it('a typed backend error (e.g. LOCATION_TRANSFER_SOURCE_MISMATCH) renders the mapped message, not a generic one', async () => {
    transferLocation.mockRejectedValue({ response: { data: { code: 'LOCATION_TRANSFER_SOURCE_MISMATCH' } } });
    render(<LocationTransfer />);
    const sourceSelect = await screen.findByTestId('select-inventory:locationTransfer.sourceLabel');
    await waitFor(() => expect(sourceSelect.querySelectorAll('option').length).toBeGreaterThan(1));
    fireEvent.change(sourceSelect, { target: { value: 'loc-1' } });
    await waitFor(() => expect(screen.getByText(/Bonding Agent/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('radio'));
    const destSelect = await screen.findByTestId('select-inventory:locationTransfer.destinationLabel');
    await waitFor(() => expect(destSelect.querySelectorAll('option').length).toBeGreaterThan(1));
    fireEvent.change(destSelect, { target: { value: 'loc-2' } });
    const confirmBtn = screen.getByText('inventory:locationTransfer.confirm');
    await waitFor(() => expect(confirmBtn).not.toBeDisabled());
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(screen.getByText('inventory:custody.errors.locationTransferSourceMismatch')).toBeInTheDocument());
  });

  it('re-fetches the location list from scratch when the selected clinic changes (stale-response guard)', async () => {
    const { rerender } = render(<LocationTransfer />);
    await waitFor(() => expect(getAllLocations).toHaveBeenCalledTimes(1));
    mockSelectedClinicId = 'clinic-2';
    rerender(<LocationTransfer />);
    await waitFor(() => expect(getAllLocations).toHaveBeenCalledTimes(2));
  });
});
