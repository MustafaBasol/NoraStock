-- NORASTOCK-DECIMAL: exact fixed-precision storage for every quantity / cost / money column.
--
-- Conversion rule (documented in docs/engineering/numeric-precision.md): every
-- DOUBLE PRECISION column becomes NUMERIC(p,s) via
--   USING round(col::numeric, s)
-- col::numeric on a double uses the shortest round-trip decimal text (15
-- significant digits), so 0.1 -> 0.1 (not 0.1000000000000000055...), and
-- round() is half-away-from-zero. Column defaults, the CHECK constraints
-- (conversionFactor > 0, lot/custody quantity >= 0, reservation/kit
-- quantity > 0), the append-only/same-site triggers and every index are
-- untouched: ALTER TYPE rewrites the table without firing row triggers and
-- re-casts the CHECK expressions to numeric automatically.
--
-- A column default of 0/1 stays valid: `DEFAULT 0` is re-cast by ALTER TYPE.

ALTER TABLE "InventoryItem"
  ALTER COLUMN "currentStock" TYPE NUMERIC(20,6) USING round("currentStock"::numeric, 6),
  ALTER COLUMN "minimumStock" TYPE NUMERIC(20,6) USING round("minimumStock"::numeric, 6),
  ALTER COLUMN "maximumStock" TYPE NUMERIC(20,6) USING round("maximumStock"::numeric, 6),
  ALTER COLUMN "unitCost" TYPE NUMERIC(18,6) USING round("unitCost"::numeric, 6),
  ALTER COLUMN "conversionFactor" TYPE NUMERIC(20,8) USING round("conversionFactor"::numeric, 8);

ALTER TABLE "InventoryTransaction"
  ALTER COLUMN "quantity" TYPE NUMERIC(20,6) USING round("quantity"::numeric, 6),
  ALTER COLUMN "unitCost" TYPE NUMERIC(18,6) USING round("unitCost"::numeric, 6),
  ALTER COLUMN "quantityInBaseUnit" TYPE NUMERIC(20,6) USING round("quantityInBaseUnit"::numeric, 6);

ALTER TABLE "SupplierTransaction"
  ALTER COLUMN "amount" TYPE NUMERIC(18,2) USING round("amount"::numeric, 2);

ALTER TABLE "PurchaseInvoice"
  ALTER COLUMN "subtotal" TYPE NUMERIC(18,2) USING round("subtotal"::numeric, 2),
  ALTER COLUMN "vatAmount" TYPE NUMERIC(18,2) USING round("vatAmount"::numeric, 2),
  ALTER COLUMN "total" TYPE NUMERIC(18,2) USING round("total"::numeric, 2);

ALTER TABLE "PurchaseInvoiceItem"
  ALTER COLUMN "quantity" TYPE NUMERIC(20,6) USING round("quantity"::numeric, 6),
  ALTER COLUMN "quantityInBaseUnit" TYPE NUMERIC(20,6) USING round("quantityInBaseUnit"::numeric, 6),
  ALTER COLUMN "unitPrice" TYPE NUMERIC(18,6) USING round("unitPrice"::numeric, 6),
  ALTER COLUMN "vatRate" TYPE NUMERIC(7,4) USING round("vatRate"::numeric, 4),
  ALTER COLUMN "lineTotal" TYPE NUMERIC(18,2) USING round("lineTotal"::numeric, 2);

ALTER TABLE "InventoryBatch"
  ALTER COLUMN "quantity" TYPE NUMERIC(20,6) USING round("quantity"::numeric, 6),
  ALTER COLUMN "receivedQuantity" TYPE NUMERIC(20,6) USING round("receivedQuantity"::numeric, 6),
  ALTER COLUMN "unitCost" TYPE NUMERIC(18,6) USING round("unitCost"::numeric, 6);

ALTER TABLE "InventoryCustodyRecord"
  ALTER COLUMN "quantity" TYPE NUMERIC(20,6) USING round("quantity"::numeric, 6);

ALTER TABLE "InventoryCustodyEvent"
  ALTER COLUMN "quantity" TYPE NUMERIC(20,6) USING round("quantity"::numeric, 6);

ALTER TABLE "InventoryCountLine"
  ALTER COLUMN "expectedQuantity" TYPE NUMERIC(20,6) USING round("expectedQuantity"::numeric, 6),
  ALTER COLUMN "countedQuantity" TYPE NUMERIC(20,6) USING round("countedQuantity"::numeric, 6);

ALTER TABLE "ConsumptionKitLine"
  ALTER COLUMN "quantity" TYPE NUMERIC(20,6) USING round("quantity"::numeric, 6);

ALTER TABLE "StockReservation"
  ALTER COLUMN "quantity" TYPE NUMERIC(20,6) USING round("quantity"::numeric, 6);
