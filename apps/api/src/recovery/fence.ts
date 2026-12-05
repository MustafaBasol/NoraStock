/**
 * Restore-time authorization fence: startup check, ledger initialisation, worker heartbeat, verification switch.
 * Design and operator procedure: docs/operations/restore-fence.md.
 */
import type { Prisma } from '@prisma/client';
import prisma from '../db.js';
import { logger } from '../logger.js';
import { auditRowExists, purgeRowNewerThan, readDbState, type DbState } from './dbState.js';
import { compareWatermarks, readLedgerFile, withLedgerLock, writeLedgerFile, type Ledger, type LedgerStatus } from './ledger.js';
import { fenceSettings, type FenceSettings } from './settings.js';
import { resetFenceCache } from './state.js';

export type FenceRefusalCode = 'RECOVERY_LEDGER_MISSING' | 'RECOVERY_LEDGER_UNREADABLE' | 'RESTORE_DETECTED';

export type FenceVerdict =
  | { ok: true; mode: 'off' }
  | { ok: true; mode: 'enforce'; action: 'INIT_EMPTY_DB' }
  | { ok: true; mode: 'enforce'; action: 'OK'; status: LedgerStatus }
  | { ok: false; code: FenceRefusalCode; reasons: string[] };

type EvalOpts = { settings?: Partial<FenceSettings>; db?: DbState };

/** Reasons (empty = consistent) why `db` is not the database `ledger` describes. */
export function compareToLedger(ledger: Ledger, db: DbState): string[] {
  const reasons: string[] = [];
  if (db.databaseOid !== ledger.databaseOid) reasons.push('DATABASE_OID_CHANGED (a different database; e.g. pg_restore into a new database)');
  if (db.systemIdentifier !== ledger.systemIdentifier) reasons.push('SYSTEM_IDENTIFIER_CHANGED (a different PostgreSQL cluster)');
  if (db.timelineId !== ledger.timelineId) reasons.push(`TIMELINE_CHANGED (ledger ${ledger.timelineId}, database ${db.timelineId}; physical restore / PITR / promotion)`);
  if (compareWatermarks(db.watermark, ledger.watermark) < 0) {
    reasons.push(
      `AUDIT_WATERMARK_BEHIND (database ${db.watermark.auditLogCount} rows / max ${db.watermark.auditLogMaxCreatedAt ?? 'none'}, ledger ${ledger.watermark.auditLogCount} rows / max ${ledger.watermark.auditLogMaxCreatedAt ?? 'none'}; the data is OLDER than the ledger remembers)`,
    );
  }
  if (ledger.restoreDetected) reasons.push(`RESTORE_DETECTED_AT_RUNTIME (a running process found the database swapped / restored at ${ledger.restoreDetected.at}: ${ledger.restoreDetected.reasons.join(' | ').slice(0, 300)}; run recovery:fence ack)`);
  if (ledger.ackInProgress) reasons.push(`ACK_INCOMPLETE (acknowledgement ${ledger.ackInProgress.id} was started and not finished; re-run \`recovery:fence ack\`)`);
  return reasons;
}

/**
 * F1: reasons of the checks that need the database beyond `DbState` (so they are asynchronous). The newest AuditLog row the ledger remembers must still
 * exist: a restore (even a same-database `pg_restore --clean` followed by one new audit row, which pushes the max-createdAt watermark FORWARD again)
 * loses it. The only legitimate loss is a tenant purge (protected-ledger deletion, scripts/tenant/purgeOrganization.ts), which always leaves a
 * `tenant.purged` row newer than the ledger's recorded max createdAt.
 */
export async function highWaterReasons(ledger: Ledger): Promise<string[]> {
  const hw = ledger.auditHighWater;
  if (!hw) return [];
  if (await auditRowExists(hw.id)) return [];
  if (await purgeRowNewerThan(ledger.watermark.auditLogMaxCreatedAt)) return [];
  return [`AUDIT_HIGH_WATER_ROW_MISSING (the newest audit row the ledger remembers (${hw.id}, ${hw.createdAt}) no longer exists and no tenant purge explains it; the data was rewound by a restore)`];
}

/** Every reason (synchronous comparison + high-water row) why `db` is not the database `ledger` describes. */
export async function restoreReasons(ledger: Ledger, db: DbState): Promise<string[]> {
  const reasons = compareToLedger(ledger, db);
  reasons.push(...(await highWaterReasons(ledger)));
  return reasons;
}

/**
 * Pure decision (no writes). `enforce`:
 *  - ledger missing: allowed ONLY for an empty database (no AuditLog row, no IntegrationClient) -> INIT_EMPTY_DB (trust on first use);
 *    a database that already holds data is refused (RECOVERY_LEDGER_MISSING: the operator runs `init` once, or `ack` after a restore);
 *  - ledger unreadable / corrupt: refused (never silently re-initialised);
 *  - identity / timeline / watermark mismatch: refused (RESTORE_DETECTED).
 */
export async function evaluateFence(opts: EvalOpts = {}): Promise<FenceVerdict> {
  const settings = { ...fenceSettings(), ...(opts.settings ?? {}) };
  if (settings.mode !== 'enforce') return { ok: true, mode: 'off' };
  const r = readLedgerFile(settings.stateFile);
  if (r.kind === 'corrupt') return { ok: false, code: 'RECOVERY_LEDGER_UNREADABLE', reasons: [`the boot ledger is ${r.reason}`] };
  const db = opts.db ?? (await readDbState());
  if (r.kind === 'missing') {
    if (db.watermark.auditLogCount > 0 || db.integrationClientCount > 0) {
      return { ok: false, code: 'RECOVERY_LEDGER_MISSING', reasons: ['no boot ledger exists but the database already contains data (run `recovery:fence init` once on a known-good deployment, or `recovery:fence ack` after a restore)'] };
    }
    return { ok: true, mode: 'enforce', action: 'INIT_EMPTY_DB' };
  }
  const reasons = await restoreReasons(r.ledger, db);
  if (reasons.length > 0) return { ok: false, code: 'RESTORE_DETECTED', reasons };
  return { ok: true, mode: 'enforce', action: 'OK', status: r.ledger.status };
}

export function ledgerFor(db: DbState, base: Partial<Ledger> = {}): Ledger {
  const now = new Date().toISOString();
  return {
    v: 1,
    databaseOid: db.databaseOid,
    systemIdentifier: db.systemIdentifier,
    timelineId: db.timelineId,
    watermark: db.watermark,
    status: base.status ?? 'OK',
    assertionNotBefore: base.assertionNotBefore ?? null,
    fenceEpoch: base.fenceEpoch ?? 0,
    lastAckAt: base.lastAckAt ?? null,
    lastHeartbeatAt: now,
    ...(db.auditHighWater ? { auditHighWater: db.auditHighWater } : {}),
    ...(base.ackInProgress ? { ackInProgress: base.ackInProgress } : {}),
    ...(base.ackMode ? { ackMode: base.ackMode } : {}),
  };
}

export class FenceError extends Error {
  constructor(public readonly code: string, message: string) {
    super(`${code}: ${message}`);
  }
}

/**
 * Create the ledger for the CURRENT database (first deployment, or the one-time adoption of an existing deployment). Audited.
 * The existence check, the audit row and the write happen under the ledger lock (S1), so api and worker starting together on an empty database
 * create it exactly once: the loser gets LEDGER_EXISTS (`runStartupFence` re-reads and carries on).
 */
export async function initializeLedger(o: { force?: boolean; stateFile?: string; actor?: string } = {}): Promise<Ledger> {
  const file = o.stateFile ?? fenceSettings().stateFile;
  return withLedgerLock(file, async () => {
    const existing = readLedgerFile(file);
    if (existing.kind !== 'missing' && !o.force) throw new FenceError('LEDGER_EXISTS', `a boot ledger already exists at the configured path (${existing.kind}); pass --force to replace it`);
    await prisma.auditLog.create({
      data: { actorType: 'SYSTEM', action: 'recovery.ledger.initialized', entityType: 'RecoveryLedger', metadata: { actor: o.actor ?? 'cli', forced: o.force === true } as Prisma.InputJsonValue },
    });
    // The watermark is read AFTER the audit row so the ledger already includes it.
    const ledger = ledgerFor(await readDbState());
    writeLedgerFile(file, ledger);
    resetFenceCache();
    return ledger;
  });
}

/** Startup gate shared by the API and the worker: refuse (exit 1, nothing listens / schedules) unless the database matches the ledger. */
export async function runStartupFence(processName: string, o: { exit?: (code: number) => void; log?: (line: string) => void } = {}): Promise<FenceVerdict> {
  const log = o.log ?? ((line: string) => console.error(line));
  const exit = o.exit ?? ((code: number) => process.exit(code));
  let verdict: FenceVerdict | undefined;
  // At most two passes: a concurrent starter may create the ledger between our evaluation and our initialisation (S6): re-read once.
  for (let pass = 0; pass < 2; pass++) {
    try {
      verdict = await evaluateFence();
    } catch (e) {
      log(`[FATAL] ${processName} refuses to start: RECOVERY_CHECK_FAILED: ${(e as Error).message.slice(0, 200)}. See docs/operations/restore-fence.md`);
      exit(1);
      return { ok: false, code: 'RESTORE_DETECTED', reasons: ['RECOVERY_CHECK_FAILED'] };
    }
    if (!verdict.ok) {
      log(`[FATAL] ${processName} refuses to start: ${verdict.code}: ${verdict.reasons.join('; ')}. See docs/operations/restore-fence.md`);
      exit(1);
      return verdict;
    }
    if (verdict.mode === 'enforce' && verdict.action === 'INIT_EMPTY_DB') {
      try {
        await initializeLedger({ actor: processName });
        logger.info({ process: processName }, 'recovery: boot ledger initialised for an empty database');
        return verdict;
      } catch (e) {
        if (e instanceof FenceError && e.code === 'LEDGER_EXISTS') continue; // the other process won the race: evaluate against its ledger
        throw e;
      }
    }
    break;
  }
  if (verdict && verdict.ok && verdict.mode === 'enforce' && 'action' in verdict && verdict.action === 'OK' && verdict.status === 'PENDING_VERIFICATION') {
    logger.warn({ process: processName }, 'recovery: PENDING_VERIFICATION - reads are open, writes answer 423 RECOVERY_VERIFICATION_REQUIRED until the restore is verified');
  }
  return verdict!;
}

export type HeartbeatResult = { wrote: boolean; verdict: FenceVerdict; flagged?: boolean };

/** Reasons that do NOT mean "the database was swapped": an unfinished acknowledgement (the CLI is working) and an already recorded detection. */
const BENIGN_PREFIXES = ['ACK_INCOMPLETE', 'RESTORE_DETECTED_AT_RUNTIME'];
const isBenign = (reason: string) => BENIGN_PREFIXES.some((p) => reason.startsWith(p));

/**
 * F2: record a detected restore in the ledger (fail closed). Idempotent: nothing is written when the ledger is already flagged / mid-acknowledgement
 * or is not readable (the gate already fails closed on an unreadable ledger). Status becomes PENDING_VERIFICATION; only `ack` clears the flag.
 */
export async function flagRestoreDetected(reasons: string[], settings: FenceSettings = fenceSettings()): Promise<boolean> {
  const real = reasons.filter((r) => !isBenign(r));
  if (real.length === 0) return false;
  const flagged = await withLedgerLock(settings.stateFile, () => {
    const r = readLedgerFile(settings.stateFile);
    if (r.kind !== 'ok' || r.ledger.restoreDetected || r.ledger.ackInProgress) return false;
    writeLedgerFile(settings.stateFile, {
      ...r.ledger,
      status: 'PENDING_VERIFICATION',
      restoreDetected: { at: new Date().toISOString(), reasons: real.map((x) => x.slice(0, 500)).slice(0, 20) },
    });
    return true;
  });
  resetFenceCache();
  return flagged;
}

/**
 * F2: the periodic RUNTIME check of a live process (api and worker, same interval as the heartbeat). Read-only against the database and never moves the
 * watermark; when the database no longer matches the ledger it records `restoreDetected` in the ledger so every process (the gate, the assertion
 * verifier, the dispatchers, startup) fails closed. A database that cannot be read is NOT a detection (an outage is not a restore).
 */
export async function runtimeCheckOnce(opts: EvalOpts = {}): Promise<{ verdict: FenceVerdict; flagged: boolean }> {
  const settings = { ...fenceSettings(), ...(opts.settings ?? {}) };
  if (settings.mode !== 'enforce') return { verdict: { ok: true, mode: 'off' }, flagged: false };
  const verdict = await evaluateFence({ settings, db: opts.db });
  if (verdict.ok || verdict.code !== 'RESTORE_DETECTED') return { verdict, flagged: false };
  return { verdict, flagged: await flagRestoreDetected(verdict.reasons, settings) };
}

/**
 * One worker heartbeat: when the database still matches the ledger, advance the watermark and the high-water audit row (never backwards) and
 * `lastHeartbeatAt`. It NEVER writes when any check fails (F1: a restored database must not be legitimised by a heartbeat); a mismatch is flagged in
 * the ledger (F2) and reported. Status / epoch / assertionNotBefore are carried over untouched.
 */
export async function heartbeatOnce(opts: EvalOpts = {}): Promise<HeartbeatResult> {
  const settings = { ...fenceSettings(), ...(opts.settings ?? {}) };
  if (settings.mode !== 'enforce') return { wrote: false, verdict: { ok: true, mode: 'off' } };
  const db = opts.db ?? (await readDbState());
  const verdict = await evaluateFence({ settings, db });
  if (!verdict.ok) {
    const flagged = verdict.code === 'RESTORE_DETECTED' ? await flagRestoreDetected(verdict.reasons, settings) : false;
    return { wrote: false, verdict, flagged };
  }
  if (!('action' in verdict) || verdict.action !== 'OK') return { wrote: false, verdict };
  const seen = readLedgerFile(settings.stateFile);
  if (seen.kind !== 'ok') return { wrote: false, verdict: { ok: false, code: 'RECOVERY_LEDGER_UNREADABLE', reasons: ['ledger vanished during heartbeat'] } };
  // Compare-and-write under the lock: if an acknowledgement / detection changed the ledger since the evaluation, leave it alone.
  const wrote = await withLedgerLock(settings.stateFile, () => {
    const cur = readLedgerFile(settings.stateFile);
    if (cur.kind !== 'ok') return false;
    const l = cur.ledger;
    if (l.fenceEpoch !== seen.ledger.fenceEpoch || l.status !== seen.ledger.status || l.ackInProgress !== undefined || l.restoreDetected !== undefined) return false;
    const advance = compareWatermarks(db.watermark, l.watermark) >= 0;
    writeLedgerFile(settings.stateFile, {
      ...l,
      watermark: advance ? db.watermark : l.watermark,
      ...(advance && db.auditHighWater ? { auditHighWater: db.auditHighWater } : {}),
      lastHeartbeatAt: new Date().toISOString(),
    });
    return true;
  });
  return { wrote, verdict };
}

/**
 * Leave PENDING_VERIFICATION. INTERNAL: only `verifyRecovery` (recovery/verify.ts, CLI `recovery:fence verify`) calls this after the verification
 * evidence has been checked. Refuses while the database does not match the ledger or an acknowledgement is unfinished; `expectFenceEpoch` refuses
 * when a newer acknowledgement replaced the one that was verified; `audit: false` = the caller already wrote the (deduplicated) audit row.
 */
export async function markVerified(o: { stateFile?: string; evidenceSha256?: string; audit?: boolean; expectFenceEpoch?: number } = {}): Promise<Ledger> {
  const file = o.stateFile ?? fenceSettings().stateFile;
  const r = readLedgerFile(file);
  if (r.kind !== 'ok') throw new FenceError('LEDGER_UNAVAILABLE', `boot ledger is ${r.kind}`);
  if (r.ledger.ackInProgress) throw new FenceError('ACK_INCOMPLETE', 'the acknowledgement is unfinished; re-run `recovery:fence ack`');
  if (o.expectFenceEpoch !== undefined && r.ledger.fenceEpoch !== o.expectFenceEpoch) throw new FenceError('FENCE_EPOCH_CHANGED', 'a newer acknowledgement replaced the one that was verified; verify again');
  const db = await readDbState();
  const reasons = await restoreReasons(r.ledger, db);
  if (reasons.length > 0) throw new FenceError('RESTORE_DETECTED', reasons.join('; '));
  if (r.ledger.status === 'OK') return r.ledger;
  if (o.audit !== false) {
    await prisma.auditLog.create({
      data: { actorType: 'SYSTEM', action: 'recovery.fence.verified', entityType: 'RecoveryLedger', metadata: { fenceEpoch: r.ledger.fenceEpoch, ...(o.evidenceSha256 ? { evidenceSha256: o.evidenceSha256 } : {}) } as Prisma.InputJsonValue },
    });
  }
  const after = await readDbState();
  return withLedgerLock(file, () => {
    const cur = readLedgerFile(file);
    if (cur.kind !== 'ok' || cur.ledger.fenceEpoch !== r.ledger.fenceEpoch || cur.ledger.restoreDetected || cur.ledger.ackInProgress) throw new FenceError('FENCE_EPOCH_CHANGED', 'the ledger changed while verifying; verify again');
    const next: Ledger = { ...cur.ledger, status: 'OK', watermark: after.watermark, ...(after.auditHighWater ? { auditHighWater: after.auditHighWater } : {}), lastHeartbeatAt: new Date().toISOString() };
    writeLedgerFile(file, next);
    resetFenceCache();
    return next;
  });
}

/**
 * F2: start the periodic runtime check of a LIVE process (api; the worker's heartbeat does the same through `heartbeatOnce`). Same interval as the
 * heartbeat, unref'd, never overlapping. A database that cannot be read is logged, not flagged (an outage is not a restore).
 */
export function startRuntimeCheck(processName: string, o: { intervalMs?: number; onDetected?: (reasons: string[]) => void } = {}): NodeJS.Timeout | null {
  const settings = fenceSettings();
  if (settings.mode !== 'enforce') return null;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    runtimeCheckOnce()
      .then(({ verdict, flagged }) => {
        if (!verdict.ok && verdict.code === 'RESTORE_DETECTED') {
          if (flagged) logger.error({ process: processName, reasons: verdict.reasons }, 'recovery: database restore DETECTED at runtime - the service is now closed (503 RECOVERY_FENCE_ACTIVE) until `recovery:fence ack`');
          o.onDetected?.(verdict.reasons);
        }
      })
      .catch((err) => logger.error({ process: processName, err: (err as Error).message }, 'recovery runtime check failed'))
      .finally(() => {
        running = false;
      });
  }, o.intervalMs ?? settings.heartbeatSeconds * 1000);
  timer.unref();
  return timer;
}
