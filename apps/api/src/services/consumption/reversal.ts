/**
 * Reversal = compensating 'in' movement (reversesTransactionId FK + referenceType 'REVERSAL', referenceId
 * = original movement id). Ported from NoraMedi's treatment-material reversal:
 * only `out` rows, original locked FOR UPDATE, never edited, at most once
 * (409 ALREADY_REVERSED). Additionally: only movements written by the SAME
 * integration (externalSource) may be reversed through the integration API.
 */
import type { Prisma } from '@prisma/client';
import type { ReversalResponse } from '@norastock/contracts';
import { writeAuditLogInTx } from '../../audit/auditLog.js';
import { enqueueOutboxEvent } from '../../integration/outbox.js';
import { actorAuditMeta, StockError, lockItems, requestHash, withIdempotency, type Actor } from './common.js';

export async function reverseMovement(input: {
  organizationId: string;
  siteId: string;
  actor: Actor;
  idempotencyKey: string;
  originalMovementId: string;
  reason: string;
  requiredSource: string;
}): Promise<ReversalResponse> {
  const hash = requestHash({ originalMovementId: input.originalMovementId, reason: input.reason });
  return withIdempotency<ReversalResponse>(input.organizationId, `reverse:${input.siteId}`, input.idempotencyKey, hash, async (tx) => {
    await tx.$queryRaw`SELECT id FROM "InventoryTransaction" WHERE id = ${input.originalMovementId} AND "siteId" = ${input.siteId} FOR UPDATE`;
    const original = await tx.inventoryTransaction.findFirst({ where: { id: input.originalMovementId, siteId: input.siteId } });
    // Wrong site / other integration's movement / not an integration movement → indistinguishable from missing.
    if (!original || original.externalSource !== input.requiredSource) throw new StockError(404, 'MOVEMENT_NOT_FOUND', 'Movement not found', {});
    // Integration IDENTITY, not just the free-text source (accounting review M7): a row written by an integration session must have
    // been written by THIS integration. NULL = legacy row from before the column existed (source match only; native writers can no
    // longer set externalSource, so no new NULL rows carry one).
    if (original.writtenByIntegrationId && original.writtenByIntegrationId !== input.actor.integrationId) {
      throw new StockError(404, 'MOVEMENT_NOT_FOUND', 'Movement not found', {});
    }
    if (original.type !== 'out') throw new StockError(409, 'NOT_REVERSIBLE', 'Only out movements can be reversed', {});
    const already = await tx.inventoryTransaction.findFirst({ where: { siteId: input.siteId, referenceType: 'REVERSAL', referenceId: original.id }, select: { id: true } });
    if (already) throw new StockError(409, 'ALREADY_REVERSED', 'Movement was already reversed', {});

    await lockItems(tx, input.siteId, [original.itemId]);
    const item = await tx.inventoryItem.findFirst({ where: { id: original.itemId, siteId: input.siteId }, select: { id: true, trackingType: true } });
    if (!item || item.trackingType !== 'QUANTITY') throw new StockError(409, 'NOT_REVERSIBLE', 'Item is no longer quantity-tracked', {});
    await tx.inventoryItem.updateMany({ where: { id: item.id, siteId: input.siteId }, data: { currentStock: { increment: original.quantityInBaseUnit ?? original.quantity } } });
    const row = await tx.inventoryTransaction.create({
      data: {
        siteId: input.siteId,
        itemId: original.itemId,
        type: 'in',
        quantity: original.quantity,
        unitCost: original.unitCost,
        reason: 'external_reversal',
        performedById: input.actor.userId,
        externalActorRef: input.actor.externalActorRef ?? null,
        notes: `Reversal of ${original.id}: ${input.reason}`.slice(0, 2000),
        unitId: original.unitId,
        quantityInBaseUnit: original.quantityInBaseUnit,
        referenceType: 'REVERSAL',
        referenceId: original.id,
        // Explicit FK linkage read by services/inventory/netConsumption.ts (net-consumption reporting).
        reversesTransactionId: original.id,
        externalSource: original.externalSource,
        writtenByIntegrationId: input.actor.integrationId ?? null,
        externalRefType: original.externalRefType,
        externalRefId: original.externalRefId,
        externalGroupRef: original.externalGroupRef,
        externalServiceRef: original.externalServiceRef,
        // DB-level exactly-once backstop (unique per site).
        idempotencyKey: `reversal:${original.id}`,
      },
    });
    await enqueueOutboxEvent(tx, {
      organizationId: input.organizationId,
      siteId: input.siteId,
      eventType: 'stock.movement.recorded',
      aggregateType: 'InventoryTransaction',
      aggregateId: row.id,
      payload: { movementId: row.id, itemId: row.itemId, type: row.type, quantity: row.quantity } as Prisma.InputJsonValue,
    });
    await writeAuditLogInTx(tx, {
      organizationId: input.organizationId,
      siteId: input.siteId,
      actorUserId: input.actor.userId,
      actorType: input.actor.actorType,
      integrationId: input.actor.integrationId ?? null,
      action: 'stock.movement.reversed',
      entityType: 'InventoryTransaction',
      entityId: row.id,
      metadata: { original: original.id, ...actorAuditMeta(input.actor) } as Prisma.InputJsonValue,
    });
    return { reversalMovementId: row.id, originalMovementId: original.id, replayed: false };
  });
}
