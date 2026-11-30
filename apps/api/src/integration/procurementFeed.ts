/**
 * GET /api/integration/v1/procurement — procurement projection feed (contract v1.3.0, additive).
 *
 * One linked site per call; entity = suppliers | locations | purchaseInvoices. Rows are ordered ascending by (changedAt, id) with
 * an EXCLUSIVE opaque keyset cursor (base64url JSON {"t": changedAt ISO ms, "i": id}); `overlapSeconds` re-reads a window behind
 * the cursor (at-least-once, consumers upsert by id).
 *
 *  - suppliers / locations: changedAt = updatedAt (index (siteId, updatedAt, id)).
 *  - purchaseInvoices: changedAt = GREATEST(invoice.updatedAt, max(item.updatedAt)) so ANY line change re-surfaces the invoice,
 *    whether or not the writer also bumped the invoice row. Drafts are never projected (status <> 'draft').
 *    Candidate set when a cursor is given: invoices whose own updatedAt OR any line's updatedAt is >= the lower bound (both via
 *    (siteId, updatedAt, …) indexes) — changedAt >= t holds exactly for those, so steady-state incremental polls touch only the
 *    recently changed invoices instead of every invoice of the site.
 *
 * Privacy: NO NoraStock-owned free text leaves through this feed (Supplier.notes, PurchaseInvoice.notes / documentKey /
 * cancellationReason are never selected into a row). Money fields are projected like the movement feed's unitCost: null without
 * the cost permission at the site.
 */
import { Prisma } from '@prisma/client';
import type {
  ProcurementFeedEntity,
  ProcurementInvoiceItemRow,
  ProcurementInvoiceRow,
  ProcurementLocationRow,
  ProcurementSupplierRow,
} from '@norastock/contracts';
import prisma from '../db.js';

export type ProcurementCursor = { t: Date; i: string };

export function encodeProcurementCursor(changedAt: Date | string, id: string): string {
  const t = typeof changedAt === 'string' ? changedAt : changedAt.toISOString();
  return Buffer.from(JSON.stringify({ t, i: id })).toString('base64url');
}

/** null = malformed (→ 400 INVALID_CURSOR). */
export function decodeProcurementCursor(raw: string): ProcurementCursor | null {
  if (raw.length > 500 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const { t, i } = v as { t?: unknown; i?: unknown };
    if (typeof t !== 'string' || typeof i !== 'string' || i.length === 0 || i.length > 100) return null;
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(t)) return null;
    const d = new Date(t);
    if (Number.isNaN(d.getTime())) return null;
    return { t: d, i };
  } catch {
    return null;
  }
}

const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);

export type ProcurementPage = {
  rows: Array<ProcurementSupplierRow | ProcurementLocationRow | ProcurementInvoiceRow>;
  /** cursor of the last row of the page, null when the page is empty. */
  lastCursor: string | null;
  hasMore: boolean;
};

/**
 * One page of `entity` for `siteId`. `lowerBound` is the (possibly overlap-shifted) exclusive keyset position; an overlap bound
 * carries `i: ''`, i.e. every row at or after `t`.
 */
export async function readProcurementPage(input: {
  siteId: string;
  entity: ProcurementFeedEntity;
  lowerBound: ProcurementCursor | null;
  limit: number;
  canCost: boolean;
}): Promise<ProcurementPage> {
  const { siteId, entity, lowerBound, limit, canCost } = input;
  const keyset = lowerBound
    ? { OR: [{ updatedAt: { gt: lowerBound.t } }, { updatedAt: lowerBound.t, id: { gt: lowerBound.i } }] }
    : {};

  if (entity === 'suppliers') {
    const found = await prisma.supplier.findMany({
      where: { siteId, ...keyset },
      // Explicit select: Supplier.notes (free text) is never read into this feed.
      select: {
        id: true, name: true, taxNumber: true, taxOffice: true, contactName: true, phone: true, email: true, address: true,
        paymentTermDays: true, isActive: true, createdAt: true, updatedAt: true,
      },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
    });
    const page = found.slice(0, limit);
    const rows: ProcurementSupplierRow[] = page.map((s) => ({
      id: s.id,
      name: s.name,
      taxNumber: s.taxNumber,
      taxOffice: s.taxOffice,
      contactName: s.contactName,
      phone: s.phone,
      email: s.email,
      address: s.address,
      paymentTermDays: s.paymentTermDays,
      isActive: s.isActive,
      createdAt: iso(s.createdAt),
      updatedAt: iso(s.updatedAt),
    }));
    const last = page[page.length - 1];
    return { rows, lastCursor: last ? encodeProcurementCursor(last.updatedAt, last.id) : null, hasMore: found.length > limit };
  }

  if (entity === 'locations') {
    const found = await prisma.inventoryLocation.findMany({
      where: { siteId, ...keyset },
      select: { id: true, name: true, normalizedName: true, isActive: true, isDefault: true, createdAt: true, updatedAt: true },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
    });
    const page = found.slice(0, limit);
    const rows: ProcurementLocationRow[] = page.map((l) => ({
      id: l.id,
      name: l.name,
      normalizedName: l.normalizedName,
      isActive: l.isActive,
      isDefault: l.isDefault,
      createdAt: iso(l.createdAt),
      updatedAt: iso(l.updatedAt),
    }));
    const last = page[page.length - 1];
    return { rows, lastCursor: last ? encodeProcurementCursor(last.updatedAt, last.id) : null, hasMore: found.length > limit };
  }

  // purchaseInvoices — keyset on the computed changedAt. Timestamps are TIMESTAMP(3) holding UTC: the bound is passed as an ISO
  // string and converted explicitly (never through the session time zone); changedAt is returned as an ISO-ms string.
  const bound = lowerBound ? Prisma.sql`(${lowerBound.t.toISOString()}::timestamptz AT TIME ZONE 'UTC')` : null;
  const candidateFilter = bound
    ? Prisma.sql`AND pi.id IN (
          SELECT p2.id FROM "PurchaseInvoice" p2 WHERE p2."siteId" = ${siteId} AND p2."updatedAt" >= ${bound}
          UNION
          SELECT it2."invoiceId" FROM "PurchaseInvoiceItem" it2 WHERE it2."siteId" = ${siteId} AND it2."updatedAt" >= ${bound}
        )
        AND (c."changedAt", pi.id) > (${bound}, ${lowerBound!.i})`
    : Prisma.empty;
  const keys = await prisma.$queryRaw<Array<{ id: string; changedAt: string }>>(Prisma.sql`
    SELECT pi.id, to_char(c."changedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "changedAt"
    FROM "PurchaseInvoice" pi
    CROSS JOIN LATERAL (
      SELECT GREATEST(pi."updatedAt", COALESCE(MAX(it."updatedAt"), pi."updatedAt")) AS "changedAt"
      FROM "PurchaseInvoiceItem" it
      WHERE it."siteId" = pi."siteId" AND it."invoiceId" = pi.id
    ) c
    WHERE pi."siteId" = ${siteId} AND pi.status <> 'draft'
    ${candidateFilter}
    ORDER BY c."changedAt" ASC, pi.id ASC
    LIMIT ${limit + 1}
  `);
  const pageKeys = keys.slice(0, limit);
  const details = pageKeys.length
    ? await prisma.purchaseInvoice.findMany({
        where: { id: { in: pageKeys.map((k) => k.id) }, siteId, status: { not: 'draft' } },
        // Explicit select: notes / documentKey / cancellationReason (free text) are never read into this feed.
        select: {
          id: true, supplierId: true, invoiceNo: true, invoiceDate: true, dueDate: true, subtotal: true, vatAmount: true, total: true,
          currency: true, status: true, approvedAt: true, approvedById: true, cancelledAt: true, cancelledById: true, createdById: true,
          receivingLocationId: true, createdAt: true, updatedAt: true,
          items: {
            where: { siteId },
            select: {
              id: true, inventoryItemId: true, description: true, quantity: true, unitId: true, quantityInBaseUnit: true, unitPrice: true,
              vatRate: true, lineTotal: true, batchLotNo: true, serialNo: true, serialNumbers: true, expiryDate: true, manufactureDate: true,
              createdAt: true, updatedAt: true,
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          },
        },
      })
    : [];
  const byId = new Map(details.map((d) => [d.id, d]));
  const rows: ProcurementInvoiceRow[] = [];
  for (const k of pageKeys) {
    const inv = byId.get(k.id);
    if (!inv) continue; // changed concurrently (cannot happen for approved rows; defensive) — the cursor still advances past it
    rows.push({
      id: inv.id,
      supplierId: inv.supplierId,
      invoiceNo: inv.invoiceNo,
      invoiceDate: iso(inv.invoiceDate),
      dueDate: isoOrNull(inv.dueDate),
      subtotal: canCost ? inv.subtotal : null,
      vatAmount: canCost ? inv.vatAmount : null,
      total: canCost ? inv.total : null,
      currency: inv.currency,
      status: inv.status,
      approvedAt: isoOrNull(inv.approvedAt),
      approvedById: inv.approvedById,
      cancelledAt: isoOrNull(inv.cancelledAt),
      cancelledById: inv.cancelledById,
      createdById: inv.createdById,
      receivingLocationId: inv.receivingLocationId,
      createdAt: iso(inv.createdAt),
      updatedAt: iso(inv.updatedAt),
      changedAt: k.changedAt,
      items: inv.items.map(
        (it): ProcurementInvoiceItemRow => ({
          id: it.id,
          inventoryItemId: it.inventoryItemId,
          description: it.description,
          quantity: it.quantity,
          unitId: it.unitId,
          quantityInBaseUnit: it.quantityInBaseUnit,
          unitPrice: canCost ? it.unitPrice : null,
          vatRate: it.vatRate,
          lineTotal: canCost ? it.lineTotal : null,
          batchLotNo: it.batchLotNo,
          serialNo: it.serialNo,
          serialNumbers: it.serialNumbers,
          expiryDate: isoOrNull(it.expiryDate),
          manufactureDate: isoOrNull(it.manufactureDate),
          createdAt: iso(it.createdAt),
          updatedAt: iso(it.updatedAt),
        }),
      ),
    });
  }
  const lastKey = pageKeys[pageKeys.length - 1];
  return { rows, lastCursor: lastKey ? encodeProcurementCursor(lastKey.changedAt, lastKey.id) : null, hasMore: keys.length > limit };
}
