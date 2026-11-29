/**
 * scanStability.ts — pure, camera-independent logic for the phone-camera
 * barcode scanner (EPIC-05-UX-CONV-001C-R1). Two independent concerns kept
 * separate so each is trivially unit-testable without a real camera or
 * BarcodeDetector:
 *
 *  - Consensus: a single BarcodeDetector frame result must never immediately
 *    become a committed scan (production found a phone camera producing
 *    several different decoded values off ONE physical barcode while it sat
 *    in frame). `advanceScanConsensus` requires the same (value, format)
 *    pair to repeat across several consecutive frames before accepting it.
 *    The caller feeds it exactly one candidate per requestAnimationFrame
 *    tick — if a single BarcodeDetector.detect() call returns more than one
 *    result, the caller must reduce that to one candidate first, so this
 *    module never has to guess whether duplicates within one frame should
 *    count once or many times.
 *  - Structural validation: for symbologies with a defined GTIN-style check
 *    digit (EAN-13/EAN-8/UPC-A), a decoded value must also carry a correct
 *    checksum. This is an ADDITIONAL filter, not the primary defense — a
 *    wrong decode can itself be checksum-valid — so consensus above stays
 *    mandatory even for these formats.
 */

export interface FrameCandidate {
  /** Trimmed rawValue from one BarcodeDetector result. */
  value: string;
  /** BarcodeDetector's reported format, when available (e.g. 'ean_13'). */
  format: string | null;
}

export interface ConsensusConfig {
  /** Consecutive matching frames required before a candidate is accepted. */
  requiredMatches: number;
  /** A candidate older than this (ms) restarts the count from 1 instead of accumulating across an interrupted read. */
  windowMs: number;
}

export const DEFAULT_CONSENSUS_CONFIG: ConsensusConfig = {
  requiredMatches: 3,
  windowMs: 1500,
};

export interface ConsensusState {
  candidate: FrameCandidate | null;
  matches: number;
  firstSeenAt: number | null;
}

export function createConsensusState(): ConsensusState {
  return { candidate: null, matches: 0, firstSeenAt: null };
}

function sameCandidate(a: FrameCandidate, b: FrameCandidate): boolean {
  return a.value === b.value && a.format === b.format;
}

export interface ConsensusResult {
  state: ConsensusState;
  /** Non-null exactly on the tick consensus is reached; the returned state is already reset for the next candidate. */
  accepted: FrameCandidate | null;
}

/**
 * Advances the consensus state machine by exactly one observed frame.
 * `frame` is null when nothing was decoded on this tick (a blurry/empty
 * frame) — treated as a no-op, not a reset, since BarcodeDetector missing an
 * occasional frame on an otherwise steady target is normal and must not
 * discard progress already made toward accepting the steady candidate.
 */
export function advanceScanConsensus(
  state: ConsensusState,
  frame: FrameCandidate | null,
  now: number,
  config: ConsensusConfig = DEFAULT_CONSENSUS_CONFIG,
): ConsensusResult {
  if (!frame || !frame.value) {
    return { state, accepted: null };
  }

  const isContinuation =
    state.candidate != null &&
    sameCandidate(state.candidate, frame) &&
    state.firstSeenAt != null &&
    now - state.firstSeenAt <= config.windowMs;

  if (!isContinuation) {
    if (config.requiredMatches <= 1) {
      return { state: createConsensusState(), accepted: frame };
    }
    return { state: { candidate: frame, matches: 1, firstSeenAt: now }, accepted: null };
  }

  const matches = state.matches + 1;
  if (matches >= config.requiredMatches) {
    return { state: createConsensusState(), accepted: frame };
  }
  return { state: { candidate: frame, matches, firstSeenAt: state.firstSeenAt }, accepted: null };
}

// ── Re-arm gate for explicit batch mode ──────────────────────────────────
// The same physical barcode held in view must not re-accept every N seconds.
// A held code only re-arms once it disappears from frame or a different
// code is seen — the simplest robust rule that needs no extra timers.

export function isReArmed(lastAccepted: FrameCandidate | null, frame: FrameCandidate | null): boolean {
  if (!lastAccepted) return true;
  if (!frame || !frame.value) return true;
  return !sameCandidate(lastAccepted, frame);
}

// ── Structural (GTIN) validation ─────────────────────────────────────────
// An additional filter for symbologies with a defined check digit. Deliberately
// NOT applied to qr_code/data_matrix/code_128/code_39/itf — those payloads
// are not GTINs and have no such checksum to hold them to.

function gtinCheckDigit(digitsWithoutCheck: string): number {
  let sum = 0;
  const len = digitsWithoutCheck.length;
  for (let i = 0; i < len; i++) {
    const digit = digitsWithoutCheck.charCodeAt(len - 1 - i) - 48;
    sum += digit * (i % 2 === 0 ? 3 : 1);
  }
  return (10 - (sum % 10)) % 10;
}

function isNumeric(value: string): boolean {
  return /^\d+$/.test(value);
}

export function isValidEan13(value: string): boolean {
  return isNumeric(value) && value.length === 13 && gtinCheckDigit(value.slice(0, 12)) === Number(value[12]);
}

export function isValidEan8(value: string): boolean {
  return isNumeric(value) && value.length === 8 && gtinCheckDigit(value.slice(0, 7)) === Number(value[7]);
}

export function isValidUpcA(value: string): boolean {
  return isNumeric(value) && value.length === 12 && gtinCheckDigit(value.slice(0, 11)) === Number(value[11]);
}

/**
 * UPC-E is a zero-suppressed compression of UPC-A; recovering its check
 * digit requires the full expansion table. Getting that table subtly wrong
 * risks REJECTING genuine barcodes, which is worse than under-validating —
 * so this stays structural-only (numeric, plausible length, valid
 * number-system digit when a check digit is present) rather than a real
 * checksum. This matches the task's own "where practical/correct" hedge for
 * UPC-E specifically; consensus above remains the real defense for it.
 */
export function isValidUpcE(value: string): boolean {
  if (!isNumeric(value) || value.length < 6 || value.length > 8) return false;
  if (value.length === 8 && value[0] !== '0' && value[0] !== '1') return false;
  return true;
}

export function isStructurallyValidBarcode(format: string | null, value: string): boolean {
  switch (format) {
    case 'ean_13':
      return isValidEan13(value);
    case 'ean_8':
      return isValidEan8(value);
    case 'upc_a':
      return isValidUpcA(value);
    case 'upc_e':
      return isValidUpcE(value);
    default:
      return true;
  }
}
