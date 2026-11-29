/**
 * ScanWorkspace.vitest.test.tsx — EPIC-05-UX-CONV-001C-R1 result-screen and
 * mode-toggle behavior. CameraScanner itself (consensus/lock/cleanup) is
 * covered exhaustively by its own dedicated suite — here it is mocked to a
 * simple controllable stub so this test focuses on what ScanWorkspace does
 * with an accepted scan: which of the four result cases it shows, the
 * create-item hand-off, "Scan Again", and that explicit batch mode and the
 * keyboard-wedge path are unaffected.
 *
 * Follows the pattern in CustodyTransferModal.vitest.test.tsx.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import ScanWorkspace from '../ScanWorkspace';
import { canScanInventory } from '../../../utils/permissions';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const navigateSpy = vi.fn();
vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => navigateSpy };
});

// EPIC-05-TRACE-UNIT-001-R6-R2: canAccessAllClinics: true keeps this suite's
// pre-existing "which verbs does role X see" tests independent of clinic
// membership plumbing — getEffectiveRoleForClinic short-circuits to the
// global role whenever it is set, exactly like a real OWNER/ORG_ADMIN. The
// clinic-divergence cases (global role != active-clinic memberRole) are
// covered separately and explicitly in
// src/utils/__tests__/inventoryTransactionRolePermissions.test.ts.
const mockUser = { id: 'me', role: 'OWNER', canAccessAllClinics: true };
vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: mockUser }),
}));
vi.mock('../../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: 'clinic-1' }),
}));

const resolve = vi.fn();
const custodyGetOne = vi.fn();
const inventoryGetById = vi.fn();
const getHandoverTargets = vi.fn().mockResolvedValue({ data: [] });
const getClinicStaff = vi.fn().mockResolvedValue({ data: [] });
const custodyTransfer = vi.fn().mockResolvedValue({ data: { results: [] } });
const custodyInitiateReturn = vi.fn().mockResolvedValue({ data: { results: [] } });
const custodyReceiveReturn = vi.fn().mockResolvedValue({ data: { results: [] } });
const custodyHandover = vi.fn().mockResolvedValue({ data: { results: [] } });
vi.mock('../../../services/api', () => ({
  inventoryScanService: {
    resolve: (...args: unknown[]) => resolve(...args),
  },
  inventoryCustodyService: {
    getOne: (...args: unknown[]) => custodyGetOne(...args),
    transfer: (...args: unknown[]) => custodyTransfer(...args),
    initiateReturn: (...args: unknown[]) => custodyInitiateReturn(...args),
    receiveReturn: (...args: unknown[]) => custodyReceiveReturn(...args),
    handover: (...args: unknown[]) => custodyHandover(...args),
  },
  inventoryService: {
    getById: (...args: unknown[]) => inventoryGetById(...args),
  },
  userService: {
    getHandoverTargets: (...args: unknown[]) => getHandoverTargets(...args),
    getClinicStaff: (...args: unknown[]) => getClinicStaff(...args),
  },
}));

// CameraScanner's own decode/consensus/lock-timing logic is covered by
// CameraScanner.vitest.test.tsx. Here it is a thin stub: typing a code into
// the mock input and clicking the button calls `onScan` exactly as an
// accepted real scan would, and its `mode`/`locked` props are surfaced as
// data attributes so this suite can assert ScanWorkspace is driving them
// correctly.
vi.mock('../../../components/inventory/CameraScanner', () => ({
  default: ({ onScan, mode, locked }: { onScan: (code: string) => void; mode: string; locked: boolean }) => (
    <div data-testid="camera-scanner" data-mode={mode} data-locked={String(locked)}>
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

function renderWorkspace() {
  return render(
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

const custodyRecord = (overrides: Partial<Record<string, unknown>> = {}) => ({
  id: 'custody-1',
  clinicId: 'clinic-1',
  itemId: 'item-1',
  batchId: null,
  qrCode: 'QR-1',
  location: 'STAFF',
  custodianUserId: 'me',
  quantity: 1,
  isActive: true,
  pendingAcceptanceForUserId: null,
  lastEventAt: new Date().toISOString(),
  item: { id: 'item-1', name: 'Dental Implant Kit', trackingType: 'SERIALIZED', unit: 'piece' },
  batch: null,
  custodian: { id: 'me', firstName: 'A', lastName: 'B' },
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockUser.role = 'OWNER';
  getHandoverTargets.mockResolvedValue({ data: [] });
  getClinicStaff.mockResolvedValue({ data: [] });
  custodyTransfer.mockResolvedValue({ data: { results: [] } });
  custodyInitiateReturn.mockResolvedValue({ data: { results: [] } });
  custodyReceiveReturn.mockResolvedValue({ data: { results: [] } });
  custodyHandover.mockResolvedValue({ data: { results: [] } });
});

describe('ScanWorkspace — single-scan result screen (EPIC-05-UX-CONV-001C-R1)', () => {
  it('17. a registered custody item shows its result card, and locks the camera immediately on accept', async () => {
    resolve.mockResolvedValue({ data: { kind: 'custody_qr', custodyRecordId: 'custody-1', itemId: 'item-1', batchId: null } });
    custodyGetOne.mockResolvedValue({ data: { record: custodyRecord() } });

    renderWorkspace();
    switchToCamera();
    mockScan('CODE-1');

    // Locked the instant the candidate was accepted — before resolve() even settles.
    expect(screen.getByTestId('camera-scanner')).toHaveAttribute('data-locked', 'true');

    await waitFor(() => expect(screen.getByText('Dental Implant Kit')).toBeInTheDocument());
    expect(screen.getByText('inventory:scan.scanAgain')).toBeInTheDocument();
  });

  it('18. an item-only match (no custody record) shows the quantity-stock explanation with the item name', async () => {
    resolve.mockResolvedValue({ data: { kind: 'item_barcode', itemId: 'item-42' } });
    inventoryGetById.mockResolvedValue({ data: { id: 'item-42', clinicId: 'clinic-1', name: 'Latex Gloves (Box)', unit: 'box' } });

    renderWorkspace();
    switchToCamera();
    mockScan('CODE-2');

    await waitFor(() => expect(screen.getByText('Latex Gloves (Box)')).toBeInTheDocument());
    expect(screen.getByText('inventory:scan.identifiedNoCustody')).toBeInTheDocument();
    expect(inventoryGetById).toHaveBeenCalledWith('item-42');
  });

  it('19. an unregistered barcode shows the decoded code and the not-found title', async () => {
    resolve.mockResolvedValue({ data: { kind: 'not_found' } });

    renderWorkspace();
    switchToCamera();
    mockScan('UNKNOWN-CODE-999');

    await waitFor(() => expect(screen.getByText('inventory:scan.result.notFoundTitle')).toBeInTheDocument());
    // Shown in both the result card and the running-list row below it.
    expect(screen.getAllByText('UNKNOWN-CODE-999').length).toBeGreaterThan(0);
  });

  it('20-21. the unknown-barcode result offers create-item, and it prefills the scanned code exactly', async () => {
    resolve.mockResolvedValue({ data: { kind: 'not_found' } });

    renderWorkspace();
    switchToCamera();
    mockScan('UNKNOWN-CODE-999');

    await waitFor(() => expect(screen.getByText('inventory:scan.result.createItem')).toBeInTheDocument());
    fireEvent.click(screen.getByText('inventory:scan.result.createItem'));

    expect(navigateSpy).toHaveBeenCalledWith('/inventory?action=new-item&barcode=UNKNOWN-CODE-999');
  });

  it('a resolve error locks the camera and shows a bounded error with Scan Again', async () => {
    resolve.mockRejectedValue({ response: { data: { code: 'SOME_ERROR' } } });

    renderWorkspace();
    switchToCamera();
    mockScan('CODE-3');

    await waitFor(() => expect(screen.getByText('inventory:scan.result.errorTitle')).toBeInTheDocument());
    expect(screen.getByTestId('camera-scanner')).toHaveAttribute('data-locked', 'true');
  });

  it('22. "Scan Again" clears the lock and lets a new scan resolve', async () => {
    resolve.mockResolvedValue({ data: { kind: 'not_found' } });

    renderWorkspace();
    switchToCamera();
    mockScan('CODE-4');

    await waitFor(() => expect(screen.getByText('inventory:scan.scanAgain')).toBeInTheDocument());
    fireEvent.click(screen.getByText('inventory:scan.scanAgain'));

    expect(screen.getByTestId('camera-scanner')).toHaveAttribute('data-locked', 'false');
  });

  it('PR #568 review fix: in default single mode, rescanning the SAME barcode after "Scan Again" resolves again — no duplicateWarning', async () => {
    resolve.mockResolvedValue({ data: { kind: 'custody_qr', custodyRecordId: 'custody-1', itemId: 'item-1', batchId: null } });
    custodyGetOne.mockResolvedValue({ data: { record: custodyRecord() } });

    renderWorkspace();
    switchToCamera();
    // Stays in the default single mode — the regression this fix targets.
    expect(screen.getByTestId('camera-scanner')).toHaveAttribute('data-mode', 'single');

    mockScan('CODE-REPEAT');
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
    expect(resolve).toHaveBeenNthCalledWith(1, 'CODE-REPEAT');
    await waitFor(() => expect(screen.getAllByText('Dental Implant Kit').length).toBeGreaterThan(0));
    expect(screen.getByTestId('camera-scanner')).toHaveAttribute('data-locked', 'true');

    fireEvent.click(screen.getByText('inventory:scan.scanAgain'));
    expect(screen.getByTestId('camera-scanner')).toHaveAttribute('data-locked', 'false');

    // Same physical barcode, scanned again — must hit resolve() a SECOND
    // time and show a valid result again, not a duplicate warning.
    mockScan('CODE-REPEAT');
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2));
    expect(resolve).toHaveBeenNthCalledWith(2, 'CODE-REPEAT');
    await waitFor(() => expect(screen.getByTestId('camera-scanner')).toHaveAttribute('data-locked', 'true'));
    // Exactly one match: the result card's isolated item-name element. (The
    // compact running-list row below concatenates the name with location
    // text into one node, so it is never an exact "Dental Implant Kit"
    // match — getByText below throws if that ever changed to 2+.)
    expect(screen.getByText('Dental Implant Kit')).toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.duplicateWarning')).not.toBeInTheDocument();
  });

  it('duplicate protection remains active for the same barcode within explicit batch mode', async () => {
    resolve.mockResolvedValue({ data: { kind: 'custody_qr', custodyRecordId: 'custody-1', itemId: 'item-1', batchId: null } });
    custodyGetOne.mockResolvedValue({ data: { record: custodyRecord() } });

    renderWorkspace();
    switchToCamera();
    fireEvent.click(screen.getByText('inventory:scan.mode.batch'));
    expect(screen.getByTestId('camera-scanner')).toHaveAttribute('data-mode', 'batch');

    mockScan('BATCH-DUP');
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
    // No result card exists in batch mode; wait for the running-list row to
    // leave its transient "resolving" state before rescanning.
    await waitFor(() => expect(screen.queryByText('inventory:scan.resolving')).not.toBeInTheDocument());

    // Same barcode again, still in batch mode — the running-list duplicate
    // guard this task must NOT weaken.
    mockScan('BATCH-DUP');
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(screen.getByText('inventory:scan.duplicateWarning')).toBeInTheDocument();
  });

  it('23. explicit batch mode scans multiple different products into the running list without a result card', async () => {
    resolve.mockImplementation((code: string) => Promise.resolve({ data: { kind: 'not_found' } }));

    renderWorkspace();
    switchToCamera();
    fireEvent.click(screen.getByText('inventory:scan.mode.batch'));
    expect(screen.getByTestId('camera-scanner')).toHaveAttribute('data-mode', 'batch');

    mockScan('BATCH-A');
    await waitFor(() => expect(resolve).toHaveBeenCalledWith('BATCH-A'));
    mockScan('BATCH-B');
    await waitFor(() => expect(resolve).toHaveBeenCalledWith('BATCH-B'));

    // Running list has both rows; the single-scan result card never renders in batch mode.
    await waitFor(() => expect(screen.getByText('inventory:scan.sessionCount')).toBeInTheDocument());
    expect(screen.queryByText('inventory:scan.result.notFoundTitle')).not.toBeInTheDocument();
    // The camera is never locked in batch mode — it keeps scanning.
    expect(screen.getByTestId('camera-scanner')).toHaveAttribute('data-locked', 'false');
  });

  it('24. the keyboard-wedge path is unaffected and still resolves scans', async () => {
    resolve.mockResolvedValue({ data: { kind: 'custody_qr', custodyRecordId: 'custody-1', itemId: 'item-1', batchId: null } });
    custodyGetOne.mockResolvedValue({ data: { record: custodyRecord() } });

    renderWorkspace();
    // source defaults to 'keyboard' — no CameraScanner involved at all.
    expect(screen.queryByTestId('camera-scanner')).not.toBeInTheDocument();

    const input = screen.getByTestId('scan-input');
    fireEvent.keyDown(input, { key: 'C' });
    fireEvent.keyDown(input, { key: 'D' });
    fireEvent.keyDown(input, { key: '1' });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(resolve).toHaveBeenCalledWith('CD1'));
  });

  describe('EPIC-05-AIDC-001E-R5 — resolve() receives the RAW code, not a client-trimmed one, from either transport', () => {
    // Same fixture as server/src/tests/inventoryHibcDecoder.test.ts's
    // SPACE_CHECKSUM_FIXTURE: a real HIBC message whose Modulo-43 check
    // character genuinely computes to SPACE.
    const HIBC_SPACE_FIXTURE = '+A123PCN7 ';

    it('keyboard-wedge: a HIBC message ending in a real SPACE check character reaches resolve() verbatim', async () => {
      resolve.mockResolvedValue({ data: { kind: 'not_found' } });
      renderWorkspace();
      const input = screen.getByTestId('scan-input');
      for (const ch of HIBC_SPACE_FIXTURE) fireEvent.keyDown(input, { key: ch });
      fireEvent.keyDown(input, { key: 'Enter' });

      await waitFor(() => expect(resolve).toHaveBeenCalledWith(HIBC_SPACE_FIXTURE));
    });

    it('camera: a HIBC message ending in a real SPACE check character reaches resolve() verbatim', async () => {
      resolve.mockResolvedValue({ data: { kind: 'not_found' } });
      renderWorkspace();
      switchToCamera();
      mockScan(HIBC_SPACE_FIXTURE);

      await waitFor(() => expect(resolve).toHaveBeenCalledWith(HIBC_SPACE_FIXTURE));
    });
  });
});

describe('ScanWorkspace — scan result action handoff (EPIC-05-UX-CONV-001C-R2)', () => {
  it('1. single-mode quantity-based resolved item renders the stock-action and item-detail buttons', async () => {
    resolve.mockResolvedValue({ data: { kind: 'item_barcode', itemId: 'item-42' } });
    inventoryGetById.mockResolvedValue({ data: { id: 'item-42', clinicId: 'clinic-1', name: 'Latex Gloves (Box)', unit: 'box' } });

    renderWorkspace();
    switchToCamera();
    mockScan('CODE-QTY');

    await waitFor(() => expect(screen.getByText('inventory:scan.actions.stockIn')).toBeInTheDocument());
    expect(screen.getByText('inventory:scan.actions.stockOut')).toBeInTheDocument();
    expect(screen.getByText('inventory:scan.actions.stockAdjust')).toBeInTheDocument();
    expect(screen.getByText('inventory:scan.actions.itemDetail')).toBeInTheDocument();
  });

  it('2. the stock entry action navigates to the EXISTING TransactionModal deep link (?action=stock-in)', async () => {
    resolve.mockResolvedValue({ data: { kind: 'item_barcode', itemId: 'item-42' } });
    inventoryGetById.mockResolvedValue({ data: { id: 'item-42', clinicId: 'clinic-1', name: 'Latex Gloves (Box)', unit: 'box' } });

    renderWorkspace();
    switchToCamera();
    mockScan('CODE-QTY');

    await waitFor(() => expect(screen.getByText('inventory:scan.actions.stockIn')).toBeInTheDocument());
    fireEvent.click(screen.getByText('inventory:scan.actions.stockIn'));
    expect(navigateSpy).toHaveBeenCalledWith('/inventory?action=stock-in&itemId=item-42');
  });

  it('3. the stock exit action navigates to the EXISTING TransactionModal deep link (?action=stock-out)', async () => {
    resolve.mockResolvedValue({ data: { kind: 'item_barcode', itemId: 'item-42' } });
    inventoryGetById.mockResolvedValue({ data: { id: 'item-42', clinicId: 'clinic-1', name: 'Latex Gloves (Box)', unit: 'box' } });

    renderWorkspace();
    switchToCamera();
    mockScan('CODE-QTY');

    await waitFor(() => expect(screen.getByText('inventory:scan.actions.stockOut')).toBeInTheDocument());
    fireEvent.click(screen.getByText('inventory:scan.actions.stockOut'));
    expect(navigateSpy).toHaveBeenCalledWith('/inventory?action=stock-out&itemId=item-42');
  });

  it('4. the stock adjustment action navigates to the EXISTING TransactionModal deep link (?action=stock-adjust)', async () => {
    resolve.mockResolvedValue({ data: { kind: 'item_barcode', itemId: 'item-42' } });
    inventoryGetById.mockResolvedValue({ data: { id: 'item-42', clinicId: 'clinic-1', name: 'Latex Gloves (Box)', unit: 'box' } });

    renderWorkspace();
    switchToCamera();
    mockScan('CODE-QTY');

    await waitFor(() => expect(screen.getByText('inventory:scan.actions.stockAdjust')).toBeInTheDocument());
    fireEvent.click(screen.getByText('inventory:scan.actions.stockAdjust'));
    expect(navigateSpy).toHaveBeenCalledWith('/inventory?action=stock-adjust&itemId=item-42');
  });

  it('5. the product-detail action navigates to the EXISTING edit-form deep link (?action=item-detail)', async () => {
    resolve.mockResolvedValue({ data: { kind: 'item_barcode', itemId: 'item-42' } });
    inventoryGetById.mockResolvedValue({ data: { id: 'item-42', clinicId: 'clinic-1', name: 'Latex Gloves (Box)', unit: 'box' } });

    renderWorkspace();
    switchToCamera();
    mockScan('CODE-QTY');

    await waitFor(() => expect(screen.getByText('inventory:scan.actions.itemDetail')).toBeInTheDocument());
    fireEvent.click(screen.getByText('inventory:scan.actions.itemDetail'));
    expect(navigateSpy).toHaveBeenCalledWith('/inventory?action=item-detail&itemId=item-42');
  });

  it('6. no custody-only action is shown for a quantity-based (non-custody) item', async () => {
    resolve.mockResolvedValue({ data: { kind: 'item_barcode', itemId: 'item-42' } });
    inventoryGetById.mockResolvedValue({ data: { id: 'item-42', clinicId: 'clinic-1', name: 'Latex Gloves (Box)', unit: 'box' } });

    renderWorkspace();
    switchToCamera();
    mockScan('CODE-QTY');

    await waitFor(() => expect(screen.getByText('inventory:scan.actions.stockIn')).toBeInTheDocument());
    expect(screen.queryByText('inventory:scan.actions.assignToMe')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.actions.initiateReturn')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.actions.receiveReturn')).not.toBeInTheDocument();
  });

  it('7. a custody-tracked result receives only the contextual custody actions, never the quantity-stock actions', async () => {
    resolve.mockResolvedValue({ data: { kind: 'custody_qr', custodyRecordId: 'custody-1', itemId: 'item-1', batchId: null } });
    custodyGetOne.mockResolvedValue({ data: { record: custodyRecord() } });

    renderWorkspace();
    switchToCamera();
    mockScan('CODE-CUSTODY');

    await waitFor(() => expect(screen.getByText('inventory:scan.actions.assignToMe')).toBeInTheDocument());
    expect(screen.getByText('inventory:scan.actions.initiateReturn')).toBeInTheDocument();
    expect(screen.getByText('inventory:scan.actions.receiveReturn')).toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.actions.stockIn')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.actions.stockOut')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.actions.stockAdjust')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.actions.itemDetail')).not.toBeInTheDocument();
  });

  it('8. a role without canManageInventory does not get the Ürün Detayı shortcut, but still gets the stock in/out actions it is permitted (EPIC-05-TRACE-UNIT-001-R6-R2: FRONT_DESK loses Düzeltme)', async () => {
    mockUser.role = 'FRONT_DESK';
    resolve.mockResolvedValue({ data: { kind: 'item_barcode', itemId: 'item-42' } });
    inventoryGetById.mockResolvedValue({ data: { id: 'item-42', clinicId: 'clinic-1', name: 'Latex Gloves (Box)', unit: 'box' } });

    renderWorkspace();
    switchToCamera();
    mockScan('CODE-QTY');

    await waitFor(() => expect(screen.getByText('inventory:scan.actions.stockIn')).toBeInTheDocument());
    expect(screen.getByText('inventory:scan.actions.stockOut')).toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.actions.stockAdjust')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.actions.itemDetail')).not.toBeInTheDocument();
  });

  it('9. an unknown barcode still preserves the new-item + barcode-prefill deep link (no regression from the action handoff)', async () => {
    resolve.mockResolvedValue({ data: { kind: 'not_found' } });

    renderWorkspace();
    switchToCamera();
    mockScan('BARCODE-UNKNOWN');

    await waitFor(() => expect(screen.getByText('inventory:scan.result.createItem')).toBeInTheDocument());
    fireEvent.click(screen.getByText('inventory:scan.result.createItem'));
    expect(navigateSpy).toHaveBeenCalledWith('/inventory?action=new-item&barcode=BARCODE-UNKNOWN');
    expect(screen.queryByText('inventory:scan.actions.stockIn')).not.toBeInTheDocument();
  });

  it('10. a resolve error exposes no mutation shortcut', async () => {
    resolve.mockRejectedValue({ response: { data: { code: 'SOME_ERROR' } } });

    renderWorkspace();
    switchToCamera();
    mockScan('CODE-ERR');

    await waitFor(() => expect(screen.getByText('inventory:scan.result.errorTitle')).toBeInTheDocument());
    expect(screen.queryByText('inventory:scan.actions.stockIn')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.actions.stockOut')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.actions.stockAdjust')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.actions.itemDetail')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.actions.assignToMe')).not.toBeInTheDocument();
  });

  it('11. explicit "Tekrar Tara" allows the same barcode to resolve again (no regression from the action handoff)', async () => {
    resolve.mockResolvedValue({ data: { kind: 'not_found' } });

    renderWorkspace();
    switchToCamera();
    mockScan('REPEAT-CODE');
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByText('inventory:scan.scanAgain'));
    mockScan('REPEAT-CODE');
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('inventory:scan.duplicateWarning')).not.toBeInTheDocument();
  });

  it('12. single mode does NOT render the accumulated "N ürün tarandı" running-list UI', async () => {
    resolve.mockResolvedValue({ data: { kind: 'not_found' } });

    renderWorkspace();
    switchToCamera();
    mockScan('CODE-SINGLE');

    await waitFor(() => expect(screen.getByText('inventory:scan.result.notFoundTitle')).toBeInTheDocument());
    expect(screen.queryByText('inventory:scan.sessionCount')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.clearAll')).not.toBeInTheDocument();
  });

  it('13. batch mode DOES retain the running-list and bulk-action bar (no regression)', async () => {
    resolve.mockResolvedValue({ data: { kind: 'custody_qr', custodyRecordId: 'custody-1', itemId: 'item-1', batchId: null } });
    custodyGetOne.mockResolvedValue({ data: { record: custodyRecord() } });

    renderWorkspace();
    switchToCamera();
    fireEvent.click(screen.getByText('inventory:scan.mode.batch'));
    mockScan('BATCH-1');

    await waitFor(() => expect(screen.getByText('inventory:scan.sessionCount')).toBeInTheDocument());
    expect(screen.getByText('inventory:scan.bulkActionPrompt')).toBeInTheDocument();
    expect(screen.getByText('inventory:scan.actions.assignToMe')).toBeInTheDocument();
  });

  it('14. batch duplicate-scan behavior is unchanged by the action handoff', async () => {
    resolve.mockResolvedValue({ data: { kind: 'custody_qr', custodyRecordId: 'custody-1', itemId: 'item-1', batchId: null } });
    custodyGetOne.mockResolvedValue({ data: { record: custodyRecord() } });

    renderWorkspace();
    switchToCamera();
    fireEvent.click(screen.getByText('inventory:scan.mode.batch'));

    mockScan('BATCH-DUP-2');
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByText('inventory:scan.resolving')).not.toBeInTheDocument());

    mockScan('BATCH-DUP-2');
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(screen.getByText('inventory:scan.duplicateWarning')).toBeInTheDocument();
  });

  it('a single-mode custody action applies only to the currently displayed record, not a stale earlier scan from the same session', async () => {
    resolve
      .mockResolvedValueOnce({ data: { kind: 'custody_qr', custodyRecordId: 'custody-A', itemId: 'item-a', batchId: null } })
      .mockResolvedValueOnce({ data: { kind: 'custody_qr', custodyRecordId: 'custody-B', itemId: 'item-b', batchId: null } });
    custodyGetOne
      .mockResolvedValueOnce({ data: { record: custodyRecord({ id: 'custody-A', item: { id: 'item-a', name: 'Item A', trackingType: 'SERIALIZED', unit: 'piece' } }) } })
      .mockResolvedValueOnce({ data: { record: custodyRecord({ id: 'custody-B', item: { id: 'item-b', name: 'Item B', trackingType: 'SERIALIZED', unit: 'piece' } }) } });

    renderWorkspace();
    switchToCamera();
    mockScan('CODE-A');
    await waitFor(() => expect(screen.getByText('Item A')).toBeInTheDocument());

    fireEvent.click(screen.getByText('inventory:scan.scanAgain'));
    mockScan('CODE-B');
    await waitFor(() => expect(screen.getByText('Item B')).toBeInTheDocument());

    fireEvent.click(screen.getByText('inventory:scan.actions.assignToMe'));
    await waitFor(() => expect(custodyTransfer).toHaveBeenCalledTimes(1));
    expect(custodyTransfer).toHaveBeenCalledWith({ custodyRecordIds: ['custody-B'], toCustodianUserId: 'me' });
  });
});

/**
 * Controller review fix for EPIC-05-UX-CONV-001C-R2 — the scan result card's
 * stock buttons were gated on canViewInventory() (menu-visibility, far
 * broader than the backend route), and the custody controls showed every
 * verb to any role that can reach the scan screen at all, with no per-verb
 * check. Both are now mirrored byte-for-byte against their backend
 * authorize()/requireInventoryPermission() lists — see permissions.ts's
 * canTransferInventoryCustody / canReturnHeldCustody / canReceiveCustodyReturn
 * / canInitiateInventoryHandover.
 *
 * EPIC-05-TRACE-UNIT-001-R6-R2 (2026-09-02): the stock buttons themselves are
 * now VERB-SPECIFIC — canRecordInventoryStockIn/StockOut/canAdjustInventoryStock,
 * mirroring the backend's canRecordInventoryTransactionType(effectiveRole, txType)
 * — because Giriş/Çıkış and Düzeltme are no longer the same role set:
 * WAREHOUSE_MANAGER gained Giriş/Çıkış, and FRONT_DESK lost Düzeltme.
 */
describe('ScanWorkspace — per-verb permission matrix (controller review fix, EPIC-05-UX-CONV-001C-R2; role split EPIC-05-TRACE-UNIT-001-R6-R2)', () => {
  const ALL_THREE = ['OWNER', 'ORG_ADMIN', 'SITE_MANAGER'];
  const IN_OUT_ONLY = ['FRONT_DESK', 'WAREHOUSE_MANAGER'];
  const QTY_DENIED = ['WAREHOUSE_STAFF', 'PRACTITIONER', 'ASSISTANT'];

  for (const role of ALL_THREE) {
    it(`${role} sees Giriş, Çıkış AND Düzeltme (POST /inventory/:id/transactions accepts all three types for this role)`, async () => {
      mockUser.role = role;
      resolve.mockResolvedValue({ data: { kind: 'item_barcode', itemId: 'item-42' } });
      inventoryGetById.mockResolvedValue({ data: { id: 'item-42', clinicId: 'clinic-1', name: 'Latex Gloves (Box)', unit: 'box' } });

      renderWorkspace();
      switchToCamera();
      mockScan('CODE-QTY-MATRIX');

      await waitFor(() => expect(screen.getByText('inventory:scan.actions.stockIn')).toBeInTheDocument());
      expect(screen.getByText('inventory:scan.actions.stockOut')).toBeInTheDocument();
      expect(screen.getByText('inventory:scan.actions.stockAdjust')).toBeInTheDocument();
    });
  }

  for (const role of IN_OUT_ONLY) {
    it(`${role} sees Giriş and Çıkış but NOT Düzeltme (the frozen role matrix denies this role the adjustment verb)`, async () => {
      mockUser.role = role;
      resolve.mockResolvedValue({ data: { kind: 'item_barcode', itemId: 'item-42' } });
      inventoryGetById.mockResolvedValue({ data: { id: 'item-42', clinicId: 'clinic-1', name: 'Latex Gloves (Box)', unit: 'box' } });

      renderWorkspace();
      switchToCamera();
      mockScan('CODE-QTY-MATRIX-IN-OUT');

      await waitFor(() => expect(screen.getByText('inventory:scan.actions.stockIn')).toBeInTheDocument());
      expect(screen.getByText('inventory:scan.actions.stockOut')).toBeInTheDocument();
      expect(screen.queryByText('inventory:scan.actions.stockAdjust')).not.toBeInTheDocument();
    });
  }

  for (const role of QTY_DENIED) {
    it(`${role} does NOT see any of the stock-action buttons (POST /inventory/:id/transactions rejects this role for every type)`, async () => {
      mockUser.role = role;
      resolve.mockResolvedValue({ data: { kind: 'item_barcode', itemId: 'item-42' } });
      inventoryGetById.mockResolvedValue({ data: { id: 'item-42', clinicId: 'clinic-1', name: 'Latex Gloves (Box)', unit: 'box' } });

      renderWorkspace();
      switchToCamera();
      mockScan('CODE-QTY-MATRIX-DENY');

      await waitFor(() => expect(screen.getByText('inventory:scan.identifiedNoCustody')).toBeInTheDocument());
      expect(screen.queryByText('inventory:scan.actions.stockIn')).not.toBeInTheDocument();
      expect(screen.queryByText('inventory:scan.actions.stockOut')).not.toBeInTheDocument();
      expect(screen.queryByText('inventory:scan.actions.stockAdjust')).not.toBeInTheDocument();
    });
  }

  it('FINANCE never reaches the scan screen at all — canScanInventory excludes it, so there is no stock shortcut to gate', () => {
    expect(canScanInventory({ role: 'FINANCE' })).toBe(false);
  });

  it('a management role (OWNER) sees every custody verb it holds, including the target-picker actions', async () => {
    mockUser.role = 'OWNER';
    getHandoverTargets.mockResolvedValue({ data: [{ id: 'doc-1', firstName: 'Doc', lastName: 'A' }] });
    getClinicStaff.mockResolvedValue({ data: [{ id: 'staff-1', firstName: 'Staff', lastName: 'B' }] });
    resolve.mockResolvedValue({ data: { kind: 'custody_qr', custodyRecordId: 'custody-1', itemId: 'item-1', batchId: null } });
    custodyGetOne.mockResolvedValue({ data: { record: custodyRecord() } });

    renderWorkspace();
    switchToCamera();
    mockScan('CODE-CUSTODY-OWNER');

    await waitFor(() => expect(screen.getByText('inventory:scan.actions.assignToMe')).toBeInTheDocument());
    expect(screen.getByText('inventory:scan.actions.initiateReturn')).toBeInTheDocument();
    expect(screen.getByText('inventory:scan.actions.receiveReturn')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('inventory:scan.actions.handoverToPractitioner')).toBeInTheDocument());
    expect(screen.getByText('inventory:scan.actions.transferToStaff')).toBeInTheDocument();
  });

  it('WAREHOUSE_MANAGER holds every custody verb (transfer.create + return.create + return.receive + handover.create)', async () => {
    mockUser.role = 'WAREHOUSE_MANAGER';
    getHandoverTargets.mockResolvedValue({ data: [{ id: 'doc-1', firstName: 'Doc', lastName: 'A' }] });
    getClinicStaff.mockResolvedValue({ data: [{ id: 'staff-1', firstName: 'Staff', lastName: 'B' }] });
    resolve.mockResolvedValue({ data: { kind: 'custody_qr', custodyRecordId: 'custody-1', itemId: 'item-1', batchId: null } });
    custodyGetOne.mockResolvedValue({ data: { record: custodyRecord() } });

    renderWorkspace();
    switchToCamera();
    mockScan('CODE-CUSTODY-WM');

    await waitFor(() => expect(screen.getByText('inventory:scan.actions.assignToMe')).toBeInTheDocument());
    expect(screen.getByText('inventory:scan.actions.initiateReturn')).toBeInTheDocument();
    expect(screen.getByText('inventory:scan.actions.receiveReturn')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('inventory:scan.actions.handoverToPractitioner')).toBeInTheDocument());
  });

  it('WAREHOUSE_STAFF holds every custody verb, same as WAREHOUSE_MANAGER', async () => {
    mockUser.role = 'WAREHOUSE_STAFF';
    getHandoverTargets.mockResolvedValue({ data: [] });
    getClinicStaff.mockResolvedValue({ data: [] });
    resolve.mockResolvedValue({ data: { kind: 'custody_qr', custodyRecordId: 'custody-1', itemId: 'item-1', batchId: null } });
    custodyGetOne.mockResolvedValue({ data: { record: custodyRecord() } });

    renderWorkspace();
    switchToCamera();
    mockScan('CODE-CUSTODY-WS');

    await waitFor(() => expect(screen.getByText('inventory:scan.actions.assignToMe')).toBeInTheDocument());
    expect(screen.getByText('inventory:scan.actions.initiateReturn')).toBeInTheDocument();
    expect(screen.getByText('inventory:scan.actions.receiveReturn')).toBeInTheDocument();
  });

  it('PRACTITIONER holds ONLY return.create — sees initiateReturn but not assignToMe, receiveReturn, or handoverToPractitioner (even with practitioners available)', async () => {
    mockUser.role = 'PRACTITIONER';
    getHandoverTargets.mockResolvedValue({ data: [{ id: 'doc-1', firstName: 'Doc', lastName: 'A' }] });
    getClinicStaff.mockResolvedValue({ data: [] });
    resolve.mockResolvedValue({ data: { kind: 'custody_qr', custodyRecordId: 'custody-1', itemId: 'item-1', batchId: null } });
    custodyGetOne.mockResolvedValue({ data: { record: custodyRecord() } });

    renderWorkspace();
    switchToCamera();
    mockScan('CODE-CUSTODY-PRACTITIONER');

    await waitFor(() => expect(screen.getByText('inventory:scan.actions.initiateReturn')).toBeInTheDocument());
    expect(screen.queryByText('inventory:scan.actions.assignToMe')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.actions.receiveReturn')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.actions.handoverToPractitioner')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.actions.transferToStaff')).not.toBeInTheDocument();
  });

  it('ASSISTANT holds ONLY handover.create — sees handoverToPractitioner but not assignToMe, initiateReturn, or receiveReturn', async () => {
    mockUser.role = 'ASSISTANT';
    getHandoverTargets.mockResolvedValue({ data: [{ id: 'doc-1', firstName: 'Doc', lastName: 'A' }] });
    getClinicStaff.mockResolvedValue({ data: [] });
    resolve.mockResolvedValue({ data: { kind: 'custody_qr', custodyRecordId: 'custody-1', itemId: 'item-1', batchId: null } });
    custodyGetOne.mockResolvedValue({ data: { record: custodyRecord() } });

    renderWorkspace();
    switchToCamera();
    mockScan('CODE-CUSTODY-ASSISTANT');

    await waitFor(() => expect(screen.getByText('inventory:scan.actions.handoverToPractitioner')).toBeInTheDocument());
    expect(screen.queryByText('inventory:scan.actions.assignToMe')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.actions.initiateReturn')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.actions.receiveReturn')).not.toBeInTheDocument();
    // getClinicStaff is gated on canTransferInventoryCustody(user) in the
    // component's own effect — ASSISTANT holds none of it, so no staff
    // target list is fetched and transferToStaff has nothing to render.
    expect(screen.queryByText('inventory:scan.actions.transferToStaff')).not.toBeInTheDocument();
  });

  it('FRONT_DESK holds NO custody verb — sees zero custody action buttons even though it can reach the scan screen', async () => {
    mockUser.role = 'FRONT_DESK';
    getHandoverTargets.mockResolvedValue({ data: [{ id: 'doc-1', firstName: 'Doc', lastName: 'A' }] });
    getClinicStaff.mockResolvedValue({ data: [] });
    resolve.mockResolvedValue({ data: { kind: 'custody_qr', custodyRecordId: 'custody-1', itemId: 'item-1', batchId: null } });
    custodyGetOne.mockResolvedValue({ data: { record: custodyRecord() } });

    renderWorkspace();
    switchToCamera();
    mockScan('CODE-CUSTODY-FRONT_DESK');

    await waitFor(() => expect(screen.getByText('Dental Implant Kit')).toBeInTheDocument());
    expect(screen.queryByText('inventory:scan.actions.assignToMe')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.actions.initiateReturn')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.actions.receiveReturn')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.actions.handoverToPractitioner')).not.toBeInTheDocument();
  });

  it('the batch bulk-action bar shares the same permission-aware renderer, so a restricted role is fixed there too (not just the new single-result card)', async () => {
    mockUser.role = 'FRONT_DESK';
    getHandoverTargets.mockResolvedValue({ data: [] });
    getClinicStaff.mockResolvedValue({ data: [] });
    resolve.mockResolvedValue({ data: { kind: 'custody_qr', custodyRecordId: 'custody-1', itemId: 'item-1', batchId: null } });
    custodyGetOne.mockResolvedValue({ data: { record: custodyRecord() } });

    renderWorkspace();
    switchToCamera();
    fireEvent.click(screen.getByText('inventory:scan.mode.batch'));
    mockScan('BATCH-FRONT_DESK');

    await waitFor(() => expect(screen.getByText('inventory:scan.bulkActionPrompt')).toBeInTheDocument());
    expect(screen.queryByText('inventory:scan.actions.assignToMe')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.actions.initiateReturn')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:scan.actions.receiveReturn')).not.toBeInTheDocument();
  });
});
