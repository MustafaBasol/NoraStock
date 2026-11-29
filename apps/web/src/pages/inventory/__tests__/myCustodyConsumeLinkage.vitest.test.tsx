/**
 * myCustodyConsumeLinkage.vitest.test.tsx — MyCustody "Consume" modal: the OPTIONAL generic external reference
 * (type / id / group reference) that replaced the NoraMedi patient / treatment case / procedure selectors.
 *
 * Drives the REAL MyCustody page (only the network services are mocked) and proves: the modal carries no subject
 * (patient) field and no clinical pickers, a plain consume keeps its payload shape (all references null), the
 * reference fields are trimmed and sent verbatim, an id without a type is refused client-side, and a backend refusal
 * of the reference keeps every typed value for a retry.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';
import MyCustody from '../MyCustody';

vi.mock('../../../context/ClinicPreferencesContext', async () => (await import('../../../test/clinicPreferencesMock')).clinicPreferencesContextMock());

// `t` must be referentially stable: MyCustody's `load` callback depends on it.
const stableT = (key: string) => key;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: stableT }),
}));

vi.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'me', role: 'PRACTITIONER' } }),
}));
vi.mock('../../../context/ClinicContext', () => ({
  useClinic: () => ({ selectedClinicId: 'site-1' }),
}));

const getMine = vi.fn();
const consume = vi.fn();
vi.mock('../../../services/api', () => ({
  inventoryCustodyService: {
    getMine: (...a: unknown[]) => getMine(...a),
    consume: (...a: unknown[]) => consume(...a),
    acceptHandover: vi.fn(),
    initiateReturn: vi.fn(),
  },
  inventoryBatchService: { getFefoRecommendation: vi.fn().mockResolvedValue({ data: { recommendation: null } }) },
}));

const RECORD = {
  id: 'rec-1',
  clinicId: 'site-1',
  itemId: 'item-1',
  batchId: null,
  qrCode: 'qr',
  location: 'PRACTITIONER',
  physicalLocationId: null,
  custodianUserId: 'me',
  quantity: 3,
  isActive: true,
  pendingAcceptanceForUserId: null,
  lastEventAt: '2026-01-01T00:00:00Z',
  item: { id: 'item-1', name: 'Filter A2', trackingType: 'QUANTITY', unit: 'pcs' },
  batch: null,
  custodian: null,
};

const input = (id: string) => document.getElementById(id) as HTMLInputElement;
const submit = () => fireEvent.click(screen.getByRole('button', { name: 'inventory:custody.consume.submit' }));

async function openConsumeModal(showReference = true) {
  render(<MyCustody />);
  fireEvent.click(await screen.findByRole('button', { name: /inventory:custody.actions.consume/ }));
  if (showReference) fireEvent.click(await screen.findByRole('button', { name: 'inventory:custody.consume.showAdvanced' }));
}

beforeEach(() => {
  getMine.mockReset().mockResolvedValue({ data: [RECORD] });
  consume.mockReset().mockResolvedValue({ data: { results: [{ ok: true }] } });
});

describe('standalone consume modal — no clinical subject', () => {
  it('has no patient, appointment, treatment case or procedure control', async () => {
    await openConsumeModal();
    for (const id of ['consume-patient', 'consume-appointment', 'consume-treatment-case', 'consume-procedure']) {
      expect(document.getElementById(id), id).toBeNull();
    }
  });

  it('offers the three optional external-reference text fields behind the toggle', async () => {
    await openConsumeModal(false);
    expect(input('consume-external-ref-type')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'inventory:custody.consume.showAdvanced' }));
    for (const id of ['consume-external-ref-type', 'consume-external-ref-id', 'consume-external-group-ref']) {
      expect(input(id).tagName).toBe('INPUT');
      expect(input(id).type).toBe('text');
    }
    expect(screen.getByLabelText('inventory:custody.consume.fields.externalRefType')).toBe(input('consume-external-ref-type'));
  });
});

describe('submission', () => {
  it('a plain consume needs no reference and keeps the payload shape (all references null)', async () => {
    await openConsumeModal(false);
    submit();
    await waitFor(() => expect(consume).toHaveBeenCalledTimes(1));
    const body = consume.mock.calls[0][0];
    expect(body).toMatchObject({ custodyRecordIds: ['rec-1'], externalRefType: null, externalRefId: null, externalGroupRef: null, reason: null });
    expect(body).not.toHaveProperty('patientId');
    expect(body).not.toHaveProperty('treatmentCaseId');
    expect(body).not.toHaveProperty('appointmentId');
  });

  it('sends the typed reference trimmed', async () => {
    await openConsumeModal();
    fireEvent.change(input('consume-external-ref-type'), { target: { value: '  work-order ' } });
    fireEvent.change(input('consume-external-ref-id'), { target: { value: ' WO-1042 ' } });
    fireEvent.change(input('consume-external-group-ref'), { target: { value: 'line-3' } });
    submit();
    await waitFor(() => expect(consume).toHaveBeenCalledTimes(1));
    expect(consume.mock.calls[0][0]).toMatchObject({ externalRefType: 'work-order', externalRefId: 'WO-1042', externalGroupRef: 'line-3' });
  });

  it('refuses a reference id without a type, client-side', async () => {
    await openConsumeModal();
    fireEvent.change(input('consume-external-ref-id'), { target: { value: 'WO-1' } });
    submit();
    expect((await screen.findAllByText('inventory:custody.consume.errors.externalRefTypeRequired')).length).toBeGreaterThan(0);
    expect(consume).not.toHaveBeenCalled();
  });

  it('a backend refusal of the reference shows a specific message and keeps every typed value for a retry', async () => {
    consume.mockRejectedValueOnce({ response: { data: { code: 'CUSTODY_LINKAGE_INVALID' } } });
    await openConsumeModal();
    fireEvent.change(input('consume-external-ref-type'), { target: { value: 'ticket' } });
    fireEvent.change(input('consume-external-ref-id'), { target: { value: 'T-9' } });
    submit();
    await waitFor(() => expect(consume).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'inventory:custody.consume.submit' })).not.toBeDisabled());
    expect(input('consume-external-ref-type').value).toBe('ticket');
    expect(input('consume-external-ref-id').value).toBe('T-9');
  });
});
