-- NORASTOCK-003 procurement projection feed (GET /api/integration/v1/procurement), contract v1.3.0.
-- expand: additive indexes only (no data change). Rollback: DROP INDEX of the four indexes below.

-- CreateIndex
CREATE INDEX "Supplier_siteId_updatedAt_id_idx" ON "Supplier"("siteId", "updatedAt", "id");

-- CreateIndex
CREATE INDEX "InventoryLocation_siteId_updatedAt_id_idx" ON "InventoryLocation"("siteId", "updatedAt", "id");

-- CreateIndex
CREATE INDEX "PurchaseInvoice_siteId_updatedAt_idx" ON "PurchaseInvoice"("siteId", "updatedAt");

-- CreateIndex
CREATE INDEX "PurchaseInvoiceItem_siteId_updatedAt_invoiceId_idx" ON "PurchaseInvoiceItem"("siteId", "updatedAt", "invoiceId");
