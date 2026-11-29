/**
 * decimalMath.ts — NORASTOCK-DECIMAL.
 *
 * The database stores every quantity / cost / money column as NUMERIC(p,s)
 * (see docs/engineering/numeric-precision.md); the API and services keep
 * working with JS `number` at their boundaries (src/db.ts converts query
 * results). JS doubles cannot add or multiply decimals exactly, so wherever an
 * EXACT result is required (invoice totals, line amounts, base-unit
 * conversion, quantity sums) the arithmetic goes through these helpers, which
 * run on arbitrary-precision decimals (decimal.js, the library Prisma itself
 * uses for NUMERIC) and only convert back to a double at the very end, after
 * rounding to the column's scale.
 *
 * Rounding mode everywhere is half away from zero — identical to PostgreSQL's
 * numeric rounding on insert/cast, so a value rounded here is never altered
 * again by the database.
 */
import { Prisma } from '@prisma/client';

type D = Prisma.Decimal;
const Decimal = Prisma.Decimal;

/** Decimal places of each storage class (kept in sync with prisma/schema.prisma). */
export const SCALE = {
  /** NUMERIC(20,6): stock levels, movement / lot / custody / count / kit / reservation quantities. */
  quantity: 6,
  /** NUMERIC(20,8): InventoryItem.conversionFactor. */
  conversionFactor: 8,
  /** NUMERIC(18,6): unit cost / unit price. */
  unitPrice: 6,
  /** NUMERIC(18,2): money totals (line totals, invoice sums, supplier ledger). */
  money: 2,
  /** NUMERIC(7,4): VAT rate as a fraction (0.2 = 20%). */
  vatRate: 4,
} as const;

export type DecimalInput = number | string | D;

/** Exact decimal from a number (via its shortest round-trip text, so 0.1 is 0.1), string or Decimal. */
export function toDecimal(value: DecimalInput): D {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new RangeError('decimalMath: non-finite number');
  }
  return new Decimal(value);
}

/** Rounds half away from zero to `scale` decimal places and returns a JS number. */
export function roundTo(value: DecimalInput, scale: number): number {
  return toDecimal(value).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP).toNumber();
}

export const roundQuantity = (v: DecimalInput): number => roundTo(v, SCALE.quantity);
export const roundMoneyExact = (v: DecimalInput): number => roundTo(v, SCALE.money);
export const roundUnitPrice = (v: DecimalInput): number => roundTo(v, SCALE.unitPrice);

/** Exact a * b rounded to `scale` places. */
export function mulRound(a: DecimalInput, b: DecimalInput, scale: number): number {
  return roundTo(toDecimal(a).mul(toDecimal(b)), scale);
}

/** Exact sum of the (non-null) addends rounded to `scale` places. */
export function sumExact(values: Array<DecimalInput | null | undefined>, scale: number): number {
  let acc: D = new Decimal(0);
  for (const v of values) {
    if (v === null || v === undefined) continue;
    acc = acc.plus(toDecimal(v));
  }
  return roundTo(acc, scale);
}

/** Exact a - b rounded to `scale` places. */
export function subRound(a: DecimalInput, b: DecimalInput, scale: number): number {
  return roundTo(toDecimal(a).minus(toDecimal(b)), scale);
}

/** Exact comparison: negative, 0 or positive (a <=> b). */
export function compareExact(a: DecimalInput, b: DecimalInput): number {
  return toDecimal(a).comparedTo(toDecimal(b));
}

/** True when the two values are equal as exact decimals. */
export function equalsExact(a: DecimalInput, b: DecimalInput): boolean {
  return toDecimal(a).equals(toDecimal(b));
}

/**
 * Recursively replaces every Prisma.Decimal inside `value` with a JS number.
 * Dates, Buffers, bigints, strings and primitives are returned untouched;
 * plain objects and arrays are rebuilt only when something inside changed
 * (structure is otherwise shared, so the common no-Decimal path allocates
 * nothing).
 */
export function deepDecimalToNumber<T>(value: T): T {
  return convert(value) as T;
}

function convert(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Decimal.isDecimal(value)) return (value as D).toNumber();
  if (value instanceof Date || value instanceof Uint8Array) return value;
  if (Array.isArray(value)) {
    let out: unknown[] | null = null;
    for (let i = 0; i < value.length; i++) {
      const c = convert(value[i]);
      if (c !== value[i]) {
        out ??= value.slice();
        out[i] = c;
      }
    }
    return out ?? value;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const src = value as Record<string, unknown>;
  let out: Record<string, unknown> | null = null;
  for (const key of Object.keys(src)) {
    const c = convert(src[key]);
    if (c !== src[key]) {
      out ??= { ...src };
      out[key] = c;
    }
  }
  return out ?? value;
}
