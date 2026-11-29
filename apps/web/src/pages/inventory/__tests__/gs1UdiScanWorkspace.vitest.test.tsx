/**
 * gs1UdiScanWorkspace.vitest.test.tsx — EPIC-05-GS1-UDI-001 frontend behaviour.
 *
 * Picked up automatically by `npm run test:vitest` (vitest.config.ts includes
 * src/ ** /*.vitest.test.{ts,tsx}), which CI Layer 5 runs — no separate script
 * registration needed.
 *
 * ── WHAT THIS SUITE IS FOR ──────────────────────────────────────────────────
 * One behaviour here is worth more than all the others: THE DECODED PACKAGE
 * DATA MUST SURVIVE THE MAPPING DETOUR (test 4). When an unknown GTIN is
 * scanned, the operator goes off to say what the product is, and then comes
 * back to receive it. If the lot and expiry were dropped anywhere along that
 * path, nothing would visibly break — the receipt would simply be created
 * without traceability data, and the clinic would find out at recall time.
 * There is no runtime error to catch it and no backend validation that could,
 * because "no lot supplied" is legitimate for a QUANTITY-tracked product.
 *
 * The rest of the suite covers the states an operator can actually reach, the
 * permission gating on the two exits, and locale-key completeness.
 *
 * Follows the mocking pattern of the sibling ScanWorkspace.vitest.test.tsx.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import ScanWorkspace from '../ScanWorkspace';
import {
  buildGs1ReceivePayload,
  formatGs1Date,
  gs1DisplayRows,
  gs1LotExpiryNeedsVerification,
  hibcDisplayRows,
  newGs1RequestId,
  resolveGs1LotIdentity,
} from '../../../components/inventory/gs1Scan';
import type { Gs1Parsed, HibcParsed } from '../../../components/inventory/inventoryApiTypes';
import trInventory from '../../../locales/tr/inventory.json';
import enInventory from '../../../locales/en/inventory.json';
import frInventory from '../../../locales/fr/inventory.json';
import deInventory from '../../../locales/de/inventory.json';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const navigateSpy = vi.fn();
vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => navigateSpy };
});

/**
 * Mutable so a test can swap the acting role. `canAccessAllClinics: true`
 * makes getEffectiveRoleForClinic short-circuit to the global role, which is
 * how a real OWNER/ORG_ADMIN behaves and keeps these tests independent of
 * clinic-membership plumbing (covered separately, backend-side, by the
 * disposable-Postgres suite).
 */
let mockUser: Record<string, unknown> = { id: 'me', role: 'OWNER', canAccessAllClinics: true };
vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: mockUser }),
}));
/**
 * EPIC-05-GS1-UDI-001-R5 (controller review) — mutable, read fresh on every
 * call, exactly like `mockUser` above: a test changes `mockSelectedClinicId`
 * then triggers a re-render (RTL's `rerender`, see `renderWorkspace` below)
 * so `ScanWorkspace` re-invokes `useClinic()` and observes the new value —
 * proving the clinic-scoped unit-fetch effect actually reacts to a clinic
 * switch, not just to the create modal opening.
 */
let mockSelectedClinicId = 'clinic-1';
vi.mock('../../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: mockSelectedClinicId }),
}));

const resolve = vi.fn();
const mapGtin = vi.fn();
const mapHibc = vi.fn();
const batchReceive = vi.fn();
const inventoryGetById = vi.fn();
const inventoryGetAll = vi.fn().mockResolvedValue({ data: [{ id: 'item-existing', name: 'Mevcut Ürün', barcode: null }] });
const inventoryCreate = vi.fn();
const inventoryUnitGetAll = vi.fn().mockResolvedValue({ data: [] });
const supplierGetAll = vi.fn().mockResolvedValue({ data: [] });

vi.mock('../../../services/api', () => ({
  inventoryScanService: {
    resolve: (...args: unknown[]) => resolve(...args),
    mapGtin: (...args: unknown[]) => mapGtin(...args),
    mapHibc: (...args: unknown[]) => mapHibc(...args),
  },
  inventoryCustodyService: {
    getOne: vi.fn(),
    transfer: vi.fn().mockResolvedValue({ data: { results: [] } }),
    initiateReturn: vi.fn().mockResolvedValue({ data: { results: [] } }),
    receiveReturn: vi.fn().mockResolvedValue({ data: { results: [] } }),
    handover: vi.fn().mockResolvedValue({ data: { results: [] } }),
  },
  inventoryService: {
    getById: (...args: unknown[]) => inventoryGetById(...args),
    getAll: (...args: unknown[]) => inventoryGetAll(...args),
    // EPIC-05-GS1-UDI-001-R5 — the "Yeni Ürün Oluştur" exit's create call.
    create: (...args: unknown[]) => inventoryCreate(...args),
  },
  inventoryUnitService: {
    getAll: (...args: unknown[]) => inventoryUnitGetAll(...args),
  },
  inventoryBatchService: {
    receive: (...args: unknown[]) => batchReceive(...args),
  },
  supplierService: {
    getAll: (...args: unknown[]) => supplierGetAll(...args),
  },
  userService: {
    getHandoverTargets: vi.fn().mockResolvedValue({ data: [] }),
    getClinicStaff: vi.fn().mockResolvedValue({ data: [] }),
  },
}));

vi.mock('../../../components/inventory/CameraScanner', () => ({
  default: ({ onScan }: { onScan: (code: string) => void }) => (
    <div data-testid="camera-scanner">
      <input data-testid="mock-camera-code" />
      <button
        data-testid="mock-camera-scan-button"
        onClick={(e) => {
          const input = (e.currentTarget.parentElement as HTMLElement).querySelector('input') as HTMLInputElement;
          onScan(input.value);
        }}
      >
        mock-scan
      </button>
    </div>
  ),
}));

/**
 * SearchableSelect's own debounce/race/selection behaviour has its own suite.
 * Here it is a one-click stub so these tests can express "the operator picked
 * a product" without driving a combobox.
 */
vi.mock('../../../components/inventory/SearchableSelect', () => ({
  default: ({ onChange, ariaLabel }: { onChange: (id: string, opt: { id: string; label: string } | null) => void; ariaLabel?: string }) => (
    <button
      data-testid={`mock-select-${ariaLabel ?? 'x'}`}
      onClick={() => onChange('item-existing', { id: 'item-existing', label: 'Mevcut Ürün' })}
    >
      pick
    </button>
  ),
}));

const GTIN = '04012345678901';
const RAW_UNKNOWN = `01${GTIN}10LOT-771124011517270331`;

const PARSED: Gs1Parsed = {
  gtin: GTIN,
  lot: 'LOT-77',
  manufactureDate: '2024-01-15T00:00:00.000Z',
  expiryDate: '2027-03-31T00:00:00.000Z',
  serial: null,
  unsupportedAi: null,
};

/** EPIC-05-AIDC-001E fixture — the real bredent SKY implant defect class: LIC/PCN/serial decoded, no GTIN. */
const RAW_HIBC = '+A123PCN01/$+SER-9X';
const HIBC_PARSED: HibcParsed = {
  lic: 'A123',
  pcn: 'PCN0',
  unitOfMeasure: '1',
  lot: null,
  serial: 'SER-9',
  expiryDate: null,
  manufactureDate: null,
  quantity: null,
};

/** EPIC-05-AIDC-001E-R1 fixture — a "$$3" (YYMMDD) dated-serial secondary structure. */
const RAW_HIBC_DATED = '+A123PCN01/$$3271231SER-9X';
const HIBC_PARSED_DATED: HibcParsed = {
  lic: 'A123',
  pcn: 'PCN0',
  unitOfMeasure: '1',
  lot: null,
  serial: 'SER-9',
  expiryDate: '2027-12-31T00:00:00.000Z',
  manufactureDate: null,
  quantity: null,
};

/** EPIC-05-AIDC-001E-R2 fixture — the real dental-implant package class: a lot, THEN a chained manufacture-date and expiry-date supplement ("/" + Data Identifier + data, ANSI/HIBC 2.6-2016 Supplemental Data). */
const RAW_HIBC_SUPPLEMENTAL = '+A123PCN01/$LOT-9/16D20240115/14D20270331X';
const HIBC_PARSED_SUPPLEMENTAL: HibcParsed = {
  lic: 'A123',
  pcn: 'PCN0',
  unitOfMeasure: '1',
  lot: 'LOT-9',
  serial: null,
  expiryDate: '2027-03-31T00:00:00.000Z',
  manufactureDate: '2024-01-15T00:00:00.000Z',
  quantity: null,
};

function renderWorkspace() {
  return render(
    <MemoryRouter>
      <ScanWorkspace />
    </MemoryRouter>,
  );
}

/**
 * Re-renders the SAME mounted tree (not a remount — `ScanWorkspace`'s own
 * state, e.g. `gs1CreateRowKey`, survives) so a change to a module-level
 * mock like `mockSelectedClinicId` is actually observed on the next render,
 * exactly the way a real parent re-rendering with a new context value would.
 */
function rerenderWorkspace(rerender: (ui: React.ReactElement) => void) {
  rerender(
    <MemoryRouter>
      <ScanWorkspace />
    </MemoryRouter>,
  );
}

function switchToCamera() {
  fireEvent.click(screen.getByText('inventory:scan.sourceCamera'));
}

function mockScan(code: string) {
  fireEvent.change(screen.getByTestId('mock-camera-code'), { target: { value: code } });
  fireEvent.click(screen.getByTestId('mock-camera-scan-button'));
}

/**
 * Every unit-select `<option>` text currently rendered inside the create
 * form, deduplication-free (each unit appears once per purchase/consumption
 * select) — the placeholder "none" option is filtered out since it is not
 * clinic-scoped data and would otherwise appear regardless of fetch state.
 */
function unitOptionTexts(): string[] {
  const modalEl = screen.getByTestId('inventory-item-form-modal');
  return Array.from(modalEl.querySelectorAll('option'))
    .map((o) => o.textContent ?? '')
    .filter((text) => text !== 'inventory:unitConversion.none');
}

beforeEach(() => {
  vi.clearAllMocks();
  navigateSpy.mockReset();
  mockUser = { id: 'me', role: 'OWNER', canAccessAllClinics: true };
  mockSelectedClinicId = 'clinic-1';
  inventoryGetById.mockResolvedValue({ data: { id: 'item-existing', name: 'Mevcut Ürün', unit: 'adet', clinicId: 'clinic-1' } });
  inventoryGetAll.mockResolvedValue({ data: [{ id: 'item-existing', name: 'Mevcut Ürün', barcode: null }] });
  inventoryUnitGetAll.mockResolvedValue({ data: [] });
  supplierGetAll.mockResolvedValue({ data: [] });
});

describe('EPIC-05-GS1-UDI-001 — decoded package data on the scan surface', () => {
  it('1. a KNOWN GTIN renders the product plus every decoded field the package carried', async () => {
    resolve.mockResolvedValue({
      data: { kind: 'item_barcode', itemId: 'item-existing', matchedBy: 'gtin', parsed: { ...PARSED, serial: 'SER-9' } },
    });
    renderWorkspace();
    switchToCamera();
    mockScan(`01${GTIN}21SER-9`);

    await waitFor(() => expect(screen.getByTestId('gs1-package-details')).toBeTruthy());
    expect(screen.getByTestId('gs1-field-gtin').textContent).toBe(GTIN);
    expect(screen.getByTestId('gs1-field-lot').textContent).toBe('LOT-77');
    // Formatted from UTC parts — a timezone-shifted expiry on a medical
    // package would be a real-world defect, not a cosmetic one.
    expect(screen.getByTestId('gs1-field-manufactureDate').textContent).toBe('2024-01-15');
    expect(screen.getByTestId('gs1-field-expiryDate').textContent).toBe('2027-03-31');
    expect(screen.getByTestId('gs1-field-serial').textContent).toBe('SER-9');
  });

  it('2. an UNKNOWN GTIN shows the controlled "not mapped" state, never a guessed product', async () => {
    resolve.mockResolvedValue({ data: { kind: 'gs1_unmapped', parsed: PARSED } });
    renderWorkspace();
    switchToCamera();
    mockScan(RAW_UNKNOWN);

    await waitFor(() => expect(screen.getByTestId('gs1-unmapped-card')).toBeTruthy());
    expect(screen.getByText('inventory:scan.gs1.unmappedTitle')).toBeTruthy();
    // The decoded data is still shown — the operator needs it to identify the box.
    expect(screen.getByTestId('gs1-field-gtin').textContent).toBe(GTIN);
    expect(screen.getByTestId('gs1-field-lot').textContent).toBe('LOT-77');
    // And nothing was auto-created or auto-mapped by merely scanning.
    expect(mapGtin).not.toHaveBeenCalled();
    expect(batchReceive).not.toHaveBeenCalled();
    expect(navigateSpy).not.toHaveBeenCalled();
  });

  it('3. scanning alone never calls the receive endpoint, however many times it fires', async () => {
    resolve.mockResolvedValue({
      data: { kind: 'item_barcode', itemId: 'item-existing', matchedBy: 'gtin', parsed: PARSED },
    });
    renderWorkspace();
    switchToCamera();
    for (let i = 0; i < 5; i += 1) mockScan(`01${GTIN}`);
    await waitFor(() => expect(resolve).toHaveBeenCalled());
    expect(batchReceive).not.toHaveBeenCalled();
    expect(mapGtin).not.toHaveBeenCalled();
  });

  it('4. THE CRITICAL PATH: lot/manufacture/expiry survive the mapping detour into the receipt, with no rescan', async () => {
    // Scan an unknown GTIN...
    resolve.mockResolvedValue({ data: { kind: 'gs1_unmapped', parsed: PARSED } });
    mapGtin.mockResolvedValue({ data: { item: { id: 'item-existing', name: 'Mevcut Ürün', gtin: GTIN }, alreadyMapped: false } });
    batchReceive.mockResolvedValue({ data: { replayed: false, batch: { id: 'batch-1' } } });

    renderWorkspace();
    switchToCamera();
    mockScan(RAW_UNKNOWN);
    await waitFor(() => expect(screen.getByTestId('gs1-unmapped-card')).toBeTruthy());

    // ...open the map/create workflow, pick an existing product, map it.
    fireEvent.click(screen.getByTestId('gs1-open-mapping'));
    await waitFor(() => expect(screen.getByTestId('gs1-map-confirm')).toBeTruthy());
    fireEvent.click(screen.getByTestId('mock-select-inventory:scan.gs1.mapToExisting'));
    fireEvent.click(screen.getByTestId('gs1-map-confirm'));

    await waitFor(() => expect(mapGtin).toHaveBeenCalledWith(GTIN, 'item-existing'));

    // The receive step opens automatically, STILL showing the original
    // package data — the scanner never fired a second time.
    await waitFor(() => expect(screen.getByTestId('gs1-receive-modal')).toBeTruthy());
    // Scoped to the modal: the underlying scan row legitimately renders the
    // same details too, now that it is a mapped, identified product.
    const modal = within(screen.getByTestId('gs1-receive-modal'));
    expect(modal.getByTestId('gs1-field-lot').textContent).toBe('LOT-77');
    expect(modal.getByTestId('gs1-field-expiryDate').textContent).toBe('2027-03-31');
    expect(modal.getByTestId('gs1-field-manufactureDate').textContent).toBe('2024-01-15');
    expect(resolve).toHaveBeenCalledTimes(1);

    // Confirm: the receipt carries the decoded lot identity verbatim.
    fireEvent.change(modal.getByLabelText(/inventory:scan.gs1.fields.quantity/), { target: { value: '12' } });
    fireEvent.click(modal.getByTestId('gs1-receive-confirm'));

    await waitFor(() => expect(batchReceive).toHaveBeenCalled());
    const [itemId, payload] = batchReceive.mock.calls[0];
    expect(itemId).toBe('item-existing');
    expect(payload.lotNo).toBe('LOT-77');
    expect(payload.manufactureDate).toBe('2024-01-15T00:00:00.000Z');
    expect(payload.expiryDate).toBe('2027-03-31T00:00:00.000Z');
    expect(payload.quantity).toBe(12);
    expect(payload.manufacturerBarcode).toBe(RAW_UNKNOWN);
    expect(payload.requestId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  });

  it('5. a retried confirmation reuses the SAME requestId, so the backend can answer it as a replay', async () => {
    resolve.mockResolvedValue({
      data: { kind: 'item_barcode', itemId: 'item-existing', matchedBy: 'gtin', parsed: PARSED },
    });
    batchReceive
      .mockRejectedValueOnce({ response: { data: { code: 'SOMETHING_TRANSIENT' } } })
      .mockResolvedValueOnce({ data: { replayed: true, batch: { id: 'batch-1' } } });

    renderWorkspace();
    switchToCamera();
    mockScan(`01${GTIN}10LOT-77`);
    await waitFor(() => expect(screen.getByTestId('gs1-open-receive')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-open-receive'));
    await waitFor(() => expect(screen.getByTestId('gs1-receive-confirm')).toBeTruthy());

    fireEvent.click(screen.getByTestId('gs1-receive-confirm'));
    await waitFor(() => expect(screen.getByTestId('gs1-receive-error')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-receive-confirm'));
    await waitFor(() => expect(batchReceive).toHaveBeenCalledTimes(2));

    // Same key across the retry — a NEW key on retry is exactly how a dropped
    // response turns into a double receipt.
    expect(batchReceive.mock.calls[0][1].requestId).toBe(batchReceive.mock.calls[1][1].requestId);
  });

  it('6. a backend refusal is shown as a translated message, never as a raw server string', async () => {
    resolve.mockResolvedValue({ data: { kind: 'gs1_unmapped', parsed: PARSED } });
    mapGtin.mockRejectedValue({
      response: { data: { code: 'INVENTORY_GTIN_ALREADY_MAPPED', error: 'raw server text that must not reach the UI' } },
    });

    renderWorkspace();
    switchToCamera();
    mockScan(RAW_UNKNOWN);
    await waitFor(() => expect(screen.getByTestId('gs1-open-mapping')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-open-mapping'));
    fireEvent.click(screen.getByTestId('mock-select-inventory:scan.gs1.mapToExisting'));
    fireEvent.click(screen.getByTestId('gs1-map-confirm'));

    await waitFor(() => expect(screen.getByTestId('gs1-map-error')).toBeTruthy());
    expect(screen.getByTestId('gs1-map-error').textContent).toBe('inventory:scan.gs1.errors.gtinAlreadyMapped');
    expect(screen.queryByText(/raw server text/)).toBeNull();
  });
});

describe('INV-E2E-177-RECEIVE-001 — operator verification when a scan resolved a LOT but no expiry', () => {
  /** The exact defect class: a lost separator merges AI(10)+AI(17) into one long lot, and gs1.ts correctly refuses to guess the boundary. */
  const PARSED_MERGED: Gs1Parsed = { ...PARSED, lot: 'TESTLOT17281031', expiryDate: null };

  it('A. the separator-present control case is completely unaffected: no verification block, Receive works immediately, no labelVerified in the payload', async () => {
    resolve.mockResolvedValue({
      data: { kind: 'item_barcode', itemId: 'item-existing', matchedBy: 'gtin', parsed: PARSED },
    });
    batchReceive.mockResolvedValue({ data: { replayed: false, batch: { id: 'batch-1' } } });

    renderWorkspace();
    switchToCamera();
    mockScan(`01${GTIN}10LOT-77`);
    await waitFor(() => expect(screen.getByTestId('gs1-open-receive')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-open-receive'));
    await waitFor(() => expect(screen.getByTestId('gs1-receive-confirm')).toBeTruthy());

    expect(screen.queryByTestId('gs1-label-verification')).toBeNull();
    expect((screen.getByTestId('gs1-receive-confirm') as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByTestId('gs1-receive-confirm'));
    await waitFor(() => expect(batchReceive).toHaveBeenCalled());
    expect(batchReceive.mock.calls[0][1].labelVerified).toBeUndefined();
  });

  it('B. lost-separator shape: Receive is disabled until BOTH physical-label questions are answered; confirming "matches / no date" submits the UNSPLIT lot with labelVerified: true', async () => {
    resolve.mockResolvedValue({
      data: { kind: 'item_barcode', itemId: 'item-existing', matchedBy: 'gtin', parsed: PARSED_MERGED },
    });
    batchReceive.mockResolvedValue({ data: { replayed: false, batch: { id: 'batch-1' } } });

    renderWorkspace();
    switchToCamera();
    mockScan(`01${GTIN}10TESTLOT17281031`);
    await waitFor(() => expect(screen.getByTestId('gs1-open-receive')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-open-receive'));
    await waitFor(() => expect(screen.getByTestId('gs1-label-verification')).toBeTruthy());

    const confirmBtn = () => screen.getByTestId('gs1-receive-confirm') as HTMLButtonElement;
    expect(confirmBtn().disabled).toBe(true);

    fireEvent.click(screen.getByTestId('gs1-label-lot-match-yes'));
    expect(confirmBtn().disabled).toBe(true); // the date question is still unanswered

    fireEvent.click(screen.getByTestId('gs1-label-has-expiry-no'));
    expect(confirmBtn().disabled).toBe(false);

    fireEvent.click(confirmBtn());
    await waitFor(() => expect(batchReceive).toHaveBeenCalled());
    const [, payload] = batchReceive.mock.calls[0];
    // THE CRITICAL ASSERTION: the merged read is never split/guessed.
    expect(payload.lotNo).toBe('TESTLOT17281031');
    expect(payload.expiryDate).toBeUndefined();
    expect(payload.labelVerified).toBe(true);
  });

  it('C. the box HAS a date the scan missed: Receive stays blocked, nothing is ever sent to the API, and the operator is routed to the pre-existing manual stock-in entry', async () => {
    resolve.mockResolvedValue({
      data: { kind: 'item_barcode', itemId: 'item-existing', matchedBy: 'gtin', parsed: PARSED_MERGED },
    });

    renderWorkspace();
    switchToCamera();
    mockScan(`01${GTIN}10TESTLOT17281031`);
    await waitFor(() => expect(screen.getByTestId('gs1-open-receive')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-open-receive'));
    await waitFor(() => expect(screen.getByTestId('gs1-label-verification')).toBeTruthy());

    fireEvent.click(screen.getByTestId('gs1-label-lot-match-yes'));
    fireEvent.click(screen.getByTestId('gs1-label-has-expiry-yes'));

    expect((screen.getByTestId('gs1-receive-confirm') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('gs1-label-verification-blocked')).toBeTruthy();

    fireEvent.click(screen.getByTestId('gs1-route-to-manual'));
    expect(screen.queryByTestId('gs1-receive-modal')).toBeNull();
    expect(navigateSpy).toHaveBeenCalledWith('/inventory?action=stock-in&itemId=item-existing');
    expect(batchReceive).not.toHaveBeenCalled();
  });

  it('D. the scanned LOT does not match the physical label: Receive stays blocked and routes to manual entry, even when the box carries no date at all', async () => {
    resolve.mockResolvedValue({
      data: { kind: 'item_barcode', itemId: 'item-existing', matchedBy: 'gtin', parsed: PARSED_MERGED },
    });

    renderWorkspace();
    switchToCamera();
    mockScan(`01${GTIN}10TESTLOT17281031`);
    await waitFor(() => expect(screen.getByTestId('gs1-open-receive')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-open-receive'));
    await waitFor(() => expect(screen.getByTestId('gs1-label-verification')).toBeTruthy());

    fireEvent.click(screen.getByTestId('gs1-label-lot-match-no'));
    fireEvent.click(screen.getByTestId('gs1-label-has-expiry-no'));

    expect((screen.getByTestId('gs1-receive-confirm') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('gs1-route-to-manual')).toBeTruthy();
    expect(batchReceive).not.toHaveBeenCalled();
  });

  it('E. a genuinely dateless package (no lost separator, the package simply carries no expiry AI): confirming "matches / no date" allows safe acceptance', async () => {
    const DATELESS: Gs1Parsed = { ...PARSED, lot: 'PLAIN-LOT-9', expiryDate: null };
    resolve.mockResolvedValue({
      data: { kind: 'item_barcode', itemId: 'item-existing', matchedBy: 'gtin', parsed: DATELESS },
    });
    batchReceive.mockResolvedValue({ data: { replayed: false, batch: { id: 'batch-1' } } });

    renderWorkspace();
    switchToCamera();
    mockScan(`01${GTIN}10PLAIN-LOT-9`);
    await waitFor(() => expect(screen.getByTestId('gs1-open-receive')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-open-receive'));
    await waitFor(() => expect(screen.getByTestId('gs1-label-verification')).toBeTruthy());

    fireEvent.click(screen.getByTestId('gs1-label-lot-match-yes'));
    fireEvent.click(screen.getByTestId('gs1-label-has-expiry-no'));
    fireEvent.click(screen.getByTestId('gs1-receive-confirm'));

    await waitFor(() => expect(batchReceive).toHaveBeenCalled());
    expect(batchReceive.mock.calls[0][1].lotNo).toBe('PLAIN-LOT-9');
    expect(batchReceive.mock.calls[0][1].labelVerified).toBe(true);
  });

  it('F. cancelling the receive modal never calls the receive endpoint, ambiguous scan or not', async () => {
    resolve.mockResolvedValue({
      data: { kind: 'item_barcode', itemId: 'item-existing', matchedBy: 'gtin', parsed: PARSED_MERGED },
    });

    renderWorkspace();
    switchToCamera();
    mockScan(`01${GTIN}10TESTLOT17281031`);
    await waitFor(() => expect(screen.getByTestId('gs1-open-receive')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-open-receive'));
    await waitFor(() => expect(screen.getByTestId('gs1-receive-modal')).toBeTruthy());

    fireEvent.click(screen.getByText('common:cancel'));
    expect(screen.queryByTestId('gs1-receive-modal')).toBeNull();
    expect(batchReceive).not.toHaveBeenCalled();
  });

  it('G. a backend refusal of a bypassed/stale confirmation is shown translated, never as a raw server string', async () => {
    resolve.mockResolvedValue({
      data: { kind: 'item_barcode', itemId: 'item-existing', matchedBy: 'gtin', parsed: PARSED },
    });
    batchReceive.mockRejectedValue({
      response: { data: { code: 'INVENTORY_BATCH_LABEL_VERIFICATION_REQUIRED', error: 'raw server text that must not reach the UI' } },
    });

    renderWorkspace();
    switchToCamera();
    mockScan(`01${GTIN}10LOT-77`);
    await waitFor(() => expect(screen.getByTestId('gs1-open-receive')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-open-receive'));
    await waitFor(() => expect(screen.getByTestId('gs1-receive-confirm')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-receive-confirm'));

    await waitFor(() => expect(screen.getByTestId('gs1-receive-error')).toBeTruthy());
    expect(screen.getByTestId('gs1-receive-error').textContent).toBe('inventory:scan.gs1.errors.labelVerificationRequired');
    expect(screen.queryByText(/raw server text/)).toBeNull();
  });
});

describe('EPIC-05-AIDC-001E — HIBC decoded package data on the scan surface (the inventory-handoff gap this task closes)', () => {
  it('H-A. a matched item renders the HIBC package details (LIC/PCN/UOM/serial), never the GS1 block, and offers the same receive action', async () => {
    resolve.mockResolvedValue({
      data: { kind: 'item_barcode', itemId: 'item-existing', matchedBy: 'barcode', hibcParsed: HIBC_PARSED },
    });
    renderWorkspace();
    switchToCamera();
    mockScan(RAW_HIBC);

    await waitFor(() => expect(screen.getByTestId('hibc-package-details')).toBeTruthy());
    expect(screen.getByTestId('hibc-field-lic').textContent).toBe('A123');
    expect(screen.getByTestId('hibc-field-pcn').textContent).toBe('PCN0');
    expect(screen.getByTestId('hibc-field-unitOfMeasure').textContent).toBe('1');
    expect(screen.getByTestId('hibc-field-serial').textContent).toBe('SER-9');
    expect(screen.queryByTestId('gs1-package-details')).toBeNull();
    expect(screen.getByTestId('gs1-open-receive')).toBeTruthy();
  });

  it('H-B. confirming the receive step carries the HIBC lot/serial into the SAME batch-receipt payload GS1 uses, with the raw HIBC string preserved as manufacturerBarcode — the exact defect: before this task the whole string only ever reached the legacy barcode field', async () => {
    resolve.mockResolvedValue({
      data: { kind: 'item_barcode', itemId: 'item-existing', matchedBy: 'barcode', hibcParsed: HIBC_PARSED },
    });
    batchReceive.mockResolvedValue({ data: { replayed: false, batch: { id: 'batch-1' } } });
    renderWorkspace();
    switchToCamera();
    mockScan(RAW_HIBC);
    await waitFor(() => expect(screen.getByTestId('gs1-open-receive')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-open-receive'));
    await waitFor(() => expect(screen.getByTestId('gs1-receive-modal')).toBeTruthy());

    const modal = within(screen.getByTestId('gs1-receive-modal'));
    expect(modal.getByTestId('hibc-field-serial').textContent).toBe('SER-9');
    fireEvent.change(modal.getByLabelText(/inventory:scan.gs1.fields.quantity/), { target: { value: '4' } });
    fireEvent.click(modal.getByTestId('gs1-receive-confirm'));

    await waitFor(() => expect(batchReceive).toHaveBeenCalled());
    const [itemId, payload] = batchReceive.mock.calls[0];
    expect(itemId).toBe('item-existing');
    expect(payload.serialNo).toBe('SER-9');
    expect(payload.lotNo).toBeUndefined();
    expect(payload.manufactureDate).toBeUndefined();
    expect(payload.expiryDate).toBeUndefined();
    expect(payload.manufacturerBarcode).toBe(RAW_HIBC);
    expect(payload.quantity).toBe(4);
  });

  it('H-C (updated, EPIC-05-AIDC-001F). an unmatched HIBC scan shows the controlled "not mapped" state, never a guessed product — THE BLOCKER is now closed, so this is hibc_unmapped, not a bare not_found', async () => {
    resolve.mockResolvedValue({ data: { kind: 'hibc_unmapped', hibcParsed: HIBC_PARSED } });
    renderWorkspace();
    switchToCamera();
    mockScan(RAW_HIBC);

    await waitFor(() => expect(screen.getByTestId('hibc-unmapped-card')).toBeTruthy());
    expect(screen.getByText('inventory:scan.hibc.unmappedTitle')).toBeTruthy();
    expect(screen.getByTestId('hibc-field-lic').textContent).toBe('A123');
    // No GS1-style GTIN mapping offer exists for HIBC (D8: it never produces
    // a GTIN) — the offer here is the HIBC-identity one, never the GTIN one.
    expect(screen.queryByTestId('gs1-unmapped-card')).toBeNull();
    expect(screen.queryByTestId('gs1-open-mapping')).toBeNull();
    // And nothing was auto-created or auto-mapped by merely scanning.
    expect(mapHibc).not.toHaveBeenCalled();
    expect(batchReceive).not.toHaveBeenCalled();
    expect(navigateSpy).not.toHaveBeenCalled();
  });

  it('H-C2. THE CRITICAL PATH for HIBC: lot/serial survive the mapping detour into the receipt, with no rescan', async () => {
    resolve.mockResolvedValue({ data: { kind: 'hibc_unmapped', hibcParsed: HIBC_PARSED } });
    mapHibc.mockResolvedValue({
      data: { item: { id: 'item-existing', name: 'Mevcut Ürün', productIdScheme: 'HIBC_LIC_PCN', productIdValue: 'A123PCN01' }, alreadyMapped: false },
    });
    batchReceive.mockResolvedValue({ data: { replayed: false, batch: { id: 'batch-1' } } });

    renderWorkspace();
    switchToCamera();
    mockScan(RAW_HIBC);
    await waitFor(() => expect(screen.getByTestId('hibc-unmapped-card')).toBeTruthy());

    fireEvent.click(screen.getByTestId('hibc-open-mapping'));
    await waitFor(() => expect(screen.getByTestId('hibc-map-confirm')).toBeTruthy());
    fireEvent.click(screen.getByTestId('mock-select-inventory:scan.hibc.mapToExisting'));
    fireEvent.click(screen.getByTestId('hibc-map-confirm'));

    await waitFor(() => expect(mapHibc).toHaveBeenCalledWith(RAW_HIBC, 'item-existing'));

    // The receive step opens automatically, STILL showing the original
    // decoded serial — the scanner never fired a second time.
    await waitFor(() => expect(screen.getByTestId('gs1-receive-modal')).toBeTruthy());
    const modal = within(screen.getByTestId('gs1-receive-modal'));
    expect(modal.getByTestId('hibc-field-serial').textContent).toBe('SER-9');
    expect(resolve).toHaveBeenCalledTimes(1);

    fireEvent.change(modal.getByLabelText(/inventory:scan.gs1.fields.quantity/), { target: { value: '3' } });
    fireEvent.click(modal.getByTestId('gs1-receive-confirm'));

    await waitFor(() => expect(batchReceive).toHaveBeenCalled());
    const [itemId, payload] = batchReceive.mock.calls[0];
    expect(itemId).toBe('item-existing');
    expect(payload.serialNo).toBe('SER-9');
    expect(payload.manufacturerBarcode).toBe(RAW_HIBC);
    expect(payload.quantity).toBe(3);
  });

  it('H-C3. a backend HIBC-mapping refusal is shown as a translated message, never as a raw server string', async () => {
    resolve.mockResolvedValue({ data: { kind: 'hibc_unmapped', hibcParsed: HIBC_PARSED } });
    mapHibc.mockRejectedValue({
      response: { data: { code: 'INVENTORY_HIBC_ALREADY_MAPPED', error: 'raw server text that must not reach the UI' } },
    });

    renderWorkspace();
    switchToCamera();
    mockScan(RAW_HIBC);
    await waitFor(() => expect(screen.getByTestId('hibc-open-mapping')).toBeTruthy());
    fireEvent.click(screen.getByTestId('hibc-open-mapping'));
    fireEvent.click(screen.getByTestId('mock-select-inventory:scan.hibc.mapToExisting'));
    fireEvent.click(screen.getByTestId('hibc-map-confirm'));

    await waitFor(() => expect(screen.getByTestId('hibc-map-error')).toBeTruthy());
    expect(screen.getByTestId('hibc-map-error').textContent).toBe('inventory:scan.hibc.errors.hibcAlreadyMapped');
    expect(screen.queryByText(/raw server text/)).toBeNull();
  });

  it('H-D. a decoded GS1 package never renders HIBC details, and vice versa — the two are mutually exclusive on the row', async () => {
    resolve.mockResolvedValue({
      data: { kind: 'item_barcode', itemId: 'item-existing', matchedBy: 'gtin', parsed: PARSED },
    });
    renderWorkspace();
    switchToCamera();
    mockScan(`01${GTIN}`);
    await waitFor(() => expect(screen.getByTestId('gs1-package-details')).toBeTruthy());
    expect(screen.queryByTestId('hibc-package-details')).toBeNull();
  });
});

/**
 * EPIC-05-AIDC-001F-R1 — controller review round 1, blocker 1. The HIBC
 * "create a new product" exit calls TWO backend endpoints in sequence
 * (POST /inventory, then POST /inventory/scan/hibc-mappings) but only the
 * FIRST is the product's own creation — the second is what actually gives
 * it its HIBC identity. Before this fix, a mapping failure was swallowed
 * (`.catch(() => {})`) and the row advanced to `identified` with the
 * receive step open regardless: the operator was told the scan had been
 * resolved while the created product silently carried no HIBC identity at
 * all. These tests prove the row now advances ONLY when both calls
 * succeed, and that a mapping failure surfaces as an explicit, translated
 * error on the SAME row — never as InventoryItemFormModal's own generic
 * "save failed" (which would invite a retry that creates a SECOND item,
 * since the create itself already succeeded).
 */
describe('EPIC-05-AIDC-001F-R1 — HIBC create-product mapping failure must not be swallowed', () => {
  async function openHibcCreateForm() {
    resolve.mockResolvedValue({ data: { kind: 'hibc_unmapped', hibcParsed: HIBC_PARSED } });
    const rendered = renderWorkspace();
    switchToCamera();
    mockScan(RAW_HIBC);
    await waitFor(() => expect(screen.getByTestId('hibc-open-mapping')).toBeTruthy());
    fireEvent.click(screen.getByTestId('hibc-open-mapping'));
    await waitFor(() => expect(screen.getByTestId('hibc-create-product')).toBeTruthy());
    fireEvent.click(screen.getByTestId('hibc-create-product'));
    await waitFor(() => expect(screen.getByTestId('inventory-item-form-modal')).toBeTruthy());
    // Unlike the GS1 create form (defaulted from the GTIN), HIBC deliberately
    // leaves the name field empty — see prefillName's doc-comment on the
    // ItemFormModal mount above — so every test here must type one before
    // saving, or InventoryItemFormModal's own required-field check blocks
    // the submit before onSave (and therefore inventoryService.create) is
    // ever called.
    fireEvent.change(
      within(screen.getByTestId('inventory-item-form-modal')).getByLabelText(/inventory:itemForm.fields.name/),
      { target: { value: 'Yeni HIBC Ürünü' } },
    );
    return rendered;
  }

  it('R1-1. create succeeds + HIBC map succeeds: the item is created, the identity is mapped, and the row advances to the receive step exactly once', async () => {
    inventoryCreate.mockResolvedValue({ data: { id: 'item-new', name: 'Yeni HIBC Ürünü' } });
    mapHibc.mockResolvedValue({
      data: { item: { id: 'item-new', name: 'Yeni HIBC Ürünü', productIdScheme: 'HIBC_LIC_PCN', productIdValue: 'A123PCN01' }, alreadyMapped: false },
    });
    await openHibcCreateForm();

    fireEvent.click(within(screen.getByTestId('inventory-item-form-modal')).getByText('common:save'));

    await waitFor(() => expect(inventoryCreate).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mapHibc).toHaveBeenCalledWith(RAW_HIBC, 'item-new'));
    // The receive step opens only after BOTH calls succeed — still carrying
    // the original decoded serial, with no second scan.
    await waitFor(() => expect(screen.getByTestId('gs1-receive-modal')).toBeTruthy());
    expect(resolve).toHaveBeenCalledTimes(1);
    const receiveModal = within(screen.getByTestId('gs1-receive-modal'));
    expect(receiveModal.getByTestId('hibc-field-serial').textContent).toBe('SER-9');
  });

  it('R1-2. create succeeds + map fails 409 (already mapped): the row falls back to hibc_unmapped with an explicit translated error, the receive step never opens, and the row is never marked identified', async () => {
    inventoryCreate.mockResolvedValue({ data: { id: 'item-new', name: 'Yeni HIBC Ürünü' } });
    mapHibc.mockRejectedValue({
      response: { data: { code: 'INVENTORY_HIBC_ALREADY_MAPPED', error: 'raw server text that must not reach the UI' } },
    });
    await openHibcCreateForm();

    fireEvent.click(within(screen.getByTestId('inventory-item-form-modal')).getByText('common:save'));

    await waitFor(() => expect(inventoryCreate).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mapHibc).toHaveBeenCalledWith(RAW_HIBC, 'item-new'));
    // The create modal closes (the create itself DID succeed) but the row
    // renders as hibc_unmapped again, not identified.
    await waitFor(() => expect(screen.queryByTestId('inventory-item-form-modal')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('hibc-create-map-error')).toBeTruthy());
    expect(screen.getByTestId('hibc-create-map-error').textContent).toBe('inventory:scan.hibc.errors.hibcAlreadyMapped');
    expect(screen.queryByText(/raw server text/)).toBeNull();
    expect(screen.queryByTestId('gs1-receive-modal')).toBeNull();
    expect(batchReceive).not.toHaveBeenCalled();

    // The newly created item is not lost — the SAME row's "map to an
    // existing product" exit is still available, and now finds the item
    // that was just created (never deleted by this failure).
    fireEvent.click(screen.getByTestId('hibc-open-mapping'));
    await waitFor(() => expect(screen.getByTestId('hibc-map-confirm')).toBeTruthy());
  });

  it('R1-3. create succeeds + map fails 403 (permission denied): explicit translated error, no receive, not identified', async () => {
    inventoryCreate.mockResolvedValue({ data: { id: 'item-new', name: 'Yeni HIBC Ürünü' } });
    mapHibc.mockRejectedValue({
      response: { data: { code: 'INVENTORY_PERMISSION_DENIED', error: 'raw server text that must not reach the UI' } },
    });
    await openHibcCreateForm();

    fireEvent.click(within(screen.getByTestId('inventory-item-form-modal')).getByText('common:save'));

    await waitFor(() => expect(mapHibc).toHaveBeenCalledWith(RAW_HIBC, 'item-new'));
    await waitFor(() => expect(screen.getByTestId('hibc-create-map-error')).toBeTruthy());
    expect(screen.getByTestId('hibc-create-map-error').textContent).toBe('inventory:scan.hibc.errors.permissionDenied');
    expect(screen.queryByTestId('gs1-receive-modal')).toBeNull();
    expect(batchReceive).not.toHaveBeenCalled();
  });

  it('R1-4. create succeeds + map fails 500 (unrecognized/server error): bounded generic translated error, no receive, not identified', async () => {
    inventoryCreate.mockResolvedValue({ data: { id: 'item-new', name: 'Yeni HIBC Ürünü' } });
    mapHibc.mockRejectedValue({
      response: { data: { error: 'Failed to map HIBC identity' } },
    });
    await openHibcCreateForm();

    fireEvent.click(within(screen.getByTestId('inventory-item-form-modal')).getByText('common:save'));

    await waitFor(() => expect(mapHibc).toHaveBeenCalledWith(RAW_HIBC, 'item-new'));
    await waitFor(() => expect(screen.getByTestId('hibc-create-map-error')).toBeTruthy());
    expect(screen.getByTestId('hibc-create-map-error').textContent).toBe('inventory:scan.hibc.errors.generic');
    expect(screen.queryByText(/Failed to map HIBC identity/)).toBeNull();
    expect(screen.queryByTestId('gs1-receive-modal')).toBeNull();
    expect(batchReceive).not.toHaveBeenCalled();
  });

  it('R1-5. a failed create-mapping (any of 400/403/409/500) never opens the receive step and never marks the row identified', async () => {
    for (const code of ['INVENTORY_HIBC_INVALID', 'INVENTORY_PERMISSION_DENIED', 'INVENTORY_ITEM_PRODUCT_ID_CONFLICT', undefined]) {
      vi.clearAllMocks();
      inventoryGetById.mockResolvedValue({ data: { id: 'item-new', name: 'Yeni HIBC Ürünü', unit: 'adet', clinicId: 'clinic-1' } });
      inventoryCreate.mockResolvedValue({ data: { id: 'item-new', name: 'Yeni HIBC Ürünü' } });
      mapHibc.mockRejectedValue({ response: { data: { code } } });

      const { unmount } = await openHibcCreateForm();
      fireEvent.click(within(screen.getByTestId('inventory-item-form-modal')).getByText('common:save'));

      await waitFor(() => expect(mapHibc).toHaveBeenCalledWith(RAW_HIBC, 'item-new'));
      await waitFor(() => expect(screen.getByTestId('hibc-create-map-error')).toBeTruthy());
      // "Never marks identified": the row still renders as the unmapped
      // card, not the identified/item-only card.
      expect(screen.getByTestId('hibc-unmapped-card')).toBeTruthy();
      // "Never opens receive": no receive step was mounted for this code.
      expect(screen.queryByTestId('gs1-receive-modal')).toBeNull();
      expect(batchReceive).not.toHaveBeenCalled();
      unmount();
    }
  });
});

/**
 * EPIC-05-AIDC-001F-R2 — production evidence (real Android device): an
 * unmapped HIBC scan's "Ürünü Tanımla" -> "Yeni Malzeme Oluştur" exit opened
 * `InventoryItemFormModal` with NO read-only confirmation of the decoded
 * LIC/PCN/lot/serial/dates, and the opening-stock section started empty — the
 * exact gap EPIC-05-GS1-UDI-001-R5/002-R2 already closed for GS1, but
 * AIDC-001F never extended to HIBC (that task only wired the post-creation
 * `mapHibc()` identity write, proven by the R1 suite above — the identity
 * itself was never lost, only its ON-SCREEN continuity into this form).
 * These tests prove `hibcPackageContext` (InventoryItemFormModal.tsx) closes
 * that gap: the panel renders, and the tracking-type/opening-stock defaults
 * mirror the GS1 continuation's own rules
 * (InventoryItemFormModal.gs1CreatePrefill.vitest.test.tsx), applied to the
 * decoded HIBC fields instead.
 */
describe('EPIC-05-AIDC-001F-R2 — HIBC create-continuation preserves decoded scan context', () => {
  async function openHibcCreateFormFor(hibcParsed: HibcParsed, rawCode: string) {
    resolve.mockResolvedValue({ data: { kind: 'hibc_unmapped', hibcParsed } });
    const rendered = renderWorkspace();
    switchToCamera();
    mockScan(rawCode);
    await waitFor(() => expect(screen.getByTestId('hibc-open-mapping')).toBeTruthy());
    fireEvent.click(screen.getByTestId('hibc-open-mapping'));
    await waitFor(() => expect(screen.getByTestId('hibc-create-product')).toBeTruthy());
    fireEvent.click(screen.getByTestId('hibc-create-product'));
    await waitFor(() => expect(screen.getByTestId('inventory-item-form-modal')).toBeTruthy());
    return rendered;
  }

  const trackingSelect = () =>
    screen.getByDisplayValue(/inventory:trackingTypes\..*\.label/) as HTMLSelectElement;
  const byId = (id: string) => document.getElementById(id) as HTMLInputElement | null;

  it('R2-1. a SERIALIZED HIBC package (serial, no lot/dates): the read-only panel shows the decoded LIC/PCN/serial, GS1 panel never renders, and trackingType defaults to SERIALIZED with the serial seeded', async () => {
    await openHibcCreateFormFor(HIBC_PARSED, RAW_HIBC);
    const modal = within(screen.getByTestId('inventory-item-form-modal'));

    expect(modal.getByTestId('hibc-package-details')).toBeTruthy();
    expect(modal.queryByTestId('gs1-package-details')).toBeNull();
    expect(trackingSelect().value).toBe('SERIALIZED');
    expect(byId('opening-stock-serial')!.value).toBe('SER-9');
    expect(byId('opening-stock-quantity')!.value).toBe('');
  });

  it('R2-2. a LOT HIBC package (lot + manufacture + expiry, no serial): trackingType defaults to LOT and the lot/dates are seeded, mirroring the GS1 LOT continuation exactly', async () => {
    await openHibcCreateFormFor(HIBC_PARSED_SUPPLEMENTAL, RAW_HIBC_SUPPLEMENTAL);
    const modal = within(screen.getByTestId('inventory-item-form-modal'));

    expect(modal.getByTestId('hibc-package-details')).toBeTruthy();
    expect(trackingSelect().value).toBe('LOT');
    expect(byId('opening-stock-lot')!.value).toBe('LOT-9');
    expect(byId('opening-stock-manufacture-date')!.value).toBe('2024-01-15');
    expect(byId('opening-stock-expiry-date')!.value).toBe('2027-03-31');
    expect(byId('opening-stock-serial')).toBeNull(); // LOT never shows a serial field
  });

  it('R2-3. the seeded lot/date/serial fields are DEFAULTS, not a lock — the operator may edit them before saving, and the edited value (not the decoded one) is what gets submitted and what mapHibc still receives the original rawCode for', async () => {
    inventoryCreate.mockResolvedValue({ data: { id: 'item-new', name: 'Corrected' } });
    mapHibc.mockResolvedValue({ data: { item: { id: 'item-new', name: 'Corrected' }, alreadyMapped: false } });
    inventoryGetById.mockResolvedValue({ data: { id: 'item-new', name: 'Corrected', unit: 'adet', clinicId: 'clinic-1' } });

    await openHibcCreateFormFor(HIBC_PARSED_SUPPLEMENTAL, RAW_HIBC_SUPPLEMENTAL);
    const modal = within(screen.getByTestId('inventory-item-form-modal'));
    fireEvent.change(modal.getByLabelText(/inventory:itemForm.fields.name/), { target: { value: 'Corrected' } });
    fireEvent.change(byId('opening-stock-lot')!, { target: { value: 'OPERATOR-CORRECTED-LOT' } });
    fireEvent.change(byId('opening-stock-quantity')!, { target: { value: '4' } });
    fireEvent.click(modal.getByText('common:save'));

    await waitFor(() => expect(inventoryCreate).toHaveBeenCalledTimes(1));
    const payload = inventoryCreate.mock.calls[0][0];
    expect(payload.openingBatch).toEqual({
      quantity: 4,
      lotNumber: 'OPERATOR-CORRECTED-LOT',
      manufactureDate: '2024-01-15',
      expiryDate: '2027-03-31',
    });
    // The product IDENTITY mapping is unaffected by editing the PACKAGE-level
    // fields above — it still maps the exact rawCode the scanner decoded, the
    // same call the R1 suite already proves in full.
    await waitFor(() => expect(mapHibc).toHaveBeenCalledWith(RAW_HIBC_SUPPLEMENTAL, 'item-new'));
  });

  it('R2-4. regression — a GS1 create-continuation is unaffected: the GS1 panel still renders, the HIBC panel never does, and the pre-existing GTIN/name prefill and tracking-type inference are unchanged', async () => {
    resolve.mockResolvedValue({
      data: { kind: 'gs1_unmapped', parsed: { gtin: '07630031707048', lot: 'MFGP2', manufactureDate: '2025-03-24T00:00:00.000Z', expiryDate: '2030-03-23T00:00:00.000Z', serial: null, unsupportedAi: null } },
    });
    renderWorkspace();
    switchToCamera();
    mockScan('SOME-GS1-CODE');
    await waitFor(() => expect(screen.getByTestId('gs1-open-mapping')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-open-mapping'));
    await waitFor(() => expect(screen.getByTestId('gs1-create-product')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-create-product'));
    await waitFor(() => expect(screen.getByTestId('inventory-item-form-modal')).toBeTruthy());
    const modal = within(screen.getByTestId('inventory-item-form-modal'));

    expect(modal.getByTestId('gs1-package-details')).toBeTruthy();
    expect(modal.queryByTestId('hibc-package-details')).toBeNull();
    expect((modal.getByLabelText('inventory:itemForm.fields.gtin') as HTMLInputElement).value).toBe('07630031707048');
    expect(trackingSelect().value).toBe('LOT');
    expect(byId('opening-stock-lot')!.value).toBe('MFGP2');
  });
});

describe('EPIC-05-GS1-UDI-001 — permission gating on the two unknown-GTIN exits', () => {
  it('7. a PRACTITIONER (scan only) sees the unmapped state but is offered NO map/create action', async () => {
    mockUser = { id: 'me', role: 'PRACTITIONER', canAccessAllClinics: true };
    resolve.mockResolvedValue({ data: { kind: 'gs1_unmapped', parsed: PARSED } });

    renderWorkspace();
    switchToCamera();
    mockScan(RAW_UNKNOWN);

    await waitFor(() => expect(screen.getByTestId('gs1-unmapped-card')).toBeTruthy());
    expect(screen.queryByTestId('gs1-open-mapping')).toBeNull();
    expect(screen.getByTestId('gs1-resolve-denied')).toBeTruthy();
    // The decoded package data is still shown — reading a package is what
    // inventory.scan is FOR; only claiming what it is, is restricted.
    expect(screen.getByTestId('gs1-field-gtin').textContent).toBe(GTIN);
  });

  it('8. a WAREHOUSE_MANAGER may MAP but is not offered product CREATION (the two backend gates differ)', async () => {
    mockUser = { id: 'me', role: 'WAREHOUSE_MANAGER', canAccessAllClinics: true };
    resolve.mockResolvedValue({ data: { kind: 'gs1_unmapped', parsed: PARSED } });

    renderWorkspace();
    switchToCamera();
    mockScan(RAW_UNKNOWN);
    await waitFor(() => expect(screen.getByTestId('gs1-open-mapping')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-open-mapping'));

    await waitFor(() => expect(screen.getByTestId('gs1-map-confirm')).toBeTruthy());
    // POST /inventory is OWNER/ORG_ADMIN/SITE_MANAGER only — offering the
    // button would produce a 403 the operator cannot act on.
    expect(screen.queryByTestId('gs1-create-product')).toBeNull();
  });

  it('9. R5: "create product" opens the EXISTING product-creation form IN PLACE, carrying the canonical GTIN — no navigation, no rescan', async () => {
    resolve.mockResolvedValue({ data: { kind: 'gs1_unmapped', parsed: PARSED } });
    renderWorkspace();
    switchToCamera();
    mockScan(RAW_UNKNOWN);
    await waitFor(() => expect(screen.getByTestId('gs1-open-mapping')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-open-mapping'));
    await waitFor(() => expect(screen.getByTestId('gs1-create-product')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-create-product'));

    // R5: this exit no longer navigates away from the scan surface — the
    // mapping detour must not cost the operator the parsed package context.
    expect(navigateSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId('inventory-item-form-modal')).toBeTruthy());
    const form = within(screen.getByTestId('inventory-item-form-modal'));
    expect((form.getByLabelText('inventory:itemForm.fields.gtin') as HTMLInputElement).value).toBe(GTIN);
  });

  it('10. the pre-GS1 "unknown barcode" handoff is unchanged for a non-GS1 code (no regression)', async () => {
    resolve.mockResolvedValue({ data: { kind: 'not_found' } });
    renderWorkspace();
    switchToCamera();
    mockScan('PLAIN-UNKNOWN-CODE');
    await waitFor(() => expect(screen.getByText('inventory:scan.result.createItem')).toBeTruthy());
    fireEvent.click(screen.getByText('inventory:scan.result.createItem'));
    expect(navigateSpy).toHaveBeenCalledWith('/inventory?action=new-item&barcode=PLAIN-UNKNOWN-CODE');
  });
});

/**
 * EPIC-05-GS1-UDI-001-R5 — the create-product continuation. Field-level
 * behavior of the form itself (name default/editable, the read-only
 * context panel, no-guessing) is covered in isolation by
 * InventoryItemFormModal.vitest.test.tsx; this describe block proves the
 * things ONLY the full ScanWorkspace wiring can: the row/state hand-off
 * after creation, that creation alone never touches stock, and that
 * cancel/failure/duplicate all leave the operator able to continue without
 * a second scan.
 */
describe('EPIC-05-GS1-UDI-001-R5 — unknown-GTIN create-product continuation', () => {
  async function openCreateForm() {
    resolve.mockResolvedValue({ data: { kind: 'gs1_unmapped', parsed: PARSED } });
    const rendered = renderWorkspace();
    switchToCamera();
    mockScan(RAW_UNKNOWN);
    await waitFor(() => expect(screen.getByTestId('gs1-open-mapping')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-open-mapping'));
    await waitFor(() => expect(screen.getByTestId('gs1-create-product')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-create-product'));
    await waitFor(() => expect(screen.getByTestId('inventory-item-form-modal')).toBeTruthy());
    return rendered;
  }

  it('25. success advances straight into the receive step with the SAME parsed package — no second scan, no stock before confirmation', async () => {
    inventoryCreate.mockResolvedValue({ data: { id: 'item-new', name: '08056591012382', gtin: GTIN } });
    await openCreateForm();

    fireEvent.click(within(screen.getByTestId('inventory-item-form-modal')).getByText('common:save'));

    await waitFor(() => expect(inventoryCreate).toHaveBeenCalledTimes(1));
    // Creating the item is not, itself, a receipt.
    expect(batchReceive).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId('gs1-receive-modal')).toBeTruthy());
    // The scanner never fired again for any of this.
    expect(resolve).toHaveBeenCalledTimes(1);

    const receiveModal = within(screen.getByTestId('gs1-receive-modal'));
    expect(receiveModal.getByTestId('gs1-field-lot').textContent).toBe('LOT-77');
    expect(receiveModal.getByTestId('gs1-field-manufactureDate').textContent).toBe('2024-01-15');
    expect(receiveModal.getByTestId('gs1-field-expiryDate').textContent).toBe('2027-03-31');

    // Only the explicit receive confirmation may create stock.
    fireEvent.click(receiveModal.getByTestId('gs1-receive-confirm'));
    await waitFor(() => expect(batchReceive).toHaveBeenCalledTimes(1));
    const [itemId, payload] = batchReceive.mock.calls[0];
    expect(itemId).toBe('item-new');
    expect(payload.lotNo).toBe('LOT-77');
  });

  it('26. cancelling create makes no request and returns to the unknown-GTIN result — the operator can act again without rescanning', async () => {
    await openCreateForm();

    fireEvent.click(within(screen.getByTestId('inventory-item-form-modal')).getByText('common:cancel'));

    expect(inventoryCreate).not.toHaveBeenCalled();
    expect(batchReceive).not.toHaveBeenCalled();
    expect(screen.queryByTestId('inventory-item-form-modal')).toBeNull();
    // The row is still exactly where it was — gs1_unmapped, same decoded data.
    await waitFor(() => expect(screen.getByTestId('gs1-unmapped-card')).toBeTruthy());
    expect(screen.getByTestId('gs1-field-gtin').textContent).toBe(GTIN);

    // And the operator can choose an exit again, with no second scan.
    fireEvent.click(screen.getByTestId('gs1-open-mapping'));
    await waitFor(() => expect(screen.getByTestId('gs1-mapping-modal')).toBeTruthy());
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('27. a create failure shows the translated error, creates nothing, and keeps the scan context available to retry', async () => {
    inventoryCreate.mockRejectedValue({ response: { data: { error: 'server exploded' } } });
    await openCreateForm();

    fireEvent.click(within(screen.getByTestId('inventory-item-form-modal')).getByText('common:save'));

    await waitFor(() => expect(screen.getByText('inventory:errors.saveFailed')).toBeTruthy());
    // Still open — the operator can fix and retry without leaving the page.
    expect(screen.getByTestId('inventory-item-form-modal')).toBeTruthy();
    expect(batchReceive).not.toHaveBeenCalled();
    expect(screen.queryByTestId('gs1-receive-modal')).toBeNull();
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('28. a duplicate/race GTIN (409) is shown as a translated message, never the raw server text, and creates nothing', async () => {
    inventoryCreate.mockRejectedValue({
      response: { data: { code: 'INVENTORY_GTIN_ALREADY_MAPPED', error: 'raw server text that must not reach the UI' } },
    });
    await openCreateForm();

    fireEvent.click(within(screen.getByTestId('inventory-item-form-modal')).getByText('common:save'));

    await waitFor(() => expect(screen.getByText('inventory:scan.gs1.errors.gtinAlreadyMapped')).toBeTruthy());
    expect(screen.queryByText(/raw server text/)).toBeNull();
    expect(batchReceive).not.toHaveBeenCalled();
  });

  it('29. the operator-edited product name is exactly what gets sent to the create call — no guessing, no silent revert', async () => {
    inventoryCreate.mockResolvedValue({ data: { id: 'item-new', name: 'Megagen Implant 4.0x10', gtin: GTIN } });
    await openCreateForm();

    const form = within(screen.getByTestId('inventory-item-form-modal'));
    fireEvent.change(form.getByLabelText(/inventory:itemForm.fields.name/), { target: { value: 'Megagen Implant 4.0x10' } });
    fireEvent.click(form.getByText('common:save'));

    await waitFor(() => expect(inventoryCreate).toHaveBeenCalledTimes(1));
    expect(inventoryCreate.mock.calls[0][0].name).toBe('Megagen Implant 4.0x10');
    expect(inventoryCreate.mock.calls[0][0].gtin).toBe(GTIN);
    expect(inventoryCreate.mock.calls[0][0].barcode).toBeNull();
  });

  it('30. success advances to receipt exactly once, with no duplicate-close/state-transition warning, and the parsed context is preserved', async () => {
    // Controller review: InventoryItemFormModal already closes itself
    // (calls its own onClose) right after onSave resolves. handleGs1ItemCreated
    // must not ALSO clear gs1CreateRowKey — that would be a redundant second
    // close of the same modal instance. This proves the OBSERVABLE contract:
    // exactly one create call, exactly one receive modal, no React warning
    // about an update after unmount or outside act (the class of bug a
    // double state-transition on the same close would actually produce).
    inventoryCreate.mockResolvedValue({ data: { id: 'item-new', name: GTIN, gtin: GTIN } });
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await openCreateForm();
      fireEvent.click(within(screen.getByTestId('inventory-item-form-modal')).getByText('common:save'));

      await waitFor(() => expect(screen.getByTestId('gs1-receive-modal')).toBeTruthy());
      expect(inventoryCreate).toHaveBeenCalledTimes(1);
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('inventory-item-form-modal')).toBeNull();
      const receiveModal = within(screen.getByTestId('gs1-receive-modal'));
      expect(receiveModal.getByTestId('gs1-field-lot').textContent).toBe('LOT-77');
      expect(receiveModal.getByTestId('gs1-field-manufactureDate').textContent).toBe('2024-01-15');
      expect(receiveModal.getByTestId('gs1-field-expiryDate').textContent).toBe('2027-03-31');

      const warnings = consoleErrorSpy.mock.calls.map((c) => String(c[0]));
      expect(warnings.some((w) => w.includes('not wrapped in act'))).toBe(false);
      expect(warnings.some((w) => w.includes('unmounted component'))).toBe(false);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  /**
   * Controller review — clinic-scoped unit picklist staleness (A–E). Units
   * are clinic-scoped UI data; the original effect depended only on
   * `gs1CreateRowKey`, so a clinic switch while the modal was open (or
   * between separate openings) could leave a PRIOR clinic's units visible.
   */
  describe('clinic-scoped unit picklist for the create form', () => {
    it('A. opening the create form fetches units for the CURRENTLY selected clinic', async () => {
      inventoryUnitGetAll.mockResolvedValueOnce({ data: [{ id: 'u-a', name: 'Kutu A', abbreviation: 'kutuA', isActive: true }] });
      await openCreateForm();
      await waitFor(() => expect(unitOptionTexts()).toContain('Kutu A (kutuA)'));
      expect(inventoryUnitGetAll).toHaveBeenCalledTimes(1);
    });

    it('B. switching clinics while the create form is still open refetches units for the NEW clinic', async () => {
      inventoryUnitGetAll
        .mockResolvedValueOnce({ data: [{ id: 'u-a', name: 'Kutu A', abbreviation: 'kutuA', isActive: true }] })
        .mockResolvedValueOnce({ data: [{ id: 'u-b', name: 'Kutu B', abbreviation: 'kutuB', isActive: true }] });
      const { rerender } = await openCreateForm();
      await waitFor(() => expect(unitOptionTexts()).toContain('Kutu A (kutuA)'));

      mockSelectedClinicId = 'clinic-2';
      rerenderWorkspace(rerender);

      await waitFor(() => expect(inventoryUnitGetAll).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(unitOptionTexts()).toContain('Kutu B (kutuB)'));
      expect(unitOptionTexts()).not.toContain('Kutu A (kutuA)');
    });

    it('C. a LATE response from the clinic just switched away from can never overwrite the current clinic\'s units', async () => {
      let resolveClinicA: ((v: unknown) => void) | undefined;
      inventoryUnitGetAll
        .mockImplementationOnce(() => new Promise((res) => { resolveClinicA = res; }))
        .mockResolvedValueOnce({ data: [{ id: 'u-b', name: 'Kutu B', abbreviation: 'kutuB', isActive: true }] });

      const { rerender } = await openCreateForm();
      // Clinic A's fetch is still pending (deliberately never resolved yet)
      // when the operator switches to clinic B.
      mockSelectedClinicId = 'clinic-2';
      rerenderWorkspace(rerender);
      await waitFor(() => expect(unitOptionTexts()).toContain('Kutu B (kutuB)'));

      // The stale clinic-A response finally arrives. If the effect's
      // cancellation guard were missing, this would silently replace
      // clinic B's units with clinic A's.
      resolveClinicA?.({ data: [{ id: 'u-a', name: 'Kutu A', abbreviation: 'kutuA', isActive: true }] });
      await waitFor(() => expect(unitOptionTexts()).toContain('Kutu B (kutuB)'));
      expect(unitOptionTexts()).not.toContain('Kutu A (kutuA)');
    });

    it('D/E. closing the create form clears its units, and reopening performs a fresh fetch rather than showing the prior session\'s stale ones', async () => {
      let resolveReopenFetch: ((v: unknown) => void) | undefined;
      inventoryUnitGetAll
        .mockResolvedValueOnce({ data: [{ id: 'u-a', name: 'Kutu A', abbreviation: 'kutuA', isActive: true }] })
        .mockImplementationOnce(() => new Promise((res) => { resolveReopenFetch = res; }));

      await openCreateForm();
      await waitFor(() => expect(unitOptionTexts()).toContain('Kutu A (kutuA)'));

      // D. Close — the row is untouched (still gs1_unmapped, per test 26).
      fireEvent.click(within(screen.getByTestId('inventory-item-form-modal')).getByText('common:cancel'));
      expect(screen.queryByTestId('inventory-item-form-modal')).toBeNull();

      // E. Reopen the SAME row's create form, with no rescan.
      fireEvent.click(screen.getByTestId('gs1-open-mapping'));
      await waitFor(() => expect(screen.getByTestId('gs1-create-product')).toBeTruthy());
      fireEvent.click(screen.getByTestId('gs1-create-product'));
      await waitFor(() => expect(screen.getByTestId('inventory-item-form-modal')).toBeTruthy());

      // Before the fresh fetch resolves, the PRIOR session's units must
      // already be gone — proof the close cleared them synchronously rather
      // than leaving them to be silently overwritten once the new fetch lands.
      expect(unitOptionTexts()).not.toContain('Kutu A (kutuA)');
      expect(inventoryUnitGetAll).toHaveBeenCalledTimes(2);

      resolveReopenFetch?.({ data: [{ id: 'u-c', name: 'Kutu C', abbreviation: 'kutuC', isActive: true }] });
      await waitFor(() => expect(unitOptionTexts()).toContain('Kutu C (kutuC)'));
    });
  });
});

/**
 * EPIC-05-GS1-UDI-002-R2 (controller review, PR #693) — DOUBLE-RECEIPT RISK.
 * If the operator already typed a full opening batch on create,
 * `POST /inventory` already created the item + its first `InventoryBatch` +
 * the opening `InventoryTransaction` and incremented stock. The pre-existing
 * `handleGs1ItemCreated` unconditionally opened a follow-up `Gs1ReceiveModal`
 * anyway — defaulting to quantity 1 against a NEW `requestId`, which
 * `POST /inventory/items/:itemId/batches` intentionally accepts as a
 * legitimate repeat delivery of the same lot. An operator who confirmed that
 * second modal would receive the SAME physical package twice. The fix
 * (`wasOpeningStockReceivedOnCreate`, decided from the actual submitted
 * payload, never from `trackingType` alone) must suppress the follow-up
 * step exactly when — and only when — the create call already received
 * stock; test 25/30 above already pin the complementary case (no opening
 * quantity -> the follow-up step is still required).
 */
describe('EPIC-05-GS1-UDI-002-R2 — controller review: post-create receive continuation is conditional on already-received opening stock', () => {
  async function openCreateFormWithPackage(parsed: Gs1Parsed) {
    resolve.mockResolvedValue({ data: { kind: 'gs1_unmapped', parsed } });
    const rendered = renderWorkspace();
    switchToCamera();
    mockScan(RAW_UNKNOWN);
    await waitFor(() => expect(screen.getByTestId('gs1-open-mapping')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-open-mapping'));
    await waitFor(() => expect(screen.getByTestId('gs1-create-product')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-create-product'));
    await waitFor(() => expect(screen.getByTestId('inventory-item-form-modal')).toBeTruthy());
    return rendered;
  }

  /** The exact production Straumann package from the controller's acceptance report. */
  const PRODUCTION_PACKAGE: Gs1Parsed = {
    gtin: '07630031707048',
    lot: 'MFGP2',
    manufactureDate: '2025-03-24T00:00:00.000Z',
    expiryDate: '2030-03-23T00:00:00.000Z',
    serial: null,
    unsupportedAi: null,
  };

  const SERIALIZED_PACKAGE: Gs1Parsed = {
    gtin: '08000000000027',
    lot: null,
    manufactureDate: null,
    expiryDate: null,
    serial: 'SN-990011',
    unsupportedAi: null,
  };

  const GTIN_ONLY_PACKAGE: Gs1Parsed = {
    gtin: '09000000000024',
    lot: null,
    manufactureDate: null,
    expiryDate: null,
    serial: null,
    unsupportedAi: null,
  };

  it('1. the exact production package with a 5-unit opening batch on create does not re-open the receive step', async () => {
    inventoryCreate.mockResolvedValue({ data: { id: 'item-new', name: 'Straumann', gtin: PRODUCTION_PACKAGE.gtin } });
    await openCreateFormWithPackage(PRODUCTION_PACKAGE);

    const form = within(screen.getByTestId('inventory-item-form-modal'));
    fireEvent.change(form.getByLabelText('inventory:itemForm.fields.openingStock'), { target: { value: '5' } });
    fireEvent.click(form.getByText('common:save'));

    await waitFor(() => expect(inventoryCreate).toHaveBeenCalledTimes(1));
    expect(inventoryCreate.mock.calls[0][0].openingBatch).toMatchObject({ quantity: 5, lotNumber: 'MFGP2' });
    await waitFor(() => expect(inventoryGetById).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('gs1-receive-modal')).toBeNull();
    expect(batchReceive).not.toHaveBeenCalled();
  });

  it('3. a SERIALIZED create with opening quantity 1 does not re-open the receive step', async () => {
    inventoryCreate.mockResolvedValue({ data: { id: 'item-new', name: 'Serialized device', gtin: SERIALIZED_PACKAGE.gtin } });
    await openCreateFormWithPackage(SERIALIZED_PACKAGE);

    const form = within(screen.getByTestId('inventory-item-form-modal'));
    fireEvent.change(form.getByLabelText('inventory:itemForm.openingStock.fields.unitCount'), { target: { value: '1' } });
    fireEvent.click(form.getByText('common:save'));

    await waitFor(() => expect(inventoryCreate).toHaveBeenCalledTimes(1));
    expect(inventoryCreate.mock.calls[0][0].openingBatch).toMatchObject({ quantity: 1, serialNumber: 'SN-990011' });
    await waitFor(() => expect(inventoryGetById).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('gs1-receive-modal')).toBeNull();
    expect(batchReceive).not.toHaveBeenCalled();
  });

  it('4. a GTIN-only QUANTITY create with currentStock > 0 does not re-open the receive step', async () => {
    inventoryCreate.mockResolvedValue({ data: { id: 'item-new', name: 'Quantity item', gtin: GTIN_ONLY_PACKAGE.gtin } });
    await openCreateFormWithPackage(GTIN_ONLY_PACKAGE);

    const form = within(screen.getByTestId('inventory-item-form-modal'));
    fireEvent.change(form.getByLabelText('inventory:itemForm.fields.openingStock'), { target: { value: '3' } });
    fireEvent.click(form.getByText('common:save'));

    await waitFor(() => expect(inventoryCreate).toHaveBeenCalledTimes(1));
    expect(inventoryCreate.mock.calls[0][0].openingBatch).toBeUndefined();
    expect(inventoryCreate.mock.calls[0][0].currentStock).toBe(3);
    await waitFor(() => expect(inventoryGetById).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('gs1-receive-modal')).toBeNull();
    expect(batchReceive).not.toHaveBeenCalled();
  });

  it('6. R1 regression: an opening-batch create under a non-home selected clinic still writes to the selected clinic and still skips the follow-up receive step', async () => {
    mockSelectedClinicId = 'clinic-2';
    inventoryCreate.mockResolvedValue({ data: { id: 'item-new', name: 'Straumann', gtin: PRODUCTION_PACKAGE.gtin, clinicId: 'clinic-2' } });
    await openCreateFormWithPackage(PRODUCTION_PACKAGE);

    const form = within(screen.getByTestId('inventory-item-form-modal'));
    fireEvent.change(form.getByLabelText('inventory:itemForm.fields.openingStock'), { target: { value: '5' } });
    fireEvent.click(form.getByText('common:save'));

    await waitFor(() => expect(inventoryCreate).toHaveBeenCalledTimes(1));
    expect(inventoryCreate.mock.calls[0][0].clinicId).toBe('clinic-2');
    expect(inventoryCreate.mock.calls[0][0].openingBatch).toMatchObject({ quantity: 5 });
    await waitFor(() => expect(inventoryGetById).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('gs1-receive-modal')).toBeNull();
    expect(batchReceive).not.toHaveBeenCalled();
  });
});

/**
 * EPIC-05-GS1-UDI-001-R2 — production regression: a real DataMatrix whose
 * FNC1/ASCII-GS separator did not survive decode was showing "Bu barkod
 * sistemde kayıtlı değil" (kind: not_found) with the whole raw element
 * string dumped into the legacy Barcode field. The backend fix
 * (server/src/services/inventory/scanResolver.ts's recoverableGs1Fields)
 * now answers a boundary-loss decode with `gs1_unmapped` and a GTIN-only
 * `parsed` (lot/dates genuinely absent, never invented) instead of
 * `not_found`. This suite proves the FRONTEND needed no changes to render
 * that correctly — the existing gs1_unmapped surface and the existing
 * GTIN-only create-product deep link already do the right thing once the
 * backend stops discarding the GTIN.
 */
describe('EPIC-05-GS1-UDI-001-R2 — a real carrier with a lost GS1 group separator is recognized as GS1/UDI, not a raw barcode', () => {
  const REAL_CARRIER_RAW = `01${GTIN}10LOT20242401152703310912`; // no GS anywhere — mirrors the production decode
  /** What the R2 backend fix returns for this shape: GTIN only, nothing invented. */
  const PARTIAL_PARSED: Gs1Parsed = {
    gtin: GTIN,
    lot: null,
    manufactureDate: null,
    expiryDate: null,
    serial: null,
    unsupportedAi: null,
  };

  it('21. is shown as GS1/UDI "not mapped" (gs1_unmapped), never the generic not_found state', async () => {
    resolve.mockResolvedValue({ data: { kind: 'gs1_unmapped', parsed: PARTIAL_PARSED } });
    renderWorkspace();
    switchToCamera();
    mockScan(REAL_CARRIER_RAW);

    await waitFor(() => expect(screen.getByTestId('gs1-unmapped-card')).toBeTruthy());
    expect(screen.queryByText('inventory:scan.result.notFoundTitle')).toBeNull();
    expect(screen.getByTestId('gs1-field-gtin').textContent).toBe(GTIN);
  });

  it('22. the fields that could not be decoded are OMITTED, never rendered as invented/blank values', async () => {
    resolve.mockResolvedValue({ data: { kind: 'gs1_unmapped', parsed: PARTIAL_PARSED } });
    renderWorkspace();
    switchToCamera();
    mockScan(REAL_CARRIER_RAW);

    await waitFor(() => expect(screen.getByTestId('gs1-unmapped-card')).toBeTruthy());
    expect(screen.queryByTestId('gs1-field-lot')).toBeNull();
    expect(screen.queryByTestId('gs1-field-manufactureDate')).toBeNull();
    expect(screen.queryByTestId('gs1-field-expiryDate')).toBeNull();
  });

  it('23. "create product" still carries ONLY the canonical GTIN — never the raw multi-AI carrier string that used to land in the legacy Barcode field', async () => {
    resolve.mockResolvedValue({ data: { kind: 'gs1_unmapped', parsed: PARTIAL_PARSED } });
    renderWorkspace();
    switchToCamera();
    mockScan(REAL_CARRIER_RAW);

    await waitFor(() => expect(screen.getByTestId('gs1-open-mapping')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-open-mapping'));
    await waitFor(() => expect(screen.getByTestId('gs1-create-product')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-create-product'));

    // R5: no navigation at all — see test 9. The regression this test exists
    // to catch: the raw carrier string must never reach the legacy barcode field.
    expect(navigateSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId('inventory-item-form-modal')).toBeTruthy());
    const form = within(screen.getByTestId('inventory-item-form-modal'));
    expect((form.getByLabelText('inventory:itemForm.fields.gtin') as HTMLInputElement).value).toBe(GTIN);
    expect((form.getByLabelText('inventory:itemForm.fields.barcode') as HTMLInputElement).value).toBe('');
  });

  it('24. once mapped, the SAME row resolves as an ordinary identified item — the partial package data still shown, still nothing invented', async () => {
    resolve.mockResolvedValue({ data: { kind: 'gs1_unmapped', parsed: PARTIAL_PARSED } });
    mapGtin.mockResolvedValue({ data: { item: { id: 'item-existing', name: 'Mevcut Ürün', gtin: GTIN }, alreadyMapped: false } });

    renderWorkspace();
    switchToCamera();
    mockScan(REAL_CARRIER_RAW);
    await waitFor(() => expect(screen.getByTestId('gs1-open-mapping')).toBeTruthy());
    fireEvent.click(screen.getByTestId('gs1-open-mapping'));
    await waitFor(() => expect(screen.getByTestId('gs1-map-confirm')).toBeTruthy());
    fireEvent.click(screen.getByTestId('mock-select-inventory:scan.gs1.mapToExisting'));
    fireEvent.click(screen.getByTestId('gs1-map-confirm'));

    await waitFor(() => expect(mapGtin).toHaveBeenCalledWith(GTIN, 'item-existing'));
    await waitFor(() => expect(screen.getByTestId('gs1-receive-modal')).toBeTruthy());
    const modal = within(screen.getByTestId('gs1-receive-modal'));
    expect(modal.getByTestId('gs1-field-gtin').textContent).toBe(GTIN);
    expect(modal.queryByTestId('gs1-field-lot')).toBeNull();
  });
});

describe('EPIC-05-GS1-UDI-001 — the new-item deep link carries the GTIN and does not leak it', () => {
  /**
   * PR-review regression. `Inventory.tsx` owns the ?action=new-item prefill
   * state; its close handler cleared `barcode` but not `gtin`, so a stale GTIN
   * could prefill the NEXT new-item form and map a product to an identity
   * nobody scanned for it.
   *
   * Asserted as a source regression rather than by mounting Inventory.tsx:
   * that page pulls in a dozen modals and contexts, and the property at stake
   * is exactly "both setters appear in the same close handler" — which is what
   * is read here. The complementary behaviour (the link is BUILT with the
   * gtin) is covered by test 9 above, against the real component.
   */
  it('20. the ItemFormModal close handler clears BOTH prefills, so a GTIN cannot leak into the next form', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const url = await import('node:url');
    // __dirname is undefined in a tsx/ESM vitest module — resolve from import.meta.
    const here = path.dirname(url.fileURLToPath(import.meta.url));
    // Normalized to LF first: working copies here are CRLF on Windows, and a
    // line-sensitive match against raw CRLF source silently misses.
    const src = fs.readFileSync(path.resolve(here, '../../Inventory.tsx'), 'utf8').replace(/\r\n/g, '\n');

    const match = src.match(/onClose=\{\(\) => \{ setShowItemForm\(false\);[^}]*\}\}/);
    expect(match, 'the ItemFormModal close handler was not found — update this regression').toBeTruthy();
    const handler = match![0];
    expect(handler).toContain("setNewItemPrefillBarcode('')");
    expect(handler).toContain("setNewItemPrefillGtin('')");
  });
});

describe('EPIC-05-GS1-UDI-001 — pure helpers', () => {
  it('11. buildGs1ReceivePayload takes lot identity ONLY from the package and operational values ONLY from the form', () => {
    const payload = buildGs1ReceivePayload({
      parsed: { ...PARSED, serial: 'SER-1' },
      rawCode: RAW_UNKNOWN,
      values: { quantity: '3', unitCost: '19.5', supplierId: 'sup-1', notes: '  note  ' },
      requestId: 'req-abcdefgh',
    });
    expect('error' in payload).toBe(false);
    if ('error' in payload) return;
    expect(payload.lotNo).toBe('LOT-77');
    expect(payload.serialNo).toBe('SER-1');
    expect(payload.manufactureDate).toBe('2024-01-15T00:00:00.000Z');
    expect(payload.expiryDate).toBe('2027-03-31T00:00:00.000Z');
    expect(payload.quantity).toBe(3);
    expect(payload.unitCost).toBe(19.5);
    expect(payload.supplierId).toBe('sup-1');
    expect(payload.notes).toBe('note');
  });

  it('12. empty optional fields are OMITTED, not sent as empty strings the backend would reject', () => {
    const payload = buildGs1ReceivePayload({
      parsed: { gtin: GTIN, lot: null, manufactureDate: null, expiryDate: null, serial: null, unsupportedAi: null },
      rawCode: 'X',
      values: { quantity: '1', unitCost: '', supplierId: '', notes: '   ' },
      requestId: 'req-abcdefgh',
    });
    if ('error' in payload) throw new Error('unexpected error result');
    expect('lotNo' in payload).toBe(false);
    expect('expiryDate' in payload).toBe(false);
    expect('manufactureDate' in payload).toBe(false);
    expect('unitCost' in payload).toBe(false);
    expect('supplierId' in payload).toBe(false);
    expect('notes' in payload).toBe(false);
  });

  it('13. a non-positive or non-numeric quantity is refused before any request is built', () => {
    for (const quantity of ['0', '-4', '', 'abc']) {
      const payload = buildGs1ReceivePayload({
        parsed: PARSED, rawCode: 'X', values: { quantity, unitCost: '', supplierId: '', notes: '' }, requestId: 'req-abcdefgh',
      });
      expect('error' in payload).toBe(true);
    }
  });

  it('14. dates render from UTC parts, so a negative-offset timezone cannot shift an expiry a day early', () => {
    expect(formatGs1Date('2027-03-31T00:00:00.000Z')).toBe('2027-03-31');
    expect(formatGs1Date('2024-02-29T00:00:00.000Z')).toBe('2024-02-29');
    expect(formatGs1Date(null)).toBeNull();
    expect(formatGs1Date('not-a-date')).toBeNull();
  });

  it('15. absent AIs are omitted from the display rather than rendered as empty rows', () => {
    const rows = gs1DisplayRows({ gtin: GTIN, lot: null, manufactureDate: null, expiryDate: null, serial: null, unsupportedAi: null });
    expect(rows.map((r) => r.key)).toEqual(['inventory:scan.gs1.gtin']);
    expect(gs1DisplayRows(null)).toEqual([]);
  });

  it('16. a minted requestId matches the backend STOCK_MOVEMENT_REQUEST_ID_PATTERN', () => {
    for (let i = 0; i < 20; i += 1) {
      expect(newGs1RequestId()).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    }
  });

  describe('INV-E2E-177-RECEIVE-001 — gs1LotExpiryNeedsVerification / resolveGs1LotIdentity / labelVerified passthrough', () => {
    it('18. a lot with a resolved expiry needs NO verification — the separator-present control case', () => {
      const identity = resolveGs1LotIdentity(PARSED); // PARSED has lot AND expiryDate
      expect(identity).toEqual({ lotNo: 'LOT-77', expiryDate: '2027-03-31T00:00:00.000Z' });
      expect(gs1LotExpiryNeedsVerification(identity)).toBe(false);
    });

    it('19. a lot with NO resolved expiry needs verification — the lost-separator/merged-LOT shape, and the genuinely dateless shape alike', () => {
      const merged = resolveGs1LotIdentity({ ...PARSED, lot: 'TESTLOT17281031', expiryDate: null });
      expect(gs1LotExpiryNeedsVerification(merged)).toBe(true);

      const dateless = resolveGs1LotIdentity({ ...PARSED, expiryDate: null });
      expect(gs1LotExpiryNeedsVerification(dateless)).toBe(true);
    });

    it('20. no lot at all needs no verification — there is nothing ambiguous to confirm', () => {
      const noLot = resolveGs1LotIdentity({ ...PARSED, lot: null });
      expect(gs1LotExpiryNeedsVerification(noLot)).toBe(false);
    });

    it('21. resolveGs1LotIdentity falls back to hibcParsed with the SAME precedence buildGs1ReceivePayload uses', () => {
      const identity = resolveGs1LotIdentity(null, { ...HIBC_PARSED, lot: 'H-LOT', expiryDate: null });
      expect(identity).toEqual({ lotNo: 'H-LOT', expiryDate: null });
      expect(gs1LotExpiryNeedsVerification(identity)).toBe(true);
    });

    it('22. buildGs1ReceivePayload omits labelVerified when not passed, and includes it as literal true when passed', () => {
      const base = {
        parsed: { ...PARSED, expiryDate: null },
        rawCode: 'X',
        values: { quantity: '1', unitCost: '', supplierId: '', notes: '' },
        requestId: 'req-abcdefgh',
      };
      const withoutFlag = buildGs1ReceivePayload(base);
      if ('error' in withoutFlag) throw new Error('unexpected error result');
      expect('labelVerified' in withoutFlag).toBe(false);

      const withFlag = buildGs1ReceivePayload({ ...base, labelVerified: true });
      if ('error' in withFlag) throw new Error('unexpected error result');
      expect(withFlag.labelVerified).toBe(true);
      // The lot string itself is NEVER split or altered — the merged read
      // reaches the payload byte-for-byte, exactly as gs1.ts decoded it.
      expect(withFlag.lotNo).toBe('LOT-77');
    });
  });

  it('H-E. buildGs1ReceivePayload takes lot/serial from hibcParsed when parsed is absent, and omits both dates when HIBC decoded none', () => {
    const payload = buildGs1ReceivePayload({
      parsed: null,
      hibcParsed: HIBC_PARSED,
      rawCode: RAW_HIBC,
      values: { quantity: '2', unitCost: '', supplierId: '', notes: '' },
      requestId: 'req-abcdefgh',
    });
    if ('error' in payload) throw new Error('unexpected error result');
    expect(payload.serialNo).toBe('SER-9');
    expect('lotNo' in payload).toBe(false);
    expect('manufactureDate' in payload).toBe(false);
    expect('expiryDate' in payload).toBe(false);
    expect(payload.manufacturerBarcode).toBe(RAW_HIBC);
  });

  it('H-E2 (EPIC-05-AIDC-001E-R1). buildGs1ReceivePayload takes expiryDate from hibcParsed when parsed is absent', () => {
    const payload = buildGs1ReceivePayload({
      parsed: null,
      hibcParsed: HIBC_PARSED_DATED,
      rawCode: RAW_HIBC_DATED,
      values: { quantity: '2', unitCost: '', supplierId: '', notes: '' },
      requestId: 'req-abcdefgh',
    });
    if ('error' in payload) throw new Error('unexpected error result');
    expect(payload.serialNo).toBe('SER-9');
    expect(payload.expiryDate).toBe('2027-12-31T00:00:00.000Z');
    expect('manufactureDate' in payload).toBe(false);
  });

  it('H-E3 (EPIC-05-AIDC-001E-R2). buildGs1ReceivePayload takes manufactureDate AND expiryDate from hibcParsed (a /16D + /14D supplemental package)', () => {
    const payload = buildGs1ReceivePayload({
      parsed: null,
      hibcParsed: HIBC_PARSED_SUPPLEMENTAL,
      rawCode: RAW_HIBC_SUPPLEMENTAL,
      values: { quantity: '2', unitCost: '', supplierId: '', notes: '' },
      requestId: 'req-abcdefgh',
    });
    if ('error' in payload) throw new Error('unexpected error result');
    expect(payload.lotNo).toBe('LOT-9');
    expect(payload.manufactureDate).toBe('2024-01-15T00:00:00.000Z');
    expect(payload.expiryDate).toBe('2027-03-31T00:00:00.000Z');
  });

  it('H-E4 (EPIC-05-AIDC-001E-R2). hibcParsed.quantity is package metadata ONLY — it never reaches the receive payload\'s quantity, which always comes from the operator-entered form value', () => {
    const payload = buildGs1ReceivePayload({
      parsed: null,
      hibcParsed: { ...HIBC_PARSED, quantity: 10 },
      rawCode: RAW_HIBC,
      values: { quantity: '2', unitCost: '', supplierId: '', notes: '' },
      requestId: 'req-abcdefgh',
    });
    if ('error' in payload) throw new Error('unexpected error result');
    expect(payload.quantity).toBe(2);
  });

  it('H-F. a HIBC lot (not serial) reaches lotNo the same way GS1\'s lot does', () => {
    const payload = buildGs1ReceivePayload({
      parsed: null,
      hibcParsed: { ...HIBC_PARSED, lot: 'LOT-9', serial: null },
      rawCode: RAW_HIBC,
      values: { quantity: '1', unitCost: '', supplierId: '', notes: '' },
      requestId: 'req-abcdefgh',
    });
    if ('error' in payload) throw new Error('unexpected error result');
    expect(payload.lotNo).toBe('LOT-9');
    expect('serialNo' in payload).toBe(false);
  });

  it('H-G. parsed (GS1) wins over hibcParsed when both are somehow present — mutual exclusivity is enforced by the classifier, this is just the tie-break', () => {
    const payload = buildGs1ReceivePayload({
      parsed: { ...PARSED, serial: 'GS1-SER' },
      hibcParsed: HIBC_PARSED_DATED,
      rawCode: 'X',
      values: { quantity: '1', unitCost: '', supplierId: '', notes: '' },
      requestId: 'req-abcdefgh',
    });
    if ('error' in payload) throw new Error('unexpected error result');
    expect(payload.serialNo).toBe('GS1-SER');
    expect(payload.lotNo).toBe('LOT-77');
    // The GS1 expiry must win over the HIBC one.
    expect(payload.expiryDate).toBe('2027-03-31T00:00:00.000Z');
  });

  it('H-H. hibcDisplayRows always shows LIC/PCN/UOM (the primary structure is never partial), and omits lot/serial/expiry/manufactureDate/quantity when absent', () => {
    const rows = hibcDisplayRows({
      lic: 'A123', pcn: 'PCN0', unitOfMeasure: '1', lot: null, serial: null,
      expiryDate: null, manufactureDate: null, quantity: null,
    });
    expect(rows.map((r) => r.key)).toEqual([
      'inventory:scan.hibc.lic',
      'inventory:scan.hibc.pcn',
      'inventory:scan.hibc.unitOfMeasure',
    ]);
    expect(hibcDisplayRows(HIBC_PARSED).map((r) => r.key)).toContain('inventory:scan.hibc.serial');
    expect(hibcDisplayRows(HIBC_PARSED).map((r) => r.key)).not.toContain('inventory:scan.hibc.expiryDate');
    expect(hibcDisplayRows(HIBC_PARSED_DATED).map((r) => r.key)).toContain('inventory:scan.hibc.expiryDate');
    expect(hibcDisplayRows(null)).toEqual([]);
  });

  it('H-K (EPIC-05-AIDC-001E-R2). hibcDisplayRows shows manufactureDate and quantity when hibc.ts decoded a /16D or /Q supplemental field, formatted as a calendar date / plain number', () => {
    const rows = hibcDisplayRows(HIBC_PARSED_SUPPLEMENTAL);
    const byKey = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    expect(byKey['inventory:scan.hibc.manufactureDate']).toBe('2024-01-15');
    expect(byKey['inventory:scan.hibc.expiryDate']).toBe('2027-03-31');
    expect(hibcDisplayRows(HIBC_PARSED).map((r) => r.key)).not.toContain('inventory:scan.hibc.manufactureDate');

    const withQuantity = hibcDisplayRows({ ...HIBC_PARSED, quantity: 10 });
    expect(withQuantity.find((r) => r.key === 'inventory:scan.hibc.quantity')?.value).toBe('10');
    expect(hibcDisplayRows(HIBC_PARSED).map((r) => r.key)).not.toContain('inventory:scan.hibc.quantity');
  });
});

describe('EPIC-05-GS1-UDI-001 — locale completeness', () => {
  const LOCALES = { tr: trInventory, en: enInventory, fr: frInventory, de: deInventory } as Record<string, any>;

  /** Every leaf key path under an object, dotted. */
  function leaves(obj: unknown, prefix = ''): string[] {
    if (obj === null || typeof obj !== 'object') return [prefix];
    return Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) =>
      leaves(v, prefix ? `${prefix}.${k}` : k),
    );
  }

  it('17. the GS1 key set is identical across tr/en/fr/de — no locale falls back to a raw key', () => {
    const trKeys = leaves(trInventory.scan.gs1).sort();
    expect(trKeys.length).toBeGreaterThan(20);
    for (const [locale, pack] of Object.entries(LOCALES)) {
      expect(leaves(pack.scan.gs1).sort(), `${locale} diverges from tr`).toEqual(trKeys);
    }
  });

  it('H-I. the HIBC key set (EPIC-05-AIDC-001E, +expiryDate in R1, +manufactureDate/+quantity in R2, extended by EPIC-05-AIDC-001F) is identical across tr/en/fr/de', () => {
    const trKeys = leaves(trInventory.scan.hibc).sort();
    expect(trKeys).toEqual([
      'confirmMapping',
      'createProduct',
      'errors.generic',
      'errors.hibcAlreadyMapped',
      'errors.invalidHibc',
      'errors.itemProductIdConflict',
      'errors.permissionDenied',
      'errors.selectProduct',
      'expiryDate',
      'lic',
      'lot',
      'manufactureDate',
      'mapToExisting',
      'mappingNotPermitted',
      'pcn',
      'quantity',
      'resolveAction',
      'sectionTitle',
      'serial',
      'unitOfMeasure',
      'unmappedDescription',
      'unmappedTitle',
    ]);
    for (const [locale, pack] of Object.entries(LOCALES)) {
      expect(leaves(pack.scan.hibc).sort(), `${locale} diverges from tr`).toEqual(trKeys);
    }
  });

  it('H-J. every HIBC string is non-empty and carries no leftover key path', () => {
    for (const [locale, pack] of Object.entries(LOCALES)) {
      const walk = (node: unknown, path: string): void => {
        if (typeof node === 'string') {
          expect(node.trim().length, `${locale}:${path} is blank`).toBeGreaterThan(0);
          expect(node.startsWith('inventory:'), `${locale}:${path} looks like a raw key`).toBe(false);
          return;
        }
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) walk(v, `${path}.${k}`);
      };
      walk(pack.scan.hibc, 'scan.hibc');
    }
  });

  it('18. every GS1 string is non-empty and carries no leftover key path', () => {
    for (const [locale, pack] of Object.entries(LOCALES)) {
      const walk = (node: unknown, path: string): void => {
        if (typeof node === 'string') {
          expect(node.trim().length, `${locale}:${path} is blank`).toBeGreaterThan(0);
          expect(node.startsWith('inventory:'), `${locale}:${path} looks like a raw key`).toBe(false);
          return;
        }
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) walk(v, `${path}.${k}`);
      };
      walk(pack.scan.gs1, 'scan.gs1');
      walk(pack.itemForm.fields.gtin, 'itemForm.fields.gtin');
      walk(pack.itemForm.gtinHint, 'itemForm.gtinHint');
    }
  });

  it('19. every i18n key the GS1 components reference actually exists in the tr pack', () => {
    // Catches the "renders the key instead of the text" class of bug that a
    // t-returns-the-key mock cannot catch on its own.
    const referenced = [
      'scan.gs1.sectionTitle', 'scan.gs1.gtin', 'scan.gs1.lot', 'scan.gs1.manufactureDate',
      'scan.gs1.expiryDate', 'scan.gs1.serial', 'scan.gs1.unsupportedAi',
      'scan.gs1.unmappedTitle', 'scan.gs1.unmappedDescription', 'scan.gs1.resolveAction',
      'scan.gs1.mapToExisting', 'scan.gs1.confirmMapping', 'scan.gs1.createProduct',
      'scan.gs1.mappingNotPermitted', 'scan.gs1.receiveAction', 'scan.gs1.receiveTitle',
      'scan.gs1.receiveOperatorHint', 'scan.gs1.confirmReceive', 'scan.gs1.receiveSucceeded',
      'scan.gs1.receiveReplayed',
      'scan.gs1.fields.quantity', 'scan.gs1.fields.supplier', 'scan.gs1.fields.unitCost', 'scan.gs1.fields.notes',
      'scan.gs1.errors.invalidGtin', 'scan.gs1.errors.gtinAlreadyMapped', 'scan.gs1.errors.itemGtinConflict',
      'scan.gs1.errors.duplicateSerial', 'scan.gs1.errors.requestIdConflict', 'scan.gs1.errors.quantityInvalid',
      'scan.gs1.errors.lotDataRequired', 'scan.gs1.errors.serialDataRequired',
      'scan.gs1.errors.serializedQuantityInvalid', 'scan.gs1.errors.permissionDenied',
      'scan.gs1.errors.selectProduct', 'scan.gs1.errors.generic',
      'itemForm.fields.gtin', 'itemForm.gtinPlaceholder', 'itemForm.gtinHint',
      // EPIC-05-AIDC-001E (+expiryDate in R1, +manufactureDate/+quantity in R2)
      'scan.hibc.sectionTitle', 'scan.hibc.lic', 'scan.hibc.pcn', 'scan.hibc.unitOfMeasure',
      'scan.hibc.lot', 'scan.hibc.serial', 'scan.hibc.expiryDate',
      'scan.hibc.manufactureDate', 'scan.hibc.quantity',
    ];
    for (const [locale, pack] of Object.entries(LOCALES)) {
      for (const key of referenced) {
        const value = key.split('.').reduce<any>((acc, part) => (acc == null ? acc : acc[part]), pack);
        expect(typeof value, `${locale} is missing inventory:${key}`).toBe('string');
      }
    }
  });
});
