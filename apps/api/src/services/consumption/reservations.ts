/**
 * Two-phase consumption: reserve → commit | release, plus the expiry sweeper.
 *
 * Concurrency: reserve takes `SELECT … FOR UPDATE` on the item rows (sorted),
 * computes availability = currentStock − ACTIVE unexpired reservations under
 * that lock, then inserts the rows — so concurrent reservations serialize per
 * item and can never oversubscribe. Commit/release/expiry all transition a
 * group with a conditional `updateMany` from ACTIVE, so each reservation is
 * fulfilled / released / expired at most once.
 */
import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { CommitResponse, ExternalContext, MovementSummary, ReleaseResponse, ReserveResponse } from '@norastock/contracts';
import prisma, { type Tx } from '../../db.js';
import { writeAuditLogInTx } from '../../audit/auditLog.js';
import { enqueueOutboxEvent } from '../../integration/outbox.js';
import { StockError, aggregateRequirements, evaluateRequirements, lockItems, lockKey, requestHash, actorAuditMeta, toSummary, withIdempotency, type Actor } from './common.js';
import { SCALE, sumExact } from '../../lib/decimalMath.js';
import { expandRequirements, externalFields, recordOutMovement, type RequirementSource } from './consume.js';

export type ReserveInput = RequirementSource & {
  organizationId: string;
  siteId: string;
  actor: Actor;
  idempotencyKey: string;
  external: ExternalContext | null;
  mode: 'block' | 'warn';
  expiresInSeconds: number;
};

/**
 * Idempotent reserve. A REPLAY returns the original lines but the group's
 * LIVE status (security review H1): a stored "ACTIVE" snapshot must never be
 * served for a group that has since been released, fulfilled or has expired,
 * otherwise a client would commit a dead reservation and fall back to an
 * unchecked consume. Callers seeing a non-ACTIVE replay must re-reserve under
 * a NEW idempotency key.
 */
export async function reserveStock(input: ReserveInput): Promise<ReserveResponse> {
  const res = await reserveStockOnce(input);
  if (!res.replayed) return res;
  return { ...res, status: await liveGroupStatus(input.siteId, res.reservationGroupId) };
}

export async function liveGroupStatus(siteId: string, groupId: string): Promise<ReserveResponse['status']> {
  const rows = await prisma.stockReservation.findMany({ where: { siteId, groupId }, select: { status: true, expiresAt: true } });
  if (rows.length === 0) return 'RELEASED';
  const now = Date.now();
  if (rows.every((r) => r.status === 'ACTIVE')) {
    return rows.some((r) => r.expiresAt && r.expiresAt.getTime() <= now) ? 'EXPIRED' : 'ACTIVE';
  }
  for (const st of ['FULFILLED', 'RELEASED', 'EXPIRED'] as const) {
    if (rows.some((r) => r.status === st)) return st;
  }
  return 'RELEASED';
}

async function reserveStockOnce(input: ReserveInput): Promise<ReserveResponse> {
  const hash = requestHash({
    lines: input.lines ? aggregateRequirements(input.lines).sort((a, b) => (a.itemId < b.itemId ? -1 : 1)) : undefined,
    kitExternalKey: input.kitExternalKey,
    kitId: input.kitId,
    kitQuantity: input.kitExternalKey || input.kitId ? input.kitQuantity ?? 1 : undefined,
    external: input.external,
    mode: input.mode,
    expiresInSeconds: input.expiresInSeconds,
  });
  return withIdempotency<ReserveResponse>(input.organizationId, `reserve:${input.siteId}`, input.idempotencyKey, hash, async (tx) => {
    const { requirements } = await expandRequirements(tx, input.siteId, input);
    await lockItems(tx, input.siteId, requirements.map((r) => r.itemId));
    const now = new Date();
    const ev = await evaluateRequirements(tx, input.siteId, requirements, input.mode, now);
    const groupId = randomUUID();
    const expiresAt = new Date(now.getTime() + input.expiresInSeconds * 1000);
    const lines: ReserveResponse['lines'] = [];
    for (const r of requirements) {
      if (!ev.items.has(r.itemId)) continue; // warn mode, missing item: reported in shortages
      const row = await tx.stockReservation.create({
        data: {
          siteId: input.siteId,
          itemId: r.itemId,
          quantity: r.quantity,
          groupId,
          status: 'ACTIVE',
          externalSource: input.external?.source ?? null,
          externalRefType: input.external?.refType ?? null,
          externalRefId: input.external?.refId ?? null,
          externalGroupRef: input.external?.groupRef ?? null,
          externalServiceRef: input.external?.serviceRef ?? null,
          idempotencyKey: `reserve:${input.idempotencyKey}:${r.itemId}`,
          expiresAt,
          createdById: input.actor.userId,
        },
      });
      lines.push({ reservationId: row.id, itemId: row.itemId, quantity: row.quantity });
    }
    await writeAuditLogInTx(tx, {
      organizationId: input.organizationId,
      siteId: input.siteId,
      actorUserId: input.actor.userId,
      actorType: input.actor.actorType,
      integrationId: input.actor.integrationId ?? null,
      action: 'stock.reserved',
      entityType: 'StockReservation',
      entityId: groupId,
      metadata: { lines: lines.length, shortages: ev.shortages.length } as Prisma.InputJsonValue,
    });
    return { reservationGroupId: groupId, status: 'ACTIVE', lines, shortages: ev.shortages, replayed: false };
  });
}

type GroupScope = { organizationId: string; siteId: string; groupId: string; requiredSource: string | null };

async function loadGroup(tx: Tx, s: GroupScope) {
  // Row locks on the reservation rows serialize commit/release of the same group.
  await tx.$queryRaw`SELECT id FROM "StockReservation" WHERE "groupId" = ${s.groupId} AND "siteId" = ${s.siteId} ORDER BY id FOR UPDATE`;
  const rows = await tx.stockReservation.findMany({ where: { groupId: s.groupId, siteId: s.siteId }, orderBy: { id: 'asc' } });
  // A group of another source (native / other integration) is indistinguishable from a missing one.
  if (rows.length === 0 || rows.some((r) => (r.externalSource ?? null) !== s.requiredSource)) {
    throw new StockError(404, 'RESERVATION_NOT_FOUND', 'Reservation not found', {});
  }
  return rows;
}

function groupStatus(rows: Array<{ status: string }>): ReserveResponse['status'] {
  const st = new Set(rows.map((r) => r.status));
  if (st.size === 1) return rows[0]!.status as ReserveResponse['status'];
  return st.has('ACTIVE') ? 'ACTIVE' : (rows[0]!.status as ReserveResponse['status']);
}

export async function commitReservation(input: GroupScope & { actor: Actor; idempotencyKey: string }): Promise<CommitResponse> {
  const hash = requestHash({ groupId: input.groupId });
  return withIdempotency<CommitResponse>(input.organizationId, `commit:${input.siteId}`, input.idempotencyKey, hash, async (tx) => {
    const rows = await loadGroup(tx, input);
    const status = groupStatus(rows);
    if (status === 'FULFILLED') {
      // Exactly once: a second commit (new key, same group) returns the original movements.
      const done = await tx.inventoryTransaction.findMany({ where: { siteId: input.siteId, referenceType: 'RESERVATION', referenceId: input.groupId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
      return { reservationGroupId: input.groupId, movements: done.map(toSummary), replayed: true };
    }
    if (status !== 'ACTIVE') throw new StockError(409, 'RESERVATION_NOT_ACTIVE', `Reservation is ${status}`, { status });
    const now = new Date();
    if (rows.some((r) => r.expiresAt && r.expiresAt <= now)) {
      await tx.stockReservation.updateMany({ where: { groupId: input.groupId, siteId: input.siteId, status: 'ACTIVE' }, data: { status: 'EXPIRED', closedAt: now } });
      throw new StockError(409, 'RESERVATION_EXPIRED', 'Reservation expired', {});
    }
    const claimed = await tx.stockReservation.updateMany({
      where: { groupId: input.groupId, siteId: input.siteId, status: 'ACTIVE', OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      data: { status: 'FULFILLED', closedAt: now },
    });
    if (claimed.count !== rows.length) throw new StockError(409, 'RESERVATION_NOT_ACTIVE', 'Reservation changed concurrently', {});

    const byItem = new Map<string, number>();
    for (const r of rows) byItem.set(r.itemId, sumExact([byItem.get(r.itemId) ?? 0, r.quantity], SCALE.quantity));
    const itemIds = [...byItem.keys()];
    await lockItems(tx, input.siteId, itemIds);
    const items = await tx.inventoryItem.findMany({
      where: { id: { in: itemIds }, siteId: input.siteId },
      select: { id: true, name: true, currentStock: true, minimumStock: true, unit: true, unitCost: true, consumptionUnitId: true, trackingType: true },
    });
    const first = rows[0]!;
    const ext: ExternalContext | null = first.externalSource
      ? {
          source: first.externalSource,
          refType: first.externalRefType ?? 'reservation',
          refId: first.externalRefId ?? input.groupId,
          ...(first.externalGroupRef ? { groupRef: first.externalGroupRef } : {}),
          ...(first.externalServiceRef ? { serviceRef: first.externalServiceRef } : {}),
        }
      : null;
    const movements: MovementSummary[] = [];
    for (const item of items.sort((a, b) => (a.id < b.id ? -1 : 1))) {
      if (item.trackingType !== 'QUANTITY') {
        throw new StockError(422, 'TRACKED_ITEM_NOT_AUTO_CONSUMABLE', `${item.name} is no longer auto-consumable`, { items: [{ itemId: item.id, name: item.name, trackingType: item.trackingType }] });
      }
      const qty = byItem.get(item.id)!;
      // Reserved quantity was promised at reserve time (the synchronous refusal point); commit never refuses on stock,
      // it records a shortage note if native adjustments reduced stock below the promise since.
      movements.push(
        await recordOutMovement(tx, {
          organizationId: input.organizationId,
          siteId: input.siteId,
          actor: input.actor,
          item,
          quantity: qty,
          short: item.currentStock < qty,
          unguarded: true,
          reason: 'reservation_committed',
          notes: ext ? `${ext.source} ${ext.refType}:${ext.refId} (reservation ${input.groupId})` : `Reservation ${input.groupId}`,
          idempotencyKey: `commit:${input.groupId}:${item.id}`,
          referenceType: 'RESERVATION',
          referenceId: input.groupId,
          kitId: null,
          external: externalFields(ext),
        }),
      );
    }
    await writeAuditLogInTx(tx, {
      organizationId: input.organizationId,
      siteId: input.siteId,
      actorUserId: input.actor.userId,
      actorType: input.actor.actorType,
      integrationId: input.actor.integrationId ?? null,
      action: 'stock.reservation.committed',
      entityType: 'StockReservation',
      entityId: input.groupId,
      metadata: { movements: movements.length, ...actorAuditMeta(input.actor) } as Prisma.InputJsonValue,
    });
    return { reservationGroupId: input.groupId, movements, replayed: false };
  });
}

export async function releaseReservation(input: GroupScope & { actor: Actor; idempotencyKey: string }): Promise<ReleaseResponse> {
  const hash = requestHash({ groupId: input.groupId });
  return withIdempotency<ReleaseResponse>(input.organizationId, `release:${input.siteId}`, input.idempotencyKey, hash, async (tx) => {
    const rows = await loadGroup(tx, input);
    const status = groupStatus(rows);
    if (status === 'FULFILLED') throw new StockError(409, 'RESERVATION_ALREADY_FULFILLED', 'Reservation was already committed', {});
    if (status !== 'ACTIVE') return { reservationGroupId: input.groupId, status: status as ReleaseResponse['status'], replayed: true };
    await tx.stockReservation.updateMany({ where: { groupId: input.groupId, siteId: input.siteId, status: 'ACTIVE' }, data: { status: 'RELEASED', closedAt: new Date() } });
    await writeAuditLogInTx(tx, {
      organizationId: input.organizationId,
      siteId: input.siteId,
      actorUserId: input.actor.userId,
      actorType: input.actor.actorType,
      integrationId: input.actor.integrationId ?? null,
      action: 'stock.reservation.released',
      entityType: 'StockReservation',
      entityId: input.groupId,
      metadata: actorAuditMeta(input.actor) as Prisma.InputJsonValue,
    });
    return { reservationGroupId: input.groupId, status: 'RELEASED', replayed: false };
  });
}

/** Native (UI) release by an authorized user; any source. Idempotent. */
export async function releaseReservationNative(input: { organizationId: string; siteId: string; groupId: string; actor: Actor }): Promise<ReleaseResponse> {
  return prisma.$transaction(async (tx) => {
    await lockKey(tx, `reservation-group`, input.groupId);
    await tx.$queryRaw`SELECT id FROM "StockReservation" WHERE "groupId" = ${input.groupId} AND "siteId" = ${input.siteId} ORDER BY id FOR UPDATE`;
    const rows = await tx.stockReservation.findMany({ where: { groupId: input.groupId, siteId: input.siteId } });
    if (rows.length === 0) throw new StockError(404, 'RESERVATION_NOT_FOUND', 'Reservation not found', {});
    const status = groupStatus(rows);
    if (status === 'FULFILLED') throw new StockError(409, 'RESERVATION_ALREADY_FULFILLED', 'Reservation was already committed', {});
    if (status !== 'ACTIVE') return { reservationGroupId: input.groupId, status: status as ReleaseResponse['status'], replayed: true };
    await tx.stockReservation.updateMany({ where: { groupId: input.groupId, siteId: input.siteId, status: 'ACTIVE' }, data: { status: 'RELEASED', closedAt: new Date() } });
    await writeAuditLogInTx(tx, {
      organizationId: input.organizationId,
      siteId: input.siteId,
      actorUserId: input.actor.userId,
      actorType: input.actor.actorType,
      action: 'stock.reservation.released',
      entityType: 'StockReservation',
      entityId: input.groupId,
    });
    return { reservationGroupId: input.groupId, status: 'RELEASED', replayed: false };
  });
}

/** Sweeper: ACTIVE reservations past expiresAt → EXPIRED. Returns the number of rows closed. */
export async function expireReservations(now: Date = new Date()): Promise<number> {
  const r = await prisma.stockReservation.updateMany({
    where: { status: 'ACTIVE', expiresAt: { lte: now } },
    data: { status: 'EXPIRED', closedAt: now },
  });
  return r.count;
}
