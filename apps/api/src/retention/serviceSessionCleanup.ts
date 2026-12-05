/**
 * NORASTOCK-012 service-session lifecycle: bounded deletion of EXPIRED integration SERVICE sessions.
 *
 * Eligibility (all required, evaluated by the database in the same statement that deletes):
 *   kind = 'SERVICE'  AND integrationId IS NOT NULL  AND tenantLinkId IS NOT NULL  AND expiresAt < now - SERVICE_SESSION_RETENTION_HOURS
 * Never eligible: PASSWORD / FEDERATED / DELEGATED sessions (user sessions), any session that has not expired, any session inside the
 * retention grace. Revoked or not does not matter once a session has expired: it can no longer authenticate (authenticate() rejects
 * `expiresAt < now`), and a deleted row fails closed as SESSION_INVALID, so deletion can never re-enable anything.
 * What is deliberately NOT touched (and why this is safe): IntegrationReplayGuard (assertion replay prevention; own purge by expiresAt),
 * RefreshTokenTombstone (user refresh-token theft detection; SERVICE sessions are not refreshable and create none), IntegrationKey /
 * IntegrationTenantLink revocation state (kept on their own rows), AuditLog (append-only), InventoryTransaction.externalActorRef
 * (copied at write time; no foreign key to AuthSession), the service User row (one per integration x organization, long-lived).
 *
 * Multi-worker safety: runs under a lease (jobRuns.startRun) AND every batch locks its victims with FOR UPDATE SKIP LOCKED.
 * Bounded: `batchSize` rows per transaction, at most `maxBatches` per run, lock_timeout 2 s, statement_timeout 30 s.
 */
import prisma from '../db.js';
import { config } from '../config.js';
import { finishRun, heartbeat, JOB_SERVICE_SESSIONS, safeErrorSummary, startRun, type RetentionMode } from './jobRuns.js';

export const RETENTION_BACKLOG_CAP = 100_000;

export type CleanupOptions = {
  now?: Date;
  mode?: RetentionMode;
  retentionHours?: number;
  batchSize?: number;
  maxBatches?: number;
  leaseSeconds?: number;
};

export type CleanupSummary = {
  job: string;
  mode: RetentionMode;
  skipped: boolean;
  runId: string | null;
  interruptedRuns: number;
  batches: number;
  /** on: rows deleted. dry-run: rows that would be deleted (bounded by RETENTION_BACKLOG_CAP). */
  rowsAffected: number;
  backlogAfter: number | null;
};

export function serviceSessionCutoff(now: Date, retentionHours: number): Date {
  return new Date(now.getTime() - retentionHours * 3_600_000);
}

export async function countEligibleServiceSessions(cutoff: Date): Promise<number> {
  const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM (
      SELECT 1 FROM "AuthSession"
      WHERE kind = 'SERVICE' AND "integrationId" IS NOT NULL AND "tenantLinkId" IS NOT NULL AND "expiresAt" < ${cutoff}
      LIMIT ${RETENTION_BACKLOG_CAP}
    ) t`;
  return n;
}

/** One bounded batch in its own short transaction. Returns the number of rows deleted. */
export async function deleteServiceSessionBatch(cutoff: Date, batchSize: number): Promise<number> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '2s'`);
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '30s'`);
      return tx.$executeRaw`
        WITH victims AS (
          SELECT id FROM "AuthSession"
          WHERE kind = 'SERVICE' AND "integrationId" IS NOT NULL AND "tenantLinkId" IS NOT NULL AND "expiresAt" < ${cutoff}
          ORDER BY "expiresAt"
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )
        DELETE FROM "AuthSession" s USING victims v WHERE s.id = v.id`;
    },
    { timeout: 40_000 },
  );
}

export async function cleanupServiceSessions(opts: CleanupOptions = {}): Promise<CleanupSummary> {
  const now = opts.now ?? new Date();
  const mode = opts.mode ?? (config.SERVICE_SESSION_CLEANUP_MODE === 'dry-run' ? 'dry-run' : 'on');
  const retentionHours = opts.retentionHours ?? config.SERVICE_SESSION_RETENTION_HOURS;
  const batchSize = opts.batchSize ?? config.RETENTION_BATCH_SIZE;
  const maxBatches = opts.maxBatches ?? config.RETENTION_MAX_BATCHES_PER_RUN;
  // Hard floor: never delete a session an access token for it could still be presented against.
  if (retentionHours * 3600 <= config.ACCESS_TOKEN_TTL_SECONDS) throw new Error('retentionHours must exceed ACCESS_TOKEN_TTL_SECONDS');
  const summary: CleanupSummary = { job: JOB_SERVICE_SESSIONS, mode, skipped: false, runId: null, interruptedRuns: 0, batches: 0, rowsAffected: 0, backlogAfter: null };
  const run = await startRun(JOB_SERVICE_SESSIONS, mode, opts.leaseSeconds ?? config.RETENTION_LEASE_SECONDS, now);
  if (!run) return { ...summary, skipped: true };
  summary.runId = run.id;
  summary.interruptedRuns = run.interrupted;
  const cutoff = serviceSessionCutoff(now, retentionHours);
  try {
    if (mode === 'dry-run') {
      summary.rowsAffected = await countEligibleServiceSessions(cutoff);
      summary.backlogAfter = summary.rowsAffected;
    } else {
      for (let i = 0; i < maxBatches; i++) {
        const deleted = await deleteServiceSessionBatch(cutoff, batchSize);
        summary.batches += 1;
        summary.rowsAffected += deleted;
        await heartbeat(run.id, { batches: summary.batches, rowsAffected: summary.rowsAffected });
        if (deleted < batchSize) break; // drained
      }
      summary.backlogAfter = await countEligibleServiceSessions(cutoff);
    }
    await finishRun(run.id, { status: 'OK', batches: summary.batches, rowsAffected: summary.rowsAffected, backlogAfter: summary.backlogAfter });
  } catch (err) {
    await finishRun(run.id, { status: 'FAILED', batches: summary.batches, rowsAffected: summary.rowsAffected, error: safeErrorSummary(err) }).catch(() => undefined);
    throw err;
  }
  return summary;
}
