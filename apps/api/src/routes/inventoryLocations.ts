// Ported from NoraMedi server/src/routes/inventoryLocations.ts @35fe2b53 — logActivity → AuditLog rows (inventory_location_*).
/**
 * inventoryLocations.ts — EPIC-05-INV-WAREHOUSE-001 physical warehouse/
 * location management surface.
 *
 * Every route goes through requireInventoryProPermission(), which resolves the
 * target site from the request (never trusts a client-supplied siteId
 * beyond what requireInventoryProPermission() allows) and rejects before any
 * handler code runs — see middleware/inventoryAuth.ts. Record-addressed
 * routes (PATCH/:id, POST /:id/default) additionally scope their own lookup
 * to that resolved siteId, so an id belonging to another site resolves
 * to 404, never a cross-site read or write.
 *
 * Read (`inventory.location.read`) is the same broadly-held permission the
 * pre-existing custody routes already use for "can see where things are" —
 * WAREHOUSE_STAFF, WAREHOUSE_MANAGER, PRACTITIONER, and ASSISTANT all hold it.
 * Mutating routes require `inventory.location.manage`, held only by
 * WAREHOUSE_MANAGER and the full-access roles (OWNER/ORG_ADMIN/
 * SITE_MANAGER) — see utils/inventoryPermissions.ts.
 */

import express, { Response } from 'express';
import type { AuthRequest } from '../auth/types.js';
import { requireInventoryProPermission, inventoryContext } from '../middleware/inventoryAuth.js';
import { getParam } from '../utils/helpers.js';
import { writeAuditLogForRequest } from '../services/inventory/custodyAudit.js';
import { safeErrorFields } from '../utils/safeError.js';
import {
  listLocations,
  createLocation,
  updateLocation,
  setDefaultLocation,
  LocationServiceError,
} from '../services/inventory/locationService.js';

const router = express.Router();

function handleLocationError(err: unknown, res: Response): void {
  if (err instanceof LocationServiceError) {
    res.status(err.statusCode).json({ error: err.message, code: err.code });
    return;
  }
  console.error('Inventory location operation error:', safeErrorFields(err));
  res.status(500).json({ error: 'Inventory location operation failed' });
}

// ── GET /api/inventory/locations ─────────────────────────────────────────
router.get(
  '/inventory/locations',
  requireInventoryProPermission('inventory.location.read'),
  async (req: AuthRequest, res: Response) => {
    const { siteId } = inventoryContext(req);
    const includeInactive = req.query.includeInactive === 'true';
    try {
      const locations = await listLocations(siteId, { includeInactive });
      res.json(locations);
    } catch (err) {
      handleLocationError(err, res);
    }
  },
);

// ── POST /api/inventory/locations ────────────────────────────────────────
router.post(
  '/inventory/locations',
  requireInventoryProPermission('inventory.location.manage'),
  async (req: AuthRequest, res: Response) => {
    const { siteId, organizationId, role } = inventoryContext(req);
    const userId = req.user!.id;
    const name = typeof req.body?.name === 'string' ? req.body.name : '';

    try {
      const location = await createLocation(siteId, name);
      await writeAuditLogForRequest(req, {
        organizationId,
        siteId,
        actorUserId: userId,
        actorRole: role,
        action: 'inventory_location_created',
        entityType: 'inventory_location',
        entityId: location.id,
        description: `Yeni depo/konum eklendi: ${location.name}`,
        metadata: { name: location.name },
      });
      res.status(201).json(location);
    } catch (err) {
      handleLocationError(err, res);
    }
  },
);

// ── PATCH /api/inventory/locations/:id ───────────────────────────────────
router.patch(
  '/inventory/locations/:id',
  requireInventoryProPermission('inventory.location.manage'),
  async (req: AuthRequest, res: Response) => {
    const { siteId, organizationId, role } = inventoryContext(req);
    const userId = req.user!.id;
    const id = getParam(req, 'id');
    const { name, isActive } = req.body ?? {};

    try {
      const location = await updateLocation(siteId, id, {
        name: typeof name === 'string' ? name : undefined,
        isActive: typeof isActive === 'boolean' ? isActive : undefined,
      });
      await writeAuditLogForRequest(req, {
        organizationId,
        siteId,
        actorUserId: userId,
        actorRole: role,
        action: isActive === false ? 'inventory_location_deactivated' : 'inventory_location_updated',
        entityType: 'inventory_location',
        entityId: id,
        description:
          isActive === false
            ? `Depo/konum pasiflestirildi: ${location.name}`
            : `Depo/konum guncellendi: ${location.name}`,
        metadata: { name: location.name, isActive: location.isActive },
      });
      res.json(location);
    } catch (err) {
      handleLocationError(err, res);
    }
  },
);

// ── POST /api/inventory/locations/:id/default ────────────────────────────
router.post(
  '/inventory/locations/:id/default',
  requireInventoryProPermission('inventory.location.manage'),
  async (req: AuthRequest, res: Response) => {
    const { siteId, organizationId, role } = inventoryContext(req);
    const userId = req.user!.id;
    const id = getParam(req, 'id');

    try {
      const location = await setDefaultLocation(siteId, id);
      await writeAuditLogForRequest(req, {
        organizationId,
        siteId,
        actorUserId: userId,
        actorRole: role,
        action: 'inventory_location_default_changed',
        entityType: 'inventory_location',
        entityId: id,
        description: `Varsayilan depo/konum degistirildi: ${location.name}`,
        metadata: { name: location.name },
      });
      res.json(location);
    } catch (err) {
      handleLocationError(err, res);
    }
  },
);

export default router;
