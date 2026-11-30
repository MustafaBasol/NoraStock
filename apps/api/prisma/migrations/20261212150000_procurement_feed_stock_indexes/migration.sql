-- NORASTOCK-003 procurement projection feed, entities units / countSessions / custodyRecords (contract v1.3.0).
-- expand: additive indexes only (no data change). Rollback: DROP INDEX of the four indexes below.

-- CreateIndex
CREATE INDEX "InventoryUnit_siteId_updatedAt_id_idx" ON "InventoryUnit"("siteId", "updatedAt", "id");

-- CreateIndex
CREATE INDEX "InventoryCountSession_siteId_updatedAt_idx" ON "InventoryCountSession"("siteId", "updatedAt");

-- CreateIndex
CREATE INDEX "InventoryCountLine_siteId_updatedAt_sessionId_idx" ON "InventoryCountLine"("siteId", "updatedAt", "sessionId");

-- CreateIndex
CREATE INDEX "InventoryCustodyRecord_siteId_updatedAt_id_idx" ON "InventoryCustodyRecord"("siteId", "updatedAt", "id");
