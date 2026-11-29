-- At most one default storage location per site. locationService relies on
-- this partial unique index (P2002 → retry) to serialise concurrent default
-- swaps; without it two concurrent swaps can leave two defaults.
-- Rollback: DROP INDEX "InventoryLocation_one_default_per_site";
CREATE UNIQUE INDEX "InventoryLocation_one_default_per_site" ON "InventoryLocation"("siteId") WHERE "isDefault" = true;
