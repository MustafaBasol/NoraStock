/**
 * registry.ts — central report-export registry (NoraStock: inventory reports only).
 *
 * Server-owned, allow-listed map of `reportKey -> ReportDefinition`. Adding a new exportable report
 * means adding one entry here — never accepting a client-provided data source, column selector, or query.
 * NoraMedi's revenue / service-costing definitions stay in NoraMedi; the transaction-history definition is
 * owned by workstream A (services/inventory/transactionHistoryExport.ts) and can be registered here later.
 */
import { inventoryAbcDefinition, inventoryConsumptionDefinition } from './inventoryDefinitions.js';
import type { ReportDefinition } from './types.js';

// A Map (not a plain object) so a client-supplied key like "__proto__" or "constructor" can never resolve
// to Object.prototype/a built-in instead of undefined — the allow-list lookup must fail closed.
const REPORT_DEFINITIONS_MAP = new Map<string, ReportDefinition<any, any>>([
  [inventoryConsumptionDefinition.key, inventoryConsumptionDefinition],
  [inventoryAbcDefinition.key, inventoryAbcDefinition],
]);

export const REPORT_DEFINITIONS: Record<string, ReportDefinition<any, any>> = Object.fromEntries(REPORT_DEFINITIONS_MAP);

export function getReportDefinition(reportKey: string): ReportDefinition<any, any> | undefined {
  return REPORT_DEFINITIONS_MAP.get(reportKey);
}
