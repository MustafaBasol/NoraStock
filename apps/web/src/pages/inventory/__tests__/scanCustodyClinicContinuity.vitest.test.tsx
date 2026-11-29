/**
 * scanCustodyClinicContinuity.vitest.test.tsx — EPIC-05-UX-MOBILE-CLINIC-001-R2.
 *
 * Production report (R1 acceptance): starting a custody assignment from the
 * scan flow with `selectedClinicId` missing or "all" forced the operator to
 * close CustodyTransferModal, which returned them to Stock Management,
 * losing the scanned item — they then had to navigate back to the scanner,
 * reopen the camera, and rescan the physical package.
 *
 * Root cause (confirmed from source): ScanWorkspace's "Personele Zimmetle"
 * handoff called `navigate('/inventory?action=custody-transfer&itemId=...')`,
 * which unmounted this whole scan session. This suite pins the fix —
 * CustodyTransferModal is now mounted IN PLACE inside ScanWorkspace — by
 * proving the full continuity contract end to end: no navigation, no
 * rescan, the scan row survives a clinic pick, and the SAME modal instance
 * recovers automatically once a concrete clinic is selected.
 *
 * Follows the mocking pattern of the sibling gs1UdiScanWorkspace.vitest.test.tsx
 * (mutable `mockSelectedClinicId` + RTL `rerender` to simulate the global
 * ClinicSwitcher changing context — see reference_gs1_r5_clinic_scoped_mock_hook_pattern).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import ScanWorkspace from '../ScanWorkspace';

vi.mock('../../../context/ClinicPreferencesContext', async () => (await import('../../../test/clinicPreferencesMock')).clinicPreferencesContextMock());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const navigateSpy = vi.fn();
vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => navigateSpy };
});

let mockUser: Record<string, unknown> = { id: 'me', role: 'OWNER', canAccessAllClinics: true };
vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: mockUser }),
}));

/** Mutable — a test mutates this then calls rerenderWorkspace() to simulate the global ClinicSwitcher. */
let mockSelectedClinicId = 'all';
vi.mock('../../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: mockSelectedClinicId }),
}));

const resolve = vi.fn();
const inventoryGetById = vi.fn();
const getHandoverTargets = vi.fn();
const getClinicStaff = vi.fn();
const custodyGetOne = vi.fn();
const custodyGetAll = vi.fn();
const custodyGetAssignableStock = vi.fn();
const custodyTransfer = vi.fn();

vi.mock('../../../services/api', () => ({
  inventoryScanService: {
    resolve: (...args: unknown[]) => resolve(...args),
  },
  inventoryCustodyService: {
    getOne: (...args: unknown[]) => custodyGetOne(...args),
    getAll: (...args: unknown[]) => custodyGetAll(...args),
    getAssignableStock: (...args: unknown[]) => custodyGetAssignableStock(...args),
    transfer: (...args: unknown[]) => custodyTransfer(...args),
    initiateReturn: vi.fn().mockResolvedValue({ data: { results: [] } }),
    receiveReturn: vi.fn().mockResolvedValue({ data: { results: [] } }),
    handover: vi.fn().mockResolvedValue({ data: { results: [] } }),
  },
  inventoryService: {
    getById: (...args: unknown[]) => inventoryGetById(...args),
  },
  userService: {
    getHandoverTargets: (...args: unknown[]) => getHandoverTargets(...args),
    getClinicStaff: (...args: unknown[]) => getClinicStaff(...args),
  },
}));

function renderWorkspace() {
  return render(
    <MemoryRouter>
      <ScanWorkspace />
    </MemoryRouter>,
  );
}

/** Re-renders the SAME mounted tree so ScanWorkspace re-invokes useClinic() and observes the new mockSelectedClinicId — see file header. */
function rerenderWorkspace(rerender: (ui: React.ReactElement) => void) {
  rerender(
    <MemoryRouter>
      <ScanWorkspace />
    </MemoryRouter>,
  );
}

/** Keyboard-wedge scan: types each char then Enter, exactly like a real 2D scanner (see ScanInput.tsx). */
function scanKeyboard(code: string) {
  const input = screen.getByTestId('scan-input');
  for (const ch of code) fireEvent.keyDown(input, { key: ch });
  fireEvent.keyDown(input, { key: 'Enter' });
}

function mockWarehouseRecords(records: unknown[]) {
  custodyGetAll.mockImplementation((params: any) =>
    Promise.resolve({ data: params?.location === 'WAREHOUSE' ? records : [] }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  navigateSpy.mockReset();
  mockUser = { id: 'me', role: 'OWNER', canAccessAllClinics: true };
  mockSelectedClinicId = 'all';
  getHandoverTargets.mockResolvedValue({ data: [] });
  getClinicStaff.mockResolvedValue({ data: [] });
  custodyGetAssignableStock.mockResolvedValue({ data: null });
  custodyTransfer.mockResolvedValue({ data: { results: [] } });
  mockWarehouseRecords([]);
});

describe('ScanWorkspace — custody handoff clinic continuity (EPIC-05-UX-MOBILE-CLINIC-001-R2)', () => {
  it('A1/A6/A9. tapping "Personele Zimmetle" opens the transfer modal IN PLACE — no navigation, no clinic auto-selected', async () => {
    mockSelectedClinicId = 'clinic-1';
    resolve.mockResolvedValue({ data: { kind: 'item_barcode', itemId: 'item-42' } });
    inventoryGetById.mockResolvedValue({ data: { id: 'item-42', clinicId: 'clinic-1', name: 'Latex Gloves (Box)', unit: 'box' } });

    renderWorkspace();
    scanKeyboard('CODEQTY');

    await waitFor(() => expect(screen.getByText('inventory:scan.actions.assignToStaff')).toBeInTheDocument());
    fireEvent.click(screen.getByText('inventory:scan.actions.assignToStaff'));

    await waitFor(() => expect(screen.getByText('inventory:custody.transferModal.title')).toBeInTheDocument());
    expect(navigateSpy).not.toHaveBeenCalled();
    // The scan surface itself is still mounted underneath the modal.
    expect(screen.getByTestId('scan-input')).toBeInTheDocument();
  });

  it('A2/A8. with "Tüm Klinikler" selected, opening the transfer modal shows the concrete-clinic-required state, never a synthetic picker', async () => {
    mockSelectedClinicId = 'all';
    resolve.mockResolvedValue({ data: { kind: 'item_barcode', itemId: 'item-42' } });
    inventoryGetById.mockResolvedValue({ data: { id: 'item-42', clinicId: 'clinic-1', name: 'Latex Gloves (Box)', unit: 'box' } });

    renderWorkspace();
    scanKeyboard('CODEALL');

    await waitFor(() => expect(screen.getByText('inventory:scan.actions.assignToStaff')).toBeInTheDocument());
    fireEvent.click(screen.getByText('inventory:scan.actions.assignToStaff'));

    await waitFor(() =>
      expect(screen.getByText('inventory:custody.transferModal.errors.noClinic')).toBeInTheDocument(),
    );
    // No custody data was ever requested for a non-concrete clinic — the
    // modal never invents its own clinic picker.
    expect(custodyGetAll).not.toHaveBeenCalled();
  });

  it('A3/A4/A5/A6. picking a concrete clinic recovers the SAME modal in place, reloads custody data, and never re-scans or navigates', async () => {
    mockSelectedClinicId = 'all';
    resolve.mockResolvedValue({ data: { kind: 'item_barcode', itemId: 'item-42' } });
    inventoryGetById.mockResolvedValue({ data: { id: 'item-42', clinicId: 'clinic-1', name: 'Latex Gloves (Box)', unit: 'box' } });
    mockWarehouseRecords([]);

    const { rerender } = renderWorkspace();
    scanKeyboard('CODEREC');

    await waitFor(() => expect(screen.getByText('inventory:scan.actions.assignToStaff')).toBeInTheDocument());
    fireEvent.click(screen.getByText('inventory:scan.actions.assignToStaff'));
    await waitFor(() =>
      expect(screen.getByText('inventory:custody.transferModal.errors.noClinic')).toBeInTheDocument(),
    );
    expect(resolve).toHaveBeenCalledTimes(1);

    // The operator picks a concrete clinic via the global ClinicSwitcher.
    mockSelectedClinicId = 'clinic-1';
    rerenderWorkspace(rerender);

    await waitFor(() => expect(custodyGetAll).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.queryByText('inventory:custody.transferModal.errors.noClinic')).not.toBeInTheDocument(),
    );
    // No second scan — resolve() was never called again.
    expect(resolve).toHaveBeenCalledTimes(1);
    // No navigation to /inventory (or anywhere) to recover the clinic selection.
    expect(navigateSpy).not.toHaveBeenCalled();
    // Same scanned item is still what the modal is open for.
    expect(screen.getByText('Latex Gloves (Box)')).toBeInTheDocument();
  });

  it('A7. closing the modal returns to the prior scan workflow, not to a generic page — the row and item detail survive', async () => {
    mockSelectedClinicId = 'clinic-1';
    resolve.mockResolvedValue({ data: { kind: 'item_barcode', itemId: 'item-42' } });
    inventoryGetById.mockResolvedValue({ data: { id: 'item-42', clinicId: 'clinic-1', name: 'Latex Gloves (Box)', unit: 'box' } });
    mockWarehouseRecords([]);

    renderWorkspace();
    scanKeyboard('CODECLOSE');
    await waitFor(() => expect(screen.getByText('inventory:scan.actions.assignToStaff')).toBeInTheDocument());
    fireEvent.click(screen.getByText('inventory:scan.actions.assignToStaff'));
    await waitFor(() => expect(screen.getByText('inventory:custody.transferModal.title')).toBeInTheDocument());

    fireEvent.click(screen.getByLabelText('common:close'));

    expect(screen.queryByText('inventory:custody.transferModal.title')).not.toBeInTheDocument();
    expect(navigateSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId('scan-input')).toBeInTheDocument();
    // The mocked t() strips interpolation, so the row's translated name line
    // is unusable as a probe here — the scanned CODE itself (rendered raw,
    // never translated) is what proves the exact same row survived the
    // modal's full open/close cycle.
    expect(screen.getByText('CODECLOSE')).toBeInTheDocument();
  });

  it('A8. the mutation still goes through the existing custody transfer endpoint — no duplicate/new mutation path', async () => {
    mockSelectedClinicId = 'clinic-1';
    resolve.mockResolvedValue({ data: { kind: 'item_barcode', itemId: 'item-42' } });
    inventoryGetById.mockResolvedValue({ data: { id: 'item-42', clinicId: 'clinic-1', name: 'Latex Gloves (Box)', unit: 'box' } });
    mockWarehouseRecords([{ id: 'rec-1', itemId: 'item-42', location: 'WAREHOUSE', quantity: 1, qrCode: 'QR-1', batch: null }]);
    getClinicStaff.mockResolvedValue({ data: [{ id: 'staff-1', firstName: 'S', lastName: 'T' }] });
    custodyTransfer.mockResolvedValue({ data: { results: [{ custodyRecordId: 'rec-1', ok: true }] } });

    renderWorkspace();
    scanKeyboard('CODESUBMIT');
    await waitFor(() => expect(screen.getByText('inventory:scan.actions.assignToStaff')).toBeInTheDocument());
    fireEvent.click(screen.getByText('inventory:scan.actions.assignToStaff'));

    await waitFor(() => expect(screen.getAllByRole('checkbox').length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'staff-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'inventory:scan.actions.transferToStaff' }));

    await waitFor(() =>
      expect(custodyTransfer).toHaveBeenCalledWith({ custodyRecordIds: ['rec-1'], toCustodianUserId: 'staff-1' }),
    );
  });

  it('A10 (integration). rapidly switching clinic A -> B while the modal is open never leaves a clinic-A record selectable under B', async () => {
    mockSelectedClinicId = 'clinic-1';
    resolve.mockResolvedValue({ data: { kind: 'item_barcode', itemId: 'item-42' } });
    inventoryGetById.mockResolvedValue({ data: { id: 'item-42', clinicId: 'clinic-1', name: 'Latex Gloves (Box)', unit: 'box' } });
    mockWarehouseRecords([{ id: 'rec-A', itemId: 'item-42', location: 'WAREHOUSE', quantity: 1, qrCode: 'QR-A', batch: null }]);
    getClinicStaff.mockResolvedValue({ data: [{ id: 'staff-A', firstName: 'A', lastName: 'Staff' }] });

    const { rerender } = renderWorkspace();
    scanKeyboard('CODESWITCH');
    await waitFor(() => expect(screen.getByText('inventory:scan.actions.assignToStaff')).toBeInTheDocument());
    fireEvent.click(screen.getByText('inventory:scan.actions.assignToStaff'));

    await waitFor(() => expect(screen.getAllByRole('checkbox').length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'staff-A' } });

    mockWarehouseRecords([{ id: 'rec-B', itemId: 'item-42', location: 'WAREHOUSE', quantity: 1, qrCode: 'QR-B', batch: null }]);
    getClinicStaff.mockResolvedValue({ data: [{ id: 'staff-B', firstName: 'B', lastName: 'Staff' }] });
    mockSelectedClinicId = 'clinic-2';
    rerenderWorkspace(rerender);

    await waitFor(() => expect(screen.getAllByRole('checkbox').length).toBeGreaterThan(0));
    // The staff select must not still carry clinic A's raw id — nothing is
    // valid to submit until the operator re-selects under clinic B.
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('');
    expect(screen.getByRole('button', { name: 'inventory:scan.actions.transferToStaff' })).toBeDisabled();

    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'staff-B' } });
    custodyTransfer.mockResolvedValue({ data: { results: [{ custodyRecordId: 'rec-B', ok: true }] } });
    fireEvent.click(screen.getByRole('button', { name: 'inventory:scan.actions.transferToStaff' }));

    await waitFor(() =>
      expect(custodyTransfer).toHaveBeenCalledWith({ custodyRecordIds: ['rec-B'], toCustodianUserId: 'staff-B' }),
    );
  });
});
