-- NoraStock integrity guards (hand-written; not expressible in Prisma schema).
--
-- 1. Same-site referential integrity: a row may only reference inventory rows
--    of its OWN site (defence in depth behind application scoping; ports and
--    generalises NoraMedi 20260912130000_add_inventory_location_cross_clinic_guard).
-- 2. Tenant consistency: Site/SiteAccess/InventoryItem organization coherence.
-- 3. Append-only ledgers: AuditLog, InventoryTransaction, InventoryCustodyEvent
--    reject UPDATE/DELETE. The only bypass is the audited tenant-purge tool,
--    which sets `SET LOCAL norastock.ledger_purge = 'on'` in its transaction.
-- 4. CHECK constraints for physical quantities and identity pairs.
--    InventoryItem.currentStock is deliberately NOT constrained: NoraMedi's
--    'warn' insufficient-stock mode legitimately drives quantity-tracked
--    stock below zero (treatmentStockDeduction.ts). Lots and custody parcels
--    are physical and can never be negative.
--
-- Rollback: DROP the triggers/functions/constraints below (no data change).

-- ── 1. Same-site references ────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ns_assert_same_site() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  col text;
  ref_table text;
  ref_id text;
  ref_site text;
  i int := 0;
BEGIN
  -- TG_ARGV = (column, referenced_table, column, referenced_table, ...)
  WHILE i < TG_NARGS LOOP
    col := TG_ARGV[i];
    ref_table := TG_ARGV[i + 1];
    EXECUTE format('SELECT ($1).%I::text', col) INTO ref_id USING NEW;
    IF ref_id IS NOT NULL THEN
      EXECUTE format('SELECT "siteId" FROM %I WHERE id = $1', ref_table) INTO ref_site USING ref_id;
      IF ref_site IS NULL OR ref_site <> NEW."siteId" THEN
        RAISE EXCEPTION 'NS_CROSS_SITE_REFERENCE: %.% references % outside site', TG_TABLE_NAME, col, ref_table
          USING ERRCODE = '23514';
      END IF;
    END IF;
    i := i + 2;
  END LOOP;
  RETURN NEW;
END $$;

CREATE TRIGGER ns_same_site_item BEFORE INSERT OR UPDATE ON "InventoryItem"
  FOR EACH ROW EXECUTE FUNCTION ns_assert_same_site('purchaseUnitId','InventoryUnit','consumptionUnitId','InventoryUnit');
CREATE TRIGGER ns_same_site_tx BEFORE INSERT ON "InventoryTransaction"
  FOR EACH ROW EXECUTE FUNCTION ns_assert_same_site('itemId','InventoryItem','batchId','InventoryBatch','locationId','InventoryLocation','unitId','InventoryUnit','kitId','ConsumptionKit');
CREATE TRIGGER ns_same_site_supplier_tx BEFORE INSERT OR UPDATE ON "SupplierTransaction"
  FOR EACH ROW EXECUTE FUNCTION ns_assert_same_site('supplierId','Supplier');
CREATE TRIGGER ns_same_site_invoice BEFORE INSERT OR UPDATE ON "PurchaseInvoice"
  FOR EACH ROW EXECUTE FUNCTION ns_assert_same_site('supplierId','Supplier','receivingLocationId','InventoryLocation');
CREATE TRIGGER ns_same_site_invoice_item BEFORE INSERT OR UPDATE ON "PurchaseInvoiceItem"
  FOR EACH ROW EXECUTE FUNCTION ns_assert_same_site('invoiceId','PurchaseInvoice','inventoryItemId','InventoryItem','unitId','InventoryUnit');
CREATE TRIGGER ns_same_site_batch BEFORE INSERT OR UPDATE ON "InventoryBatch"
  FOR EACH ROW EXECUTE FUNCTION ns_assert_same_site('itemId','InventoryItem','supplierId','Supplier');
CREATE TRIGGER ns_same_site_custody_record BEFORE INSERT OR UPDATE ON "InventoryCustodyRecord"
  FOR EACH ROW EXECUTE FUNCTION ns_assert_same_site('itemId','InventoryItem','batchId','InventoryBatch','physicalLocationId','InventoryLocation');
CREATE TRIGGER ns_same_site_custody_event BEFORE INSERT ON "InventoryCustodyEvent"
  FOR EACH ROW EXECUTE FUNCTION ns_assert_same_site('custodyRecordId','InventoryCustodyRecord','itemId','InventoryItem','batchId','InventoryBatch','fromPhysicalLocationId','InventoryLocation','toPhysicalLocationId','InventoryLocation');
CREATE TRIGGER ns_same_site_count_session BEFORE INSERT OR UPDATE ON "InventoryCountSession"
  FOR EACH ROW EXECUTE FUNCTION ns_assert_same_site('locationId','InventoryLocation');
CREATE TRIGGER ns_same_site_count_line BEFORE INSERT OR UPDATE ON "InventoryCountLine"
  FOR EACH ROW EXECUTE FUNCTION ns_assert_same_site('sessionId','InventoryCountSession','itemId','InventoryItem','batchId','InventoryBatch','adjustmentTransactionId','InventoryTransaction');
CREATE TRIGGER ns_same_site_reservation BEFORE INSERT OR UPDATE ON "StockReservation"
  FOR EACH ROW EXECUTE FUNCTION ns_assert_same_site('itemId','InventoryItem','batchId','InventoryBatch');

CREATE OR REPLACE FUNCTION ns_assert_kit_line_same_site() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT "siteId" FROM "ConsumptionKit" WHERE id = NEW."kitId")
     IS DISTINCT FROM (SELECT "siteId" FROM "InventoryItem" WHERE id = NEW."itemId") THEN
    RAISE EXCEPTION 'NS_CROSS_SITE_REFERENCE: ConsumptionKitLine item outside kit site' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ns_same_site_kit_line BEFORE INSERT OR UPDATE ON "ConsumptionKitLine"
  FOR EACH ROW EXECUTE FUNCTION ns_assert_kit_line_same_site();

-- ── 2. Tenant consistency ──────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ns_assert_site_org() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT "organizationId" FROM "Site" WHERE id = NEW."siteId") IS DISTINCT FROM NEW."organizationId" THEN
    RAISE EXCEPTION 'NS_CROSS_TENANT_REFERENCE: %.siteId belongs to another organization', TG_TABLE_NAME
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ns_site_org_item BEFORE INSERT OR UPDATE ON "InventoryItem"
  FOR EACH ROW EXECUTE FUNCTION ns_assert_site_org();
CREATE TRIGGER ns_site_org_site_access BEFORE INSERT OR UPDATE ON "SiteAccess"
  FOR EACH ROW EXECUTE FUNCTION ns_assert_site_org();

CREATE OR REPLACE FUNCTION ns_assert_site_access_membership() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "Membership" m WHERE m.id = NEW."membershipId"
                 AND m."organizationId" = NEW."organizationId" AND m."userId" = NEW."userId") THEN
    RAISE EXCEPTION 'NS_CROSS_TENANT_REFERENCE: SiteAccess does not match its membership' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ns_site_access_membership BEFORE INSERT OR UPDATE ON "SiteAccess"
  FOR EACH ROW EXECUTE FUNCTION ns_assert_site_access_membership();

CREATE OR REPLACE FUNCTION ns_assert_site_link_tenant() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "IntegrationTenantLink" t JOIN "Site" s ON s."organizationId" = t."organizationId"
                 WHERE t.id = NEW."tenantLinkId" AND t."integrationId" = NEW."integrationId" AND s.id = NEW."siteId") THEN
    RAISE EXCEPTION 'NS_CROSS_TENANT_REFERENCE: IntegrationSiteLink site outside linked tenant' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ns_site_link_tenant BEFORE INSERT OR UPDATE ON "IntegrationSiteLink"
  FOR EACH ROW EXECUTE FUNCTION ns_assert_site_link_tenant();

-- ── 3. Append-only ledgers ─────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ns_reject_ledger_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('norastock.ledger_purge', true) = 'on' AND TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'NS_APPEND_ONLY: % rows are immutable (%)', TG_TABLE_NAME, TG_OP USING ERRCODE = '42501';
END $$;
CREATE TRIGGER ns_append_only_audit BEFORE UPDATE OR DELETE ON "AuditLog"
  FOR EACH ROW EXECUTE FUNCTION ns_reject_ledger_mutation();
CREATE TRIGGER ns_append_only_tx BEFORE UPDATE OR DELETE ON "InventoryTransaction"
  FOR EACH ROW EXECUTE FUNCTION ns_reject_ledger_mutation();
CREATE TRIGGER ns_append_only_custody_event BEFORE UPDATE OR DELETE ON "InventoryCustodyEvent"
  FOR EACH ROW EXECUTE FUNCTION ns_reject_ledger_mutation();

-- ── 4. CHECK constraints ───────────────────────────────────────────────────
ALTER TABLE "InventoryItem" ADD CONSTRAINT "InventoryItem_productId_pair_check"
  CHECK (("productIdScheme" IS NULL AND "productIdValue" IS NULL)
      OR ("productIdScheme" IS NOT NULL AND "productIdValue" IS NOT NULL));
ALTER TABLE "InventoryItem" ADD CONSTRAINT "InventoryItem_conversionFactor_positive"
  CHECK ("conversionFactor" IS NULL OR "conversionFactor" > 0);
ALTER TABLE "InventoryItem" ADD CONSTRAINT "InventoryItem_trackingType_check"
  CHECK ("trackingType" IN ('QUANTITY','LOT','SERIAL','LOT_SERIAL'));
ALTER TABLE "InventoryBatch" ADD CONSTRAINT "InventoryBatch_quantity_nonnegative"
  CHECK ("quantity" >= 0 AND "receivedQuantity" >= 0);
ALTER TABLE "InventoryCustodyRecord" ADD CONSTRAINT "InventoryCustodyRecord_quantity_nonnegative"
  CHECK ("quantity" >= 0);
ALTER TABLE "InventoryCustodyRecord" ADD CONSTRAINT "InventoryCustodyRecord_location_check"
  CHECK ("location" IN ('WAREHOUSE','STAFF','PRACTITIONER','IN_TRANSIT','RETURN_PENDING','CONSUMED','LOST','DAMAGED','EXPIRED'));
ALTER TABLE "StockReservation" ADD CONSTRAINT "StockReservation_quantity_positive"
  CHECK ("quantity" > 0);
ALTER TABLE "ConsumptionKitLine" ADD CONSTRAINT "ConsumptionKitLine_quantity_positive"
  CHECK ("quantity" > 0);
ALTER TABLE "OutboxEvent" ADD CONSTRAINT "OutboxEvent_status_check"
  CHECK ("status" IN ('PENDING','DISPATCHED','DEAD'));
