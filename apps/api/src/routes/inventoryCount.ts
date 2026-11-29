// Ported from NoraMedi server/src/routes/inventoryCount.ts @35fe2b53 — requireInventoryProPermission (inventory.pro), siteId from inventoryContext, SITE/LOCATION/CATEGORY scope, logActivity→writeAuditLog (approval audited in-tx by countService).
/**
 * inventoryCount.ts — EPIC-05-INV-CYCLE-001 Physical Inventory Count &
 * Reconciliation runtime surface.
 *
 * Every route goes through requireInventoryProPermission(), which resolves the
 * target site from the request and rejects before any handler runs (same
 * convention as routes/inventoryLocations.ts). Record-addressed routes
 * (:sessionId) additionally scope their own lookup to that resolved
 * siteId via services/inventory/countService.ts, so an id belonging to
 * another site resolves to 404, never a cross-site read or write.
 *
 * Approval requires 'inventory.count', 'inventory.count.approve' AND
 * 'inventory.adjust' — middleware/inventoryAuth.ts's own doc comment names
 * exactly this route as the reason requireInventoryProPermission() accepts more
 * than one permission ("approving a count both counts and adjusts"). Approval
 * posts a canonical InventoryTransaction and mutates currentStock/batch
 * quantity exactly like a manual stock adjustment does, so the route gate
 * spells out 'inventory.adjust' explicitly rather than relying on the
 * (currently true, but not load-bearing) coincidence that every canonical
 * role holding 'inventory.count.approve' also holds 'inventory.adjust' — see
 * APPROVE_REQUIRED_PERMISSIONS below, asserted by
 * inventoryPermissionMatrix.test.ts independently of the role matrix.
 * WAREHOUSE_STAFF holds only 'inventory.count' and cannot reach this route;
 * WAREHOUSE_MANAGER/OWNER/ORG_ADMIN/SITE_MANAGER hold all three.
 */

import express, { Response } from 'express';
import type { AuthRequest } from '../auth/types.js';
import { requireInventoryProPermission, inventoryContext } from '../middleware/inventoryAuth.js';
import { getParam } from '../utils/helpers.js';
import { roundQuantity } from '../lib/decimalMath.js';
import { writeAuditLog } from '../audit/auditLog.js';
import { logger } from '../logger.js';
import { safeErrorFields } from '../utils/safeError.js';
import {
  createCountSession,
  listCountSessions,
  getCountSessionDetail,
  listEligibleCountBatches,
  upsertCountLine,
  applyScanToSession,
  submitCountSession,
  cancelCountSession,
  approveCountSession,
  InventoryCountError,
} from '../services/inventory/countService.js';
import type { InventoryPermission } from '../permissions/inventoryPermissions.js';

const router = express.Router();

/**
 * Exported so inventoryPermissionMatrix.test.ts can assert 'inventory.adjust'
 * is present WITHOUT depending on which canonical roles happen to hold it
 * today — a source-of-truth regression check, not a role-matrix coincidence.
 */
export const APPROVE_REQUIRED_PERMISSIONS: readonly InventoryPermission[] = [
  'inventory.count',
  'inventory.count.approve',
  'inventory.adjust',
];

function handleCountError(err: unknown, res: Response): void {
  if (err instanceof InventoryCountError) {
    res.status(err.statusCode).json({ error: err.message, code: err.code, ...err.extra });
    return;
  }
  logger.error(safeErrorFields(err), 'Inventory count operation error');
  res.status(500).json({ error: 'Inventory count operation failed' });
}

// ── GET /api/inventory/count/sessions ────────────────────────────────────────
router.get('/inventory/count/sessions', requireInventoryProPermission('inventory.count'), async (req: AuthRequest, res: Response) => {
  const { siteId, organizationId } = inventoryContext(req);
  const status = typeof req.query.status === 'string' ? req.query.status : undefined;
  try {
    const sessions = await listCountSessions(siteId, { status });
    res.json(sessions);
  } catch (err) {
    handleCountError(err, res);
  }
});

// ── POST /api/inventory/count/sessions ───────────────────────────────────────
router.post('/inventory/count/sessions', requireInventoryProPermission('inventory.count'), async (req: AuthRequest, res: Response) => {
  const { siteId, organizationId } = inventoryContext(req);
  const userId = req.user!.id;
  const { scopeType, locationId, category, notes } = req.body ?? {};
  // Omitted scopeType defaults to SITE (documented API contract). Any
  // EXPLICIT value other than 'SITE'/'LOCATION'/'CATEGORY' fails closed with a
  // typed 400 rather than being silently coerced to SITE — a mistyped or
  // malicious 'LOCATION'-like value must never fall through to a
  // site-wide count.
  if (
    scopeType !== undefined &&
    scopeType !== null &&
    scopeType !== 'SITE' &&
    scopeType !== 'LOCATION' &&
    scopeType !== 'CATEGORY'
  ) {
    return res.status(400).json({
      error: 'scopeType must be SITE, LOCATION or CATEGORY',
      code: 'INVENTORY_COUNT_INVALID_SCOPE',
    });
  }
  try {
    const session = await createCountSession({
      siteId,
      startedById: userId,
      scopeType: scopeType === 'LOCATION' ? 'LOCATION' : scopeType === 'CATEGORY' ? 'CATEGORY' : 'SITE',
      locationId: typeof locationId === 'string' ? locationId : null,
      category: typeof category === 'string' ? category : null,
      notes: typeof notes === 'string' ? notes : null,
    });
    await writeAuditLog({
      organizationId,
      siteId,
      actorUserId: userId,
      action: 'inventory_count_started',
      entityType: 'inventory_count_session',
      entityId: session.id,
      metadata: { scopeType: session.scopeType },
    });
    res.status(201).json(session);
  } catch (err) {
    handleCountError(err, res);
  }
});

// ── GET /api/inventory/count/sessions/:sessionId ─────────────────────────────
router.get('/inventory/count/sessions/:sessionId', requireInventoryProPermission('inventory.count'), async (req: AuthRequest, res: Response) => {
  const { siteId, organizationId } = inventoryContext(req);
  const sessionId = getParam(req, 'sessionId');
  try {
    const session = await getCountSessionDetail(siteId, sessionId);
    res.json(session);
  } catch (err) {
    handleCountError(err, res);
  }
});

// ── GET /api/inventory/count/sessions/:sessionId/eligible-batches ───────────
// F3-EPIC05-PROD-REMEDIATION-BATCH-001 (Finding 1) — the canonical
// InventoryBatch picker for the manual-entry LOT/SERIALIZED batch field, so
// the operator never has to know/type a raw batch id. Read-only; same
// 'inventory.count' gate as line entry itself (WAREHOUSE_STAFF included).
router.get('/inventory/count/sessions/:sessionId/eligible-batches', requireInventoryProPermission('inventory.count'), async (req: AuthRequest, res: Response) => {
  const { siteId, organizationId } = inventoryContext(req);
  const sessionId = getParam(req, 'sessionId');
  const itemId = typeof req.query.itemId === 'string' ? req.query.itemId : undefined;
  if (!itemId) {
    return res.status(400).json({ error: 'itemId is required' });
  }
  try {
    const result = await listEligibleCountBatches({ siteId, sessionId, itemId });
    res.json(result);
  } catch (err) {
    handleCountError(err, res);
  }
});

// ── POST /api/inventory/count/sessions/:sessionId/lines ──────────────────────
// Manual count entry — sets the ABSOLUTE counted quantity for one item/batch.
router.post('/inventory/count/sessions/:sessionId/lines', requireInventoryProPermission('inventory.count'), async (req: AuthRequest, res: Response) => {
  const { siteId, organizationId } = inventoryContext(req);
  const sessionId = getParam(req, 'sessionId');
  const { itemId, batchId, countedQuantity, note } = req.body ?? {};
  if (typeof itemId !== 'string' || !itemId.trim()) {
    return res.status(400).json({ error: 'itemId is required' });
  }
  if (typeof countedQuantity !== 'number' || !Number.isFinite(countedQuantity)) {
    return res.status(400).json({ error: 'countedQuantity must be a number', code: 'INVENTORY_COUNT_QUANTITY_INVALID' });
  }
  const countedQuantityRounded = roundQuantity(countedQuantity);
  try {
    const line = await upsertCountLine({
      siteId,
      sessionId,
      itemId,
      batchId: typeof batchId === 'string' ? batchId : null,
      countedQuantity: countedQuantityRounded,
      note: typeof note === 'string' ? note : null,
    });
    res.status(200).json(line);
  } catch (err) {
    handleCountError(err, res);
  }
});

// ── POST /api/inventory/count/sessions/:sessionId/scan ───────────────────────
router.post('/inventory/count/sessions/:sessionId/scan', requireInventoryProPermission('inventory.count', 'inventory.scan'), async (req: AuthRequest, res: Response) => {
  const { siteId, organizationId } = inventoryContext(req);
  const sessionId = getParam(req, 'sessionId');
  const code = req.body?.code;
  if (typeof code !== 'string' || !code.trim()) {
    return res.status(400).json({ error: 'code is required' });
  }
  try {
    const { line, match } = await applyScanToSession({ siteId, sessionId, code });
    res.status(200).json({ line, match });
  } catch (err) {
    handleCountError(err, res);
  }
});

// ── POST /api/inventory/count/sessions/:sessionId/submit ─────────────────────
router.post('/inventory/count/sessions/:sessionId/submit', requireInventoryProPermission('inventory.count'), async (req: AuthRequest, res: Response) => {
  const { siteId, organizationId } = inventoryContext(req);
  const userId = req.user!.id;
  const sessionId = getParam(req, 'sessionId');
  const reconciliationReason = typeof req.body?.reconciliationReason === 'string' ? req.body.reconciliationReason : undefined;
  try {
    const session = await submitCountSession(siteId, sessionId, reconciliationReason);
    await writeAuditLog({ organizationId, siteId, actorUserId: userId, action: 'inventory_count_submitted', entityType: 'inventory_count_session', entityId: session.id });
    res.json(session);
  } catch (err) {
    handleCountError(err, res);
  }
});

// ── POST /api/inventory/count/sessions/:sessionId/cancel ─────────────────────
router.post('/inventory/count/sessions/:sessionId/cancel', requireInventoryProPermission('inventory.count'), async (req: AuthRequest, res: Response) => {
  const { siteId, organizationId } = inventoryContext(req);
  const userId = req.user!.id;
  const sessionId = getParam(req, 'sessionId');
  try {
    const session = await cancelCountSession(siteId, sessionId);
    await writeAuditLog({ organizationId, siteId, actorUserId: userId, action: 'inventory_count_cancelled', entityType: 'inventory_count_session', entityId: session.id });
    res.json(session);
  } catch (err) {
    handleCountError(err, res);
  }
});

// ── POST /api/inventory/count/sessions/:sessionId/approve ────────────────────
// Requires inventory.count + inventory.count.approve + inventory.adjust — see file header.
router.post(
  '/inventory/count/sessions/:sessionId/approve',
  requireInventoryProPermission(...APPROVE_REQUIRED_PERMISSIONS),
  async (req: AuthRequest, res: Response) => {
    const { siteId } = inventoryContext(req);
    const userId = req.user!.id;
    const sessionId = getParam(req, 'sessionId');
    const reconciliationReason = typeof req.body?.reconciliationReason === 'string' ? req.body.reconciliationReason : undefined;
    try {
      const result = await approveCountSession(siteId, sessionId, userId, reconciliationReason);
      // The approval itself is audited INSIDE the approving transaction (countService); no second out-of-tx entry.
      res.status(result.idempotent ? 200 : 200).json(result);
    } catch (err) {
      handleCountError(err, res);
    }
  },
);

export default router;
