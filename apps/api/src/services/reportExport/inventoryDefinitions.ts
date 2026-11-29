// Ported from NoraMedi server/src/services/reportExport/inventoryDefinitions.ts @35fe2b53 — clinicId→siteId; patient axis removed (replaced by opaque externalGroup, linkage-gated); procedure→service (externalRefType/externalServiceRef); allowedRoles dropped.
/**
 * inventoryDefinitions.ts — EPIC-05-UX-CONV-001F inventory report exports,
 * registered in the CENTRAL registry (registry.ts) — there is no second export
 * registry and no browser-generated file.
 *
 * Every definition here declares `inventoryAccess`, which makes the export
 * runner (exportRunner.ts) run the SAME gate the source screen's route runs
 * (site resolution -> `inventory.pro` entitlement -> the caller's effective
 * per-site role holds the permission). The runner hands the loader a `viewer`
 * ({siteId, canReadCost, canViewPatient}); an export therefore cannot grant
 * anything the screen's API would refuse:
 *
 *   inventory-consumption   inventory.report.read; cost columns only with
 *                           inventory.cost.read; the externalGroup axis and any
 *                           subject-linked drill filter only with subject
 *                           linkage (mayViewSubjectLinkage). There is NO patient axis.
 *   inventory-abc           inventory.report.read AND inventory.cost.read (the
 *                           metric is money — same refusal as the screen).
 *
 * Both reuse the screen's data functions (fetchConsumptionLines /
 * aggregateConsumption / assembleAbcReport), so a file cannot disagree with
 * the report it was exported from. Consumption is bounded by the ledger-row
 * cap; a truncated source is REFUSED (SOURCE_TRUNCATED), never exported as if
 * it were complete.
 */

import {
  fetchConsumptionLines,
  aggregateConsumption,
  resolveReportWindow,
  siteTimezone,
  ConsumptionReportRangeError,
  GROUP_BY_EXTERNAL_GROUP,
  GROUP_BY_PRACTITIONER,
  GROUP_BY_EXTERNAL_SERVICE,
  GROUP_BY_ITEM,
  GROUP_BY_CATEGORY,
  type ConsumptionGroup,
} from '../inventory/consumptionCostReport.js';
import {
  applyGroupView,
  sanitizeGroupViewParams,
  type ConsumptionAxis,
} from '../inventory/consumptionGroupView.js';
import {
  fetchAbcSourceRows,
  assembleAbcReport,
  resolveAbcAnalysisWindow,
  siteTimezoneFor,
  AbcAnalysisRangeError,
  type AbcReportItem,
} from '../inventory/abcClassification.js';
import {
  ReportExportError,
  type ReportColumnDefinition,
  type ReportDefinition,
  type ReportFilterParseResult,
  type ReportViewer,
} from './types.js';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_ID_LENGTH = 64;
const AXES: readonly ConsumptionAxis[] = ['practitioner', 'service', 'item', 'category', 'group'];

function scalar(query: Record<string, unknown>, key: string): string | undefined {
  const raw = query[key];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

function isoDateOrError(query: Record<string, unknown>, key: string): { value?: string; error?: string } {
  const value = scalar(query, key);
  if (value === undefined) return {};
  return ISO_DATE.test(value) ? { value } : { error: `\`${key}\` must be a YYYY-MM-DD date` };
}

// ── inventory-consumption ────────────────────────────────────────────────

export interface ConsumptionExportFilters {
  groupBy: ConsumptionAxis;
  from?: string;
  to?: string;
  practitionerId?: string;
  itemId?: string;
  batchId?: string;
  externalServiceRef?: string;
  externalGroupRef?: string;
  externalRefType?: string;
  externalRefId?: string;
  /** Raw table-view params (search / cost range / sort) — sanitized against the viewer in loadRows. */
  view: Record<string, unknown>;
}

const DRILL_KEYS = ['practitionerId', 'itemId', 'batchId', 'externalServiceRef', 'externalGroupRef', 'externalRefType', 'externalRefId'] as const;
const PATIENT_LINKED_DRILL_KEYS = ['externalGroupRef', 'externalRefId'] as const;
const VIEW_KEYS = ['q', 'costMin', 'costMax', 'partialCostOnly', 'weakAttributionOnly', 'sort', 'order'] as const;

function parseConsumptionFilters(query: Record<string, unknown>): ReportFilterParseResult<ConsumptionExportFilters> {
  const groupByRaw = scalar(query, 'groupBy') ?? 'practitioner';
  if (!(AXES as readonly string[]).includes(groupByRaw)) {
    return { ok: false, error: 'groupBy must be one of practitioner, service, item, category, group' };
  }
  const from = isoDateOrError(query, 'from');
  const to = isoDateOrError(query, 'to');
  if (from.error || to.error) return { ok: false, error: from.error ?? to.error };

  const filters: ConsumptionExportFilters = {
    groupBy: groupByRaw as ConsumptionAxis,
    from: from.value,
    to: to.value,
    view: {},
  };
  for (const key of DRILL_KEYS) {
    const value = scalar(query, key);
    if (value === undefined) continue;
    if (value.length > MAX_ID_LENGTH) return { ok: false, error: `\`${key}\` is too long` };
    filters[key] = value;
  }
  for (const key of VIEW_KEYS) {
    const value = scalar(query, key);
    if (value !== undefined) filters.view[key] = value;
  }
  return { ok: true, filters };
}

const CONSUMPTION_NAME_HEADERS: Record<ConsumptionAxis, ReportColumnDefinition['header']> = {
  practitioner: { en: 'Practitioner', tr: 'Hekim', fr: 'Praticien', de: 'Behandler' },
  group: { en: 'Group reference', tr: 'Grup Referansı', fr: 'Référence de groupe', de: 'Gruppenreferenz' },
  service: { en: 'Service', tr: 'Hizmet', fr: 'Service', de: 'Leistung' },
  item: { en: 'Product', tr: 'Ürün', fr: 'Produit', de: 'Produkt' },
  category: { en: 'Category', tr: 'Kategori', fr: 'Catégorie', de: 'Kategorie' },
};

function consumptionColumns(viewer: ReportViewer | undefined, filters: ConsumptionExportFilters): ReportColumnDefinition[] {
  const columns: ReportColumnDefinition[] = [
    { key: 'label', type: 'text', header: CONSUMPTION_NAME_HEADERS[filters.groupBy] },
    { key: 'quantity', type: 'number', header: { en: 'Quantity', tr: 'Miktar', fr: 'Quantité', de: 'Menge' } },
    { key: 'itemCount', type: 'number', header: { en: 'Products', tr: 'Ürün Sayısı', fr: 'Produits', de: 'Produkte' } },
    { key: 'lineCount', type: 'number', header: { en: 'Movements', tr: 'Hareket Sayısı', fr: 'Mouvements', de: 'Bewegungen' } },
  ];
  if (viewer?.canReadCost) {
    columns.push(
      { key: 'totalCost', type: 'currency', header: { en: 'Total Cost', tr: 'Toplam Maliyet', fr: 'Coût total', de: 'Gesamtkosten' } },
      {
        key: 'costComplete',
        type: 'boolean',
        header: { en: 'Cost Complete', tr: 'Maliyet Tam', fr: 'Coût complet', de: 'Kosten vollständig' },
      },
    );
  }
  return columns;
}

export const inventoryConsumptionDefinition: ReportDefinition<ConsumptionGroup, ConsumptionExportFilters> = {
  key: 'inventory-consumption',
  title: {
    en: 'Consumption Report',
    tr: 'Tüketim Raporu',
    fr: 'Rapport de consommation',
    de: 'Verbrauchsbericht',
  },
  // The group axis carries opaque subject-linked references — audit every export.
  pii: true,
  maxSyncRows: 2000,
  filenamePrefix: 'inventory-consumption',
  inventoryAccess: {
    permission: 'inventory.report.read',
    // Mirrors the screen's routes exactly: the group axis AND the subject-linked
    // drill filters are refused without subject linkage (same rule, same 403 code).
    requiresPatientLinkage: (f: ConsumptionExportFilters) =>
      f.groupBy === 'group' || PATIENT_LINKED_DRILL_KEYS.some((k) => f[k] !== undefined),
  },
  columns: consumptionColumns({ siteId: '', canReadCost: true, canViewPatient: true }, { groupBy: 'practitioner', view: {} }),
  resolveColumns: consumptionColumns,
  parseFilters: parseConsumptionFilters,
  async loadRows({ filters, viewer, limit }) {
    if (!viewer) throw new ReportExportError('UNAUTHORIZED_ROLE', 'Inventory viewer context missing');
    try {
      const timezone = await siteTimezone(viewer.siteId);
      const { from, to } = resolveReportWindow(filters.from, filters.to, timezone);
      const { lines, truncated } = await fetchConsumptionLines(
        {
          siteId: viewer.siteId,
          from,
          to,
          practitionerId: filters.practitionerId,
          itemId: filters.itemId,
          batchId: filters.batchId,
          externalServiceRef: filters.externalServiceRef,
          externalGroupRef: filters.externalGroupRef,
          externalRefType: filters.externalRefType,
          externalRefId: filters.externalRefId,
        },
        { canViewPatient: viewer.canViewPatient },
      );
      if (truncated) {
        throw new ReportExportError(
          'SOURCE_TRUNCATED',
          'The selected period holds more consumption movements than the report can aggregate completely. Narrow the date range.',
        );
      }
      const keyOf =
        filters.groupBy === 'group'
          ? GROUP_BY_EXTERNAL_GROUP
          : filters.groupBy === 'service'
            ? GROUP_BY_EXTERNAL_SERVICE
            : filters.groupBy === 'item'
              ? GROUP_BY_ITEM
              : filters.groupBy === 'category'
                ? GROUP_BY_CATEGORY
                : GROUP_BY_PRACTITIONER;
      const groups = aggregateConsumption(lines, keyOf, viewer.canReadCost);
      const view = sanitizeGroupViewParams(filters.view, { axis: filters.groupBy, canReadCost: viewer.canReadCost });
      return applyGroupView(groups, view).slice(0, limit);
    } catch (err) {
      if (err instanceof ConsumptionReportRangeError) throw new ReportExportError('INVALID_FILTERS', err.message);
      throw err;
    }
  },
  toColumnValues(row) {
    return {
      label: row.label ?? '',
      quantity: row.quantity,
      itemCount: row.itemCount,
      lineCount: row.lineCount,
      totalCost: row.totalCost,
      costComplete: row.costBasis.complete,
    };
  },
  filterSummary(filters) {
    const summary: Record<string, string> = { groupBy: filters.groupBy };
    if (filters.from) summary.from = filters.from;
    if (filters.to) summary.to = filters.to;
    for (const key of DRILL_KEYS) if (filters[key]) summary[key] = filters[key] as string;
    // The search TEXT is deliberately not recorded: it may be a person/label,
    // and this summary is persisted to the audit log.
    if (filters.view.q) summary.search = 'applied';
    for (const key of VIEW_KEYS) {
      if (key !== 'q' && filters.view[key] !== undefined) summary[key] = String(filters.view[key]);
    }
    return summary;
  },
};

// ── inventory-abc ────────────────────────────────────────────────────────

export interface AbcExportFilters {
  from?: string;
  to?: string;
  periodDays?: string;
  category?: string;
  activeOnly: boolean;
}

function parseAbcFilters(query: Record<string, unknown>): ReportFilterParseResult<AbcExportFilters> {
  const from = isoDateOrError(query, 'from');
  const to = isoDateOrError(query, 'to');
  if (from.error || to.error) return { ok: false, error: from.error ?? to.error };
  const category = scalar(query, 'category');
  if (category && category.length > 100) return { ok: false, error: '`category` is too long' };
  return {
    ok: true,
    filters: {
      from: from.value,
      to: to.value,
      periodDays: scalar(query, 'periodDays'),
      category,
      activeOnly: scalar(query, 'activeOnly') === 'true',
    },
  };
}

export const inventoryAbcDefinition: ReportDefinition<AbcReportItem, AbcExportFilters> = {
  key: 'inventory-abc',
  title: {
    en: 'ABC Classification',
    tr: 'ABC Sınıflandırması',
    fr: 'Classification ABC',
    de: 'ABC-Klassifizierung',
  },
  // Item / cost aggregates only — no subject data.
  pii: false,
  maxSyncRows: 5000,
  filenamePrefix: 'inventory-abc',
  inventoryAccess: { permission: 'inventory.report.read', requiresCost: true },
  columns: [
    { key: 'itemName', type: 'text', header: { en: 'Product', tr: 'Ürün', fr: 'Produit', de: 'Produkt' } },
    { key: 'category', type: 'text', header: { en: 'Category', tr: 'Kategori', fr: 'Catégorie', de: 'Kategorie' } },
    { key: 'abcClass', type: 'text', header: { en: 'Class', tr: 'Sınıf', fr: 'Classe', de: 'Klasse' } },
    { key: 'rank', type: 'number', header: { en: 'Rank', tr: 'Sıra', fr: 'Rang', de: 'Rang' } },
    { key: 'contributionMetric', type: 'currency', header: { en: 'Consumption Value', tr: 'Tüketim Değeri', fr: 'Valeur de consommation', de: 'Verbrauchswert' } },
    { key: 'contributionPercentage', type: 'number', header: { en: 'Share (%)', tr: 'Pay (%)', fr: 'Part (%)', de: 'Anteil (%)' } },
    { key: 'cumulativePercentage', type: 'number', header: { en: 'Cumulative (%)', tr: 'Kümülatif (%)', fr: 'Cumulé (%)', de: 'Kumuliert (%)' } },
    { key: 'usageQuantity', type: 'number', header: { en: 'Usage Quantity', tr: 'Kullanım Miktarı', fr: 'Quantité utilisée', de: 'Verbrauchsmenge' } },
    { key: 'usageEventCount', type: 'number', header: { en: 'Usage Events', tr: 'Kullanım Sayısı', fr: 'Utilisations', de: 'Verbrauchsvorgänge' } },
    { key: 'usageBasis', type: 'text', header: { en: 'Cost Basis', tr: 'Maliyet Dayanağı', fr: 'Base de coût', de: 'Kostenbasis' } },
    { key: 'currentStock', type: 'number', header: { en: 'Current Stock', tr: 'Mevcut Stok', fr: 'Stock actuel', de: 'Aktueller Bestand' } },
    { key: 'currentValue', type: 'currency', header: { en: 'Stock Value', tr: 'Stok Değeri', fr: 'Valeur du stock', de: 'Bestandswert' } },
  ],
  parseFilters: parseAbcFilters,
  async loadRows({ filters, viewer, limit }) {
    if (!viewer) throw new ReportExportError('UNAUTHORIZED_ROLE', 'Inventory viewer context missing');
    try {
      const timezone = await siteTimezoneFor(viewer.siteId);
      const { from, to } = resolveAbcAnalysisWindow(filters.from, filters.to, filters.periodDays, timezone);
      const sourceRows = await fetchAbcSourceRows({
        siteId: viewer.siteId,
        from,
        to,
        category: filters.category,
        activeOnly: filters.activeOnly,
      });
      return assembleAbcReport(sourceRows).items.slice(0, limit);
    } catch (err) {
      if (err instanceof AbcAnalysisRangeError) throw new ReportExportError('INVALID_FILTERS', err.message);
      throw err;
    }
  },
  toColumnValues(row) {
    const pct = (v: number | null) => (v === null ? null : Math.round(v * 10000) / 100);
    return {
      itemName: row.itemName,
      category: row.category,
      abcClass: row.abcClass,
      rank: row.rank,
      contributionMetric: row.contributionMetric,
      contributionPercentage: pct(row.contributionPercentage),
      cumulativePercentage: pct(row.cumulativePercentage),
      usageQuantity: row.usageQuantity,
      usageEventCount: row.usageEventCount,
      usageBasis: row.usageBasis,
      currentStock: row.currentStock,
      currentValue: row.currentValue,
    };
  },
  filterSummary(filters) {
    const summary: Record<string, string> = {};
    if (filters.from) summary.from = filters.from;
    if (filters.to) summary.to = filters.to;
    if (filters.periodDays) summary.periodDays = filters.periodDays;
    if (filters.category) summary.category = filters.category;
    if (filters.activeOnly) summary.activeOnly = 'true';
    return summary;
  },
};
