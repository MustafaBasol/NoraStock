/**
 * Reservations — native UI view. Creation/commit come from integrations
 * (`/api/integration/v1/reservations`); an authorized user can inspect the
 * reservations of their site and release a stuck one.
 * Permissions: list = inventory.read; release = inventory.adjust (it frees
 * stock that someone promised, so it is a stock-correcting verb).
 */
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import type { AuthRequest } from '../auth/types.js';
import prisma from '../db.js';
import { requireInventoryPermission, inventoryContext } from '../middleware/inventoryAuth.js';
import { auditFromRequest } from '../audit/auditLog.js';
import { getParam } from '../utils/helpers.js';
import { queryString } from '../http/validate.js';
import { StockError } from '../services/consumption/common.js';
import { releaseReservationNative } from '../services/consumption/reservations.js';

const router = Router();

const h =
  (fn: (req: AuthRequest, res: Response) => Promise<void>): RequestHandler =>
  (req, res, next) => {
    fn(req as AuthRequest, res).catch(next);
  };

router.get(
  '/inventory/reservations',
  requireInventoryPermission('inventory.read'),
  h(async (req, res) => {
    const { siteId } = inventoryContext(req);
    const status = queryString(req.query.status);
    const groupId = queryString(req.query.groupId);
    const itemId = queryString(req.query.itemId);
    const limit = Math.min(Math.max(Number(queryString(req.query.limit) ?? 100) || 100, 1), 500);
    const rows = await prisma.stockReservation.findMany({
      where: { siteId, ...(status ? { status } : {}), ...(groupId ? { groupId } : {}), ...(itemId ? { itemId } : {}) },
      include: { item: { select: { name: true, unit: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: limit,
    });
    res.json(
      rows.map((r) => ({
        id: r.id,
        groupId: r.groupId,
        itemId: r.itemId,
        itemName: r.item.name,
        unit: r.item.unit,
        quantity: r.quantity,
        status: r.status,
        externalSource: r.externalSource,
        externalRefType: r.externalRefType,
        externalRefId: r.externalRefId,
        expiresAt: r.expiresAt,
        createdAt: r.createdAt,
        closedAt: r.closedAt,
      })),
    );
  }),
);

router.post(
  '/inventory/reservations/:groupId/release',
  requireInventoryPermission('inventory.adjust'),
  h(async (req, res) => {
    const ctx = inventoryContext(req);
    const a = auditFromRequest(req);
    res.json(
      await releaseReservationNative({
        organizationId: ctx.organizationId,
        siteId: ctx.siteId,
        groupId: getParam(req, 'groupId'),
        actor: { userId: ctx.userId, actorType: a.actorType === 'API_KEY' ? 'API_KEY' : a.actorType === 'INTEGRATION' ? 'INTEGRATION' : 'USER', integrationId: a.integrationId ?? null },
      }),
    );
  }),
);

router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (err instanceof StockError) {
    res.status(err.status).json({ error: err.message, code: err.code, ...err.body });
    return;
  }
  next(err);
});

export default router;
