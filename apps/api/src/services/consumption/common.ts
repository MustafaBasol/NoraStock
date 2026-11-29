/**
 * Shared building blocks of the generic consumption service.
 *
 * Ported from NoraMedi server/src/services/treatmentStockDeduction.ts @35fe2b53
 * (aggregation, tracked-item gate, shortage evaluation, block/warn modes,
 * guarded `updateMany` depletion, one 'out' movement per item, shortage note).
 * Adaptations: clinicId→siteId; treatment/procedure/package links → opaque
 * `external*` references; idempotency via IdempotencyRecord + per-movement
 * idempotencyKey; reservations count against availability.
 *
 * AUTHORIZATION BOUNDARY: this service enforces tenant/site scope (the caller
 * resolves and passes a server-verified siteId) and the integration's own
 * boundaries (external source, linked sites). WHO may complete a treatment or
 * consume a material clinically remains the integrated product's
 * responsibility; NoraStock only requires the caller's site role to hold
 * `inventory.read` (federated service context).
 */
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { MovementSummary, Shortage } from '@norastock/contracts';
import prisma, { type Tx } from '../../db.js';
import { HttpError } from '../../http/errors.js';

export const TRACKING_QUANTITY = 'QUANTITY';
export const SHORTAGE_NOTE_MARKER = '[SHORTAGE';
export const IDEMPOTENCY_TTL_MS = 90 * 86_400_000;

/** HttpError whose body carries extra top-level fields (contract: `{ code, shortages }`). */
export class StockError extends HttpError {
  constructor(status: number, code: string, message: string, public readonly body: Record<string, unknown> = {}) {
    super(status, code, message);
  }
}

export type Actor = {
  userId: string;
  actorType: 'USER' | 'INTEGRATION' | 'INTEGRATION_SERVICE' | 'API_KEY';
  integrationId?: string | null;
  /** INTEGRATION_SERVICE only: opaque reference of the human the product acts for (`act` claim). Attribution, never identity. */
  externalActorRef?: string | null;
};

/** Audit metadata fragment that makes a service write read as "<integration> service on behalf of <ref>". */
export function actorAuditMeta(actor: Actor): Record<string, unknown> {
  return actor.actorType === 'INTEGRATION_SERVICE' ? { service: true, onBehalfOf: actor.externalActorRef ?? null } : {};
}

export type Requirement = { itemId: string; quantity: number };

export function aggregateRequirements(reqs: Requirement[]): Requirement[] {
  const byItem = new Map<string, Requirement>();
  for (const r of reqs) {
    if (!Number.isFinite(r.quantity) || r.quantity <= 0) continue;
    const cur = byItem.get(r.itemId);
    if (cur) cur.quantity += r.quantity;
    else byItem.set(r.itemId, { ...r });
  }
  return [...byItem.values()];
}

export type ItemRow = {
  id: string;
  name: string;
  currentStock: number;
  minimumStock: number;
  unit: string;
  unitCost: number | null;
  consumptionUnitId: string | null;
  trackingType: string;
};

export const ITEM_SELECT = { id: true, name: true, currentStock: true, minimumStock: true, unit: true, unitCost: true, consumptionUnitId: true, trackingType: true } as const;

export async function lockItems(tx: Tx, siteId: string, itemIds: string[]): Promise<void> {
  if (itemIds.length === 0) return;
  // Deterministic order → no lock-order deadlocks between concurrent multi-item requests.
  await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE id = ANY(${itemIds}::text[]) AND "siteId" = ${siteId} ORDER BY id FOR UPDATE`;
}

export async function lockKey(tx: Tx, scope: string, key: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${scope}|${key}`}, 0))`;
}

/** Quantity currently promised to ACTIVE, unexpired reservations, per item. */
export async function reservedByItem(tx: Tx, siteId: string, itemIds: string[], now: Date, excludeGroupId?: string): Promise<Map<string, number>> {
  const rows = await tx.stockReservation.groupBy({
    by: ['itemId'],
    where: {
      siteId,
      itemId: { in: itemIds },
      status: 'ACTIVE',
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      ...(excludeGroupId ? { groupId: { not: excludeGroupId } } : {}),
    },
    _sum: { quantity: true },
  });
  return new Map(rows.map((r) => [r.itemId, r._sum.quantity ?? 0]));
}

export type Evaluation = {
  items: Map<string, ItemRow>;
  shortages: Shortage[];
  shortIds: Set<string>;
  available: Map<string, number>;
};

/** Tracked-item gate (before any write, in every mode) + shortage evaluation against availability. */
export async function evaluateRequirements(tx: Tx, siteId: string, reqs: Requirement[], mode: 'block' | 'warn', now: Date): Promise<Evaluation> {
  const ids = reqs.map((r) => r.itemId);
  const items = (await tx.inventoryItem.findMany({ where: { id: { in: ids }, siteId, isActive: true }, select: ITEM_SELECT })) as ItemRow[];
  const itemById = new Map(items.map((i) => [i.id, i]));

  const tracked = reqs
    .map((r) => itemById.get(r.itemId))
    .filter((i): i is ItemRow => !!i && i.trackingType !== TRACKING_QUANTITY)
    .map((i) => ({ itemId: i.id, name: i.name, trackingType: i.trackingType }));
  if (tracked.length > 0) {
    throw new StockError(
      422,
      'TRACKED_ITEM_NOT_AUTO_CONSUMABLE',
      `LOT/SERIAL tracked items cannot be consumed automatically: ${tracked.map((t) => `${t.name} (${t.trackingType})`).join(', ')}. Stock was not changed.`,
      { items: tracked },
    );
  }

  const reserved = await reservedByItem(tx, siteId, ids, now);
  const available = new Map<string, number>();
  const shortages: Shortage[] = [];
  for (const r of reqs) {
    const item = itemById.get(r.itemId);
    const avail = item ? item.currentStock - (reserved.get(r.itemId) ?? 0) : 0;
    available.set(r.itemId, avail);
    if (!item || avail < r.quantity) {
      shortages.push({ itemId: r.itemId, name: item?.name ?? 'Stock item', required: r.quantity, available: avail, unit: item?.unit ?? '' });
    }
  }
  if (shortages.length > 0 && mode === 'block') {
    throw new StockError(409, 'INSUFFICIENT_STOCK', shortages.map((s) => `${s.name}: required ${s.required} ${s.unit}, available ${s.available} ${s.unit}`).join('; '), { shortages });
  }
  return { items: itemById, shortages, shortIds: new Set(shortages.map((s) => s.itemId)), available };
}

export function toSummary(t: { id: string; itemId: string; type: string; quantity: number; unitCost: number | null; notes: string | null; createdAt: Date }): MovementSummary {
  return {
    movementId: t.id,
    itemId: t.itemId,
    type: t.type as MovementSummary['type'],
    quantity: t.quantity,
    unitCost: t.unitCost,
    shortage: (t.notes ?? '').includes(SHORTAGE_NOTE_MARKER),
    createdAt: t.createdAt.toISOString(),
  };
}

function stable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([, x]) => x !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, x]) => [k, stable(x)]),
    );
  }
  return v;
}
export function requestHash(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(stable(payload))).digest('hex');
}

/**
 * Request-level idempotency. Same (org, scope, key) is serialized by an
 * advisory lock; a replay returns the stored response with `replayed: true`,
 * the same key with a different payload → 409 IDEMPOTENCY_KEY_REUSED.
 * Failed requests (409/422) store nothing, so they can be retried.
 */
export async function withIdempotency<T extends { replayed: boolean }>(
  organizationId: string,
  scope: string,
  key: string,
  hash: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await lockKey(tx, `${organizationId}|${scope}`, key);
      const existing = await tx.idempotencyRecord.findUnique({ where: { organizationId_scope_key: { organizationId, scope, key } } });
      if (existing) {
        if (existing.requestHash !== hash) {
          throw new StockError(409, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency key was already used with a different request', {});
        }
        return { ...(existing.responseBody as unknown as T), replayed: true };
      }
      const result = await fn(tx);
      await tx.idempotencyRecord.create({
        data: {
          organizationId,
          scope,
          key,
          requestHash: hash,
          statusCode: 200,
          responseBody: { ...result, replayed: false } as unknown as Prisma.InputJsonValue,
          expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
        },
      });
      return result;
    },
    { maxWait: 10_000, timeout: 30_000 },
  );
}
