/**
 * proDashboardQuickActionRouting.vitest.test.tsx — EPIC-05-UX-CONV-002.
 *
 * The BEHAVIOURAL half of the quick-action routing fix. Its sibling suite
 * (pages/__tests__/inventoryProDashboardQuickActions.test.ts) pins the action
 * TABLE and the component's source; this one renders the real dashboard and
 * clicks the real buttons, because the defect being fixed was a runtime one:
 *
 *   "Some top quick-action buttons open a modal AND navigate to another page
 *    at the same time."
 *
 * Three properties are asserted by observation rather than by reading source:
 *
 *   1. A MODAL ACTION DOES NOT NAVIGATE. Clicking it opens the dialog and
 *      leaves the router's location byte-identical — same pathname, same
 *      query string.
 *   2. CLOSING THE DIALOG LEAVES THE OPERATOR ON THE OVERVIEW. The old
 *      behaviour dropped them on the stock list or the supplier directory.
 *   3. A NAVIGATION ACTION STILL NAVIGATES. The fix must not have turned a
 *      genuine page workflow into a dead button.
 *
 * Plus the KPI drill-downs, which are the other half of "make the cards
 * operational": a card with a real value links to its filtered list, and a
 * card whose value the permission matrix withheld does not link at all.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import React from 'react';
import ProDashboard from '../ProDashboard';

// `t` must be a STABLE reference across renders: ProDashboard's `load` is a
// useCallback keyed on `[t]` inside `useEffect(() => { load(); }, [load])`, so
// a fresh closure every render would refetch in an infinite loop.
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

vi.mock('../../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: 'clinic-1', availableClinics: [] }),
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

/** Renders the current location so a test can assert the route never moved. */
function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

function dashboardPayload(overrides: Record<string, unknown> = {}) {
  return {
    generatedAt: '2026-08-31T00:00:00.000Z',
    windowMonths: 6,
    kpis: {
      totalInventoryValue: 1000,
      criticalStockItemCount: 4,
      expiringLotsWithin60Days: 2,
      openSupplierPayable: 500,
      consumptionCostThisMonth: 250,
      activeCustodyCount: 3,
      ...(overrides.kpis as object ?? {}),
    },
    charts: {
      consumptionTrend: [{ month: '2026-08', quantity: 0, treatmentUseQuantity: 0, otherQuantity: 0, cost: 0 }],
      topConsumedItems: [],
      supplierPurchasing: [],
    },
    actionCenter: {
      criticalStockItemCount: 4,
      expiringLotsWithin60Days: 2,
      recalledOrQuarantinedCount: 0,
      pendingPurchaseInvoicesCount: 1,
      activeCustodyCount: 3,
    },
    ...overrides,
  };
}

function renderDashboard() {
  return render(
    <MemoryRouter initialEntries={['/inventory/pro']}>
      <LocationProbe />
      <ProDashboard />
    </MemoryRouter>,
  );
}

/** The button/link carrying a quick action's translated label key. */
function action(id: string): HTMLElement {
  return screen.getByText(`inventory:proDashboard.quickActions.${id}`).closest('a, button') as HTMLElement;
}

describe('ProDashboard quick actions — a click never both opens a dialog and navigates (EPIC-05-UX-CONV-002)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUser = { role: 'OWNER' };
    getDashboard.mockResolvedValue({ data: dashboardPayload() });
    getProfitability.mockResolvedValue({ data: { services: [], totals: {} } });
    getUnits.mockResolvedValue({ data: [] });
  });

  it('renders every modal action as a <button> with no href, and every navigation action as a link', async () => {
    renderDashboard();
    await screen.findByText('inventory:proDashboard.quickActions.newItem');

    for (const id of ['newItem', 'newPurchaseInvoice', 'newSupplier', 'importExcel']) {
      const el = action(id);
      expect(el.tagName, `${id} must be a button`).toBe('BUTTON');
      expect(el.getAttribute('href'), `${id} must have nowhere to navigate to`).toBeNull();
    }
    for (const id of ['scan', 'custodyTransfer', 'reviewCriticalStock']) {
      const el = action(id);
      expect(el.tagName, `${id} is a page workflow and must be a link`).toBe('A');
      expect(el.getAttribute('href')).toBeTruthy();
    }
  });

  it('clicking "Yeni Stok Kalemi" opens the item dialog and leaves the route untouched', async () => {
    renderDashboard();
    await screen.findByText('inventory:proDashboard.quickActions.newItem');
    expect(screen.getByTestId('location').textContent).toBe('/inventory/pro');

    fireEvent.click(action('newItem'));

    // The dialog is open...
    await screen.findByText('inventory:itemForm.createTitle');
    // ...and the router never moved. This is the exact defect: the old link
    // would have made this '/inventory?action=new-item'.
    expect(screen.getByTestId('location').textContent).toBe('/inventory/pro');
  });

  it('closing the item dialog leaves the operator on the Overview, not on the stock list', async () => {
    renderDashboard();
    await screen.findByText('inventory:proDashboard.quickActions.newItem');
    fireEvent.click(action('newItem'));
    await screen.findByText('inventory:itemForm.createTitle');

    fireEvent.click(screen.getByText('common:cancel'));

    await waitFor(() => {
      expect(screen.queryByText('inventory:itemForm.createTitle')).toBeNull();
    });
    expect(screen.getByTestId('location').textContent).toBe('/inventory/pro');
    // And the Overview is still the thing on screen.
    expect(screen.getByText('inventory:proDashboard.title')).toBeTruthy();
  });

  it('clicking "Yeni Alış Faturası" opens the multi-line invoice dialog in place', async () => {
    renderDashboard();
    await screen.findByText('inventory:proDashboard.quickActions.newPurchaseInvoice');

    fireEvent.click(action('newPurchaseInvoice'));

    await screen.findByText('inventory:purchaseInvoices.sections.lines');
    expect(screen.getByTestId('location').textContent).toBe('/inventory/pro');
  });

  it('clicking "Yeni Tedarikçi" opens the supplier dialog in place', async () => {
    renderDashboard();
    await screen.findByText('inventory:proDashboard.quickActions.newSupplier');

    fireEvent.click(action('newSupplier'));

    await screen.findByText('inventory:suppliers.createTitle');
    expect(screen.getByTestId('location').textContent).toBe('/inventory/pro');
  });

  it('the navigation actions still point at their real page workflows', async () => {
    renderDashboard();
    await screen.findByText('inventory:proDashboard.quickActions.scan');

    expect(action('scan').getAttribute('href')).toBe('/inventory/scan');
    expect(action('custodyTransfer').getAttribute('href')).toBe('/inventory/scan');
    expect(action('reviewCriticalStock').getAttribute('href')).toBe('/inventory/purchase-suggestions');
    // None of them carries the old ?action= handoff that made a link also
    // open a modal.
    for (const id of ['scan', 'custodyTransfer', 'reviewCriticalStock']) {
      expect(action(id).getAttribute('href')).not.toContain('action=');
    }
  });
});

describe('ProDashboard KPI cards drill down into the list they counted', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUser = { role: 'OWNER' };
    getProfitability.mockResolvedValue({ data: { services: [], totals: {} } });
    getUnits.mockResolvedValue({ data: [] });
  });

  /** The anchor (if any) wrapping a KPI card's label. */
  function kpiCard(key: string): HTMLElement | null {
    const label = screen.getByText(`inventory:proDashboard.kpis.${key}`);
    return label.closest('a');
  }

  it('links the critical-stock card to the stock list filtered by the SAME predicate the card counted', async () => {
    getDashboard.mockResolvedValue({ data: dashboardPayload() });
    renderDashboard();
    await screen.findByText('inventory:proDashboard.kpis.criticalStockItemCount');

    expect(kpiCard('criticalStockItemCount')?.getAttribute('href')).toBe('/inventory?stockStatus=critical');
  });

  it('links the expiring-lots card to the same 60-day window, and custody/payable to their own lists', async () => {
    getDashboard.mockResolvedValue({ data: dashboardPayload() });
    renderDashboard();
    await screen.findByText('inventory:proDashboard.kpis.expiringLotsWithin60Days');

    expect(kpiCard('expiringLotsWithin60Days')?.getAttribute('href')).toBe('/inventory/lot-alerts?expiry=60');
    expect(kpiCard('activeCustodyCount')?.getAttribute('href')).toBe('/inventory/custody');
    expect(kpiCard('openSupplierPayable')?.getAttribute('href')).toBe('/inventory/purchase-invoices?status=approved');
  });

  it('links the consumption-cost card to this month in the consumption report', async () => {
    getDashboard.mockResolvedValue({ data: dashboardPayload() });
    renderDashboard();
    await screen.findByText('inventory:proDashboard.kpis.consumptionCostThisMonth');

    const href = kpiCard('consumptionCostThisMonth')?.getAttribute('href') ?? '';
    expect(href.startsWith('/inventory/consumption-report?from=')).toBe(true);
    expect(href).toContain('&to=');
  });

  it('does NOT link a card whose figure the permission matrix withheld', async () => {
    // `null` means "this role may not see this number". A link would promise
    // a list behind a figure the role was just refused.
    getDashboard.mockResolvedValue({
      data: dashboardPayload({
        kpis: {
          totalInventoryValue: null,
          criticalStockItemCount: 4,
          expiringLotsWithin60Days: null,
          openSupplierPayable: null,
          consumptionCostThisMonth: null,
          activeCustodyCount: null,
        },
      }),
    });
    renderDashboard();
    await screen.findByText('inventory:proDashboard.kpis.expiringLotsWithin60Days');

    expect(kpiCard('expiringLotsWithin60Days')).toBeNull();
    expect(kpiCard('openSupplierPayable')).toBeNull();
    expect(kpiCard('activeCustodyCount')).toBeNull();
    expect(kpiCard('consumptionCostThisMonth')).toBeNull();
    // The one figure this role CAN see is still a working drill-down.
    expect(kpiCard('criticalStockItemCount')?.getAttribute('href')).toBe('/inventory?stockStatus=critical');
  });

  it('does NOT link total inventory value — an unfiltered link teaches the operator that KPI links do nothing', async () => {
    getDashboard.mockResolvedValue({ data: dashboardPayload() });
    renderDashboard();
    await screen.findByText('inventory:proDashboard.kpis.totalInventoryValue');

    expect(kpiCard('totalInventoryValue')).toBeNull();
  });

  it('does NOT link a card whose destination the role may not open', async () => {
    // WAREHOUSE_STAFF holds inventory.read but not procurement or cost
    // reads. Even when the backend hands it a figure, a card must not offer
    // a page its role would be refused.
    currentUser = { role: 'WAREHOUSE_STAFF' };
    getDashboard.mockResolvedValue({ data: dashboardPayload() });
    renderDashboard();
    await screen.findByText('inventory:proDashboard.kpis.openSupplierPayable');

    expect(kpiCard('openSupplierPayable')).toBeNull();
    expect(kpiCard('consumptionCostThisMonth')).toBeNull();
    // Stock and custody are within its permissions, so those still drill.
    expect(kpiCard('criticalStockItemCount')?.getAttribute('href')).toBe('/inventory?stockStatus=critical');
    expect(kpiCard('activeCustodyCount')?.getAttribute('href')).toBe('/inventory/custody');
  });
});
