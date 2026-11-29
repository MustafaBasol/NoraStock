/**
 * PhysicalCountWorkspace.vitest.test.tsx — EPIC-05-INV-CYCLE-001-R2 production
 * follow-up. Sayım Alanı (the count session workspace) had barcode/manual
 * keyboard input (ScanInput) but no camera scanning. This suite covers the
 * integration point this task adds: a camera toggle inside the existing scan
 * panel that feeds the SAME `inventoryCountService.scan(sessionId, code)` path
 * as the keyboard wedge — no second decode/resolve path.
 *
 * CameraScanner's own decode/consensus/lock/cleanup logic, and the
 * capability-layer permission-denied/unsupported-browser messaging, are
 * covered exhaustively by CameraScanner.vitest.test.tsx and
 * cameraCapability.test.ts. Real-capability integration (permission denied /
 * camera unavailable rendering correctly from inside this workspace) is
 * covered separately in PhysicalCountWorkspace.camera.vitest.test.tsx, which
 * uses the REAL CameraScanner. Here CameraScanner is mocked to a controllable
 * stub — following the pattern in ScanWorkspace.vitest.test.tsx — so this
 * suite can focus on what THIS workspace does with an accepted scan: call the
 * canonical scan path once, guard against a duplicate callback, and gate the
 * whole camera mutation surface by session status + RBAC.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';

const mockT = (key: string, opts?: Record<string, unknown>) => (opts ? `${key}${JSON.stringify(opts)}` : key);
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT }),
}));

const navigateSpy = vi.fn();
vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => navigateSpy, useParams: () => ({ sessionId: 'sess-1' }) };
});

let mockSelectedClinicId = 'clinic-1';
vi.mock('../../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: mockSelectedClinicId }),
}));

let currentUser: { role: string } = { role: 'WAREHOUSE_STAFF' };
vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: currentUser }),
}));

const getSession = vi.fn();
const scan = vi.fn();
const upsertLine = vi.fn();
const submitSession = vi.fn();
const cancelSession = vi.fn();
const approveSession = vi.fn();
const inventoryGetAll = vi.fn();
vi.mock('../../../services/api', () => ({
  inventoryCountService: {
    getSession: (...args: unknown[]) => getSession(...args),
    scan: (...args: unknown[]) => scan(...args),
    upsertLine: (...args: unknown[]) => upsertLine(...args),
    submit: (...args: unknown[]) => submitSession(...args),
    cancel: (...args: unknown[]) => cancelSession(...args),
    approve: (...args: unknown[]) => approveSession(...args),
  },
  inventoryService: {
    getAll: (...args: unknown[]) => inventoryGetAll(...args),
  },
}));

// CameraScanner's own decode/consensus/lock-timing logic is covered by its
// own dedicated suite. Here it is a thin, controllable stub: a button calls
// `onScan` with whatever the mock input holds, exactly as an accepted real
// scan would, and `active`/`mode` are surfaced as data attributes so this
// suite can assert the workspace mounts/unmounts it (and drives its props)
// correctly. Follows ScanWorkspace.vitest.test.tsx's pattern.
vi.mock('../../../components/inventory/CameraScanner', () => ({
  default: ({ onScan, active, mode }: { onScan: (code: string) => void; active: boolean; mode: string }) => (
    <div data-testid="camera-scanner-mock" data-active={String(active)} data-mode={mode}>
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

// SearchableSelect's own debounce/race/selection behavior has its own suite
// (see reference in gs1UdiScanWorkspace.vitest.test.tsx) — here it is a
// one-click stub, following custodyBoardClinicRefresh.vitest.test.tsx's
// pattern, so the manual-line-save race test below can pick an item without
// driving the real combobox.
vi.mock('../../../components/inventory/SearchableSelect', () => ({
  default: ({ onChange }: { onChange: (id: string, opt: { id: string; label: string } | null) => void }) => (
    <button data-testid="mock-item-select" onClick={() => onChange('item-1', { id: 'item-1', label: 'Test Item' })}>
      pick
    </button>
  ),
}));

import PhysicalCountWorkspace from '../PhysicalCountWorkspace';

vi.mock('../../../context/ClinicPreferencesContext', async () => (await import('../../../test/clinicPreferencesMock')).clinicPreferencesContextMock());

function session(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'sess-1',
    clinicId: 'clinic-1',
    status: 'open',
    scopeType: 'CLINIC',
    locationId: null,
    location: null,
    category: null,
    reconciliationReason: null,
    lines: [],
    ...overrides,
  };
}

function renderWorkspace() {
  return render(
    <MemoryRouter>
      <PhysicalCountWorkspace />
    </MemoryRouter>,
  );
}

/** Keyboard-wedge scan: types each char then Enter, exactly like a real 2D scanner (see ScanInput.tsx). */
function scanKeyboard(code: string) {
  const input = screen.getByTestId('scan-input');
  for (const ch of code) fireEvent.keyDown(input, { key: ch });
  fireEvent.keyDown(input, { key: 'Enter' });
}

function mockCameraScan(code: string) {
  fireEvent.change(screen.getByTestId('mock-camera-code'), { target: { value: code } });
  fireEvent.click(screen.getByTestId('mock-camera-scan-button'));
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSelectedClinicId = 'clinic-1';
  currentUser = { role: 'WAREHOUSE_STAFF' };
  getSession.mockResolvedValue({ data: session() });
  scan.mockResolvedValue({ data: {} });
  inventoryGetAll.mockResolvedValue({ data: [] });
});

describe('PhysicalCountWorkspace — camera scanning (EPIC-05-INV-CYCLE-001-R2)', () => {
  it('shows the camera launcher for a permitted, open session, alongside a fully functional ScanInput', async () => {
    renderWorkspace();
    await waitFor(() => expect(screen.getByTestId('physical-count-scan-panel')).toBeInTheDocument());

    expect(screen.getByTestId('physical-count-camera-toggle')).toBeInTheDocument();
    expect(screen.getByTestId('scan-input')).toBeInTheDocument();
    // Camera panel is not mounted until explicitly opened.
    expect(screen.queryByTestId('camera-scanner-mock')).toBeNull();
  });

  it('opens the camera panel on toggle and closes it again, unmounting CameraScanner', async () => {
    renderWorkspace();
    await waitFor(() => expect(screen.getByTestId('physical-count-scan-panel')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('physical-count-camera-toggle'));
    expect(screen.getByTestId('camera-scanner-mock')).toBeInTheDocument();
    expect(screen.getByTestId('camera-scanner-mock')).toHaveAttribute('data-active', 'true');

    fireEvent.click(screen.getByTestId('physical-count-camera-toggle'));
    expect(screen.queryByTestId('camera-scanner-mock')).toBeNull();
  });

  it('a successful camera decode calls the canonical count-scan path exactly once', async () => {
    renderWorkspace();
    await waitFor(() => expect(screen.getByTestId('physical-count-scan-panel')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('physical-count-camera-toggle'));

    mockCameraScan('BARCODE-1');

    await waitFor(() => expect(scan).toHaveBeenCalledTimes(1));
    expect(scan).toHaveBeenCalledWith('sess-1', 'BARCODE-1');
    // A successful scan reloads the session (same reload the keyboard path triggers).
    await waitFor(() => expect(getSession).toHaveBeenCalledTimes(2));
  });

  it('keyboard ScanInput still works exactly as before, unaffected by the camera addition', async () => {
    renderWorkspace();
    await waitFor(() => expect(screen.getByTestId('physical-count-scan-panel')).toBeInTheDocument());

    scanKeyboard('KEYBOARD-CODE');

    await waitFor(() => expect(scan).toHaveBeenCalledWith('sess-1', 'KEYBOARD-CODE'));
  });

  it('duplicate camera callbacks fired back-to-back do not create duplicate scan submissions', async () => {
    let resolveScan: ((v: unknown) => void) | undefined;
    scan.mockImplementationOnce(() => new Promise((res) => { resolveScan = res; }));

    renderWorkspace();
    await waitFor(() => expect(screen.getByTestId('physical-count-scan-panel')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('physical-count-camera-toggle'));

    // Two accepted frames for the same held barcode, fired before the first
    // request has settled — the exact production failure mode this task
    // guards against.
    mockCameraScan('DUP-CODE');
    mockCameraScan('DUP-CODE');

    expect(scan).toHaveBeenCalledTimes(1);

    resolveScan?.({ data: {} });
    await waitFor(() => expect(getSession).toHaveBeenCalledTimes(2));
    // Still only one submission after the in-flight request settles.
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it('controller review round 1: a camera callback during an in-flight manual line save does NOT call count-scan', async () => {
    let resolveUpsert: ((v: unknown) => void) | undefined;
    upsertLine.mockImplementationOnce(() => new Promise((res) => { resolveUpsert = res; }));

    renderWorkspace();
    await waitFor(() => expect(screen.getByTestId('physical-count-scan-panel')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('physical-count-camera-toggle'));

    fireEvent.click(screen.getByTestId('mock-item-select'));
    fireEvent.change(screen.getByTestId('physical-count-quantity-input'), { target: { value: '5' } });
    fireEvent.click(screen.getByTestId('physical-count-add-line'));

    await waitFor(() => expect(upsertLine).toHaveBeenCalledTimes(1));

    // The manual save is still in flight (saving === true) — CameraScanner
    // stays mounted/active and batch mode ignores `locked`, so a scan landing
    // right now must still be refused; only the saving-state guard, not
    // scanInFlightRef, can catch this (scanInFlightRef is scan-specific).
    mockCameraScan('MID-SAVE-CODE');
    expect(scan).not.toHaveBeenCalled();

    resolveUpsert?.({ data: {} });
    await waitFor(() => expect(getSession).toHaveBeenCalledTimes(2));
    expect(scan).not.toHaveBeenCalled();

    // Once the manual save has fully settled, scanning works normally again.
    mockCameraScan('AFTER-SAVE-CODE');
    await waitFor(() => expect(scan).toHaveBeenCalledWith('sess-1', 'AFTER-SAVE-CODE'));
  });

  it('controller review round 1: a camera callback during an in-flight submit does NOT call count-scan', async () => {
    let resolveSubmit: ((v: unknown) => void) | undefined;
    submitSession.mockImplementationOnce(() => new Promise((res) => { resolveSubmit = res; }));

    renderWorkspace();
    await waitFor(() => expect(screen.getByTestId('physical-count-scan-panel')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('physical-count-camera-toggle'));

    fireEvent.click(screen.getByTestId('physical-count-submit'));
    await waitFor(() => expect(submitSession).toHaveBeenCalledTimes(1));

    mockCameraScan('MID-SUBMIT-CODE');
    expect(scan).not.toHaveBeenCalled();

    resolveSubmit?.({ data: {} });
    await waitFor(() => expect(getSession).toHaveBeenCalledTimes(2));
    expect(scan).not.toHaveBeenCalled();
  });

  it('a submitted session exposes no active camera mutation surface', async () => {
    getSession.mockResolvedValue({ data: session({ status: 'submitted' }) });
    currentUser = { role: 'OWNER' };
    renderWorkspace();
    await waitFor(() => expect(screen.getByTestId('physical-count-workspace')).toBeInTheDocument());

    expect(screen.queryByTestId('physical-count-scan-panel')).toBeNull();
    expect(screen.queryByTestId('physical-count-camera-toggle')).toBeNull();
  });

  it('an approved session exposes no active camera mutation surface', async () => {
    getSession.mockResolvedValue({ data: session({ status: 'approved' }) });
    currentUser = { role: 'OWNER' };
    renderWorkspace();
    await waitFor(() => expect(screen.getByTestId('physical-count-approved-notice')).toBeInTheDocument());

    expect(screen.queryByTestId('physical-count-scan-panel')).toBeNull();
    expect(screen.queryByTestId('physical-count-camera-toggle')).toBeNull();
  });

  it('a cancelled session exposes no active camera mutation surface', async () => {
    getSession.mockResolvedValue({ data: session({ status: 'cancelled' }) });
    currentUser = { role: 'OWNER' };
    renderWorkspace();
    await waitFor(() => expect(screen.getByTestId('physical-count-workspace')).toBeInTheDocument());

    expect(screen.queryByTestId('physical-count-scan-panel')).toBeNull();
    expect(screen.queryByTestId('physical-count-camera-toggle')).toBeNull();
  });

  it('a role without inventory.count (e.g. ASSISTANT) never sees the camera launcher even on an open session', async () => {
    currentUser = { role: 'ASSISTANT' };
    renderWorkspace();
    await waitFor(() => expect(screen.getByTestId('physical-count-workspace')).toBeInTheDocument());

    expect(screen.queryByTestId('physical-count-scan-panel')).toBeNull();
    expect(screen.queryByTestId('physical-count-camera-toggle')).toBeNull();
  });

  it('clinic switch discards a stale getSession response (requestEpochRef guard), unaffected by the camera addition', async () => {
    let resolveClinicA: ((v: unknown) => void) | undefined;
    getSession
      .mockImplementationOnce(() => new Promise((res) => { resolveClinicA = res; }))
      .mockResolvedValueOnce({ data: session({ reconciliationReason: 'clinic-b-count' }) });

    const { rerender } = renderWorkspace();

    mockSelectedClinicId = 'clinic-2';
    rerender(
      <MemoryRouter>
        <PhysicalCountWorkspace />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByTestId('physical-count-scan-panel')).toBeInTheDocument());

    // The stale clinic-A response finally arrives — it must never clobber the
    // already-rendered clinic-B session.
    resolveClinicA?.({ data: session({ status: 'approved' }) });
    await waitFor(() => expect(screen.getByTestId('physical-count-scan-panel')).toBeInTheDocument());
    expect(screen.queryByTestId('physical-count-approved-notice')).toBeNull();
  });
});
