/**
 * ProductStatusSection.vitest.test.tsx — EPIC-05-UX-CONV-001 (Issue D).
 *
 * The product Active / Inactive ("Aktif" / "Pasif") control: what it shows,
 * what it asks before deactivating, and what it never does. The section only
 * calls `onChangeStatus`; the API call, the permission decision and the audit
 * live in the page / backend (see Inventory.productStatus.vitest.test.tsx and
 * server/src/tests/inventoryProductLifecycle.test.ts).
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import React from 'react';
import ProductStatusSection, { InactiveProductBadge } from '../ProductStatusSection';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && Object.keys(opts).length > 0 ? `${key}|${JSON.stringify(opts)}` : key,
  }),
}));

function item(overrides: Record<string, unknown> = {}) {
  return {
    id: 'item-1',
    name: 'Bonding Ajanı',
    isActive: true,
    currentStock: 5,
    unit: 'piece',
    consumptionUnit: null,
    ...overrides,
  } as any;
}

describe('InactiveProductBadge', () => {
  it('renders "Pasif" for an inactive product and nothing for an active or unknown one', () => {
    const { rerender } = render(<InactiveProductBadge isActive={false} />);
    expect(screen.getByTestId('product-inactive-badge').textContent).toBe('inventory:productStatus.inactive');
    rerender(<InactiveProductBadge isActive={true} />);
    expect(screen.queryByTestId('product-inactive-badge')).toBeNull();
    rerender(<InactiveProductBadge isActive={undefined} />);
    expect(screen.queryByTestId('product-inactive-badge')).toBeNull();
  });
});

describe('ProductStatusSection', () => {
  it('shows the current status: Aktif for an active product, Pasif (with the explanation) for an inactive one', () => {
    const { unmount } = render(<ProductStatusSection item={item()} onChangeStatus={vi.fn()} />);
    expect(screen.getByTestId('product-status-value').textContent).toBe('inventory:productStatus.active');
    expect(screen.queryByText('inventory:productStatus.inactiveHint')).toBeNull();
    unmount();

    render(<ProductStatusSection item={item({ isActive: false })} onChangeStatus={vi.fn()} />);
    expect(screen.getByTestId('product-status-value').textContent).toBe('inventory:productStatus.inactive');
    expect(screen.getByText('inventory:productStatus.inactiveHint')).toBeTruthy();
  });

  it('is a read-only status line when the caller may not change status: no toggle at all', () => {
    render(<ProductStatusSection item={item()} />);
    expect(screen.getByTestId('product-status-value')).toBeTruthy();
    expect(screen.queryByTestId('product-status-toggle')).toBeNull();
  });

  it('offers "Pasife Al" for an active product and "Aktifleştir" for an inactive one', () => {
    const { unmount } = render(<ProductStatusSection item={item()} onChangeStatus={vi.fn()} />);
    expect(screen.getByTestId('product-status-toggle').textContent).toContain('inventory:productStatus.deactivate');
    unmount();
    render(<ProductStatusSection item={item({ isActive: false })} onChangeStatus={vi.fn()} />);
    expect(screen.getByTestId('product-status-toggle').textContent).toContain('inventory:productStatus.activate');
  });

  it('deactivating a product WITH stock asks first and warns that stock and history are untouched', async () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    render(<ProductStatusSection item={item({ currentStock: 5 })} onChangeStatus={onChange} />);

    fireEvent.click(screen.getByTestId('product-status-toggle'));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('inventory:productStatus.confirmDeactivate.title')).toBeTruthy();
    // The stock warning carries the actual remaining quantity.
    expect(within(dialog).getByText(/inventory:productStatus\.confirmDeactivate\.stockWarning\|.*"stock":5/)).toBeTruthy();
    // Nothing happened yet.
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByText('inventory:productStatus.deactivate'));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(false));
    await waitFor(() => expect(screen.getByTestId('product-status-value').textContent).toBe('inventory:productStatus.inactive'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('deactivating a product with NO stock still confirms, but shows no stock warning', async () => {
    render(<ProductStatusSection item={item({ currentStock: 0 })} onChangeStatus={vi.fn().mockResolvedValue(undefined)} />);
    fireEvent.click(screen.getByTestId('product-status-toggle'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('inventory:productStatus.confirmDeactivate.title')).toBeTruthy();
    expect(within(dialog).queryByText(/stockWarning/)).toBeNull();
  });

  it('cancelling the confirmation changes nothing', async () => {
    const onChange = vi.fn();
    render(<ProductStatusSection item={item()} onChangeStatus={onChange} />);
    fireEvent.click(screen.getByTestId('product-status-toggle'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByText('common:cancel'));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('product-status-value').textContent).toBe('inventory:productStatus.active');
  });

  it('reactivating asks first (no stock warning — that is a deactivation concern) and then calls onChangeStatus(true)', async () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    render(<ProductStatusSection item={item({ isActive: false, currentStock: 9 })} onChangeStatus={onChange} />);
    fireEvent.click(screen.getByTestId('product-status-toggle'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('inventory:productStatus.confirmActivate.title')).toBeTruthy();
    expect(within(dialog).queryByText(/stockWarning/)).toBeNull();
    fireEvent.click(within(dialog).getByText('inventory:productStatus.activate'));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(true));
    await waitFor(() => expect(screen.getByTestId('product-status-value').textContent).toBe('inventory:productStatus.active'));
  });

  it('a refused change (e.g. 403) keeps the OLD status, closes the dialog and shows an error — never a false "Pasif"', async () => {
    const onChange = vi.fn().mockRejectedValue({ response: { status: 403, data: { error: 'Forbidden' } } });
    render(<ProductStatusSection item={item()} onChangeStatus={onChange} />);
    fireEvent.click(screen.getByTestId('product-status-toggle'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByText('inventory:productStatus.deactivate'));

    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByTestId('product-status-value').textContent).toBe('inventory:productStatus.active');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
