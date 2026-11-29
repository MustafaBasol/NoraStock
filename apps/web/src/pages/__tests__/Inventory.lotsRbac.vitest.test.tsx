/**
 * Inventory.lotsRbac.vitest.test.tsx — RBAC-UX-01.
 * GET /inventory/batches/expiring and /expired need inventory.expiry.read (canViewInventoryLots): roles without it never
 * call them (no 403 swallowed into an empty batches tab) and do not get the "Son Kullanma / Lot" tab; authorized roles are
 * unchanged.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import Inventory from '../Inventory';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key }),
}));

let mockRole = 'OWNER';
vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'me', role: mockRole, effectiveRole: mockRole, modules: { inventory: true }, canAccessAllClinics: true } }),
}));
vi.mock('../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: 'clinic-A', availableClinics: [], usableClinics: [], setSelectedClinicId: () => {}, isAggregateView: false }),
}));
vi.mock('../../context/ClinicPreferencesContext', () => ({
  useClinicPreferences: () => ({ formatCurrency: (a: number) => `TRY${a}`, formatDate: (d: string) => d, formatTime: (d: string) => d }),
}));
vi.mock('../../components/inventory/CustodyTransferModal', () => ({ default: () => null }));
vi.mock('../../components/inventory/InventoryImportModal', () => ({ default: () => null }));

const getExpiring = vi.fn();
const getExpired = vi.fn();
const getAll = vi.fn();
vi.mock('../../services/api', () => ({
  inventoryService: {
    getAll: (...a: unknown[]) => getAll(...a),
    getById: vi.fn(),
    getAlerts: () => Promise.resolve({ data: { items: [] } }),
    getTransactions: () => Promise.resolve({ data: [] }),
    addTransaction: () => Promise.resolve({ data: {} }),
    update: vi.fn(),
    create: vi.fn(),
    getSupplierNames: () => Promise.resolve({ data: { suppliers: [], truncated: false } }),
  },
  inventoryUnitService: { getAll: () => Promise.resolve({ data: [] }), create: vi.fn(), update: vi.fn() },
  inventoryBatchService: {
    getExpiring: (...a: unknown[]) => getExpiring(...a),
    getExpired: (...a: unknown[]) => getExpired(...a),
  },
}));

const renderInventory = () => render(<MemoryRouter><Inventory /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  mockRole = 'OWNER';
  getAll.mockResolvedValue({ data: [] });
  getExpiring.mockResolvedValue({ data: { batches: [] } });
  getExpired.mockResolvedValue({ data: { batches: [] } });
});

describe('Inventory — expiry endpoints follow canViewInventoryLots', () => {
  it.each(['OWNER', 'SITE_MANAGER', 'PRACTITIONER', 'WAREHOUSE_MANAGER'])('%s: loads expiring + expired and shows the lots tab', async (role) => {
    mockRole = role;
    renderInventory();
    await waitFor(() => expect(getExpiring).toHaveBeenCalled());
    expect(getExpired).toHaveBeenCalled();
    expect(await screen.findByText('inventory:tabs.batches')).toBeTruthy();
  });

  it.each(['FRONT_DESK', 'FINANCE', 'ASSISTANT'])('%s: never calls expiring / expired and has no lots tab', async (role) => {
    mockRole = role;
    renderInventory();
    await waitFor(() => expect(getAll).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 50));
    expect(getExpiring).not.toHaveBeenCalled();
    expect(getExpired).not.toHaveBeenCalled();
    expect(screen.queryByText('inventory:tabs.batches')).toBeNull();
  });
});
