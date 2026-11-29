/**
 * overviewLabelPrintWorkflow.vitest.test.tsx — EPIC-05-TRACE-UNIT-001-R2.
 *
 * ── WHY THIS FILE EXISTS ─────────────────────────────────────────────────
 * R1 added "Etiket Yazdır" to the Stok ve Tedarik Pro overview. Production
 * then reported the button was not there, and the investigation opened with
 * the hypothesis that the permission predicate did not match the REAL
 * authenticated user object — that the suites were passing because they call
 * `visibleProQuickActions({ role: 'OWNER' })` with a two-field object the
 * application never actually has.
 *
 * That hypothesis was WRONG (the served bundle simply predated the merge —
 * see docs/program/evidence/EPIC-05-TRACE-UNIT-001-R2_OVERVIEW_LABEL_WORKFLOW.md),
 * but the gap it exposed in the test suite was real: nothing anywhere
 * exercised the label action against the payload GET /api/auth/me actually
 * returns. So this file renders the real ProDashboard, with the real gate,
 * against the real /auth/me shape — every field, in the order the route
 * writes them (server/src/routes/auth.ts) — so that a future change to that
 * payload cannot silently take the button away again.
 *
 * The distinction that matters: /auth/me returns BOTH `role` (the raw
 * database string, e.g. "admin") and `normalizedRole` (the canonical role the
 * BACKEND will gate on). The frontend predicate reads `role` +
 * `canAccessAllClinics` and normalizes them itself. Those two computations
 * agreeing is the runtime contract; §1 asserts it directly rather than
 * assuming it.
 *
 * ── AND THE WORKFLOW ITSELF ──────────────────────────────────────────────
 * Beyond visibility, this pins the behaviour the operator was promised:
 * printing is available at ANY time against stock that is ALREADY THERE, the
 * dialog never navigates, a reprint asks for the same thing the first print
 * did, and nothing in the dialog can create a code.
 *
 * ── WHAT EPIC-05-TRACE-UNIT-001-R5 CHANGED IN §3 AND §4 ──────────────────
 * The dialog stopped listing PARCELS and started listing PRODUCTS, because
 * production showed the parcel list could not answer the operator's actual
 * question — see CustodyLabelPrintModal.tsx's header for the two defects.
 * Every invariant §3 and §4 defended survives verbatim in intent; only the
 * mechanics moved:
 *
 *   "prints exactly the ticked parcels"  ->  prints exactly the product whose
 *                                            button was pressed, by group+mode
 *   "a reprint sends the same ids"       ->  a reprint sends the same group and
 *                                            the EXISTING mode, and creates 0
 *   "the client never mints a code"      ->  STRONGER: the client now sends no
 *                                            identifiers at all, only a group,
 *                                            a mode and a command key
 *
 * One assertion INVERTED deliberately, and it is called out where it lives:
 * R4 did not reload after a reprint, R5 always reloads. The numbers on screen
 * are now the state a print changes, and leaving "Yeni/etiketsiz: 5" up after
 * successfully printing those five would invite a double print.
 *
 * The DB-backed half (that a reprint changes no row and mints no code, that
 * the labeled/unlabeled arithmetic balances, that a purchase receipt is not
 * double-counted) lives in
 * server/src/tests/dbVerification/inventoryUnitTraceabilityDb.test.ts §C/§G/§H
 * and server/src/tests/dbVerification/inventoryLabelReconciliationDb.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import React from 'react';
import ProDashboard from '../ProDashboard';
import { CUSTODY_LIST_LIMIT } from '../../../components/inventory/CustodyLabelPrintModal';
import { canPrintInventoryLabels, normalizeRole } from '../../../utils/permissions';

// Stable `t` reference: ProDashboard's `load` is a useCallback keyed on [t]
// inside useEffect(() => { load(); }, [load]), so a fresh closure per render
// refetches forever.
const mockT = (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT }),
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

/**
 * The authenticated user EXACTLY as GET /api/auth/me returns it
 * (server/src/routes/auth.ts — the `res.json({...})` at the end of the /me
 * handler). Reproduced field for field, including the ones the permission
 * layer does not read, because the point of this factory is to prove the
 * predicate survives the whole payload — not a hand-picked subset of it.
 *
 * Two properties of the real payload are easy to get wrong and are therefore
 * spelled out here:
 *   - `role` is the RAW database value. The backend also sends the canonical
 *     `normalizedRole` beside it, and the frontend deliberately does not read
 *     that field: it normalizes `role` itself, through the same function.
 *   - `permissions` is a fixed, CLOSED set of eight clinic-management flags
 *     plus three WhatsApp ones. It carries NO inventory custody/location
 *     flag, so no server flag can grant or withhold the label action —
 *     canPrintInventoryLabels is a role mirror and nothing else.
 */
function authMeUser(role: string, opts: { canAccessAllClinics?: boolean; inventoryModule?: boolean } = {}) {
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
    modules: { inventory: opts.inventoryModule ?? true },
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

/** Renders the current location so a test can prove the route never moved. */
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
      activeCustodyCount: 3,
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
      activeCustodyCount: 3,
    },
  };
}

/**
 * A labelable group as GET /inventory/custody/label-groups returns it —
 * EPIC-05-TRACE-UNIT-001-R5.
 *
 * R5 replaced this file's per-parcel fixture with a per-PRODUCT one, because
 * the dialog it describes stopped listing parcels. See
 * CustodyLabelPrintModal.tsx's header for the two production defects that
 * forced the change; the short version is that a shelf holding five boxes with
 * no custody row had nothing to list, and ten labeled boxes listed ten
 * identical rows.
 *
 * The invariant this file has always defended survives the change intact, and
 * is if anything more visible: NOTHING in the print dialog may ever create a
 * code. Every identifier on every sheet is minted server-side, and the client
 * sends only a group, a mode and a command key.
 */
function labelGroup(n: number, over: Record<string, unknown> = {}) {
  const warehouse = (over.warehousePhysicalQuantity as number) ?? 1;
  const labeled = (over.labeledQuantity as number) ?? 1;
  const unlabeled = (over.unlabeledQuantity as number) ?? warehouse - labeled;
  return {
    groupKey: `item-${n}::`,
    itemId: `item-${n}`,
    itemName: `İmplant Vidası ${n}`,
    unit: 'adet',
    trackingType: 'SERIALIZED',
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

function groupsResponse(groups: unknown[], capped = false) {
  return { data: { groups, capped } };
}

const LABEL_ACTION = 'inventory:proDashboard.quickActions.printLabels';

function renderDashboard() {
  return render(
    <MemoryRouter initialEntries={['/inventory/pro']}>
      <LocationProbe />
      <ProDashboard />
    </MemoryRouter>,
  );
}

/** The rendered element for a quick action, or null when it is not offered. */
function actionEl(id: string): HTMLElement | null {
  const label = screen.queryByText(`inventory:proDashboard.quickActions.${id}`);
  return label ? (label.closest('a, button') as HTMLElement) : null;
}

/** Opens the label dialog from the Overview and waits for its first list. */
async function openLabelDialog() {
  renderDashboard();
  await screen.findByText(LABEL_ACTION);
  fireEvent.click(actionEl('printLabels')!);
  return screen.findByTestId('custody-label-print-modal');
}

beforeEach(() => {
  vi.clearAllMocks();
  currentUser = authMeUser('OWNER');
  getDashboard.mockResolvedValue({ data: dashboardPayload() });
  getProfitability.mockResolvedValue({ data: { services: [], totals: {} } });
  getUnits.mockResolvedValue({ data: [] });
  // Deliberately NOT the row's product name: the option has to be clickable
  // by a string that appears exactly once in the dialog.
  getItems.mockResolvedValue({ data: [{ id: 'item-1', name: 'Katalog — İmplant Vidası' }] });
  getCustody.mockResolvedValue({ data: [] });
  getLabelGroups.mockResolvedValue(groupsResponse([labelGroup(1), labelGroup(2), labelGroup(3)]));
  // EPIC-05-TRACE-UNIT-001-R4: the label response carries two counters on
  // headers (the body is a PDF) — how many labels the sheet holds, and how
  // many identities the print created. 0 created is the reprint case, which
  // is what every test in this file exercises unless it says otherwise.
  generateGroupLabels.mockResolvedValue({
    data: new Uint8Array([37, 80, 68, 70]),
    headers: { 'x-norastock-label-count': '1', 'x-norastock-materialized-units': '0' },
  });

  // printCustodyLabels opens a blob in a new tab; jsdom implements neither.
  (URL as any).createObjectURL = vi.fn(() => 'blob:labels');
  (URL as any).revokeObjectURL = vi.fn();
  vi.spyOn(window, 'open').mockReturnValue({} as Window);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ═══════════════════════════════════════════════════════════════════════════
describe('1. Visibility against the REAL /auth/me user — the runtime contract, not a stand-in object', () => {
  // Every role the application can issue, with the raw `role` string the
  // database actually stores for it.
  const ALLOWED = ['OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF', 'PRACTITIONER', 'ASSISTANT'];
  const DENIED = ['FRONT_DESK', 'FINANCE'];

  it.each(ALLOWED)('%s — the label route admits this role, so the Overview offers the action', async (role) => {
    currentUser = authMeUser(role);
    renderDashboard();
    await screen.findByText('inventory:proDashboard.title');

    const el = await screen.findByText(LABEL_ACTION);
    expect(el).toBeTruthy();
    // A modal action, so it is a <button> with nowhere to navigate to.
    expect(el.closest('a, button')!.tagName).toBe('BUTTON');
    expect(el.closest('a, button')!.getAttribute('href')).toBeNull();
  });

  it.each(DENIED)('%s — holds no inventory.location.read, so the action is absent (not disabled)', async (role) => {
    currentUser = authMeUser(role);
    renderDashboard();
    await screen.findByText('inventory:proDashboard.title');

    // Absent, not greyed out: offering a disabled control would advertise a
    // capability the backend would refuse.
    expect(screen.queryByText(LABEL_ACTION)).toBeNull();
  });

  it('the LEGACY "admin" role resolves through canAccessAllClinics, exactly as the backend resolves it', async () => {
    // Production still holds `role: 'admin'` rows. /auth/me sends that raw
    // string plus canAccessAllClinics, and both sides must reach the same
    // canonical role from it — the frontend by calling normalizeRole, the
    // backend by having already called it into `normalizedRole`.
    for (const canAccessAllClinics of [true, false]) {
      currentUser = authMeUser('admin', { canAccessAllClinics });
      const view = renderDashboard();
      await screen.findByText('inventory:proDashboard.title');
      expect(screen.queryByText(LABEL_ACTION), `admin/${canAccessAllClinics}`).toBeTruthy();
      view.unmount();
    }
  });

  it('the predicate and the payload agree: visibility always equals the gate applied to normalizedRole', async () => {
    // THE contract. /auth/me computes `normalizedRole` server-side; the
    // frontend never reads it and re-derives the same value from `role` +
    // `canAccessAllClinics`. If those two ever disagree, the button appears
    // for a role the label route will 403, or vanishes for one it admits —
    // and this assertion is what would catch it.
    for (const role of [...ALLOWED, ...DENIED, 'admin', 'practitioner', 'front_desk']) {
      const user = authMeUser(role);
      expect(
        canPrintInventoryLabels(user),
        `${role}: the frontend gate must track the role the backend normalized to`,
      ).toBe(canPrintInventoryLabels({ role: user.normalizedRole }));
    }
  });

  it('the server permissions payload cannot grant or withhold the action — it carries no such flag', async () => {
    // The action is a ROLE mirror of inventory.location.read. /auth/me's
    // `permissions` object is a closed set that contains nothing about
    // custody or locations, so flipping every flag in it must change nothing.
    currentUser = authMeUser('FINANCE');
    const allTrue = { ...currentUser, permissions: Object.fromEntries(Object.keys(currentUser.permissions).map((k) => [k, true])) };
    currentUser = allTrue as typeof currentUser;
    const view = renderDashboard();
    await screen.findByText('inventory:proDashboard.title');
    expect(screen.queryByText(LABEL_ACTION), 'a UX flag must not widen a backend-gated action').toBeNull();
    view.unmount();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe('2. Opening it is a modal — the route never moves (the accepted overview behaviour)', () => {
  it('clicking the action opens the dialog and leaves the location byte-identical', async () => {
    renderDashboard();
    await screen.findByText(LABEL_ACTION);
    expect(screen.getByTestId('location').textContent).toBe('/inventory/pro');

    fireEvent.click(actionEl('printLabels')!);

    await screen.findByTestId('custody-label-print-modal');
    expect(screen.getByTestId('location').textContent).toBe('/inventory/pro');
  });

  it('closing it leaves the operator on the Overview, with the Overview still rendered', async () => {
    await openLabelDialog();

    fireEvent.click(screen.getByText('common:close'));

    await waitFor(() => expect(screen.queryByTestId('custody-label-print-modal')).toBeNull());
    expect(screen.getByTestId('location').textContent).toBe('/inventory/pro');
    expect(screen.getByText('inventory:proDashboard.title')).toBeTruthy();
    // And the action is still there to be used again.
    expect(screen.getByText(LABEL_ACTION)).toBeTruthy();
  });

  it('the X affordance closes to the same place as the Close button', async () => {
    const modal = await openLabelDialog();

    fireEvent.click(within(modal).getByLabelText('common:close'));

    await waitFor(() => expect(screen.queryByTestId('custody-label-print-modal')).toBeNull());
    expect(screen.getByTestId('location').textContent).toBe('/inventory/pro');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe('3. It prints stock that is ALREADY THERE — any time, as often as needed', () => {
  it('lists the clinic\'s labelable products on open, from the reconciliation read', async () => {
    const modal = await openLabelDialog();

    await within(modal).findByText('İmplant Vidası 1');
    expect(within(modal).getByText('İmplant Vidası 2')).toBeTruthy();
    expect(within(modal).getByText('İmplant Vidası 3')).toBeTruthy();
    // Unfiltered on open: every product with something on the shelf or a
    // sticker outstanding. The server decides which those are.
    expect(getLabelGroups).toHaveBeenCalledWith(undefined);
  });

  it('does not depend on a receipt: the dialog asks for products, never for an invoice', async () => {
    const modal = await openLabelDialog();
    await within(modal).findByText('İmplant Vidası 1');

    // Nothing about a purchase invoice is involved in this path — that is the
    // whole difference between the shortcut and the always-available
    // workflow. The receipt endpoint is a DIFFERENT service method.
    //
    // R5 makes this stronger than R2 could: the read is now SOURCE-AGNOSTIC by
    // construction, so there is no acquisition provenance in the request to
    // leave out. Stock that arrived on an invoice, as opening stock, through
    // an Excel import or by a manual `Giriş` reaches this dialog identically.
    for (const call of getLabelGroups.mock.calls) {
      expect(JSON.stringify(call)).not.toContain('purchase');
      expect(JSON.stringify(call)).not.toContain('invoice');
    }
  });

  it('prints exactly the product whose button was pressed, by group and mode', async () => {
    const modal = await openLabelDialog();
    await within(modal).findByText('İmplant Vidası 1');

    fireEvent.click(screen.getByTestId('custody-label-group-print-existing-item-2::'));

    await waitFor(() => expect(generateGroupLabels).toHaveBeenCalledTimes(1));
    // The group the operator pressed, the mode the button named, and the
    // command key for this print intent — never a parcel identifier, because
    // the client has none to send.
    expect(generateGroupLabels).toHaveBeenCalledWith({
      itemId: 'item-2',
      batchId: null,
      mode: 'EXISTING',
      requestId: expect.any(String),
    });
  });

  it('REPRINT: pressing the same button twice sends the same group and mode, and creates nothing', async () => {
    const modal = await openLabelDialog();
    await within(modal).findByText('İmplant Vidası 1');

    for (let i = 0; i < 2; i += 1) {
      fireEvent.click(screen.getByTestId('custody-label-group-print-existing-item-1::'));
      await waitFor(() => expect(generateGroupLabels).toHaveBeenCalledTimes(i + 1));
    }

    // Same group, same mode. The command KEY differs, because a successful
    // print closes that intent and the second press is a new one — and the
    // server's answer does not depend on it either way: an EXISTING print is
    // resolved from persisted rows, not from the key.
    expect(generateGroupLabels.mock.calls[1][0].itemId)
      .toBe(generateGroupLabels.mock.calls[0][0].itemId);
    expect(generateGroupLabels.mock.calls[1][0].mode).toBe('EXISTING');
    expect(generateGroupLabels.mock.calls[1][0].requestId)
      .not.toBe(generateGroupLabels.mock.calls[0][0].requestId);
    // A reprint reports zero created, so nothing is CLAIMED about creation.
    expect(screen.queryByTestId('custody-unit-split-notice')).toBeNull();
  });

  it('the numbers are refreshed after every print, because they ARE what changed', async () => {
    // R4 reloaded only when the server reported creating something. R5 always
    // reloads: showing "Yeni/etiketsiz: 5" after successfully printing those
    // five would invite the operator to print them a second time. A reprint
    // reload is free — it shows the same line.
    const modal = await openLabelDialog();
    await within(modal).findByText('İmplant Vidası 1');
    const before = getLabelGroups.mock.calls.length;

    fireEvent.click(screen.getByTestId('custody-label-group-print-existing-item-1::'));
    await waitFor(() => expect(generateGroupLabels).toHaveBeenCalledTimes(1));

    await waitFor(() => expect(getLabelGroups.mock.calls.length).toBeGreaterThan(before));
  });

  it('a QUANTITY product of 30 is ONE line, and ONE click asks for its thirty labels', async () => {
    // R4 note, still the point: through R3 this asserted thirty units of a
    // QUANTITY item could only ever be ONE label. Production overturned that.
    // R5 note: the CLIENT half is what is asserted here and it is stronger
    // than ever — thirty boxes are one product LINE, and the dialog cannot
    // fabricate thirty ids of its own because it sends no ids at all.
    getLabelGroups.mockResolvedValue(
      groupsResponse([
        labelGroup(9, {
          itemName: 'Bonding Ajanı',
          trackingType: 'QUANTITY',
          unit: 'ml',
          warehousePhysicalQuantity: 30,
          labeledQuantity: 0,
          unlabeledQuantity: 30,
          newLabelCount: 30,
          existingLabelCount: 0,
        }),
      ]),
    );
    const modal = await openLabelDialog();
    await within(modal).findByText('Bonding Ajanı');

    // ONE line for thirty boxes — the production defect was the mirror image.
    expect(screen.getAllByTestId(/^custody-label-group-item-9/)).toHaveLength(1);

    fireEvent.click(screen.getByTestId('custody-label-group-print-new-item-9::'));

    await waitFor(() => expect(generateGroupLabels).toHaveBeenCalledTimes(1));
    expect(generateGroupLabels.mock.calls[0][0].mode).toBe('NEW');
    expect(generateGroupLabels.mock.calls[0][0].itemId).toBe('item-9');
  });

  it('a LOT product keeps its batches apart — two lots are two lines, never one sum', async () => {
    // Batch A: 10 on the shelf, 8 labeled, 2 unlabeled.
    // Batch B: 5 on the shelf, 0 labeled, 5 unlabeled.
    // These must NEVER present as a single "7 unlabeled" group: a new label
    // carries its group's batchId, so mixing them would attribute a sticker to
    // the wrong lot — which is the one thing lot tracking exists to prevent.
    getLabelGroups.mockResolvedValue(
      groupsResponse([
        labelGroup(7, {
          groupKey: 'item-7::batch-a',
          itemId: 'item-7',
          itemName: 'Kompozit',
          trackingType: 'LOT',
          batchId: 'batch-a',
          lotNo: 'LOT-A',
          warehousePhysicalQuantity: 10,
          labeledQuantity: 8,
          unlabeledQuantity: 2,
          newLabelCount: 2,
          existingLabelCount: 8,
        }),
        labelGroup(7, {
          groupKey: 'item-7::batch-b',
          itemId: 'item-7',
          itemName: 'Kompozit',
          trackingType: 'LOT',
          batchId: 'batch-b',
          lotNo: 'LOT-B',
          warehousePhysicalQuantity: 5,
          labeledQuantity: 0,
          unlabeledQuantity: 5,
          newLabelCount: 5,
          existingLabelCount: 0,
        }),
      ]),
    );
    const modal = await openLabelDialog();
    await within(modal).findByText('LOT-A', { exact: false });

    expect(screen.getByTestId('custody-label-group-item-7::batch-a')).toBeTruthy();
    expect(screen.getByTestId('custody-label-group-item-7::batch-b')).toBeTruthy();

    // Printing lot B's new labels names lot B — the batch identity is carried,
    // never inferred.
    fireEvent.click(screen.getByTestId('custody-label-group-print-new-item-7::batch-b'));
    await waitFor(() => expect(generateGroupLabels).toHaveBeenCalledTimes(1));
    expect(generateGroupLabels.mock.calls[0][0]).toEqual({
      itemId: 'item-7',
      batchId: 'batch-b',
      mode: 'NEW',
      requestId: expect.any(String),
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe('4. The list cap is disclosed, and narrowing reaches the server', () => {
  it('says nothing when the server does not report a cap', async () => {
    const modal = await openLabelDialog();
    await within(modal).findByText('İmplant Vidası 1');
    expect(within(modal).queryByTestId('custody-label-list-capped')).toBeNull();
  });

  it('warns when the SERVER says the list was capped, because products may be missing', async () => {
    // R5 reads the server's own `capped` flag rather than inferring truncation
    // from a full page. Inferring was always a guess — a clinic holding
    // EXACTLY the cap saw the notice unnecessarily — and the server is the
    // only party that knows whether it had more to send.
    getLabelGroups.mockResolvedValue(
      groupsResponse(
        Array.from({ length: CUSTODY_LIST_LIMIT }, (_, i) => labelGroup(i + 1)),
        true,
      ),
    );
    const modal = await openLabelDialog();
    await within(modal).findByText('İmplant Vidası 1');

    expect(within(modal).getByTestId('custody-label-list-capped')).toBeTruthy();
  });

  it('choosing a product RE-QUERIES the server with itemId — it does not re-filter the same rows', async () => {
    // The cap is only survivable because narrowing is a new server query. If
    // the filter were client-side, a clinic past the cap could never reach the
    // products the first page did not contain.
    const modal = await openLabelDialog();
    await within(modal).findByText('İmplant Vidası 1');
    const before = getLabelGroups.mock.calls.length;

    fireEvent.click(within(modal).getByLabelText('inventory:custody.filters.itemSearch'));
    fireEvent.click(await within(modal).findByText('Katalog — İmplant Vidası'));

    await waitFor(() => expect(getLabelGroups.mock.calls.length).toBeGreaterThan(before));
    expect(getLabelGroups).toHaveBeenLastCalledWith({ itemId: 'item-1' });
  });
});
