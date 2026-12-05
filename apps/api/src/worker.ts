// NoraStock background worker: outbox dispatcher + periodic maintenance
// (reservation expiry, pruning of replay guards / launch codes / idempotency records).
import { writeFile } from 'node:fs/promises';

process.env.NORASTOCK_PROCESS_NAME ??= 'norastock-worker';
const { logger } = await import('./logger.js');
const { config } = await import('./config.js');
const { default: prisma } = await import('./db.js');
const { dispatchOutboxBatch } = await import('./integration/outboxDispatcher.js');
const { processEmailOutbox } = await import('./platform/emailOutbox.js');
const { getMailProvider } = await import('./platform/mail.js');
const { runMaintenance } = await import('./integration/maintenance.js');
const { runRetention } = await import('./retention/runRetention.js');

// Fail fast on an unusable mail configuration (e.g. log provider in production).
getMailProvider();

// Restore fence: refuse to schedule ANY job when the database is not the one the independent boot ledger describes (restored / foreign).
const { runStartupFence, heartbeatOnce } = await import('./recovery/fence.js');
const { isRecoveryPending } = await import('./recovery/state.js');
await runStartupFence('norastock-worker');
// The worker is the single periodic writer of the boot ledger (watermark heartbeat). A mismatch while running (database swapped / restored
// under a live worker) is fatal: fail closed rather than keep delivering with a database the ledger does not recognise.
const recoveryHeartbeat = async () => {
  try {
    const r = await heartbeatOnce();
    if (!r.verdict.ok) {
      console.error(`[FATAL] norastock-worker stops: ${r.verdict.code}: ${r.verdict.reasons.join('; ')}. See docs/operations/restore-fence.md`);
      process.exit(1);
    }
  } catch (err) {
    logger.error({ err: (err as Error).message }, 'recovery heartbeat failed');
  }
};
void recoveryHeartbeat();
setInterval(() => void recoveryHeartbeat(), config.RECOVERY_HEARTBEAT_SECONDS * 1000).unref();

const MAINTENANCE_INTERVAL_MS = 60_000;

// Container healthcheck: a heartbeat file touched while the event loop is alive (worker has no HTTP port).
const HEARTBEAT_FILE = process.env.WORKER_HEARTBEAT_FILE ?? '/tmp/norastock-worker.heartbeat';
const beat = () => writeFile(HEARTBEAT_FILE, String(Date.now())).catch(() => undefined);
void beat();
setInterval(() => void beat(), 15_000).unref();
let stopping = false;
let inFlight: Promise<unknown> = Promise.resolve();
const timers = new Set<NodeJS.Timeout>();

function loop(name: string, intervalMs: number, job: () => Promise<unknown>) {
  const tick = () => {
    if (stopping) return;
    inFlight = job()
      .catch((err) => logger.error({ err: (err as Error).message, job: name }, 'worker job failed'))
      .finally(() => {
        if (stopping) return;
        const t = setTimeout(tick, intervalMs);
        timers.add(t);
        t.unref?.();
      });
  };
  tick();
}

loop('outbox', config.OUTBOX_POLL_MS, async () => {
  // Drain while full batches keep coming, then sleep.
  for (let i = 0; i < 20 && !stopping; i++) {
    const r = await dispatchOutboxBatch({ batchSize: 25 });
    if (r.claimed < 25) break;
  }
});
loop('email', config.OUTBOX_POLL_MS, async () => {
  for (let i = 0; i < 20 && !stopping; i++) {
    const r = await processEmailOutbox({ limit: 25 });
    if (r.claimed < 25) break;
  }
});
loop('maintenance', MAINTENANCE_INTERVAL_MS, async () => {
  if (isRecoveryPending()) return; // S5: no mutating maintenance while a restore is unverified / detected
  const r = await runMaintenance();
  if (r.expiredReservations > 0) logger.info(r, 'maintenance');
});

if (config.SERVICE_SESSION_CLEANUP_MODE !== 'on' || config.OPERATIONAL_AUDIT_RETENTION_MODE !== 'on' || config.DELEGATED_SESSION_CLEANUP_MODE !== 'on') {
  logger.warn({ serviceSessions: config.SERVICE_SESSION_CLEANUP_MODE, delegatedSessions: config.DELEGATED_SESSION_CLEANUP_MODE, operationalAudit: config.OPERATIONAL_AUDIT_RETENTION_MODE }, 'retention is not fully enabled: session / operational audit growth is unbounded until all three are `on`');
}
// NORASTOCK-012: bounded cleanup of expired SERVICE sessions + operational audit retention (lease-protected, multi-worker safe).
loop('retention', config.RETENTION_INTERVAL_MS, async () => {
  if (isRecoveryPending()) return; // S5
  const r = await runRetention();
  const s = r.serviceSessions;
  const d = r.delegatedSessions;
  const a = r.operationalAudit;
  const touched = ('rowsAffected' in s && s.rowsAffected > 0) || ('rowsAffected' in d && d.rowsAffected > 0) || ('rowsAffected' in a && a.rowsAffected > 0);
  if (touched) logger.info({ serviceSessions: s, delegatedSessions: d, operationalAudit: a }, 'retention');
});

async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'NoraStock worker shutting down');
  for (const t of timers) clearTimeout(t);
  try {
    await Promise.race([inFlight, new Promise((r) => setTimeout(r, 15_000))]);
  } finally {
    await prisma.$disconnect().catch(() => undefined);
    process.exit(0);
  }
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
logger.info('NoraStock worker started (outbox dispatcher, maintenance)');
