/**
 * StockOutSourceSelectorQuantityAggregate.vitest.test.tsx —
 * EPIC-05-INV-QUANTITY-GHOST-PACKAGE-001.
 *
 * PRODUCTION REPRO: a QUANTITY item ("E2E Steril Gazlı Bez", Adet, no
 * purchase/consumption-unit conversion) held currentStock 20 made up of TWO
 * legitimate, independent buckets — 10 units received through a purchase
 * invoice line as ONE unsplit parcel (`aggregateQuantity`, a "koli kaydı" the
 * repository's own contract intentionally creates for any receipt of
 * quantity > 1, regardless of unit-conversion configuration — see
 * purchasing.ts's `planReceiptUnits` comment "QUANTITY / LOT — ONE parcel
 * carrying the whole line quantity") and 10 units that entered through a
 * manual Giriş with no custody record at all (`unbackedQuantity`). Both
 * numbers are correct, real, non-corrupt data.
 *
 * The bug was NOT in that data, and NOT in the "10 adet koli kaydı var"
 * notice — it was that StockOutSourceSelector's QUANTITY pre-fill effect
 * treated "no PHYSICAL-IDENTITY units" (`sources.units.length === 0`) as
 * proof the WHOLE exit could come from unlabeled stock, without checking
 * that the true unbacked remainder actually covered it. Requesting an exit
 * of 16 silently pre-filled "16 from unlabeled stock" and reported the
 * selection complete, even though only 10 units were truly free — the
 * server would correctly refuse it (INVENTORY_OUT_UNLABELED_INSUFFICIENT),
 * but the modal lied to the operator before Save was ever pressed.
 *
 * These cases render the real StockOutSourceSelector (no camera/QR surface
 * touched — same isolation rationale as StockOutSourceSelectorEligibility).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import StockOutSourceSelector from '../StockOutSourceSelector';
import type { ManualStockMovementSourceSelection } from '../inventoryApiTypes';

const t = (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key);
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t }),
}));

const getOutSources = vi.fn();
vi.mock('../../../services/api', () => ({
  inventoryCustodyService: {
    getOutSources: (...args: unknown[]) => getOutSources(...args),
  },
  inventoryScanService: {
    resolve: vi.fn(),
  },
}));

const EMPTY: ManualStockMovementSourceSelection = { custodyRecordIds: [], unlabeledQuantity: 0, unlabeledBatchId: null };

function quantitySources(overrides: { unbackedQuantity: number; aggregateQuantity: number }) {
  return {
    itemId: 'item-1',
    trackingType: 'QUANTITY' as const,
    units: [],
    batches: [],
    ...overrides,
  };
}

function Harness({ requiredQuantity }: { requiredQuantity: number }) {
  const [value, setValue] = React.useState<ManualStockMovementSourceSelection>(EMPTY);
  return (
    <StockOutSourceSelector
      itemId="item-1"
      requiredQuantity={requiredQuantity}
      mode="out"
      value={value}
      onChange={setValue}
    />
  );
}

beforeEach(() => {
  getOutSources.mockReset();
});

describe('QUANTITY item with an unsplit purchase-receipt parcel alongside unbacked stock', () => {
  it('production repro: currentStock 20 = 10 aggregate + 10 unbacked, exit 16 — does NOT auto-fill 16 into unlabeled, and reports incomplete', async () => {
    getOutSources.mockResolvedValue({ data: quantitySources({ unbackedQuantity: 10, aggregateQuantity: 10 }) });
    render(<Harness requiredQuantity={16} />);

    await waitFor(() => expect(screen.getByTestId('stock-out-source-selector')).toBeTruthy());

    // The two real numbers are both shown, honestly.
    expect(screen.getByTestId('stock-out-source-count').textContent).toBe(
      'inventory:transaction.source.selected:{"selected":0,"required":16}',
    );
    expect(document.body.textContent).toContain(
      'inventory:transaction.source.unlabeledAvailable:{"count":10}',
    );
    expect(document.body.textContent).toContain(
      'inventory:transaction.source.aggregateNotice:{"count":10}',
    );

    // The internally-inconsistent promise from production must NOT appear:
    // "no labeled record; the entire quantity will be deducted from unlabeled
    // stock" is false when only 10 of the requested 16 are actually unbacked.
    expect(document.body.textContent).not.toContain('inventory:transaction.source.noLabeled');

    // Nothing was silently pre-filled.
    const input = screen.getByTestId('stock-out-source-unlabeled') as HTMLInputElement;
    expect(input.value).toBe('');

    // The status line tells the truth: this exit cannot complete as entered.
    expect(screen.getByTestId('stock-out-source-status').textContent).toBe(
      'inventory:transaction.source.incomplete:{"required":16}',
    );
  });

  it('a manual entry is still clamped to the true unbacked capacity (10), never to the full requested 16', async () => {
    getOutSources.mockResolvedValue({ data: quantitySources({ unbackedQuantity: 10, aggregateQuantity: 10 }) });
    render(<Harness requiredQuantity={16} />);
    await waitFor(() => expect(screen.getByTestId('stock-out-source-selector')).toBeTruthy());

    const input = screen.getByTestId('stock-out-source-unlabeled') as HTMLInputElement;
    expect(input.max).toBe('10');

    const { fireEvent } = await import('@testing-library/react');
    fireEvent.change(input, { target: { value: '16' } });

    expect(input.value).toBe('10');
    expect(screen.getByTestId('stock-out-source-status').textContent).toBe(
      'inventory:transaction.source.incomplete:{"required":16}',
    );
  });

  it('acceptance invariant 1 — no aggregate/koli record at all: the pre-R6 single-source behaviour is unchanged (20 unbacked, exit 16 auto-completes)', async () => {
    getOutSources.mockResolvedValue({ data: quantitySources({ unbackedQuantity: 20, aggregateQuantity: 0 }) });
    render(<Harness requiredQuantity={16} />);
    await waitFor(() => expect(screen.getByTestId('stock-out-source-selector')).toBeTruthy());

    await waitFor(() => {
      const input = screen.getByTestId('stock-out-source-unlabeled') as HTMLInputElement;
      expect(input.value).toBe('16');
    });
    expect(screen.getByTestId('stock-out-source-status').textContent).toBe('inventory:transaction.source.complete');
    expect(document.body.textContent).not.toContain('inventory:transaction.source.aggregateNotice');
    expect(document.body.textContent).toContain('inventory:transaction.source.noLabeled');
  });

  it('an aggregate parcel exists but the unbacked remainder alone still covers the exit — auto-fills exactly like the no-aggregate case', async () => {
    getOutSources.mockResolvedValue({ data: quantitySources({ unbackedQuantity: 16, aggregateQuantity: 10 }) });
    render(<Harness requiredQuantity={16} />);
    await waitFor(() => expect(screen.getByTestId('stock-out-source-selector')).toBeTruthy());

    await waitFor(() => {
      const input = screen.getByTestId('stock-out-source-unlabeled') as HTMLInputElement;
      expect(input.value).toBe('16');
    });
    expect(screen.getByTestId('stock-out-source-status').textContent).toBe('inventory:transaction.source.complete');
    // The carton notice still informs the operator — it just does not block
    // an exit that never needed to touch it.
    expect(document.body.textContent).toContain('inventory:transaction.source.aggregateNotice:{"count":10}');
    expect(document.body.textContent).toContain('inventory:transaction.source.noLabeled');
  });
});
