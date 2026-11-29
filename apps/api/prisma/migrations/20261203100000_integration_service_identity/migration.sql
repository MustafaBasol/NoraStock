-- Integration SERVICE identity (additive).
ALTER TABLE "AuthSession" ADD COLUMN "tenantLinkId" TEXT,
ADD COLUMN "serviceSiteIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "serviceScopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "actorRef" TEXT;

ALTER TABLE "IntegrationTenantLink" ADD COLUMN "serviceAccessEnabled" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "InventoryTransaction" ADD COLUMN "externalActorRef" TEXT;

CREATE TABLE "IntegrationServiceUser" (
    "id" TEXT NOT NULL,
    "integrationId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IntegrationServiceUser_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "IntegrationServiceUser_userId_key" ON "IntegrationServiceUser"("userId");
CREATE UNIQUE INDEX "IntegrationServiceUser_integrationId_organizationId_key" ON "IntegrationServiceUser"("integrationId", "organizationId");

ALTER TABLE "IntegrationServiceUser" ADD CONSTRAINT "IntegrationServiceUser_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "IntegrationClient"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
