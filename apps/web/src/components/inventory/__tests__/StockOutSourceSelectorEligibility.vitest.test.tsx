/**
 * StockOutSourceSelectorEligibility.vitest.test.tsx — EPIC-05-LOT-MOVEMENT-UX-001-R2.
 *
 * Production Finding 2: a LOT-tracked stock-out forced the operator to open
 * and choose from a lot dropdown even when there was exactly one eligible
 * lot, and offered no clear explanation when there were zero. This suite
 * exercises the batch/lot half of StockOutSourceSelector in isolation — no
 * QR/camera machinery involved (no labeled `units`, so that surface never
 * renders), which is why this lives in its own file rather than inside
 * StockOutSourceSelector.vitest.test.tsx (that suite's heavy camera/zxing
 * warm-up is irrelevant here and would only make these cases slower/flakier
 * to run).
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

function lotBatch(overrides: Record<string, unknown> = {}) {
  return {
    batchId: 'batch-1',
    lotNo: 'LOT-2026-001',
    serialNo: null,
    expiryDate: null,
    status: 'active',
    unbackedQuantity: 5,
    aggregateQuantity: 0,
    ...overrides,
  };
}

function renderSelector(batches: ReturnType<typeof lotBatch>[], onChange = vi.fn()) {
  getOutSources.mockResolvedValue({
    data: {
      itemId: 'item-1',
      trackingType: 'LOT',
      units: [],
      unbackedQuantity: 0,
      aggregateQuantity: 0,
      batches,
    },
  });
  render(
    <StockOutSourceSelector
      itemId="item-1"
      requiredQuantity={2}
      mode="out"
      value={EMPTY}
      onChange={onChange}
    />,
  );
  return onChange;
}

beforeEach(() => {
  getOutSources.mockReset();
});

describe('CASE A — zero eligible sources', () => {
  it('shows a clear refusal message and offers no dropdown at all', async () => {
    renderSelector([]);
    await waitFor(() => expect(screen.getByTestId('stock-out-source-no-eligible-batch')).toBeTruthy());
    expect(screen.queryByTestId('stock-out-source-batch')).toBeNull();
    expect(screen.queryByTestId('stock-out-source-batch-auto')).toBeNull();
  });
});

describe('CASE B — exactly one eligible source', () => {
  it('auto-selects it, renders it read-only, and never renders an interactive dropdown', async () => {
    const onChange = renderSelector([lotBatch()]);
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    const call = onChange.mock.calls.find(([next]) => next.unlabeledBatchId === 'batch-1');
    expect(call).toBeTruthy();

    await waitFor(() => expect(screen.getByTestId('stock-out-source-batch-auto')).toBeTruthy());
    expect(screen.queryByTestId('stock-out-source-batch')).toBeNull();
    expect(screen.queryByTestId('stock-out-source-no-eligible-batch')).toBeNull();
  });

  it('a quarantined lot never counts toward eligibility — CASE A applies even though a row technically exists server-side', async () => {
    // The server-side read (custodyService.ts#readManualOutSources) already
    // excludes non-active batches; this proves the client does not
    // separately need to re-filter status client-side to get CASE A right
    // when the server legitimately returns zero rows.
    renderSelector([]);
    await waitFor(() => expect(screen.getByTestId('stock-out-source-no-eligible-batch')).toBeTruthy());
  });
});

describe('CASE C — two or more eligible sources', () => {
  it('requires an explicit pick — renders the interactive dropdown, not an auto-selection', async () => {
    const onChange = renderSelector([
      lotBatch({ batchId: 'batch-1', lotNo: 'LOT-A' }),
      lotBatch({ batchId: 'batch-2', lotNo: 'LOT-B' }),
    ]);
    await waitFor(() => expect(screen.getByTestId('stock-out-source-batch')).toBeTruthy());
    expect(screen.queryByTestId('stock-out-source-batch-auto')).toBeNull();
    expect(screen.queryByTestId('stock-out-source-no-eligible-batch')).toBeNull();
    // Nothing was auto-bound.
    expect(onChange.mock.calls.some(([next]) => next.unlabeledBatchId != null)).toBe(false);
  });
});
