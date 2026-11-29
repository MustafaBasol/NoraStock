/**
 * ConsumptionReport.filtersSortExport.vitest.test.tsx — EPIC-05-UX-CONV-001F.
 *
 * Table filters + sorting over the aggregated breakdown, filter lifecycle on a
 * breakdown switch, "Filtreleri Temizle", the export request context, and that
 * the permission / truncation behaviour is unchanged. The real page, real
 * ListControls and real ReportExportControls are rendered; only the API
 * boundary, i18n, contexts and the chart library are stubbed.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import ConsumptionReport, { filtersAfterAxisChange, EMPTY_VIEW_FILTERS } from '../ConsumptionReport';

// `t` MUST be referentially stable: the page's `load` callback depends on it, so a
// fresh function per render would refetch forever (as real react-i18next avoids).
const mockT = (key: string, opts?: Record<string, unknown>) =>
  opts && 'shown' in opts ? `${key}:${opts.shown}/${opts.total}` : (opts?.defaultValue as string | undefined) ?? key;
const mockI18n = { language: 'en' };
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT, i18n: mockI18n }),
}));
vi.mock('../../../context/ClinicPreferencesContext', () => ({
  useClinicPreferences: () => ({ formatCurrency: (n: number) => `₺${n}`, formatDate: (d: string) => d }),
}));
vi.mock('../../../context/ClinicContext', () => ({ useClinic: () => ({ selectedClinicId: 'clinic-1' }) }));
vi.mock('recharts', () => {
  const Stub = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    BarChart: Stub, Bar: Stub, LineChart: Stub, Line: Stub, XAxis: Stub, YAxis: Stub, Tooltip: Stub,
    ResponsiveContainer: Stub, CartesianGrid: Stub,
  };
});

const byGroup = vi.fn();
const byPractitioner = vi.fn();
const byService = vi.fn();
vi.mock('../../../services/api', () => ({
  inventoryConsumptionReportService: {
    byGroup: (...a: unknown[]) => byGroup(...a),
    byPractitioner: (...a: unknown[]) => byPractitioner(...a),
    byService: (...a: unknown[]) => byService(...a),
  },
}));
const downloadReportExport = vi.fn();
vi.mock('../../../services/reportExportApi', async (importActual) => ({
  ...(await importActual<typeof import('../../../services/reportExportApi')>()),
  downloadReportExport: (...a: unknown[]) => downloadReportExport(...a),
  getReportExportError: async () => ({ code: null, message: 'x' }),
}));

const group = (key: string, label: string | null, quantity: number, totalCost: number | null, extra: Record<string, unknown> = {}) => ({
  key,
  label,
  quantity,
  totalCost,
  lineCount: quantity * 2,
  itemCount: 1 + (quantity % 3),
  costBasis: { snapshotLines: 1, unpricedLines: 0, unpricedQuantity: 0, complete: true },
  attributionQuality: { CUSTODY_PRACTITIONER: 0, TREASURY: 0, TREATMENT_CASE_PRACTITIONER: 0, INVENTORY_ACTOR: 0, UNATTRIBUTED: 0 },
  ...extra,
});

const GROUPS = [
  group('a', 'Zeynep', 5, 50),
  group('b', 'ali', 9, 20, {
    costBasis: { snapshotLines: 0, unpricedLines: 1, unpricedQuantity: 3, complete: false },
    attributionQuality: { INVENTORY_ACTOR: 2 },
  }),
  group('c', 'Çağlar', 5, 500),
  group('e', 'Ömer', 9, 90),
];

function response(opts: { groupBy?: string; canReadCost?: boolean; truncated?: boolean; groups?: unknown[] } = {}) {
  const canReadCost = opts.canReadCost ?? true;
  const groups = (opts.groups ?? GROUPS).map((g: any) => (canReadCost ? g : { ...g, totalCost: null }));
  return {
    data: {
      groupBy: opts.groupBy ?? 'practitioner',
      window: { from: '2026-03-01T00:00:00Z', to: '2026-03-31T00:00:00Z', timezone: 'UTC', truncated: opts.truncated ?? false },
      canReadCost,
      groups,
      summary: { quantity: 28, totalCost: canReadCost ? 660 : null, itemCount: 3, lineCount: 56, costBasis: { snapshotLines: 3, unpricedLines: 1, unpricedQuantity: 3, complete: false } },
      trend: [],
      trendGranularity: 'day',
      topItemsByQuantity: [],
      topItemsByCost: canReadCost ? [] : null,
    },
  };
}

const rowLabels = () => {
  const table = screen.getByRole('table');
  return within(table)
    .getAllByRole('row')
    .slice(1)
    .map((r) => within(r).getAllByRole('cell')[0].textContent ?? '');
};

const sortBy = (labelKey: string) => fireEvent.click(within(screen.getByRole('table')).getByRole('button', { name: new RegExp(labelKey.replace(/\./g, '\\.')) }));

function renderPage(initialUrl = '/inventory/consumption-report') {
  return render(
    <MemoryRouter initialEntries={[initialUrl]}>
      <ConsumptionReport />
    </MemoryRouter>,
  );
}

describe('ConsumptionReport — table filters, sorting, export', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    byPractitioner.mockResolvedValue(response());
    byGroup.mockResolvedValue(response({ groupBy: 'group' }));
    byService.mockResolvedValue(response({ groupBy: 'service' }));
    downloadReportExport.mockResolvedValue({ blob: new Blob(['x']), filename: 'f.xlsx' });
    (URL as any).createObjectURL = vi.fn(() => 'blob:x');
    (URL as any).revokeObjectURL = vi.fn();
  });

  it('numeric sort: quantity ascending then descending (third click returns to the server order)', async () => {
    renderPage();
    await screen.findByText('Zeynep');
    const head = () => rowLabels().map((l) => l.slice(0, 3));
    expect(head()).toEqual(['Zey', 'ali', 'Çağ', 'Öme']);
    sortBy('inventory:consumptionReport.columns.quantity');
    expect(head()).toEqual(['Çağ', 'Zey', 'ali', 'Öme']);
    sortBy('inventory:consumptionReport.columns.quantity');
    expect(head()).toEqual(['ali', 'Öme', 'Çağ', 'Zey']);
    sortBy('inventory:consumptionReport.columns.quantity');
    expect(head()).toEqual(['Zey', 'ali', 'Çağ', 'Öme']);
  });

  it('numeric sort by total cost, and text sort ascending / descending', async () => {
    renderPage();
    await screen.findByText('Zeynep');
    sortBy('inventory:consumptionReport.columns.totalCost');
    expect(rowLabels()[0]).toContain('ali');
    sortBy('inventory:consumptionReport.columns.totalCost');
    expect(rowLabels()[0]).toContain('Çağlar');
    sortBy('inventory:consumptionReport.columns.practitioner');
    expect(rowLabels().map((l) => l.slice(0, 3))).toEqual(['ali', 'Çağ', 'Öme', 'Zey']);
    sortBy('inventory:consumptionReport.columns.practitioner');
    expect(rowLabels().map((l) => l.slice(0, 3))).toEqual(['Zey', 'Öme', 'Çağ', 'ali']);
  });

  it('exposes the sort state to assistive tech (aria-sort on the active column only)', async () => {
    renderPage();
    await screen.findByText('Zeynep');
    sortBy('inventory:consumptionReport.columns.quantity');
    const headers = within(screen.getByRole('table')).getAllByRole('columnheader');
    expect(headers.map((h) => h.getAttribute('aria-sort'))).toEqual(['none', 'ascending', 'none', 'none', 'none']);
  });

  it('search filter narrows the table and shows the "n of m" count and an active chip', async () => {
    renderPage();
    await screen.findByText('Zeynep');
    fireEvent.change(screen.getByLabelText('inventory:consumptionReport.filters.search.practitioner'), { target: { value: 'ali' } });
    expect(rowLabels()).toHaveLength(1);
    expect(screen.getByTestId('consumption-filtered-count').textContent).toContain('1/4');
    expect(screen.getByText('"ali"')).toBeInTheDocument();
  });

  it('cost-range and partial-cost filters apply', async () => {
    renderPage();
    await screen.findByText('Zeynep');
    fireEvent.change(screen.getByLabelText('inventory:consumptionReport.filters.costMin'), { target: { value: '50' } });
    fireEvent.change(screen.getByLabelText('inventory:consumptionReport.filters.costMax'), { target: { value: '90' } });
    expect(rowLabels().map((l) => l.slice(0, 3))).toEqual(['Zey', 'Öme']);
    fireEvent.click(screen.getByLabelText('inventory:consumptionReport.filters.partialOnly'));
    expect(screen.getByText('inventory:consumptionReport.filters.noMatches')).toBeInTheDocument();
  });

  it('breakdown switch clears the axis-specific filters (search, attribution) but keeps the cost range', async () => {
    renderPage();
    await screen.findByText('Zeynep');
    fireEvent.change(screen.getByLabelText('inventory:consumptionReport.filters.search.practitioner'), { target: { value: 'ali' } });
    fireEvent.click(screen.getByLabelText('inventory:consumptionReport.filters.weakOnly'));
    fireEvent.change(screen.getByLabelText('inventory:consumptionReport.filters.costMin'), { target: { value: '10' } });

    fireEvent.click(screen.getByRole('button', { name: 'inventory:consumptionReport.axes.group' }));
    await waitFor(() => expect(byGroup).toHaveBeenCalled());

    const search = screen.getByLabelText('inventory:consumptionReport.filters.search.group') as HTMLInputElement;
    expect(search.value).toBe('');
    // the practitioner-only checkbox is gone; the cost lens survived
    expect(screen.queryByLabelText('inventory:consumptionReport.filters.weakOnly')).toBeNull();
    expect((screen.getByLabelText('inventory:consumptionReport.filters.costMin') as HTMLInputElement).value).toBe('10');
    expect(screen.queryByText('"ali"')).toBeNull();
  });

  it('filtersAfterAxisChange is the single rule for what survives a mode switch', () => {
    const before = { q: 'x', costMin: '1', costMax: '9', partialCostOnly: true, weakAttributionOnly: true };
    expect(filtersAfterAxisChange(before)).toEqual({ q: '', costMin: '1', costMax: '9', partialCostOnly: true, weakAttributionOnly: false });
  });

  it('"Filtreleri Temizle" clears table filters AND URL drill filters, and keeps the date range', async () => {
    renderPage('/inventory/consumption-report?from=2026-03-01&to=2026-03-31&itemId=item-123456789');
    await screen.findByText('Zeynep');
    // the drill filter reached the API
    expect(byPractitioner).toHaveBeenLastCalledWith(expect.objectContaining({ from: '2026-03-01', to: '2026-03-31', itemId: 'item-123456789' }));
    fireEvent.change(screen.getByLabelText('inventory:consumptionReport.filters.search.practitioner'), { target: { value: 'ali' } });
    expect(rowLabels()).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'inventory:shared.filters.clearAll' }));
    await waitFor(() => expect(byPractitioner).toHaveBeenLastCalledWith(expect.not.objectContaining({ itemId: expect.anything() })));
    expect(byPractitioner).toHaveBeenLastCalledWith(expect.objectContaining({ from: '2026-03-01', to: '2026-03-31' }));
    expect(rowLabels()).toHaveLength(4);
    expect(screen.queryByRole('button', { name: 'inventory:shared.filters.clearAll' })).toBeNull();
  });

  it('the date range still controls the data (from/to reach the API on every breakdown)', async () => {
    renderPage('/inventory/consumption-report?from=2026-02-01&to=2026-02-28');
    await screen.findByText('Zeynep');
    expect(byPractitioner).toHaveBeenLastCalledWith(expect.objectContaining({ from: '2026-02-01', to: '2026-02-28' }));
    fireEvent.click(screen.getByRole('button', { name: 'inventory:consumptionReport.axes.service' }));
    await waitFor(() => expect(byService).toHaveBeenLastCalledWith(expect.objectContaining({ from: '2026-02-01', to: '2026-02-28' })));
  });

  it('export carries the active breakdown, date window, drill filters, table filters and sort', async () => {
    renderPage('/inventory/consumption-report?from=2026-03-01&to=2026-03-31&itemId=item-1');
    await screen.findByText('Zeynep');
    fireEvent.change(screen.getByLabelText('inventory:consumptionReport.filters.search.practitioner'), { target: { value: 'ali' } });
    fireEvent.change(screen.getByLabelText('inventory:consumptionReport.filters.costMin'), { target: { value: '5' } });
    sortBy('inventory:consumptionReport.columns.totalCost');
    sortBy('inventory:consumptionReport.columns.totalCost');

    fireEvent.click(screen.getByRole('button', { name: /exportControls\.exportExcel/ }));
    await waitFor(() => expect(downloadReportExport).toHaveBeenCalledTimes(1));
    const [reportKey, format, filters] = downloadReportExport.mock.calls[0];
    expect(reportKey).toBe('inventory-consumption');
    expect(format).toBe('xlsx');
    expect(filters).toEqual({
      groupBy: 'practitioner',
      from: '2026-03-01',
      to: '2026-03-31',
      itemId: 'item-1',
      q: 'ali',
      costMin: '5',
      sort: 'totalCost',
      order: 'desc',
    });
  });

  it('export follows the breakdown: switching to the group reference axis sends groupBy=group and drops the practitioner-only lens', async () => {
    renderPage();
    await screen.findByText('Zeynep');
    fireEvent.click(screen.getByLabelText('inventory:consumptionReport.filters.weakOnly'));
    fireEvent.click(screen.getByRole('button', { name: 'inventory:consumptionReport.axes.group' }));
    await waitFor(() => expect(byGroup).toHaveBeenCalled());
    await screen.findByText('Zeynep');
    fireEvent.click(screen.getByRole('button', { name: /exportControls\.exportExcel/ }));
    await waitFor(() => expect(downloadReportExport).toHaveBeenCalled());
    const filters = downloadReportExport.mock.calls[0][2];
    expect(filters.groupBy).toBe('group');
    expect(filters.weakAttributionOnly).toBeUndefined();
  });

  it('export is disabled while there is nothing to export, and has no print button', async () => {
    byPractitioner.mockResolvedValue(response({ groups: [] }));
    renderPage();
    await screen.findByText('inventory:consumptionReport.empty');
    expect(screen.queryByRole('button', { name: /exportControls\.print/ })).toBeNull();
    expect((screen.getByRole('button', { name: /exportControls\.exportExcel/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('cost permission unchanged: without cost visibility there is no cost filter, no cost sort, no money', async () => {
    byPractitioner.mockResolvedValue(response({ canReadCost: false }));
    renderPage();
    await screen.findByText('Zeynep');
    expect(screen.queryByLabelText('inventory:consumptionReport.filters.costMin')).toBeNull();
    expect(screen.queryByLabelText('inventory:consumptionReport.filters.partialOnly')).toBeNull();
    const costHeader = within(screen.getByRole('table')).getAllByRole('columnheader')[4];
    expect(within(costHeader).queryByRole('button')).toBeNull();
    expect(screen.getByText('inventory:consumptionReport.noCostPermission')).toBeInTheDocument();
  });

  it('patient-linkage refusal: a 403 from the group-reference axis hides that tab and falls back to practitioners', async () => {
    byGroup.mockRejectedValue({ response: { status: 403, data: { code: 'INVENTORY_PATIENT_LINKAGE_DENIED' } } });
    renderPage();
    await screen.findByText('Zeynep');
    fireEvent.click(screen.getByRole('button', { name: 'inventory:consumptionReport.axes.group' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'inventory:consumptionReport.axes.group' })).toBeNull());
    await screen.findByText('Zeynep');
    expect(screen.getByRole('button', { name: 'inventory:consumptionReport.axes.service' })).toBeInTheDocument();
  });

  it('patient-linkage refusal on a subject-linked drill filter renders the denied state, not a table', async () => {
    byPractitioner.mockRejectedValue({ response: { status: 403, data: { code: 'INVENTORY_PATIENT_LINKAGE_DENIED' } } });
    renderPage('/inventory/consumption-report?externalGroupRef=g-1');
    await screen.findByText('inventory:consumptionReport.patientDeniedTitle');
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('truncated semantics unchanged: the notice stays visible with filters active', async () => {
    byPractitioner.mockResolvedValue(response({ truncated: true }));
    renderPage();
    await screen.findByText('Zeynep');
    expect(screen.getByText('inventory:consumptionReport.truncatedNotice')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('inventory:consumptionReport.filters.search.practitioner'), { target: { value: 'ali' } });
    expect(screen.getByText('inventory:consumptionReport.truncatedNotice')).toBeInTheDocument();
  });

  it('EMPTY_VIEW_FILTERS is the neutral state', () => {
    expect(EMPTY_VIEW_FILTERS).toEqual({ q: '', costMin: '', costMax: '', partialCostOnly: false, weakAttributionOnly: false });
  });
});
