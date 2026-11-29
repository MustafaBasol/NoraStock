/**
 * Inventory.transactionModalStateIsolation.vitest.test.tsx
 * — EPIC-05-INV-PROC-CONSISTENCY-001 (Group A, defect A4).
 *
 * Reported bug: entering a quantity/notes value while the Stock Movement
 * modal is on "Giriş" (Entry), then switching to "Çıkış" (Exit) or
 * "Düzeltme" (Adjustment), left the stale value in place — the operator
 * could submit a WRONG quantity/notes pair for a different operation type
 * without ever having typed it there. The type-switch handler
 * (pages/Inventory.tsx) already reset every type-specific substate
 * (receiveBatch, sourceSelection, serial queue) but forgot the two fields
 * genuinely shared across all three operation types.
 *
 * `TransactionModal` is exported specifically to be renderable standalone
 * (no ClinicPreferencesContext dependency — only `Inventory()` itself uses
 * that hook) — the item fixture below is QUANTITY-tracked, so none of the
 * LOT/SERIALIZED-only effects (existing-lot lookup, serial queue) run.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';
import { TransactionModal } from '../Inventory';
import type { InventoryItem } from '../../components/inventory/inventoryItemShared';
vi.mock('../../context/ClinicPreferencesContext', async () => (await import('../../test/clinicPreferencesMock')).clinicPreferencesContextMock());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const ITEM: InventoryItem = {
  id: 'item-1',
  clinicId: 'clinic-A',
  name: 'Kompozit Dolgu Malzemesi',
  category: 'consumable',
  unit: 'adet',
  currentStock: 50,
  minimumStock: 5,
  isActive: true,
  isLowStock: false,
  warehouseAvailableStock: 50,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  trackingType: 'QUANTITY',
};

function renderModal() {
  const onSave = vi.fn();
  const onClose = vi.fn();
  render(
    <TransactionModal
      item={ITEM}
      onSave={onSave}
      onClose={onClose}
      canStockIn
      canStockOut
      canAdjust
    />,
  );
  return { onSave, onClose };
}

describe('TransactionModal — operation-type switch does not leak state (A4)', () => {
  it('clears quantity and notes when switching from Giriş to Çıkış', () => {
    renderModal();

    const quantity = screen.getByRole('spinbutton') as HTMLInputElement;
    fireEvent.change(quantity, { target: { value: '7' } });
    expect(quantity.value).toBe('7');

    const notesField = screen.getByPlaceholderText('inventory:optional') as HTMLInputElement;
    fireEvent.change(notesField, { target: { value: 'stale note' } });

    fireEvent.click(screen.getByText('inventory:transaction.types.out'));

    expect((screen.getByRole('spinbutton') as HTMLInputElement).value).toBe('');
    expect((screen.getByPlaceholderText('inventory:optional') as HTMLInputElement).value).toBe('');
  });

  it('clears a value entered on Çıkış when switching on to Düzeltme', () => {
    renderModal();

    fireEvent.click(screen.getByText('inventory:transaction.types.out'));
    const quantity = screen.getByRole('spinbutton') as HTMLInputElement;
    fireEvent.change(quantity, { target: { value: '3' } });
    expect(quantity.value).toBe('3');

    fireEvent.click(screen.getByText('inventory:transaction.types.adjustment'));

    expect((screen.getByRole('spinbutton') as HTMLInputElement).value).toBe('');
  });
});
