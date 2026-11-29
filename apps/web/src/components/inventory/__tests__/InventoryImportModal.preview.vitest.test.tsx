/**
 * InventoryImportModal.preview.vitest.test.tsx — EPIC-05-GS1-UDI-002.
 *
 * The import preview's row-resolution table.
 *
 * ── WHY THIS IS WORTH A SUITE ─────────────────────────────────────────────
 * The preview is the ONLY place a human approves a regulated stock change
 * before it is written. Before this task it showed three counters, so a row
 * about to add LOT-B to an implant the clinic already stocks and a row about
 * to create a brand-new product were both rendered as "1 valid row" — nothing
 * on screen distinguished them, and confirming was therefore an act of faith.
 *
 * So the assertions here are about INFORMATION BEING PRESENT, not about
 * layout: for each row the operator must be able to read the product, its
 * tracking mode, its identity (GTIN and barcode as SEPARATE values), the
 * parcel (lot / serial / dates), the quantity, and the action that will be
 * taken — plus, when an existing product was matched, HOW it was matched.
 *
 * `t` is the identity function, so every assertion is on an i18n key.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import React from 'react';
import InventoryImportModal from '../InventoryImportModal';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: any) => (opts?.row ? `${key}:${opts.row}` : key) }),
}));

const importPreview = vi.fn();
const importConfirm = vi.fn();
const downloadImportTemplate = vi.fn();
vi.mock('../../../services/api', () => ({
  inventoryService: {
    importPreview: (...args: unknown[]) => importPreview(...args),
    importConfirm: (...args: unknown[]) => importConfirm(...args),
    downloadImportTemplate: (...args: unknown[]) => downloadImportTemplate(...args),
  },
}));

beforeEach(() => {
  importPreview.mockReset();
  importConfirm.mockReset();
  downloadImportTemplate.mockReset();
});

function validRow(rowNumber: number, data: Record<string, unknown>) {
  return {
    rowNumber,
    status: 'valid',
    data: {
      action: 'CREATE_PRODUCT',
      product: null,
      name: 'Ürün',
      trackingType: 'QUANTITY',
      openingStock: 1,
      barcode: null,
      gtin: null,
      lotNumber: null,
      serialNumber: null,
      manufactureDate: null,
      expiryDate: null,
      ...data,
    },
  };
}

/** Renders the modal, uploads a file and advances to the preview step. */
async function previewWith(rows: unknown[]) {
  const valid = rows.filter((r: any) => r.status === 'valid').length;
  importPreview.mockResolvedValue({
    data: { totalRows: rows.length, validRows: valid, invalidRows: rows.length - valid, rows },
  });

  render(<InventoryImportModal onClose={vi.fn()} onSuccess={vi.fn()} selectedClinicId="clinic-1" />);

  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  const file = new File(['x'], 'stok.xlsx', {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  fireEvent.change(input, { target: { files: [file] } });
  fireEvent.click(screen.getByText('inventory:importModal.previewButton'));
  await waitFor(() => expect(importPreview).toHaveBeenCalledTimes(1));
  await screen.findByText('inventory:importModal.preview.resolutionTitle');
}

describe('the resolution table exposes every traceability decision', () => {
  it('renders one row per valid row, with its action', async () => {
    await previewWith([
      validRow(2, {
        name: 'Bio Implant X',
        trackingType: 'LOT',
        action: 'CREATE_PRODUCT_AND_BATCH',
        openingStock: 10,
        gtin: '07630031743299',
        lotNumber: 'LOT-A',
        manufactureDate: '2023-11-01',
        expiryDate: '2028-10-31',
      }),
    ]);

    const table = screen.getByRole('table');
    const body = within(table).getAllByRole('row')[1];
    expect(within(body).getByText('Bio Implant X')).toBeTruthy();
    expect(within(body).getByText('inventory:trackingTypes.LOT.label')).toBeTruthy();
    expect(within(body).getByText('07630031743299')).toBeTruthy();
    expect(within(body).getByText('LOT-A')).toBeTruthy();
    expect(within(body).getByText('2023-11-01')).toBeTruthy();
    expect(within(body).getByText('2028-10-31')).toBeTruthy();
    expect(within(body).getByText('10')).toBeTruthy();
    expect(
      within(body).getByText('inventory:importModal.preview.actions.CREATE_PRODUCT_AND_BATCH'),
    ).toBeTruthy();
  });

  it('shows GTIN and barcode as SEPARATE labelled values, never merged', async () => {
    await previewWith([
      validRow(2, { gtin: '07630031743299', barcode: 'SHELF-001' }),
    ]);
    const body = within(screen.getByRole('table')).getAllByRole('row')[1];
    expect(within(body).getByText('07630031743299')).toBeTruthy();
    expect(within(body).getByText('SHELF-001')).toBeTruthy();
    expect(within(body).getByText(/inventory:importModal.preview.columns.gtin/)).toBeTruthy();
    expect(within(body).getByText(/inventory:importModal.preview.columns.barcode/)).toBeTruthy();
  });

  it('tells the operator that a row will ADD to an existing product, and how it matched', async () => {
    await previewWith([
      validRow(2, {
        name: 'Bio Implant X',
        trackingType: 'LOT',
        action: 'ADD_BATCH_TO_EXISTING_PRODUCT',
        product: { kind: 'existing', matchedBy: 'gtin' },
        lotNumber: 'LOT-C',
      }),
    ]);
    const body = within(screen.getByRole('table')).getAllByRole('row')[1];
    expect(
      within(body).getByText('inventory:importModal.preview.actions.ADD_BATCH_TO_EXISTING_PRODUCT'),
    ).toBeTruthy();
    expect(within(body).getByText('inventory:importModal.preview.matchedBy.gtin')).toBeTruthy();
  });

  it('names the ROW a pending match came from, so a two-lot pair reads as one product', async () => {
    await previewWith([
      validRow(2, { name: 'Bio Implant X', trackingType: 'LOT', action: 'CREATE_PRODUCT_AND_BATCH', lotNumber: 'LOT-A' }),
      validRow(3, {
        name: 'Bio Implant X',
        trackingType: 'LOT',
        action: 'ADD_BATCH_TO_EXISTING_PRODUCT',
        product: { kind: 'pendingRow', matchedBy: 'gtin', rowNumber: 2 },
        lotNumber: 'LOT-B',
      }),
    ]);
    const rows = within(screen.getByRole('table')).getAllByRole('row');
    expect(rows).toHaveLength(3); // header + 2
    // The match label and the row reference are adjacent text nodes in one
    // cell, so assert on the cell's text CONTENT rather than a single node.
    expect(rows[2].textContent).toContain('inventory:importModal.preview.matchedBy.gtin');
    expect(rows[2].textContent).toContain('inventory:importModal.preview.matchedFromRow:2');
  });

  it('surfaces a SKIP_DUPLICATE row rather than hiding it among the valid ones', async () => {
    await previewWith([
      validRow(2, { trackingType: 'LOT', action: 'SKIP_DUPLICATE', lotNumber: 'LOT-C' }),
    ]);
    expect(screen.getByText('inventory:importModal.preview.actions.SKIP_DUPLICATE')).toBeTruthy();
  });

  it('renders a serialized row\'s serial number', async () => {
    await previewWith([
      validRow(2, {
        trackingType: 'SERIALIZED',
        action: 'CREATE_PRODUCT_AND_SERIALIZED_UNIT',
        serialNumber: 'SN-0001',
      }),
    ]);
    const body = within(screen.getByRole('table')).getAllByRole('row')[1];
    expect(within(body).getByText('SN-0001')).toBeTruthy();
  });

  it('keeps showing invalid rows with their reasons, alongside the table', async () => {
    await previewWith([
      validRow(2, {}),
      { rowNumber: 3, status: 'invalid', errors: ['Bu seri numarası bu ürün için zaten kayıtlı: SN-1'] },
    ]);
    expect(screen.getByText('inventory:importModal.preview.invalidRowsTitle')).toBeTruthy();
    expect(screen.getByText('Bu seri numarası bu ürün için zaten kayıtlı: SN-1')).toBeTruthy();
  });

  it('renders no table at all when every row is invalid — nothing to resolve', async () => {
    await expect(
      previewWith([{ rowNumber: 2, status: 'invalid', errors: ['name zorunludur'] }]),
    ).rejects.toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByText('inventory:importModal.preview.noValidRows')).toBeTruthy();
  });
});
