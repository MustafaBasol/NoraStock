/**
 * PhysicalCountWorkspace.camera.vitest.test.tsx — EPIC-05-INV-CYCLE-001-R2.
 *
 * The companion suite (PhysicalCountWorkspace.vitest.test.tsx) mocks
 * CameraScanner to a controllable stub so it can assert what THIS workspace
 * does with an accepted scan. This suite instead mounts the REAL
 * CameraScanner (no mock) to prove the two capability-layer states the task
 * calls out — permission denied and camera/browser unsupported — render
 * correctly through this workspace's own camera toggle, reusing the existing
 * component exactly as production will run it. The decode/consensus logic
 * itself remains CameraScanner.vitest.test.tsx's responsibility.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';

const mockT = (key: string) => key;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT }),
}));

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => vi.fn(), useParams: () => ({ sessionId: 'sess-1' }) };
});

vi.mock('../../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: 'clinic-1' }),
}));

vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: { role: 'WAREHOUSE_STAFF' } }),
}));

const getSession = vi.fn();
vi.mock('../../../services/api', () => ({
  inventoryCountService: {
    getSession: (...args: unknown[]) => getSession(...args),
    scan: vi.fn(),
    upsertLine: vi.fn(),
    submit: vi.fn(),
    cancel: vi.fn(),
    approve: vi.fn(),
  },
  inventoryService: {
    getAll: vi.fn().mockResolvedValue({ data: [] }),
  },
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

beforeEach(() => {
  vi.clearAllMocks();
  getSession.mockResolvedValue({ data: session() });
});

afterEach(() => {
  vi.restoreAllMocks();
  // @ts-expect-error — test-only teardown of a property this suite defines per-case.
  delete navigator.mediaDevices;
});

describe('PhysicalCountWorkspace — real CameraScanner capability states', () => {
  it('shows the unsupported-browser message when the origin/browser has no getUserMedia at all', async () => {
    // jsdom ships no navigator.mediaDevices by default — asserting it
    // explicitly rather than relying on that default.
    Object.defineProperty(navigator, 'mediaDevices', { value: undefined, configurable: true });

    renderWorkspace();
    await waitFor(() => expect(screen.getByTestId('physical-count-scan-panel')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('physical-count-camera-toggle'));

    await waitFor(() => expect(screen.getByText('scan.camera.unsupported')).toBeInTheDocument());
    // The keyboard-wedge path stays fully usable alongside the fallback notice.
    expect(screen.getByTestId('scan-input')).toBeInTheDocument();
  });

  it('shows the permission-denied message when getUserMedia is refused', async () => {
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: vi.fn().mockRejectedValue({ name: 'NotAllowedError' }) },
      configurable: true,
    });

    renderWorkspace();
    await waitFor(() => expect(screen.getByTestId('physical-count-scan-panel')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('physical-count-camera-toggle'));

    await waitFor(() => expect(screen.getByText('scan.camera.denied')).toBeInTheDocument());
    expect(screen.getByTestId('scan-input')).toBeInTheDocument();
  });
});
