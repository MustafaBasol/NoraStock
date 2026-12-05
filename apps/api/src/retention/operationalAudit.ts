/**
 * NORASTOCK-012 operational audit retention.
 *
 * Classification (decided per event type, enforced by WHERE the row is stored, not by a filter that could be mistaken):
 *   PROTECTED   -> AuditLog (append-only trigger). Business and security evidence: stock/inventory/custody/financial actions, auth
 *                  and authorization changes, link / key / entitlement / subject-erasure events, migration attestations and cutover
 *                  evidence, rejected integration exchanges, service-identity creation, privacy evidence. NEVER deleted by this job
 *                  (the only deletion path stays the audited tenant purge).
 *   OPERATIONAL -> OperationalAuditEvent. High-frequency TECHNICAL events that carry no business or security decision of their own.
 *                  Today exactly one: `integration.service.session.established` (a SERVICE session was created; reuse writes none).
 *
 * Retention: events older than OPERATIONAL_AUDIT_RETENTION_DAYS are folded into OperationalAuditRollup (per UTC day x organization x
 * integration x action: count, first, last; no actor reference, no site) and deleted IN ONE STATEMENT, so a crash can neither lose
 * the count nor double-count it. Rollup rows live OPERATIONAL_AUDIT_ROLLUP_RETENTION_DAYS. The run ledger keeps 30 days.
 */
import prisma from '../db.js';
import { config } from '../config.js';
import { finishRun, heartbeat, JOB_OPERATIONAL_AUDIT, RUN_LEDGER_RETENTION_DAYS, safeErrorSummary, startRun, type RetentionMode } from './jobRuns.js';
import { RETENTION_BACKLOG_CAP, type CleanupSummary } from './serviceSessionCleanup.js';

export const OPERATIONAL_AUDIT_ACTIONS = ['integration.service.session.established'] as const;

export type OperationalRetentionOptions = {
  now?: Date;
  mode?: RetentionMode;
  retentionDays?: number;
  rollupRetentionDays?: number;
  batchSize?: number;
  maxBatches?: number;
  leaseSeconds?: number;
};

const DAY_MS = 86_400_000;

export async function countEligibleOperationalEvents(cutoff: Date): Promise<number> {
  const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM (SELECT 1 FROM "OperationalAuditEvent" WHERE "createdAt" < ${cutoff} LIMIT ${RETENTION_BACKLOG_CAP}) t`;
  return n;
}

/** Fold one bounded batch of old events into the daily rollup and delete them: a single statement (atomic). */
export async function rollupAndDeleteBatch(cutoff: Date, batchSize: number): Promise<{ deleted: number; rolledUp: number }> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${Math.trunc(config.RETENTION_LOCK_TIMEOUT_MS)}ms'`);
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${Math.trunc(config.RETENTION_STATEMENT_TIMEOUT_MS)}ms'`);
      const [row] = await tx.$queryRaw<{ deleted: number; rolled: number }[]>`
        WITH victims AS (
          SELECT id FROM "OperationalAuditEvent" WHERE "createdAt" < ${cutoff} ORDER BY "createdAt" LIMIT ${batchSize} FOR UPDATE SKIP LOCKED
        ), del AS (
          DELETE FROM "OperationalAuditEvent" e USING victims v WHERE e.id = v.id
          RETURNING e."createdAt", e."organizationId", e."integrationId", e.action
        ), agg AS (
          SELECT "createdAt"::date AS day, "organizationId", "integrationId", action, count(*) AS c, min("createdAt") AS f, max("createdAt") AS l
          FROM del GROUP BY 1, 2, 3, 4
        ), ins AS (
          INSERT INTO "OperationalAuditRollup" (day, "organizationId", "integrationId", action, "eventCount", "firstAt", "lastAt")
          SELECT day, "organizationId", "integrationId", action, c, f, l FROM agg
          ON CONFLICT (day, "organizationId", "integrationId", action) DO UPDATE SET
            "eventCount" = "OperationalAuditRollup"."eventCount" + EXCLUDED."eventCount",
            "firstAt" = LEAST("OperationalAuditRollup"."firstAt", EXCLUDED."firstAt"),
            "lastAt" = GREATEST("OperationalAuditRollup"."lastAt", EXCLUDED."lastAt")
          RETURNING 1
        )
        SELECT (SELECT count(*) FROM del)::int AS deleted, (SELECT count(*) FROM ins)::int AS rolled`;
      return { deleted: row?.deleted ?? 0, rolledUp: row?.rolled ?? 0 };
    },
    { timeout: config.RETENTION_STATEMENT_TIMEOUT_MS + 10_000 },
  );
}

async function pruneRollups(cutoffDay: Date, batchSize: number): Promise<number> {
  return prisma.$executeRaw`
    DELETE FROM "OperationalAuditRollup" r USING (
      SELECT day, "organizationId", "integrationId", action FROM "OperationalAuditRollup" WHERE day < ${cutoffDay}::date LIMIT ${batchSize}
    ) v WHERE r.day = v.day AND r."organizationId" = v."organizationId" AND r."integrationId" = v."integrationId" AND r.action = v.action`;
}

async function pruneRunLedger(cutoff: Date, batchSize: number): Promise<number> {
  return prisma.$executeRaw`
    DELETE FROM "RetentionJobRun" WHERE id IN (SELECT id FROM "RetentionJobRun" WHERE "startedAt" < ${cutoff} AND status <> 'RUNNING' LIMIT ${batchSize})`;
}

export async function retainOperationalAudit(opts: OperationalRetentionOptions = {}): Promise<CleanupSummary & { rowsRolledUp: number; rollupsPruned: number; ledgerPruned: number }> {
  const now = opts.now ?? new Date();
  const mode = opts.mode ?? (config.OPERATIONAL_AUDIT_RETENTION_MODE === 'dry-run' ? 'dry-run' : 'on');
  const retentionDays = opts.retentionDays ?? config.OPERATIONAL_AUDIT_RETENTION_DAYS;
  const rollupDays = opts.rollupRetentionDays ?? config.OPERATIONAL_AUDIT_ROLLUP_RETENTION_DAYS;
  const batchSize = opts.batchSize ?? config.RETENTION_BATCH_SIZE;
  const maxBatches = opts.maxBatches ?? config.RETENTION_MAX_BATCHES_PER_RUN;
  const summary = { job: JOB_OPERATIONAL_AUDIT, mode, skipped: false, runId: null as string | null, interruptedRuns: 0, batches: 0, rowsAffected: 0, backlogAfter: null as number | null, rowsRolledUp: 0, rollupsPruned: 0, ledgerPruned: 0 };
  const run = await startRun(JOB_OPERATIONAL_AUDIT, mode, opts.leaseSeconds ?? config.RETENTION_LEASE_SECONDS, now);
  if (!run) return { ...summary, skipped: true };
  summary.runId = run.id;
  summary.interruptedRuns = run.interrupted;
  const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);
  try {
    if (mode === 'dry-run') {
      summary.rowsAffected = await countEligibleOperationalEvents(cutoff);
      summary.backlogAfter = summary.rowsAffected;
    } else {
      for (let i = 0; i < maxBatches; i++) {
        const r = await rollupAndDeleteBatch(cutoff, batchSize);
        summary.batches += 1;
        summary.rowsAffected += r.deleted;
        summary.rowsRolledUp += r.rolledUp;
        await heartbeat(run.id, { batches: summary.batches, rowsAffected: summary.rowsAffected, rowsRolledUp: summary.rowsRolledUp });
        if (r.deleted < batchSize) break;
      }
      summary.backlogAfter = await countEligibleOperationalEvents(cutoff);
      summary.rollupsPruned = await pruneRollups(new Date(now.getTime() - rollupDays * DAY_MS), batchSize);
      summary.ledgerPruned = await pruneRunLedger(new Date(now.getTime() - RUN_LEDGER_RETENTION_DAYS * DAY_MS), batchSize);
    }
    await finishRun(run.id, { status: 'OK', batches: summary.batches, rowsAffected: summary.rowsAffected, rowsRolledUp: summary.rowsRolledUp, backlogAfter: summary.backlogAfter });
  } catch (err) {
    await finishRun(run.id, { status: 'FAILED', batches: summary.batches, rowsAffected: summary.rowsAffected, rowsRolledUp: summary.rowsRolledUp, error: safeErrorSummary(err) }).catch(() => undefined);
    throw err;
  }
  return summary;
}
