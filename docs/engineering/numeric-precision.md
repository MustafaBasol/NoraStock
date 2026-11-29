# Numeric precision (NORASTOCK-DECIMAL)

Every quantity, cost and money column is a fixed-precision `NUMERIC(p,s)` in PostgreSQL
(Prisma `Decimal @db.Decimal(p,s)`). The API contract is unchanged: JSON carries plain
`number`s, and services work with JS `number` — `src/db.ts` converts at the client boundary.

## Why

`DOUBLE PRECISION` cannot represent 0.1: ten movements of 0.1 never sum to 1, a stock that "should"
be 0 ends at `1.3877787807814457e-17`, guarded decrements (`currentStock >= q`) refuse the last unit,
and JS float sums of invoice lines drift. With `NUMERIC`, increments, decrements, guards and `SUM()`
are exact in the database; JS only rounds at the edges, and does so with exact decimal arithmetic.

## Column table

| Class | Type | Why this scale | Columns |
|---|---|---|---|
| Quantity | `NUMERIC(20,6)` | Six places is finer than any real unit (ml/g/fractions); 14 integer digits; one scale for every quantity so movement, lot, custody, count and reservation values compare exactly | `InventoryItem.currentStock/minimumStock/maximumStock`; `InventoryTransaction.quantity/quantityInBaseUnit`; `PurchaseInvoiceItem.quantity/quantityInBaseUnit`; `InventoryBatch.quantity/receivedQuantity`; `InventoryCustodyRecord.quantity`; `InventoryCustodyEvent.quantity`; `InventoryCountLine.expectedQuantity/countedQuantity`; `ConsumptionKitLine.quantity`; `StockReservation.quantity` |
| Conversion factor | `NUMERIC(20,8)` | Two extra places so a 1/3 factor (0.33333333) multiplied by a purchase quantity stays within 1e-6 of the exact result | `InventoryItem.conversionFactor` |
| Unit cost / price | `NUMERIC(18,6)` | Weighted-average cost and per-base-unit cost (price / factor) are divisions; six places keep them stable; the code never rounded them before | `InventoryItem.unitCost`; `InventoryTransaction.unitCost`; `InventoryBatch.unitCost`; `PurchaseInvoiceItem.unitPrice` |
| Money total | `NUMERIC(18,2)` | The code already rounds every net / VAT / line / header amount to cents (half-up), so cents are the existing precision (max 1e16) | `PurchaseInvoice.subtotal/vatAmount/total`; `PurchaseInvoiceItem.lineTotal`; `SupplierTransaction.amount` |
| VAT rate | `NUMERIC(7,4)` | A fraction (0.20 = 20 %), validated to 0..1; four places = 0.01 % granularity | `PurchaseInvoiceItem.vatRate` |

26 columns in total. Defaults (`0`, `1`), the CHECK constraints (`conversionFactor > 0`, lot / custody
quantity `>= 0`, reservation / kit quantity `> 0`, `trackingType` allow-list), the same-site and
append-only triggers and all indexes are unchanged: `ALTER COLUMN … TYPE` rewrites the table without
firing row triggers and re-casts the CHECK expressions.

## Conversion rule (migration `20261210100000_decimal_numeric_columns`)

`ALTER COLUMN c TYPE NUMERIC(p,s) USING round(c::numeric, s)`.
`double::numeric` uses the shortest round-trip decimal text (15 significant digits), so a stored `0.1`
becomes exactly `0.1` (not `0.1000000000000000055…`). `round()` is half away from zero — the same rule
PostgreSQL applies when a value is later inserted. The only values that change are those with more
decimals than their scale (e.g. `33.3333333333333 → 33.333333`, `0.0000004999 → 0`); nothing else moves.
The migration takes an ACCESS EXCLUSIVE lock per table while it rewrites it (seconds for the tables here;
schedule it in the maintenance window for very large ledgers).

## Runtime (`src/db.ts`, `src/lib/decimalMath.ts`)

* `$extends({ result })` exposes each Decimal column as `number` — value **and static type** — on every
  read: top-level, nested `include`/`select`, create/update/upsert returns and interactive transactions
  (`Tx`). `Numeric<T>` maps a `Prisma.<Model>GetPayload` type to the same number shape.
* `$extends({ query })` deep-converts `aggregate` / `groupBy` results and `$queryRaw` / `$queryRawUnsafe` rows.
  `COUNT()` stays `bigint`.
* Writes still pass `number`; Prisma sends exact decimal text and PostgreSQL rounds to the scale.
  `{ increment }` / `{ decrement }` and guarded `updateMany({ where: { currentStock: { gte } } })` are
  evaluated in exact NUMERIC arithmetic by the database.
* `decimalMath.ts` (decimal.js via `Prisma.Decimal`) is used wherever JS used to do float arithmetic whose
  result is persisted, compared or returned: unit conversion (`mulRound`), weighted-average cost,
  invoice line / VAT / header totals, supplier balance, custody split remainders, stock availability,
  count variance, reservation sums, valuation (`qty x cost`) sums. Rounding mode: half away from zero.
* Entry points quantise input to the storage scale once (movement, consume / reserve requirement
  aggregation, custody, count, invoice lines) so the value that is checked is the value that is stored.
  A quantity or factor that would round to zero is refused (`INVENTORY_QUANTITY_INVALID`) instead of
  being stored as 0; a converted quantity >= 1e14 is refused; one invoice line is capped at 1e12 money.
* Serialised purchase lines split their (purchase-unit) quantity over N units with the LAST unit taking the
  remainder, so the N rows sum exactly to the line quantity.

## Preserved semantics

* `quantityPrecision` (integer-only units reject fractions) is untouched.
* Money: each line net and VAT is rounded half-up to cents first; header = exact sum of the rounded line
  amounts, so `subtotal + vatAmount === total` exactly. The old `toFixed(6)` quirk is replaced by exact
  decimal multiplication; results are identical except for products that were wrong by float error.
* The raw SQL valuation queries already cast `::float`; they now sum exact NUMERIC first.

## Known, documented consequences

* Quantisation is deterministic, not magic: issuing `1/3` (0.333333) three times from 1 leaves `0.000001`.
* A conversion factor is limited to 8 decimals, a quantity to 6, a unit cost to 6, VAT to 4.

## Migration rehearsal (evidence)

Procedure used: fresh DB, `prisma migrate deploy` up to `20261129090000_one_default_location_per_site`,
`prisma/seed.ts`, plus synthetic rows written under the OLD schema (0.1+0.2 stock, ten 0.1 receipts,
1/3 conversion factor, 100/3 costs, 33.333333, 0.0000004999 stock, fractional invoice lines / kit /
reservation / count / custody rows; 646 numeric values over all 26 columns), snapshot of every value,
apply this migration, compare.

* Values changed: 8, every one explained by `round(old, scale)` (0 unexplained):
  `0.333333333333333→0.333333` (kit line), `0.99999999→1.000000` (count), `0.333333333333333→0.33333333`
  (factor), `0.0000004999→0` (stock), `33.3333333333333→33.333333` (item and movement cost),
  `0.0000005→0.000001` (cost, half away from zero), `0.0333333→0.033333` (invoice line base qty).
* Totals reconcile before/after, byte-identical: sum(currentStock) 3700.300000; sum(stock x cost)
  89501.533333; sum(movement quantity) 3660.000000; sum(invoice total) 118236.94; sum(custody quantity)
  3220.000000; invoice subtotal+VAT=total 3/3; invoice total = sum(lines) 3/3; items whose stock equals the
  sum of their lots 10/10.
* `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code` is empty
  after the migration (CI drift gate).
