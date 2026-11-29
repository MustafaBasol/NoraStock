/**
 * custodyBoardClinicRefresh.vitest.test.tsx — EPIC-05-UX-MOBILE-CLINIC-001-R2
 * Part B.
 *
 * Same production defect as proDashboardClinicRefresh.vitest.test.tsx, on a
 * second EPIC-05 page: CustodyBoard's `load` did not depend on
 * `selectedClinicId`, so the summary kept showing the previous clinic's
 * custody picture after a switch via the global ClinicSwitcher. This suite
 * also pins a second, page-specific fix: the custodian/item filters are
 * chosen from THIS clinic's own staff/item picker, so a raw id (and its
 * displayed label) selected under clinic A must be cleared on a clinic
 * switch — not just silently re-filtered against clinic B's freshly loaded
 * list.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import CustodyBoard from '../CustodyBoard';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

let mockSelectedClinicId = 'clinic-1';
vi.mock('../../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: mockSelectedClinicId }),
}));

const mockUser = { id: 'me', role: 'OWNER', canAccessAllClinics: true };
vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: mockUser }),
}));

const getSummary = vi.fn();
const getAll = vi.fn().mockResolvedValue({ data: [] });
const getClinicStaff = vi.fn().mockResolvedValue({ data: [] });
const inventoryGetAll = vi.fn().mockResolvedValue({ data: [] });
// EPIC-05-INV-CUSTODY-UX-RBAC-001-R2 (Section F) — the mocked OWNER user
// below holds `inventory.product.manage`, so CustodyBoard's manager-analytics
// effect fires on every render this suite drives. These two must exist on
// the mock or that effect throws synchronously (undefined is not a
// function) before the clinic-switch behavior under test ever runs.
const getCompositionAnalytics = vi.fn().mockResolvedValue({ data: { depoda: 0, zimmette: 0, karantinada: 0, total: 0 } });
const getTopCustodianAnalytics = vi.fn().mockResolvedValue({
  data: { top: [], otherCount: 0, otherCustodianCount: 0, totalCustodians: 0, totalRecords: 0 },
});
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

/** A one-click stub: exposes the selected label so a test can see it clear, and fires onChange with a fixed id/label pair. */
vi.mock('../../../components/inventory/SearchableSelect', () => ({
  default: ({ onChange, ariaLabel, selectedLabel }: { onChange: (id: string, opt: { id: string; label: string } | null) => void; ariaLabel?: string; selectedLabel?: string }) => (
    <div>
      <span data-testid={`mock-select-label-${ariaLabel}`}>{selectedLabel}</span>
      <button data-testid={`mock-select-${ariaLabel}`} onClick={() => onChange('staff-1', { id: 'staff-1', label: 'Staff One' })}>
        pick
      </button>
    </div>
  ),
}));

function summaryRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    groupKey: 'g1',
    itemName: 'Clinic A Item',
    trackingType: 'QUANTITY',
    lotNo: null,
    serialNo: null,
    recordCount: 1,
    totalActiveQuantity: 5,
    warehouseQuantity: 5,
    assignedQuantity: 0,
    inTransitQuantity: 0,
    returnPendingQuantity: 0,
    custodians: [],
    ...overrides,
  };
}

function renderBoard() {
  return render(
    <MemoryRouter>
      <CustodyBoard />
    </MemoryRouter>,
  );
}

/** Re-renders the SAME mounted tree so CustodyBoard re-invokes useClinic() and observes the new mockSelectedClinicId. */
function rerenderBoard(rerender: (ui: React.ReactElement) => void) {
  rerender(
    <MemoryRouter>
      <CustodyBoard />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  // `mockReset` (not `clearAllMocks`) so a `mockResolvedValueOnce` queued by
  // a failing/aborted test in a falsification run never leaks into the next
  // test's queue.
  getSummary.mockReset();
  getAll.mockReset();
  getClinicStaff.mockReset();
  inventoryGetAll.mockReset();
  getCompositionAnalytics.mockReset();
  getTopCustodianAnalytics.mockReset();
  mockSelectedClinicId = 'clinic-1';
  getClinicStaff.mockResolvedValue({ data: [] });
  inventoryGetAll.mockResolvedValue({ data: [] });
  getAll.mockResolvedValue({ data: [] });
  getCompositionAnalytics.mockResolvedValue({ data: { depoda: 0, zimmette: 0, karantinada: 0, total: 0 } });
  getTopCustodianAnalytics.mockResolvedValue({
    data: { top: [], otherCount: 0, otherCustodianCount: 0, totalCustodians: 0, totalRecords: 0 },
  });
});

describe('CustodyBoard — live refresh on clinic switch (EPIC-05-UX-MOBILE-CLINIC-001-R2 Part B)', () => {
  it('B1/B2/B4. clinic A renders A\'s summary, and switching to B replaces it with B\'s — A never lingers', async () => {
    getSummary.mockResolvedValueOnce({ data: { rows: [summaryRow({ itemName: 'Clinic A Item' })], capped: false } });
    const { rerender } = renderBoard();
    await waitFor(() => expect(screen.getByText('Clinic A Item')).toBeInTheDocument());

    getSummary.mockResolvedValueOnce({ data: { rows: [summaryRow({ groupKey: 'g2', itemName: 'Clinic B Item' })], capped: false } });
    mockSelectedClinicId = 'clinic-2';
    rerenderBoard(rerender);

    await waitFor(() => expect(getSummary).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByText('Clinic B Item')).toBeInTheDocument());
    expect(screen.queryByText('Clinic A Item')).not.toBeInTheDocument();
  });

  it('B3. a LATE response from the clinic just switched away from can never overwrite the current clinic\'s summary', async () => {
    let resolveClinicA: ((v: unknown) => void) | undefined;
    getSummary
      .mockImplementationOnce(() => new Promise((res) => { resolveClinicA = res; }))
      .mockResolvedValueOnce({ data: { rows: [summaryRow({ groupKey: 'g2', itemName: 'Clinic B Item' })], capped: false } });

    const { rerender } = renderBoard();
    mockSelectedClinicId = 'clinic-2';
    rerenderBoard(rerender);
    await waitFor(() => expect(screen.getByText('Clinic B Item')).toBeInTheDocument());

    resolveClinicA?.({ data: { rows: [summaryRow({ itemName: 'Clinic A Item' })], capped: false } });
    await waitFor(() => expect(screen.getByText('Clinic B Item')).toBeInTheDocument());
    expect(screen.queryByText('Clinic A Item')).not.toBeInTheDocument();
  });

  it('B6/B10. a custodian filter chosen under clinic A (id AND its displayed label) is cleared on a clinic switch', async () => {
    getSummary.mockResolvedValue({ data: { rows: [], capped: false } });
    const { rerender } = renderBoard();
    await waitFor(() => expect(getSummary).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId('mock-select-inventory:custody.filters.custodianSearch'));
    await waitFor(() => expect(getSummary).toHaveBeenCalledTimes(2));
    expect(getSummary).toHaveBeenLastCalledWith(expect.objectContaining({ custodianUserId: 'staff-1' }));
    expect(screen.getByTestId('mock-select-label-inventory:custody.filters.custodianSearch').textContent).toBe('Staff One');

    mockSelectedClinicId = 'clinic-2';
    rerenderBoard(rerender);

    // The reset resolves over a render or two (setCustodianId('') itself
    // triggers another `load`), so assert on the SETTLED state rather than
    // an exact call count: every call made for clinic-2 — including the
    // very FIRST one issued right after the switch — must never carry
    // clinic A's staff id.
    await waitFor(() => expect(getSummary.mock.calls.length).toBeGreaterThan(2));
    for (const call of getSummary.mock.calls.slice(2)) {
      expect(call[0]).not.toEqual(expect.objectContaining({ custodianUserId: 'staff-1' }));
    }
    await waitFor(() =>
      expect(screen.getByTestId('mock-select-label-inventory:custody.filters.custodianSearch').textContent).toBe(''),
    );
    // The label settling clean also means the LAST request reflects it.
    expect(getSummary).toHaveBeenLastCalledWith(expect.not.objectContaining({ custodianUserId: 'staff-1' }));
  });

  it('B7. B -> A switch works repeatedly, with no stuck stale state after the first switch', async () => {
    getSummary.mockResolvedValueOnce({ data: { rows: [summaryRow({ itemName: 'Clinic A Item' })], capped: false } });
    const { rerender } = renderBoard();
    await waitFor(() => expect(screen.getByText('Clinic A Item')).toBeInTheDocument());

    getSummary.mockResolvedValueOnce({ data: { rows: [summaryRow({ groupKey: 'g2', itemName: 'Clinic B Item' })], capped: false } });
    mockSelectedClinicId = 'clinic-2';
    rerenderBoard(rerender);
    await waitFor(() => expect(screen.getByText('Clinic B Item')).toBeInTheDocument());

    getSummary.mockResolvedValueOnce({ data: { rows: [summaryRow({ itemName: 'Clinic A Item' })], capped: false } });
    mockSelectedClinicId = 'clinic-1';
    rerenderBoard(rerender);
    await waitFor(() => expect(screen.getByText('Clinic A Item')).toBeInTheDocument());
    expect(getSummary).toHaveBeenCalledTimes(3);
  });
});
