/**
 * Independent boot ledger (restore-time authorization fence, docs/operations/restore-fence.md).
 *
 * A tiny JSON file on a volume that is NOT part of the database being restored. It records WHICH database (oid, system identifier,
 * timeline) and HOW FAR it had progressed (AuditLog watermark) the last time a healthy worker looked. A database that is older than the
 * ledger (restored) or that is a different database altogether (foreign / pg_restore into a new database) is detected by comparison.
 *
 * The file never contains secrets: only identifiers, counters and timestamps.
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';

const isoString = z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'invalid ISO timestamp');

export const WatermarkSchema = z.object({
  auditLogCount: z.number().int().min(0),
  auditLogMaxCreatedAt: isoString.nullable(),
});
export type Watermark = z.infer<typeof WatermarkSchema>;

/** An acknowledgement that has started but not finished (interrupted `ack`): the process keeps refusing to start while this is present. */
export const AckInProgressSchema = z.object({
  id: z.string().min(8).max(100),
  startedAt: isoString,
  reason: z.string().max(500),
  mode: z.enum(['MANIFEST', 'QUARANTINE']),
  manifestSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
});
export type AckInProgress = z.infer<typeof AckInProgressSchema>;

export const LedgerSchema = z.object({
  v: z.literal(1),
  databaseOid: z.number().int().min(0),
  systemIdentifier: z.string().regex(/^\d+$/),
  timelineId: z.number().int().min(0),
  watermark: WatermarkSchema,
  status: z.enum(['OK', 'PENDING_VERIFICATION']),
  /** Service/user assertions issued before this instant are refused (covers the consumed-assertion (replay guard) rows a restore loses). */
  assertionNotBefore: isoString.nullable(),
  fenceEpoch: z.number().int().min(0),
  lastAckAt: isoString.nullable(),
  lastHeartbeatAt: isoString,
  ackInProgress: AckInProgressSchema.optional(),
});
export type Ledger = z.infer<typeof LedgerSchema>;
export type LedgerStatus = Ledger['status'];

export type LedgerRead = { kind: 'missing' } | { kind: 'corrupt'; reason: string } | { kind: 'ok'; ledger: Ledger };

/** Fail closed: anything but a well-formed ledger (unreadable, empty, truncated, wrong shape) is `corrupt`; only ENOENT is `missing`. */
export function readLedgerFile(file: string): LedgerRead {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'corrupt', reason: `unreadable (${code ?? 'error'})` };
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { kind: 'corrupt', reason: 'not valid JSON' };
  }
  const parsed = LedgerSchema.safeParse(json);
  if (!parsed.success) return { kind: 'corrupt', reason: `invalid shape (${parsed.error.issues.map((i) => i.path.join('.')).join(', ')})` };
  return { kind: 'ok', ledger: parsed.data };
}

/** Atomic replace: write a temp file in the same directory, fsync it, rename over the ledger. A crash leaves the old or the new file, never half of one. */
export function writeLedgerFile(file: string, ledger: Ledger): void {
  LedgerSchema.parse(ledger);
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  const fd = openSync(tmp, 'w', 0o640);
  try {
    writeSync(fd, `${JSON.stringify(ledger, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, file);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* best effort */
    }
    throw e;
  }
  try {
    const dfd = openSync(dir, 'r');
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
  } catch {
    /* directory fsync is not supported everywhere (Windows); the rename itself is already atomic */
  }
}

/** Lexicographic order of watermarks: (max createdAt, count). null max sorts lowest. */
export function compareWatermarks(a: Watermark, b: Watermark): number {
  const ta = a.auditLogMaxCreatedAt === null ? -Infinity : Date.parse(a.auditLogMaxCreatedAt);
  const tb = b.auditLogMaxCreatedAt === null ? -Infinity : Date.parse(b.auditLogMaxCreatedAt);
  if (ta !== tb) return ta < tb ? -1 : 1;
  if (a.auditLogCount !== b.auditLogCount) return a.auditLogCount < b.auditLogCount ? -1 : 1;
  return 0;
}
