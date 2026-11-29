/**
 * custodyBoardCustodianSearch.vitest.test.tsx — EPIC-05-PROD-REMEDIATION-BATCH-002-R1.
 *
 * Drives the REAL SearchableSelect (not the one-click stub every other
 * CustodyBoard suite uses — see custodyBoardClinicRefresh.vitest.test.tsx's
 * own mock) inside a real, StrictMode-rendered CustodyBoard, to prove the
 * "custodian search stuck on Yükleniyor..." blocker is actually fixed
 * end to end for its real caller, not just in SearchableSelect's own
 * isolated suite. Types a PRACTITIONER's name (the exact case the delivery
 * report could not verify live) and asserts the result renders and gets
 * picked.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import CustodyBoard from '../CustodyBoard';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: 'clinic-1' }),
}));

const mockUser = { id: 'me', role: 'OWNER', canAccessAllClinics: true };
vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: mockUser }),
}));

const getSummary = vi.fn().mockResolvedValue({ data: { rows: [], capped: false } });
const getAll = vi.fn().mockResolvedValue({ data: [] });
const getClinicCustodyDirectory = vi.fn();
const inventoryGetAll = vi.fn().mockResolvedValue({ data: [] });
const getCompositionAnalytics = vi.fn().mockResolvedValue({ data: { depoda: 0, zimmette: 0, karantinada: 0, total: 0 } });
const getTopCustodianAnalytics = vi.fn().mockResolvedValue({
  data: { top: [], otherCount: 0, otherCustodianCount: 0, totalCustodians: 0, totalRecords: 0 },
});
vi.mock('../../../services/api', () => ({
  inventoryCustodyService: {
    getSummary: (...a: unknown[]) => getSummary(...a),
    getAll: (...a: unknown[]) => getAll(...a),
    receiveReturn: vi.fn(),
    getCompositionAnalytics: (...a: unknown[]) => getCompositionAnalytics(...a),
    getTopCustodianAnalytics: (...a: unknown[]) => getTopCustodianAnalytics(...a),
  },
  inventoryService: {
    getAll: (...a: unknown[]) => inventoryGetAll(...a),
  },
  userService: {
    getClinicCustodyDirectory: (...a: unknown[]) => getClinicCustodyDirectory(...a),
  },
}));

function renderBoard() {
  return render(
    <React.StrictMode>
      <MemoryRouter>
        <CustodyBoard />
      </MemoryRouter>
    </React.StrictMode>,
  );
}

beforeEach(() => {
  getSummary.mockReset().mockResolvedValue({ data: { rows: [], capped: false } });
  getAll.mockReset().mockResolvedValue({ data: [] });
  inventoryGetAll.mockReset().mockResolvedValue({ data: [] });
  getCompositionAnalytics.mockReset().mockResolvedValue({ data: { depoda: 0, zimmette: 0, karantinada: 0, total: 0 } });
  getTopCustodianAnalytics.mockReset().mockResolvedValue({
    data: { top: [], otherCount: 0, otherCustodianCount: 0, totalCustodians: 0, totalRecords: 0 },
  });
  getClinicCustodyDirectory.mockReset().mockResolvedValue({
    data: [
      { id: 'dentist-1', firstName: 'Ayşe', lastName: 'Yılmaz' },
      { id: 'assistant-1', firstName: 'Zeynep', lastName: 'Kaya' },
    ],
  });
});

describe('CustodyBoard — real custodian search (Defect B / SearchableSelect regression)', () => {
  it('typing a PRACTITIONER\'s name finds them (getClinicStaff\'s narrowed picker would have returned nothing) and the search never gets stuck loading', async () => {
    renderBoard();

    fireEvent.click(screen.getByRole('combobox', { name: 'inventory:custody.filters.custodianSearch' }));
    await waitFor(() => expect(getClinicCustodyDirectory).toHaveBeenCalledWith('clinic-1'));

    const listbox = screen.getByRole('listbox');
    await waitFor(() => expect(within(listbox).queryByText('common:loading')).not.toBeInTheDocument());

    fireEvent.change(screen.getByLabelText('inventory:shared.select.searchLabel'), { target: { value: 'Ayşe' } });

    // Wait for the RE-FILTERED result specifically (Zeynep dropping out),
    // not just Ayşe's presence — she is already shown in the unfiltered
    // initial-open list, so asserting on her alone would pass before the
    // debounced re-query actually ran.
    await waitFor(() => expect(within(listbox).queryByText('Zeynep Kaya')).not.toBeInTheDocument(), { timeout: 2000 });
    expect(within(listbox).getByText('Ayşe Yılmaz')).toBeInTheDocument();

    fireEvent.click(within(listbox).getByText('Ayşe Yılmaz'));
    await waitFor(() => expect(getSummary).toHaveBeenLastCalledWith(expect.objectContaining({ custodianUserId: 'dentist-1' })));
  });

  it('reopening the dropdown after a search still resolves (no permanently stuck spinner across opens)', async () => {
    renderBoard();

    const openAndSearch = async (query: string) => {
      fireEvent.click(screen.getByRole('combobox', { name: 'inventory:custody.filters.custodianSearch' }));
      const listbox = screen.getByRole('listbox');
      await waitFor(() => expect(within(listbox).queryByText('common:loading')).not.toBeInTheDocument());
      fireEvent.change(screen.getByLabelText('inventory:shared.select.searchLabel'), { target: { value: query } });
      await waitFor(() => expect(within(listbox).queryByText('common:loading')).not.toBeInTheDocument(), { timeout: 2000 });
      return listbox;
    };

    let listbox = await openAndSearch('Ayşe');
    expect(within(listbox).getByText('Ayşe Yılmaz')).toBeInTheDocument();

    fireEvent.keyDown(screen.getByLabelText('inventory:shared.select.searchLabel'), { key: 'Escape' });
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();

    listbox = await openAndSearch('Zeynep');
    expect(within(listbox).getByText('Zeynep Kaya')).toBeInTheDocument();
  });
});
