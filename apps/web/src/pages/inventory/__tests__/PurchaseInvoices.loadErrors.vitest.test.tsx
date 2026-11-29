/**
 * PurchaseInvoices.loadErrors.vitest.test.tsx — F3-I18N-ERR-MSG-018 (Residual D).
 *
 * The list used to swallow every load failure except module-not-entitled and
 * show a calm "no invoices" empty state. Real i18next + real bundles; only the
 * network layer and clinic context are mocked.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import i18n, { i18nReady } from '../../../i18n/config';
import PurchaseInvoices from '../PurchaseInvoices';

const RAW = 'PrismaClientKnownRequestError: relation "purchase_invoices" does not exist /srv/api/db.ts:42';

let clinicId = 'clinic-a';
vi.mock('../../../context/ClinicContext', () => ({ useClinic: () => ({ selectedClinicId: clinicId }) }));
vi.mock('../../../context/ClinicPreferencesContext', () => ({
  useClinicPreferences: () => ({ formatCurrency: (n: number) => String(n), formatDate: (d: string) => d }),
}));
const getAll = vi.fn();
vi.mock('../../../services/api', () => ({
  purchaseInvoiceService: { getAll: (...a: unknown[]) => getAll(...a), create: vi.fn() },
  supplierService: { getAll: vi.fn().mockResolvedValue({ data: [] }) },
}));

const row = (id: string, no: string) => ({ id, invoiceNo: no, supplierName: 'S', invoiceDate: '2026-01-01', total: 10, status: 'DRAFT', supplier: { name: 'S' } });
const okRes = (rows: unknown[]) => ({ data: rows, headers: { 'x-total-count': String(rows.length) } });
const renderPage = () => render(<MemoryRouter><PurchaseInvoices /></MemoryRouter>);

beforeAll(async () => { await i18nReady; });
beforeEach(async () => {
  getAll.mockReset();
  clinicId = 'clinic-a';
  await i18n.changeLanguage('en');
});

describe('PurchaseInvoices list load', () => {
  it('renders rows on a normal load', async () => {
    getAll.mockResolvedValue(okRes([row('1', 'INV-900')]));
    renderPage();
    expect((await screen.findAllByText('INV-900')).length).toBeGreaterThan(0);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the module-not-entitled screen and no alert', async () => {
    getAll.mockRejectedValue({ response: { status: 403, data: { code: 'MODULE_NOT_ENTITLED' } } });
    renderPage();
    await waitFor(() => expect(getAll).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText(i18n.t('inventory:purchaseInvoices.empty'))).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('ordinary failure: localized contextual alert, raw backend text never rendered', async () => {
    getAll.mockRejectedValue({ message: 'Request failed with status code 500', response: { status: 500, data: { error: RAW, message: RAW } } });
    renderPage();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(i18n.t('inventory:purchaseInvoices.loadFailed'));
    expect(document.body.textContent).not.toContain('Prisma');
    expect(document.body.textContent).not.toContain('Request failed');
    expect(screen.queryByText(i18n.t('inventory:purchaseInvoices.empty'))).toBeNull();
  });

  it('semantic code failure resolves through errors:<CODE>, not the raw text', async () => {
    getAll.mockRejectedValue({ response: { status: 403, data: { code: 'FORBIDDEN', error: RAW } } });
    renderPage();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('You do not have permission for this action.');
    expect(alert.textContent).not.toContain('Prisma');
    expect(alert.textContent).not.toBe('FORBIDDEN');
  });

  it('localizes the fallback in every locale', async () => {
    for (const lng of ['tr', 'fr', 'de']) {
      await i18n.changeLanguage(lng);
      getAll.mockRejectedValue({ response: { status: 500, data: { error: RAW } } });
      const { unmount } = renderPage();
      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toBe(i18n.t('inventory:purchaseInvoices.loadFailed'));
      expect(alert.textContent).not.toBe(i18n.getFixedT('en')('inventory:purchaseInvoices.loadFailed'));
      unmount();
    }
  });

  it('a late clinic-A failure does not overwrite clinic-B rows', async () => {
    let rejectA!: (e: unknown) => void;
    getAll.mockImplementationOnce(() => new Promise((_, rej) => { rejectA = rej; }));
    const view = renderPage();
    await waitFor(() => expect(getAll).toHaveBeenCalledTimes(1));
    clinicId = 'clinic-b';
    getAll.mockResolvedValueOnce(okRes([row('2', 'INV-B-1')]));
    view.rerender(<MemoryRouter><PurchaseInvoices /></MemoryRouter>);
    expect((await screen.findAllByText('INV-B-1')).length).toBeGreaterThan(0);
    await act(async () => { rejectA({ response: { status: 500, data: { error: RAW } } }); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getAllByText('INV-B-1').length).toBeGreaterThan(0);
  });

  it('a failed refresh drops previously loaded rows instead of showing them as current', async () => {
    getAll.mockResolvedValueOnce(okRes([row('1', 'INV-OLD')]));
    const view = renderPage();
    expect((await screen.findAllByText('INV-OLD')).length).toBeGreaterThan(0);
    clinicId = 'clinic-b';
    getAll.mockRejectedValueOnce({ response: { status: 500, data: { error: RAW } } });
    view.rerender(<MemoryRouter><PurchaseInvoices /></MemoryRouter>);
    await screen.findByRole('alert');
    expect(screen.queryByText('INV-OLD')).toBeNull();
  });
});
