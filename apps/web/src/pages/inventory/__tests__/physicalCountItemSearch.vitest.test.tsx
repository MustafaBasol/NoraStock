/**
 * physicalCountItemSearch.vitest.test.tsx — EPIC-05-PROD-REMEDIATION-BATCH-002-R1.
 *
 * Drives the REAL SearchableSelect (every other PhysicalCountWorkspace suite
 * mocks it to a one-click stub — see PhysicalCountWorkspace.vitest.test.tsx's
 * own mock) inside a real, StrictMode-rendered workspace, to prove the item
 * search's "stuck on Yükleniyor..." blocker is fixed end to end for its real
 * caller — the second consumer named in the controller review, alongside
 * Custody Board's custodian search (custodyBoardCustodianSearch.vitest.test.tsx).
 * Does NOT touch the scanner/camera surfaces — those have their own suites.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';

const mockT = (key: string, opts?: Record<string, unknown>) => (opts ? `${key}${JSON.stringify(opts)}` : key);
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
const inventoryGetAll = vi.fn();
vi.mock('../../../services/api', () => ({
  inventoryCountService: {
    getSession: (...args: unknown[]) => getSession(...args),
    scan: vi.fn(),
    upsertLine: vi.fn(),
    submit: vi.fn(),
    cancel: vi.fn(),
    approve: vi.fn(),
    // Fires for a LOT/SERIALIZED selection (sublabel set) — see fetchItems'
    // sublabel below. Not this suite's concern; resolved harmlessly.
    getEligibleBatches: vi.fn().mockResolvedValue({ data: [] }),
  },
  inventoryService: {
    getAll: (...args: unknown[]) => inventoryGetAll(...args),
  },
}));

vi.mock('../../../components/inventory/CameraScanner', () => ({ default: () => null }));

import PhysicalCountWorkspace from '../PhysicalCountWorkspace';

vi.mock('../../../context/ClinicPreferencesContext', async () => (await import('../../../test/clinicPreferencesMock')).clinicPreferencesContextMock());

function session() {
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
  };
}

function renderWorkspace() {
  return render(
    <React.StrictMode>
      <MemoryRouter>
        <PhysicalCountWorkspace />
      </MemoryRouter>
    </React.StrictMode>,
  );
}

const ITEMS = [
  { id: 'item-1', name: 'Cerrahi Maske', trackingType: 'QUANTITY' },
  { id: 'item-2', name: 'Anestezi Ampulü', trackingType: 'LOT' },
];

beforeEach(() => {
  getSession.mockReset().mockResolvedValue({ data: session() });
  // Mirrors the REAL server-side ?search= filtering fetchItems relies on
  // (see PhysicalCountWorkspace.tsx's fetchItems / GET /inventory) — unlike
  // CustodyBoard's fetchStaff, this path does not re-filter client-side, so
  // a mock that ignores `search` would never actually exercise re-querying.
  inventoryGetAll.mockReset().mockImplementation(async (opts: { search?: string } = {}) => ({
    data: opts.search
      ? ITEMS.filter((i) => i.name.toLocaleLowerCase().includes(opts.search!.toLocaleLowerCase()))
      : ITEMS,
  }));
});

describe('PhysicalCountWorkspace — real item search (Defect A / SearchableSelect regression)', () => {
  it('typing an item name continuously finds it, and the search never gets stuck loading', async () => {
    renderWorkspace();
    await waitFor(() => expect(screen.getByTestId('physical-count-manual-form')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('combobox', { name: 'inventory:physicalCount.workspace.itemLabel' }));
    await waitFor(() => expect(inventoryGetAll).toHaveBeenCalled());

    const listbox = screen.getByRole('listbox');
    await waitFor(() => expect(within(listbox).queryByText('common:loading')).not.toBeInTheDocument());
    expect(within(listbox).getByText('Cerrahi Maske')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('inventory:shared.select.searchLabel'), { target: { value: 'Anestezi' } });
    await waitFor(() => expect(within(listbox).queryByText('Cerrahi Maske')).not.toBeInTheDocument(), { timeout: 2000 });
    expect(within(listbox).getByText('Anestezi Ampulü')).toBeInTheDocument();

    fireEvent.click(within(listbox).getByText('Anestezi Ampulü'));
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());
  });

  it('a zero-result item search exits loading and shows the no-matches state, not a permanent spinner', async () => {
    renderWorkspace();
    await waitFor(() => expect(screen.getByTestId('physical-count-manual-form')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('combobox', { name: 'inventory:physicalCount.workspace.itemLabel' }));
    const listbox = screen.getByRole('listbox');
    await waitFor(() => expect(within(listbox).queryByText('common:loading')).not.toBeInTheDocument());

    fireEvent.change(screen.getByLabelText('inventory:shared.select.searchLabel'), { target: { value: 'nonexistent-item-xyz' } });

    // Wait for the RE-FILTERED (empty) result specifically — "loading
    // absent" is already true before the debounced re-query even fires, so
    // asserting on it alone would pass without ever waiting through the
    // fetch cycle this test means to exercise.
    await waitFor(() => expect(within(listbox).queryByText('Cerrahi Maske')).not.toBeInTheDocument(), { timeout: 2000 });
    expect(within(listbox).getByText(/inventory:shared\.select\.noMatches/)).toBeInTheDocument();
  });
});
