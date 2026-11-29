/**
 * ServiceCosting.export.vitest.test.tsx — EPIC-05-UX-CONV-001G.
 *
 * The Service Costing screen exposes ONE export control (the shared
 * ReportExportControls), wired to the central `service-costing` report with the
 * date range that is on screen, disabled whenever there is no period report to
 * export. The real page and the real ReportExportControls are rendered; only the
 * API boundary, i18n, contexts and the chart library are stubbed.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import ServiceCosting from '../ServiceCosting';

// `t` MUST be referentially stable: the page's `load` callback depends on it.
const mockT = (key: string, opts?: Record<string, unknown>) => (opts?.defaultValue as string | undefined) ?? key;
const mockI18n = { language: 'fr' };
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT, i18n: mockI18n }),
}));
vi.mock('../../../context/ClinicPreferencesContext', () => ({
  useClinicPreferences: () => ({ formatCurrency: (n: number) => `₺${n}` }),
}));
vi.mock('../../../context/ClinicContext', () => ({ useClinic: () => ({ selectedClinicId: 'clinic-1' }) }));
vi.mock('recharts', () => {
  const Stub = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    BarChart: Stub, Bar: Stub, LineChart: Stub, Line: Stub, XAxis: Stub, YAxis: Stub, Tooltip: Stub,
    Legend: Stub, ResponsiveContainer: Stub, CartesianGrid: Stub,
  };
});

const getServices = vi.fn();
const getProfitability = vi.fn();
vi.mock('../../../services/api', () => ({
  treatmentCostingService: {
    getServices: (...a: unknown[]) => getServices(...a),
    getProfitability: (...a: unknown[]) => getProfitability(...a),
  },
}));
const downloadReportExport = vi.fn();
const getReportExportError = vi.fn();
vi.mock('../../../services/reportExportApi', () => ({
  downloadReportExport: (...a: unknown[]) => downloadReportExport(...a),
  getReportExportError: (...a: unknown[]) => getReportExportError(...a),
}));

const unitRow = {
  serviceId: 's1', name: 'Filling', category: null, basePrice: 1000, laborCostRate: 0.3, overheadRate: 0.1,
  materialCost: 100, laborCost: 300, overheadCost: 100, totalCost: 500, price: 1000, grossProfit: 500, marginRate: 0.5,
  isLossMaking: false, components: [],
};
const profitability = (completed: number) => ({
  data: {
    period: { from: null, to: null },
    services: [{ serviceId: 's1', name: 'Filling', completedCount: completed, totalRevenue: completed * 1000, totalCost: completed * 500, totalGrossProfit: completed * 500 }],
    trend: [],
    trendGranularity: 'day',
    totals: { totalRevenue: completed * 1000, totalCost: completed * 500, totalGrossProfit: completed * 500, marginRate: 0.5, lossMakingServiceCount: 0, completedProcedureCount: completed },
  },
});

const exportButton = () => screen.getByRole('button', { name: /exportControls\.exportExcel/ }) as HTMLButtonElement;
const renderPage = (search = '') =>
  render(
    <MemoryRouter initialEntries={[`/inventory/service-costing${search}`]}>
      <ServiceCosting />
    </MemoryRouter>,
  );

describe('ServiceCosting — central report export (EPIC-05-UX-CONV-001G)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getServices.mockResolvedValue({ data: [unitRow] });
    getProfitability.mockResolvedValue(profitability(3));
    downloadReportExport.mockResolvedValue({ blob: new Blob(['x']), filename: 'service-costing.xlsx' });
    getReportExportError.mockResolvedValue({ code: null, message: 'boom' });
    (globalThis.URL as any).createObjectURL = vi.fn(() => 'blob:x');
    (globalThis.URL as any).revokeObjectURL = vi.fn();
  });

  it('renders exactly one export button (no print, no duplicate) once the period report has loaded', async () => {
    renderPage('?from=2026-03-01&to=2026-03-31');
    await waitFor(() => expect(exportButton().disabled).toBe(false));
    expect(screen.getAllByRole('button', { name: /exportControls\.exportExcel/ })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /exportControls\.print/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /exportControls\.exportPdf/ })).toBeNull();
  });

  it('exports the central `service-costing` report with the ACTIVE date range and the UI locale', async () => {
    renderPage('?from=2026-03-01&to=2026-03-31');
    await waitFor(() => expect(exportButton().disabled).toBe(false));
    fireEvent.click(exportButton());
    await waitFor(() => expect(downloadReportExport).toHaveBeenCalledTimes(1));
    const [reportKey, format, filters, locale] = downloadReportExport.mock.calls[0];
    expect(reportKey).toBe('service-costing');
    expect(format).toBe('xlsx');
    expect(filters).toEqual({ from: '2026-03-01', to: '2026-03-31' });
    expect(locale).toBe('fr');
    // The export never carries a clinic chosen on this page — the request interceptor scopes it.
    expect(filters.clinicId).toBeUndefined();
  });

  it('is disabled while the period report is still loading', () => {
    getProfitability.mockReturnValue(new Promise(() => undefined));
    getServices.mockReturnValue(new Promise(() => undefined));
    renderPage('?from=2026-03-01&to=2026-03-31');
    expect(exportButton().disabled).toBe(true);
  });

  it('is disabled when the role got no period report (profitability 403) — same gate as the screen layer it exports', async () => {
    getProfitability.mockRejectedValue({ response: { status: 403 } });
    renderPage('?from=2026-03-01&to=2026-03-31');
    await waitFor(() => expect(getProfitability).toHaveBeenCalled());
    await screen.findByText('Filling');
    expect(exportButton().disabled).toBe(true);
    fireEvent.click(exportButton());
    expect(downloadReportExport).not.toHaveBeenCalled();
  });

  it('is disabled when no procedure was completed in the window (nothing to export)', async () => {
    getProfitability.mockResolvedValue(profitability(0));
    renderPage('?from=2026-03-01&to=2026-03-31');
    await screen.findByText('Filling');
    expect(exportButton().disabled).toBe(true);
  });

  it('surfaces a failed export (localized code) without breaking the report', async () => {
    downloadReportExport.mockRejectedValue(new Error('403'));
    getReportExportError.mockResolvedValue({ code: 'UNAUTHORIZED_ROLE', message: 'raw' });
    renderPage('?from=2026-03-01&to=2026-03-31');
    await waitFor(() => expect(exportButton().disabled).toBe(false));
    fireEvent.click(exportButton());
    await screen.findByText('raw');
    expect(screen.getByText('Filling')).toBeTruthy();
    expect(exportButton().disabled).toBe(false);
  });
});
