/**
 * Restore-time authorization fence: startup check, ledger initialisation, worker heartbeat, verification switch.
 * Design and operator procedure: docs/operations/restore-fence.md.
 */
import type { Prisma } from '@prisma/client';
import prisma from '../db.js';
import { logger } from '../logger.js';
import { readDbState, type DbState } from './dbState.js';
import { compareWatermarks, readLedgerFile, writeLedgerFile, type Ledger, type LedgerStatus } from './ledger.js';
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
  if (ledger.ackInProgress) reasons.push(`ACK_INCOMPLETE (acknowledgement ${ledger.ackInProgress.id} was started and not finished; re-run \`recovery:fence ack\`)`);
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
  const reasons = compareToLedger(r.ledger, db);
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
    ...(base.ackInProgress ? { ackInProgress: base.ackInProgress } : {}),
  };
}

export class FenceError extends Error {
  constructor(public readonly code: string, message: string) {
    super(`${code}: ${message}`);
  }
}

/** Create the ledger for the CURRENT database (first deployment, or the one-time adoption of an existing deployment). Audited. */
export async function initializeLedger(o: { force?: boolean; stateFile?: string; actor?: string } = {}): Promise<Ledger> {
  const file = o.stateFile ?? fenceSettings().stateFile;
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
}

/** Startup gate shared by the API and the worker: refuse (exit 1, nothing listens / schedules) unless the database matches the ledger. */
export async function runStartupFence(processName: string, o: { exit?: (code: number) => void; log?: (line: string) => void } = {}): Promise<FenceVerdict> {
  const log = o.log ?? ((line: string) => console.error(line));
  const exit = o.exit ?? ((code: number) => process.exit(code));
  let verdict: FenceVerdict;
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
    await initializeLedger({ actor: processName });
    logger.info({ process: processName }, 'recovery: boot ledger initialised for an empty database');
  } else if (verdict.mode === 'enforce' && verdict.status === 'PENDING_VERIFICATION') {
    logger.warn({ process: processName }, 'recovery: PENDING_VERIFICATION - reads are open, writes answer 423 RECOVERY_VERIFICATION_REQUIRED until the restore is verified');
  }
  return verdict;
}

export type HeartbeatResult = { wrote: boolean; verdict: FenceVerdict };

/**
 * One worker heartbeat: when the database still matches the ledger, advance the watermark (never backwards) and `lastHeartbeatAt`.
 * Status / epoch / assertionNotBefore are carried over untouched; an unfinished acknowledgement or a mismatch is reported, never overwritten.
 */
export async function heartbeatOnce(opts: EvalOpts = {}): Promise<HeartbeatResult> {
  const settings = { ...fenceSettings(), ...(opts.settings ?? {}) };
  if (settings.mode !== 'enforce') return { wrote: false, verdict: { ok: true, mode: 'off' } };
  const db = opts.db ?? (await readDbState());
  const verdict = await evaluateFence({ settings, db });
  if (!verdict.ok || !('action' in verdict) || verdict.action !== 'OK') return { wrote: false, verdict };
  const r = readLedgerFile(settings.stateFile);
  if (r.kind !== 'ok') return { wrote: false, verdict: { ok: false, code: 'RECOVERY_LEDGER_UNREADABLE', reasons: ['ledger vanished during heartbeat'] } };
  const next: Ledger = {
    ...r.ledger,
    watermark: compareWatermarks(db.watermark, r.ledger.watermark) >= 0 ? db.watermark : r.ledger.watermark,
    lastHeartbeatAt: new Date().toISOString(),
  };
  // Compare-and-write: if an acknowledgement changed the ledger since we read it, leave it alone.
  const again = readLedgerFile(settings.stateFile);
  if (again.kind !== 'ok' || again.ledger.fenceEpoch !== r.ledger.fenceEpoch || again.ledger.status !== r.ledger.status || (again.ledger.ackInProgress !== undefined) !== (r.ledger.ackInProgress !== undefined)) {
    return { wrote: false, verdict };
  }
  writeLedgerFile(settings.stateFile, next);
  return { wrote: true, verdict };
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
  const reasons = compareToLedger(r.ledger, db);
  if (reasons.length > 0) throw new FenceError('RESTORE_DETECTED', reasons.join('; '));
  if (r.ledger.status === 'OK') return r.ledger;
  if (o.audit !== false) {
    await prisma.auditLog.create({
      data: { actorType: 'SYSTEM', action: 'recovery.fence.verified', entityType: 'RecoveryLedger', metadata: { fenceEpoch: r.ledger.fenceEpoch, ...(o.evidenceSha256 ? { evidenceSha256: o.evidenceSha256 } : {}) } as Prisma.InputJsonValue },
    });
  }
  const after = await readDbState();
  const next: Ledger = { ...r.ledger, status: 'OK', watermark: after.watermark, lastHeartbeatAt: new Date().toISOString() };
  writeLedgerFile(file, next);
  resetFenceCache();
  return next;
}
