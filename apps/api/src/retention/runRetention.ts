/** NORASTOCK-012: the worker's retention tick (also the CLI's entry point). Each job is independent: one failing never blocks the other. */
import { config } from '../config.js';
import { logger } from '../logger.js';
import { safeErrorSummary } from './jobRuns.js';
import { retainOperationalAudit } from './operationalAudit.js';
import { cleanupDelegatedSessions, cleanupServiceSessions } from './serviceSessionCleanup.js';

export type RetentionTick = {
  serviceSessions: Awaited<ReturnType<typeof cleanupServiceSessions>> | { error: string } | { off: true };
  delegatedSessions: Awaited<ReturnType<typeof cleanupDelegatedSessions>> | { error: string } | { off: true };
  operationalAudit: Awaited<ReturnType<typeof retainOperationalAudit>> | { error: string } | { off: true };
};

export async function runRetention(over: { dryRun?: boolean; maxBatches?: number } = {}): Promise<RetentionTick> {
  const forced = over.dryRun ? ('dry-run' as const) : undefined;
  const tick = {} as RetentionTick;
  if (config.SERVICE_SESSION_CLEANUP_MODE === 'off' && !forced) tick.serviceSessions = { off: true };
  else {
    tick.serviceSessions = await cleanupServiceSessions({ mode: forced, maxBatches: over.maxBatches }).catch((e: Error) => {
      const error = safeErrorSummary(e);
      logger.error({ err: error, job: 'service-session-cleanup' }, 'retention job failed');
      return { error };
    });
  }
  if (config.DELEGATED_SESSION_CLEANUP_MODE === 'off' && !forced) tick.delegatedSessions = { off: true };
  else {
    tick.delegatedSessions = await cleanupDelegatedSessions({ mode: forced, maxBatches: over.maxBatches }).catch((e: Error) => {
      const error = safeErrorSummary(e);
      logger.error({ err: error, job: 'delegated-session-cleanup' }, 'retention job failed');
      return { error };
    });
  }
  if (config.OPERATIONAL_AUDIT_RETENTION_MODE === 'off' && !forced) tick.operationalAudit = { off: true };
  else {
    tick.operationalAudit = await retainOperationalAudit({ mode: forced, maxBatches: over.maxBatches }).catch((e: Error) => {
      const error = safeErrorSummary(e);
      logger.error({ err: error, job: 'operational-audit-retention' }, 'retention job failed');
      return { error };
    });
  }
  return tick;
}
