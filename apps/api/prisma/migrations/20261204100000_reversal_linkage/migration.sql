-- Explicit reversal linkage on the append-only InventoryTransaction ledger.
-- A compensating 'in' row (reason external_reversal) points at the 'out' row it cancels, so net
-- consumption reporting (services/inventory/netConsumption.ts) no longer relies on free-text
-- referenceType/referenceId strings (which an integration could in principle collide with).
-- Partial / multiple reversals of one original are representable (several rows, one target).
-- Rollback: drop the trigger, function, check, index, FK and column (no other data change).

ALTER TABLE "InventoryTransaction" ADD COLUMN "reversesTransactionId" TEXT;

-- NO ACTION (not SET NULL): the ledger is append-only, a SET NULL cascade would be an UPDATE.
ALTER TABLE "InventoryTransaction" ADD CONSTRAINT "InventoryTransaction_reversesTransactionId_fkey"
  FOREIGN KEY ("reversesTransactionId") REFERENCES "InventoryTransaction"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

CREATE INDEX "InventoryTransaction_siteId_reversesTransactionId_idx" ON "InventoryTransaction"("siteId", "reversesTransactionId");

-- Backfill from the legacy (referenceType, referenceId) linkage written by consumption/reversal.ts.
-- The ledger is append-only, so the guard trigger is disabled for this one data statement.
ALTER TABLE "InventoryTransaction" DISABLE TRIGGER ns_append_only_tx;
UPDATE "InventoryTransaction" r
   SET "reversesTransactionId" = o.id
  FROM "InventoryTransaction" o
 WHERE r."type" = 'in' AND r."reason" = 'external_reversal' AND r."referenceType" = 'REVERSAL'
   AND o.id = r."referenceId" AND o."siteId" = r."siteId" AND o."itemId" = r."itemId" AND o."type" = 'out';
ALTER TABLE "InventoryTransaction" ENABLE TRIGGER ns_append_only_tx;

ALTER TABLE "InventoryTransaction" ADD CONSTRAINT "InventoryTransaction_reversal_is_in_check"
  CHECK ("reversesTransactionId" IS NULL OR "type" = 'in');

-- Same-site coverage (replaces ns_same_site_tx with the extra column) + target shape.
DROP TRIGGER ns_same_site_tx ON "InventoryTransaction";
CREATE TRIGGER ns_same_site_tx BEFORE INSERT ON "InventoryTransaction"
  FOR EACH ROW EXECUTE FUNCTION ns_assert_same_site('itemId','InventoryItem','batchId','InventoryBatch','locationId','InventoryLocation','unitId','InventoryUnit','kitId','ConsumptionKit','reversesTransactionId','InventoryTransaction');

CREATE OR REPLACE FUNCTION ns_assert_reversal_target() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."reversesTransactionId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "InventoryTransaction" o
     WHERE o.id = NEW."reversesTransactionId" AND o."type" = 'out' AND o."itemId" = NEW."itemId"
  ) THEN
    RAISE EXCEPTION 'NS_INVALID_REVERSAL_TARGET: a reversal must reference an out movement of the same item' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ns_reversal_target BEFORE INSERT ON "InventoryTransaction"
  FOR EACH ROW EXECUTE FUNCTION ns_assert_reversal_target();
