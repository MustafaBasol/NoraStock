/**
 * Tenant data export (data portability): one JSON document with every row the
 * organization owns. Streamed table by table in id-ordered pages so memory
 * stays bounded. Excludes credentials (password/token/key hashes). Opaque
 * external references on custody events (`subjectRef`, visit/group/ref ids)
 * (and movement/reservation external refs) are excluded unless `?includeExternalRefs=true` AND the caller is OWNER.
 */
import { Router, type Response } from 'express';
import prisma from '../db.js';
import type { AuthRequest } from '../auth/types.js';
import { auditFromRequest, writeAuditLog } from '../audit/auditLog.js';
import { forbidden } from '../http/errors.js';
import { queryString } from '../http/validate.js';
import { loadErasedSubjectHashes, redactSubjectRef } from '../integration/subjectErasure.js';
import { ADMIN_ROLES, requireNativeSession, requireOrgAccess } from './common.js';

const router = Router();
const PAGE = 500;

type Page = (afterId: string | undefined) => Promise<Array<Record<string, unknown> & { id: string }>>;

function pager<T extends { id: string }>(find: (args: { cursor?: { id: string }; skip?: number; take: number; orderBy: { id: 'asc' } }) => Promise<T[]>): Page {
  return (afterId) =>
    find({ ...(afterId ? { cursor: { id: afterId }, skip: 1 } : {}), take: PAGE, orderBy: { id: 'asc' } }) as Promise<Array<Record<string, unknown> & { id: string }>>;
}

async function write(res: Response, chunk: string): Promise<void> {
  if (!res.write(chunk)) await new Promise<void>((resolve) => res.once('drain', () => resolve()));
}

async function writeArray(res: Response, name: string, page: Page, map?: (row: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
  await write(res, `,${JSON.stringify(name)}:[`);
  let first = true;
  let after: string | undefined;
  for (;;) {
    const rows = await page(after);
    if (rows.length === 0) break;
    for (const row of rows) {
      await write(res, (first ? '' : ',') + JSON.stringify(map ? map(row) : row));
      first = false;
    }
    after = rows[rows.length - 1]!.id;
    if (rows.length < PAGE) break;
  }
  await write(res, ']');
}

/** Opaque clinical/external references (and idempotency keys, which embed them) — removed unless OWNER + includeExternalRefs=true. */
const EXTERNAL_REF_FIELDS = [
  'subjectRef',
  'externalRefType',
  'externalRefId',
  'externalGroupRef',
  'externalServiceRef',
  'externalVisitRef',
  'idempotencyKey',
] as const;

/** Extra fields that carry (or echo) an external reference on rows WRITTEN BY AN INTEGRATION (`externalSource` set). */
const INTEGRATION_ROW_REF_FIELDS = ['referenceType', 'referenceId', 'externalActorRef', 'externalSource'] as const;

function stripExternalRefs(row: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...row };
  // M2: an integration-written ledger row mirrors its external context into the native reference columns, the originating
  // human's opaque ref and free text (`notes`); all of that is gated exactly like the dedicated external* columns. Native rows
  // keep their (non-external) reference columns and notes.
  if (copy.externalSource != null) {
    for (const f of INTEGRATION_ROW_REF_FIELDS) delete copy[f];
    if ('notes' in copy) copy.notes = null;
  }
  for (const f of EXTERNAL_REF_FIELDS) delete copy[f];
  return copy;
}

/** Audit metadata keys that attribute a write to an integration service / the human it acted for (opaque external ref). */
const AUDIT_ATTRIBUTION_KEYS = ['onBehalfOf', 'service', 'refType'] as const;

export function stripAuditAttribution(row: Record<string, unknown>): Record<string, unknown> {
  const meta = row.metadata;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return row;
  const copy = { ...(meta as Record<string, unknown>) };
  for (const k of AUDIT_ATTRIBUTION_KEYS) delete copy[k];
  return { ...row, metadata: copy };
}

router.get('/organizations/:id/export', async (req: AuthRequest, res) => {
  requireNativeSession(req);
  const ctx = await requireOrgAccess(req, ADMIN_ROLES);
  const includeRefs = queryString(req.query.includeExternalRefs) === 'true';
  if (includeRefs && ctx.role !== 'OWNER') throw forbidden('OWNER_REQUIRED', 'Only an OWNER can export external references');

  const organizationId = ctx.organizationId;
  // Erased subjects are redacted in every export, even for an OWNER with includeExternalRefs.
  const erased = await loadErasedSubjectHashes(organizationId);
  const org = await prisma.organization.findUniqueOrThrow({ where: { id: organizationId } });
  const siteIds = (await prisma.site.findMany({ where: { organizationId }, select: { id: true } })).map((s) => s.id);
  const bySite = { siteId: { in: siteIds } };

  await writeAuditLog({
    ...auditFromRequest(req),
    organizationId,
    action: 'organization.exported',
    entityType: 'Organization',
    entityId: organizationId,
    metadata: { includeExternalRefs: includeRefs },
  });

  res.status(200);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="norastock-export-${org.slug}.json"`);
  res.setHeader('Cache-Control', 'no-store');
  try {
    await write(
      res,
      `{"format":"norastock-export","version":1,"exportedAt":${JSON.stringify(new Date().toISOString())},"includesExternalRefs":${includeRefs},` +
        `"organization":${JSON.stringify({
          id: org.id, name: org.name, slug: org.slug, status: org.status, industry: org.industry, defaultLocale: org.defaultLocale,
          currency: org.currency, timezone: org.timezone, settings: org.settings, createdAt: org.createdAt,
        })}`,
    );
    await writeArray(res, 'sites', pager((a) => prisma.site.findMany({ where: { organizationId }, ...a })));
    await writeArray(
      res,
      'members',
      pager((a) =>
        prisma.membership.findMany({
          where: { organizationId },
          include: { user: { select: { email: true, name: true, locale: true, lastLoginAt: true } }, siteAccess: { select: { siteId: true, role: true } } },
          ...a,
        }),
      ),
    );
    await writeArray(res, 'units', pager((a) => prisma.inventoryUnit.findMany({ where: bySite, ...a })));
    await writeArray(res, 'locations', pager((a) => prisma.inventoryLocation.findMany({ where: bySite, ...a })));
    await writeArray(res, 'suppliers', pager((a) => prisma.supplier.findMany({ where: bySite, ...a })));
    await writeArray(res, 'items', pager((a) => prisma.inventoryItem.findMany({ where: { organizationId }, ...a })));
    await writeArray(res, 'batches', pager((a) => prisma.inventoryBatch.findMany({ where: bySite, ...a })));
    await writeArray(res, 'movements', pager((a) => prisma.inventoryTransaction.findMany({ where: bySite, ...a })), includeRefs ? undefined : stripExternalRefs);
    await writeArray(res, 'custodyRecords', pager((a) => prisma.inventoryCustodyRecord.findMany({ where: bySite, ...a })));
    await writeArray(
      res,
      'custodyEvents',
      pager((a) => prisma.inventoryCustodyEvent.findMany({ where: bySite, ...a })),
      (row) => {
        const copy = includeRefs ? { ...row } : stripExternalRefs(row);
        if ('subjectRef' in copy) {
          const kept = redactSubjectRef(copy.subjectRef as string | null, erased);
          // An erased subject's event also loses its visit/group/ref ids: they re-identify the subject.
          if (copy.subjectRef && kept === null) for (const f of EXTERNAL_REF_FIELDS) if (f in copy) copy[f] = null;
          copy.subjectRef = kept;
        }
        return copy;
      },
    );
    await writeArray(res, 'supplierTransactions', pager((a) => prisma.supplierTransaction.findMany({ where: bySite, ...a })));
    await writeArray(res, 'purchaseInvoices', pager((a) => prisma.purchaseInvoice.findMany({ where: bySite, include: { items: true }, ...a })));
    await writeArray(res, 'countSessions', pager((a) => prisma.inventoryCountSession.findMany({ where: bySite, include: { lines: true }, ...a })));
    await writeArray(res, 'kits', pager((a) => prisma.consumptionKit.findMany({ where: bySite, include: { lines: true }, ...a })));
    await writeArray(res, 'reservations', pager((a) => prisma.stockReservation.findMany({ where: bySite, ...a })), includeRefs ? undefined : stripExternalRefs);
    await writeArray(res, 'auditLog', pager((a) => prisma.auditLog.findMany({ where: { organizationId }, ...a })), includeRefs ? undefined : stripAuditAttribution);
    await write(res, '}');
    res.end();
  } catch (err) {
    // Headers are already sent: abort the stream so the client sees a truncated (invalid) document.
    res.destroy(err as Error);
  }
});

export default router;
