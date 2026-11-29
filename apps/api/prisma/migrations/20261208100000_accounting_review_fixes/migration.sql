-- Accounting review 2026-11 (fixacct).
-- M7: record WHICH integration wrote a ledger row, so reversal authorization is tied to the integration identity and not only to
--     the free-text externalSource. Nullable: native writers and pre-existing rows keep NULL (reversal.ts falls back to the
--     externalSource match for NULL legacy rows only; new rows can no longer be spoofed because native callers cannot set
--     externalSource). No FK on purpose: the ledger is append-only and an integration client may be deleted later.
-- Rollback: ALTER TABLE "InventoryTransaction" DROP COLUMN "writtenByIntegrationId";
ALTER TABLE "InventoryTransaction" ADD COLUMN "writtenByIntegrationId" TEXT;

-- L8: split-off custody destinations in a terminal location were stored active. Forward data fix (idempotent).
UPDATE "InventoryCustodyRecord" SET "isActive" = false
 WHERE "isActive" = true AND "location" IN ('CONSUMED', 'LOST', 'DAMAGED', 'EXPIRED');
