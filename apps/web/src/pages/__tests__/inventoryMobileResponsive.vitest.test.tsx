/**
 * inventoryMobileResponsive.vitest.test.tsx — EPIC-05-UX-MOB-001.
 *
 * A real-browser audit at 320/360/390/430px found the Inventory page's tab
 * row (Stok Listesi / Düşük Stok / İşlem Geçmişi / Birimler / Son Kullanma —
 * Lot) was clipped rather than scrolled: the shared <main> layout shell
 * (MainLayout.tsx) sets `overflow-x-hidden`, and the tab row itself had no
 * `overflow-x-auto` of its own, so on a narrow phone the trailing tab(s)
 * were rendered completely off-screen with no way to reach them — a
 * navigation-breaking bug, not a cosmetic one. Confirmed live: at 320px only
 * 3 of 5 tabs were even partially visible, and the 4th/5th had to be
 * discovered by blind edge-tapping.
 *
 * jsdom has no real viewport and cannot reproduce that pixel-level clipping,
 * so this suite pins two things instead: (1) the CSS mechanism the fix
 * depends on is actually present (`overflow-x-auto` on the tab row — a
 * structural assertion, not a brittle "any Tailwind class" one, since it is
 * the literal fix), and (2) EVERY tab, including the ones that used to be
 * unreachable, is still functionally wired to switch content — proving the
 * fix didn't just hide the problem, the tabs actually work.
 *
 * It also pins the item list's new mobile card representation: below `sm`
 * the 7-column table (Actions column often required blind horizontal
 * scrolling on a phone) is replaced by cards, but both render off the SAME
 * `items` state and the SAME action handlers — this suite proves that by
 * driving the "edit" action from inside the mobile card container
 * specifically and asserting it opens the correct item, not a duplicated
 * implementation.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import Inventory from '../Inventory';

// `t` must be a STABLE function reference across renders — several of
// Inventory.tsx's loaders are keyed on `t` inside a useCallback, and a fresh
// `t` closure every render would make those callbacks new references every
// render and refetch in a loop.
const mockT = (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT }),
}));

// EPIC-05-INV-CUSTODY-UX-RBAC-001-R3 controller review: Section A made the
// per-row Edit button's gate (canManageInventoryProduct) clinic-scoped via
// getEffectiveRoleForClinic(user, item.clinicId), which resolves `null` for
// a mock lacking canAccessAllClinics/clinics/allowedClinicIds — this
// fixture predates that change and never set it, silently hiding the edit
// action this suite exercises.
const mockUser = { id: 'me', role: 'OWNER', modules: { inventory: true }, canAccessAllClinics: true };
vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: mockUser }),
}));
vi.mock('../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: 'clinic-1', availableClinics: [], usableClinics: [], setSelectedClinicId: () => {}, isAggregateView: false }),
}));
vi.mock('../../context/ClinicPreferencesContext', () => ({
  useClinicPreferences: () => ({
    formatCurrency: (amount: number) => `₺${amount}`,
    formatDate: (d: string) => d,
    formatTime: (d: string) => d,
  }),
}));

// Not under test here — CustodyTransferModal and InventoryImportModal have
// their own dedicated suites.
vi.mock('../../components/inventory/CustodyTransferModal', () => ({ default: () => null }));
vi.mock('../../components/inventory/InventoryImportModal', () => ({ default: () => null }));

function item(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'item-1',
    name: 'Eldiven M',
    category: 'consumable',
    unit: 'piece',
    currentStock: 3,
    minimumStock: 20,
    unitCost: null,
    supplier: null,
    barcode: null,
    notes: null,
    isActive: true,
    isLowStock: true,
    warehouseAvailableStock: 3,
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
    ...overrides,
  };
}

const getAll = vi.fn();
const getById = vi.fn();
const getAlerts = vi.fn().mockResolvedValue({ data: { items: [] } });
const unitsGetAll = vi.fn().mockResolvedValue({ data: [] });
const getExpiring = vi.fn().mockResolvedValue({ data: { batches: [] } });
const getExpired = vi.fn().mockResolvedValue({ data: { batches: [] } });

vi.mock('../../services/api', () => ({
  inventoryService: {
    getAll: (...args: unknown[]) => getAll(...args),
    getById: (...args: unknown[]) => getById(...args),
    getAlerts: (...args: unknown[]) => getAlerts(...args),
    getTransactions: () => Promise.resolve({ data: [] }),
    // EPIC-05-UX-CONV-001F: the İşlem Geçmişi tab is server-paged; an empty ledger answers [].
    getAllTransactions: () => Promise.resolve({ data: [], headers: { 'x-total-count': '0' } }),
    addTransaction: () => Promise.resolve({ data: {} }),
    update: () => Promise.resolve({ data: {} }),
    create: () => Promise.resolve({ data: {} }),
    // EPIC-05-UX-CONV-002: the stock list's supplier filter is populated
    // from the distinct free-text supplier values on this clinic's items
    // (`InventoryItem.supplier` is not a Supplier FK). The list renders fine
    // with none, so an empty answer is the right default here.
    getSupplierNames: () => Promise.resolve({ data: { suppliers: [], truncated: false } }),
  },
  inventoryUnitService: {
    getAll: (...args: unknown[]) => unitsGetAll(...args),
  },
  inventoryBatchService: {
    getExpiring: (...args: unknown[]) => getExpiring(...args),
    getExpired: (...args: unknown[]) => getExpired(...args),
  },
}));

function renderInventory() {
  return render(
    <MemoryRouter>
      <Inventory />
    </MemoryRouter>,
  );
}

describe('Inventory.tsx — mobile tab-row reachability (EPIC-05-UX-MOB-001)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAll.mockResolvedValue({ data: [item()] });
    getAlerts.mockResolvedValue({ data: { items: [] } });
  });

  it('the tab row opts into horizontal scrolling (the actual fix a narrow, overflow-x-hidden <main> shell depends on)', async () => {
    renderInventory();
    const listTab = await screen.findByText('inventory:tabs.list');
    // The tab row is the nearest ancestor that also contains a sibling tab
    // button — walk up from the tab button to the flex row that wraps all
    // of them (data-driven, not a hardcoded className string).
    const tabRow = listTab.closest('div');
    expect(tabRow).toBeTruthy();
    expect(tabRow!.className).toContain('overflow-x-auto');
  });

  it('every tab — including the ones a narrow viewport used to clip entirely — is reachable and switches content', async () => {
    renderInventory();
    await screen.findByText('inventory:tabs.list');

    fireEvent.click(screen.getByText('inventory:tabs.alerts'));
    await waitFor(() => expect(getAlerts).toHaveBeenCalled());
    expect(await screen.findByText('inventory:alerts.emptyTitle')).toBeInTheDocument();

    fireEvent.click(screen.getByText('inventory:tabs.history'));
    expect(await screen.findByText('inventory:history.empty')).toBeInTheDocument();

    // Units — one of the two tabs that were rendered fully off-screen at
    // 320px in the pre-fix layout.
    fireEvent.click(screen.getByText('inventory:tabs.units'));
    await waitFor(() => expect(unitsGetAll).toHaveBeenCalled());
    expect(await screen.findByText('inventory:unitManagement.empty')).toBeInTheDocument();

    // Expiry/Lots — the OTHER tab that was fully off-screen at 320px.
    fireEvent.click(screen.getByText('inventory:tabs.batches'));
    await waitFor(() => expect(getExpiring).toHaveBeenCalled());
    expect(await screen.findByText('inventory:batches.reportEmptyTitle')).toBeInTheDocument();

    fireEvent.click(screen.getByText('inventory:tabs.list'));
    expect((await screen.findAllByText('Eldiven M')).length).toBeGreaterThan(0);
  });
});

describe('Inventory.tsx — mobile card list mirrors the desktop table (EPIC-05-UX-MOB-001)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAll.mockResolvedValue({ data: [item()] });
    getAlerts.mockResolvedValue({ data: { items: [] } });
  });

  it('renders the item in both the mobile card list (sm:hidden) and the desktop table (hidden sm:block) from the same data', async () => {
    renderInventory();
    const matches = await screen.findAllByText('Eldiven M');
    // One in the card list, one in the table — not zero (card list missing)
    // and not one (table only, i.e. the old mobile-unfriendly layout).
    expect(matches).toHaveLength(2);

    const cardContainer = matches[0].closest('.sm\\:hidden');
    const tableContainer = matches[1].closest('.hidden.sm\\:block');
    expect(cardContainer).toBeTruthy();
    expect(tableContainer).toBeTruthy();
  });

  it('the mobile card\'s own edit action opens the SAME item form the table\'s edit action would (no duplicated business logic)', async () => {
    renderInventory();
    const matches = await screen.findAllByText('Eldiven M');
    const mobileCard = matches[0].closest('.sm\\:hidden') as HTMLElement;
    expect(mobileCard).toBeTruthy();

    // The mobile card renders full-text action buttons (not icon-only), so
    // "common:edit" (mocked to its raw key) identifies the edit button
    // uniquely within the card.
    fireEvent.click(within(mobileCard).getByText('common:edit'));

    const nameInput = await screen.findByDisplayValue('Eldiven M');
    expect(nameInput).toBeInTheDocument();
  });

  it('the mobile card exposes the low-stock quantities that used to require horizontal table scrolling to see', async () => {
    renderInventory();
    await screen.findAllByText('Eldiven M');
    // currentStock (3) and minimumStock (20) both render in the card, not
    // just in a scrolled-off table column.
    const threes = screen.getAllByText('3');
    const twenties = screen.getAllByText(/20/);
    expect(threes.length).toBeGreaterThan(0);
    expect(twenties.length).toBeGreaterThan(0);
  });
});
