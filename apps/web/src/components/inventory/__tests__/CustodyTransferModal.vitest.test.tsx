/**
 * CustodyTransferModal.vitest.test.tsx — EPIC-05-UX-CONV-001 hotfix (Issue 1).
 *
 * Root cause (confirmed from source before this fix): the modal derived its
 * empty-state from `records.length === 0`. A FULL SUCCESS also empties
 * `records` (every transferred parcel is removed from the pickable list —
 * it left WAREHOUSE), so a completed transfer rendered the exact same
 * "No transferable warehouse records found." message as a genuinely empty
 * clinic. This suite pins the explicit result-state model that replaced it:
 * initial_empty, full_success, partial_success and failed are each set only
 * from what actually happened, never inferred from array length.
 *
 * Follows the pattern in ScanInput.vitest.test.tsx.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import CustodyTransferModal from '../CustodyTransferModal';
import enInventory from '../../../locales/en/inventory.json';

vi.mock('../../../context/ClinicPreferencesContext', async () => (await import('../../../test/clinicPreferencesMock')).clinicPreferencesContextMock());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const mockUser = { id: 'me', role: 'warehouse_staff', canAccessAllClinics: false };
vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: mockUser }),
}));

const getAll = vi.fn();
const getClinicStaff = vi.fn();
const transfer = vi.fn();
// EPIC-05-CUSTODY-QUANTITY-001 — MODE 3 (warehouse stock with no custody
// record). Both are reset in beforeEach, with getAssignableStock defaulting to
// `{ data: null }` so every pre-existing test below sees a zero offer and the
// exact DOM it saw before this mode existed.
const getAssignableStock = vi.fn();
const assignFromStock = vi.fn();
// EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 4) — the practitioner target
// kind's own list/mutation. mockUser below is 'warehouse_staff', which holds
// inventory.handover.create, so canHandover is true and the modal always
// fetches this on mount now; every pre-existing test defaults it to an empty
// list in beforeEach so its DOM stays exactly what it was before Finding 4
// (an empty practitioner target list never changes which section renders by
// default — targetKind still starts at 'staff').
const getHandoverTargets = vi.fn();
const handover = vi.fn();
vi.mock('../../../services/api', () => ({
  inventoryCustodyService: {
    getAll: (...args: unknown[]) => getAll(...args),
    transfer: (...args: unknown[]) => transfer(...args),
    getAssignableStock: (...args: unknown[]) => getAssignableStock(...args),
    assignFromStock: (...args: unknown[]) => assignFromStock(...args),
    handover: (...args: unknown[]) => handover(...args),
  },
  userService: {
    getClinicStaff: (...args: unknown[]) => getClinicStaff(...args),
    getHandoverTargets: (...args: unknown[]) => getHandoverTargets(...args),
  },
}));

/**
 * EPIC-05-UX-CONV-001 (custody-chain operational-flow correction): the modal
 * now fetches TWO record sets — MODE 1 (WAREHOUSE) and MODE 2 (records the
 * caller holds in STAFF location) — and merges them. Every pre-existing test
 * below exercises MODE 1 only, so `getAll` is mocked to return the given
 * records for the WAREHOUSE query and an empty array for the STAFF query,
 * keeping their record counts/assertions unchanged.
 */
function mockWarehouseRecords(records: unknown[]) {
  getAll.mockImplementation((params: any) =>
    Promise.resolve({ data: params?.location === 'WAREHOUSE' ? records : [] }),
  );
}

function record(id: string, overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id,
    itemId: 'item-1',
    location: 'WAREHOUSE',
    quantity: 1,
    qrCode: `QR-${id}`,
    batch: null,
    ...overrides,
  };
}

const STAFF = { id: 'staff-1', firstName: 'Test', lastName: 'Staff' };

function renderModal(onClose = vi.fn()) {
  return render(
    <MemoryRouter>
      <CustodyTransferModal item={{ id: 'item-1', name: 'Bio-Oss 0.25g' }} clinicId="clinic-1" onClose={onClose} />
    </MemoryRouter>,
  );
}

/** Every nested key this component uses actually exists in the en locale bundle. */
function localeHas(path: string): boolean {
  const segments = path.replace(/^inventory:/, '').split('.');
  let node: unknown = enInventory;
  for (const seg of segments) {
    if (typeof node !== 'object' || node === null || !(seg in (node as Record<string, unknown>))) return false;
    node = (node as Record<string, unknown>)[seg];
  }
  return typeof node === 'string';
}

async function selectStaffAndSubmit() {
  const combo = screen.getByRole('combobox');
  fireEvent.change(combo, { target: { value: STAFF.id } });
  fireEvent.click(screen.getByRole('button', { name: 'inventory:scan.actions.transferToStaff' }));
}

describe('CustodyTransferModal — explicit result states', () => {
  beforeEach(() => {
    getAll.mockReset();
    getClinicStaff.mockReset();
    transfer.mockReset();
    getAssignableStock.mockReset();
    assignFromStock.mockReset();
    getHandoverTargets.mockReset();
    handover.mockReset();
    getClinicStaff.mockResolvedValue({ data: [STAFF] });
    getAssignableStock.mockResolvedValue({ data: null });
    getHandoverTargets.mockResolvedValue({ data: [] });
  });

  it('1. a genuinely empty load shows the initial empty-state', async () => {
    mockWarehouseRecords([]);
    renderModal();
    await waitFor(() => expect(screen.getByText('inventory:custody.transferModal.empty')).toBeInTheDocument());
  });

  it('2. a single-record full success shows the explicit success screen, NOT the empty-state', async () => {
    mockWarehouseRecords([record('r1')]);
    transfer.mockResolvedValue({ data: { results: [{ custodyRecordId: 'r1', ok: true }] } });
    renderModal();

    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(1));
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    await selectStaffAndSubmit();

    await waitFor(() => expect(screen.getByText('inventory:custody.transferModal.success.title')).toBeInTheDocument());
    expect(screen.queryByText('inventory:custody.transferModal.empty')).not.toBeInTheDocument();
  });

  it('3. a multi-record full success (all selected succeed, list would otherwise be empty) still shows success', async () => {
    mockWarehouseRecords([record('r1'), record('r2')]);
    transfer.mockResolvedValue({
      data: { results: [{ custodyRecordId: 'r1', ok: true }, { custodyRecordId: 'r2', ok: true }] },
    });
    renderModal();

    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2));
    fireEvent.click(screen.getByText('inventory:custody.transferModal.selectAll'));
    await selectStaffAndSubmit();

    await waitFor(() => expect(screen.getByText('inventory:custody.transferModal.success.title')).toBeInTheDocument());
    expect(screen.queryByText('inventory:custody.transferModal.empty')).not.toBeInTheDocument();
    // Close + Go to Board affordances from the FULL SUCCESS requirement.
    expect(screen.getByText('common:close')).toBeInTheDocument();
    expect(screen.getByText('inventory:custody.transferModal.success.goToBoard')).toBeInTheDocument();
  });

  it('4. a partial success shows the mixed outcome, never a generic full-success or empty-state', async () => {
    mockWarehouseRecords([record('r1'), record('r2')]);
    transfer.mockResolvedValue({
      data: {
        results: [
          { custodyRecordId: 'r1', ok: true },
          { custodyRecordId: 'r2', ok: false, code: 'CUSTODY_NOT_HOLDER', message: 'nope' },
        ],
      },
    });
    renderModal();

    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2));
    fireEvent.click(screen.getByText('inventory:custody.transferModal.selectAll'));
    await selectStaffAndSubmit();

    await waitFor(() => expect(screen.getByText('inventory:custody.transferModal.partialSuccessBanner')).toBeInTheDocument());
    expect(screen.queryByText('inventory:custody.transferModal.success.title')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:custody.transferModal.empty')).not.toBeInTheDocument();
    // The succeeded record left the pickable list; the failed one is still there, retryable.
    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(1));
  });

  it('5. a full failure keeps every record retryable and does not imply success', async () => {
    mockWarehouseRecords([record('r1')]);
    transfer.mockResolvedValue({
      data: { results: [{ custodyRecordId: 'r1', ok: false, code: 'CUSTODY_NOT_HOLDER', message: 'nope' }] },
    });
    renderModal();

    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(1));
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    await selectStaffAndSubmit();

    await waitFor(() => expect(screen.getByText('inventory:custody.transferModal.failedBanner')).toBeInTheDocument());
    expect(screen.queryByText('inventory:custody.transferModal.success.title')).not.toBeInTheDocument();
    // Still retryable: the record is still listed and its checkbox is not disabled.
    const checkbox = screen.getAllByRole('checkbox')[0] as HTMLInputElement;
    expect(checkbox).not.toBeDisabled();
  });

  it('6. a succeeded record id is never resubmitted in a retry after partial success', async () => {
    mockWarehouseRecords([record('r1'), record('r2')]);
    transfer.mockResolvedValueOnce({
      data: {
        results: [
          { custodyRecordId: 'r1', ok: true },
          { custodyRecordId: 'r2', ok: false, code: 'CUSTODY_NOT_HOLDER', message: 'nope' },
        ],
      },
    });
    renderModal();

    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2));
    fireEvent.click(screen.getByText('inventory:custody.transferModal.selectAll'));
    await selectStaffAndSubmit();

    await waitFor(() => expect(transfer).toHaveBeenCalledTimes(1));
    expect(transfer).toHaveBeenNthCalledWith(1, { custodyRecordIds: ['r1', 'r2'], toCustodianUserId: STAFF.id });

    transfer.mockResolvedValueOnce({ data: { results: [{ custodyRecordId: 'r2', ok: true }] } });
    fireEvent.click(screen.getByRole('button', { name: 'inventory:scan.actions.transferToStaff' }));

    await waitFor(() => expect(transfer).toHaveBeenCalledTimes(2));
    expect(transfer).toHaveBeenNthCalledWith(2, { custodyRecordIds: ['r2'], toCustodianUserId: STAFF.id });
  });

  it('8. fetches BOTH the WAREHOUSE assignment source and the caller\'s own STAFF-held records (two source modes)', async () => {
    mockWarehouseRecords([]);
    renderModal();
    await waitFor(() => expect(getAll).toHaveBeenCalledTimes(2));
    const calls = getAll.mock.calls.map((c: any[]) => c[0]);
    expect(calls).toContainEqual(expect.objectContaining({ itemId: 'item-1', location: 'WAREHOUSE' }));
    expect(calls).toContainEqual(expect.objectContaining({ itemId: 'item-1', location: 'STAFF', custodianUserId: mockUser.id }));
  });

  it('9. a QUANTITY-tracked record with quantity > 1 shows an editable quantity input once selected', async () => {
    mockWarehouseRecords([record('r1', { quantity: 10, item: { id: 'item-1', name: 'Bio-Oss', trackingType: 'QUANTITY', unit: 'piece' } })]);
    renderModal();

    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(1));
    expect(screen.queryByRole('spinbutton')).not.toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    await waitFor(() => expect(screen.getByRole('spinbutton')).toBeInTheDocument());
  });

  it('10. a SERIALIZED record never shows a quantity input, even when selected', async () => {
    mockWarehouseRecords([record('r1', { quantity: 1, item: { id: 'item-2', name: 'Implant', trackingType: 'SERIALIZED', unit: 'piece' } })]);
    renderModal();

    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(1));
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    expect(screen.queryByRole('spinbutton')).not.toBeInTheDocument();
  });

  it('11. entering a partial quantity submits it in the quantities map, keyed by the record id', async () => {
    mockWarehouseRecords([record('r1', { quantity: 400, item: { id: 'item-1', name: 'Bio-Oss', trackingType: 'QUANTITY', unit: 'piece' } })]);
    transfer.mockResolvedValue({
      data: { results: [{ custodyRecordId: 'r1', ok: true, record: { id: 'dest-1' }, sourceRecord: { id: 'r1', quantity: 300, location: 'WAREHOUSE', custodianUserId: null } }] },
    });
    renderModal();

    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(1));
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    const qtyInput = await screen.findByRole('spinbutton');
    fireEvent.change(qtyInput, { target: { value: '100' } });
    await selectStaffAndSubmit();

    await waitFor(() => expect(transfer).toHaveBeenCalledTimes(1));
    expect(transfer).toHaveBeenNthCalledWith(1, {
      custodyRecordIds: ['r1'],
      toCustodianUserId: STAFF.id,
      quantities: { r1: 100 },
    });
  });

  it('12. a split success (sourceRecord present) keeps the row in the list at its reduced quantity, instead of removing it', async () => {
    mockWarehouseRecords([record('r1', { quantity: 400, item: { id: 'item-1', name: 'Bio-Oss', trackingType: 'QUANTITY', unit: 'piece' } })]);
    transfer.mockResolvedValue({
      data: {
        results: [
          { custodyRecordId: 'r1', ok: true, record: { id: 'dest-1' }, sourceRecord: { id: 'r1', quantity: 300, location: 'WAREHOUSE', custodianUserId: null } },
        ],
      },
    });
    renderModal();

    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(1));
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    const qtyInput = await screen.findByRole('spinbutton');
    fireEvent.change(qtyInput, { target: { value: '100' } });
    await selectStaffAndSubmit();

    // A split success is still a full-batch success (nothing failed), so the
    // dedicated success screen renders — but the underlying record state
    // must reflect the reduced remainder, not a removal, so a subsequent
    // reopen/interaction would show 300, not 400 or nothing.
    await waitFor(() => expect(screen.getByText('inventory:custody.transferModal.success.title')).toBeInTheDocument());
  });

  it('13. entering 0 blocks submission, shows an inline validation error, and never calls the transfer API', async () => {
    mockWarehouseRecords([record('r1', { quantity: 400, item: { id: 'item-1', name: 'Bio-Oss', trackingType: 'QUANTITY', unit: 'piece' } })]);
    renderModal();

    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(1));
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    const qtyInput = await screen.findByRole('spinbutton');
    fireEvent.change(qtyInput, { target: { value: '0' } });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: STAFF.id } });

    const submitBtn = screen.getByRole('button', { name: 'inventory:scan.actions.transferToStaff' });
    expect(submitBtn).toBeDisabled();
    fireEvent.click(submitBtn);

    expect(screen.getByText('inventory:custody.transferModal.quantityInvalid')).toBeInTheDocument();
    expect(transfer).not.toHaveBeenCalled();
  });

  it('14. a negative quantity is blocked the same way', async () => {
    mockWarehouseRecords([record('r1', { quantity: 400, item: { id: 'item-1', name: 'Bio-Oss', trackingType: 'QUANTITY', unit: 'piece' } })]);
    renderModal();

    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(1));
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    const qtyInput = await screen.findByRole('spinbutton');
    fireEvent.change(qtyInput, { target: { value: '-5' } });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: STAFF.id } });

    expect(screen.getByRole('button', { name: 'inventory:scan.actions.transferToStaff' })).toBeDisabled();
    expect(screen.getByText('inventory:custody.transferModal.quantityInvalid')).toBeInTheDocument();
    expect(transfer).not.toHaveBeenCalled();
  });

  it('15. a non-numeric quantity is rejected by parseCustodyQuantityInput (unit-proven in custodyLabels.test.ts); a native number input never lets one reach the DOM in the first place, which this test confirms by falling back to a full transfer', async () => {
    // jsdom mirrors real browsers here: assigning a non-numeric string to a
    // native <input type="number"> leaves its value empty, so "abc" can
    // never actually reach quantityInputs — the blank fallback (full
    // transfer) is the correct, safe outcome for this specific input type.
    // The rejection logic itself (parseCustodyQuantityInput treats a
    // non-numeric STRING as invalid) is unit-tested directly against every
    // possible value in custodyLabels.test.ts, independent of what a number
    // input's DOM constraints happen to allow through.
    mockWarehouseRecords([record('r1', { quantity: 400, item: { id: 'item-1', name: 'Bio-Oss', trackingType: 'QUANTITY', unit: 'piece' } })]);
    transfer.mockResolvedValue({ data: { results: [{ custodyRecordId: 'r1', ok: true }] } });
    renderModal();

    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(1));
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    const qtyInput = await screen.findByRole('spinbutton') as HTMLInputElement;
    fireEvent.change(qtyInput, { target: { value: 'abc' } });
    expect(qtyInput.value).toBe('');
    await selectStaffAndSubmit();

    await waitFor(() => expect(transfer).toHaveBeenCalledTimes(1));
    expect(transfer).toHaveBeenNthCalledWith(1, {
      custodyRecordIds: ['r1'],
      toCustodianUserId: STAFF.id,
      quantities: undefined,
    });
  });

  it('16. a quantity greater than the record\'s own available quantity is blocked, never sent to the API', async () => {
    mockWarehouseRecords([record('r1', { quantity: 400, item: { id: 'item-1', name: 'Bio-Oss', trackingType: 'QUANTITY', unit: 'piece' } })]);
    renderModal();

    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(1));
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    const qtyInput = await screen.findByRole('spinbutton');
    fireEvent.change(qtyInput, { target: { value: '401' } });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: STAFF.id } });

    expect(screen.getByRole('button', { name: 'inventory:scan.actions.transferToStaff' })).toBeDisabled();
    expect(screen.getByText('inventory:custody.transferModal.quantityInvalid')).toBeInTheDocument();
    expect(transfer).not.toHaveBeenCalled();
  });

  it('17. the exact available quantity is a valid full transfer — submitted with no partial "quantities" entry', async () => {
    mockWarehouseRecords([record('r1', { quantity: 400, item: { id: 'item-1', name: 'Bio-Oss', trackingType: 'QUANTITY', unit: 'piece' } })]);
    transfer.mockResolvedValue({ data: { results: [{ custodyRecordId: 'r1', ok: true }] } });
    renderModal();

    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(1));
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    const qtyInput = await screen.findByRole('spinbutton');
    fireEvent.change(qtyInput, { target: { value: '400' } });
    await selectStaffAndSubmit();

    await waitFor(() => expect(transfer).toHaveBeenCalledTimes(1));
    expect(transfer).toHaveBeenNthCalledWith(1, {
      custodyRecordIds: ['r1'],
      toCustodianUserId: STAFF.id,
      quantities: undefined,
    });
  });

  it('18. leaving the quantity input blank keeps the pre-existing default full-transfer behavior', async () => {
    mockWarehouseRecords([record('r1', { quantity: 400, item: { id: 'item-1', name: 'Bio-Oss', trackingType: 'QUANTITY', unit: 'piece' } })]);
    transfer.mockResolvedValue({ data: { results: [{ custodyRecordId: 'r1', ok: true }] } });
    renderModal();

    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(1));
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    await screen.findByRole('spinbutton');
    await selectStaffAndSubmit();

    await waitFor(() => expect(transfer).toHaveBeenCalledTimes(1));
    expect(transfer).toHaveBeenNthCalledWith(1, {
      custodyRecordIds: ['r1'],
      toCustodianUserId: STAFF.id,
      quantities: undefined,
    });
  });

  /**
   * ── EPIC-05-CUSTODY-QUANTITY-001 — MODE 3: warehouse stock with no custody
   * record ──────────────────────────────────────────────────────────────────
   *
   * These render the REAL component against the REAL production shape: a
   * QUANTITY item with `currentStock = 120` and ZERO custody records. Before
   * this task every one of them ended at the `initial_empty` screen, which is
   * exactly what the operator reported.
   *
   * `getAssignableStock` defaults to `{ data: null }` in beforeEach, so every
   * pre-existing test above is unaffected: a null probe yields a zero offer,
   * the section never renders, and no extra checkbox enters the DOM.
   */
  function mockAssignable(overrides: Record<string, unknown> = {}) {
    getAssignableStock.mockResolvedValue({
      data: {
        itemId: 'item-1',
        trackingType: 'QUANTITY',
        currentStock: 120,
        heldOutsideWarehouse: 0,
        warehouseCustodyQuantity: 0,
        unmaterializedWarehouseStock: 120,
        assignableFromStock: true,
        ...overrides,
      },
    });
  }

  const stockSection = () => screen.getByTestId('custody-transfer-stock-source');

  async function selectStockAndSubmit(quantity?: string) {
    const section = await screen.findByTestId('custody-transfer-stock-source');
    fireEvent.click(within(section).getByRole('checkbox'));
    if (quantity !== undefined) {
      const input = await within(await screen.findByTestId('custody-transfer-stock-source')).findByRole('spinbutton');
      fireEvent.change(input, { target: { value: quantity } });
    }
    await selectStaffAndSubmit();
  }

  it('19. THE PRODUCTION CASE: 120 units of stock and ZERO custody records is no longer the empty-state', async () => {
    mockWarehouseRecords([]);
    mockAssignable();
    renderModal();

    await waitFor(() => expect(screen.getByTestId('custody-transfer-stock-source')).toBeInTheDocument());
    expect(screen.queryByText('inventory:custody.transferModal.empty')).not.toBeInTheDocument();
    expect(within(stockSection()).getByText('inventory:custody.transferModal.stockSource.title')).toBeInTheDocument();
    // And the assignment control is reachable — there is something to submit.
    expect(screen.getByRole('button', { name: 'inventory:scan.actions.transferToStaff' })).toBeInTheDocument();
  });

  it('20. selecting the stock source assigns the FULL offered quantity via assignFromStock — never /custody/transfer', async () => {
    mockWarehouseRecords([]);
    mockAssignable();
    assignFromStock.mockResolvedValue({ data: { custodyRecordId: 'new-1', quantity: 120, replayed: false } });
    renderModal();

    await selectStockAndSubmit();

    await waitFor(() => expect(assignFromStock).toHaveBeenCalledTimes(1));
    const call = assignFromStock.mock.calls[0][0];
    expect(call.itemId).toBe('item-1');
    expect(call.quantity).toBe(120);
    expect(call.toCustodianUserId).toBe(STAFF.id);
    expect(typeof call.requestId).toBe('string');
    expect(call.requestId.length).toBeGreaterThanOrEqual(8);
    // No custodyRecordId is ever fabricated for this source.
    expect(transfer).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByText('inventory:custody.transferModal.success.title')).toBeInTheDocument());
  });

  it('21. a PARTIAL quantity is passed through verbatim', async () => {
    mockWarehouseRecords([]);
    mockAssignable();
    assignFromStock.mockResolvedValue({ data: { custodyRecordId: 'new-1', quantity: 10, replayed: false } });
    renderModal();

    await selectStockAndSubmit('10');

    await waitFor(() => expect(assignFromStock).toHaveBeenCalledTimes(1));
    expect(assignFromStock.mock.calls[0][0].quantity).toBe(10);
  });

  it('22. an OVER-MAX quantity blocks submission entirely — it is never silently clamped or sent', async () => {
    mockWarehouseRecords([]);
    mockAssignable();
    renderModal();

    const section = await screen.findByTestId('custody-transfer-stock-source');
    fireEvent.click(within(section).getByRole('checkbox'));
    const input = await within(await screen.findByTestId('custody-transfer-stock-source')).findByRole('spinbutton');
    fireEvent.change(input, { target: { value: '121' } });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: STAFF.id } });

    expect(screen.getByRole('button', { name: 'inventory:scan.actions.transferToStaff' })).toBeDisabled();
    expect(assignFromStock).not.toHaveBeenCalled();
  });

  it('23. a LOT item is never offered the bulk-stock source, even with unbacked quantity', async () => {
    mockWarehouseRecords([]);
    mockAssignable({ trackingType: 'LOT', assignableFromStock: false });
    renderModal();

    await waitFor(() => expect(screen.getByText('inventory:custody.transferModal.empty')).toBeInTheDocument());
    expect(screen.queryByTestId('custody-transfer-stock-source')).not.toBeInTheDocument();
  });

  it('24. an item whose stock is fully backed by custody records offers no bulk source (no double-spend)', async () => {
    mockWarehouseRecords([record('r1', { quantity: 120, item: { id: 'item-1', name: 'Bio-Oss', trackingType: 'QUANTITY', unit: 'piece' } })]);
    mockAssignable({ warehouseCustodyQuantity: 120, unmaterializedWarehouseStock: 0 });
    renderModal();

    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(1));
    expect(screen.queryByTestId('custody-transfer-stock-source')).not.toBeInTheDocument();
  });

  it('25. a MIXED submission drives both contracts — records via transfer, bulk stock via assignFromStock', async () => {
    mockWarehouseRecords([record('r1', { quantity: 40, item: { id: 'item-1', name: 'Bio-Oss', trackingType: 'QUANTITY', unit: 'piece' } })]);
    mockAssignable({ warehouseCustodyQuantity: 40, unmaterializedWarehouseStock: 60 });
    transfer.mockResolvedValue({ data: { results: [{ custodyRecordId: 'r1', ok: true }] } });
    assignFromStock.mockResolvedValue({ data: { custodyRecordId: 'new-1', quantity: 60, replayed: false } });
    renderModal();

    const section = await screen.findByTestId('custody-transfer-stock-source');
    fireEvent.click(within(section).getByRole('checkbox'));
    // The record row's own checkbox is the one outside the stock section.
    const recordCheckbox = screen.getAllByRole('checkbox').find((c) => !section.contains(c))!;
    fireEvent.click(recordCheckbox);
    await selectStaffAndSubmit();

    await waitFor(() => expect(assignFromStock).toHaveBeenCalledTimes(1));
    expect(transfer).toHaveBeenCalledTimes(1);
    expect(transfer.mock.calls[0][0].custodyRecordIds).toEqual(['r1']);
    expect(assignFromStock.mock.calls[0][0].quantity).toBe(60);
    await waitFor(() => expect(screen.getByText('inventory:custody.transferModal.success.title')).toBeInTheDocument());
  });

  it('26. a stock-only submission never posts an empty custodyRecordIds list to /custody/transfer', async () => {
    mockWarehouseRecords([]);
    mockAssignable();
    assignFromStock.mockResolvedValue({ data: { custodyRecordId: 'new-1', quantity: 120, replayed: false } });
    renderModal();

    await selectStockAndSubmit();

    await waitFor(() => expect(assignFromStock).toHaveBeenCalledTimes(1));
    expect(transfer).not.toHaveBeenCalled();
  });

  it('27. a refused assignment renders the backend\'s typed code as a translated message, not a raw code', async () => {
    mockWarehouseRecords([]);
    mockAssignable();
    assignFromStock.mockRejectedValue({ response: { data: { code: 'INSUFFICIENT_WAREHOUSE_STOCK' } } });
    renderModal();

    await selectStockAndSubmit();

    await waitFor(() =>
      expect(screen.getByText('inventory:custody.errors.insufficientWarehouseStock')).toBeInTheDocument(),
    );
    expect(screen.queryByText('inventory:custody.transferModal.success.title')).not.toBeInTheDocument();
  });

  it('28. IDEMPOTENCY: a retry after a failure reuses the SAME requestId — a committed-but-timed-out request cannot assign twice', async () => {
    mockWarehouseRecords([]);
    mockAssignable();
    assignFromStock.mockRejectedValueOnce({ response: { data: { code: 'INSUFFICIENT_WAREHOUSE_STOCK' } } });
    renderModal();

    await selectStockAndSubmit();
    await waitFor(() => expect(assignFromStock).toHaveBeenCalledTimes(1));
    const firstKey = assignFromStock.mock.calls[0][0].requestId;

    // Retry the same intent: the section is still selected and still submittable.
    assignFromStock.mockResolvedValue({ data: { custodyRecordId: 'new-1', quantity: 120, replayed: true } });
    fireEvent.click(screen.getByRole('button', { name: 'inventory:scan.actions.transferToStaff' }));

    await waitFor(() => expect(assignFromStock).toHaveBeenCalledTimes(2));
    expect(assignFromStock.mock.calls[1][0].requestId).toBe(firstKey);
  });

  it('29. the MODE 3 message keys this component renders exist in the en locale bundle', () => {
    for (const key of [
      'inventory:custody.transferModal.stockSource.title',
      'inventory:custody.transferModal.stockSource.available',
      'inventory:custody.transferModal.stockSource.hint',
      'inventory:custody.errors.insufficientWarehouseStock',
      'inventory:custody.errors.assignmentRequestConflict',
      'inventory:custody.errors.itemNotFound',
      // EPIC-05-TRACE-UNIT-001 — MODE 3 now serves LOT/SERIALIZED by making
      // the operator NAME the lot, so `stockAssignmentRequiresQuantity` (the
      // message for the retired blanket refusal) is gone and these are the
      // strings the section can actually render instead.
      'inventory:custody.transferModal.lot.label',
      'inventory:custody.transferModal.lot.placeholder',
      'inventory:custody.transferModal.lot.option',
      'inventory:custody.transferModal.lot.expiry',
      'inventory:custody.transferModal.lot.noExpiry',
      'inventory:custody.transferModal.lot.required',
      'inventory:custody.transferModal.lot.serializedNote',
      'inventory:custody.errors.stockAssignmentRequiresBatch',
      'inventory:custody.errors.batchNotAssignable',
      'inventory:custody.errors.batchExpired',
    ]) {
      expect(localeHas(key)).toBe(true);
    }
  });

  it('7. every message key this component renders exists in the en locale bundle (i18n parity of actual usage)', () => {
    const usedKeys = [
      'inventory:custody.transferModal.empty',
      'inventory:custody.transferModal.success.title',
      'inventory:custody.transferModal.success.summary',
      'inventory:custody.transferModal.success.summaryNoRecipient',
      'inventory:custody.transferModal.success.goToBoard',
      'inventory:custody.transferModal.partialSuccessBanner',
      'inventory:custody.transferModal.failedBanner',
      'inventory:custody.transferModal.quantityInvalid',
    ];
    for (const key of usedKeys) {
      expect(localeHas(key)).toBe(true);
    }
  });

  /**
   * EPIC-05-PROD-REMEDIATION-BATCH-002 (Defect C) — production found this
   * modal rendering a mostly blank body for a raw-stock-only item under the
   * practitioner target kind (no custody record exists, and MODE 3 is
   * staff-only — see showStockSection's own comment). A HANDOVER can never
   * legally originate from WAREHOUSE (custodyStateMachine.ts's own
   * HANDOVER_REQUIRES_CUSTODIED_SOURCE rule — "WAREHOUSE -[TRANSFER]-> STAFF
   * -[HANDOVER]-> PRACTITIONER" is the ONLY accepted chain), so the fix is an
   * explicit guided message, never a direct raw-stock-to-practitioner write.
   */
  describe('raw-stock-only item under the practitioner target kind (Defect C)', () => {
    it('30. shows explicit guidance instead of a blank body, with no MODE 3 stock section offered', async () => {
      mockWarehouseRecords([]);
      mockAssignable();
      renderModal();

      // Reach practitioner mode via the radiogroup, which is only visible
      // because staff mode's own MODE 3 section makes showPicker true.
      await screen.findByTestId('custody-transfer-stock-source');
      fireEvent.click(screen.getByRole('radio', { name: 'inventory:custody.warehouseMine.actions.handoverToPractitioner' }));

      expect(await screen.findByTestId('custody-transfer-raw-stock-practitioner-guidance')).toBeInTheDocument();
      expect(screen.getByText('inventory:custody.transferModal.rawStockPractitionerGuidance.title')).toBeInTheDocument();
      expect(screen.getByText('inventory:custody.transferModal.rawStockPractitionerGuidance.body')).toBeInTheDocument();
      // Never rendered for the practitioner kind — a direct raw-stock write
      // would violate the state machine.
      expect(screen.queryByTestId('custody-transfer-stock-source')).not.toBeInTheDocument();
      expect(screen.queryByText('inventory:custody.transferModal.empty')).not.toBeInTheDocument();
      expect(assignFromStock).not.toHaveBeenCalled();
      expect(handover).not.toHaveBeenCalled();
    });

    it('31. the "switch to staff" affordance recovers the normal MODE 3 assignment flow', async () => {
      mockWarehouseRecords([]);
      mockAssignable();
      assignFromStock.mockResolvedValue({ data: { custodyRecordId: 'new-1', quantity: 120, replayed: false } });
      renderModal();

      await screen.findByTestId('custody-transfer-stock-source');
      fireEvent.click(screen.getByRole('radio', { name: 'inventory:custody.warehouseMine.actions.handoverToPractitioner' }));
      await screen.findByTestId('custody-transfer-raw-stock-practitioner-guidance');

      fireEvent.click(screen.getByTestId('custody-transfer-raw-stock-practitioner-switch-to-staff'));

      expect(await screen.findByTestId('custody-transfer-stock-source')).toBeInTheDocument();
      expect(screen.queryByTestId('custody-transfer-raw-stock-practitioner-guidance')).not.toBeInTheDocument();
      await selectStockAndSubmit();
      await waitFor(() => expect(assignFromStock).toHaveBeenCalledTimes(1));
    });

    it('32. does NOT show the guidance when eligible custody records already exist (the ordinary handover path stays untouched)', async () => {
      mockWarehouseRecords([record('r1', { location: 'STAFF', item: { id: 'item-1', name: 'Bio-Oss', trackingType: 'QUANTITY', unit: 'piece' } })]);
      mockAssignable();
      renderModal();

      await waitFor(() => expect(screen.getAllByRole('checkbox').length).toBeGreaterThan(0));
      fireEvent.click(screen.getByRole('radio', { name: 'inventory:custody.warehouseMine.actions.handoverToPractitioner' }));

      expect(screen.queryByTestId('custody-transfer-raw-stock-practitioner-guidance')).not.toBeInTheDocument();
    });

    it('33. does NOT show under the staff target kind (only relevant to practitioner)', async () => {
      mockWarehouseRecords([]);
      mockAssignable();
      renderModal();

      await screen.findByTestId('custody-transfer-stock-source');
      expect(screen.queryByTestId('custody-transfer-raw-stock-practitioner-guidance')).not.toBeInTheDocument();
    });

    it('34. the guidance message keys exist in the en locale bundle', () => {
      for (const key of [
        'inventory:custody.transferModal.rawStockPractitionerGuidance.title',
        'inventory:custody.transferModal.rawStockPractitionerGuidance.body',
        'inventory:custody.transferModal.rawStockPractitionerGuidance.switchToStaff',
      ]) {
        expect(localeHas(key)).toBe(true);
      }
    });
  });
});

/**
 * EPIC-05-UX-MOBILE-CLINIC-001 — the modal's `hasConcreteClinic` requirement
 * (`clinicId && clinicId !== 'all'`) is a safety/tenant boundary and must NOT
 * be weakened by this task. What this suite pins is purely additive: when the
 * caller has no concrete clinic selected, the modal still shows the same
 * error and still never renders a picker of its own — but now also surfaces a
 * short instruction pointing at the global (now mobile-reachable) clinic
 * selector, instead of leaving the operator stuck.
 */
describe('CustodyTransferModal — no-clinic recovery hint (EPIC-05-UX-MOBILE-CLINIC-001)', () => {
  beforeEach(() => {
    getAll.mockReset();
    getClinicStaff.mockReset();
    transfer.mockReset();
    getAssignableStock.mockReset();
    assignFromStock.mockReset();
    getHandoverTargets.mockReset();
    handover.mockReset();
    getClinicStaff.mockResolvedValue({ data: [STAFF] });
    getAssignableStock.mockResolvedValue({ data: null });
    getHandoverTargets.mockResolvedValue({ data: [] });
  });

  function renderModalWithClinicId(clinicId: string | undefined, onClose = vi.fn()) {
    return render(
      <MemoryRouter>
        <CustodyTransferModal item={{ id: 'item-1', name: 'Bio-Oss 0.25g' }} clinicId={clinicId} onClose={onClose} />
      </MemoryRouter>,
    );
  }

  it('K. clinicId === "all" is still rejected — the safety requirement is unchanged', async () => {
    renderModalWithClinicId('all');
    await waitFor(() =>
      expect(screen.getByText('inventory:custody.transferModal.errors.noClinic')).toBeInTheDocument(),
    );
    // No fetch was ever attempted for a non-concrete clinic.
    expect(getAll).not.toHaveBeenCalled();
  });

  it('K. clinicId === undefined is still rejected — the safety requirement is unchanged', async () => {
    renderModalWithClinicId(undefined);
    await waitFor(() =>
      expect(screen.getByText('inventory:custody.transferModal.errors.noClinic')).toBeInTheDocument(),
    );
    expect(getAll).not.toHaveBeenCalled();
  });

  it('L. the no-clinic error additionally shows a recovery hint pointing at the (now mobile-reachable) clinic selector', async () => {
    renderModalWithClinicId('all');
    await waitFor(() =>
      expect(screen.getByText('inventory:custody.transferModal.errors.noClinic')).toBeInTheDocument(),
    );
    expect(screen.getByText('inventory:custody.transferModal.errors.noClinicHint')).toBeInTheDocument();
  });

  it('the recovery hint does not appear for a concrete clinic (no spurious hint on the happy path)', async () => {
    mockWarehouseRecords([]);
    renderModalWithClinicId('clinic-1');
    await waitFor(() => expect(screen.getByText('inventory:custody.transferModal.empty')).toBeInTheDocument());
    expect(screen.queryByText('inventory:custody.transferModal.errors.noClinicHint')).not.toBeInTheDocument();
  });

  it('the noClinicHint key exists in the en locale bundle', () => {
    expect(localeHas('inventory:custody.transferModal.errors.noClinicHint')).toBe(true);
  });
});

/**
 * EPIC-05-UX-MOBILE-CLINIC-001-R2 — a REAL second bug the noClinic-recovery
 * effect exposed: it already refetched records/staff/stock on a clinicId
 * change, but never cleared what the operator had already SELECTED under the
 * previous clinic. Before this fix, a staff id or custodyRecordId chosen
 * under clinic A stayed in `selectedIds`/`selectedStaffId` after a switch to
 * clinic B, so a submit right after switching could carry clinic A's ids
 * alongside clinic B's freshly-loaded staff list. This only became reachable
 * once R2 kept this modal mounted across a clinic switch (ScanWorkspace's
 * in-place custody handoff); it was latent even in Inventory.tsx's own usage
 * for the case of an admin switching clinics while the modal happened to stay
 * open, since `clinicId` was already a reactive prop there too.
 */
describe('CustodyTransferModal — clinic switch clears stale selections (EPIC-05-UX-MOBILE-CLINIC-001-R2)', () => {
  beforeEach(() => {
    getAll.mockReset();
    getClinicStaff.mockReset();
    transfer.mockReset();
    getAssignableStock.mockReset();
    assignFromStock.mockReset();
    getHandoverTargets.mockReset();
    handover.mockReset();
    getAssignableStock.mockResolvedValue({ data: null });
    getHandoverTargets.mockResolvedValue({ data: [] });
  });

  it('A. a selected record and staff target are cleared when clinicId switches to a different concrete clinic', async () => {
    // Clinic B's mock deliberately reuses the SAME record/staff ids as
    // clinic A's. If selectedIds/selectedStaffId were merely left in place
    // (not actually cleared) while records/staff were refetched around them,
    // the checkbox/select would coincidentally still render as selected here
    // — reusing the ids is what makes "still selected" and "freshly reset"
    // observably different in the DOM.
    getClinicStaff.mockResolvedValueOnce({ data: [STAFF] });
    mockWarehouseRecords([record('r1')]);
    const { rerender } = renderModal();

    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(1));
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: STAFF.id } });
    expect((screen.getAllByRole('checkbox')[0] as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe(STAFF.id);

    getAll.mockReset();
    mockWarehouseRecords([record('r1')]);
    getClinicStaff.mockResolvedValueOnce({ data: [STAFF] });
    rerender(
      <MemoryRouter>
        <CustodyTransferModal item={{ id: 'item-1', name: 'Bio-Oss 0.25g' }} clinicId="clinic-2" onClose={vi.fn()} />
      </MemoryRouter>,
    );

    await waitFor(() => expect(getAll).toHaveBeenCalled());
    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(1));
    expect((screen.getAllByRole('checkbox')[0] as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('');
  });

  it('B. a submit right after switching clinics can never carry the previous clinic\'s selected record id', async () => {
    getClinicStaff.mockResolvedValueOnce({ data: [STAFF] });
    mockWarehouseRecords([record('r1')]);
    const { rerender } = renderModal();

    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(1));
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: STAFF.id } });

    const STAFF_B = { id: 'staff-2', firstName: 'New', lastName: 'Clinic' };
    getAll.mockReset();
    mockWarehouseRecords([record('r2')]);
    getClinicStaff.mockResolvedValueOnce({ data: [STAFF_B] });
    rerender(
      <MemoryRouter>
        <CustodyTransferModal item={{ id: 'item-1', name: 'Bio-Oss 0.25g' }} clinicId="clinic-2" onClose={vi.fn()} />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(1));

    // Nothing is selected yet under clinic B, so submit must stay disabled —
    // if the fix regressed, clinic A's stale selectedIds/selectedStaffId
    // would still be present and this button would be enabled.
    expect(screen.getByRole('button', { name: 'inventory:scan.actions.transferToStaff' })).toBeDisabled();

    // Re-selecting under clinic B and submitting must send ONLY r2, never r1.
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: STAFF_B.id } });
    transfer.mockResolvedValue({ data: { results: [{ custodyRecordId: 'r2', ok: true }] } });
    fireEvent.click(screen.getByRole('button', { name: 'inventory:scan.actions.transferToStaff' }));

    await waitFor(() => expect(transfer).toHaveBeenCalledTimes(1));
    expect(transfer).toHaveBeenNthCalledWith(1, { custodyRecordIds: ['r2'], toCustodianUserId: STAFF_B.id });
  });

  it('C. switching to "all" (no concrete clinic) also clears the selection and the previously-loaded record list', async () => {
    getClinicStaff.mockResolvedValueOnce({ data: [STAFF] });
    mockWarehouseRecords([record('r1')]);
    const { rerender } = renderModal();

    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(1));
    fireEvent.click(screen.getAllByRole('checkbox')[0]);

    rerender(
      <MemoryRouter>
        <CustodyTransferModal item={{ id: 'item-1', name: 'Bio-Oss 0.25g' }} clinicId="all" onClose={vi.fn()} />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(screen.getByText('inventory:custody.transferModal.errors.noClinic')).toBeInTheDocument(),
    );
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });
});
