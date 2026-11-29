/**
 * money.ts — US-05.4-E2E131-VAT-001-R1. The frontend-safe half of the same
 * cent-rounding contract server/src/utils/money.ts implements for the
 * backend.
 *
 * This is a deliberate DUPLICATION, not a drift risk: the frontend (Vite/
 * React, bundled into a static site) and the backend (a separate Node
 * package under server/) are two independently-built packages with no
 * shared-code location in this repository, so a real import between them is
 * not possible without inventing a new cross-domain package boundary. The
 * algorithm itself is copied verbatim (not reimplemented from the rounding
 * RULE) specifically so it produces bit-identical results to the backend's
 * `toCanonicalMinorUnits` for the same input — see that file for why
 * `Math.round(amount * 100)` is not used. Any change to the rounding rule
 * must be made in BOTH files, and purchaseInvoiceVatCalculation.test.ts
 * (frontend) asserts the same edge cases as its backend counterpart to catch
 * the two drifting apart.
 */

/** Converts a single finite amount to signed integer minor units (cents), rounding the third decimal half-up. */
export function toCanonicalMinorUnits(amount: number): number {
  const sign = amount < 0 ? -1 : 1;
  const [wholePart, fractionPart = ''] = Math.abs(amount).toFixed(6).split('.');
  const centsDigits = fractionPart.slice(0, 2).padEnd(2, '0');
  const roundUp = Number(fractionPart.charAt(2) || '0') >= 5;
  const minorUnits = BigInt(wholePart + centsDigits) + (roundUp ? 1n : 0n);
  return sign * Number(minorUnits);
}

/** Rounds one amount to cents using the same canonical rule sumMoney()/computeTotals() use per addend. */
export function roundMoney(amount: number): number {
  return toCanonicalMinorUnits(amount) / 100;
}

/**
 * COMP-P0-09. Display-only: the amount as it is PAID. A stored commission written before the calculation boundary was fixed can be
 * a raw binary product (100.10 x 15% = 15.014999999999999), which any `toFixed(2)` / `Intl` formatter shows as 15.01 while a payout
 * requires 15.02. Showing the canonical rounding keeps what the user reads equal to what the server settles. Non-finite or
 * out-of-range values are returned unchanged (the caller's own "unavailable" handling applies) instead of throwing during render.
 * Never feed the result into accounting arithmetic: totals come from the server (minor units).
 */
export function shownAmount(amount: number): number {
  return Number.isFinite(amount) && Math.abs(amount) < 1e13 ? roundMoney(amount) : amount;
}

/**
 * Sums amounts as integer cents before converting back, so summing many
 * already-rounded values (e.g. one per invoice line) never reintroduces the
 * float drift the per-amount rounding just eliminated — same purpose as the
 * backend's `withTotals.reduce((sum, l) => sum + toCanonicalMinorUnits(...), 0) / 100`
 * pattern in routes/purchaseInvoices.ts#computeTotals.
 */
/**
 * Plain decimal (string, or a Prisma.Decimal's string form) -> signed integer minor units,
 * third decimal rounded half-up. String-only: no binary float is ever involved, so an
 * FX-applied Decimal(18,2) amount (PaymentFxApplication.appliedAmount) converts exactly.
 */
export function decimalToMinorUnits(value: string | number | { toString(): string }): number {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(value).trim());
  if (!m) throw new RangeError('decimalToMinorUnits: not a plain decimal');
  const frac = (m[3] ?? '').padEnd(3, '0');
  const minor = BigInt(m[2] + frac.slice(0, 2)) + (Number(frac.charAt(2)) >= 5 ? 1n : 0n);
  return (m[1] === '-' ? -1 : 1) * Number(minor);
}

export function sumMoney(amounts: Array<number | null | undefined>): number {
  const totalMinorUnits = amounts.reduce<number>((sum, amount) => {
    if (amount === null || amount === undefined || !Number.isFinite(amount)) return sum;
    return sum + toCanonicalMinorUnits(amount);
  }, 0);
  return totalMinorUnits / 100;
}
