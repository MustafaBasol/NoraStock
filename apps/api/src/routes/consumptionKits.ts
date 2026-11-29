/**
 * Consumption kits (bill of materials) — native UI. NoraStock's generic
 * counterpart of NoraMedi's service recipes (AppointmentTypeMaterial /
 * TreatmentPackageMaterial): a kit lists base-unit quantities that are
 * consumed together; `externalKey` lets an integrated product map its own
 * service/package to a kit (also used by /api/integration/v1/consume).
 *
 * Permissions:
 *  - reads: inventory.read; writes (create/update/delete): inventory.product.manage
 *    (recipe editing is catalogue administration, NoraMedi: service/package edit);
 *  - POST /:id/consume: `inventory.consume` — the verb NoraMedi grants to the
 *    practitioner who performs a treatment (the original 'out' trigger was
 *    treatment completion by a clinician), NOT the warehouse roles, which by
 *    design must not consume on a practitioner's behalf; managers/owners hold it too.
 */
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AuthRequest } from '../auth/types.js';
import prisma from '../db.js';
import { requireInventoryPermission, inventoryContext } from '../middleware/inventoryAuth.js';
import { auditFromRequest } from '../audit/auditLog.js';
import { notFound } from '../http/errors.js';
import { getParam } from '../utils/helpers.js';
import { StockError, projectMovementCost } from '../services/consumption/common.js';
import { consumeStock } from '../services/consumption/consume.js';

const router = Router();

const KitLine = z.object({ itemId: z.string().uuid(), quantity: z.number().positive().finite().max(1_000_000) });
const KitBody = z.object({
  name: z.string().trim().min(1).max(200),
  externalKey: z.string().trim().min(1).max(200).nullish(),
  isActive: z.boolean().optional(),
  lines: z.array(KitLine).min(1).max(200),
});
const ConsumeBody = z.object({
  kitQuantity: z.number().positive().finite().max(1000).default(1),
  insufficientStockMode: z.enum(['block', 'warn']).default('block'),
  reason: z.string().max(60).default('kit_consumption'),
  notes: z.string().max(1000).optional(),
});

const h =
  (fn: (req: AuthRequest, res: Response) => Promise<void>): RequestHandler =>
  (req, res, next) => {
    fn(req as AuthRequest, res).catch(next);
  };

async function validateKitItems(siteId: string, lines: Array<{ itemId: string; quantity: number }>) {
  const ids = [...new Set(lines.map((l) => l.itemId))];
  if (ids.length !== lines.length) throw new StockError(400, 'DUPLICATE_KIT_ITEM', 'An item may appear once per kit', {});
  const items = await prisma.inventoryItem.findMany({ where: { id: { in: ids }, siteId }, select: { id: true, name: true, trackingType: true } });
  if (items.length !== ids.length) throw new StockError(400, 'ITEM_NOT_FOUND', 'One or more items do not exist in this site', {});
  const tracked = items.filter((i) => i.trackingType !== 'QUANTITY');
  if (tracked.length > 0) {
    throw new StockError(422, 'TRACKED_ITEM_NOT_AUTO_CONSUMABLE', 'LOT/SERIAL tracked items cannot be part of an auto-consumed kit', {
      items: tracked.map((i) => ({ itemId: i.id, name: i.name, trackingType: i.trackingType })),
    });
  }
}

const kitView = (k: { id: string; name: string; externalKey: string | null; isActive: boolean; createdAt: Date; updatedAt: Date; lines: Array<{ itemId: string; quantity: number; item?: { name: string; unit: string } }> }) => ({
  id: k.id,
  name: k.name,
  externalKey: k.externalKey,
  isActive: k.isActive,
  createdAt: k.createdAt,
  updatedAt: k.updatedAt,
  lines: k.lines.map((l) => ({ itemId: l.itemId, quantity: l.quantity, itemName: l.item?.name, unit: l.item?.unit })),
});

router.get(
  '/inventory/kits',
  requireInventoryPermission('inventory.read'),
  h(async (req, res) => {
    const { siteId } = inventoryContext(req);
    const kits = await prisma.consumptionKit.findMany({ where: { siteId }, include: { lines: { include: { item: { select: { name: true, unit: true } } } } }, orderBy: { name: 'asc' } });
    res.json(kits.map(kitView));
  }),
);

router.get(
  '/inventory/kits/:id',
  requireInventoryPermission('inventory.read'),
  h(async (req, res) => {
    const { siteId } = inventoryContext(req);
    const kit = await prisma.consumptionKit.findFirst({ where: { id: getParam(req, 'id'), siteId }, include: { lines: { include: { item: { select: { name: true, unit: true } } } } } });
    if (!kit) throw notFound('KIT_NOT_FOUND', 'Kit not found');
    res.json(kitView(kit));
  }),
);

router.post(
  '/inventory/kits',
  requireInventoryPermission('inventory.product.manage'),
  h(async (req, res) => {
    const { siteId } = inventoryContext(req);
    const body = KitBody.parse(req.body);
    await validateKitItems(siteId, body.lines);
    const kit = await prisma.consumptionKit.create({
      data: { siteId, name: body.name, externalKey: body.externalKey ?? null, isActive: body.isActive ?? true, lines: { create: body.lines } },
      include: { lines: true },
    });
    res.status(201).json(kitView(kit));
  }),
);

router.put(
  '/inventory/kits/:id',
  requireInventoryPermission('inventory.product.manage'),
  h(async (req, res) => {
    const { siteId } = inventoryContext(req);
    const body = KitBody.parse(req.body);
    const id = getParam(req, 'id');
    await validateKitItems(siteId, body.lines);
    const kit = await prisma.$transaction(async (tx) => {
      const existing = await tx.consumptionKit.findFirst({ where: { id, siteId } });
      if (!existing) throw notFound('KIT_NOT_FOUND', 'Kit not found');
      await tx.consumptionKitLine.deleteMany({ where: { kitId: id } });
      return tx.consumptionKit.update({
        where: { id },
        data: { name: body.name, externalKey: body.externalKey ?? null, isActive: body.isActive ?? existing.isActive, lines: { create: body.lines } },
        include: { lines: true },
      });
    });
    res.json(kitView(kit));
  }),
);

router.delete(
  '/inventory/kits/:id',
  requireInventoryPermission('inventory.product.manage'),
  h(async (req, res) => {
    const { siteId } = inventoryContext(req);
    const id = getParam(req, 'id');
    const kit = await prisma.consumptionKit.findFirst({ where: { id, siteId } });
    if (!kit) throw notFound('KIT_NOT_FOUND', 'Kit not found');
    // The ledger references kits: a used kit is deactivated (history stays resolvable), an unused one is deleted.
    const used = await prisma.inventoryTransaction.count({ where: { siteId, kitId: id } });
    if (used > 0) {
      await prisma.consumptionKit.update({ where: { id }, data: { isActive: false } });
      res.json({ id, deleted: false, deactivated: true });
      return;
    }
    await prisma.consumptionKit.delete({ where: { id } });
    res.json({ id, deleted: true, deactivated: false });
  }),
);

router.post(
  '/inventory/kits/:id/consume',
  requireInventoryPermission('inventory.consume'),
  h(async (req, res) => {
    const ctx = inventoryContext(req);
    const body = ConsumeBody.parse(req.body ?? {});
    // SEC: 'warn' lets a consume drive stock negative / draw reserved stock; that is a managerial override (inventory.adjust).
    if (body.insufficientStockMode === 'warn' && !ctx.permissions.has('inventory.adjust')) {
      res.status(403).json({ error: "insufficientStockMode 'warn' requires inventory.adjust", code: 'INVENTORY_PERMISSION_DENIED' });
      return;
    }
    const hdr = req.headers['idempotency-key'];
    const idempotencyKey = typeof hdr === 'string' && hdr.length >= 8 && hdr.length <= 200 ? hdr : `native:${randomUUID()}`;
    const a = auditFromRequest(req);
    const out = await consumeStock({
      organizationId: ctx.organizationId,
      siteId: ctx.siteId,
      actor: { userId: ctx.userId, actorType: a.actorType === 'API_KEY' ? 'API_KEY' : a.actorType === 'INTEGRATION' ? 'INTEGRATION' : 'USER', integrationId: a.integrationId ?? null },
      idempotencyKey,
      // SEC: native keys live in their own idempotency namespace so a user can never pre-claim an integration key.
      scope: 'native-consume',
      kitId: getParam(req, 'id'),
      kitQuantity: body.kitQuantity,
      external: null,
      mode: body.insufficientStockMode,
      reason: body.reason,
      notes: body.notes,
    });
    res.json(projectMovementCost(out, ctx.permissions.has('inventory.cost.read')));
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
