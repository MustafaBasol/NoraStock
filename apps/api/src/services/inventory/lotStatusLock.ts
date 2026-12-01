// NORASTOCK-008 — lot-status serialization (quarantine / recall parity with the corrected NoraMedi legacy custody path).
//
// Problem: every custody decision that depends on a lot's lifecycle status (TRANSFER / HANDOVER initiate + accept, partial split,
// consume, assign-from-stock, manual OUT of a named lot) read `InventoryBatch.status` with a plain READ COMMITTED read. Quarantine,
// release and recall change that status in their own transaction without touching custody rows, so a movement racing an in-flight
// (uncommitted) quarantine read the old 'active' and put the parcel on a person / into use right as the lot was quarantined.
//
// Mechanism: one transaction-scoped advisory lock per (site, lot), used as a reader/writer lock.
//   * WRITERS (quarantine, release, recall) take it EXCLUSIVELY with a blocking call, as the FIRST lock of their transaction,
//     before any row lock (several lots: deduplicated and sorted, so two writers always acquire in the same order).
//   * DECISIONS take it SHARED with a NON-blocking try, immediately before they read the status. Success: no writer is mid-change,
//     the status read is the committed final one, and no writer can change it until this transaction ends. Failure: a status change
//     is in flight -> the decision refuses with the retryable 409 BATCH_STATUS_CHANGING instead of deciding on a stale status.
//
// Linearization: every status change and every status-dependent decision on one lot is ordered by this lock. A decision that got the
// shared lock happens-before any later status change (the writer waits for it to commit); a status change that holds the exclusive
// lock happens-before any later decision (which either fails fast while it is held, or reads its committed result afterwards).
// Decisions never exclude each other (shared), so concurrent transfers / consumes of the same lot are not serialized by this lock.
//
// Deadlock freedom (why this lock cannot join a cycle with the existing row locks): a transaction only ever WAITS for a lot lock when
// it is a writer, and a writer acquires its lot locks before it holds any row lock; deciders never wait for a lot lock (try-lock). So
// any wait-for edge into a lot lock starts from a transaction that holds nothing a cycle could close on (other than lot locks, which
// writers take in sorted order). The row-lock order of the existing workflows is unchanged.
//
// The status read itself stays a plain read: it is correct because it happens while the shared lock is held.

import type { Tx } from '../../db.js';
import { runWithAuditedRawSql } from './custodyRawSql.js';

/** Namespaced key text; hashed to the 64-bit advisory key by hashtextextended in SQL. */
export function lotStatusLockKey(siteId: string, batchId: string): string {
  return `norastock:lot-status|${siteId}|${batchId}`;
}

const WRITER_JUSTIFICATION =
  'pg_advisory_xact_lock on a key derived from the caller-resolved siteId and the lot id: it reads no table and returns no rows, so ' +
  'there is no tenant predicate to enforce; the siteId inside the key keeps two sites from ever contending. Exclusive, blocking, taken ' +
  'first in a lot-status-changing transaction (quarantine / release / recall) before any row lock.';

const DECISION_JUSTIFICATION =
  'pg_try_advisory_xact_lock_shared on a key derived from the caller-resolved siteId and the lot id: reads no table, returns one ' +
  'boolean; never blocks. Held until commit so no lot-status writer can change the status this decision is based on.';

/** A status writer could not get the lot within WRITER_LOCK_TIMEOUT (a custody decision transaction holds it); retryable 409. */
export class LotStatusLockTimeoutError extends Error {
  readonly code = 'BATCH_STATUS_CHANGING';
  readonly httpStatus = 409;
  constructor() {
    super('The lot is in use by a custody operation right now; retry the status change in a moment.');
    this.name = 'LotStatusLockTimeoutError';
  }
}

/** Review F4: a stuck decision transaction must not pin a writer (and its pool connection) indefinitely. */
const WRITER_LOCK_TIMEOUT = '15s';

function isLockTimeout(err: unknown): boolean {
  const e = err as { code?: string; meta?: { code?: string }; message?: string } | null;
  return e?.code === '55P03' || e?.meta?.code === '55P03' || /lock timeout/i.test(e?.message ?? '');
}

/** Exclusive, blocking: call FIRST in a transaction that changes InventoryBatch.status (before any row lock). */
export async function lockLotStatusForChange(tx: Tx, siteId: string, batchIds: readonly string[]): Promise<void> {
  const ids = [...new Set(batchIds.filter((id) => typeof id === 'string' && id.length > 0))].sort();
  if (ids.length === 0) return;
  // The timeout applies only while the lot locks are acquired; the transaction's own setting is restored right after.
  await runWithAuditedRawSql(
    { registryKey: 'services/inventoryLotStatusLock', justification: 'SET LOCAL lock_timeout for the lot-lock wait only; no table access.' },
    () => tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${WRITER_LOCK_TIMEOUT}'`),
  );
  try {
    for (const batchId of ids) {
      const key = lotStatusLockKey(siteId, batchId);
      await runWithAuditedRawSql(
        { registryKey: 'services/inventoryLotStatusLock', justification: WRITER_JUSTIFICATION },
        () => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`,
      );
    }
  } catch (err) {
    if (isLockTimeout(err)) throw new LotStatusLockTimeoutError();
    throw err;
  }
  await runWithAuditedRawSql(
    { registryKey: 'services/inventoryLotStatusLock', justification: 'Restore lock_timeout to the session default; no table access.' },
    () => tx.$executeRawUnsafe('SET LOCAL lock_timeout TO DEFAULT'),
  );
}

/**
 * Shared, non-blocking: call immediately BEFORE reading InventoryBatch.status for a custody decision (or before a custody path writes the
 * lot row). Returns false when a status change of this lot is in flight; the caller must then refuse (BATCH_STATUS_CHANGING, 409).
 */
export async function tryHoldLotStatusForDecision(tx: Tx, siteId: string, batchId: string): Promise<boolean> {
  const key = lotStatusLockKey(siteId, batchId);
  const rows = await runWithAuditedRawSql(
    { registryKey: 'services/inventoryLotStatusLock', justification: DECISION_JUSTIFICATION },
    () => tx.$queryRaw<{ held: boolean }[]>`SELECT pg_try_advisory_xact_lock_shared(hashtextextended(${key}, 0)) AS held`,
  );
  return rows[0]?.held === true;
}

export const BATCH_STATUS_CHANGING_MESSAGE = 'The lot status is being changed right now (quarantine / release / recall); retry in a moment.';
