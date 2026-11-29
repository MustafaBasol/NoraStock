/**
 * Consumption: aggregate lines (or expand a kit), refuse LOT/SERIAL items,
 * block|warn insufficient-stock modes, one 'out' InventoryTransaction per item.
 * See common.ts for provenance and the authorization boundary.
 */
import type { Prisma } from '@prisma/client';
import { MAX_MOVEMENT_QUANTITY, MIN_MOVEMENT_QUANTITY, type ConsumeResponse, type ExternalContext, type MovementSummary } from '@norastock/contracts';
import { type Tx } from '../../db.js';
import { writeAuditLogInTx } from '../../audit/auditLog.js';
import { enqueueOutboxEvent } from '../../integration/outbox.js';
import { actorAuditMeta, StockError, aggregateRequirements, evaluateRequirements, lockItems, requestHash, toSummary, withIdempotency, type Actor, type Requirement } from './common.js';
import { SCALE, mulRound, roundQuantity, subRound } from '../../lib/decimalMath.js';

/** Upper bound for any single stock-movement quantity (shared with the contract's zod `.max()`). */
export { MAX_MOVEMENT_QUANTITY, MIN_MOVEMENT_QUANTITY };

export type LineInput = { itemId: string; quantity: number };

export type RequirementSource = {
  lines?: LineInput[];
  kitExternalKey?: string;
  kitId?: string;
  kitQuantity?: number;
};

function assertMovementQuantity(raw: number): void {
  // Bounds apply to the value that will be STORED (NUMERIC(20,6)), not to float noise around it.
  const q = Number.isFinite(raw) ? roundQuantity(raw) : raw;
  if (!Number.isFinite(q) || q < MIN_MOVEMENT_QUANTITY || q > MAX_MOVEMENT_QUANTITY) {
    throw new StockError(400, 'INVENTORY_QUANTITY_INVALID', `Quantities must be between ${MIN_MOVEMENT_QUANTITY} and ${MAX_MOVEMENT_QUANTITY}`, {});
  }
}

/** Exactly one of lines | kit; kit lines are multiplied by kitQuantity. Items are NOT validated here. */
export async function expandRequirements(tx: Tx, siteId: string, src: RequirementSource): Promise<{ requirements: Requirement[]; kitId: string | null }> {
  const hasLines = !!src.lines && src.lines.length > 0;
  const hasKit = !!src.kitExternalKey || !!src.kitId;
  if (hasLines === hasKit) {
    throw new StockError(400, 'LINES_OR_KIT_REQUIRED', 'Provide exactly one of lines or a kit', {});
  }
  if (hasLines) {
    // Server-side bound, independent of the contract's zod `.max()`/`.min()`: raw lines AND their per-item sums (warn mode
    // must never be able to write -1e300 or float dust into the ledger).
    for (const l of src.lines!) assertMovementQuantity(l.quantity);
    const requirements = aggregateRequirements(src.lines!);
    for (const r of requirements) assertMovementQuantity(r.quantity);
    return { requirements, kitId: null };
  }
  const kit = await tx.consumptionKit.findFirst({
    where: { siteId, isActive: true, ...(src.kitId ? { id: src.kitId } : { externalKey: src.kitExternalKey }) },
    include: { lines: true },
  });
  if (!kit) throw new StockError(404, 'KIT_NOT_FOUND', 'Consumption kit not found', {});
  const mult = src.kitQuantity ?? 1;
  assertMovementQuantity(mult);
  const requirements = aggregateRequirements(kit.lines.map((l) => ({ itemId: l.itemId, quantity: mulRound(l.quantity, mult, SCALE.quantity) })));
  for (const r of requirements) assertMovementQuantity(r.quantity);
  return { requirements, kitId: kit.id };
}

export type ConsumeInput = RequirementSource & {
  organizationId: string;
  siteId: string;
  actor: Actor;
  idempotencyKey: string;
  /** null for native (UI) consumption. */
  external: ExternalContext | null;
  mode: 'block' | 'warn';
  reason: string;
  notes?: string;
  /** Prefix for the stored reason in the audit trail and the idempotency scope. */
  scope?: string;
};

export function externalFields(ext: ExternalContext | null) {
  return {
    externalSource: ext?.source ?? null,
    externalRefType: ext?.refType ?? null,
    externalRefId: ext?.refId ?? null,
    externalGroupRef: ext?.groupRef ?? null,
    externalServiceRef: ext?.serviceRef ?? null,
  };
}

/** Decrement + 'out' ledger row + outbox events for one evaluated item. Shared with reservation commit. */
export async function recordOutMovement(
  tx: Tx,
  p: {
    organizationId: string;
    siteId: string;
    actor: Actor;
    item: { id: string; name: string; currentStock: number; minimumStock: number; unit: string; unitCost: number | null; consumptionUnitId: string | null };
    quantity: number;
    short: boolean;
    /** warn-mode / committed reservations: no `currentStock >= qty` guard. */
    unguarded: boolean;
    reason: string;
    notes: string;
    idempotencyKey: string;
    referenceType: string | null;
    referenceId: string | null;
    kitId: string | null;
    external: ReturnType<typeof externalFields>;
  },
): Promise<MovementSummary> {
  const updated = await tx.inventoryItem.updateMany({
    where: {
      id: p.item.id,
      siteId: p.siteId,
      // The tracking contract is re-asserted by the write itself (re-evaluated under the row lock).
      trackingType: 'QUANTITY',
      ...(p.unguarded ? {} : { currentStock: { gte: p.quantity } }),
    },
    data: { currentStock: { decrement: p.quantity } },
  });
  if (updated.count !== 1) {
    throw new StockError(409, 'INSUFFICIENT_STOCK', `${p.item.name}: stock changed during the operation`, {
      shortages: [{ itemId: p.item.id, name: p.item.name, required: p.quantity, available: p.item.currentStock, unit: p.item.unit }],
    });
  }
  const shortageNote = p.short
    ? ` [SHORTAGE: required ${p.quantity} ${p.item.unit}, available ${p.item.currentStock} ${p.item.unit}; insufficientStockMode=warn, operation completed]`
    : '';
  const row = await tx.inventoryTransaction.create({
    data: {
      siteId: p.siteId,
      itemId: p.item.id,
      type: 'out',
      quantity: p.quantity,
      unitCost: p.item.unitCost ?? null,
      reason: p.reason,
      performedById: p.actor.userId,
      externalActorRef: p.actor.externalActorRef ?? null,
      notes: `${p.notes}${shortageNote}`.slice(0, 2000),
      unitId: p.item.consumptionUnitId,
      quantityInBaseUnit: p.quantity,
      referenceType: p.referenceType,
      referenceId: p.referenceId,
      kitId: p.kitId,
      idempotencyKey: p.idempotencyKey,
      // Only an integration session writes an integration identity (reversal.ts authorizes against it).
      writtenByIntegrationId: p.external.externalSource ? (p.actor.integrationId ?? null) : null,
      ...p.external,
    },
  });
  await enqueueOutboxEvent(tx, {
    organizationId: p.organizationId,
    siteId: p.siteId,
    eventType: 'stock.movement.recorded',
    aggregateType: 'InventoryTransaction',
    aggregateId: row.id,
    payload: { movementId: row.id, itemId: row.itemId, type: row.type, quantity: row.quantity } as Prisma.InputJsonValue,
  });
  const after = subRound(p.item.currentStock, p.quantity, SCALE.quantity);
  if (after <= p.item.minimumStock && p.item.currentStock > p.item.minimumStock) {
    await enqueueOutboxEvent(tx, {
      organizationId: p.organizationId,
      siteId: p.siteId,
      eventType: 'stock.low',
      aggregateType: 'InventoryItem',
      aggregateId: p.item.id,
      payload: { itemId: p.item.id, currentStock: after, minimumStock: p.item.minimumStock } as Prisma.InputJsonValue,
    });
  }
  return toSummary(row);
}

export async function consumeStock(input: ConsumeInput): Promise<ConsumeResponse> {
  const scope = `${input.scope ?? 'consume'}:${input.siteId}`;
  // Hash of the NORMALIZED request (aggregated lines), so equivalent payloads replay and different ones are rejected.
  const hash = requestHash({
    lines: input.lines ? aggregateRequirements(input.lines).sort((a, b) => (a.itemId < b.itemId ? -1 : 1)) : undefined,
    kitExternalKey: input.kitExternalKey,
    kitId: input.kitId,
    kitQuantity: input.kitExternalKey || input.kitId ? input.kitQuantity ?? 1 : undefined,
    external: input.external,
    mode: input.mode,
    reason: input.reason,
    notes: input.notes ?? null,
  });
  return withIdempotency<ConsumeResponse>(input.organizationId, scope, input.idempotencyKey, hash, async (tx) => {
    const { requirements, kitId } = await expandRequirements(tx, input.siteId, input);
    if (requirements.length === 0) return { movements: [], shortages: [], replayed: false };

    await lockItems(tx, input.siteId, requirements.map((r) => r.itemId));
    const now = new Date();
    const ev = await evaluateRequirements(tx, input.siteId, requirements, input.mode, now);

    const movements: MovementSummary[] = [];
    for (const r of requirements) {
      const item = ev.items.get(r.itemId);
      // 'warn': a missing/inactive item is already in `shortages`; nothing to decrement, skip gracefully.
      if (!item) continue;
      const short = ev.shortIds.has(r.itemId);
      movements.push(
        await recordOutMovement(tx, {
          organizationId: input.organizationId,
          siteId: input.siteId,
          actor: input.actor,
          item,
          quantity: r.quantity,
          short,
          unguarded: short && input.mode === 'warn',
          reason: input.reason,
          notes: input.notes ?? (input.external ? `${input.external.source} ${input.external.refType}:${input.external.refId}` : 'Kit/manual consumption'),
          idempotencyKey: `${input.scope ?? 'consume'}:${input.idempotencyKey}:${r.itemId}`,
          referenceType: input.external?.refType ?? (kitId ? 'KIT' : null),
          referenceId: input.external?.refId ?? kitId,
          kitId,
          external: externalFields(input.external),
        }),
      );
    }
    await writeAuditLogInTx(tx, {
      organizationId: input.organizationId,
      siteId: input.siteId,
      actorUserId: input.actor.userId,
      actorType: input.actor.actorType,
      integrationId: input.actor.integrationId ?? null,
      action: 'stock.consumed',
      entityType: 'InventoryTransaction',
      entityId: movements[0]?.movementId ?? null,
      metadata: { movements: movements.length, shortages: ev.shortages.length, mode: input.mode, refType: input.external?.refType ?? null, ...actorAuditMeta(input.actor) } as Prisma.InputJsonValue,
    });
    return { movements, shortages: ev.shortages, replayed: false };
  });
}
