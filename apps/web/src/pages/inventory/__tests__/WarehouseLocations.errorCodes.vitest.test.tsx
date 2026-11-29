/**
 * WarehouseLocations.errorCodes.vitest.test.tsx — F3-I18N-ERR-MSG-007.
 *
 * Real i18next (Turkish) + real locale bundles; only the API boundary and the
 * auth/clinic contexts are stubbed. Proves the location screen resolves every
 * LocationServiceError code the backend passes through — including the two it
 * used to ignore (LOCATION_NOT_FOUND, LOCATION_DEFAULT_CONFLICT) — and never
 * renders the backend sentence.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';

vi.mock('../../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: 'clinic-1' }),
}));
vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: { role: 'OWNER', normalizedRole: 'OWNER' } }),
}));

const getAll = vi.fn();
const update = vi.fn();
const setDefault = vi.fn();
vi.mock('../../../services/api', () => ({
  inventoryLocationService: {
    getAll: (...a: unknown[]) => getAll(...a),
    create: vi.fn(),
    update: (...a: unknown[]) => update(...a),
    setDefault: (...a: unknown[]) => setDefault(...a),
  },
}));

import i18n, { i18nReady } from '../../../i18n/config';
import WarehouseLocations from '../WarehouseLocations';

const LOCS = [
  { id: 'loc-1', clinicId: 'clinic-1', name: 'Ana Depo', normalizedName: 'ana depo', isActive: true, isDefault: true, createdAt: '', updatedAt: '' },
  { id: 'loc-2', clinicId: 'clinic-1', name: 'Raf B', normalizedName: 'raf b', isActive: true, isDefault: false, createdAt: '', updatedAt: '' },
];

const backendError = (status: number, error: string, code?: string) =>
  Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data: code ? { error, code } : { error } } });

beforeAll(async () => {
  await i18nReady;
  await i18n.changeLanguage('tr');
});

beforeEach(() => {
  getAll.mockReset().mockResolvedValue({ data: LOCS });
  update.mockReset();
  setDefault.mockReset();
});

async function clickSetDefault() {
  render(<WarehouseLocations />);
  const btn = await screen.findByTestId('warehouse-location-set-default-loc-2');
  fireEvent.click(btn);
  return screen.findByTestId('warehouse-location-message');
}

describe('WarehouseLocations error codes (MSG-007)', () => {
  it('LOCATION_NOT_FOUND → specific Turkish message, no raw backend text', async () => {
    setDefault.mockRejectedValue(backendError(404, 'Location not found in this clinic', 'LOCATION_NOT_FOUND'));
    const msg = await clickSetDefault();
    expect(msg.textContent).toBe(i18n.t('inventory:warehouseLocations.errors.locationNotFound'));
    expect(msg.textContent).not.toContain('Location not found');
  });

  it('LOCATION_DEFAULT_CONFLICT → specific Turkish message', async () => {
    setDefault.mockRejectedValue(backendError(409, 'Failed to set the default location', 'LOCATION_DEFAULT_CONFLICT'));
    const msg = await clickSetDefault();
    expect(msg.textContent).toBe(i18n.t('inventory:warehouseLocations.errors.defaultConflict'));
  });

  it('LOCATION_INACTIVE keeps its existing message', async () => {
    setDefault.mockRejectedValue(backendError(409, 'An inactive location cannot be made the default', 'LOCATION_INACTIVE'));
    const msg = await clickSetDefault();
    expect(msg.textContent).toBe(i18n.t('inventory:warehouseLocations.errors.locationInactive'));
  });

  it('an uncoded 500 → contextual localized fallback, raw sentence never shown', async () => {
    setDefault.mockRejectedValue(backendError(500, 'Inventory location operation failed'));
    const msg = await clickSetDefault();
    expect(msg.textContent).toBe(i18n.t('inventory:warehouseLocations.saveError'));
    expect(msg.textContent).not.toContain('Inventory location operation failed');
  });

  it('an unknown future code → the same fallback, never the raw sentence', async () => {
    setDefault.mockRejectedValue(backendError(409, 'Some brand new English sentence', 'LOCATION_SOMETHING_NEW'));
    const msg = await clickSetDefault();
    expect(msg.textContent).toBe(i18n.t('inventory:warehouseLocations.saveError'));
    await waitFor(() => expect(screen.queryByText(/brand new English/)).toBeNull());
  });
});
