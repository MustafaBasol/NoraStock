// Ported from NoraMedi server/src/utils/money.ts (toCanonicalMinorUnits, isRepresentableMoney) and
// server/src/services/fileStorage.ts (isSafeStorageKey) @35fe2b53 — verbatim logic, only the pieces
// procurement needs, kept local to workstream C (NoraStock has no shared money/fileStorage module).

/** True for a finite number whose minor-unit integer is exactly representable (|amount| <= (2^53 - 1) / 100). */
export function isRepresentableMoney(amount: unknown): amount is number {
  return typeof amount === 'number' && Number.isFinite(amount) && Math.abs(amount) <= Number.MAX_SAFE_INTEGER / 100;
}

/**
 * Converts a single finite amount to signed integer minor units (cents), rounding the
 * third decimal half-up. `Math.round(amount * 100)` is NOT used here: binary floating-point
 * multiplication can shift a value like 1.005 to 100.49999999999999 before rounding, which
 * rounds DOWN to 100 (1.00) instead of the intended 101 (1.01). `toFixed(6)` instead asks the
 * engine for its spec-correct, correctly-rounded decimal string of the double. Concatenating the
 * whole and first-two-fraction digits into one integer string lets a carry resolve via plain
 * integer addition, with no separate cents-overflow branch needed.
 */
export function toCanonicalMinorUnits(amount: number): number {
  if (!isRepresentableMoney(amount)) {
    throw new RangeError('toCanonicalMinorUnits: amount is not a finite value within the exactly representable money range');
  }
  const sign = amount < 0 ? -1 : 1;
  const [wholePart, fractionPart = ''] = Math.abs(amount).toFixed(6).split('.');
  const centsDigits = fractionPart.slice(0, 2).padEnd(2, '0');
  const roundUp = Number(fractionPart.charAt(2) || '0') >= 5;
  const minorUnits = BigInt(wholePart + centsDigits) + (roundUp ? 1n : 0n);
  return sign * Number(minorUnits);
}

/** Bounded, deterministic money summation (each addend rounded to cents first). */
export function sumMoney(amounts: Array<number | null | undefined>): number {
  const totalMinorUnits = amounts.reduce<number>((sum, amount) => {
    if (amount === null || amount === undefined || !Number.isFinite(amount)) return sum;
    return sum + toCanonicalMinorUnits(amount);
  }, 0);
  return totalMinorUnits / 100;
}

const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;
const UNC_PREFIX = /^[\\/]{2}/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR = /[\x00-\x1f]/;

/** Host-independent object-storage key safety check (no traversal, no absolute / UNC / drive paths). */
export function isSafeStorageKey(ref: string): boolean {
  if (!ref || typeof ref !== 'string') return false;
  if (CONTROL_CHAR.test(ref)) return false;
  if (ref.startsWith('/') || ref.startsWith('\\')) return false;
  if (UNC_PREFIX.test(ref)) return false;
  if (WINDOWS_DRIVE_PREFIX.test(ref)) return false;
  const normalized = ref.split(/[\\/]/).filter(Boolean);
  if (normalized.some((segment) => segment === '..' || segment === '.')) return false;
  if (ref.includes('..')) return false;
  return true;
}
