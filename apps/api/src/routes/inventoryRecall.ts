// Ported from NoraMedi server/src/routes/inventoryRecall.ts @35fe2b53 — recall lookup returns opaque subject linkage (affectedSubjects) instead of resolved patients; outbox batch.recalled / batch.status_changed.
/**
 * inventoryRecall.ts — US-05.1 lot/serial recall API. This is the legally
 * required deliverable of US-05.1: for an implant or any LOT/SERIALIZED
 * item, "which patients received product from this lot" must be answerable
 * on demand (manufacturer recalls, adverse-event investigations).
 *
 * Owner: WS-D. Every route is gated with requireInventoryProPermission(...)
 * (tenant + module entitlement + role permission — middleware/inventoryAuth.ts).
 */

import express, { Response } from 'express';
import prisma from '../db.js';
import type { AuthRequest } from '../auth/types.js';
import { requireInventoryProPermission, inventoryContext } from '../middleware/inventoryAuth.js';
import { getParam } from '../utils/helpers.js';
import { mayViewSubjectLinkage } from '../permissions/inventoryPermissions.js';
import { writeAuditLogInTx } from '../services/inventory/custodyAudit.js';
import { enqueueOutboxEvent } from '../integration/outbox.js';
import { loadErasedSubjectHashes, redactSubjectRef } from '../integration/subjectErasure.js';
import { safeErrorFields } from '../utils/safeError.js';
import { lockLotStatusForChange, LotStatusLockTimeoutError } from '../services/inventory/lotStatusLock.js';

const router = express.Router();

// ── POST /api/inventory/recall/lookup ────────────────────────────────────────
//
// Given a lotNo or serialNo (optionally narrowed by itemId), returns every
// batch that matches plus the subjects who received product from it, derived
// from InventoryCustodyEvent rows of type CONSUME joined to the batch.
//
// NoraStock holds NO patient identity: the linkage is the OPAQUE subjectRef / external* references the integrated product passed to
// CONSUME. This route DELIBERATELY exposes them — that is the entire point of a recall query, and US-05.5/§4 of the contract name
// recall lookup as one of the exceptions to "a warehouse role must never see subject linkage". So the gate here is two-layered:
//   1. requireInventoryProPermission('inventory.read') — ordinary tenant/module/
//      role check, same as any read route.
//   2. mayViewSubjectLinkage(role) — an EXPLICIT second check inside the
//      handler. A warehouse role (WAREHOUSE_STAFF/WAREHOUSE_MANAGER) or
//      ASSISTANT can legitimately hold inventory.read (they need it for their
//      job) but must NEVER see which patient received which parcel — the
//      contract's "minimum necessary patient data" boundary is about the
//      person, not the verb. Only roles that already carry patient access in
//      the rest of the product (PRACTITIONER, SITE_MANAGER, OWNER, ORG_ADMIN)
//      pass this second gate, matching mayViewSubjectLinkage's definition in
//      utils/inventoryPermissions.ts.
router.post(
  '/inventory/recall/lookup',
  requireInventoryProPermission('inventory.read'),
  async (req: AuthRequest, res: Response) => {
    const { siteId, role, organizationId } = inventoryContext(req);

    if (!mayViewSubjectLinkage(role)) {
      return res.status(403).json({
        error: 'This role cannot view subject linkage. Recall lookup requires escalating to a role that may view it (PRACTITIONER/SITE_MANAGER/OWNER/ORG_ADMIN/FRONT_DESK/FINANCE).',
        code: 'INVENTORY_RECALL_PATIENT_LINKAGE_DENIED',
      });
    }

    const lotNo = typeof req.body?.lotNo === 'string' ? req.body.lotNo : undefined;
    const serialNo = typeof req.body?.serialNo === 'string' ? req.body.serialNo : undefined;
    const itemId = typeof req.body?.itemId === 'string' ? req.body.itemId : undefined;

    if (!lotNo && !serialNo) {
      return res.status(400).json({ error: 'lotNo or serialNo is required', code: 'INVENTORY_RECALL_QUERY_REQUIRED' });
    }

    try {
      const batches = await prisma.inventoryBatch.findMany({
        where: {
          siteId,
          ...(itemId ? { itemId } : {}),
          ...(lotNo ? { lotNo } : {}),
          ...(serialNo ? { serialNo } : {}),
        },
        include: { item: { select: { id: true, name: true } } },
      });

      if (batches.length === 0) {
        return res.json({ batches: [], affectedSubjects: [], withheldSubjectLinkageCount: 0 });
      }

      const batchIds = batches.map((b) => b.id);
      const consumeEvents = await prisma.inventoryCustodyEvent.findMany({
        where: { siteId, batchId: { in: batchIds }, type: 'CONSUME' },
        include: {
          batch: { select: { id: true, lotNo: true, serialNo: true, itemId: true } },
        },
        orderBy: { createdAt: 'desc' },
      });

      // Opaque linkage is returned as stored (nothing to resolve or withhold: NoraStock cannot map a subjectRef to a person, and
      // every row is already site-scoped). A consume carrying no linkage at all is not a recall-relevant application record.
      // SEC (KVKK): events whose subjectRef was erased are withheld entirely (all external* refs may identify the same subject)
      // and counted in withheldSubjectLinkageCount.
      const erased = await loadErasedSubjectHashes(organizationId);
      let withheldSubjectLinkageCount = 0;
      const linkedEvents = consumeEvents.filter((e) => {
        if (!(e.subjectRef || e.externalRefId || e.externalGroupRef || e.externalVisitRef)) return false;
        if (e.subjectRef && redactSubjectRef(e.subjectRef, erased) === null) {
          withheldSubjectLinkageCount += 1;
          return false;
        }
        return true;
      });

      const affectedSubjects = linkedEvents.map((e) => ({
        subjectRef: e.subjectRef,
        externalSource: e.externalSource,
        externalRefType: e.externalRefType,
        externalRefId: e.externalRefId,
        externalGroupRef: e.externalGroupRef,
        externalVisitRef: e.externalVisitRef,
        applicationDate: e.createdAt,
        batchId: e.batchId,
        lotNo: e.batch?.lotNo ?? null,
        serialNo: e.batch?.serialNo ?? null,
        itemId: e.batch?.itemId ?? null,
        quantity: e.quantity,
      }));

      res.json({ batches, affectedSubjects, withheldSubjectLinkageCount });
    } catch (err) {
      console.error('Inventory recall lookup error:', safeErrorFields(err));
      res.status(500).json({ error: 'Failed to run recall lookup' });
    }
  },
);

// ── POST /api/inventory/recall/register ──────────────────────────────────────
//
// Marks a lot recalled: sets recalledAt/recallReference/status='recalled' on
// every matching batch, writes a RECALL custody event for every still-active
// parcel of that lot (so the custody chain history records the recall
// without disturbing wherever the parcel physically is right now — that is a
// separate, later custody transition, e.g. quarantining it back to the
// warehouse), and an AuditLog row, all in one transaction.
router.post(
  '/inventory/recall/register',
  requireInventoryProPermission('inventory.product.manage'),
  async (req: AuthRequest, res: Response) => {
    const userId = req.user!.id;
    const { siteId, role, organizationId } = inventoryContext(req);

    const batchId = typeof req.body?.batchId === 'string' ? req.body.batchId : undefined;
    const itemId = typeof req.body?.itemId === 'string' ? req.body.itemId : undefined;
    const lotNo = typeof req.body?.lotNo === 'string' ? req.body.lotNo : undefined;
    const recallReference = typeof req.body?.recallReference === 'string' ? req.body.recallReference : undefined;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : null;

    if (!recallReference || !recallReference.trim()) {
      return res.status(400).json({ error: 'recallReference is required', code: 'INVENTORY_RECALL_REFERENCE_REQUIRED' });
    }
    if (!batchId && !(itemId && lotNo)) {
      return res.status(400).json({
        error: 'Provide either batchId, or itemId + lotNo, to identify the lot being recalled',
        code: 'INVENTORY_RECALL_TARGET_REQUIRED',
      });
    }

    try {
      const result = await prisma.$transaction(async (tx) => {
        const findTargets = () =>
          tx.inventoryBatch.findMany({
            where: {
              siteId,
              ...(batchId ? { id: batchId } : {}),
              ...(itemId ? { itemId } : {}),
              ...(lotNo ? { lotNo } : {}),
            },
          });
        let batches = await findTargets();
        if (batches.length === 0) {
          const err = new Error('No matching batch found') as Error & { httpStatus: number };
          err.httpStatus = 404;
          throw err;
        }

        // NORASTOCK-008: exclusive lot-status locks (sorted) before this transaction takes any row lock — the lookup above is a
        // plain read. A custody decision on one of these lots in flight finishes first; a later one refuses with
        // BATCH_STATUS_CHANGING until this commits and then reads 'recalled'. Review F2: the target set and every status are
        // RE-READ under the locks (a quarantine / release / recall, or a new batch of the same lot number, that committed between
        // the lookup and the lock is not missed); a grown set is locked too before anything else happens.
        const locked = new Set<string>();
        for (;;) {
          const pending = batches.map((b) => b.id).filter((id) => !locked.has(id));
          if (pending.length === 0) break;
          await lockLotStatusForChange(tx, siteId, pending);
          for (const id of pending) locked.add(id);
          batches = await findTargets();
        }
        const batchIds = batches.map((b) => b.id);

        const recalledAt = new Date();

        await tx.inventoryBatch.updateMany({
          where: { id: { in: batchIds }, siteId },
          data: { status: 'recalled', recalledAt, recallReference },
        });

        const activeRecords = await tx.inventoryCustodyRecord.findMany({
          where: { siteId, batchId: { in: batchIds }, isActive: true },
        });

        let custodyEventsWritten = 0;
        for (const record of activeRecords) {
          await tx.inventoryCustodyEvent.create({
            data: {
              siteId,
              custodyRecordId: record.id,
              itemId: record.itemId,
              batchId: record.batchId,
              type: 'RECALL',
              fromLocation: record.location,
              fromCustodianUserId: record.custodianUserId,
              toLocation: record.location,
              toCustodianUserId: record.custodianUserId,
              quantity: record.quantity,
              reason: reason ?? recallReference,
              actorUserId: userId,
            },
          });
          custodyEventsWritten += 1;
        }

        // Integration events (same tx): one batch.recalled + one batch.status_changed per recalled batch. Ids/status only.
        for (const b of batches) {
          await enqueueOutboxEvent(tx, {
            organizationId,
            siteId,
            eventType: 'batch.recalled',
            aggregateType: 'inventory_batch',
            aggregateId: b.id,
            payload: { batchId: b.id, itemId: b.itemId, recallReference, recalledAt: recalledAt.toISOString() },
          });
          if (b.status !== 'recalled') {
            await enqueueOutboxEvent(tx, {
              organizationId,
              siteId,
              eventType: 'batch.status_changed',
              aggregateType: 'inventory_batch',
              aggregateId: b.id,
              payload: { batchId: b.id, itemId: b.itemId, previousStatus: b.status, status: 'recalled' },
            });
          }
        }

        await writeAuditLogInTx(tx, {
          organizationId,
          siteId,
          actorUserId: userId,
          actorRole: role,
          action: 'inventory_recall_registered',
          entityType: 'InventoryBatch',
          entityId: batchId ?? batchIds[0],
          description: `Recall registered: ${recallReference}${lotNo ? ` (lot ${lotNo})` : ''}`,
          metadata: { batchIds, lotNo: lotNo ?? null, itemId: itemId ?? null, recallReference, reason },
        });

        return { recalledBatchIds: batchIds, custodyEventsWritten };
      });

      res.status(200).json(result);
    } catch (err: any) {
      if (err instanceof LotStatusLockTimeoutError) {
        return res.status(409).json({ error: err.message, code: err.code });
      }
      if (err?.httpStatus === 404) {
        return res.status(404).json({ error: 'No matching batch found', code: 'INVENTORY_RECALL_TARGET_NOT_FOUND' });
      }
      console.error('Inventory recall register error:', safeErrorFields(err));
      res.status(500).json({ error: 'Failed to register recall' });
    }
  },
);

// ── GET /api/inventory/recall/:batchId/impact ────────────────────────────────
// How much of the lot was consumed vs. still in circulation vs. returned.
router.get(
  '/inventory/recall/:batchId/impact',
  requireInventoryProPermission('inventory.report.read'),
  async (req: AuthRequest, res: Response) => {
    const batchId = getParam(req, 'batchId');
    const { siteId } = inventoryContext(req);

    try {
      const batch = await prisma.inventoryBatch.findFirst({ where: { id: batchId, siteId } });
      if (!batch) return res.status(404).json({ error: 'Batch not found' });

      const [consumeAgg, returnAgg, lossAgg, circulationAgg] = await Promise.all([
        prisma.inventoryCustodyEvent.aggregate({
          where: { siteId, batchId, type: 'CONSUME' },
          _sum: { quantity: true },
        }),
        prisma.inventoryCustodyEvent.aggregate({
          where: { siteId, batchId, type: 'RETURN' },
          _sum: { quantity: true },
        }),
        prisma.inventoryCustodyEvent.aggregate({
          where: { siteId, batchId, type: { in: ['LOST', 'DAMAGED'] } },
          _sum: { quantity: true },
        }),
        prisma.inventoryCustodyRecord.aggregate({
          where: { siteId, batchId, isActive: true },
          _sum: { quantity: true },
        }),
      ]);

      res.json({
        batchId: batch.id,
        itemId: batch.itemId,
        lotNo: batch.lotNo,
        serialNo: batch.serialNo,
        status: batch.status,
        recalledAt: batch.recalledAt,
        receivedQuantity: batch.receivedQuantity,
        remainingQuantity: batch.quantity,
        consumedQuantity: consumeAgg._sum.quantity ?? 0,
        returnedQuantity: returnAgg._sum.quantity ?? 0,
        lostOrDamagedQuantity: lossAgg._sum.quantity ?? 0,
        inCirculationQuantity: circulationAgg._sum.quantity ?? 0,
      });
    } catch (err) {
      console.error('Inventory recall impact error:', safeErrorFields(err));
      res.status(500).json({ error: 'Failed to compute recall impact' });
    }
  },
);

export default router;
