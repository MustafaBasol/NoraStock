-- NORASTOCK-012: service-session lifecycle + operational audit retention.
-- expand-only and additive: one index, three new tables. No data is rewritten, no existing trigger/constraint/ledger is touched
-- (AuditLog stays append-only; this migration never deletes or moves a row). Rollback: DROP the three tables and the index below
-- (the application of this release stops using them; older releases ignore them).

-- Bounded, ordered scan of expired rows per kind: the cleanup (kind = 'SERVICE' AND expiresAt < cutoff ORDER BY expiresAt LIMIT n)
-- and the expired/active gauges.
-- CreateIndex
CREATE INDEX "AuthSession_kind_expiresAt_idx" ON "AuthSession"("kind", "expiresAt");

-- CreateTable
CREATE TABLE "OperationalAuditEvent" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "organizationId" TEXT NOT NULL,
    "siteId" TEXT,
    "integrationId" TEXT NOT NULL,
    "actorUserId" TEXT,
    "action" TEXT NOT NULL,
    "entityType" TEXT,
    "entityId" TEXT,
    "metadata" JSONB,

    CONSTRAINT "OperationalAuditEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OperationalAuditRollup" (
    "day" DATE NOT NULL,
    "organizationId" TEXT NOT NULL,
    "integrationId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "eventCount" BIGINT NOT NULL,
    "firstAt" TIMESTAMP(3) NOT NULL,
    "lastAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OperationalAuditRollup_pkey" PRIMARY KEY ("day","organizationId","integrationId","action")
);

-- CreateTable
CREATE TABLE "RetentionJobRun" (
    "id" TEXT NOT NULL,
    "job" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "heartbeatAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "batches" INTEGER NOT NULL DEFAULT 0,
    "rowsAffected" INTEGER NOT NULL DEFAULT 0,
    "rowsRolledUp" INTEGER NOT NULL DEFAULT 0,
    "backlogAfter" INTEGER,
    "error" TEXT,

    CONSTRAINT "RetentionJobRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OperationalAuditEvent_createdAt_idx" ON "OperationalAuditEvent"("createdAt");

-- CreateIndex
CREATE INDEX "RetentionJobRun_job_startedAt_idx" ON "RetentionJobRun"("job", "startedAt");

-- CreateIndex
CREATE INDEX "RetentionJobRun_status_heartbeatAt_idx" ON "RetentionJobRun"("status", "heartbeatAt");

-- Storage parameters (no schema change; measured in the NORASTOCK-012 growth benchmark):
--  * AuthSession / OperationalAuditEvent receive daily bulk deletes: autovacuum must follow the deletes within hours, not wait for 20 % of
--    a table (the default would let up to a fifth of the rows sit dead). 2 % keeps the dead-space bound to ~1-2 days of churn.
--  * OperationalAuditRollup rows are updated in place (per-day counters): leave page room so those updates stay HOT (no index churn).
ALTER TABLE "AuthSession" SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_insert_scale_factor = 0.02);
ALTER TABLE "OperationalAuditEvent" SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_insert_scale_factor = 0.02);
ALTER TABLE "OperationalAuditRollup" SET (fillfactor = 70, autovacuum_vacuum_scale_factor = 0.05);
