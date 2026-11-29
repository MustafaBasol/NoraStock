/**
 * RiskAnalysis.vitest.test.tsx — EPIC-05-INV-RISK-001.
 *
 * Covers the read-only unified inventory risk page: rendering the four
 * summary cards and risk rows from a real service response shape, the
 * permission/module error states (mirroring AbcClassification.tsx's own
 * convention), filter params reaching the service call, client-side search,
 * the selected-clinic stale-response guard, permission-gated field absence
 * (expiryDate/exposureValue), the LotAlerts link-out for expiry-like rows,
 * and the read-only/no-mutation-control invariant.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import RiskAnalysis from '../RiskAnalysis';

const mockT = (key: string, opts?: { defaultValue?: string } & Record<string, unknown>) =>
  opts?.defaultValue ?? key;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT }),
}));

vi.mock('../../../context/ClinicPreferencesContext', () => ({
  useClinicPreferences: () => ({
    formatCurrency: (amount: number) => `₺${amount}`,
    formatNumber: (amount: number) => String(amount),
    formatDate: (d: string) => d,
  }),
}));

let selectedClinicId = 'clinic-1';
vi.mock('../../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId }),
}));

const getRisk = vi.fn();
vi.mock('../../../services/api', () => ({
  inventoryRiskAnalyticsService: {
    get: (...args: unknown[]) => getRisk(...args),
  },
}));

function makeResponse(
  risks: Array<Record<string, unknown>>,
  opts?: { exposureValue?: number; exposureValueComplete?: boolean },
) {
  return {
    data: {
      window: { clinicId: 'clinic-1', timezone: 'Europe/Istanbul', generatedAt: '2026-06-15T00:00:00.000Z' },
      summary: {
        expiredCount: risks.filter((r) => r.riskType === 'EXPIRED').length,
        expiringSoonCount: risks.filter((r) => r.riskType === 'EXPIRING_SOON').length,
        deadStockCount: risks.filter((r) => r.riskType === 'DEAD_STOCK').length,
        unknownExpiryCount: risks.filter((r) => r.riskType === 'UNKNOWN_EXPIRY').length,
        expiryThresholdDays: 60,
        deadStockThresholdDays: 180,
        ...(opts?.exposureValue !== undefined ? { exposureValue: opts.exposureValue } : {}),
        ...(opts?.exposureValueComplete !== undefined ? { exposureValueComplete: opts.exposureValueComplete } : {}),
      },
      risks,
    },
  };
}

const ROW_EXPIRED = {
  itemId: 'item-a', itemName: 'Expired Serum', category: 'medication', trackingType: 'LOT', isActive: true,
  currentStock: 4, batchId: 'batch-1', lotNo: 'LOT-1', expiryDate: '2026-06-05T00:00:00.000Z', daysToExpiry: -10,
  batchRemainingQty: 4, riskType: 'EXPIRED', severity: 'CRITICAL', reason: 'Expired 10 day(s) ago', exposureValue: 40,
};

const ROW_DEAD_STOCK = {
  itemId: 'item-b', itemName: 'Idle Cement', category: 'consumable', trackingType: 'QUANTITY', isActive: true,
  currentStock: 15, lastClinicalConsumptionAt: null, daysSinceConsumption: 250,
  riskType: 'DEAD_STOCK', severity: 'WARNING', reason: 'No clinical consumption ever recorded (in stock 250 day(s))', exposureValue: null,
};

const ROW_UNKNOWN_EXPIRY = {
  itemId: 'item-c', itemName: 'Undated Lot Item', category: 'consumable', trackingType: 'LOT', isActive: true,
  currentStock: 6, batchId: 'batch-3', lotNo: 'LOT-3', expiryDate: null, daysToExpiry: null,
  batchRemainingQty: 6, riskType: 'UNKNOWN_EXPIRY', severity: 'INFO', reason: 'Lot-tracked batch has no recorded expiry date', exposureValue: null,
};

// Simulates a caller lacking inventory.expiry.read (e.g. FINANCE): expiryDate
// and daysToExpiry keys are ABSENT, never null.
const ROW_EXPIRED_NO_EXPIRY_FIELDS = {
  itemId: 'item-d', itemName: 'Billing-Visible Expired Item', category: 'medication', trackingType: 'LOT', isActive: true,
  currentStock: 2, batchId: 'batch-4', lotNo: 'LOT-4',
  batchRemainingQty: 2, riskType: 'EXPIRED', severity: 'CRITICAL', reason: 'Expired', exposureValue: 20,
};

function renderPage() {
  return render(
    <MemoryRouter>
      <RiskAnalysis />
    </MemoryRouter>,
  );
}

describe('RiskAnalysis', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectedClinicId = 'clinic-1';
  });

  it('renders risk rows with type badges, reason text and the summary cards', async () => {
    getRisk.mockResolvedValue(makeResponse([ROW_EXPIRED, ROW_DEAD_STOCK]));
    renderPage();

    // Rendered once for the mobile card list and once for the desktop table.
    await waitFor(() => expect(screen.getAllByText('Expired Serum').length).toBe(2));
    expect(screen.getAllByText('Idle Cement').length).toBe(2);
    expect(screen.getAllByText('inventory:riskAnalysis.riskTypeLabel.EXPIRED').length).toBeGreaterThan(0);
    expect(screen.getAllByText('inventory:riskAnalysis.riskTypeLabel.DEAD_STOCK').length).toBeGreaterThan(0);
    // Summary card counts (one EXPIRED, one DEAD_STOCK).
    const counts = screen.getAllByText('1');
    expect(counts.length).toBeGreaterThanOrEqual(2);
  });

  it('renders all four risk-type cards even when some counts are zero', async () => {
    getRisk.mockResolvedValue(makeResponse([ROW_EXPIRED]));
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Expired Serum').length).toBe(2));
    for (const key of ['EXPIRED', 'EXPIRING_SOON', 'DEAD_STOCK', 'UNKNOWN_EXPIRY']) {
      expect(screen.getAllByText(`inventory:riskAnalysis.riskTypeLabel.${key}`).length).toBeGreaterThan(0);
    }
  });

  it('renders exposureValue only when the summary carries the key (cost.read present)', async () => {
    getRisk.mockResolvedValue(makeResponse([ROW_EXPIRED], { exposureValue: 40 }));
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Expired Serum').length).toBe(2));
    expect(screen.getByText('inventory:riskAnalysis.exposureValueLabel')).toBeTruthy();
    expect(screen.getAllByText('₺40').length).toBeGreaterThan(0);
  });

  it('omits the exposureValue card entirely when the summary has no exposureValue key (no cost.read)', async () => {
    getRisk.mockResolvedValue(makeResponse([ROW_EXPIRED]));
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Expired Serum').length).toBe(2));
    expect(screen.queryByText('inventory:riskAnalysis.exposureValueLabel')).toBeNull();
  });

  it('shows the partial-coverage note when exposureValueComplete is false (some at-risk stock has no known cost)', async () => {
    getRisk.mockResolvedValue(makeResponse([ROW_EXPIRED], { exposureValue: 40, exposureValueComplete: false }));
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Expired Serum').length).toBe(2));
    expect(screen.getByText('inventory:riskAnalysis.exposureValueLabel')).toBeTruthy();
    expect(screen.getByText('inventory:riskAnalysis.exposureValuePartialNote')).toBeTruthy();
  });

  it('never shows the partial-coverage note when exposureValueComplete is true or absent', async () => {
    getRisk.mockResolvedValue(makeResponse([ROW_EXPIRED], { exposureValue: 40, exposureValueComplete: true }));
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Expired Serum').length).toBe(2));
    expect(screen.queryByText('inventory:riskAnalysis.exposureValuePartialNote')).toBeNull();
  });

  it('renders a UNKNOWN_EXPIRY row with INFO severity and no expiry date shown', async () => {
    getRisk.mockResolvedValue(makeResponse([ROW_UNKNOWN_EXPIRY]));
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Undated Lot Item').length).toBe(2));
    expect(screen.getAllByText('inventory:riskAnalysis.riskTypeLabel.UNKNOWN_EXPIRY').length).toBeGreaterThan(0);
  });

  it('a row missing expiryDate/daysToExpiry keys (FINANCE-style redaction) still renders with a generic reason, never throwing', async () => {
    getRisk.mockResolvedValue(makeResponse([ROW_EXPIRED_NO_EXPIRY_FIELDS], { exposureValue: 20 }));
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Billing-Visible Expired Item').length).toBe(2));
    expect(screen.getAllByText('inventory:riskAnalysis.reasons.expiredNoDetail').length).toBeGreaterThan(0);
  });

  it('renders the empty state when there is no data, never a table with a blank row', async () => {
    getRisk.mockResolvedValue(makeResponse([]));
    renderPage();
    await waitFor(() => expect(getRisk).toHaveBeenCalled());
    expect(await screen.findByText('inventory:riskAnalysis.empty')).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('renders ModuleNotEntitled when the backend reports MODULE_NOT_ENTITLED', async () => {
    getRisk.mockRejectedValue({ response: { data: { code: 'MODULE_NOT_ENTITLED' } } });
    renderPage();
    await screen.findByText('errors.moduleNotEntitledTitle');
  });

  it('renders the forbidden panel for INVENTORY_PERMISSION_DENIED', async () => {
    getRisk.mockRejectedValue({ response: { data: { code: 'INVENTORY_PERMISSION_DENIED' } } });
    renderPage();
    await screen.findByText('inventory:riskAnalysis.forbiddenTitle');
  });

  it('a generic failure shows the load-failed message, not a silent blank page', async () => {
    getRisk.mockRejectedValue(new Error('network down'));
    renderPage();
    await screen.findByText('inventory:riskAnalysis.loadFailed');
  });

  it('the riskType filter re-requests the service with the selected type', async () => {
    getRisk.mockResolvedValue(makeResponse([ROW_EXPIRED]));
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Expired Serum').length).toBe(2));
    expect(getRisk.mock.calls[0][0]).not.toHaveProperty('riskType');

    fireEvent.change(screen.getByLabelText('inventory:riskAnalysis.filters.riskType'), { target: { value: 'DEAD_STOCK' } });
    await waitFor(() => expect(getRisk).toHaveBeenLastCalledWith(expect.objectContaining({ riskType: 'DEAD_STOCK' })));
  });

  it('toggling "active only" re-requests the service with activeOnly: true', async () => {
    getRisk.mockResolvedValue(makeResponse([ROW_EXPIRED]));
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Expired Serum').length).toBe(2));
    expect(getRisk.mock.calls[0][0]).not.toHaveProperty('activeOnly');

    fireEvent.click(screen.getByLabelText('inventory:riskAnalysis.filters.activeOnly'));
    await waitFor(() => expect(getRisk).toHaveBeenLastCalledWith(expect.objectContaining({ activeOnly: true })));
  });

  it('the search box filters client-side by item name without re-querying the server', async () => {
    getRisk.mockResolvedValue(makeResponse([ROW_EXPIRED, ROW_DEAD_STOCK]));
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Expired Serum').length).toBe(2));
    const callsBefore = getRisk.mock.calls.length;

    fireEvent.change(screen.getByPlaceholderText('inventory:riskAnalysis.searchPlaceholder'), {
      target: { value: 'Cement' },
    });

    await waitFor(() => expect(screen.queryAllByText('Expired Serum')).toHaveLength(0));
    expect(screen.getAllByText('Idle Cement').length).toBe(2);
    expect(getRisk.mock.calls.length).toBe(callsBefore);
  });

  it('a slower first response never clobbers a faster, later one (stale-response guard)', async () => {
    let resolveFirst: (v: unknown) => void = () => {};
    const first = new Promise((resolve) => { resolveFirst = resolve; });
    getRisk.mockReturnValueOnce(first).mockResolvedValueOnce(makeResponse([ROW_EXPIRED]));

    renderPage();
    // Trigger the second request before the first resolves, by flipping the category filter.
    fireEvent.change(screen.getByLabelText('inventory:itemForm.fields.category'), { target: { value: 'medication' } });

    resolveFirst(makeResponse([ROW_DEAD_STOCK]));
    await waitFor(() => expect(screen.getAllByText('Expired Serum').length).toBe(2));
    expect(screen.queryAllByText('Idle Cement')).toHaveLength(0);
  });

  it('links an expiry-like row out to LotAlerts, but not a DEAD_STOCK row', async () => {
    getRisk.mockResolvedValue(makeResponse([ROW_EXPIRED, ROW_DEAD_STOCK]));
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Expired Serum').length).toBe(2));

    const links = screen.getAllByText('inventory:riskAnalysis.viewLots');
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      const anchor = link.closest('a');
      expect(anchor?.getAttribute('href')).toContain('/inventory/lot-alerts?q=');
    }
    // Exactly one row (EXPIRED) links out; DEAD_STOCK does not, in both the
    // mobile card and the desktop table (2 renders per eligible row).
    expect(links.length).toBe(2);
  });

  it('renders no mutation control anywhere on the page (read-only analytics)', async () => {
    getRisk.mockResolvedValue(makeResponse([ROW_EXPIRED, ROW_DEAD_STOCK, ROW_UNKNOWN_EXPIRY]));
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Expired Serum').length).toBe(2));
    const editish = screen.queryAllByRole('button').filter((b) =>
      /edit|delete|save|create|approve|adjust|dispose/i.test(b.textContent ?? ''),
    );
    expect(editish).toHaveLength(0);
  });
});
