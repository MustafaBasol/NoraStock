-- NORASTOCK-011 Part A: NoraMedi-managed access state (contract 1.4.0). Additive only (new table + one index).
-- Rollback: DROP TABLE "IntegrationRemoteState"; DROP INDEX "ExternalIdentity_integrationId_userId_idx".

-- CreateTable
CREATE TABLE "IntegrationRemoteState" (
    "id" TEXT NOT NULL,
    "integrationId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "externalRef" TEXT NOT NULL,
    "externalOrganizationId" TEXT,
    "state" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "reasonCode" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IntegrationRemoteState_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "IntegrationRemoteState_kind_check" CHECK ("kind" IN ('SITE', 'SUBJECT')),
    CONSTRAINT "IntegrationRemoteState_state_check" CHECK (
        ("kind" = 'SITE' AND "state" IN ('ACTIVE', 'SUSPENDED')) OR ("kind" = 'SUBJECT' AND "state" IN ('ACTIVE', 'DISABLED'))
    ),
    CONSTRAINT "IntegrationRemoteState_version_check" CHECK ("version" >= 1)
);

-- CreateIndex
CREATE UNIQUE INDEX "IntegrationRemoteState_integrationId_kind_externalRef_key" ON "IntegrationRemoteState"("integrationId", "kind", "externalRef");

-- CreateIndex
CREATE INDEX "IntegrationRemoteState_integrationId_externalOrganizationId_idx" ON "IntegrationRemoteState"("integrationId", "externalOrganizationId");

-- CreateIndex
CREATE INDEX "ExternalIdentity_integrationId_userId_idx" ON "ExternalIdentity"("integrationId", "userId");

-- AddForeignKey
ALTER TABLE "IntegrationRemoteState" ADD CONSTRAINT "IntegrationRemoteState_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "IntegrationClient"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
