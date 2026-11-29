/**
 * KVKK free-text ownership read (NoraStock-only; no NoraMedi counterpart).
 *
 * POST /api/v1/inventory/free-text-ownership { ids } -> { owned: [{ id, field }] }
 *
 * Tells NoraMedi's BFF which free-text fields of the given rows were written in NoraStock after insert (recorded by the
 * DB trigger of migration 20261211100000_free_text_ownership), so its overlay never refills them from NoraMedi's
 * retained pre-migration copy. Returns NO text content.
 *
 * Scope: the same guard as GET /inventory (requireInventoryPermission('inventory.read'): site selector -> membership /
 * SiteAccess / API key re-derived in tenancy/context.ts, federation block, `inventory` entitlement), with the read-only
 * variant so a suspended organization / inactive site stays readable like the GET routes. Only markers whose siteId
 * equals the RESOLVED site are returned: ids of another site or tenant, unknown ids and never-written fields are absent
 * alike (no existence oracle). It deliberately does not narrow per table (procurement / count permissions): returning a
 * marker only ever stops an overlay, and under-reporting would let stale text resurface.
 */
import express, { type Response } from 'express';
import { FreeTextOwnershipRequest, type FreeTextOwnershipResponse } from '@norastock/contracts';
import prisma from '../db.js';
import type { AuthRequest } from '../auth/types.js';
import { inventoryContext, requireInventoryReadPermission } from '../middleware/inventoryAuth.js';
import { parse } from '../http/validate.js';

const router = express.Router();

router.post('/inventory/free-text-ownership', requireInventoryReadPermission('inventory.read'), async (req: AuthRequest, res: Response) => {
  const { siteId } = inventoryContext(req);
  const { ids } = parse(FreeTextOwnershipRequest, req.body);
  const rows = await prisma.freeTextOwnership.findMany({
    where: { siteId, rowId: { in: ids } },
    select: { rowId: true, column: true },
    orderBy: [{ rowId: 'asc' }, { column: 'asc' }],
  });
  const seen = new Set<string>();
  const owned: FreeTextOwnershipResponse['owned'] = [];
  for (const r of rows) {
    const key = `${r.rowId}\u0000${r.column}`;
    if (seen.has(key)) continue;
    seen.add(key);
    owned.push({ id: r.rowId, field: r.column });
  }
  const body: FreeTextOwnershipResponse = { owned };
  res.json(body);
});

export default router;
