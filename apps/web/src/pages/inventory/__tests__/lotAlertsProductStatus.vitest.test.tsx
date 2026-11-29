/**
 * lotAlertsProductStatus.vitest.test.tsx — EPIC-05-UX-CONV-001 (Issue D / E).
 *
 * "Lot Uyarıları" already filters by LOT status (Aktif / Karantinada / Geri
 * Çağrıldı / Tükendi). This proves the new PRODUCT status filter
 * (Aktif / Pasif / Tümü) is a SEPARATE control that never merges with it:
 * the two send different request parameters, live in different selects, and
 * can be combined.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import LotAlerts from '../LotAlerts';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => (opts?.defaultValue ?? key) }),
}));
vi.mock('../../../context/ClinicPreferencesContext', () => ({
  useClinicPreferences: () => ({ formatDate: (d: unknown) => String(d) }),
}));
vi.mock('../../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: 'clinic-1' }),
}));
vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'me', role: 'OWNER', canAccessAllClinics: true } }),
}));

const search = vi.fn();
vi.mock('../../../services/api', () => ({
  inventoryBatchService: {
    search: (...a: unknown[]) => search(...a),
    getAttention: () =>
      Promise.resolve({
        data: {
          expiringSoon: { batches: [], truncated: false },
          recalled: { batches: [], truncated: false },
          quarantined: { batches: [], truncated: false },
        },
      }),
    quarantine: vi.fn(),
    release: vi.fn(),
  },
  inventoryLotRecallService: { register: vi.fn() },
}));

function batch(overrides: Record<string, unknown> = {}, itemOverrides: Record<string, unknown> = {}) {
  return {
    id: 'b1',
    itemId: 'i1',
    lotNo: 'LOT-1',
    serialNo: null,
    manufacturerBarcode: null,
    expiryDate: null,
    quantity: 10,
    receivedQuantity: 10,
    unitCost: null,
    notes: null,
    receivedAt: '2026-01-01T00:00:00.000Z',
    status: 'active',
    isExpired: false,
    isExpiringSoon: false,
    item: { id: 'i1', name: 'Bonding Ajanı', trackingType: 'LOT', isActive: true, ...itemOverrides },
    ...overrides,
  };
}

function LocationProbe() {
  return <div data-testid="location-search">{useLocation().search}</div>;
}

function renderPage(entry = '/inventory/lot-alerts') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <LotAlerts />
      <LocationProbe />
    </MemoryRouter>,
  );
}

const LOT_STATUS = 'inventory:lotAlerts.filters.status';
const PRODUCT_STATUS = 'inventory:filters.productStatus';

beforeEach(() => {
  search.mockReset();
  search.mockResolvedValue({ data: { total: 1, batches: [batch()] }, headers: {} });
});

describe('LotAlerts — product status filter is separate from lot status', () => {
  it('defaults to Tümü: no productStatus param, so a deactivated product\'s lots keep appearing exactly as before', async () => {
    renderPage();
    await waitFor(() => expect(search).toHaveBeenCalled());
    expect(search.mock.calls[0][0]).not.toHaveProperty('productStatus');
    expect((screen.getByLabelText(PRODUCT_STATUS) as HTMLSelectElement).value).toBe('');
  });

  it('exposes two DIFFERENT selects with different options: lot statuses vs product statuses', () => {
    renderPage();
    const lot = screen.getByLabelText(LOT_STATUS) as HTMLSelectElement;
    const product = screen.getByLabelText(PRODUCT_STATUS) as HTMLSelectElement;
    expect(lot).not.toBe(product);
    const lotValues = Array.from(lot.options).map((o) => o.value);
    const productValues = Array.from(product.options).map((o) => o.value);
    expect(lotValues).toEqual(['', 'active', 'quarantined', 'recalled', 'depleted']);
    expect(productValues).toEqual(['', 'active', 'inactive']);
  });

  it('choosing a PRODUCT status sends productStatus and leaves the LOT status filter alone', async () => {
    renderPage();
    await waitFor(() => expect(search).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByLabelText(PRODUCT_STATUS), { target: { value: 'inactive' } });

    await waitFor(() => expect(search.mock.calls.some(([p]) => p.productStatus === 'inactive')).toBe(true));
    const last = search.mock.calls[search.mock.calls.length - 1][0];
    expect(last).not.toHaveProperty('status');
    expect((screen.getByLabelText(LOT_STATUS) as HTMLSelectElement).value).toBe('');
    expect(screen.getByTestId('location-search').textContent).toContain('productStatus=inactive');
  });

  it('choosing a LOT status sends status and leaves the PRODUCT status filter alone', async () => {
    renderPage();
    await waitFor(() => expect(search).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByLabelText(LOT_STATUS), { target: { value: 'quarantined' } });

    await waitFor(() => expect(search.mock.calls.some(([p]) => p.status === 'quarantined')).toBe(true));
    const last = search.mock.calls[search.mock.calls.length - 1][0];
    expect(last).not.toHaveProperty('productStatus');
    expect((screen.getByLabelText(PRODUCT_STATUS) as HTMLSelectElement).value).toBe('');
  });

  it('the two combine: an inactive product\'s QUARANTINED lots', async () => {
    renderPage('/inventory/lot-alerts?status=quarantined&productStatus=inactive');
    await waitFor(() => expect(search).toHaveBeenCalled());
    expect(search.mock.calls[0][0]).toMatchObject({ status: 'quarantined', productStatus: 'inactive' });
    expect((screen.getByLabelText(LOT_STATUS) as HTMLSelectElement).value).toBe('quarantined');
    expect((screen.getByLabelText(PRODUCT_STATUS) as HTMLSelectElement).value).toBe('inactive');
  });

  it('an unknown productStatus in the URL is ignored', async () => {
    renderPage('/inventory/lot-alerts?productStatus=bogus');
    await waitFor(() => expect(search).toHaveBeenCalled());
    expect(search.mock.calls[0][0]).not.toHaveProperty('productStatus');
  });

  it('marks a lot whose PRODUCT is inactive with "Pasif" — while the lot\'s own status text is untouched', async () => {
    search.mockResolvedValue({
      data: {
        total: 2,
        batches: [
          batch({ id: 'b1', status: 'quarantined' }, { id: 'i1', name: 'Pasif Ürün', isActive: false }),
          batch({ id: 'b2' }, { id: 'i2', name: 'Aktif Ürün', isActive: true }),
        ],
      },
      headers: {},
    });
    renderPage();
    await screen.findByText('Pasif Ürün');

    const badges = screen.getAllByTestId('product-inactive-badge');
    expect(badges).toHaveLength(1);
    expect(badges[0].parentElement!.textContent).toContain('Pasif Ürün');
    // The lot status column still speaks in LOT vocabulary.
    expect(screen.getByText('inventory:lotAlerts.statuses.quarantined')).toBeTruthy();
  });
});
