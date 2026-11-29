-- CreateTable
CREATE TABLE "SubjectErasure" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "subjectHash" TEXT NOT NULL,
    "integrationId" TEXT,
    "erasedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SubjectErasure_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RefreshTokenTombstone" (
    "hash" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RefreshTokenTombstone_pkey" PRIMARY KEY ("hash")
);

-- CreateIndex
CREATE UNIQUE INDEX "SubjectErasure_organizationId_subjectHash_key" ON "SubjectErasure"("organizationId", "subjectHash");

-- CreateIndex
CREATE INDEX "RefreshTokenTombstone_createdAt_idx" ON "RefreshTokenTombstone"("createdAt");
