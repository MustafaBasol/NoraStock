-- NORASTOCK-011 Part B: durable NoraMedi import run (machine-verifiable cutover attestation). Additive only (new table).
-- Rollback: DROP TABLE "MigrationImportRun".

-- CreateTable
CREATE TABLE "MigrationImportRun" (
    "id" TEXT NOT NULL,
    "integrationId" TEXT NOT NULL,
    "tenantLinkId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "externalOrganizationId" TEXT NOT NULL,
    "manifestSha256" TEXT NOT NULL,
    "formatVersion" INTEGER NOT NULL,
    "exporterVersion" TEXT NOT NULL,
    "exportedAt" TIMESTAMP(3) NOT NULL,
    "sourceSnapshot" TEXT,
    "sourceDatabaseNameSha256" TEXT,
    "targetSchemaMigration" TEXT NOT NULL,
    "reconcileMode" TEXT NOT NULL,
    "reconcileChecks" INTEGER NOT NULL,
    "clinics" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'COMPLETED',
    "revokedAt" TIMESTAMP(3),
    "revokedReason" TEXT,
    "importedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MigrationImportRun_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MigrationImportRun_status_check" CHECK ("status" IN ('COMPLETED', 'REVOKED')),
    CONSTRAINT "MigrationImportRun_reconcileMode_check" CHECK ("reconcileMode" IN ('pre-live', 'post-live')),
    CONSTRAINT "MigrationImportRun_revokedReason_check" CHECK ("revokedReason" IS NULL OR "revokedReason" IN ('DATA_ERROR', 'RE_MIGRATION_REQUIRED', 'OPERATOR_REQUEST', 'SUPERSEDED')),
    CONSTRAINT "MigrationImportRun_manifestSha256_check" CHECK ("manifestSha256" ~ '^[0-9a-f]{64}$')
);

-- CreateIndex
CREATE UNIQUE INDEX "MigrationImportRun_integrationId_manifestSha256_key" ON "MigrationImportRun"("integrationId", "manifestSha256");

-- CreateIndex
CREATE INDEX "MigrationImportRun_integrationId_externalOrganizationId_imp_idx" ON "MigrationImportRun"("integrationId", "externalOrganizationId", "importedAt");

-- AddForeignKey
ALTER TABLE "MigrationImportRun" ADD CONSTRAINT "MigrationImportRun_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "IntegrationClient"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
