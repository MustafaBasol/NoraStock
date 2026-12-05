/**
 * NORASTOCK-012 retention policy switches: session cleanup and operational-audit retention are configured INDEPENDENTLY.
 * Production defaults: session cleanup ON (mandatory), operational-audit deletion DRY-RUN until separately authorized.
 * dry-run must never delete or rewrite anything: not events, not rollups, not the run ledger, not protected AuditLog.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma, resetDatabase } from '../../support/db.js';
import { createIntegration, provisionTenant, type TestIntegration } from '../integration/helpers.js';
import { runRetention } from '../../../src/retention/runRetention.js';
import { retainOperationalAudit } from '../../../src/retention/operationalAudit.js';
import { config } from '../../../src/config.js';

const DAY = 86_400_000;
let integ: TestIntegration;
let t: Awaited<ReturnType<typeof provisionTenant>>;
const modes = config as unknown as { SERVICE_SESSION_CLEANUP_MODE: string; OPERATIONAL_AUDIT_RETENTION_MODE: string };
let saved: { s: string; a: string };

beforeEach(async () => {
  await resetDatabase();
  integ = await createIntegration({ webhookUrl: 'http://127.0.0.1:9/hook', webhookSecret: 'whsec_test' });
  t = await provisionTenant(integ);
  saved = { s: modes.SERVICE_SESSION_CLEANUP_MODE, a: modes.OPERATIONAL_AUDIT_RETENTION_MODE };
});
afterAll(async () => {
  if (saved) {
    modes.SERVICE_SESSION_CLEANUP_MODE = saved.s;
    modes.OPERATIONAL_AUDIT_RETENTION_MODE = saved.a;
  }
  await prisma.$disconnect();
});

async function seedEverything() {
  const link = await prisma.integrationTenantLink.findFirstOrThrow({ where: { organizationId: t.organizationId } });
  const u = await prisma.user.create({ data: { email: `m-${randomUUID()}@modes.test`, name: 'm', passwordHash: null, isActive: true } });
  await prisma.authSession.createMany({ data: Array.from({ length: 5 }, () => ({ userId: u.id, kind: 'SERVICE', integrationId: integ.id, tenantLinkId: link.id, refreshTokenHash: randomUUID(), expiresAt: new Date(Date.now() - 48 * 3_600_000) })) });
  await prisma.operationalAuditEvent.createMany({ data: Array.from({ length: 7 }, () => ({ organizationId: t.organizationId, integrationId: integ.id, action: 'integration.service.session.established', createdAt: new Date(Date.now() - 40 * DAY) })) });
  // a rollup older than the rollup retention and a run-ledger row older than 30 days: both would be pruned by an ON run
  await prisma.operationalAuditRollup.create({ data: { day: new Date(Date.now() - 900 * DAY), organizationId: t.organizationId, integrationId: integ.id, action: 'integration.service.session.established', eventCount: 11n, firstAt: new Date(Date.now() - 900 * DAY), lastAt: new Date(Date.now() - 900 * DAY) } });
  await prisma.retentionJobRun.create({ data: { job: 'old-job', mode: 'on', status: 'OK', startedAt: new Date(Date.now() - 60 * DAY), finishedAt: new Date(Date.now() - 60 * DAY) } });
}
const counts = async () => ({
  sessions: await prisma.authSession.count({ where: { kind: 'SERVICE' } }),
  events: await prisma.operationalAuditEvent.count(),
  rollups: await prisma.operationalAuditRollup.count(),
  rollupSum: Number((await prisma.$queryRaw<{ n: bigint | null }[]>`SELECT coalesce(sum("eventCount"), 0) AS n FROM "OperationalAuditRollup"`)[0]!.n),
  oldLedger: await prisma.retentionJobRun.count({ where: { job: 'old-job' } }),
  protectedAudit: await prisma.auditLog.count(),
});

describe('independent retention modes', () => {
  it('production default: session cleanup ON deletes expired sessions while operational-audit DRY-RUN deletes/rewrites nothing (events, rollups, run ledger, AuditLog)', async () => {
    await seedEverything();
    modes.SERVICE_SESSION_CLEANUP_MODE = 'on';
    modes.OPERATIONAL_AUDIT_RETENTION_MODE = 'dry-run';
    const before = await counts();
    const tick = await runRetention();
    expect(tick.serviceSessions).toMatchObject({ mode: 'on', rowsAffected: 5 });
    expect(tick.operationalAudit).toMatchObject({ mode: 'dry-run', rowsAffected: 7, rollupsPruned: 0, ledgerPruned: 0 }); // reports what it WOULD delete
    const after = await counts();
    expect(after.sessions).toBe(0);
    expect({ ...after, sessions: before.sessions }).toEqual(before); // everything else is byte-for-byte the same population
    const run = await prisma.retentionJobRun.findFirstOrThrow({ where: { job: 'operational-audit-retention' } });
    expect(run).toMatchObject({ mode: 'dry-run', status: 'OK', rowsAffected: 7 });
  });

  it('the converse: session cleanup DRY-RUN keeps sessions while operational-audit ON folds events into rollups', async () => {
    await seedEverything();
    modes.SERVICE_SESSION_CLEANUP_MODE = 'dry-run';
    modes.OPERATIONAL_AUDIT_RETENTION_MODE = 'on';
    const tick = await runRetention();
    expect(tick.serviceSessions).toMatchObject({ mode: 'dry-run', rowsAffected: 5 });
    expect(tick.operationalAudit).toMatchObject({ mode: 'on', rowsAffected: 7, rowsRolledUp: 1 });
    const after = await counts();
    expect(after.sessions).toBe(5);
    expect(after.events).toBe(0);
    expect(after.rollupSum).toBe(7); // the 900-day-old rollup (11) was pruned by the ON run; the 7 events are counted once
    expect(after.oldLedger).toBe(0);
  });

  it('a forced dry-run (CLI --dry-run) overrides both modes and changes nothing; mode "off" skips the job entirely', async () => {
    await seedEverything();
    modes.SERVICE_SESSION_CLEANUP_MODE = 'on';
    modes.OPERATIONAL_AUDIT_RETENTION_MODE = 'on';
    const before = await counts();
    await runRetention({ dryRun: true });
    expect(await counts()).toEqual(before);
    modes.OPERATIONAL_AUDIT_RETENTION_MODE = 'off';
    const tick = await runRetention();
    expect(tick.operationalAudit).toEqual({ off: true });
    expect((await counts()).events).toBe(7);
  });

  it('dry-run is explicit at the function level too: retainOperationalAudit(mode dry-run) with a tiny retention never deletes anything', async () => {
    await seedEverything();
    const before = await counts();
    const r = await retainOperationalAudit({ mode: 'dry-run', retentionDays: 1, rollupRetentionDays: 30 });
    expect(r).toMatchObject({ mode: 'dry-run', rollupsPruned: 0, ledgerPruned: 0 });
    expect(await counts()).toEqual({ ...before });
  });
});
