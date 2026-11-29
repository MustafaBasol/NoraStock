/**
 * proDashboardClinicRefresh.vitest.test.tsx — EPIC-05-UX-MOBILE-CLINIC-001-R2
 * Part B.
 *
 * Production report: switching the selected clinic via the global
 * ClinicSwitcher (reachable everywhere since R1) did not refresh the Pro
 * dashboard — it kept showing the previous clinic's KPIs until a full
 * browser refresh. Root cause (confirmed from source): ProDashboard's `load`
 * useCallback depended only on `[t]`, so `useEffect(() => { load(); },
 * [load])` never re-ran when `selectedClinicId` changed — even though
 * services/api.ts's axios interceptor already scopes every request to the
 * currently selected clinic. This suite pins the fix (selectedClinicId added
 * to `load`'s deps, plus a request-epoch guard against a late/superseded
 * response) end to end against the real rendered dashboard.
 *
 * Follows the mocking pattern of the sibling
 * proDashboardQuickActionRouting.vitest.test.tsx, but with a MUTABLE
 * `mockSelectedClinicId` + RTL `rerender()` (see
 * reference_gs1_r5_clinic_scoped_mock_hook_pattern) to simulate the global
 * ClinicSwitcher changing context while the dashboard stays mounted.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import ProDashboard from '../ProDashboard';

const mockT = (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT }),
}));

vi.mock('../../../context/ClinicPreferencesContext', () => ({
  useClinicPreferences: () => ({
    formatCurrency: (amount: number) => `TRY ${amount}`,
    formatDate: (d: string) => String(d),
  }),
}));

let mockSelectedClinicId = 'clinic-1';
vi.mock('../../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: mockSelectedClinicId, availableClinics: [] }),
}));

let currentUser: { role: string } = { role: 'OWNER' };
vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: currentUser }),
}));

const getDashboard = vi.fn();
const getProfitability = vi.fn();
const getUnits = vi.fn();
vi.mock('../../../services/api', () => ({
  inventoryDashboardService: { get: (...a: unknown[]) => getDashboard(...a) },
  treatmentCostingService: { getProfitability: (...a: unknown[]) => getProfitability(...a) },
  inventoryUnitService: { getAll: (...a: unknown[]) => getUnits(...a) },
  inventoryService: { create: vi.fn(), getAll: vi.fn().mockResolvedValue({ data: [] }), getById: vi.fn() },
  supplierService: { create: vi.fn(), getAll: vi.fn().mockResolvedValue({ data: [] }), getById: vi.fn() },
  purchaseInvoiceService: { create: vi.fn(), getLastPrices: vi.fn().mockResolvedValue({ data: { prices: [] } }) },
}));

/** `criticalStockItemCount` is deliberately the only varying figure, so a distinct value per clinic is an unambiguous probe. */
function dashboardPayload(criticalCount: number) {
  return {
    generatedAt: '2026-08-31T00:00:00.000Z',
    windowMonths: 6,
    kpis: {
      totalInventoryValue: 1000,
      criticalStockItemCount: criticalCount,
      expiringLotsWithin60Days: 2,
      openSupplierPayable: 500,
      consumptionCostThisMonth: 250,
      activeCustodyCount: 3,
    },
    charts: { consumptionTrend: [], topConsumedItems: [], supplierPurchasing: [] },
    actionCenter: {
      criticalStockItemCount: criticalCount,
      expiringLotsWithin60Days: 2,
      recalledOrQuarantinedCount: 0,
      pendingPurchaseInvoicesCount: 1,
      activeCustodyCount: 3,
    },
  };
}

function renderDashboard() {
  return render(
    <MemoryRouter initialEntries={['/inventory/pro']}>
      <ProDashboard />
    </MemoryRouter>,
  );
}

/** Re-renders the SAME mounted tree so ProDashboard re-invokes useClinic() and observes the new mockSelectedClinicId. */
function rerenderDashboard(rerender: (ui: React.ReactElement) => void) {
  rerender(
    <MemoryRouter initialEntries={['/inventory/pro']}>
      <ProDashboard />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSelectedClinicId = 'clinic-1';
  currentUser = { role: 'OWNER' };
  getProfitability.mockResolvedValue({ data: { services: [], totals: {} } });
  getUnits.mockResolvedValue({ data: [] });
});

describe('ProDashboard — live refresh on clinic switch (EPIC-05-UX-MOBILE-CLINIC-001-R2 Part B)', () => {
  it('B1/B2. clinic A renders A\'s KPI, and switching to B triggers a fresh fetch that replaces it with B\'s KPI — no browser reload', async () => {
    getDashboard.mockResolvedValueOnce({ data: dashboardPayload(4) });
    const { rerender } = renderDashboard();
    await waitFor(() => expect(screen.getAllByText('4').length).toBeGreaterThan(0));

    getDashboard.mockResolvedValueOnce({ data: dashboardPayload(99) });
    mockSelectedClinicId = 'clinic-2';
    rerenderDashboard(rerender);

    await waitFor(() => expect(getDashboard).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getAllByText('99').length).toBeGreaterThan(0));
    // B4: clinic A's figure must not remain displayed as though it were current.
    expect(screen.queryAllByText('4').length).toBe(0);
  });

  it('B3. a LATE response from the clinic just switched away from can never overwrite the current clinic\'s KPIs', async () => {
    let resolveClinicA: ((v: unknown) => void) | undefined;
    getDashboard
      .mockImplementationOnce(() => new Promise((res) => { resolveClinicA = res; }))
      .mockResolvedValueOnce({ data: dashboardPayload(99) });

    const { rerender } = renderDashboard();
    // Clinic A's fetch is still pending when the operator switches to B.
    mockSelectedClinicId = 'clinic-2';
    rerenderDashboard(rerender);
    await waitFor(() => expect(screen.getAllByText('99').length).toBeGreaterThan(0));

    // The stale clinic-A response finally arrives. Without the request-epoch
    // guard this would silently replace clinic B's KPI with clinic A's.
    resolveClinicA?.({ data: dashboardPayload(4) });
    await waitFor(() => expect(screen.getAllByText('99').length).toBeGreaterThan(0));
    expect(screen.queryAllByText('4').length).toBe(0);
  });

  it('B7. B -> A switch works repeatedly, with no stuck stale state after the first switch', async () => {
    getDashboard.mockResolvedValueOnce({ data: dashboardPayload(4) });
    const { rerender } = renderDashboard();
    await waitFor(() => expect(screen.getAllByText('4').length).toBeGreaterThan(0));

    getDashboard.mockResolvedValueOnce({ data: dashboardPayload(99) });
    mockSelectedClinicId = 'clinic-2';
    rerenderDashboard(rerender);
    await waitFor(() => expect(screen.getAllByText('99').length).toBeGreaterThan(0));

    getDashboard.mockResolvedValueOnce({ data: dashboardPayload(4) });
    mockSelectedClinicId = 'clinic-1';
    rerenderDashboard(rerender);
    await waitFor(() => expect(screen.getAllByText('4').length).toBeGreaterThan(0));
    expect(getDashboard).toHaveBeenCalledTimes(3);
  });

  it('B9. a re-render with the SAME clinic selected does not trigger another fetch (no request storm)', async () => {
    getDashboard.mockResolvedValue({ data: dashboardPayload(4) });
    const { rerender } = renderDashboard();
    await waitFor(() => expect(getDashboard).toHaveBeenCalledTimes(1));

    rerenderDashboard(rerender);
    await waitFor(() => expect(screen.getAllByText('4').length).toBeGreaterThan(0));
    expect(getDashboard).toHaveBeenCalledTimes(1);
  });
});

describe('ProDashboard — profitability request follows canViewInventoryCostReports (RBAC-UX-01)', () => {
  it.each(['OWNER', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'FINANCE'])('%s: requests the profitability report', async (role) => {
    currentUser = { role };
    getDashboard.mockResolvedValue({ data: dashboardPayload(4) });
    renderDashboard();
    await waitFor(() => expect(getProfitability).toHaveBeenCalledTimes(1));
  });

  it.each(['PRACTITIONER', 'WAREHOUSE_STAFF', 'FRONT_DESK', 'ASSISTANT'])('%s: never requests it and keeps the locked card', async (role) => {
    currentUser = { role };
    getDashboard.mockResolvedValue({ data: dashboardPayload(4) });
    renderDashboard();
    await waitFor(() => expect(screen.getAllByText('4').length).toBeGreaterThan(0));
    expect(getProfitability).not.toHaveBeenCalled();
  });
});

