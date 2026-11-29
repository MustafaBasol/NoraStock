import { PrismaClient, type Prisma } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { config } from './config.js';
import { deepDecimalToNumber } from './lib/decimalMath.js';

/**
 * NORASTOCK-DECIMAL: every quantity / cost / money column is NUMERIC(p,s) in
 * PostgreSQL (docs/engineering/numeric-precision.md) while the services, the
 * routes and the JSON API keep working with JS `number`. This client closes the
 * gap in ONE place:
 *
 *  - `result` extension: each Decimal column is exposed as a plain `number`
 *    (value AND static type) on every read — top-level, nested `include`/
 *    `select` relations, create/update/upsert/delete return values, and
 *    interactive-transaction clients (`$transaction(async (tx) => …)` receives
 *    the extended client).
 *  - `query` extension: `aggregate` / `groupBy` results (`_sum/_avg/_min/_max`
 *    are Decimals the result extension cannot see) and `$queryRaw` /
 *    `$queryRawUnsafe` numeric columns are deep-converted to numbers.
 *
 * Writes keep passing numbers; Prisma serialises them as exact decimal text
 * and PostgreSQL rounds to the column scale. `{ increment }` / `{ decrement }`
 * and guarded `updateMany({ where: { currentStock: { gte } } })` are evaluated
 * by PostgreSQL in exact NUMERIC arithmetic.
 */
const nn = <K extends string>(k: K) => ({
  needs: { [k]: true } as { [P in K]: true },
  compute: (m: { [P in K]: unknown }): number => Number(m[k]),
});
const nullable = <K extends string>(k: K) => ({
  needs: { [k]: true } as { [P in K]: true },
  compute: (m: { [P in K]: unknown }): number | null => (m[k] === null || m[k] === undefined ? null : Number(m[k])),
});

const base = new PrismaClient({
  adapter: new PrismaPg({
    connectionString: config.DATABASE_URL,
    max: config.DB_POOL_MAX,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    application_name: process.env.NORASTOCK_PROCESS_NAME ?? 'norastock-api',
    allowExitOnIdle: config.NODE_ENV === 'test',
  }),
});

const prisma = base.$extends({
  name: 'decimal-to-number',
  result: {
    inventoryItem: {
      currentStock: nn('currentStock'),
      minimumStock: nn('minimumStock'),
      maximumStock: nullable('maximumStock'),
      unitCost: nullable('unitCost'),
      conversionFactor: nullable('conversionFactor'),
    },
    inventoryTransaction: {
      quantity: nn('quantity'),
      unitCost: nullable('unitCost'),
      quantityInBaseUnit: nullable('quantityInBaseUnit'),
    },
    supplierTransaction: { amount: nn('amount') },
    purchaseInvoice: { subtotal: nn('subtotal'), vatAmount: nn('vatAmount'), total: nn('total') },
    purchaseInvoiceItem: {
      quantity: nn('quantity'),
      quantityInBaseUnit: nullable('quantityInBaseUnit'),
      unitPrice: nn('unitPrice'),
      vatRate: nn('vatRate'),
      lineTotal: nn('lineTotal'),
    },
    inventoryBatch: { quantity: nn('quantity'), receivedQuantity: nn('receivedQuantity'), unitCost: nullable('unitCost') },
    inventoryCustodyRecord: { quantity: nn('quantity') },
    inventoryCustodyEvent: { quantity: nn('quantity') },
    inventoryCountLine: { expectedQuantity: nn('expectedQuantity'), countedQuantity: nn('countedQuantity') },
    consumptionKitLine: { quantity: nn('quantity') },
    stockReservation: { quantity: nn('quantity') },
  },
  query: {
    $allModels: {
      async aggregate({ args, query }) {
        return deepDecimalToNumber(await query(args));
      },
      async groupBy({ args, query }) {
        return deepDecimalToNumber(await query(args));
      },
    },
    async $queryRaw({ args, query }) {
      return deepDecimalToNumber(await query(args));
    },
    async $queryRawUnsafe({ args, query }) {
      return deepDecimalToNumber(await query(args));
    },
  },
});

/**
 * The shape a model row has through THIS client: every Prisma.Decimal column
 * is a `number`. Use it instead of `Prisma.<Model>GetPayload<…>` (which is the
 * raw, Decimal-typed shape the unextended client would return).
 */
export type Numeric<T> = {
  [K in keyof T]: T[K] extends Prisma.Decimal ? number : T[K] extends Prisma.Decimal | null ? number | null : T[K];
};

export type Db = typeof prisma;
export type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
export default prisma;
