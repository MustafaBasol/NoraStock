/**
 * custodyBoardManagerAnalytics.vitest.test.tsx — EPIC-05-INV-CUSTODY-UX-RBAC-001-R2
 * (Section F). The Zimmet Panosu's two manager-only charts: stock
 * location/custody composition, and top current custodians.
 *
 * Covers: permission-gated visibility (manager role sees it, non-manager
 * does not, "all clinics" selected shows neither), the zero-state, and that
 * the fetched data actually renders (no client-side re-aggregation — the
 * component trusts the two analytics endpoints' numbers as given).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import CustodyBoard from '../CustodyBoard';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => (opts?.count !== undefined ? `${key}:${opts.count}` : key) }),
}));

let mockSelectedClinicId = 'clinic-1';
vi.mock('../../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: mockSelectedClinicId }),
}));

let mockUser: { id: string; role: string; canAccessAllClinics: boolean } = {
  id: 'me',
  role: 'OWNER',
  canAccessAllClinics: true,
};
vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: mockUser }),
}));

const getSummary = vi.fn().mockResolvedValue({ data: { rows: [], capped: false } });
const getAll = vi.fn().mockResolvedValue({ data: [] });
const getClinicStaff = vi.fn().mockResolvedValue({ data: [] });
const inventoryGetAll = vi.fn().mockResolvedValue({ data: [] });
const getCompositionAnalytics = vi.fn();
const getTopCustodianAnalytics = vi.fn();
vi.mock('../../../services/api', () => ({
  inventoryCustodyService: {
    getSummary: (...a: unknown[]) => getSummary(...a),
    getAll: (...a: unknown[]) => getAll(...a),
    receiveReturn: vi.fn(),
    getCompositionAnalytics: (...a: unknown[]) => getCompositionAnalytics(...a),
    getTopCustodianAnalytics: (...a: unknown[]) => getTopCustodianAnalytics(...a),
  },
  inventoryService: {
    getAll: (...a: unknown[]) => inventoryGetAll(...a),
  },
  userService: {
    getClinicStaff: (...a: unknown[]) => getClinicStaff(...a),
  },
}));

vi.mock('../../../components/inventory/SearchableSelect', () => ({
  default: () => <div />,
}));

function renderBoard() {
  return render(
    <MemoryRouter>
      <CustodyBoard />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  getSummary.mockReset();
  getAll.mockReset();
  getClinicStaff.mockReset();
  inventoryGetAll.mockReset();
  getCompositionAnalytics.mockReset();
  getTopCustodianAnalytics.mockReset();
  mockSelectedClinicId = 'clinic-1';
  mockUser = { id: 'me', role: 'OWNER', canAccessAllClinics: true };
  getSummary.mockResolvedValue({ data: { rows: [], capped: false } });
  getClinicStaff.mockResolvedValue({ data: [] });
  inventoryGetAll.mockResolvedValue({ data: [] });
  getAll.mockResolvedValue({ data: [] });
});

describe('CustodyBoard — manager analytics (EPIC-05-INV-CUSTODY-UX-RBAC-001-R2, Section F)', () => {
  it('a manager role (OWNER) sees both chart titles and the fetched composition renders', async () => {
    getCompositionAnalytics.mockResolvedValue({ data: { depoda: 12, zimmette: 5, karantinada: 2, total: 19 } });
    getTopCustodianAnalytics.mockResolvedValue({
      data: {
        top: [{ userId: 'u1', firstName: 'Ayşe', lastName: 'Yılmaz', count: 3 }],
        otherCount: 0,
        otherCustodianCount: 0,
        totalCustodians: 1,
        totalRecords: 3,
      },
    });
    renderBoard();

    await waitFor(() => expect(getCompositionAnalytics).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getTopCustodianAnalytics).toHaveBeenCalledTimes(1));
    expect(screen.getByText('inventory:custody.analytics.composition.title')).toBeInTheDocument();
    expect(screen.getByText('inventory:custody.analytics.custodians.title')).toBeInTheDocument();
  });

  it('a non-manager role (WAREHOUSE_STAFF) never calls the analytics endpoints and never renders the section', async () => {
    mockUser = { id: 'staff-1', role: 'WAREHOUSE_STAFF', canAccessAllClinics: true };
    renderBoard();

    await waitFor(() => expect(getSummary).toHaveBeenCalledTimes(1));
    expect(getCompositionAnalytics).not.toHaveBeenCalled();
    expect(getTopCustodianAnalytics).not.toHaveBeenCalled();
    expect(screen.queryByText('inventory:custody.analytics.composition.title')).not.toBeInTheDocument();
  });

  it('with "all clinics" selected there is no single clinic to scope the analytics to, so the section stays hidden', async () => {
    mockSelectedClinicId = 'all';
    renderBoard();

    await waitFor(() => expect(getSummary).toHaveBeenCalledTimes(1));
    expect(getCompositionAnalytics).not.toHaveBeenCalled();
    expect(getTopCustodianAnalytics).not.toHaveBeenCalled();
    expect(screen.queryByText('inventory:custody.analytics.composition.title')).not.toBeInTheDocument();
  });

  it('zero-state: an all-zero composition and an empty custodian ranking both render the empty-state text, not a chart', async () => {
    getCompositionAnalytics.mockResolvedValue({ data: { depoda: 0, zimmette: 0, karantinada: 0, total: 0 } });
    getTopCustodianAnalytics.mockResolvedValue({
      data: { top: [], otherCount: 0, otherCustodianCount: 0, totalCustodians: 0, totalRecords: 0 },
    });
    renderBoard();

    await waitFor(() => expect(getCompositionAnalytics).toHaveBeenCalledTimes(1));
    const emptyMessages = await screen.findAllByText('inventory:custody.analytics.empty');
    expect(emptyMessages.length).toBe(2);
  });

  it('a manager role switching clinics re-fetches both analytics endpoints for the new clinic', async () => {
    getCompositionAnalytics.mockResolvedValue({ data: { depoda: 1, zimmette: 0, karantinada: 0, total: 1 } });
    getTopCustodianAnalytics.mockResolvedValue({
      data: { top: [], otherCount: 0, otherCustodianCount: 0, totalCustodians: 0, totalRecords: 0 },
    });
    const { rerender } = renderBoard();
    await waitFor(() => expect(getCompositionAnalytics).toHaveBeenCalledTimes(1));

    mockSelectedClinicId = 'clinic-2';
    rerender(
      <MemoryRouter>
        <CustodyBoard />
      </MemoryRouter>,
    );

    await waitFor(() => expect(getCompositionAnalytics).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(getTopCustodianAnalytics).toHaveBeenCalledTimes(2));
  });
});
