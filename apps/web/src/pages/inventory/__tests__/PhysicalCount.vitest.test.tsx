/**
 * PhysicalCount.vitest.test.tsx — EPIC-05-INV-CYCLE-001.
 *
 * Mocks at the services/api module boundary (per
 * reference_frontend_test_mocks_break_on_new_transitive_imports), following
 * the pattern of WarehouseLocations.vitest.test.tsx: listing, RBAC-gated
 * start-count visibility, the requestEpochRef-guarded clinic-switch fetch
 * discard, and start-form validation/error mapping.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';

const mockT = (key: string, opts?: Record<string, unknown>) => (opts ? `${key}${JSON.stringify(opts)}` : key);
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
  inventoryCountService: {
    getSessions: vi.fn(),
    createSession: vi.fn(),
  },
  inventoryLocationService: {
    getAll: vi.fn(),
  },
}));

import { inventoryCountService, inventoryLocationService } from '../../../services/api';
import PhysicalCount from '../PhysicalCount';

vi.mock('../../../context/ClinicPreferencesContext', async () => (await import('../../../test/clinicPreferencesMock')).clinicPreferencesContextMock());

const countSvc = inventoryCountService as unknown as Record<string, ReturnType<typeof vi.fn>>;
const locationSvc = inventoryLocationService as unknown as Record<string, ReturnType<typeof vi.fn>>;

function session(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'sess-1',
    clinicId: 'clinic-1',
    status: 'open',
    scopeType: 'CLINIC',
    locationId: null,
    category: null,
    reconciliationReason: null,
    startedById: 'user-1',
    submittedAt: null,
    approvedAt: null,
    approvedById: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    startedBy: { id: 'user-1', firstName: 'Test', lastName: 'Staff' },
    varianceSummary: { variantLines: 0, totalLines: 0 },
    ...overrides,
  };
}

function renderPage() {
  return render(
    <MemoryRouter>
      <PhysicalCount />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSelectedClinicId = 'clinic-1';
  currentUser = { role: 'OWNER' };
  countSvc.getSessions.mockResolvedValue({ data: [session()] });
  countSvc.createSession.mockResolvedValue({ data: session({ id: 'sess-new' }) });
  locationSvc.getAll.mockResolvedValue({ data: [] });
});

describe('PhysicalCount', () => {
  it('lists existing count sessions with a status badge and an open link', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId('physical-count-row-sess-1')).toBeInTheDocument());
    expect(screen.getByTestId('physical-count-open-sess-1')).toBeInTheDocument();
  });

  it('a role holding inventory.count (WAREHOUSE_STAFF) sees the Start Count button', async () => {
    currentUser = { role: 'WAREHOUSE_STAFF' };
    renderPage();
    await waitFor(() => expect(screen.getByTestId('physical-count-row-sess-1')).toBeInTheDocument());
    expect(screen.getByTestId('physical-count-start-toggle')).toBeInTheDocument();
  });

  it('ASSISTANT (does not hold inventory.count) never sees the Start Count button — preserved RBAC contract', async () => {
    currentUser = { role: 'ASSISTANT' };
    renderPage();
    await waitFor(() => expect(screen.getByTestId('physical-count-row-sess-1')).toBeInTheDocument());
    expect(screen.queryByTestId('physical-count-start-toggle')).toBeNull();
  });

  it('PRACTITIONER (does not hold inventory.count) never sees the Start Count button', async () => {
    currentUser = { role: 'PRACTITIONER' };
    renderPage();
    await waitFor(() => expect(screen.getByTestId('physical-count-row-sess-1')).toBeInTheDocument());
    expect(screen.queryByTestId('physical-count-start-toggle')).toBeNull();
  });

  it('opening the start form and submitting a CLINIC-scoped count posts the expected payload', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId('physical-count-row-sess-1')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('physical-count-start-toggle'));
    await waitFor(() => expect(screen.getByTestId('physical-count-start-form')).toBeInTheDocument());
    // The non-goal reminder — opening a count never mutates stock — is
    // always visible on the start form.
    expect(screen.getByTestId('physical-count-start-notice')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('physical-count-start-submit'));

    await waitFor(() =>
      expect(countSvc.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ scopeType: 'CLINIC', locationId: null }),
      ),
    );
  });

  it('a LOCATION-scoped start without picking a location is refused client-side and never calls the API', async () => {
    locationSvc.getAll.mockResolvedValue({ data: [{ id: 'loc-1', name: 'Main Shelf', isActive: true }] });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('physical-count-row-sess-1')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('physical-count-start-toggle'));
    await waitFor(() => expect(screen.getByTestId('physical-count-start-form')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('physical-count-scope-location'));
    // Location-scope precision warning must be shown once LOCATION is picked.
    expect(screen.getByTestId('physical-count-location-warning')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('physical-count-start-submit'));

    await waitFor(() =>
      expect(screen.getByTestId('physical-count-message')).toHaveTextContent(
        'inventory:physicalCount.startForm.errors.locationRequired',
      ),
    );
    expect(countSvc.createSession).not.toHaveBeenCalled();
  });

  it('an inactive-location 409 from the backend is mapped to the specific error message', async () => {
    locationSvc.getAll.mockResolvedValue({ data: [{ id: 'loc-1', name: 'Main Shelf', isActive: true }] });
    countSvc.createSession.mockRejectedValueOnce({ response: { data: { code: 'INVENTORY_COUNT_LOCATION_INACTIVE' } } });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('physical-count-row-sess-1')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('physical-count-start-toggle'));
    await waitFor(() => expect(screen.getByTestId('physical-count-start-form')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('physical-count-scope-location'));
    fireEvent.change(screen.getByTestId('physical-count-location-select'), { target: { value: 'loc-1' } });
    fireEvent.click(screen.getByTestId('physical-count-start-submit'));

    await waitFor(() =>
      expect(screen.getByTestId('physical-count-message')).toHaveTextContent(
        'inventory:physicalCount.startForm.errors.locationInactive',
      ),
    );
  });

  it('clinic switch discards a stale response from the previous clinic (requestEpochRef guard)', async () => {
    let resolveClinicA: ((v: unknown) => void) | undefined;
    countSvc.getSessions
      .mockImplementationOnce(() => new Promise((res) => { resolveClinicA = res; }))
      .mockResolvedValueOnce({ data: [session({ id: 'sess-b' })] });

    const { rerender } = render(
      <MemoryRouter>
        <PhysicalCount />
      </MemoryRouter>,
    );

    // Clinic A's fetch is still pending when the operator switches to B.
    mockSelectedClinicId = 'clinic-2';
    rerender(
      <MemoryRouter>
        <PhysicalCount />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByTestId('physical-count-row-sess-b')).toBeInTheDocument());

    // The stale clinic-A response finally arrives — it must never clobber
    // clinic B's already-rendered rows.
    resolveClinicA?.({ data: [session({ id: 'sess-1' })] });
    await waitFor(() => expect(screen.getByTestId('physical-count-row-sess-b')).toBeInTheDocument());
    expect(screen.queryByTestId('physical-count-row-sess-1')).toBeNull();
  });
});
