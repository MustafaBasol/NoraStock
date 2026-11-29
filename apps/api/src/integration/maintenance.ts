/** Periodic maintenance jobs of the worker (also callable from tests). */
import prisma from '../db.js';
import { expireReservations } from '../services/consumption/reservations.js';

export type PruneResult = { replayGuards: number; launchCodes: number; idempotencyRecords: number; linkCodes: number; dispatchedOutbox: number };

export async function pruneExpired(now: Date = new Date()): Promise<PruneResult> {
  const day = 86_400_000;
  const [g, l, i, c, o] = await Promise.all([
    prisma.integrationReplayGuard.deleteMany({ where: { expiresAt: { lt: now } } }),
    prisma.launchCode.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - day) } } }),
    prisma.idempotencyRecord.deleteMany({ where: { expiresAt: { lt: now } } }),
    prisma.integrationLinkCode.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - 30 * day) } } }),
    prisma.outboxEvent.deleteMany({ where: { status: 'DISPATCHED', dispatchedAt: { lt: new Date(now.getTime() - 30 * day) } } }),
  ]);
  return { replayGuards: g.count, launchCodes: l.count, idempotencyRecords: i.count, linkCodes: c.count, dispatchedOutbox: o.count };
}

export async function runMaintenance(now: Date = new Date()) {
  const expired = await expireReservations(now);
  const pruned = await pruneExpired(now);
  return { expiredReservations: expired, pruned };
}
