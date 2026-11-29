-- Forward fix for 20261129070000_integrity_guards: the canonical tracking
-- types are those of services/inventory/trackingType.ts (ported from NoraMedi):
-- QUANTITY | LOT | SERIALIZED. The original CHECK wrongly listed SERIAL/LOT_SERIAL
-- and rejected every serialized item. No production data exists yet.
-- Rollback: re-create the previous constraint (not recommended).
ALTER TABLE "InventoryItem" DROP CONSTRAINT IF EXISTS "InventoryItem_trackingType_check";
ALTER TABLE "InventoryItem" ADD CONSTRAINT "InventoryItem_trackingType_check"
  CHECK ("trackingType" IN ('QUANTITY','LOT','SERIALIZED'));
