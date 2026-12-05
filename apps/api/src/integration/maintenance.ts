/** Periodic maintenance jobs of the worker (also callable from tests). */
import prisma from '../db.js';
import { pruneRefreshTombstones } from '../auth/sessions.js';
import { purgeEmailOutbox } from '../platform/emailOutbox.js';
import { isRecoveryPending } from '../recovery/state.js';
import { expireReservations } from '../services/consumption/reservations.js';

export type PruneResult = { replayGuards: number; launchCodes: number; idempotencyRecords: number; linkCodes: number; dispatchedOutbox: number; refreshTombstones: number };

export async function pruneExpired(now: Date = new Date()): Promise<PruneResult> {
  const day = 86_400_000;
  const [g, l, i, c, o, t] = await Promise.all([
    prisma.integrationReplayGuard.deleteMany({ where: { expiresAt: { lt: now } } }),
    prisma.launchCode.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - day) } } }),
    prisma.idempotencyRecord.deleteMany({ where: { expiresAt: { lt: now } } }),
    prisma.integrationLinkCode.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - 30 * day) } } }),
    prisma.outboxEvent.deleteMany({ where: { status: 'DISPATCHED', dispatchedAt: { lt: new Date(now.getTime() - 30 * day) } } }),
    pruneRefreshTombstones(now),
  ]);
  return { replayGuards: g.count, launchCodes: l.count, idempotencyRecords: i.count, linkCodes: c.count, dispatchedOutbox: o.count, refreshTombstones: t };
}

export async function runMaintenance(now: Date = new Date()) {
  // S5: while a restore is unverified (or detected at runtime) nothing is expired / pruned: the restored rows are evidence until verification.
  if (isRecoveryPending()) {
    return { expiredReservations: 0, pruned: { replayGuards: 0, launchCodes: 0, idempotencyRecords: 0, linkCodes: 0, dispatchedOutbox: 0, refreshTombstones: 0 } satisfies PruneResult, email: { deleted: 0, scrubbed: 0 }, paused: true as const };
  }
  const expired = await expireReservations(now);
  const pruned = await pruneExpired(now);
  const email = await purgeEmailOutbox(now);
  return { expiredReservations: expired, pruned, email, paused: false as const };
}
