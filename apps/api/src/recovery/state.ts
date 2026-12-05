/**
 * Cached, read-only view of the boot ledger for the request path (write gate, readiness) and the assertion verifier.
 * No database access. In mode `off` nothing is read and every helper is a no-op.
 */
import { readLedgerFile, type Ledger } from './ledger.js';
import { fenceSettings } from './settings.js';

const TTL_MS = 2_000;

export type FenceSnapshot =
  | { mode: 'off' }
  | { mode: 'enforce'; kind: 'ok'; ledger: Ledger }
  | { mode: 'enforce'; kind: 'missing' | 'corrupt' };

let cache: { at: number; file: string; snap: FenceSnapshot } | null = null;

export function resetFenceCache(): void {
  cache = null;
}

export function fenceSnapshot(nowMs: number = Date.now()): FenceSnapshot {
  const s = fenceSettings();
  if (s.mode !== 'enforce') return { mode: 'off' };
  if (cache && cache.file === s.stateFile && nowMs - cache.at < TTL_MS && nowMs >= cache.at) return cache.snap;
  const r = readLedgerFile(s.stateFile);
  const snap: FenceSnapshot = r.kind === 'ok' ? { mode: 'enforce', kind: 'ok', ledger: r.ledger } : { mode: 'enforce', kind: r.kind };
  cache = { at: nowMs, file: s.stateFile, snap };
  return snap;
}

/** true while writes / outbound deliveries must be refused: recovery not verified, an acknowledgement unfinished, or the ledger unreadable (fail closed). */
export function isRecoveryPending(): boolean {
  const s = fenceSnapshot();
  if (s.mode === 'off') return false;
  if (s.kind !== 'ok') return true;
  return s.ledger.status === 'PENDING_VERIFICATION' || s.ledger.ackInProgress !== undefined;
}

/** Non-sensitive state label for /readyz. */
export function recoveryStateLabel(): 'off' | 'ok' | 'pending_verification' | 'ledger_unavailable' {
  const s = fenceSnapshot();
  if (s.mode === 'off') return 'off';
  if (s.kind !== 'ok') return 'ledger_unavailable';
  return s.ledger.status === 'PENDING_VERIFICATION' || s.ledger.ackInProgress ? 'pending_verification' : 'ok';
}

/** Assertion floor: epoch ms before which an assertion's `iat` is refused; `unavailable` = the ledger cannot be read in enforce mode (fail closed). */
export function assertionFloor(): { kind: 'none' } | { kind: 'floor'; notBeforeMs: number } | { kind: 'unavailable' } {
  const s = fenceSnapshot();
  if (s.mode === 'off') return { kind: 'none' };
  if (s.kind !== 'ok') return { kind: 'unavailable' };
  return s.ledger.assertionNotBefore ? { kind: 'floor', notBeforeMs: Date.parse(s.ledger.assertionNotBefore) } : { kind: 'none' };
}
