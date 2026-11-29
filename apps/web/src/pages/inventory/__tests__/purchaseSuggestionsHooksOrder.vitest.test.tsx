/**
 * purchaseSuggestionsHooksOrder.vitest.test.tsx — EPIC-05-INV-UI-HOOK-001.
 *
 * PurchaseSuggestions used to compute `rows` via `useMemo` AFTER its two
 * conditional early returns (`moduleDisabled` / `forbidden`). A render that
 * reaches the normal, loaded UI calls that `useMemo` — a render that instead
 * takes an early return did not, in the broken version. React requires the
 * SAME hooks to run in the SAME order on every render of a given component
 * instance; a component that goes from "loaded" (calls the memo) to "module
 * disabled" or "forbidden" (skips it) throws "Rendered fewer hooks than
 * expected during this update."
 *
 * This suite reproduces exactly that transition — a successful load followed
 * by a re-fetch (triggered the same way a clinic switch retriggers `load`,
 * see `requestEpochRef` in PurchaseSuggestions.tsx) that resolves to each
 * gated state — and asserts React never logs/throws a hooks-order violation.
 * It also pins the still-correct behavior of the moved `rows` memo (the
 * filters keep working) so the fix cannot silently break filtering.
 *
 * Note on reverse transitions: `load()` never resets `moduleDisabled` /
 * `forbidden` back to false on a subsequent successful fetch, so this
 * component's current contract has no "gated -> normal" path to test.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import PurchaseSuggestions from '../PurchaseSuggestions';

// `t` must be a STABLE function reference across renders — see
// purchaseSuggestionsMobileCard.vitest.test.tsx for why.
const mockT = (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT }),
}));

vi.mock('../../../context/ClinicPreferencesContext', () => ({
  useClinicPreferences: () => ({
    formatCurrency: (amount: number) => `₺${amount}`,
    formatDate: (d: string) => d,
  }),
}));

// A mutable module-level clinic id. `load` depends on `selectedClinicId`
// (EPIC-05-UX-MOBILE-CLINIC-001-R2), so changing this and re-rendering gives
// `load` a new identity, which re-fires the page's `useEffect(() => {
// load(); }, [load])` — the same mechanism a real clinic switch drives, used
// here purely to force a SECOND fetch/render cycle after the first has
// already reached the normal, hooks-heavy UI.
let clinicId = 'clinic-1';
vi.mock('../../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: clinicId }),
}));

const navigateSpy = vi.fn();
vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => navigateSpy };
});

const getSuggestions = vi.fn();
vi.mock('../../../services/api', () => ({
  purchaseSuggestionService: {
    get: (...args: unknown[]) => getSuggestions(...args),
  },
}));

const rowA = {
  itemId: 'item-1',
  name: 'Eldiven M',
  severity: 'BELOW_MINIMUM' as const,
  currentStock: 3,
  minimumStock: 20,
  targetStock: 20,
  suggestedQty: 17,
  category: 'CONSUMABLE',
  manualEntryReason: null,
  suggestedPurchaseUnitQty: null,
  purchaseUnit: null,
  baseUnit: { abbreviation: 'piece', name: 'piece' },
  legacyUnitLabel: null,
  requiresLotNoOnPurchase: false,
  requiresSerialNoOnPurchase: false,
  lastPurchase: null,
};

const rowB = {
  ...rowA,
  itemId: 'item-2',
  name: 'Maske L',
  severity: 'OUT_OF_STOCK' as const,
  category: 'PPE',
};

function successResponse(items: unknown[]) {
  return {
    data: { items, returnedCount: items.length, criticalStockItemCount: items.length, truncated: false, generatedAt: '2026-01-01' },
  };
}

function page() {
  return (
    <MemoryRouter>
      <PurchaseSuggestions />
    </MemoryRouter>
  );
}

describe('PurchaseSuggestions — Rules of Hooks across gated-state transitions (EPIC-05-INV-UI-HOOK-001)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clinicId = 'clinic-1';
  });

  it('computes the memoized `rows` correctly in the normal loaded state and the filters still work', async () => {
    getSuggestions.mockResolvedValue(successResponse([rowA, rowB]));
    render(page());

    await screen.findAllByText('Eldiven M');
    expect(screen.getAllByText('Maske L').length).toBeGreaterThan(0);

    fireEvent.change(screen.getByLabelText('inventory:purchaseSuggestions.filters.severity'), {
      target: { value: 'OUT_OF_STOCK' },
    });

    await waitFor(() => expect(screen.queryByText('Eldiven M')).not.toBeInTheDocument());
    expect(screen.getAllByText('Maske L').length).toBeGreaterThan(0);
  });

  it('transitions from a normal loaded render to moduleDisabled without a hooks-order violation', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      getSuggestions.mockResolvedValueOnce(successResponse([rowA]));
      const { rerender } = render(page());
      await screen.findAllByText('Eldiven M');

      getSuggestions.mockRejectedValueOnce({ response: { data: { code: 'MODULE_NOT_ENTITLED' } } });
      clinicId = 'clinic-2';
      expect(() => rerender(page())).not.toThrow();

      await screen.findByText('errors.moduleNotEntitledTitle');

      const hooksOrderViolation = consoleErrorSpy.mock.calls.some((call) =>
        call.some(
          (arg) =>
            typeof arg === 'string' &&
            (arg.includes('Rendered fewer hooks than expected') ||
              arg.includes('Rendered more hooks during the update') ||
              arg.includes('has changed size between renders')),
        ),
      );
      expect(hooksOrderViolation).toBe(false);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('transitions from a normal loaded render to forbidden without a hooks-order violation', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      getSuggestions.mockResolvedValueOnce(successResponse([rowA]));
      const { rerender } = render(page());
      await screen.findAllByText('Eldiven M');

      getSuggestions.mockRejectedValueOnce({ response: { data: { code: 'INVENTORY_PERMISSION_DENIED' } } });
      clinicId = 'clinic-2';
      expect(() => rerender(page())).not.toThrow();

      await screen.findByText('inventory:purchaseSuggestions.forbiddenTitle');

      const hooksOrderViolation = consoleErrorSpy.mock.calls.some((call) =>
        call.some(
          (arg) =>
            typeof arg === 'string' &&
            (arg.includes('Rendered fewer hooks than expected') ||
              arg.includes('Rendered more hooks during the update') ||
              arg.includes('has changed size between renders')),
        ),
      );
      expect(hooksOrderViolation).toBe(false);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
