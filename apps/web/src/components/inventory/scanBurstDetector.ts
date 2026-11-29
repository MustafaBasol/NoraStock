/**
 * scanBurstDetector.ts — pure helper behind ScanInput.tsx (US-05.5 scanning
 * UX). USB/Bluetooth 2D scanners behave as keyboards: they emit every
 * character of the code in a few milliseconds and terminate with Enter. A
 * human typing (or correcting) the same code by hand takes tens to hundreds
 * of milliseconds per keystroke. This module turns a recorded keystroke
 * timeline into that classification so ScanInput can react appropriately
 * (e.g. auto-submit confidently on a scanner burst vs. requiring an explicit
 * Enter/submit for manual entry) without any DOM/React dependency, so it is
 * exhaustively unit-testable — see __tests__/scanBurstDetector.test.ts.
 *
 * No side effects, no imports beyond the language itself.
 */

export type ScanKeystroke = {
  /** The character produced by the keystroke (excludes the terminating Enter). */
  char: string;
  /** `performance.now()` / `Date.now()`-style timestamp in milliseconds. */
  timestamp: number;
};

export type ScanBurstClassification = {
  /** The full code assembled from the keystrokes, in order. */
  code: string;
  /** True when the timing pattern matches a keyboard-wedge scanner. */
  isBurst: boolean;
  /** Average interval between consecutive keystrokes, in ms. `null` when fewer than 2 keystrokes. */
  averageIntervalMs: number | null;
  /** The largest single gap between consecutive keystrokes, in ms. `null` when fewer than 2 keystrokes. */
  maxIntervalMs: number | null;
};

export type ScanBurstOptions = {
  /**
   * Average inter-keystroke interval, in ms, at or below which the sequence
   * is considered scanner-speed. 2D USB/Bluetooth scanners typically emit
   * characters 1-20ms apart; the fastest sustained human typists rarely stay
   * under ~60ms/char for more than a couple of characters. Default: 40ms.
   */
  maxAverageIntervalMs?: number;
  /**
   * No single gap between keystrokes may exceed this, in ms, even if the
   * average is fast — guards against a human pasting most of a code quickly
   * and then pausing once. Default: 3x maxAverageIntervalMs.
   */
  maxSingleIntervalMs?: number;
  /** Minimum code length to even consider classifying as a burst. Default: 3. */
  minLength?: number;
};

export const DEFAULT_MAX_AVERAGE_INTERVAL_MS = 40;
export const DEFAULT_MIN_BURST_LENGTH = 3;

/**
 * Classifies a completed keystroke sequence (already terminated by Enter —
 * the caller strips/excludes the Enter keystroke itself before calling this)
 * as a scanner burst or slow/human typing.
 */
export function classifyScanBurst(
  keystrokes: ScanKeystroke[],
  opts: ScanBurstOptions = {},
): ScanBurstClassification {
  const maxAverageIntervalMs = opts.maxAverageIntervalMs ?? DEFAULT_MAX_AVERAGE_INTERVAL_MS;
  const maxSingleIntervalMs = opts.maxSingleIntervalMs ?? maxAverageIntervalMs * 3;
  const minLength = opts.minLength ?? DEFAULT_MIN_BURST_LENGTH;

  const code = keystrokes.map((k) => k.char).join('');

  if (keystrokes.length < 2) {
    return { code, isBurst: false, averageIntervalMs: null, maxIntervalMs: null };
  }

  const intervals: number[] = [];
  for (let i = 1; i < keystrokes.length; i++) {
    intervals.push(Math.max(0, keystrokes[i].timestamp - keystrokes[i - 1].timestamp));
  }

  const averageIntervalMs = intervals.reduce((sum, v) => sum + v, 0) / intervals.length;
  const maxIntervalMs = Math.max(...intervals);

  const isBurst =
    code.length >= minLength &&
    averageIntervalMs <= maxAverageIntervalMs &&
    maxIntervalMs <= maxSingleIntervalMs;

  return { code, isBurst, averageIntervalMs, maxIntervalMs };
}

/**
 * Convenience incremental buffer: feed it keystrokes as they happen, get the
 * classification back once Enter is pressed. Kept here (rather than only in
 * the React component) so the accumulation logic is covered by the same
 * pure unit tests as the classifier itself.
 */
export class ScanKeystrokeBuffer {
  private keystrokes: ScanKeystroke[] = [];

  push(char: string, timestamp: number): void {
    this.keystrokes.push({ char, timestamp });
  }

  clear(): void {
    this.keystrokes = [];
  }

  get length(): number {
    return this.keystrokes.length;
  }

  /** Classify the current buffer (called on Enter) and clear it. */
  submit(opts?: ScanBurstOptions): ScanBurstClassification {
    const result = classifyScanBurst(this.keystrokes, opts);
    this.clear();
    return result;
  }
}
