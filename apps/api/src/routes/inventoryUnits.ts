// Ported from NoraMedi server/src/routes/inventoryUnits.ts @35fe2b53 — clinic→site (server-resolved), inline effective-role audiences → requireInventoryPermission(...) + the same role audiences, logActivity → audit.
import express, { type Response } from 'express';
import prisma from '../db.js';
import type { AuthRequest } from '../auth/types.js';
import { requireInventoryPermission, inventoryContext } from '../middleware/inventoryAuth.js';
import type { StockRole } from '../permissions/roles.js';
import { getParam } from '../utils/helpers.js';
import { writeAuditLogInTx, auditFromRequest } from '../audit/auditLog.js';
import { safeErrorFields } from '../utils/safeError.js';
import { logger } from '../logger.js';

const router = express.Router();

// Unit-of-measure catalogue (US-05.2). Audiences are UNCHANGED from NoraMedi
// (EPIC-05-PROD-REMEDIATION-BATCH-001 Finding 7): reading the catalogue is
// needed by whoever configures or records against units; managing it follows
// `inventory.product.manage`. WAREHOUSE_STAFF and ASSISTANT hold no permission
// that depends on this read and stay denied; VIEWER (NoraStock-only, read-only)
// may read the catalogue to render quantities. No cost/subject data lives on
// InventoryUnit, so reading carries no KVKK/cost-leakage risk.
//
// The route guard supplies the (site, role) resolution and the permission
// floor (`inventory.read` to read, `inventory.product.manage` to write); the
// audience sets below keep the exact NoraMedi role audiences on top of it and
// fail closed.
const READ_ROLES: ReadonlySet<StockRole> = new Set<StockRole>([
  'OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'FINANCE', 'PRACTITIONER', 'FRONT_DESK', 'WAREHOUSE_MANAGER', 'VIEWER',
]);
const MANAGE_ROLES: ReadonlySet<StockRole> = new Set<StockRole>(['OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'WAREHOUSE_MANAGER']);

const PERMISSION_DENIED = { error: 'Forbidden: Insufficient inventory permissions', code: 'INVENTORY_PERMISSION_DENIED' } as const;

function normalizedName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

// ── GET /inventory-units ─────────────────────────────────────────────────────
router.get('/inventory-units', requireInventoryPermission('inventory.read'), async (req: AuthRequest, res: Response) => {
  const { includeInactive } = req.query;
  const { siteId, role } = inventoryContext(req);
  if (!READ_ROLES.has(role)) return res.status(403).json(PERMISSION_DENIED);

  try {
    const where: { siteId: string; isActive?: boolean } = { siteId };
    if (includeInactive !== 'true') where.isActive = true;

    const units = await prisma.inventoryUnit.findMany({
      where,
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
    });

    return res.json(units);
  } catch (err) {
    logger.error(safeErrorFields(err), 'Inventory unit list error');
    return res.status(500).json({ error: 'Failed to fetch inventory units' });
  }
});

// ── POST /inventory-units ────────────────────────────────────────────────────
router.post('/inventory-units', requireInventoryPermission('inventory.product.manage'), async (req: AuthRequest, res: Response) => {
  const { organizationId, siteId, role } = inventoryContext(req);
  const body = (req.body ?? {}) as Record<string, any>;

  // Body and query selectors are cross-validated (the guard authorized one).
  const bodySiteId = body.siteId != null ? String(body.siteId) : undefined;
  const querySiteId = req.query.siteId != null ? String(req.query.siteId) : undefined;
  if (bodySiteId !== undefined && querySiteId !== undefined && bodySiteId !== querySiteId) {
    return res.status(400).json({ error: 'siteId in body and query must match', code: 'INVENTORY_UNIT_SITE_MISMATCH' });
  }

  // Role gate first, then body validation — a denied caller learns nothing about it.
  if (!MANAGE_ROLES.has(role)) return res.status(403).json(PERMISSION_DENIED);

  const name = normalizedName(body.name);
  const abbreviation = normalizedName(body.abbreviation);
  if (!name || !abbreviation) {
    return res.status(400).json({ error: 'name and abbreviation are required', code: 'INVENTORY_UNIT_FIELDS_REQUIRED' });
  }

  // EPIC-05-LOT-MOVEMENT-UX-001-R2 (Finding 3) — optional; omitting it keeps the
  // schema default (true — fractional allowed).
  const allowsFractionalQuantity = body.allowsFractionalQuantity != null ? Boolean(body.allowsFractionalQuantity) : undefined;

  try {
    const unit = await prisma.$transaction(async (tx) => {
      const created = await tx.inventoryUnit.create({
        data: { siteId, name, abbreviation, ...(allowsFractionalQuantity !== undefined && { allowsFractionalQuantity }) },
      });
      await writeAuditLogInTx(tx, {
        ...auditFromRequest(req),
        organizationId,
        siteId,
        action: 'inventory_unit_created',
        entityType: 'inventory_unit',
        entityId: created.id,
        metadata: { unitId: created.id, name: created.name, actorRole: role },
      });
      return created;
    });

    return res.status(201).json(unit);
  } catch (err: any) {
    if (err?.code === 'P2002') {
      return res.status(409).json({ error: 'An inventory unit with this name or abbreviation already exists in this site', code: 'INVENTORY_UNIT_DUPLICATE' });
    }
    logger.error(safeErrorFields(err), 'Inventory unit create error');
    return res.status(500).json({ error: 'Failed to create inventory unit' });
  }
});

// ── PUT /inventory-units/:id ─────────────────────────────────────────────────
router.put('/inventory-units/:id', requireInventoryPermission('inventory.product.manage'), async (req: AuthRequest, res: Response) => {
  const id = getParam(req, 'id');
  const { organizationId, siteId, role } = inventoryContext(req);
  const { name, abbreviation, isActive, allowsFractionalQuantity } = (req.body ?? {}) as Record<string, any>;

  try {
    // A unit outside the caller's resolved site stays a 404 so its existence is never disclosed.
    const existing = await prisma.inventoryUnit.findFirst({
      where: { id, siteId },
      select: { id: true, siteId: true },
    });
    if (!existing) return res.status(404).json({ error: 'Inventory unit not found', code: 'INVENTORY_UNIT_NOT_FOUND' });

    // Audience gate for the site that OWNS the unit — before any body validation or mutation.
    if (!MANAGE_ROLES.has(role)) return res.status(403).json(PERMISSION_DENIED);

    if (name !== undefined && !normalizedName(name)) {
      return res.status(400).json({ error: 'name cannot be empty', code: 'INVENTORY_UNIT_FIELDS_REQUIRED' });
    }
    if (abbreviation !== undefined && !normalizedName(abbreviation)) {
      return res.status(400).json({ error: 'abbreviation cannot be empty', code: 'INVENTORY_UNIT_FIELDS_REQUIRED' });
    }

    const updated = await prisma.$transaction(async (tx) => {
      const row = await tx.inventoryUnit.update({
        where: { id },
        data: {
          ...(name !== undefined && { name: normalizedName(name)! }),
          ...(abbreviation !== undefined && { abbreviation: normalizedName(abbreviation)! }),
          ...(isActive !== undefined && { isActive: Boolean(isActive) }),
          ...(allowsFractionalQuantity !== undefined && { allowsFractionalQuantity: Boolean(allowsFractionalQuantity) }),
        },
      });
      await writeAuditLogInTx(tx, {
        ...auditFromRequest(req),
        organizationId,
        siteId,
        action: isActive === false ? 'inventory_unit_deactivated' : 'inventory_unit_updated',
        entityType: 'inventory_unit',
        entityId: id,
        metadata: { unitId: id, name: row.name, actorRole: role },
      });
      return row;
    });

    return res.json(updated);
  } catch (err: any) {
    if (err?.code === 'P2002') {
      return res.status(409).json({ error: 'An inventory unit with this name or abbreviation already exists in this site', code: 'INVENTORY_UNIT_DUPLICATE' });
    }
    logger.error(safeErrorFields(err), 'Inventory unit update error');
    return res.status(500).json({ error: 'Failed to update inventory unit' });
  }
});

export default router;
