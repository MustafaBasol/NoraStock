/**
 * AbcClassification.vitest.test.tsx — EPIC-05-INV-ABC-001.
 *
 * Covers the read-only ABC classification page: rendering summary cards and
 * the item table from a real service response shape, the permission/module
 * error states (mirroring PurchaseSuggestions.tsx's own convention), filter
 * params reaching the service call, client-side search, and the
 * selected-clinic stale-response guard (a slower first response must never
 * clobber a faster second one).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import AbcClassification from '../AbcClassification';

const mockT = (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key;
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

const getAbc = vi.fn();
vi.mock('../../../services/api', () => ({
  inventoryAbcClassificationService: {
    get: (...args: unknown[]) => getAbc(...args),
  },
}));

function makeResponse(items: Array<Record<string, unknown>>) {
  return {
    data: {
      window: { clinicId: 'clinic-1', timezone: 'Europe/Istanbul', from: '2026-01-01T00:00:00.000Z', to: '2027-01-01T00:00:00.000Z', days: 365, defaultWindowDays: 365, maxWindowDays: 400 },
      thresholds: { A: 0.8, B: 0.95 },
      summary: {
        totalItems: items.length,
        totalClassifiedItems: items.filter((i) => i.abcClass !== 'UNCLASSIFIED').length,
        unclassifiedCount: items.filter((i) => i.abcClass === 'UNCLASSIFIED').length,
        byClass: {
          A: { count: items.filter((i) => i.abcClass === 'A').length, contributionValue: 800, currentStock: 5, currentValue: 50 },
          B: { count: items.filter((i) => i.abcClass === 'B').length, contributionValue: 150, currentStock: 3, currentValue: 30 },
          C: { count: items.filter((i) => i.abcClass === 'C').length, contributionValue: 50, currentStock: 2, currentValue: 10 },
          UNCLASSIFIED: { count: items.filter((i) => i.abcClass === 'UNCLASSIFIED').length, contributionValue: 0, currentStock: 1, currentValue: 0 },
        },
      },
      items,
    },
  };
}

const ITEM_A = {
  itemId: 'item-a', itemName: 'Implant Kit', category: 'implant', trackingType: 'LOT', isActive: true,
  contributionMetric: 800, contributionPercentage: 0.8, cumulativePercentage: 0.8, rank: 1, abcClass: 'A',
  usageQuantity: 10, usageEventCount: 3, usageBasis: 'FULLY_PRICED', unpricedQuantity: 0,
  currentStock: 5, currentValue: 50,
};

const ITEM_UNCLASSIFIED = {
  itemId: 'item-z', itemName: 'Idle Gauze', category: 'consumable', trackingType: 'QUANTITY', isActive: true,
  contributionMetric: 0, contributionPercentage: 0, cumulativePercentage: null, rank: null, abcClass: 'UNCLASSIFIED',
  usageQuantity: 0, usageEventCount: 0, usageBasis: 'NO_USAGE', unpricedQuantity: 0,
  currentStock: 20, currentValue: null,
};

// Controller review round 1: a mixed priced/unpriced item is UNCLASSIFIED —
// never ranked A/B/C on its priced subset — even though the backend still
// reports a non-zero usageQuantity for it.
const ITEM_PARTIALLY_PRICED = {
  itemId: 'item-partial', itemName: 'Mixed Priced Kit', category: 'consumable', trackingType: 'QUANTITY', isActive: true,
  contributionMetric: 0, contributionPercentage: 0, cumulativePercentage: null, rank: null, abcClass: 'UNCLASSIFIED',
  usageQuantity: 150, usageEventCount: 2, usageBasis: 'PARTIALLY_PRICED', unpricedQuantity: 50,
  currentStock: 10, currentValue: 100,
};

function renderPage() {
  return render(
    <MemoryRouter>
      <AbcClassification />
    </MemoryRouter>,
  );
}

describe('AbcClassification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectedClinicId = 'clinic-1';
  });

  it('renders items with class badges, contribution and usage columns, and the summary cards', async () => {
    getAbc.mockResolvedValue(makeResponse([ITEM_A, ITEM_UNCLASSIFIED]));
    renderPage();

    // Rendered once for the mobile card list and once for the desktop table
    // (both exist in jsdom simultaneously; only CSS breakpoints hide one).
    await waitFor(() => expect(screen.getAllByText('Implant Kit').length).toBe(2));
    expect(screen.getAllByText('Idle Gauze').length).toBe(2);
    // Class badges for both a classified and an unclassified row.
    expect(screen.getAllByText('A').length).toBeGreaterThan(0);
    expect(screen.getAllByText('inventory:abcClassification.classLabel.UNCLASSIFIED').length).toBeGreaterThan(0);
    // Summary card counts (one A, one UNCLASSIFIED).
    const counts = screen.getAllByText('1');
    expect(counts.length).toBeGreaterThanOrEqual(2);
  });

  it('shows the unclassified reason instead of a fabricated contribution value', async () => {
    getAbc.mockResolvedValue(makeResponse([ITEM_UNCLASSIFIED]));
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Idle Gauze').length).toBe(2));
    expect(screen.getAllByText('inventory:abcClassification.unclassifiedReason.noUsage').length).toBeGreaterThan(0);
  });

  it('a partially-priced row renders the partially-priced explanation and never an A/B/C badge (controller review round 1)', async () => {
    getAbc.mockResolvedValue(makeResponse([ITEM_PARTIALLY_PRICED]));
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Mixed Priced Kit').length).toBe(2));
    expect(screen.getAllByText('inventory:abcClassification.unclassifiedReason.partiallyPriced').length).toBeGreaterThan(0);
    // The row's own class badge (not the always-rendered A/B/C/Unclassified
    // summary cards, which show every class regardless of data) must read
    // "Unclassified", never a fabricated A/B/C — checked in both the mobile
    // card and the desktop table row.
    for (const nameNode of screen.getAllByText('Mixed Priced Kit')) {
      const container = nameNode.closest('tr, div.card');
      expect(container).toBeTruthy();
      expect(container!.textContent).toContain('inventory:abcClassification.classLabel.UNCLASSIFIED');
      expect(container!.textContent).not.toMatch(/(?<![A-Za-z])[ABC](?![A-Za-z])/);
    }
    // No raw contribution money value is rendered for it either — only the reason text.
    expect(screen.queryAllByText('₺0')).toHaveLength(0);
  });

  it('renders the empty state when there is no data, never a table with a blank row', async () => {
    getAbc.mockResolvedValue(makeResponse([]));
    renderPage();
    await waitFor(() => expect(getAbc).toHaveBeenCalled());
    expect(await screen.findByText('inventory:abcClassification.empty')).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('renders ModuleNotEntitled when the backend reports MODULE_NOT_ENTITLED', async () => {
    getAbc.mockRejectedValue({ response: { data: { code: 'MODULE_NOT_ENTITLED' } } });
    renderPage();
    await screen.findByText('errors.moduleNotEntitledTitle');
  });

  it('renders the forbidden panel for INVENTORY_PERMISSION_DENIED', async () => {
    getAbc.mockRejectedValue({ response: { data: { code: 'INVENTORY_PERMISSION_DENIED' } } });
    renderPage();
    await screen.findByText('inventory:abcClassification.forbiddenTitle');
  });

  it('renders the forbidden panel for INVENTORY_COST_READ_REQUIRED (the ABC-specific cost gate)', async () => {
    getAbc.mockRejectedValue({ response: { data: { code: 'INVENTORY_COST_READ_REQUIRED' } } });
    renderPage();
    await screen.findByText('inventory:abcClassification.forbiddenTitle');
  });

  it('a generic failure shows the load-failed message, not a silent blank page', async () => {
    getAbc.mockRejectedValue(new Error('network down'));
    renderPage();
    await screen.findByText('inventory:abcClassification.loadFailed');
  });

  it('the default range spans exactly 365 calendar days (not 366), matching the backend no-query-param default (controller review round 1)', async () => {
    // Fake ONLY `Date` (never timers) — this toolchain's fake timers are
    // known to deadlock RTL's setTimeout-based waitFor polling. Noon UTC,
    // not midnight, so the assertion cannot flip a local calendar day
    // depending on the machine's timezone offset.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-15T12:00:00.000Z'));
    getAbc.mockResolvedValue(makeResponse([]));
    renderPage();
    await waitFor(() => expect(getAbc).toHaveBeenCalled());
    const { from, to } = getAbc.mock.calls[0][0];

    // Backend treats an explicit `to` as INCLUSIVE (exclusive upper bound is
    // the day AFTER `to`), so the inclusive day count is (to - from) + 1.
    const fromDate = new Date(`${from}T00:00:00.000Z`);
    const toDate = new Date(`${to}T00:00:00.000Z`);
    const inclusiveDays = Math.round((toDate.getTime() - fromDate.getTime()) / 86400000) + 1;
    expect(inclusiveDays).toBe(365);
    vi.useRealTimers();
  });

  it('toggling "active only" re-requests the service with activeOnly: true', async () => {
    getAbc.mockResolvedValue(makeResponse([ITEM_A]));
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Implant Kit').length).toBe(2));
    expect(getAbc).toHaveBeenLastCalledWith(expect.objectContaining({ from: expect.any(String), to: expect.any(String) }));
    expect(getAbc.mock.calls[0][0]).not.toHaveProperty('activeOnly');

    fireEvent.click(screen.getByLabelText('inventory:abcClassification.activeOnly'));
    await waitFor(() => expect(getAbc).toHaveBeenLastCalledWith(expect.objectContaining({ activeOnly: true })));
  });

  it('the search box filters client-side by item name without re-querying the server', async () => {
    getAbc.mockResolvedValue(makeResponse([ITEM_A, ITEM_UNCLASSIFIED]));
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Implant Kit').length).toBe(2));
    const callsBefore = getAbc.mock.calls.length;

    fireEvent.change(screen.getByPlaceholderText('inventory:abcClassification.searchPlaceholder'), {
      target: { value: 'Gauze' },
    });

    await waitFor(() => expect(screen.queryAllByText('Implant Kit')).toHaveLength(0));
    expect(screen.getAllByText('Idle Gauze').length).toBe(2);
    expect(getAbc.mock.calls.length).toBe(callsBefore);
  });

  it('a slower first response never clobbers a faster, later one (stale-response guard)', async () => {
    let resolveFirst: (v: unknown) => void = () => {};
    const first = new Promise((resolve) => { resolveFirst = resolve; });
    getAbc.mockReturnValueOnce(first).mockResolvedValueOnce(makeResponse([ITEM_A]));

    renderPage();
    // Trigger the second request before the first resolves, by flipping the category filter.
    fireEvent.change(screen.getByLabelText('inventory:itemForm.fields.category'), { target: { value: 'implant' } });

    resolveFirst(makeResponse([ITEM_UNCLASSIFIED]));
    await waitFor(() => expect(screen.getAllByText('Implant Kit').length).toBe(2));
    expect(screen.queryAllByText('Idle Gauze')).toHaveLength(0);
  });

  it('renders no mutation control anywhere on the page (read-only analytics)', async () => {
    getAbc.mockResolvedValue(makeResponse([ITEM_A]));
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Implant Kit').length).toBe(2));
    const editish = screen.queryAllByRole('button').filter((b) =>
      /edit|delete|save|create|approve/i.test(b.textContent ?? ''),
    );
    expect(editish).toHaveLength(0);
  });
});
