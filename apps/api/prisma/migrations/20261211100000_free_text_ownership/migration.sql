-- KVKK free-text ownership markers (hand-written trigger part; the table matches schema.prisma).
--
-- Purpose
--   The NoraMedi -> NoraStock importer deliberately does NOT carry free text: migrated rows have NULL notes /
--   reasons (scripts/migration/lib/privacy.ts MUST_BE_NULL). NoraMedi keeps its original text and its BFF
--   "overlay" fills an EMPTY NoraStock free-text field from that retained copy. Without this table NoraMedi
--   cannot tell "NoraStock never had a value (migrated row)" from "the field was written / cleared in NoraStock
--   after the cutover", so a deletion done in NoraStock could be resurrected from NoraMedi's stale copy.
--   "FreeTextOwnership" records, durably, every (table, row, column) whose free-text value was CHANGED by an
--   UPDATE in NoraStock. NoraMedi treats those fields as NoraStock-owned and never overlays them again
--   (read via POST /api/v1/inventory/free-text-ownership).
--
-- Semantics
--   * Recorded by an AFTER UPDATE OF <free-text columns> trigger, per column, only when
--     OLD.col IS DISTINCT FROM NEW.col (text -> other text, text -> NULL, NULL -> text).
--     Re-writing the same value records nothing new (ON CONFLICT DO NOTHING on the primary key).
--   * INSERTs never record: rows created by the importer (INSERT only, enforced by
--     test/unit/migration/guardrails.test.ts) or natively in NoraStock have no NoraMedi copy to protect against.
--   * Monotonic: a marker is never updated or deleted (BEFORE UPDATE OR DELETE append-only trigger reusing
--     ns_reject_ledger_mutation from 20261129070000_integrity_guards). The ONLY removal path is the audited tenant
--     purge (scripts/tenant/purgeOrganization.ts, SET LOCAL norastock.ledger_purge = 'on'), which deletes the
--     tenant's markers by siteId together with everything else. The marker survives the row it describes being
--     deleted (no foreign keys on purpose).
--   * The table contains NO free text itself: only table name, row id, column name, siteId and a timestamp.
--   * Ledger tables need no trigger: InventoryTransaction and InventoryCustodyEvent reject every UPDATE
--     (append-only). SupplierTransaction is never updated by application code; its "description" is covered
--     anyway (defence in depth: a future UPDATE path is recorded instead of silently re-opening the overlay).
--
-- Rollback (no data in other tables changes):
--   DROP TRIGGER ns_free_text_item ON "InventoryItem"; DROP TRIGGER ns_free_text_batch ON "InventoryBatch";
--   DROP TRIGGER ns_free_text_supplier ON "Supplier"; DROP TRIGGER ns_free_text_invoice ON "PurchaseInvoice";
--   DROP TRIGGER ns_free_text_count_session ON "InventoryCountSession";
--   DROP TRIGGER ns_free_text_count_line ON "InventoryCountLine";
--   DROP TRIGGER ns_free_text_supplier_tx ON "SupplierTransaction";
--   DROP TRIGGER ns_append_only_free_text_ownership ON "FreeTextOwnership";
--   DROP FUNCTION ns_record_free_text_write(); DROP TABLE "FreeTextOwnership";
--   (and remove the model from schema.prisma). Rolling back re-opens the resurrection risk described above.

-- CreateTable
CREATE TABLE "FreeTextOwnership" (
    "tableName" TEXT NOT NULL,
    "rowId" TEXT NOT NULL,
    "column" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "firstWrittenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FreeTextOwnership_pkey" PRIMARY KEY ("rowId","column","tableName")
);

-- CreateIndex
CREATE INDEX "FreeTextOwnership_siteId_rowId_idx" ON "FreeTextOwnership"("siteId", "rowId");

-- ── Recording trigger ──────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ns_record_free_text_write() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  col text;
  changed boolean;
  i int := 0;
BEGIN
  -- TG_ARGV = the free-text column names of TG_TABLE_NAME to watch.
  WHILE i < TG_NARGS LOOP
    col := TG_ARGV[i];
    EXECUTE format('SELECT ($1).%1$I IS DISTINCT FROM ($2).%1$I', col) INTO changed USING OLD, NEW;
    IF changed THEN
      INSERT INTO "FreeTextOwnership" ("tableName", "rowId", "column", "siteId")
      VALUES (TG_TABLE_NAME, NEW.id, col, NEW."siteId")
      ON CONFLICT DO NOTHING;
    END IF;
    i := i + 1;
  END LOOP;
  RETURN NULL;
END $$;

CREATE TRIGGER ns_free_text_item AFTER UPDATE OF "notes" ON "InventoryItem"
  FOR EACH ROW EXECUTE FUNCTION ns_record_free_text_write('notes');
CREATE TRIGGER ns_free_text_batch AFTER UPDATE OF "notes" ON "InventoryBatch"
  FOR EACH ROW EXECUTE FUNCTION ns_record_free_text_write('notes');
CREATE TRIGGER ns_free_text_supplier AFTER UPDATE OF "notes" ON "Supplier"
  FOR EACH ROW EXECUTE FUNCTION ns_record_free_text_write('notes');
CREATE TRIGGER ns_free_text_invoice AFTER UPDATE OF "notes", "documentKey", "cancellationReason" ON "PurchaseInvoice"
  FOR EACH ROW EXECUTE FUNCTION ns_record_free_text_write('notes', 'documentKey', 'cancellationReason');
CREATE TRIGGER ns_free_text_count_session AFTER UPDATE OF "notes", "reconciliationReason" ON "InventoryCountSession"
  FOR EACH ROW EXECUTE FUNCTION ns_record_free_text_write('notes', 'reconciliationReason');
CREATE TRIGGER ns_free_text_count_line AFTER UPDATE OF "note" ON "InventoryCountLine"
  FOR EACH ROW EXECUTE FUNCTION ns_record_free_text_write('note');
CREATE TRIGGER ns_free_text_supplier_tx AFTER UPDATE OF "description" ON "SupplierTransaction"
  FOR EACH ROW EXECUTE FUNCTION ns_record_free_text_write('description');

-- ── Monotonic: markers are never updated or deleted (tenant purge excepted) ──
CREATE TRIGGER ns_append_only_free_text_ownership BEFORE UPDATE OR DELETE ON "FreeTextOwnership"
  FOR EACH ROW EXECUTE FUNCTION ns_reject_ledger_mutation();
