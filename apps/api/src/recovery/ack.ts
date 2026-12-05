/**
 * Recovery acknowledgement (`recovery:fence ack`), run on the RESTORED database while api and worker are stopped.
 *
 * Sequence (idempotent and resumable; the ledger switches to PENDING_VERIFICATION only at the very end, and an unfinished
 * acknowledgement is recorded in the ledger itself (`ackInProgress`) so that the processes keep refusing to start):
 *   0. start marker: ledger.ackInProgress + assertionNotBefore = now + fenceEpoch + 1 (written once; a resume reuses it)
 *   1. revoke EVERY AuthSession of every kind, and (F3, both modes) invalidate every unexpired PasswordResetToken, IntegrationLinkCode and pending Invitation
 *      (existing fields only: usedAt / revokedAt; no audit evidence is deleted)
 *   2. WITH manifest: apply the tighten-only manifest.  WITHOUT manifest: QUARANTINE every tenant link AND null EVERY password hash (F3: a restored hash may be an
 *      old credential; users sign in again through the password-reset flow, platform administrators through `bootstrap:admin`)
 *   3. protected AuditLog row `recovery.fence.acknowledged` (exactly one per acknowledgement id)
 *   4. ledger := restored database identity / watermark / high-water audit row, status PENDING_VERIFICATION, ackMode recorded, ackInProgress AND restoreDetected cleared
 */
import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import prisma from '../db.js';
import { readDbState, type DbState } from './dbState.js';
import { FenceError, ledgerFor } from './fence.js';
import { compareWatermarks, readLedgerFile, withLedgerLock, writeLedgerFile, type Ledger } from './ledger.js';
import { applyManifest, type ApplyReport, type ManifestFile } from './manifest.js';
import { fenceSettings } from './settings.js';
import { resetFenceCache } from './state.js';

export type AckOptions = {
  reason: string;
  manifest?: ManifestFile;
  stateFile?: string;
  /** Start a NEW acknowledgement even if an unfinished one exists (parameters changed). */
  restart?: boolean;
  /** Replace a corrupt ledger (the baseline checks are skipped). */
  forceLedgerReset?: boolean;
  /** Test seam: called after each numbered step (1 sessions, 2 apply, 3 audit); a throw simulates an interruption. */
  afterStep?: (step: 1 | 2 | 3) => void | Promise<void>;
};

export type AckResult = {
  ackId: string;
  mode: 'MANIFEST' | 'QUARANTINE';
  resumed: boolean;
  fenceEpoch: number;
  assertionNotBefore: string;
  sessionsRevoked: number;
  invalidated: { passwordResetTokens: number; linkCodes: number; invitations: number };
  passwordsNulled: number;
  manifestSha256: string | null;
  applied: ApplyReport | null;
  quarantinedLinks: number;
  baseline: 'ledger' | 'none';
};

function describeManifestRefusal(m: ManifestFile, db: DbState, ledger: Ledger | null): { code: string; message: string } | null {
  const src = m.body.source;
  const sameIdentity = src.databaseOid === db.databaseOid && src.systemIdentifier === db.systemIdentifier && src.timelineId === db.timelineId;
  if (sameIdentity && compareWatermarks(src.watermark, db.watermark) === 0) {
    return { code: 'MANIFEST_FROM_RESTORED_DATABASE', message: 'the manifest was exported from the restored database itself; it carries no newer revocations (export it from the authoritative database BEFORE it is destroyed)' };
  }
  if (ledger && compareWatermarks(src.watermark, ledger.watermark) < 0) {
    return {
      code: 'MANIFEST_STALE',
      message: `the manifest source (${src.watermark.auditLogCount} audit rows, max ${src.watermark.auditLogMaxCreatedAt ?? 'none'}) is OLDER than the ledger (${ledger.watermark.auditLogCount} rows, max ${ledger.watermark.auditLogMaxCreatedAt ?? 'none'}); export it from the authoritative / newer database`,
    };
  }
  // A manifest from the SAME database lineage must be strictly newer than the restored state; one from a DIFFERENT database (new oid / cluster / timeline,
  // e.g. the live database next to a pg_restore into a new database) may carry the same watermark - nothing was lost, only the identity changed.
  if (sameIdentity && compareWatermarks(src.watermark, db.watermark) <= 0) return { code: 'MANIFEST_NOT_NEWER', message: 'the manifest source is not newer than the restored database' };
  return null;
}

export async function acknowledgeRestore(o: AckOptions): Promise<AckResult> {
  const file = o.stateFile ?? fenceSettings().stateFile;
  const reason = o.reason.trim();
  if (reason.length < 3) throw new FenceError('REASON_REQUIRED', '--reason is required (a few words: incident, restore point, operator)');
  const mode: 'MANIFEST' | 'QUARANTINE' = o.manifest ? 'MANIFEST' : 'QUARANTINE';
  const manifestSha256 = o.manifest?.sha256 ?? null;

  const read = readLedgerFile(file);
  if (read.kind === 'corrupt' && !o.forceLedgerReset) throw new FenceError('LEDGER_CORRUPT', `the boot ledger is ${read.reason}; pass --force-ledger-reset to replace it (baseline checks are then skipped)`);
  let ledger: Ledger | null = read.kind === 'ok' ? read.ledger : null;
  const db = await readDbState();

  let resumed = false;
  let current: Ledger;
  if (ledger?.ackInProgress && !o.restart) {
    const ip = ledger.ackInProgress;
    if (ip.mode !== mode || ip.manifestSha256 !== manifestSha256) {
      throw new FenceError('ACK_IN_PROGRESS_MISMATCH', 'an unfinished acknowledgement exists with different parameters (manifest / mode); re-run with the same manifest, or pass --restart');
    }
    resumed = true;
    current = ledger;
  } else {
    if (ledger?.ackInProgress) ledger = { ...ledger, ackInProgress: undefined };
    if (o.manifest) {
      const refusal = describeManifestRefusal(o.manifest, db, ledger);
      if (refusal) throw new FenceError(refusal.code, refusal.message);
    }
    const base = ledger ?? ledgerFor(db);
    const now = new Date().toISOString();
    current = {
      ...base,
      assertionNotBefore: now,
      fenceEpoch: base.fenceEpoch + 1,
      lastHeartbeatAt: now,
      ackInProgress: { id: randomUUID(), startedAt: now, reason: reason.slice(0, 500), mode, manifestSha256 },
    };
    await withLedgerLock(file, () => writeLedgerFile(file, current));
    resetFenceCache();
  }
  const ip = current.ackInProgress!;

  // 1. every session of every kind
  const revoked = await prisma.authSession.updateMany({ where: { revokedAt: null }, data: { revokedAt: new Date() } });
  const stamp = new Date();
  const invalidated = {
    passwordResetTokens: (await prisma.passwordResetToken.updateMany({ where: { usedAt: null, expiresAt: { gt: stamp } }, data: { usedAt: stamp } })).count,
    linkCodes: (await prisma.integrationLinkCode.updateMany({ where: { usedAt: null, expiresAt: { gt: stamp } }, data: { usedAt: stamp } })).count,
    invitations: (await prisma.invitation.updateMany({ where: { acceptedAt: null, revokedAt: null, expiresAt: { gt: stamp } }, data: { revokedAt: stamp } })).count,
  };
  await o.afterStep?.(1);

  // 2. manifest (tighten-only) or quarantine
  let applied: ApplyReport | null = null;
  let quarantinedLinks = 0;
  let passwordsNulled = 0;
  if (o.manifest) {
    const m = o.manifest;
    applied = await prisma.$transaction((tx) => applyManifest(tx, m.body), { timeout: 300_000, maxWait: 30_000 });
  } else {
    // QUARANTINE: nothing reaches NoraStock through an integration until an owner / operator resumes each link AFTER verification.
    // status SUSPENDED cuts delegated / federated / launch flows too; serviceAccessEnabled=false cuts service (background) access.
    const a = await prisma.integrationTenantLink.updateMany({ where: { status: 'ACTIVE' }, data: { status: 'SUSPENDED' } });
    const b = await prisma.integrationTenantLink.updateMany({ where: { serviceAccessEnabled: true }, data: { serviceAccessEnabled: false } });
    quarantinedLinks = Math.max(a.count, b.count);
    passwordsNulled = (await prisma.user.updateMany({ where: { passwordHash: { not: null } }, data: { passwordHash: null } })).count;
  }
  await o.afterStep?.(2);

  // 3. exactly one audit row per acknowledgement id
  const done = await prisma.auditLog.findFirst({ where: { action: 'recovery.fence.acknowledged', metadata: { path: ['ackId'], equals: ip.id } }, select: { id: true } });
  if (!done) {
    await prisma.auditLog.create({
      data: {
        actorType: 'SYSTEM',
        action: 'recovery.fence.acknowledged',
        entityType: 'RecoveryLedger',
        metadata: {
          ackId: ip.id,
          reason: ip.reason,
          mode,
          manifestSha256,
          fenceEpoch: current.fenceEpoch,
          sessionsRevoked: revoked.count,
          invalidated,
          passwordsNulled,
          quarantinedLinks,
          applied: applied ? Object.fromEntries(Object.entries(applied).map(([k, v]) => [k, { listed: v.listed, changed: v.changed, unmatched: v.unmatched }])) : null,
          resumed,
        } as Prisma.InputJsonValue,
      },
    });
  }
  await o.afterStep?.(3);

  // 4. the ledger now describes the restored database; PENDING_VERIFICATION until the restore is verified
  const after = await readDbState();
  const now = new Date().toISOString();
  const finalLedger: Ledger = {
    ...ledgerFor(after, { assertionNotBefore: current.assertionNotBefore, fenceEpoch: current.fenceEpoch, ackMode: mode }),
    status: 'PENDING_VERIFICATION',
    lastAckAt: now,
    lastHeartbeatAt: now,
  };
  await withLedgerLock(file, () => writeLedgerFile(file, finalLedger));
  resetFenceCache();

  return {
    ackId: ip.id,
    mode,
    resumed,
    fenceEpoch: finalLedger.fenceEpoch,
    assertionNotBefore: finalLedger.assertionNotBefore!,
    sessionsRevoked: revoked.count,
    invalidated,
    passwordsNulled,
    manifestSha256,
    applied,
    quarantinedLinks,
    baseline: read.kind === 'ok' ? 'ledger' : 'none',
  };
}
