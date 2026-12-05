/**
 * Restore-time authorization fence - independent security review follow-up (F1-F5, S3-S6) against a REAL PostgreSQL database.
 *
 * "Restore to an older point" is simulated exactly as in restoreFence.test.ts: every application table is copied into a scratch schema (the
 * "backup") and later reverted under session_replication_role = replica (what pg_restore --clean / PITR do to the rows).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { prisma, resetDatabase } from '../../support/db.js';
import { createMember, createSessionToken } from '../../support/factories.js';
import { api } from '../../support/http.js';
import { __resetIntegrationRateLimiter } from '../../../src/integration/integrationRoutes.js';
import { resumeTenantLink, suspendTenantLink } from '../../../src/integration/linkLifecycle.js';
import { dispatchOutboxBatch } from '../../../src/integration/outboxDispatcher.js';
import { runMaintenance } from '../../../src/integration/maintenance.js';
import { __setFenceSettingsForTests } from '../../../src/recovery/settings.js';
import { assertionFloor, resetFenceCache } from '../../../src/recovery/state.js';
import { compareToLedger, evaluateFence, flagRestoreDetected, heartbeatOnce, initializeLedger, markVerified, runStartupFence, runtimeCheckOnce, startRuntimeCheck } from '../../../src/recovery/fence.js';
import { acknowledgeRestore } from '../../../src/recovery/ack.js';
import { buildManifest, loadManifestFile, passwordFingerprint, writeManifestFile, type ManifestFile } from '../../../src/recovery/manifest.js';
import { readLedgerFile, writeLedgerFile } from '../../../src/recovery/ledger.js';
import { readDbState } from '../../../src/recovery/dbState.js';
import { createIntegration, createItem, exchange, exchangeService, federatedToken, provisionTenant, serviceToken, type TestIntegration } from '../integration/helpers.js';

const SCOPES = ['stock.consume', 'stock.commit', 'stock.release', 'stock.reverse', 'stock.read'];
const BOTH = { sites: ['s1', 's2'], scopes: SCOPES };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const actor = { actorType: 'SYSTEM' as const };

let integ: TestIntegration;
let A: Awaited<ReturnType<typeof provisionTenant>>;
let a1: { id: string };
let dir: string;
let stateFile: string;

beforeEach(async () => {
  await resetDatabase();
  __resetIntegrationRateLimiter();
  dir = mkdtempSync(path.join(tmpdir(), 'ns-fence2-'));
  stateFile = path.join(dir, 'boot-ledger.json');
  __setFenceSettingsForTests({ mode: 'off', stateFile });
  resetFenceCache();
  integ = await createIntegration({ webhookUrl: 'http://127.0.0.1:9/hook', webhookSecret: 'whsec_test' });
  A = await provisionTenant(integ);
  a1 = await createItem(A.s1, A.organizationId, { currentStock: 100 });
});
afterEach(async () => {
  __setFenceSettingsForTests(null);
  resetFenceCache();
  rmSync(dir, { recursive: true, force: true });
  await prisma.$executeRawUnsafe('DROP SCHEMA IF EXISTS fence_snap CASCADE');
});
afterAll(() => prisma.$disconnect());

async function takeBackup(): Promise<string[]> {
  const rows = await prisma.$queryRaw<Array<{ tablename: string }>>`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe('DROP SCHEMA IF EXISTS fence_snap CASCADE');
  await prisma.$executeRawUnsafe('CREATE SCHEMA fence_snap');
  for (const r of rows) await prisma.$executeRawUnsafe(`CREATE TABLE fence_snap."${r.tablename}" AS TABLE public."${r.tablename}"`);
  return rows.map((r) => r.tablename);
}
async function restoreBackup(tables: string[]): Promise<void> {
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      for (const t of tables) {
        await tx.$executeRawUnsafe(`DELETE FROM public."${t}"`);
        await tx.$executeRawUnsafe(`INSERT INTO public."${t}" SELECT * FROM fence_snap."${t}"`);
      }
    },
    { timeout: 120_000, maxWait: 30_000 },
  );
}
const marker = (action = 'test.revocation') => prisma.auditLog.create({ data: { actorType: 'SYSTEM', action } }).then(() => undefined);

function enforce(): void {
  __setFenceSettingsForTests({ mode: 'enforce', stateFile });
  resetFenceCache();
}
async function deploy(): Promise<void> {
  await initializeLedger({ stateFile });
  enforce();
}
async function exportManifest(): Promise<ManifestFile> {
  const m = await buildManifest();
  const file = path.join(dir, `manifest-${randomUUID().slice(0, 6)}.json`);
  writeManifestFile(file, m);
  return loadManifestFile(file, m.sha256);
}
const ledger = () => {
  const r = readLedgerFile(stateFile);
  if (r.kind !== 'ok') throw new Error(`ledger ${r.kind}`);
  return r.ledger;
};
/** Put the ledger into PENDING_VERIFICATION directly (the gate tests do not need a real restore). */
function setPending(ackMode: 'MANIFEST' | 'QUARANTINE' = 'MANIFEST'): void {
  writeLedgerFile(stateFile, { ...ledger(), status: 'PENDING_VERIFICATION', ackMode });
  resetFenceCache();
}
const readItems = (token: string, siteRef: string) => api(token).get('/api/integration/v1/items').query({ siteRef });

// ═══ F1 ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
describe('F1: a heartbeat can never legitimise a restored database', () => {
  it('REVIEWER SCENARIO: restore --clean (same oid / cluster / timeline) + new audit rows while the worker runs is detected and the heartbeat writes nothing', async () => {
    await deploy();
    const backup = await takeBackup();
    await marker('x1');
    await marker('x2');
    expect((await heartbeatOnce()).wrote).toBe(true); // the live worker: the ledger now remembers x2 as the newest audit row
    const before = ledger();
    expect(before.auditHighWater).toBeTruthy();

    await restoreBackup(backup); // pg_restore --clean into the SAME database: identity unchanged, newest rows gone
    for (const n of ['n1', 'n2', 'n3']) await marker(`new-${n}`); // life goes on: the new rows push the watermark (max createdAt AND count) past the ledger's

    // the OLD design (identity + watermark only) sees nothing wrong ...
    expect(compareToLedger(before, await readDbState())).toEqual([]);
    // ... the high-water row catches it
    const v = await evaluateFence();
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reasons.join(' ')).toContain('AUDIT_HIGH_WATER_ROW_MISSING');

    const hb = await heartbeatOnce();
    expect(hb.wrote, 'the heartbeat must NEVER write when a check fails').toBe(false);
    expect(hb.verdict.ok).toBe(false);
    const after = ledger();
    expect(after.watermark).toEqual(before.watermark); // not advanced to the restored database
    expect(after.auditHighWater).toEqual(before.auditHighWater);
    expect(after.restoreDetected?.reasons.join(' ')).toContain('AUDIT_HIGH_WATER_ROW_MISSING'); // F2: recorded fail-closed
    expect(after.status).toBe('PENDING_VERIFICATION');
    // repeated heartbeats keep refusing and never legitimise
    for (let i = 0; i < 3; i++) expect((await heartbeatOnce()).wrote).toBe(false);
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp') || f.endsWith('.lock'))).toEqual([]);
  });

  it('a tenant purge that deletes the remembered newest audit row (and leaves its tenant.purged row) is NOT a restore', async () => {
    await deploy();
    await prisma.auditLog.create({ data: { organizationId: A.organizationId, actorType: 'SYSTEM', action: 'test.org.event' } });
    expect((await heartbeatOnce()).wrote).toBe(true);
    const hwBefore = ledger().auditHighWater!;
    // scripts/tenant/purgeOrganization.ts: one transaction, norastock.ledger_purge, org rows deleted, tenant.purged written
    const purge = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL norastock.ledger_purge = 'on'`);
      await tx.auditLog.deleteMany({ where: { organizationId: A.organizationId } });
      return tx.auditLog.create({ data: { actorType: 'SYSTEM', action: 'tenant.purged', entityType: 'Organization', entityId: A.organizationId } });
    });
    expect(await prisma.auditLog.findUnique({ where: { id: hwBefore.id } })).toBeNull(); // the remembered row is really gone
    const v = await evaluateFence();
    expect(v, 'no false positive after a purge').toMatchObject({ ok: true, action: 'OK' });
    const hb = await heartbeatOnce();
    expect(hb.wrote).toBe(true);
    expect(ledger().auditHighWater?.id).toBe(purge.id);
    expect(ledger().restoreDetected).toBeUndefined();
  });

  it('deleting the remembered row WITHOUT a purge record is detected even when the watermark moved forward', async () => {
    await deploy();
    const r = await prisma.auditLog.create({ data: { organizationId: A.organizationId, actorType: 'SYSTEM', action: 'test.org.event' } });
    await heartbeatOnce();
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL norastock.ledger_purge = 'on'`);
      await tx.auditLog.delete({ where: { id: r.id } });
    });
    await marker('later-1');
    await marker('later-2');
    const v = await evaluateFence();
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reasons.join(' ')).toContain('AUDIT_HIGH_WATER_ROW_MISSING');
  });

  it('a ledger written before the high-water field existed is accepted and upgraded by the next heartbeat', async () => {
    await deploy();
    const l = ledger();
    const { auditHighWater: _drop, ...legacy } = l;
    writeLedgerFile(stateFile, legacy);
    expect(await evaluateFence()).toMatchObject({ ok: true, action: 'OK' });
    await marker();
    expect((await heartbeatOnce()).wrote).toBe(true);
    expect(ledger().auditHighWater).toBeTruthy();
  });
});

// ═══ F2 ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
describe('F2: a running process re-checks and fails closed', () => {
  async function swapUnderLiveGate() {
    const old = await serviceToken(integ, { org: A.extOrg, ...BOTH });
    await deploy();
    const backup = await takeBackup();
    await prisma.authSession.updateMany({ where: { kind: 'SERVICE' }, data: { revokedAt: new Date() } }); // the old token is revoked in the authoritative database
    await marker();
    await heartbeatOnce();
    expect((await readItems(old.token, 's1')).status).toBe(401);
    await restoreBackup(backup); // the database is swapped under the LIVE process
    return { old, backup };
  }

  it('within one check cycle old-token reads, writes and a NEW exchange are all refused (503 RECOVERY_FENCE_ACTIVE); health / readiness stay up', async () => {
    const { old } = await swapUnderLiveGate();
    // the window before the first check: the resurrected token still works (this is the gap the runtime check closes)
    expect((await readItems(old.token, 's1')).status).toBe(200);

    const r = await runtimeCheckOnce();
    expect(r.flagged).toBe(true);
    expect(ledger().restoreDetected).toBeDefined();
    expect(ledger().status).toBe('PENDING_VERIFICATION');

    const read = await readItems(old.token, 's1');
    expect(read.status).toBe(503);
    expect(read.body.code).toBe('RECOVERY_FENCE_ACTIVE');
    const write = await api(old.token).post('/api/integration/v1/consume').send({ siteRef: 's1', idempotencyKey: `k-${randomUUID()}`, external: { source: 'noramedi', refType: 'x', refId: 'y', groupRef: 'g', serviceRef: 's' }, lines: [{ itemId: a1.id, quantity: 1 }] });
    expect(write.status).toBe(503);
    expect(write.body.code).toBe('RECOVERY_FENCE_ACTIVE');
    const ex = await exchangeService(integ, { org: A.extOrg, ...BOTH });
    expect(ex.status).toBe(503);
    expect(ex.body.code).toBe('RECOVERY_FENCE_ACTIVE');
    expect((await exchange(integ, { org: A.extOrg, orgRole: 'OWNER', sub: 'someone' })).status).toBe(503);
    expect((await api().get('/api/v1/auth/me')).status, 'even a read without credentials').toBe(503);
    expect((await api().post('/api/v1/auth/login').send({})).status).toBe(503);

    expect((await api().get('/healthz')).status).toBe(200);
    const ready = await api().get('/readyz');
    expect(ready.status).toBe(200);
    expect(ready.body.recovery).toBe('restore_detected');
    expect((await api().get('/metrics')).status, 'metrics is not closed by the fence').not.toBe(503);

    // everything else that acts on the restored data stops too
    expect(assertionFloor()).toEqual({ kind: 'unavailable' });
    await prisma.outboxEvent.create({ data: { organizationId: A.organizationId, siteId: A.s1, integrationId: integ.id, eventType: 'stock.low', aggregateType: 'item', aggregateId: a1.id, payload: {} } });
    expect(await dispatchOutboxBatch()).toEqual({ claimed: 0, delivered: 0, retried: 0, dead: 0 });
    expect(await runMaintenance()).toMatchObject({ paused: true, expiredReservations: 0 });
  });

  it('a flag written by ANOTHER process (the worker) closes this process within the cache TTL', async () => {
    const { old } = await swapUnderLiveGate();
    expect((await readItems(old.token, 's1')).status).toBe(200);
    // the worker's heartbeat detects and flags (this call stands in for the other process)
    const hb = await heartbeatOnce();
    expect(hb.flagged).toBe(true);
    resetFenceCache(); // the writer itself resets its own cache; make this process behave like the OTHER one: it learns only through the TTL
    await sleep(2200);
    expect((await readItems(old.token, 's1')).status).toBe(503);
  });

  it('the periodic runtime check (startRuntimeCheck) notices a swap on its own', async () => {
    const { old } = await swapUnderLiveGate();
    const timer = startRuntimeCheck('test-api', { intervalMs: 120 });
    try {
      expect(timer).not.toBeNull();
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && !ledger().restoreDetected) await sleep(100);
      expect(ledger().restoreDetected).toBeDefined();
      expect((await readItems(old.token, 's1')).status).toBe(503);
    } finally {
      if (timer) clearInterval(timer);
    }
  });

  it('a flagged ledger refuses startup (api and worker) even when nothing else differs, and an unreadable database is NOT a detection', async () => {
    await deploy();
    expect(await flagRestoreDetected(['AUDIT_HIGH_WATER_ROW_MISSING (test)'])).toBe(true);
    expect(await flagRestoreDetected(['AUDIT_HIGH_WATER_ROW_MISSING (test)']), 'idempotent: the first detection is kept').toBe(false);
    expect(await flagRestoreDetected(['ACK_INCOMPLETE (x)']), 'benign reasons never flag').toBe(false);
    const lines: string[] = [];
    let code: number | undefined;
    await runStartupFence('norastock-api', { exit: (c) => void (code = c), log: (l) => lines.push(l) });
    expect(code).toBe(1);
    expect(lines[0]).toContain('RESTORE_DETECTED_AT_RUNTIME');
    // an error while reading the database must not flag anything (a database outage is not a restore)
    writeLedgerFile(stateFile, { ...ledger(), restoreDetected: undefined, status: 'OK' });
    resetFenceCache();
    await expect(runtimeCheckOnce({ db: undefined })).resolves.toMatchObject({ flagged: false });
    expect(ledger().restoreDetected).toBeUndefined();
  });

  it('ack clears the runtime flag in its FINAL step; until then startup keeps refusing, afterwards the gate is the ordinary 423 read-only mode', async () => {
    const { old } = await swapUnderLiveGate();
    await runtimeCheckOnce();
    expect(ledger().restoreDetected).toBeDefined();
    let interrupted = false;
    await acknowledgeRestore({ reason: 'interrupted', stateFile, afterStep: (s) => { if (s === 2) { interrupted = true; throw new Error('crash'); } } }).catch(() => undefined);
    expect(interrupted).toBe(true);
    expect(ledger().restoreDetected, 'an interrupted ack keeps the flag').toBeDefined();
    expect(ledger().ackInProgress).toBeDefined();

    await acknowledgeRestore({ reason: 'finished', stateFile });
    const l = ledger();
    expect(l.restoreDetected).toBeUndefined();
    expect(l.status).toBe('PENDING_VERIFICATION');
    expect(l.ackInProgress).toBeUndefined();
    expect((await api().post('/api/v1/auth/signup').send({})).status).toBe(423);
    expect((await readItems(old.token, 's1')).status, 'the sessions were revoked by the ack').toBe(401);
    expect((await api().get('/readyz')).body.recovery).toBe('pending_verification');
    await markVerified({ stateFile });
    expect((await api().get('/readyz')).body.recovery).toBe('ok');
  });
});

// ═══ F3 ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
describe('F3: credentials and privileges cannot come back', () => {
  const H = (n: string) => `$argon2id$v=19$m=65536,t=3,p=4$${n}`;

  async function pendingTokens() {
    const owner = await prisma.user.create({ data: { email: `o-${randomUUID()}@t.invalid`, name: 'O', passwordHash: null } });
    const exp = new Date(Date.now() + 3_600_000);
    const past = new Date(Date.now() - 3_600_000);
    const reset = await prisma.passwordResetToken.create({ data: { userId: owner.id, tokenHash: randomUUID(), expiresAt: exp } });
    const resetExpired = await prisma.passwordResetToken.create({ data: { userId: owner.id, tokenHash: randomUUID(), expiresAt: past } });
    const resetUsed = await prisma.passwordResetToken.create({ data: { userId: owner.id, tokenHash: randomUUID(), expiresAt: exp, usedAt: new Date(Date.now() - 1000) } });
    const code = await prisma.integrationLinkCode.create({ data: { organizationId: A.organizationId, codeHash: randomUUID(), createdById: owner.id, expiresAt: exp } });
    const inv = await prisma.invitation.create({ data: { organizationId: A.organizationId, email: 'invitee@t.invalid', role: 'VIEWER', tokenHash: randomUUID(), invitedById: owner.id, expiresAt: exp } });
    const invAccepted = await prisma.invitation.create({ data: { organizationId: A.organizationId, email: 'done@t.invalid', role: 'VIEWER', tokenHash: randomUUID(), invitedById: owner.id, expiresAt: exp, acceptedAt: new Date() } });
    return { reset, resetExpired, resetUsed, code, inv, invAccepted };
  }

  it('ack ALWAYS invalidates unexpired reset tokens, link codes and pending invitations (QUARANTINE mode), leaving expired / used / accepted rows alone and deleting nothing', async () => {
    const t = await pendingTokens();
    await deploy();
    const countsBefore = [await prisma.passwordResetToken.count(), await prisma.integrationLinkCode.count(), await prisma.invitation.count()];
    const r = await acknowledgeRestore({ reason: 'tokens (quarantine)', stateFile });
    expect(r.invalidated).toEqual({ passwordResetTokens: 1, linkCodes: 1, invitations: 1 });
    expect((await prisma.passwordResetToken.findUniqueOrThrow({ where: { id: t.reset.id } })).usedAt).not.toBeNull();
    expect((await prisma.passwordResetToken.findUniqueOrThrow({ where: { id: t.resetExpired.id } })).usedAt).toBeNull();
    expect((await prisma.passwordResetToken.findUniqueOrThrow({ where: { id: t.resetUsed.id } })).usedAt?.getTime()).toBe(t.resetUsed.usedAt?.getTime());
    expect((await prisma.integrationLinkCode.findUniqueOrThrow({ where: { id: t.code.id } })).usedAt).not.toBeNull();
    expect((await prisma.invitation.findUniqueOrThrow({ where: { id: t.inv.id } })).revokedAt).not.toBeNull();
    expect((await prisma.invitation.findUniqueOrThrow({ where: { id: t.invAccepted.id } })).revokedAt).toBeNull();
    expect([await prisma.passwordResetToken.count(), await prisma.integrationLinkCode.count(), await prisma.invitation.count()]).toEqual(countsBefore);
    expect(await prisma.auditLog.findFirst({ where: { action: 'recovery.fence.acknowledged' } })).toMatchObject({ metadata: expect.objectContaining({ invalidated: { passwordResetTokens: 1, linkCodes: 1, invitations: 1 } }) });
  });

  it('the manifest carries password FINGERPRINTS (never hashes); a differing fingerprint forces a reset, an unchanged one keeps the hash; privileges only go down; tokens are invalidated too (MANIFEST mode)', async () => {
    const u1 = await prisma.user.create({ data: { email: `u1-${randomUUID()}@t.invalid`, name: 'U1', passwordHash: H('one-old') } });
    const u2 = await prisma.user.create({ data: { email: `u2-${randomUUID()}@t.invalid`, name: 'U2', passwordHash: H('two') } });
    const admin = await prisma.user.create({ data: { email: `ad-${randomUUID()}@t.invalid`, name: 'Admin', passwordHash: H('admin'), isPlatformAdmin: true } });
    const mOrg = await createMember(A.organizationId, { role: 'SITE_MANAGER', sites: [{ siteId: A.s1 }, { siteId: A.s2 }] });
    const mAll = await createMember(A.organizationId, { role: 'ORG_ADMIN' });
    const mRaise = await createMember(A.organizationId, { role: 'VIEWER', sites: [{ siteId: A.s1 }] });
    const t = await pendingTokens();
    await deploy();
    const backup = await takeBackup();

    // the authoritative database moved on: password rotated, admin revoked, roles lowered, a site removed, one role RAISED
    await prisma.user.update({ where: { id: u1.id }, data: { passwordHash: H('one-NEW') } });
    await prisma.user.update({ where: { id: admin.id }, data: { isPlatformAdmin: false } });
    await prisma.membership.update({ where: { id: mOrg.membership.id }, data: { role: 'VIEWER' } });
    await prisma.siteAccess.deleteMany({ where: { membershipId: mOrg.membership.id, siteId: A.s2 } });
    await prisma.membership.update({ where: { id: mAll.membership.id }, data: { role: 'VIEWER', allSites: false } });
    await prisma.membership.update({ where: { id: mRaise.membership.id }, data: { role: 'ORG_ADMIN', allSites: true } });
    await marker();
    await heartbeatOnce();
    const manifest = await exportManifest();
    const dump = JSON.stringify(manifest);
    expect(dump, 'no password hash in the manifest').not.toContain('argon2');
    expect(manifest.body.restrictive.credentials.find((c) => c.id === u1.id)?.passwordFingerprint).toBe(passwordFingerprint(H('one-NEW')));

    await restoreBackup(backup);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: u1.id } })).passwordHash, 'precondition: the OLD credential is back').toBe(H('one-old'));
    const r = await acknowledgeRestore({ reason: 'credentials drill', manifest, stateFile });
    expect(r.invalidated).toEqual({ passwordResetTokens: 1, linkCodes: 1, invitations: 1 });
    expect(r.applied?.credentials?.changed).toBe(2);
    expect(r.applied?.memberships?.changed).toBeGreaterThanOrEqual(2);

    expect((await prisma.user.findUniqueOrThrow({ where: { id: u1.id } })).passwordHash, 'rotated password: hash nulled (reset required)').toBeNull();
    expect((await prisma.user.findUniqueOrThrow({ where: { id: u2.id } })).passwordHash, 'unchanged password keeps its hash').toBe(H('two'));
    expect((await prisma.user.findUniqueOrThrow({ where: { id: admin.id } })).isPlatformAdmin).toBe(false);
    const mo = await prisma.membership.findUniqueOrThrow({ where: { id: mOrg.membership.id }, include: { siteAccess: true } });
    expect(mo.role).toBe('VIEWER');
    expect(mo.siteAccess.map((s) => s.siteId)).toEqual([A.s1]);
    const ma = await prisma.membership.findUniqueOrThrow({ where: { id: mAll.membership.id } });
    expect(ma).toMatchObject({ role: 'VIEWER', allSites: false });
    const mr = await prisma.membership.findUniqueOrThrow({ where: { id: mRaise.membership.id }, include: { siteAccess: true } });
    expect(mr, 'NEVER raised').toMatchObject({ role: 'VIEWER', allSites: false });
    expect(mr.siteAccess.length).toBe(1);
    expect((await prisma.passwordResetToken.findUniqueOrThrow({ where: { id: t.reset.id } })).usedAt).not.toBeNull();
  });

  it('QUARANTINE nulls EVERY password hash, records the mode, and refuses password sign-in with 423 until verified', async () => {
    const pw = 'correct horse battery staple 1!';
    const hash = H('login');
    const email = `login-${randomUUID()}@t.invalid`;
    await prisma.user.create({ data: { email, name: 'L', passwordHash: hash } });
    await deploy();
    const r = await acknowledgeRestore({ reason: 'quarantine passwords', stateFile });
    expect(r.mode).toBe('QUARANTINE');
    expect(r.passwordsNulled).toBeGreaterThanOrEqual(1);
    expect(await prisma.user.count({ where: { passwordHash: { not: null } } })).toBe(0);
    expect(ledger().ackMode).toBe('QUARANTINE');
    const login = await api().post('/api/v1/auth/login').send({ email, password: pw });
    expect(login.status).toBe(423);
    expect(login.body.code).toBe('RECOVERY_VERIFICATION_REQUIRED');
    // sign-out / refresh remain reachable
    expect((await api().post('/api/v1/auth/logout').send({})).status).not.toBe(423);
    await markVerified({ stateFile });
    const after = await api().post('/api/v1/auth/login').send({ email, password: pw });
    expect(after.status, 'after verification the gate no longer answers; the nulled hash means: reset required').toBe(401);
  });

  it('MANIFEST mode keeps password sign-in reachable while pending (the gate does not answer 423)', async () => {
    await deploy();
    setPending('MANIFEST');
    expect((await api().post('/api/v1/auth/login').send({ email: 'nobody@t.invalid', password: 'whatever-123456' })).status).not.toBe(423);
    setPending('QUARANTINE');
    expect((await api().post('/api/v1/auth/login').send({ email: 'nobody@t.invalid', password: 'whatever-123456' })).status).toBe(423);
  });
});

// ═══ F4 ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
describe('F4: a membership disabled for good is never reactivated by federation after a restore', () => {
  it('REVIEWER SCENARIO: link resumed after verify, membership M disabled for good in the authoritative DB (restore has it DISABLED-with-marker): M stays disabled; a membership still suspended-by-link is reactivated', async () => {
    const fM = await federatedToken(integ, { org: A.extOrg, orgRole: 'OWNER', sub: 'member-m' });
    const f2 = await federatedToken(integ, { org: A.extOrg, orgRole: 'ORG_ADMIN', sub: 'member-2' });
    const M = await prisma.membership.findFirstOrThrow({ where: { userId: fM.userId, organizationId: A.organizationId } });
    const M2 = await prisma.membership.findFirstOrThrow({ where: { userId: f2.userId, organizationId: A.organizationId } });
    await suspendTenantLink(A.organizationId, integ.id, actor); // both memberships DISABLED, newest audit row = the suspension marker
    await deploy();
    const backup = await takeBackup(); // the restore point

    // the authoritative database: link resumed, M later removed FOR GOOD (what the member-removal route writes), M2 untouched
    await resumeTenantLink(A.organizationId, integ.id, actor);
    await prisma.auditLog.create({ data: { organizationId: A.organizationId, actorType: 'USER', action: 'member.removed', entityType: 'Membership', entityId: M.id, metadata: { userId: fM.userId } } });
    await marker();
    await heartbeatOnce();
    const manifest = await exportManifest();
    expect(manifest.body.restrictive.disabledMemberships).toEqual(expect.arrayContaining([M.id, M2.id]));
    expect(manifest.body.restrictive.reactivatableMemberships.map((m) => m.id)).toEqual([M2.id]);

    await restoreBackup(backup);
    await acknowledgeRestore({ reason: 'membership drill', manifest, stateFile });
    // protected, distinct audit rows for every listed membership that is NOT reactivatable
    const confirm = await prisma.auditLog.findMany({ where: { action: 'recovery.fence.restriction_confirmed', entityType: 'Membership' } });
    expect(confirm.map((c) => c.entityId)).toEqual([M.id]);
    expect(confirm[0]!.action).not.toBe('member.disabled_by_integration_suspension');

    await sleep(1100);
    await markVerified({ stateFile });
    await resumeTenantLink(A.organizationId, integ.id, actor); // the owner resumes after verification
    const exM = await exchange(integ, { org: A.extOrg, orgRole: 'OWNER', sub: 'member-m' });
    expect(exM.status).toBe(403);
    expect(exM.body.code).toBe('MEMBERSHIP_DISABLED');
    expect((await prisma.membership.findUniqueOrThrow({ where: { id: M.id } })).status).toBe('DISABLED');
    const ex2 = await exchange(integ, { org: A.extOrg, orgRole: 'ORG_ADMIN', sub: 'member-2' });
    expect(ex2.status, 'the legitimately suspended-by-link member keeps the reactivation property').toBe(200);
    expect((await prisma.membership.findUniqueOrThrow({ where: { id: M2.id } })).status).toBe('ACTIVE');
  });

  it('a membership the restore still has ACTIVE but the authoritative database holds suspended-by-link is disabled WITH the marker (reactivatable after resume); one disabled for good gets the confirmation row only', async () => {
    const f1 = await federatedToken(integ, { org: A.extOrg, orgRole: 'OWNER', sub: 'keep' });
    const f2 = await federatedToken(integ, { org: A.extOrg, orgRole: 'ORG_ADMIN', sub: 'gone' });
    const k = await prisma.membership.findFirstOrThrow({ where: { userId: f1.userId, organizationId: A.organizationId } });
    const g = await prisma.membership.findFirstOrThrow({ where: { userId: f2.userId, organizationId: A.organizationId } });
    await deploy();
    const backup = await takeBackup(); // both ACTIVE here
    await suspendTenantLink(A.organizationId, integ.id, actor); // both DISABLED with the marker ...
    await prisma.auditLog.create({ data: { organizationId: A.organizationId, actorType: 'USER', action: 'member.removed', entityType: 'Membership', entityId: g.id } }); // ... g then removed for good
    await marker();
    await heartbeatOnce();
    const manifest = await exportManifest();
    await restoreBackup(backup);
    await acknowledgeRestore({ reason: 'membership drill 2', manifest, stateFile });
    expect((await prisma.membership.findUniqueOrThrow({ where: { id: k.id } })).status).toBe('DISABLED');
    expect((await prisma.membership.findUniqueOrThrow({ where: { id: g.id } })).status).toBe('DISABLED');
    const kRows = await prisma.auditLog.findMany({ where: { entityType: 'Membership', entityId: k.id, action: 'member.disabled_by_integration_suspension' } });
    expect(kRows.length).toBeGreaterThanOrEqual(1);
    const gConfirm = await prisma.auditLog.findMany({ where: { entityType: 'Membership', entityId: g.id, action: 'recovery.fence.restriction_confirmed' } });
    expect(gConfirm).toHaveLength(1);
    await sleep(1100);
    await markVerified({ stateFile });
    await resumeTenantLink(A.organizationId, integ.id, actor);
    expect((await exchange(integ, { org: A.extOrg, orgRole: 'OWNER', sub: 'keep' })).status).toBe(200);
    expect((await exchange(integ, { org: A.extOrg, orgRole: 'ORG_ADMIN', sub: 'gone' })).status).toBe(403);
  });

  it('every listed tenant link, signing key and client gets a protected confirmation row even when nothing changed', async () => {
    await suspendTenantLink(A.organizationId, integ.id, actor);
    const k = await prisma.integrationKey.findFirstOrThrow({ where: { integrationId: integ.id } });
    await prisma.integrationKey.update({ where: { id: k.id }, data: { status: 'RETIRED', retiredAt: new Date() } });
    await prisma.integrationClient.update({ where: { id: integ.id }, data: { status: 'DISABLED', disabledAt: new Date() } });
    await deploy();
    const backup = await takeBackup(); // the restore point already holds every restriction: applying the manifest changes nothing
    await marker();
    await heartbeatOnce();
    const manifest = await exportManifest();
    await restoreBackup(backup);
    const r = await acknowledgeRestore({ reason: 'noop rows', manifest, stateFile });
    expect(r.applied?.tenantLinks?.changed).toBe(0);
    expect(r.applied?.integrationKeys?.changed).toBe(0);
    expect(r.applied?.integrationClients?.changed).toBe(0);
    const rows = await prisma.auditLog.findMany({ where: { action: 'recovery.fence.restriction_confirmed' } });
    expect(new Set(rows.map((x) => x.entityType))).toEqual(new Set(['IntegrationTenantLink', 'IntegrationKey', 'IntegrationClient']));
    const link = await prisma.integrationTenantLink.findFirstOrThrow({ where: { organizationId: A.organizationId } });
    expect(rows.find((x) => x.entityType === 'IntegrationTenantLink')).toMatchObject({ entityId: link.id, organizationId: A.organizationId, actorType: 'SYSTEM', metadata: { changed: false } });
    expect(rows.find((x) => x.entityType === 'IntegrationKey')?.entityId).toBe(k.id);
    expect(rows.find((x) => x.entityType === 'IntegrationClient')?.entityId).toBe(integ.id);
    // protected: the append-only trigger refuses to alter or delete them
    await expect(prisma.auditLog.delete({ where: { id: rows[0]!.id } })).rejects.toThrow();
  });
});

// ═══ F5 ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
describe('F5: what the gate allows while PENDING_VERIFICATION', () => {
  async function ownerOf(orgId: string) {
    return createMember(orgId, { role: 'OWNER' });
  }

  it('(a) tighten-only mutations work through the real routes; every loosening is 423', async () => {
    const owner = await ownerOf(A.organizationId);
    const staff = await createMember(A.organizationId, { role: 'WAREHOUSE_STAFF', sites: [{ siteId: A.s1 }] });
    const staff2 = await createMember(A.organizationId, { role: 'WAREHOUSE_STAFF', sites: [{ siteId: A.s1 }] });
    const svcUser = await prisma.user.create({ data: { email: `svc-${randomUUID()}@t.invalid`, name: 'svc', passwordHash: null } });
    const apiKey = await prisma.apiKey.create({ data: { organizationId: A.organizationId, name: 'k', prefix: 'nsk_x', keyHash: randomUUID(), serviceUserId: svcUser.id, createdById: owner.user.id } });
    const inv = await prisma.invitation.create({ data: { organizationId: A.organizationId, email: 'i@t.invalid', role: 'VIEWER', tokenHash: randomUUID(), invitedById: owner.user.id, expiresAt: new Date(Date.now() + 3_600_000) } });
    await prisma.organizationEntitlement.upsert({ where: { organizationId_featureKey: { organizationId: A.organizationId, featureKey: 'api.access' } }, create: { organizationId: A.organizationId, featureKey: 'api.access', enabled: true }, update: { enabled: true } }); // the revoke route requires the module
    await deploy();
    setPending();
    const O = `/api/v1/organizations/${A.organizationId}`;

    // loosening / mixed requests: 423
    for (const [method, url, body] of [
      ['post', `${O}/integrations/${integ.id}/resume`, {}],
      ['post', `${O}/integrations/${integ.id}/service-access`, { enabled: true }],
      ['patch', `${O}/members/${staff.membership.id}`, { role: 'OWNER' }],
      ['patch', `${O}/members/${staff.membership.id}`, { status: 'ACTIVE' }],
      ['patch', `${O}/members/${staff.membership.id}`, { status: 'DISABLED', role: 'VIEWER' }],
      ['post', `${O}/api-keys`, { name: 'new' }],
      ['post', `${O}/invitations`, { email: 'x@t.invalid', role: 'VIEWER' }],
    ] as const) {
      const r = await api(owner.token)[method](url).send(body);
      expect(r.status, `${method} ${url} ${JSON.stringify(body)}`).toBe(423);
      expect(r.body.code).toBe('RECOVERY_VERIFICATION_REQUIRED');
    }
    expect((await prisma.integrationTenantLink.findFirstOrThrow({ where: { organizationId: A.organizationId } })).serviceAccessEnabled).toBe(true);

    // restrictive requests: executed
    const suspend = await api(owner.token).post(`${O}/integrations/${integ.id}/suspend`).send({});
    expect(suspend.status).toBe(200);
    expect((await prisma.integrationTenantLink.findFirstOrThrow({ where: { organizationId: A.organizationId } })).status).toBe('SUSPENDED');
    const sa = await api(owner.token).post(`${O}/integrations/${integ.id}/service-access`).send({ enabled: false });
    expect(sa.status).toBe(200);
    expect((await prisma.integrationTenantLink.findFirstOrThrow({ where: { organizationId: A.organizationId } })).serviceAccessEnabled).toBe(false);
    expect((await api(owner.token).delete(`${O}/api-keys/${apiKey.id}`)).status).toBe(204);
    expect((await prisma.apiKey.findUniqueOrThrow({ where: { id: apiKey.id } })).revokedAt).not.toBeNull();
    const dis = await api(owner.token).patch(`${O}/members/${staff.membership.id}`).send({ status: 'DISABLED' });
    expect(dis.status).toBe(200);
    expect((await prisma.membership.findUniqueOrThrow({ where: { id: staff.membership.id } })).status).toBe('DISABLED');
    expect((await api(owner.token).delete(`${O}/members/${staff2.membership.id}`)).status).toBe(204);
    expect((await prisma.membership.findUniqueOrThrow({ where: { id: staff2.membership.id } })).status).toBe('DISABLED');
    expect((await api(owner.token).delete(`${O}/invitations/${inv.id}`)).status).toBe(204);
    expect((await prisma.invitation.findUniqueOrThrow({ where: { id: inv.id } })).revokedAt).not.toBeNull();
    // session revoke: sign-out stays reachable (a refresh cookie is needed to do anything, so only reachability is asserted here)
    expect((await api().post('/api/v1/auth/logout').send({})).status).not.toBe(423);
  });

  it('(a) platform administrator: retire a signing key, disable an integration, suspend an organization - but not re-enable', async () => {
    const admin = await createMember(A.organizationId, { role: 'OWNER' });
    await prisma.user.update({ where: { id: admin.user.id }, data: { isPlatformAdmin: true } });
    const token = await createSessionToken(admin.user.id);
    await deploy();
    setPending();
    const P = '/api/v1/platform';
    for (const [method, url, body] of [
      ['patch', `${P}/integrations/${integ.id}`, { status: 'ACTIVE' }],
      ['patch', `${P}/integrations/${integ.id}`, { name: 'renamed' }],
      ['patch', `${P}/organizations/${A.organizationId}/status`, { status: 'ACTIVE' }],
      ['post', `${P}/integrations/${integ.id}/keys`, {}],
    ] as const) {
      expect((await api(token)[method](url).send(body)).status, `${method} ${url}`).toBe(423);
    }
    const retire = await api(token).post(`${P}/integrations/${integ.id}/keys/${integ.kid}/retire`).send({});
    expect(retire.status).toBe(200);
    expect((await prisma.integrationKey.findFirstOrThrow({ where: { integrationId: integ.id, kid: integ.kid } })).status).toBe('RETIRED');
    const disable = await api(token).patch(`${P}/integrations/${integ.id}`).send({ status: 'DISABLED' });
    expect(disable.status).toBe(200);
    expect((await prisma.integrationClient.findUniqueOrThrow({ where: { id: integ.id } })).status).toBe('DISABLED');
    const susp = await api(token).patch(`${P}/organizations/${A.organizationId}/status`).send({ status: 'SUSPENDED', reason: 'incident' });
    expect(susp.status).toBe(200);
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: A.organizationId } })).status).toBe('SUSPENDED');
  });

  it('(b) the DELEGATED / federated /token exchange answers 423 while pending and creates NOTHING; the SERVICE exchange stays open', async () => {
    await deploy();
    setPending();
    const users = await prisma.user.count();
    const identities = await prisma.externalIdentity.count();
    const memberships = await prisma.membership.count();
    const sessions = await prisma.authSession.count({ where: { kind: 'DELEGATED' } });
    const del = await exchange(integ, { org: A.extOrg, orgRole: 'OWNER', sub: 'brand-new-person' });
    expect(del.status).toBe(423);
    expect(del.body.code).toBe('RECOVERY_VERIFICATION_REQUIRED');
    expect(await prisma.user.count()).toBe(users);
    expect(await prisma.externalIdentity.count()).toBe(identities);
    expect(await prisma.membership.count()).toBe(memberships);
    expect(await prisma.authSession.count({ where: { kind: 'DELEGATED' } })).toBe(sessions);
    // an assertion that is garbage is not a service assertion either
    expect((await api().post('/api/integration/v1/token').send({ assertion: 'not.a.jwt' })).status).toBe(423);

    const svc = await exchangeService(integ, { org: A.extOrg, ...BOTH });
    expect(svc.status, 'the SERVICE exchange stays open').toBe(200);
    expect((await readItems(svc.body.accessToken, 's1')).status, 'its token is read-only through the gate').toBe(200);
    const w = await api(svc.body.accessToken).post('/api/integration/v1/consume').send({ siteRef: 's1', idempotencyKey: `k-${randomUUID()}`, external: { source: 'noramedi', refType: 'x', refId: 'y', groupRef: 'g', serviceRef: 's' }, lines: [{ itemId: a1.id, quantity: 1 }] });
    expect(w.status).toBe(423);
    await markVerified({ stateFile });
    expect((await exchange(integ, { org: A.extOrg, orgRole: 'OWNER', sub: 'brand-new-person' })).status).toBe(200);
  });

  it('(c) the NoraMedi-pushed /state and /events stay blocked (423) while pending', async () => {
    await deploy();
    setPending();
    for (const url of ['/api/integration/v1/state', '/api/integration/v1/events', '/api/integration/v1/provision', '/api/integration/v1/migrations/attestation']) {
      const r = await api().post(url).send({});
      expect(r.status, url).toBe(423);
      expect(r.body.code).toBe('RECOVERY_VERIFICATION_REQUIRED');
    }
  });
});

// ═══ S3 / S5 / S6 ═════════════════════════════════════════════════════════════════════════════════════════════════════════
describe('S5: mutating maintenance is paused while pending or detected', () => {
  it('runMaintenance does nothing while PENDING_VERIFICATION, an expired idempotency record survives, and it resumes after verification', async () => {
    await deploy();
    const expired = await prisma.idempotencyRecord.create({
      data: { organizationId: A.organizationId, scope: 'test', key: `k-${randomUUID()}`, requestHash: 'h', statusCode: 200, responseBody: {}, expiresAt: new Date(Date.now() - 3_600_000) },
    });
    setPending();
    const paused = await runMaintenance();
    expect(paused.paused).toBe(true);
    expect(await prisma.idempotencyRecord.findUnique({ where: { id: expired.id } }), 'restored rows are evidence while pending').not.toBeNull();
    await markVerified({ stateFile });
    const resumed = await runMaintenance();
    expect(resumed.paused).toBe(false);
    expect(await prisma.idempotencyRecord.findUnique({ where: { id: expired.id } })).toBeNull();
  });
});

describe('S6: api and worker starting together on an empty database', () => {
  it('both pass; exactly one ledger and exactly one initialisation audit row exist; nobody throws LEDGER_EXISTS', async () => {
    await resetDatabase();
    enforce();
    const lines: string[] = [];
    const codes: number[] = [];
    const run = (name: string) => runStartupFence(name, { exit: (c) => void codes.push(c), log: (l) => lines.push(l) });
    const results = await Promise.all([run('norastock-api'), run('norastock-worker'), run('norastock-worker-2')]);
    expect(codes, lines.join('\n')).toEqual([]);
    for (const v of results) expect(v.ok).toBe(true);
    expect(readLedgerFile(stateFile).kind).toBe('ok');
    expect(await prisma.auditLog.count({ where: { action: 'recovery.ledger.initialized' } })).toBe(1);
    expect(await evaluateFence()).toMatchObject({ ok: true, action: 'OK' });
  });
});
