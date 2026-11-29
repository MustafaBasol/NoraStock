/**
 * lotAlertsLifecycleActions.vitest.test.tsx — EPIC-05-INV-CUSTODY-UX-RBAC-001-R2
 * (Section E). The Lot/Seri/SKT surface's three new lifecycle actions:
 * "Karantinaya Al", "Karantinadan Çıkar / Serbest Bırak", "Geri Çağır".
 *
 * Covers: role-gated visibility, status-gated action availability (a
 * `recalled` row offers nothing), the confirmation dialog wiring (reason
 * required, recall reference required), a coded server error shown as its
 * localized message,
 * and a refresh (re-search) after a successful action.
 */

import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import i18next from 'i18next';
import trErrors from '../../../locales/tr/errors.json';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import LotAlerts from '../LotAlerts';

// F3-I18N-ERR-MSG-006. `getLocalizedErrorMessage` reads the bare global i18next
// instance (not react-i18next), so the semantic-code path needs the real
// `errors` bundle loaded even though the component's own `t` is mocked.
beforeAll(async () => {
  await i18next.init({ lng: 'tr', fallbackLng: 'tr', resources: { tr: { errors: trErrors } }, ns: ['errors'], defaultNS: 'errors' });
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => (opts?.defaultValue ?? key) }),
}));

vi.mock('../../../context/ClinicPreferencesContext', () => ({
  useClinicPreferences: () => ({ formatDate: (d: unknown) => String(d) }),
}));

let mockSelectedClinicId = 'clinic-1';
vi.mock('../../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: mockSelectedClinicId }),
}));

let mockUser: { id: string; role: string; canAccessAllClinics: boolean } = {
  id: 'me',
  role: 'OWNER',
  canAccessAllClinics: true,
};
vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: mockUser }),
}));

const search = vi.fn();
const getAttention = vi.fn();
const quarantine = vi.fn();
const release = vi.fn();
const register = vi.fn();
vi.mock('../../../services/api', () => ({
  inventoryBatchService: {
    search: (...a: unknown[]) => search(...a),
    getAttention: (...a: unknown[]) => getAttention(...a),
    quarantine: (...a: unknown[]) => quarantine(...a),
    release: (...a: unknown[]) => release(...a),
  },
  inventoryLotRecallService: {
    register: (...a: unknown[]) => register(...a),
  },
}));

function batch(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'b1',
    itemId: 'i1',
    lotNo: 'LOT-1',
    serialNo: null,
    manufacturerBarcode: null,
    expiryDate: null,
    quantity: 10,
    receivedQuantity: 10,
    unitCost: null,
    notes: null,
    receivedAt: '2026-01-01T00:00:00.000Z',
    status: 'active',
    isExpired: false,
    isExpiringSoon: false,
    item: { id: 'i1', name: 'Bonding Ajanı', trackingType: 'LOT' },
    ...overrides,
  };
}

function renderPage() {
  return render(
    <MemoryRouter>
      <LotAlerts />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  search.mockReset();
  getAttention.mockReset();
  quarantine.mockReset();
  release.mockReset();
  register.mockReset();
  mockSelectedClinicId = 'clinic-1';
  mockUser = { id: 'me', role: 'OWNER', canAccessAllClinics: true };
  getAttention.mockResolvedValue({ data: { expiringSoon: { batches: [], truncated: false }, recalled: { batches: [], truncated: false }, quarantined: { batches: [], truncated: false } } });
  search.mockResolvedValue({ data: { total: 0, batches: [] }, headers: {} });
});

describe('LotAlerts — lifecycle actions (EPIC-05-INV-CUSTODY-UX-RBAC-001-R2, Section E)', () => {
  it('an OWNER sees the Karantinaya Al button for an active lot, and Geri Çağır — but not Serbest Bırak', async () => {
    search.mockResolvedValue({ data: { total: 1, batches: [batch({ status: 'active' })] }, headers: {} });
    renderPage();
    await waitFor(() => expect(screen.getByText('Bonding Ajanı')).toBeInTheDocument());

    expect(screen.getByText('inventory:lotAlerts.actions.quarantine.button')).toBeInTheDocument();
    expect(screen.getByText('inventory:lotAlerts.actions.recall.button')).toBeInTheDocument();
    expect(screen.queryByText('inventory:lotAlerts.actions.release.button')).not.toBeInTheDocument();
  });

  it('a quarantined lot offers Serbest Bırak and Geri Çağır — but not Karantinaya Al', async () => {
    search.mockResolvedValue({ data: { total: 1, batches: [batch({ status: 'quarantined' })] }, headers: {} });
    renderPage();
    await waitFor(() => expect(screen.getByText('Bonding Ajanı')).toBeInTheDocument());

    expect(screen.getByText('inventory:lotAlerts.actions.release.button')).toBeInTheDocument();
    expect(screen.getByText('inventory:lotAlerts.actions.recall.button')).toBeInTheDocument();
    expect(screen.queryByText('inventory:lotAlerts.actions.quarantine.button')).not.toBeInTheDocument();
  });

  it('a recalled lot is terminal here — no lifecycle action is offered', async () => {
    search.mockResolvedValue({ data: { total: 1, batches: [batch({ status: 'recalled' })] }, headers: {} });
    renderPage();
    await waitFor(() => expect(screen.getByText('Bonding Ajanı')).toBeInTheDocument());

    expect(screen.queryByText('inventory:lotAlerts.actions.quarantine.button')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:lotAlerts.actions.release.button')).not.toBeInTheDocument();
    expect(screen.queryByText('inventory:lotAlerts.actions.recall.button')).not.toBeInTheDocument();
  });

  it('WAREHOUSE_STAFF (no inventory.product.manage) sees no Actions column at all', async () => {
    mockUser = { id: 'staff-1', role: 'WAREHOUSE_STAFF', canAccessAllClinics: true };
    search.mockResolvedValue({ data: { total: 1, batches: [batch({ status: 'active' })] }, headers: {} });
    renderPage();
    await waitFor(() => expect(screen.getByText('Bonding Ajanı')).toBeInTheDocument());

    expect(screen.queryByText('inventory:lotAlerts.actions.quarantine.button')).not.toBeInTheDocument();
    expect(screen.queryByText('common:actions')).not.toBeInTheDocument();
  });

  it('quarantine requires a reason: the confirm button stays disabled until one is typed, then calls quarantine(batchId, reason) and re-searches on success', async () => {
    search.mockResolvedValue({ data: { total: 1, batches: [batch({ status: 'active' })] }, headers: {} });
    quarantine.mockResolvedValue({ data: {} });
    renderPage();
    await waitFor(() => expect(screen.getByText('Bonding Ajanı')).toBeInTheDocument());

    fireEvent.click(screen.getByText('inventory:lotAlerts.actions.quarantine.button'));
    const confirmButton = await screen.findByText('inventory:lotAlerts.actions.quarantine.confirmButton');
    expect(confirmButton).toBeDisabled();

    const reasonField = document.querySelector('textarea') as HTMLTextAreaElement;
    fireEvent.change(reasonField, { target: { value: 'Şüpheli sterilizasyon' } });
    expect(confirmButton).not.toBeDisabled();

    fireEvent.click(confirmButton);
    await waitFor(() => expect(quarantine).toHaveBeenCalledWith('b1', 'Şüpheli sterilizasyon'));
    await waitFor(() => expect(search).toHaveBeenCalledTimes(2));
  });

  it('release calls release(batchId, reason) on confirm', async () => {
    search.mockResolvedValue({ data: { total: 1, batches: [batch({ status: 'quarantined' })] }, headers: {} });
    release.mockResolvedValue({ data: {} });
    renderPage();
    await waitFor(() => expect(screen.getByText('Bonding Ajanı')).toBeInTheDocument());

    fireEvent.click(screen.getByText('inventory:lotAlerts.actions.release.button'));
    const reasonField = document.querySelector('textarea') as HTMLTextAreaElement;
    fireEvent.change(reasonField, { target: { value: 'İnceleme tamamlandı' } });
    fireEvent.click(await screen.findByText('inventory:lotAlerts.actions.release.confirmButton'));

    await waitFor(() => expect(release).toHaveBeenCalledWith('b1', 'İnceleme tamamlandı'));
  });

  it('recall requires a recallReference (not a reason) and calls register({ batchId, recallReference, reason })', async () => {
    search.mockResolvedValue({ data: { total: 1, batches: [batch({ status: 'active' })] }, headers: {} });
    register.mockResolvedValue({ data: {} });
    renderPage();
    await waitFor(() => expect(screen.getByText('Bonding Ajanı')).toBeInTheDocument());

    fireEvent.click(screen.getByText('inventory:lotAlerts.actions.recall.button'));
    const confirmButton = await screen.findByText('inventory:lotAlerts.actions.recall.confirmButton');
    expect(confirmButton).toBeDisabled();

    const inputs = document.querySelectorAll('input[type="text"]');
    const referenceField = inputs[inputs.length - 1] as HTMLInputElement;
    fireEvent.change(referenceField, { target: { value: 'REF-2026-001' } });
    expect(confirmButton).not.toBeDisabled();

    fireEvent.click(confirmButton);
    await waitFor(() =>
      expect(register).toHaveBeenCalledWith({ batchId: 'b1', recallReference: 'REF-2026-001', reason: null }),
    );
  });

  // F3-I18N-ERR-MSG-006. The backend answers `{ error: <English>, code: <SEMANTIC> }`
  // and the dialog shows the localized text for that code. The former version of
  // this test injected the code into `error` (a shape the backend never sends) and
  // only ever proved the generic fallback.
  it('a coded server error is shown as its localized message and the dialog stays open (no silent failure)', async () => {
    search.mockResolvedValue({ data: { total: 1, batches: [batch({ status: 'active' })] }, headers: {} });
    quarantine.mockRejectedValue({
      response: { status: 409, data: { error: 'A recalled batch cannot be quarantined', code: 'INVENTORY_BATCH_ALREADY_RECALLED' } },
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('Bonding Ajanı')).toBeInTheDocument());

    fireEvent.click(screen.getByText('inventory:lotAlerts.actions.quarantine.button'));
    const reasonField = document.querySelector('textarea') as HTMLTextAreaElement;
    fireEvent.change(reasonField, { target: { value: 'gerekçe' } });
    fireEvent.click(await screen.findByText('inventory:lotAlerts.actions.quarantine.confirmButton'));

    expect(await screen.findByText(trErrors.INVENTORY_BATCH_ALREADY_RECALLED)).toBeInTheDocument();
    expect(screen.queryByText('A recalled batch cannot be quarantined')).toBeNull();
    expect(screen.queryByText('INVENTORY_BATCH_ALREADY_RECALLED')).toBeNull();
    expect(screen.getByText('inventory:lotAlerts.actions.quarantine.title')).toBeInTheDocument();
  });

  it('an uncoded server failure falls back to the contextual generic message and the dialog stays open', async () => {
    search.mockResolvedValue({ data: { total: 1, batches: [batch({ status: 'active' })] }, headers: {} });
    quarantine.mockRejectedValue({ response: { status: 500, data: { error: 'Failed to quarantine batch' } } });
    renderPage();
    await waitFor(() => expect(screen.getByText('Bonding Ajanı')).toBeInTheDocument());

    fireEvent.click(screen.getByText('inventory:lotAlerts.actions.quarantine.button'));
    const reasonField = document.querySelector('textarea') as HTMLTextAreaElement;
    fireEvent.change(reasonField, { target: { value: 'gerekçe' } });
    fireEvent.click(await screen.findByText('inventory:lotAlerts.actions.quarantine.confirmButton'));

    await waitFor(() => expect(screen.getByText('inventory:lotAlerts.actions.errors.generic')).toBeInTheDocument());
    expect(screen.queryByText('Failed to quarantine batch')).toBeNull();
    expect(screen.getByText('inventory:lotAlerts.actions.quarantine.title')).toBeInTheDocument();
  });
});
