-- CreateTable
CREATE TABLE "IntegrationLinkCode" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "usedByIntegrationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IntegrationLinkCode_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "IntegrationLinkCode_codeHash_key" ON "IntegrationLinkCode"("codeHash");

-- CreateIndex
CREATE INDEX "IntegrationLinkCode_organizationId_idx" ON "IntegrationLinkCode"("organizationId");
