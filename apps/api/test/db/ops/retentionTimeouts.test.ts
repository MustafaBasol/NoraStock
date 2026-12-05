/**
 * NORASTOCK-012: real PostgreSQL lock_timeout / statement_timeout behaviour of the retention batches (not just the configured values).
 * A batch that cannot finish in time must: fail with a bounded error class+code, roll back COMPLETELY (no partial deletion, no partial
 * rollup, no business-data change), leave the run ledger FAILED (lease released, the next run starts at once), and a later run must
 * succeed without losing or double-counting any event.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma, resetDatabase } from '../../support/db.js';
import { createIntegration, createItem, provisionTenant, type TestIntegration } from '../integration/helpers.js';
import { cleanupServiceSessions } from '../../../src/retention/serviceSessionCleanup.js';
import { retainOperationalAudit } from '../../../src/retention/operationalAudit.js';
import { startRun, finishRun, JOB_OPERATIONAL_AUDIT, JOB_SERVICE_SESSIONS } from '../../../src/retention/jobRuns.js';
import { config } from '../../../src/config.js';

const H = 3_600_000;
const DAY = 24 * H;
let integ: TestIntegration;
let t: Awaited<ReturnType<typeof provisionTenant>>;
const tune = config as unknown as { RETENTION_LOCK_TIMEOUT_MS: number; RETENTION_STATEMENT_TIMEOUT_MS: number };
let saved: { lock: number; stmt: number };

beforeEach(async () => {
  await resetDatabase();
  integ = await createIntegration({ webhookUrl: 'http://127.0.0.1:9/hook', webhookSecret: 'whsec_test' });
  t = await provisionTenant(integ);
  saved = { lock: tune.RETENTION_LOCK_TIMEOUT_MS, stmt: tune.RETENTION_STATEMENT_TIMEOUT_MS };
});
afterAll(async () => {
  tune.RETENTION_LOCK_TIMEOUT_MS = saved?.lock ?? 2000;
  tune.RETENTION_STATEMENT_TIMEOUT_MS = saved?.stmt ?? 30_000;
  await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ns_test_slow ON "AuthSession"`);
  await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ns_test_slow_ev ON "OperationalAuditEvent"`);
  await prisma.$disconnect();
});
const restoreTimeouts = () => {
  tune.RETENTION_LOCK_TIMEOUT_MS = saved.lock;
  tune.RETENTION_STATEMENT_TIMEOUT_MS = saved.stmt;
};

/** Hold a SQL lock in a separate connection until released. */
async function holdLock(sql: string): Promise<() => Promise<void>> {
  let release!: () => void;
  let ready!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const gotLock = new Promise<void>((r) => (ready = r));
  const holder = prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(sql);
    ready();
    await held;
  }, { timeout: 60_000 });
  await gotLock;
  return async () => { release(); await holder; };
}

async function seedSessions(n: number) {
  const link = await prisma.integrationTenantLink.findFirstOrThrow({ where: { organizationId: t.organizationId } });
  const u = await prisma.user.create({ data: { email: `s-${randomUUID()}@timeout.test`, name: 's', passwordHash: null, isActive: true } });
  await prisma.authSession.createMany({
    data: Array.from({ length: n }, () => ({ userId: u.id, kind: 'SERVICE', integrationId: integ.id, tenantLinkId: link.id, refreshTokenHash: randomUUID(), expiresAt: new Date(Date.now() - 48 * H) })),
  });
}
async function seedEvents(n: number, ageDays = 40) {
  await prisma.operationalAuditEvent.createMany({
    data: Array.from({ length: n }, (_, i) => ({ organizationId: t.organizationId, integrationId: integ.id, action: 'integration.service.session.established', createdAt: new Date(Date.now() - ageDays * DAY - i * 1000) })),
  });
}
async function businessSnapshot() {
  return {
    stock: (await prisma.inventoryItem.findMany({ select: { id: true, currentStock: true }, orderBy: { id: 'asc' } })).map((i) => `${i.id}:${i.currentStock}`),
    audit: await prisma.auditLog.count(),
    tx: await prisma.inventoryTransaction.count(),
    users: await prisma.user.count({ where: { email: { not: { contains: '@timeout.test' } } } }),
  };
}
const lastRun = (job: string) => prisma.retentionJobRun.findFirstOrThrow({ where: { job }, orderBy: { startedAt: 'desc' } });
const rollupTotal = async () => Number((await prisma.$queryRaw<{ n: bigint | null }[]>`SELECT coalesce(sum("eventCount"), 0) AS n FROM "OperationalAuditRollup"`)[0]!.n);

describe('service-session cleanup under real timeouts', () => {
  it('lock_timeout: a table lock held by another transaction fails the batch fast, rolls back, records FAILED, releases the lease; a later run drains everything', async () => {
    await createItem(t.s1, t.organizationId, { currentStock: 7 });
    await seedSessions(2500);
    const biz = await businessSnapshot();
    tune.RETENTION_LOCK_TIMEOUT_MS = 300;
    const release = await holdLock(`LOCK TABLE "AuthSession" IN ACCESS EXCLUSIVE MODE`);
    const started = Date.now();
    await expect(cleanupServiceSessions({ mode: 'on', batchSize: 1000, maxBatches: 5 })).rejects.toBeTruthy();
    expect(Date.now() - started).toBeLessThan(5000); // failed at the lock_timeout, did not wait for the holder
    await release();
    restoreTimeouts();
    const run = await lastRun(JOB_SERVICE_SESSIONS);
    expect(run.status).toBe('FAILED');
    expect(run.error).toMatch(/55P03|P2010|P2028|P2034/); // bounded class:code only, no SQL text
    expect(run.error!.length).toBeLessThan(100);
    expect(run.rowsAffected).toBe(0);
    expect(await prisma.authSession.count({ where: { kind: 'SERVICE' } })).toBe(2500); // nothing partially deleted
    expect(await businessSnapshot()).toEqual(biz);
    // the lease is not held by the FAILED run: the next run starts immediately and drains the backlog exactly once
    const again = await cleanupServiceSessions({ mode: 'on', batchSize: 1000, maxBatches: 5 });
    expect(again.skipped).toBe(false);
    expect(again.rowsAffected).toBe(2500);
    expect(await prisma.authSession.count({ where: { kind: 'SERVICE' } })).toBe(0);
    expect((await lastRun(JOB_SERVICE_SESSIONS)).status).toBe('OK');
    expect(await businessSnapshot()).toEqual(biz);
  });

  it('statement_timeout: a batch that runs too long is cancelled by PostgreSQL, rolls back completely, records FAILED; the next run succeeds', async () => {
    await seedSessions(200);
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION ns_test_slow_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.05); RETURN OLD; END $$`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER ns_test_slow BEFORE DELETE ON "AuthSession" FOR EACH ROW EXECUTE FUNCTION ns_test_slow_delete()`);
    tune.RETENTION_STATEMENT_TIMEOUT_MS = 500; // 100 rows x 50 ms = 5 s > 0.5 s
    try {
      await expect(cleanupServiceSessions({ mode: 'on', batchSize: 100, maxBatches: 3 })).rejects.toBeTruthy();
    } finally {
      restoreTimeouts();
    }
    const run = await lastRun(JOB_SERVICE_SESSIONS);
    expect(run.status).toBe('FAILED');
    expect(run.error).toMatch(/57014|P2010|P2028|P2034/);
    expect(await prisma.authSession.count({ where: { kind: 'SERVICE' } })).toBe(200); // the cancelled statement deleted nothing
    await prisma.$executeRawUnsafe(`DROP TRIGGER ns_test_slow ON "AuthSession"`);
    const ok = await cleanupServiceSessions({ mode: 'on', batchSize: 100, maxBatches: 5 });
    expect(ok.rowsAffected).toBe(200);
    expect(await prisma.authSession.count({ where: { kind: 'SERVICE' } })).toBe(0);
  });

  it('a crashed worker (RUNNING row, dead heartbeat) is taken over after the lease; while the lease is fresh the second worker is skipped without error', async () => {
    const first = await startRun(JOB_SERVICE_SESSIONS, 'on', 900);
    expect(first).not.toBeNull();
    expect((await cleanupServiceSessions({ mode: 'on' })).skipped).toBe(true); // lease held, no failure
    await prisma.retentionJobRun.update({ where: { id: first!.id }, data: { heartbeatAt: new Date(Date.now() - 2 * H) } });
    const takeover = await cleanupServiceSessions({ mode: 'on' });
    expect(takeover.skipped).toBe(false);
    expect(takeover.interruptedRuns).toBe(1);
    expect((await prisma.retentionJobRun.findUniqueOrThrow({ where: { id: first!.id } })).status).toBe('INTERRUPTED');
    await finishRun(first!.id, { status: 'OK', batches: 0, rowsAffected: 0 }); // the zombie reporting late changes nothing
    expect((await prisma.retentionJobRun.findUniqueOrThrow({ where: { id: first!.id } })).status).toBe('INTERRUPTED');
  });
});

describe('operational audit retention under real timeouts (rollup + delete are one statement)', () => {
  it('lock_timeout on a rollup row held by another transaction: nothing deleted, nothing rolled up; retry counts every event exactly once', async () => {
    await seedEvents(1500);
    const day = new Date(Date.now() - 40 * DAY).toISOString().slice(0, 10);
    // pre-existing counter for the oldest day: the batch must UPDATE it (and therefore wait for the holder)
    await prisma.$executeRaw`INSERT INTO "OperationalAuditRollup" (day, "organizationId", "integrationId", action, "eventCount", "firstAt", "lastAt")
      SELECT ("createdAt" AT TIME ZONE 'UTC')::date, "organizationId", "integrationId", action, 1000, now(), now() FROM "OperationalAuditEvent" GROUP BY 1, 2, 3, 4`;
    const countersBefore = await rollupTotal();
    const biz = await businessSnapshot();
    tune.RETENTION_LOCK_TIMEOUT_MS = 300;
    const release = await holdLock(`SELECT 1 FROM "OperationalAuditRollup" FOR UPDATE`);
    await expect(retainOperationalAudit({ mode: 'on', retentionDays: 14, batchSize: 500, maxBatches: 5 })).rejects.toBeTruthy();
    await release();
    restoreTimeouts();
    const run = await lastRun(JOB_OPERATIONAL_AUDIT);
    expect(run.status).toBe('FAILED');
    expect(run.error).toMatch(/55P03|P2010|P2028|P2034/);
    expect(await prisma.operationalAuditEvent.count()).toBe(1500); // no event deleted
    expect(await rollupTotal()).toBe(countersBefore); // no rollup written
    expect(await businessSnapshot()).toEqual(biz);
    const ok = await retainOperationalAudit({ mode: 'on', retentionDays: 14, batchSize: 500, maxBatches: 5 });
    expect(ok.skipped).toBe(false);
    expect(ok.rowsAffected).toBe(1500);
    expect(await prisma.operationalAuditEvent.count()).toBe(0);
    expect(await rollupTotal()).toBe(countersBefore + 1500); // every event counted exactly once: nothing lost, nothing doubled
    void day;
  });

  it('statement_timeout during the delete+rollup statement: the whole statement rolls back (no deleted event without its rollup, no rollup without its deletion)', async () => {
    await seedEvents(300);
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION ns_test_slow_delete_ev() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.05); RETURN OLD; END $$`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER ns_test_slow_ev BEFORE DELETE ON "OperationalAuditEvent" FOR EACH ROW EXECUTE FUNCTION ns_test_slow_delete_ev()`);
    tune.RETENTION_STATEMENT_TIMEOUT_MS = 500;
    try {
      await expect(retainOperationalAudit({ mode: 'on', retentionDays: 14, batchSize: 100, maxBatches: 3 })).rejects.toBeTruthy();
    } finally {
      restoreTimeouts();
    }
    expect((await lastRun(JOB_OPERATIONAL_AUDIT)).status).toBe('FAILED');
    expect(await prisma.operationalAuditEvent.count()).toBe(300);
    expect(await rollupTotal()).toBe(0);
    await prisma.$executeRawUnsafe(`DROP TRIGGER ns_test_slow_ev ON "OperationalAuditEvent"`);
    const ok = await retainOperationalAudit({ mode: 'on', retentionDays: 14, batchSize: 100, maxBatches: 5 });
    expect(ok.rowsAffected).toBe(300);
    expect(await rollupTotal()).toBe(300);
    expect(await prisma.operationalAuditEvent.count()).toBe(0);
  });

  it('concurrent reuse counters (live exchanges upserting today\'s rollup row) never conflict with the retention batch: both complete, sums stay exact', async () => {
    await seedEvents(1200, 40);
    const upserts = Array.from({ length: 40 }, () => prisma.$executeRaw`
      INSERT INTO "OperationalAuditRollup" (day, "organizationId", "integrationId", action, "eventCount", "firstAt", "lastAt")
      VALUES ((now() AT TIME ZONE 'UTC')::date, ${t.organizationId}, ${integ.id}, 'integration.service.session.reused', 1, now(), now())
      ON CONFLICT (day, "organizationId", "integrationId", action) DO UPDATE SET "eventCount" = "OperationalAuditRollup"."eventCount" + 1, "lastAt" = now()`);
    const [, ret] = await Promise.all([Promise.all(upserts), retainOperationalAudit({ mode: 'on', retentionDays: 14, batchSize: 400, maxBatches: 5 })]);
    expect(ret.rowsAffected).toBe(1200);
    expect(await rollupTotal()).toBe(1200 + 40);
  });
});
