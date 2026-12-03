-- NORASTOCK-011 SPEC-011-CORROBORATED-GAP: evidence class + bounded gap record of a re-baseline run. Additive only (two columns with a default / nullable + checks).
-- Rollback: ALTER TABLE "MigrationRebaselineRun" DROP CONSTRAINT "MigrationRebaselineRun_gap_consistency_check", DROP CONSTRAINT "MigrationRebaselineRun_evidenceClass_check", DROP COLUMN "gap", DROP COLUMN "evidenceClass";

-- AlterTable
ALTER TABLE "MigrationRebaselineRun" ADD COLUMN "evidenceClass" TEXT NOT NULL DEFAULT 'HISTORICAL_BACKUP',
ADD COLUMN "gap" JSONB;

ALTER TABLE "MigrationRebaselineRun" ADD CONSTRAINT "MigrationRebaselineRun_evidenceClass_check" CHECK ("evidenceClass" IN ('HISTORICAL_BACKUP', 'HISTORICAL_BACKUP_CORROBORATED_GAP'));
ALTER TABLE "MigrationRebaselineRun" ADD CONSTRAINT "MigrationRebaselineRun_gap_consistency_check" CHECK (("evidenceClass" = 'HISTORICAL_BACKUP' AND "gap" IS NULL) OR ("evidenceClass" = 'HISTORICAL_BACKUP_CORROBORATED_GAP' AND "gap" IS NOT NULL));
