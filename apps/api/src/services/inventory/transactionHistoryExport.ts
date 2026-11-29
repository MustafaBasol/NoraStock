// Ported from NoraMedi server/src/services/inventory/transactionHistoryExport.ts @35fe2b53 — clinic→site scope, treatmentCaseTitle→externalGroupRef, performedBy.name, local siteTimezone().
/**
 * transactionHistoryExport.ts — EPIC-05-UX-CONV-001H. The inventory-domain
 * read behind the `inventory-transaction-history` report export.
 *
 * It answers with the SAME rows `GET /api/inventory/transactions` would return
 * for the same filters/sort/site scope — the filter fragment
 * (buildTransactionHistoryWhere), the sort whitelist + id tiebreaker
 * (TX_HISTORY_SORTS / resolveSort) and the per-site permission decision
 * (per-site access resolution) are the screen's own — but it is a bounded,
 * un-paged read and it returns only a SAFE PROJECTION:
 *
 *  - rows of a site the caller's effective role may not read are never
 *    queried (the scope is `siteId IN permittedSiteIds`);
 *  - subject-linked fields (external group ref) and free-text notes are
 *    dropped, per row, unless the effective role IN THAT ROW'S SITE passes
 *    mayViewSubjectLinkage — the same rule the screen applies to
 *    externalGroupRef; notes are held to it too because free text can carry a
 *    patient's identity (the screen shows notes to every reader; the export is
 *    deliberately narrower);
 *  - no id (row, item, user, site) and no cost leaves this
 *    module — the Prisma `select` never reads unitCost.
 *
 * Generic report-export code never touches subject data; it
 * consumes this module's projection.
 */

import prisma from '../../db.js';
import { Prisma } from '@prisma/client';
import { mayViewSubjectLinkage } from '../../permissions/inventoryPermissions.js';
import { resolveSort } from './listQuery.js';
import type { StockRole as CanonicalRole } from '../../permissions/roles.js';
import {
  buildTransactionHistoryWhere,
  TX_HISTORY_SORTS,
  TX_HISTORY_DEFAULT_ORDER_BY,
  TX_HISTORY_TIEBREAKER,
} from './transactionHistoryQuery.js';

/**
 * Site timezone: `Site.timezone ?? Organization.timezone` (NoraMedi's
 * clinicTimezone(clinicId) from consumptionCostReport.ts is workstream C's file
 * and is Clinic-specific, so NoraStock resolves it here).
 */
export async function siteTimezone(siteId: string): Promise<string> {
  const site = await prisma.site.findUnique({ where: { id: siteId }, select: { timezone: true, organization: { select: { timezone: true } } } });
  return site?.timezone ?? site?.organization.timezone ?? 'UTC';
}

/** The query keys the screen sends that shape the result set (paging keys are deliberately absent). */
export const TX_HISTORY_EXPORT_QUERY_KEYS = [
  'from',
  'to',
  'type',
  'reason',
  'itemId',
  'performedById',
  'search',
  'sort',
  'order',
] as const;

export type TransactionHistoryExportQuery = Partial<Record<(typeof TX_HISTORY_EXPORT_QUERY_KEYS)[number], string>>;

export interface TransactionHistoryExportRow {
  /** Row timestamp rendered in the ROW'S site timezone, `YYYY-MM-DD HH:mm`. */
  occurredAt: string;
  /** Name of the row's site - always one of the caller's permitted sites. */
  siteName: string;
  itemName: string;
  type: string;
  reason: string | null;
  quantity: number;
  unit: string | null;
  performedBy: string;
  /** null when the row's site role may not view subject linkage, or the row has none. */
  externalGroupRef: string | null;
  /** null when the row's site role may not view subject linkage. */
  notes: string | null;
}

function formatInTimeZone(date: Date, timeZone: string): string {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
  } catch {
    return formatInTimeZone(date, 'UTC');
  }
  const p = (type: string) => parts.find((x) => x.type === type)?.value ?? '';
  return `${p('year')}-${p('month')}-${p('day')} ${p('hour')}:${p('minute')}`;
}

/**
 * Loads at most `limit` rows for `access.permittedSiteIds`. The caller passes
 * `maxSyncRows + 1` so an oversize result is detectable without being loaded.
 * Throws TransactionHistoryFilterError for a malformed filter.
 */
export async function fetchTransactionHistoryExportRows(params: {
  query: TransactionHistoryExportQuery;
  access: { permittedSiteIds: string[]; roleBySite: ReadonlyMap<string, CanonicalRole | null> };
  limit: number;
}): Promise<TransactionHistoryExportRow[]> {
  const { query, access, limit } = params;
  const { permittedSiteIds, roleBySite } = access;
  if (permittedSiteIds.length === 0) return [];

  const timezoneBySite = new Map<string, string>();
  for (const siteId of permittedSiteIds) timezoneBySite.set(siteId, await siteTimezone(siteId));

  // Same rule as the screen: calendar-day filters are site-local for a single
  // site, UTC for a multi-site view.
  const filterTimeZone = permittedSiteIds.length === 1 ? timezoneBySite.get(permittedSiteIds[0])! : 'UTC';
  const filterWhere = buildTransactionHistoryWhere(query as Record<string, unknown>, filterTimeZone);
  const where: Prisma.InventoryTransactionWhereInput = {
    AND: [{ siteId: { in: permittedSiteIds } }, filterWhere as Prisma.InventoryTransactionWhereInput],
  };

  const { orderBy } = resolveSort<Prisma.InventoryTransactionOrderByWithRelationInput>({
    sort: query.sort,
    order: query.order,
    specs: TX_HISTORY_SORTS as ReadonlyArray<never>,
    defaultOrderBy: TX_HISTORY_DEFAULT_ORDER_BY as Prisma.InventoryTransactionOrderByWithRelationInput[],
    tiebreaker: TX_HISTORY_TIEBREAKER as Prisma.InventoryTransactionOrderByWithRelationInput,
  });

  // Names of PERMITTED sites only - an inaccessible site's name is never read.
  const siteNames = new Map<string, string>();
  const sites = await prisma.site.findMany({
    where: { id: { in: permittedSiteIds } },
    select: { id: true, name: true },
  });
  for (const c of sites) siteNames.set(c.id, c.name);

  const rows = await prisma.inventoryTransaction.findMany({
    where,
    select: {
      siteId: true,
      createdAt: true,
      type: true,
      reason: true,
      quantity: true,
      notes: true,
      item: { select: { name: true } },
      unit: { select: { abbreviation: true } },
      performedBy: { select: { name: true } },
      externalGroupRef: true,
    },
    orderBy,
    take: limit,
  });

  return rows.map((t) => {
    const role = roleBySite.get(t.siteId);
    const linkageAllowed = role != null && mayViewSubjectLinkage(role);
    return {
      occurredAt: formatInTimeZone(t.createdAt, timezoneBySite.get(t.siteId) ?? 'UTC'),
      siteName: siteNames.get(t.siteId) ?? '',
      itemName: t.item?.name ?? '',
      type: t.type,
      reason: t.reason ?? null,
      quantity: t.quantity,
      unit: t.unit?.abbreviation ?? null,
      performedBy: t.performedBy?.name ?? '',
      externalGroupRef: linkageAllowed ? (t.externalGroupRef ?? null) : null,
      notes: linkageAllowed ? (t.notes ?? null) : null,
    };
  });
}
