/**
 * unitMaterializationWorkflow.vitest.test.tsx — EPIC-05-TRACE-UNIT-001-R3,
 * rewritten for R4 (one-click full physical identity) and again for R5
 * (source-agnostic product-level reconciliation).
 *
 * ── WHY THIS FILE EXISTS ─────────────────────────────────────────────────
 * Production, three times.
 *
 * R1/R2 shipped an overview label dialog that printed ALREADY-EXISTING
 * parcels: a clinic holding ONE custody record for "Bonding Ajanı, 30 adet"
 * selected it and got ONE label. R3 added a separate verb to repair that —
 * "Tekil Birimlere Ayır", behind a second button, a second dialog and a
 * quantity box, offered only for SERIALIZED products. The operator never found
 * it, and for their QUANTITY-tracked bonding agent it was never offered at all.
 *
 * R4 made the first print create the identities, in one click. That worked,
 * and produced the next two production defects:
 *
 *   - stock that entered through a path writing NO custody record (opening
 *     stock, Excel import, manual `Stok Hareketi Ekle → Giriş`, a positive
 *     adjustment) had no row to tick, so the dialog said "Etiketlenebilir
 *     fiziksel kayıt bulunamadı" over a shelf holding five boxes;
 *   - after a successful first print of ten boxes, the ten identities came
 *     back as TEN IDENTICAL ROWS, and the operator who wanted "five more"
 *     had to read ten indistinguishable lines to work out what was done.
 *
 * R5 freezes the workflow to exactly this, and nothing else:
 *
 *   Genel Bakış -> Etiket Yazdır -> read the three numbers -> press the one
 *   button that says what you want
 *
 * This suite renders the REAL ProDashboard, opens the REAL dialog against the
 * REAL /auth/me payload, and drives that journey end to end.
 *
 * ── THE THINGS IT IS ACTUALLY DEFENDING ──────────────────────────────────
 * 1. THE THREE NUMBERS ARE ON SCREEN, per product — §1. Depoda / Kayıtlı
 *    etiket / Yeni-etiketsiz, which is the whole decision.
 * 2. NO QUANTITY INPUT AND NO SPLIT ACTION, for any tracking mode — §1.
 *    Carried forward from R4 unchanged; both were deleted and stay deleted.
 * 3. THE THREE ACTIONS MEAN EXACTLY WHAT THEY SAY — §2. New-only prints the
 *    new ones, reprint creates nothing, print-all prints both.
 * 4. THE DIALOG NEVER PROMISES WHAT THE SERVER WILL REFUSE — §4. Printing is
 *    a broader permission than creating identities, and R5 widened neither.
 * 5. THE COMMAND KEY IS PER-INTENT, NOT PER-CLICK — §5.
 *
 * The DB-backed half — that the arithmetic balances, that the item lock bounds
 * two concurrent first prints, that a reprint recovers the same identities
 * from persisted provenance, that a purchase receipt is not double-counted —
 * lives in
 * server/src/tests/dbVerification/inventoryLabelReconciliationDb.test.ts and
 * server/src/tests/dbVerification/inventoryOneClickLabelIdentityDb.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import React from 'react';
import ProDashboard from '../ProDashboard';
import { normalizeRole } from '../../../utils/permissions';

const defaultMockT = (key: string, opts?: Record<string, unknown>) =>
  (opts?.defaultValue as string | undefined) ?? key;
/**
 * Overridable per-test. Most tests only care WHICH key was requested (the
 * default just echoes the key back), but the count assertions need to see the
 * interpolation values i18next would otherwise substitute into the real
 * translation string.
 */
let mockT: (key: string, opts?: Record<string, unknown>) => string = defaultMockT;
/**
 * A STABLE function reference, deliberately not defined inline inside the
 * mock factory: `useTranslation` is called on every render, and
 * CustodyLabelPrintModal's own `load` callback depends on `t`
 * (`useCallback([itemId, t])`). A `t` that is a new function identity every
 * render would recreate `load` every render and re-trigger its effect in a
 * loop — this indirection exists so `mockT` can be swapped per test while
 * `t` itself never changes identity.
 */
function tWrapper(key: string, opts?: Record<string, unknown>): string {
  return mockT(key, opts);
}
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: tWrapper }),
}));

vi.mock('../../../context/ClinicPreferencesContext', () => ({
  useClinicPreferences: () => ({
    formatCurrency: (amount: number) => `TRY ${amount}`,
    formatDate: (d: string) => String(d),
  }),
}));

vi.mock('../../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: 'clinic-1', availableClinics: [] }),
}));

/** The authenticated user as GET /api/auth/me returns it. */
function authMeUser(role: string, opts: { canAccessAllClinics?: boolean } = {}) {
  const canAccessAllClinics = opts.canAccessAllClinics ?? (role === 'OWNER' || role === 'ORG_ADMIN');
  const normalizedRole = normalizeRole(role, canAccessAllClinics);
  const manages = normalizedRole === 'OWNER' || normalizedRole === 'ORG_ADMIN' || normalizedRole === 'SITE_MANAGER';
  return {
    id: 'user-1',
    firstName: 'Ayşe',
    lastName: 'Yılmaz',
    email: 'ayse@example.com',
    role,
    normalizedRole,
    organizationId: 'org-1',
    canAccessAllClinics,
    allowedClinicIds: ['clinic-1'],
    organization: { id: 'org-1', name: 'NoraMedi', slug: 'noramedi', status: 'active' },
    clinics: [
      { id: 'clinic-1', name: 'Merkez', slug: 'merkez', status: 'active', timezone: 'Europe/Istanbul', currency: 'TRY', memberRole: role.toUpperCase() },
    ],
    clinic: { id: 'clinic-1', name: 'Merkez', currency: 'TRY', timezone: 'Europe/Istanbul' },
    defaultClinicId: 'clinic-1',
    permissions: {
      canViewOrganizationDashboard: manages,
      canDeletePatient: manages,
      canManageUsers: manages,
      canViewReports: manages,
      canManagePayments: manages,
      canManageInventory: manages,
      canManageBranches: manages,
      canAssignUserClinics: manages,
      canManageWhatsAppConnections: manages,
      canViewWhatsAppStatus: manages,
      canAssignWhatsAppToClinic: manages,
    },
    modules: { inventory: true },
  };
}

let currentUser: ReturnType<typeof authMeUser> = authMeUser('OWNER');
vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: currentUser, token: null, isAuthenticated: true, login: vi.fn(), logout: vi.fn() }),
}));

const getDashboard = vi.fn();
const getProfitability = vi.fn();
const getUnits = vi.fn();
const getCustody = vi.fn();
const getLabelGroups = vi.fn();
const generateLabels = vi.fn();
const generateGroupLabels = vi.fn();
const getItems = vi.fn();
vi.mock('../../../services/api', () => ({
  inventoryDashboardService: { get: (...a: unknown[]) => getDashboard(...a) },
  treatmentCostingService: { getProfitability: (...a: unknown[]) => getProfitability(...a) },
  inventoryUnitService: { getAll: (...a: unknown[]) => getUnits(...a) },
  inventoryService: { create: vi.fn(), getAll: (...a: unknown[]) => getItems(...a), getById: vi.fn() },
  supplierService: { create: vi.fn(), getAll: vi.fn().mockResolvedValue({ data: [] }), getById: vi.fn() },
  purchaseInvoiceService: { create: vi.fn(), getLastPrices: vi.fn().mockResolvedValue({ data: { prices: [] } }) },
  inventoryCustodyService: {
    getAll: (...a: unknown[]) => getCustody(...a),
    getLabelGroups: (...a: unknown[]) => getLabelGroups(...a),
    generateLabels: (...a: unknown[]) => generateLabels(...a),
    generateGroupLabels: (...a: unknown[]) => generateGroupLabels(...a),
  },
}));

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

function dashboardPayload() {
  return {
    generatedAt: '2026-08-31T00:00:00.000Z',
    windowMonths: 6,
    kpis: {
      totalInventoryValue: 1000,
      criticalStockItemCount: 4,
      expiringLotsWithin60Days: 2,
      openSupplierPayable: 500,
      consumptionCostThisMonth: 250,
      activeCustodyCount: 1,
    },
    charts: {
      consumptionTrend: [{ month: '2026-08', quantity: 0, treatmentUseQuantity: 0, otherQuantity: 0, cost: 0 }],
      topConsumedItems: [],
      supplierPurchasing: [],
    },
    actionCenter: {
      criticalStockItemCount: 4,
      expiringLotsWithin60Days: 2,
      recalledOrQuarantinedCount: 0,
      pendingPurchaseInvoicesCount: 1,
      activeCustodyCount: 1,
    },
  };
}

const ITEM_ID = 'item-bonding';
const GROUP_KEY = `${ITEM_ID}::`;

/**
 * Builds one group as GET /inventory/custody/label-groups answers it.
 *
 * The three quantities are what the operator reads, and `newLabelCount` /
 * `existingLabelCount` are what the buttons print — supplied BY THE SERVER
 * rather than re-derived in the client, which is the point: a fractional
 * container is one sticker for 2.5 of quantity, and only one place in the
 * system gets to decide that.
 */
function labelGroup(over: Partial<Record<string, unknown>> = {}) {
  const warehouse = (over.warehousePhysicalQuantity as number) ?? 30;
  const labeled = (over.labeledQuantity as number) ?? 0;
  const unlabeled = (over.unlabeledQuantity as number) ?? warehouse - labeled;
  return {
    groupKey: GROUP_KEY,
    itemId: ITEM_ID,
    itemName: 'Bonding Ajanı',
    unit: 'adet',
    trackingType: 'QUANTITY',
    batchId: null,
    lotNo: null,
    serialNo: null,
    expiryDate: null,
    isExpired: false,
    warehousePhysicalQuantity: warehouse,
    labeledQuantity: labeled,
    labeledIdentityCount: labeled,
    unlabeledQuantity: unlabeled,
    aggregateQuantity: unlabeled,
    unbackedQuantity: 0,
    reconciled: warehouse === labeled + unlabeled,
    newLabelCount: unlabeled,
    existingLabelCount: labeled,
    ...over,
  };
}

/** THE production case, exactly as reported: 30 boxes, nothing labeled yet. */
const AGGREGATE_GROUP = labelGroup();

const LABEL_ACTION = 'inventory:proDashboard.quickActions.printLabels';

/** A label response: PDF bytes plus the two counters the dialog reads. */
function labelResponse(labelCount: number, materializedCount: number) {
  return {
    data: new Uint8Array([37, 80, 68, 70]),
    headers: {
      'x-norastock-label-count': String(labelCount),
      'x-norastock-materialized-units': String(materializedCount),
    },
  };
}

function groupsResponse(groups: unknown[], capped = false) {
  return { data: { groups, capped } };
}

function actionEl(id: string): HTMLElement | null {
  const label = screen.queryByText(`inventory:proDashboard.quickActions.${id}`);
  return label ? (label.closest('a, button') as HTMLElement) : null;
}

async function openLabelDialog() {
  render(
    <MemoryRouter initialEntries={['/inventory/pro']}>
      <LocationProbe />
      <ProDashboard />
    </MemoryRouter>,
  );
  await screen.findByText(LABEL_ACTION);
  fireEvent.click(actionEl('printLabels')!);
  return screen.findByTestId('custody-label-print-modal');
}

/** The three action buttons of the one group, by mode. */
function actionButton(mode: 'new' | 'existing' | 'all'): HTMLButtonElement {
  return screen.getByTestId(`custody-label-group-print-${mode}-${GROUP_KEY}`) as HTMLButtonElement;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockT = defaultMockT;
  currentUser = authMeUser('OWNER');
  getDashboard.mockResolvedValue({ data: dashboardPayload() });
  getProfitability.mockResolvedValue({ data: { services: [], totals: {} } });
  getUnits.mockResolvedValue({ data: [] });
  getItems.mockResolvedValue({ data: [{ id: ITEM_ID, name: 'Katalog — Bonding' }] });
  getCustody.mockResolvedValue({ data: [] });
  getLabelGroups.mockResolvedValue(groupsResponse([AGGREGATE_GROUP]));
  generateGroupLabels.mockResolvedValue(labelResponse(30, 30));

  (URL as any).createObjectURL = vi.fn(() => 'blob:labels');
  (URL as any).revokeObjectURL = vi.fn();
  vi.spyOn(window, 'open').mockReturnValue({} as Window);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ═══════════════════════════════════════════════════════════════════════════
describe('1. The group line states the three numbers, and asks nothing', () => {
  it('reads as 30 in the warehouse, 0 labeled, 30 still needing a sticker', async () => {
    mockT = (key, opts) => {
      if (key === 'inventory:labels.group.inWarehouse') return `WH:${opts?.count}`;
      if (key === 'inventory:labels.group.labeled') return `LABELED:${opts?.count}`;
      if (key === 'inventory:labels.group.unlabeled') return `UNLABELED:${opts?.count}`;
      return (opts?.defaultValue as string | undefined) ?? key;
    };
    const modal = await openLabelDialog();
    await within(modal).findByText('Bonding Ajanı');

    // THE line R5 exists to put on screen. Thirty pieces is ONE product line,
    // not thirty rows — the production defect was the mirror image of this.
    expect(screen.getByTestId(`custody-label-group-counts-${GROUP_KEY}`).textContent)
      .toBe('WH:30 · LABELED:0 · UNLABELED:30');
    expect(screen.getAllByTestId(/^custody-label-group-item-bonding/)).toHaveLength(1);
  });

  it('offers NO split action and NO quantity input, for any tracking mode', async () => {
    // The two things the frozen product contract forbids, asserted as the
    // absences they are. Carried forward from R4 verbatim in intent.
    for (const trackingType of ['QUANTITY', 'LOT', 'SERIALIZED'] as const) {
      getLabelGroups.mockResolvedValue(groupsResponse([labelGroup({ trackingType })]));
      const modal = await openLabelDialog();
      await within(modal).findByText('Bonding Ajanı');

      expect(screen.queryByTestId('custody-unit-split-dialog')).toBeNull();
      expect(screen.queryByTestId('custody-unit-split-quantity')).toBeNull();
      expect(modal.querySelector('input[type="number"]')).toBeNull();
      // ...and every tracking mode is told the SAME thing, because the
      // accounting mode does not decide whether boxes can be labelled.
      expect(screen.getByTestId(`custody-label-aggregate-notice-${GROUP_KEY}`).textContent)
        .toBe('inventory:labels.materialize.aggregateNotice');
      // Unmount between iterations, so the next `getByTestId` cannot be
      // satisfied by the previous tracking mode's still-mounted dialog.
      cleanup();
    }
  });

  it('a fully labeled product offers only the reprint, and says nothing about creating', async () => {
    getLabelGroups.mockResolvedValue(
      groupsResponse([labelGroup({ warehousePhysicalQuantity: 10, labeledQuantity: 10, unlabeledQuantity: 0 })]),
    );
    const modal = await openLabelDialog();
    await within(modal).findByText('Bonding Ajanı');

    expect(actionButton('new').disabled).toBe(true);
    expect(actionButton('existing').disabled).toBe(false);
    // Nothing would be created, so the "this will create identities" sentence
    // must not appear — it would be a promise about a write that cannot happen.
    expect(screen.queryByTestId(`custody-label-aggregate-notice-${GROUP_KEY}`)).toBeNull();
  });

  it('a FRACTIONAL unbacked remainder is one container and offers ONE label', async () => {
    // 2.5 kg of alginate on the shelf with no custody row: one container, one
    // sticker. The server decides this and sends `newLabelCount: 1` against an
    // `unlabeledQuantity` of 2.5 — the client must render the COUNT, not the
    // quantity, or the button would offer "2.5 labels".
    getLabelGroups.mockResolvedValue(
      groupsResponse([
        labelGroup({
          warehousePhysicalQuantity: 2.5,
          labeledQuantity: 0,
          unlabeledQuantity: 2.5,
          aggregateQuantity: 0,
          unbackedQuantity: 2.5,
          newLabelCount: 1,
          existingLabelCount: 0,
        }),
      ]),
    );
    mockT = (key, opts) => {
      if (key === 'inventory:labels.group.printNew') return `NEW:${opts?.count}`;
      return (opts?.defaultValue as string | undefined) ?? key;
    };
    const modal = await openLabelDialog();
    await within(modal).findByText('Bonding Ajanı');
    expect(actionButton('new').textContent).toContain('NEW:1');
  });

  it('drift between stock and custody is DISCLOSED, never silently absorbed', async () => {
    getLabelGroups.mockResolvedValue(
      groupsResponse([
        labelGroup({
          warehousePhysicalQuantity: 4,
          labeledQuantity: 10,
          unlabeledQuantity: 0,
          aggregateQuantity: 0,
          unbackedQuantity: 0,
          newLabelCount: 0,
          existingLabelCount: 10,
          reconciled: false,
        }),
      ]),
    );
    const modal = await openLabelDialog();
    await within(modal).findByText('Bonding Ajanı');
    // The operator is told the numbers do not add up, because the cause is
    // pre-existing stock/custody divergence they may need to correct in Stok
    // Yönetimi — not something printing can or should fix.
    expect(screen.getByTestId(`custody-label-group-drift-${GROUP_KEY}`)).toBeTruthy();
    // ...and the existing labels remain reprintable, which writes nothing.
    expect(actionButton('existing').disabled).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe('2. The three actions mean exactly what they say', () => {
  it('NEW creates and prints only the missing identities, and refreshes the numbers', async () => {
    const modal = await openLabelDialog();
    await within(modal).findByText('Bonding Ajanı');

    // What the server answers with AFTER the first print: everything labeled.
    getLabelGroups.mockResolvedValue(
      groupsResponse([labelGroup({ warehousePhysicalQuantity: 30, labeledQuantity: 30, unlabeledQuantity: 0 })]),
    );

    fireEvent.click(actionButton('new'));
    await waitFor(() => expect(generateGroupLabels).toHaveBeenCalledTimes(1));

    // ONE request, naming the GROUP and the MODE. No custody record ids: for
    // unbacked stock they do not exist yet, which is exactly why the group
    // form had to exist at all.
    const sent = generateGroupLabels.mock.calls[0][0];
    expect(sent.itemId).toBe(ITEM_ID);
    expect(sent.batchId).toBeNull();
    expect(sent.mode).toBe('NEW');
    expect(sent.requestId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);

    // The numbers refresh — they ARE the state this print changed — and the
    // dialog says what happened.
    await waitFor(() =>
      expect(actionButton('new').disabled).toBe(true),
    );
    expect(screen.getByTestId('custody-unit-split-notice')).toBeTruthy();

    // And the route never moved through any of it.
    expect(screen.getByTestId('location').textContent).toBe('/inventory/pro');
  });

  it('EXISTING is a pure reprint: same mode, nothing created, no banner', async () => {
    getLabelGroups.mockResolvedValue(
      groupsResponse([labelGroup({ warehousePhysicalQuantity: 10, labeledQuantity: 10, unlabeledQuantity: 0 })]),
    );
    generateGroupLabels.mockResolvedValue(labelResponse(10, 0));
    const modal = await openLabelDialog();
    await within(modal).findByText('Bonding Ajanı');

    for (let i = 0; i < 2; i += 1) {
      fireEvent.click(actionButton('existing'));
      await waitFor(() => expect(generateGroupLabels).toHaveBeenCalledTimes(i + 1));
    }
    // Both attempts are the SAME command shape, and neither created anything.
    expect(generateGroupLabels.mock.calls[0][0].mode).toBe('EXISTING');
    expect(generateGroupLabels.mock.calls[1][0].mode).toBe('EXISTING');
    expect(screen.queryByTestId('custody-unit-split-notice')).toBeNull();
  });

  it('the three buttons state their own counts: 5 new, 10 existing, 15 all', async () => {
    // PRODUCTION ACCEPTANCE 2, on screen: ten already labeled, five arrived.
    getLabelGroups.mockResolvedValue(
      groupsResponse([
        labelGroup({
          warehousePhysicalQuantity: 15,
          labeledQuantity: 10,
          unlabeledQuantity: 5,
          newLabelCount: 5,
          existingLabelCount: 10,
        }),
      ]),
    );
    mockT = (key, opts) => {
      if (key === 'inventory:labels.group.printNew') return `NEW:${opts?.count}`;
      if (key === 'inventory:labels.group.reprintExisting') return `EXISTING:${opts?.count}`;
      if (key === 'inventory:labels.group.printAll') return `ALL:${opts?.count}`;
      return (opts?.defaultValue as string | undefined) ?? key;
    };
    const modal = await openLabelDialog();
    await within(modal).findByText('Bonding Ajanı');

    // What comes out of the printer is written on the thing you press.
    expect(actionButton('new').textContent).toContain('NEW:5');
    expect(actionButton('existing').textContent).toContain('EXISTING:10');
    expect(actionButton('all').textContent).toContain('ALL:15');

    fireEvent.click(actionButton('all'));
    await waitFor(() => expect(generateGroupLabels).toHaveBeenCalledTimes(1));
    expect(generateGroupLabels.mock.calls[0][0].mode).toBe('ALL');
  });

  it('an action whose LABELS exceed the cap is refused before any request', async () => {
    // 200 existing + 50 unlabeled = a 250-label print-all. The cap is on
    // labels, and refusing here is what stops the server materializing 50
    // identities for a sheet that could never print.
    getLabelGroups.mockResolvedValue(
      groupsResponse([
        labelGroup({
          warehousePhysicalQuantity: 250,
          labeledQuantity: 200,
          unlabeledQuantity: 50,
          newLabelCount: 50,
          existingLabelCount: 200,
        }),
      ]),
    );
    const modal = await openLabelDialog();
    await within(modal).findByText('Bonding Ajanı');

    expect(screen.getByTestId(`custody-label-cap-exceeded-${GROUP_KEY}`)).toBeTruthy();
    expect(actionButton('all').disabled).toBe(true);
    // ...while the two actions that FIT are still offered. Refusing the whole
    // product because one of its three buttons is too big would be punishing
    // the operator for the cap.
    expect(actionButton('new').disabled).toBe(false);
    expect(actionButton('existing').disabled).toBe(false);

    fireEvent.click(actionButton('all'));
    expect(generateGroupLabels).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe('3. Every printed code is the server\'s, and the client mints none', () => {
  it('sends only the group, the mode and the command key — never a code or an id', async () => {
    const modal = await openLabelDialog();
    await within(modal).findByText('Bonding Ajanı');

    fireEvent.click(actionButton('new'));
    await waitFor(() => expect(generateGroupLabels).toHaveBeenCalledTimes(1));

    // The request body's whole surface. Nothing here can carry a qrCode,
    // because the client has no way to invent one — which is what makes "every
    // label carries an already-persisted code" structural rather than a
    // convention.
    expect(Object.keys(generateGroupLabels.mock.calls[0][0]).sort())
      .toEqual(['batchId', 'itemId', 'mode', 'requestId']);
  });

  it('an UNREADABLE created-count still refreshes, and CLAIMS nothing', async () => {
    // A cross-origin deployment that has not exposed the header, or an older
    // server. R5 always reloads (the numbers on screen are the state that
    // changed), but it must not assert a first print that may not have
    // happened.
    generateGroupLabels.mockResolvedValue({ data: new Uint8Array([37, 80, 68, 70]), headers: {} });
    const modal = await openLabelDialog();
    await within(modal).findByText('Bonding Ajanı');

    fireEvent.click(actionButton('new'));
    await waitFor(() => expect(getLabelGroups).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('custody-unit-split-notice')).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe('4. Creating identities is gated more narrowly than printing', () => {
  it('a PRACTITIONER is told a warehouse role must run the first print, and may still reprint', async () => {
    currentUser = authMeUser('practitioner', { canAccessAllClinics: false });
    getLabelGroups.mockResolvedValue(
      groupsResponse([
        labelGroup({
          warehousePhysicalQuantity: 15,
          labeledQuantity: 10,
          unlabeledQuantity: 5,
          newLabelCount: 5,
          existingLabelCount: 10,
        }),
      ]),
    );
    const modal = await openLabelDialog();
    await within(modal).findByText('Bonding Ajanı');

    // The honest sentence for this role...
    expect(screen.getByTestId(`custody-label-aggregate-notice-${GROUP_KEY}`).textContent)
      .toBe('inventory:labels.materialize.aggregateNoticeNoPermission');
    // ...the two actions that would CREATE are refused before the click...
    expect(actionButton('new').disabled).toBe(true);
    expect(actionButton('all').disabled).toBe(true);
    // ...and the one that writes NOTHING is offered, because a dentist
    // reprinting existing units is an ordinary, read-only action.
    expect(actionButton('existing').disabled).toBe(false);
  });

  it('a WAREHOUSE_STAFF operator is told the first print will create the identities', async () => {
    currentUser = authMeUser('warehouse_staff', { canAccessAllClinics: false });
    const modal = await openLabelDialog();
    await within(modal).findByText('Bonding Ajanı');
    expect(screen.getByTestId(`custody-label-aggregate-notice-${GROUP_KEY}`).textContent)
      .toBe('inventory:labels.materialize.aggregateNotice');
    expect(actionButton('new').disabled).toBe(false);
  });

  it('a server refusal surfaces as a LOCALIZED message, never a raw code', async () => {
    generateGroupLabels.mockRejectedValue({
      response: { status: 403, data: { code: 'CUSTODY_UNIT_MATERIALIZATION_FORBIDDEN' } },
    });
    const modal = await openLabelDialog();
    await within(modal).findByText('Bonding Ajanı');

    fireEvent.click(actionButton('new'));

    const alert = await within(modal).findByRole('alert');
    expect(alert.textContent).toBe('inventory:labels.errors.materializeForbidden');
    expect(alert.textContent).not.toContain('CUSTODY_UNIT_MATERIALIZATION_FORBIDDEN');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe('5. The command key belongs to the INTENT, not to the click', () => {
  it('a retry after a failure carries the SAME requestId — a fresh key would protect nothing', async () => {
    generateGroupLabels.mockRejectedValueOnce({
      response: { status: 500, data: { code: 'SOMETHING' } },
    });
    const modal = await openLabelDialog();
    await within(modal).findByText('Bonding Ajanı');

    fireEvent.click(actionButton('new'));
    await waitFor(() => expect(generateGroupLabels).toHaveBeenCalledTimes(1));
    // The refusal is rendered as a translated message, never a raw code.
    const alert = await within(modal).findByRole('alert');
    expect(alert.textContent).toBe('inventory:labels.errors.generic');

    fireEvent.click(actionButton('new'));
    await waitFor(() => expect(generateGroupLabels).toHaveBeenCalledTimes(2));
    expect(generateGroupLabels.mock.calls[1][0].requestId)
      .toBe(generateGroupLabels.mock.calls[0][0].requestId);
  });

  it('a NEW intent after a SUCCESS gets a NEW key — the key binds one command, not the session', async () => {
    getLabelGroups.mockResolvedValue(
      groupsResponse([labelGroup({ warehousePhysicalQuantity: 3, labeledQuantity: 3, unlabeledQuantity: 0 })]),
    );
    generateGroupLabels.mockResolvedValue(labelResponse(3, 0));
    const modal = await openLabelDialog();
    await within(modal).findByText('Bonding Ajanı');

    fireEvent.click(actionButton('existing'));
    await waitFor(() => expect(generateGroupLabels).toHaveBeenCalledTimes(1));

    fireEvent.click(actionButton('existing'));
    await waitFor(() => expect(generateGroupLabels).toHaveBeenCalledTimes(2));

    expect(generateGroupLabels.mock.calls[1][0].requestId)
      .not.toBe(generateGroupLabels.mock.calls[0][0].requestId);
  });
});
