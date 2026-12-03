-- NORASTOCK-011 re-baseline (contract 1.5.0): durable, verified re-baseline run. Additive only (new table + new indexes on it).
-- Rollback: DROP TABLE "MigrationRebaselineRun".

-- CreateTable
CREATE TABLE "MigrationRebaselineRun" (
    "id" TEXT NOT NULL,
    "integrationId" TEXT NOT NULL,
    "tenantLinkId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "externalOrganizationId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "operatorRef" TEXT NOT NULL,
    "verifierVersion" TEXT NOT NULL,
    "originalManifestSha256" TEXT NOT NULL,
    "originalExportedAt" TIMESTAMP(3) NOT NULL,
    "originalImportedAt" TIMESTAMP(3) NOT NULL,
    "originalImportAuditIds" JSONB NOT NULL,
    "baselineManifestSha256" TEXT NOT NULL,
    "baselineExporterVersion" TEXT NOT NULL,
    "baselineSourceKind" TEXT NOT NULL,
    "baselineSourceEvidenceSha256" TEXT NOT NULL,
    "baselineAsOf" TIMESTAMP(3) NOT NULL,
    "clinics" JSONB NOT NULL,
    "current" JSONB NOT NULL,
    "currentFingerprintSha256" TEXT NOT NULL,
    "verifiedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" TEXT NOT NULL DEFAULT 'COMPLETED',
    "revokedAt" TIMESTAMP(3),
    "revokedReason" TEXT,

    CONSTRAINT "MigrationRebaselineRun_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MigrationRebaselineRun_status_check" CHECK ("status" IN ('COMPLETED', 'REVOKED')),
    CONSTRAINT "MigrationRebaselineRun_reason_check" CHECK ("reason" IN ('PRE_ATTESTATION_IMPORT', 'ORIGINAL_BUNDLE_LOST', 'RUN_RECORD_MISSING')),
    CONSTRAINT "MigrationRebaselineRun_sourceKind_check" CHECK ("baselineSourceKind" IN ('HISTORICAL_BACKUP')),
    CONSTRAINT "MigrationRebaselineRun_revokedReason_check" CHECK ("revokedReason" IS NULL OR "revokedReason" IN ('DATA_ERROR', 'RE_MIGRATION_REQUIRED', 'OPERATOR_REQUEST', 'SUPERSEDED')),
    CONSTRAINT "MigrationRebaselineRun_operatorRef_check" CHECK ("operatorRef" ~ '^[A-Za-z0-9._:-]{1,200}$'),
    CONSTRAINT "MigrationRebaselineRun_originalManifestSha256_check" CHECK ("originalManifestSha256" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "MigrationRebaselineRun_baselineManifestSha256_check" CHECK ("baselineManifestSha256" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "MigrationRebaselineRun_baselineSourceEvidenceSha256_check" CHECK ("baselineSourceEvidenceSha256" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "MigrationRebaselineRun_currentFingerprintSha256_check" CHECK ("currentFingerprintSha256" ~ '^[0-9a-f]{64}$')
);

-- CreateIndex
CREATE UNIQUE INDEX "MigrationRebaselineRun_idem_key" ON "MigrationRebaselineRun"("integrationId", "organizationId", "baselineManifestSha256", "currentFingerprintSha256");

-- CreateIndex
CREATE INDEX "MigrationRebaselineRun_scope_idx" ON "MigrationRebaselineRun"("integrationId", "externalOrganizationId", "verifiedAt");

-- AddForeignKey
ALTER TABLE "MigrationRebaselineRun" ADD CONSTRAINT "MigrationRebaselineRun_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "IntegrationClient"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
