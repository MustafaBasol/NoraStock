/**
 * NORASTOCK-012 retention-job run ledger: lease (singleton across workers), heartbeat, interruption recovery and the data source
 * of the cleanup metrics. One RetentionJobRun row per run.
 *
 * Singleton: starting a run takes `pg_try_advisory_xact_lock(job)` for the few statements of the start transaction; a run is only
 * started when no RUNNING row of that job has a fresh heartbeat. A crashed worker leaves a RUNNING row whose heartbeat stops: after
 * `leaseSeconds` the next starter marks it INTERRUPTED and takes over (cleanups are predicate-based and idempotent, so nothing else
 * needs recovering: the remaining eligible rows are simply picked up).
 */
import prisma from '../db.js';

export const JOB_SERVICE_SESSIONS = 'service-session-cleanup';
export const JOB_OPERATIONAL_AUDIT = 'operational-audit-retention';
export const JOB_DELEGATED_SESSIONS = 'delegated-session-cleanup';
export type RetentionJob = typeof JOB_SERVICE_SESSIONS | typeof JOB_OPERATIONAL_AUDIT | typeof JOB_DELEGATED_SESSIONS;
export type RetentionMode = 'on' | 'dry-run';

/** Run-ledger rows older than this are deleted by the audit-retention job. */
export const RUN_LEDGER_RETENTION_DAYS = 30;

export async function startRun(job: RetentionJob, mode: RetentionMode, leaseSeconds: number, now: Date = new Date()): Promise<{ id: string; interrupted: number } | null> {
  return prisma.$transaction(async (tx) => {
    const [{ locked }] = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext(${`norastock:retention:${job}`})) AS locked`;
    if (!locked) return null;
    const staleBefore = new Date(now.getTime() - leaseSeconds * 1000);
    const interrupted = (await tx.retentionJobRun.updateMany({
      where: { job, status: 'RUNNING', heartbeatAt: { lt: staleBefore } },
      data: { status: 'INTERRUPTED', finishedAt: now, error: 'lease expired (worker stopped before finishing)' },
    })).count;
    if ((await tx.retentionJobRun.count({ where: { job, status: 'RUNNING' } })) > 0) return null; // a live run exists
    const run = await tx.retentionJobRun.create({ data: { job, mode, status: 'RUNNING', startedAt: now, heartbeatAt: now } });
    return { id: run.id, interrupted };
  });
}

export async function heartbeat(runId: string, progress: { batches: number; rowsAffected: number; rowsRolledUp?: number }): Promise<void> {
  // Only a run that still owns its lease may report progress (a taken-over run must not overwrite its INTERRUPTED state).
  await prisma.retentionJobRun.updateMany({ where: { id: runId, status: 'RUNNING' }, data: { heartbeatAt: new Date(), ...progress } });
}

export async function finishRun(runId: string, outcome: { status: 'OK' | 'FAILED'; batches: number; rowsAffected: number; rowsRolledUp?: number; backlogAfter?: number | null; error?: string | null }): Promise<void> {
  await prisma.retentionJobRun.updateMany({
    where: { id: runId, status: 'RUNNING' },
    data: {
      status: outcome.status,
      finishedAt: new Date(),
      heartbeatAt: new Date(),
      batches: outcome.batches,
      rowsAffected: outcome.rowsAffected,
      rowsRolledUp: outcome.rowsRolledUp ?? 0,
      backlogAfter: outcome.backlogAfter ?? null,
      error: outcome.error ? outcome.error.slice(0, 200) : null,
    },
  });
}

/** Error class + code only: driver messages can embed the statement text and parameter values, so they are never stored or logged. */
export function safeErrorSummary(err: unknown): string {
  const e = err as { name?: string; code?: string; meta?: { code?: string } };
  const code = e?.meta?.code ?? e?.code;
  return `${e?.name ?? 'Error'}${code ? `:${code}` : ''}`.slice(0, 100);
}
