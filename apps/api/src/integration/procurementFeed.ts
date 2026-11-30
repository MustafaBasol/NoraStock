/**
 * GET /api/integration/v1/procurement — procurement / stock master-data projection feed (contract v1.3.0, additive).
 *
 * One linked site per call; entity = suppliers | locations | purchaseInvoices | units | countSessions | custodyRecords. Rows are
 * ordered ascending by (changedAt, id) with an EXCLUSIVE opaque keyset cursor (base64url JSON {"t": changedAt ISO ms, "i": id});
 * `overlapSeconds` re-reads a window behind the cursor (at-least-once, consumers upsert by id).
 *
 *  - suppliers / locations / units / custodyRecords: changedAt = updatedAt (index (siteId, updatedAt, id)).
 *  - purchaseInvoices / countSessions: changedAt = GREATEST(header.updatedAt, max(line.updatedAt)) so ANY line change re-surfaces
 *    the header, whether or not the writer also bumped the header row. Invoices: status <> 'draft'; count sessions: status =
 *    'approved' only. Candidate set when a cursor is given: headers whose own updatedAt OR any line's updatedAt is >= the lower
 *    bound (both via (siteId, updatedAt, …) indexes) — changedAt >= t holds exactly for those, so steady-state incremental polls
 *    touch only the recently changed headers instead of every header of the site.
 *
 * Privacy: NO NoraStock-owned free text leaves through this feed — every query has an explicit select; Supplier.notes,
 * PurchaseInvoice.notes / documentKey / cancellationReason, InventoryCountSession.notes / reconciliationReason and
 * InventoryCountLine.note are never read. Money fields (invoices only) are projected like the movement feed's unitCost: null
 * without the cost permission at the site.
 */
import { Prisma } from '@prisma/client';
import type {
  ProcurementCountLineRow,
  ProcurementCountSessionRow,
  ProcurementCustodyRecordRow,
  ProcurementFeedEntity,
  ProcurementFeedRow,
  ProcurementInvoiceItemRow,
  ProcurementInvoiceRow,
  ProcurementUnitRow,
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
  rows: ProcurementFeedRow[];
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
    const rows: ProcurementFeedRow<'suppliers'>[] = page.map((s) => ({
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
    const rows: ProcurementFeedRow<'locations'>[] = page.map((l) => ({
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

  if (entity === 'units') {
    const found = await prisma.inventoryUnit.findMany({
      where: { siteId, ...keyset },
      select: { id: true, name: true, abbreviation: true, isActive: true, allowsFractionalQuantity: true, createdAt: true, updatedAt: true },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
    });
    const page = found.slice(0, limit);
    const rows: ProcurementUnitRow[] = page.map((u) => ({
      id: u.id,
      name: u.name,
      abbreviation: u.abbreviation,
      isActive: u.isActive,
      allowsFractionalQuantity: u.allowsFractionalQuantity,
      createdAt: iso(u.createdAt),
      updatedAt: iso(u.updatedAt),
    }));
    const last = page[page.length - 1];
    return { rows, lastCursor: last ? encodeProcurementCursor(last.updatedAt, last.id) : null, hasMore: found.length > limit };
  }

  if (entity === 'custodyRecords') {
    // Active AND inactive records: deactivation (consumed / lost / returned) must reach the projection too.
    const found = await prisma.inventoryCustodyRecord.findMany({
      where: { siteId, ...keyset },
      select: {
        id: true, itemId: true, batchId: true, qrCode: true, location: true, physicalLocationId: true, custodianUserId: true, quantity: true,
        isActive: true, pendingAcceptanceForUserId: true, lastEventAt: true, createdAt: true, updatedAt: true,
      },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
    });
    const page = found.slice(0, limit);
    const rows: ProcurementCustodyRecordRow[] = page.map((c) => ({
      id: c.id,
      itemId: c.itemId,
      batchId: c.batchId,
      qrCode: c.qrCode,
      location: c.location,
      physicalLocationId: c.physicalLocationId,
      custodianUserId: c.custodianUserId,
      quantity: c.quantity,
      isActive: c.isActive,
      pendingAcceptanceForUserId: c.pendingAcceptanceForUserId,
      lastEventAt: iso(c.lastEventAt),
      createdAt: iso(c.createdAt),
      updatedAt: iso(c.updatedAt),
    }));
    const last = page[page.length - 1];
    return { rows, lastCursor: last ? encodeProcurementCursor(last.updatedAt, last.id) : null, hasMore: found.length > limit };
  }

  if (entity === 'countSessions') {
    // Only APPROVED sessions: approval is terminal and is the only state that writes adjustment movements (the lines'
    // adjustmentTransactionId), which is all NoraMedi's vem_stok_hareket reads; open / submitted sessions are still mutable and a
    // cancelled one (cancel is only possible from open / submitted) never produced a movement.
    const found = await headerKeysPage({ siteId, lowerBound, limit, header: 'InventoryCountSession', line: 'InventoryCountLine', fk: 'sessionId', status: Prisma.sql`h.status = 'approved'` });
    const keys = found.slice(0, limit);
    const details = keys.length
      ? await prisma.inventoryCountSession.findMany({
          where: { id: { in: keys.map((k) => k.id) }, siteId, status: 'approved' },
          // Explicit select: notes / reconciliationReason (session) and note (line) — free text — are never read into this feed.
          select: {
            id: true, status: true, scopeType: true, locationId: true, category: true, startedById: true, submittedAt: true, approvedAt: true,
            approvedById: true, createdAt: true, updatedAt: true,
            lines: {
              where: { siteId },
              select: { id: true, itemId: true, batchId: true, expectedQuantity: true, countedQuantity: true, adjustmentTransactionId: true, createdAt: true, updatedAt: true },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            },
          },
        })
      : [];
    const byId = new Map(details.map((d) => [d.id, d]));
    const rows: ProcurementCountSessionRow[] = [];
    for (const k of keys) {
      const s = byId.get(k.id);
      if (!s) continue;
      rows.push({
        id: s.id,
        status: s.status,
        scopeType: s.scopeType,
        locationId: s.locationId,
        category: s.category,
        startedById: s.startedById,
        submittedAt: isoOrNull(s.submittedAt),
        approvedAt: isoOrNull(s.approvedAt),
        approvedById: s.approvedById,
        createdAt: iso(s.createdAt),
        updatedAt: iso(s.updatedAt),
        changedAt: k.changedAt,
        lines: s.lines.map(
          (l): ProcurementCountLineRow => ({
            id: l.id,
            itemId: l.itemId,
            batchId: l.batchId,
            expectedQuantity: l.expectedQuantity,
            countedQuantity: l.countedQuantity,
            adjustmentTransactionId: l.adjustmentTransactionId,
            createdAt: iso(l.createdAt),
            updatedAt: iso(l.updatedAt),
          }),
        ),
      });
    }
    const lastKey = keys[keys.length - 1];
    return { rows, lastCursor: lastKey ? encodeProcurementCursor(lastKey.changedAt, lastKey.id) : null, hasMore: found.length > limit };
  }

  // purchaseInvoices — drafts are never projected.
  const keys = await headerKeysPage({ siteId, lowerBound, limit, header: 'PurchaseInvoice', line: 'PurchaseInvoiceItem', fk: 'invoiceId', status: Prisma.sql`h.status <> 'draft'` });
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

/**
 * Keyset page of header rows (invoice / count session) ordered by changedAt = GREATEST(header.updatedAt, max(line.updatedAt)), id.
 * Timestamps are TIMESTAMP(3) holding UTC: the bound is passed as an ISO string and converted explicitly (never through the session
 * time zone); changedAt is returned as an ISO-ms string. With a bound, the candidate set is the headers whose own updatedAt OR any
 * line's updatedAt is >= the bound (changedAt >= bound holds exactly for those), both served by (siteId, updatedAt, …) indexes.
 * `header` / `line` / `fk` are compile-time constants (never request input).
 */
async function headerKeysPage(spec: {
  siteId: string;
  lowerBound: ProcurementCursor | null;
  limit: number;
  header: 'PurchaseInvoice' | 'InventoryCountSession';
  line: 'PurchaseInvoiceItem' | 'InventoryCountLine';
  fk: 'invoiceId' | 'sessionId';
  status: Prisma.Sql;
}): Promise<Array<{ id: string; changedAt: string }>> {
  const { siteId, lowerBound, limit } = spec;
  const H = Prisma.raw(`"${spec.header}"`);
  const L = Prisma.raw(`"${spec.line}"`);
  const FK = Prisma.raw(`"${spec.fk}"`);
  const bound = lowerBound ? Prisma.sql`(${lowerBound.t.toISOString()}::timestamptz AT TIME ZONE 'UTC')` : null;
  const candidateFilter = bound
    ? Prisma.sql`AND h.id IN (
          SELECT h2.id FROM ${H} h2 WHERE h2."siteId" = ${siteId} AND h2."updatedAt" >= ${bound}
          UNION
          SELECT l2.${FK} FROM ${L} l2 WHERE l2."siteId" = ${siteId} AND l2."updatedAt" >= ${bound}
        )
        AND (c."changedAt", h.id) > (${bound}, ${lowerBound!.i})`
    : Prisma.empty;
  return prisma.$queryRaw<Array<{ id: string; changedAt: string }>>(Prisma.sql`
    SELECT h.id, to_char(c."changedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "changedAt"
    FROM ${H} h
    CROSS JOIN LATERAL (
      SELECT GREATEST(h."updatedAt", COALESCE(MAX(l."updatedAt"), h."updatedAt")) AS "changedAt"
      FROM ${L} l
      WHERE l."siteId" = h."siteId" AND l.${FK} = h.id
    ) c
    WHERE h."siteId" = ${siteId} AND ${spec.status}
    ${candidateFilter}
    ORDER BY c."changedAt" ASC, h.id ASC
    LIMIT ${limit + 1}
  `);
}
