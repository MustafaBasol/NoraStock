/**
 * Restore-time authorization fence (docs/operations/restore-fence.md) against a REAL PostgreSQL database and REAL issued tokens.
 *
 * "Restore to an older point" is simulated at SQL level: every application table is copied into a scratch schema (the "backup"), a
 * revocation is performed (through the real lifecycle function where one exists, otherwise by the same row change plus the protected
 * AuditLog row every real lifecycle path writes), the worker heartbeat records the newer watermark in the independent ledger, and then
 * the tables are reverted to the backup (session_replication_role = replica only inside the revert helper, so the append-only trigger and
 * foreign keys do not get in the way of simulating what pg_restore / PITR does).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { __resetIntegrationRateLimiter } from '../../../src/integration/integrationRoutes.js';
import { setServiceAccess, resumeTenantLink, suspendTenantLink } from '../../../src/integration/linkLifecycle.js';
import { dispatchOutboxBatch } from '../../../src/integration/outboxDispatcher.js';
import { __setFenceSettingsForTests } from '../../../src/recovery/settings.js';
import { resetFenceCache } from '../../../src/recovery/state.js';
import { evaluateFence, heartbeatOnce, initializeLedger, markVerified, runStartupFence } from '../../../src/recovery/fence.js';
import { acknowledgeRestore } from '../../../src/recovery/ack.js';
import { buildManifest, loadManifestFile, sha256Of, writeManifestFile, type ManifestFile } from '../../../src/recovery/manifest.js';
import { readLedgerFile, writeLedgerFile } from '../../../src/recovery/ledger.js';
import { readDbState } from '../../../src/recovery/dbState.js';
import { createIntegration, createItem, exchange, exchangeService, federatedToken, mintService, provisionTenant, serviceToken, type TestIntegration } from '../integration/helpers.js';

const SCOPES = ['stock.consume', 'stock.commit', 'stock.release', 'stock.reverse', 'stock.read'];
const BOTH = { sites: ['s1', 's2'], scopes: SCOPES };
const BOTH_C = { sites: ['c-s1', 'c-s2'], scopes: SCOPES };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const key = () => `key-${randomUUID()}`;
const ext = (refId = randomUUID()) => ({ source: 'noramedi', refType: 'treatment_procedure', refId, groupRef: 'case-1', serviceRef: 'svc-1' });

let integ: TestIntegration;
let integ2: TestIntegration; // an UNRELATED integration + tenant that is never revoked
let A: Awaited<ReturnType<typeof provisionTenant>>;
let C: Awaited<ReturnType<typeof provisionTenant>>;
let a1: { id: string };
let c1: { id: string };
let dir: string;
let stateFile: string;

beforeEach(async () => {
  await resetDatabase();
  __resetIntegrationRateLimiter();
  dir = mkdtempSync(path.join(tmpdir(), 'ns-fence-'));
  stateFile = path.join(dir, 'boot-ledger.json');
  __setFenceSettingsForTests({ mode: 'off', stateFile }); // seeding happens before the first deployment of the ledger
  resetFenceCache();
  integ = await createIntegration({ webhookUrl: 'http://127.0.0.1:9/hook', webhookSecret: 'whsec_test' });
  integ2 = await createIntegration();
  A = await provisionTenant(integ);
  C = await provisionTenant(integ2, undefined, 'c-');
  a1 = await createItem(A.s1, A.organizationId, { currentStock: 100 });
  c1 = await createItem(C.s1, C.organizationId, { currentStock: 100 });
});
afterEach(async () => {
  __setFenceSettingsForTests(null);
  resetFenceCache();
  rmSync(dir, { recursive: true, force: true });
  await prisma.$executeRawUnsafe('DROP SCHEMA IF EXISTS fence_snap CASCADE');
});
afterAll(() => prisma.$disconnect());

// ── "backup" and "restore" at SQL level ─────────────────────────────────────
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
/** Every real revocation path writes a protected AuditLog row; paths without a lifecycle function get the same row here. */
const marker = (action = 'test.revocation') => prisma.auditLog.create({ data: { actorType: 'SYSTEM', action } }).then(() => undefined);
const actor = { actorType: 'SYSTEM' as const };

// ── probes ──────────────────────────────────────────────────────────────────
const consume = (token: string, siteRef: string, itemId: string) =>
  api(token).post('/api/integration/v1/consume').send({ siteRef, external: ext(), idempotencyKey: key(), lines: [{ itemId, quantity: 1 }] });
const readItems = (token: string, siteRef: string) => api(token).get('/api/integration/v1/items').query({ siteRef });
const readFeed = (token: string) => api(token).get('/api/integration/v1/movements');
const sidOf = (token: string) => (jwt.decode(token) as { sid: string }).sid;

async function businessSnapshot() {
  return {
    stock: (await prisma.inventoryItem.findMany({ select: { id: true, currentStock: true }, orderBy: { id: 'asc' } })).map((i) => `${i.id}:${i.currentStock}`),
    transactions: await prisma.inventoryTransaction.count(),
    idempotency: await prisma.idempotencyRecord.count(),
    outbox: await prisma.outboxEvent.count(),
  };
}

/** First deployment: `init` once; a healthy worker then keeps the watermark current. */
async function deploy(): Promise<void> {
  await initializeLedger({ stateFile });
  enforce();
}
function enforce(): void {
  __setFenceSettingsForTests({ mode: 'enforce', stateFile });
  resetFenceCache();
}
async function exportManifestFromLiveDatabase(): Promise<ManifestFile> {
  const m = await buildManifest();
  const file = path.join(dir, `manifest-${randomUUID().slice(0, 6)}.json`);
  writeManifestFile(file, m);
  return loadManifestFile(file, m.sha256); // round trip through the file, digest pinned
}

// ── 1. restore to an older point, per revoked state ─────────────────────────
type Probe = { read: number; readCode?: string; write: number; writeCode?: string };
type Case = {
  name: string;
  revoke: () => Promise<void>;
  /** The old token is refused right after the revocation (so the restore RESURRECTS access, asserted below). */
  oldRefusedAfterRevoke: boolean;
  /** A NEW service exchange for tenant A after the acknowledgement WITH manifest. */
  fresh: { status: number; code?: string };
  /** Probe of the freshly issued token while PENDING_VERIFICATION and after markVerified(). */
  pending?: Probe;
  verified?: Probe;
};
const linkOfA = () => prisma.integrationTenantLink.findFirstOrThrow({ where: { organizationId: A.organizationId } });
const WRITES_BLOCKED = { read: 200, write: 423, writeCode: 'RECOVERY_VERIFICATION_REQUIRED' } as const;

const CASES: Case[] = [
  {
    name: 'revoked service session',
    revoke: async () => {
      await prisma.authSession.updateMany({ where: { kind: 'SERVICE', tenantLinkId: (await linkOfA()).id }, data: { revokedAt: new Date() } });
      await marker();
    },
    oldRefusedAfterRevoke: true,
    fresh: { status: 200 },
    pending: WRITES_BLOCKED,
    verified: { read: 200, write: 200 },
  },
  {
    name: 'retired signing key',
    revoke: async () => {
      const k = await prisma.integrationKey.findFirstOrThrow({ where: { integrationId: integ.id, kid: 'k1' } });
      await prisma.integrationKey.update({ where: { id: k.id }, data: { status: 'RETIRED', retiredAt: new Date() } });
      await prisma.authSession.updateMany({ where: { integrationId: integ.id, assertionKid: 'k1', revokedAt: null }, data: { revokedAt: new Date() } });
      await marker('platform.integration_key_retired');
    },
    oldRefusedAfterRevoke: true,
    fresh: { status: 401 },
  },
  {
    name: 'deactivated service identity',
    revoke: async () => {
      const rows = await prisma.integrationServiceUser.findMany({ where: { organizationId: A.organizationId }, select: { userId: true } });
      await prisma.user.updateMany({ where: { id: { in: rows.map((r) => r.userId) } }, data: { isActive: false } });
      await marker();
    },
    oldRefusedAfterRevoke: true,
    fresh: { status: 403, code: 'SERVICE_USER_DISABLED' },
  },
  {
    name: 'revoked entitlement (inventory module disabled)',
    revoke: async () => {
      await prisma.organizationEntitlement.upsert({
        where: { organizationId_featureKey: { organizationId: A.organizationId, featureKey: 'inventory' } },
        create: { organizationId: A.organizationId, featureKey: 'inventory', enabled: false },
        update: { enabled: false },
      });
      await marker();
    },
    oldRefusedAfterRevoke: true,
    fresh: { status: 200 },
    pending: { read: 403, readCode: 'MODULE_NOT_ENTITLED', write: 423, writeCode: 'RECOVERY_VERIFICATION_REQUIRED' },
    verified: { read: 403, readCode: 'MODULE_NOT_ENTITLED', write: 403, writeCode: 'MODULE_NOT_ENTITLED' },
  },
  {
    name: 'service access disabled (clinic link)',
    revoke: async () => void (await setServiceAccess(A.organizationId, integ.id, false, actor)),
    oldRefusedAfterRevoke: true,
    fresh: { status: 403, code: 'SERVICE_ACCESS_DISABLED' },
  },
  {
    name: 'tenant link suspended (integration link)',
    revoke: async () => void (await suspendTenantLink(A.organizationId, integ.id, actor)),
    oldRefusedAfterRevoke: true,
    fresh: { status: 403, code: 'TENANT_SUSPENDED' },
  },
  {
    name: 'integration retired (client DISABLED)',
    revoke: async () => {
      await prisma.integrationClient.update({ where: { id: integ.id }, data: { status: 'DISABLED', disabledAt: new Date() } });
      await prisma.authSession.updateMany({ where: { integrationId: integ.id, revokedAt: null }, data: { revokedAt: new Date() } });
      await marker('platform.integration_disabled');
    },
    oldRefusedAfterRevoke: true,
    fresh: { status: 401 },
  },
  {
    name: 'clinic unlinked (IntegrationSiteLink removed)',
    revoke: async () => {
      await prisma.integrationSiteLink.deleteMany({ where: { siteId: A.s1 } });
      await marker('integration.site_unlinked');
    },
    oldRefusedAfterRevoke: true,
    fresh: { status: 403, code: 'SITE_NOT_LINKED' },
  },
  {
    name: 'clinic suspended by NoraMedi (remote site state)',
    revoke: async () => {
      await prisma.integrationRemoteState.create({ data: { integrationId: integ.id, kind: 'SITE', externalRef: 's1', externalOrganizationId: A.extOrg, state: 'SUSPENDED', version: 1, reasonCode: 'clinic_suspended' } });
      await marker('integration.remote_state.applied');
    },
    oldRefusedAfterRevoke: true,
    fresh: { status: 403, code: 'SITE_SUSPENDED' },
  },
  {
    name: 'organization SUSPENDED',
    revoke: async () => {
      await prisma.organization.update({ where: { id: A.organizationId }, data: { status: 'SUSPENDED', suspendedAt: new Date() } });
      await marker('organization.suspended');
    },
    oldRefusedAfterRevoke: false, // canonical: reads stay open, writes 423 ORGANIZATION_SUSPENDED
    fresh: { status: 200 },
    pending: WRITES_BLOCKED,
    verified: { read: 200, write: 423, writeCode: 'ORGANIZATION_SUSPENDED' },
  },
  {
    name: 'organization CLOSED',
    revoke: async () => {
      await prisma.organization.update({ where: { id: A.organizationId }, data: { status: 'CLOSED', closedAt: new Date() } });
      await marker('organization.closed');
    },
    oldRefusedAfterRevoke: true,
    fresh: { status: 403, code: 'ORGANIZATION_CLOSED' },
  },
];

async function expectProbe(label: string, token: string, siteRef: string, itemId: string, e: Probe) {
  const r = await readItems(token, siteRef);
  expect(r.status, `${label}: GET /items`).toBe(e.read);
  if (e.readCode) expect(r.body.code, `${label}: GET /items code`).toBe(e.readCode);
  const w = await consume(token, siteRef, itemId);
  expect(w.status, `${label}: POST /consume`).toBe(e.write);
  if (e.writeCode) expect(w.body.code, `${label}: POST /consume code`).toBe(e.writeCode);
}

describe('restore to an older point: previously revoked state must not come back', () => {
  it.each(CASES.map((c) => [c.name, c] as const))('%s', async (_n, c) => {
    const first = await serviceToken(integ, { org: A.extOrg, ...BOTH });
    const other = await serviceToken(integ2, { org: C.extOrg, ...BOTH_C });
    expect((await readItems(first.token, 's1')).status).toBe(200);
    await deploy();
    const backup = await takeBackup();

    await c.revoke();
    await heartbeatOnce(); // the worker's heartbeat records the newer watermark in the independent ledger
    const afterRevoke = await readItems(first.token, 's1');
    if (c.oldRefusedAfterRevoke) expect(afterRevoke.status, 'the revocation is effective before the restore').not.toBe(200);
    const manifest = await exportManifestFromLiveDatabase();

    await restoreBackup(backup);

    // (i) startup check: the restored database is detected
    const verdict = await evaluateFence();
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.code).toBe('RESTORE_DETECTED');
      expect(verdict.reasons.join(' ')).toContain('AUDIT_WATERMARK_BEHIND');
    }
    const lines: string[] = [];
    let exitCode: number | undefined;
    await runStartupFence('norastock-api', { exit: (code) => void (exitCode = code), log: (l) => lines.push(l) });
    expect(exitCode).toBe(1);
    expect(lines.join('\n')).toMatch(/\[FATAL\] norastock-api refuses to start: RESTORE_DETECTED/);

    // proof that the problem is real: without the fence the restore RESURRECTS the old token
    if (c.oldRefusedAfterRevoke) {
      __setFenceSettingsForTests({ mode: 'off' });
      expect((await readItems(first.token, 's1')).status, 'without the fence the restored session works again').toBe(200);
      __setFenceSettingsForTests({ mode: 'enforce', stateFile });
      resetFenceCache();
    }

    // (ii) acknowledge WITH manifest
    const ack = await acknowledgeRestore({ reason: 'restore drill (test)', manifest, stateFile });
    expect(ack.mode).toBe('MANIFEST');
    expect(ack.sessionsRevoked).toBeGreaterThan(0);
    const after = await evaluateFence();
    expect(after).toMatchObject({ ok: true, mode: 'enforce', action: 'OK', status: 'PENDING_VERIFICATION' });
    await sleep(1100); // fresh assertions must be issued after the acknowledgement instant

    // previously valid tokens (and the previously revoked one): refused for reads; writes refused (423) and change nothing
    const before = await businessSnapshot();
    for (const [label, token, siteRef, itemId] of [['issued service token', first.token, 's1', a1.id], ['unrelated tenant old token', other.token, 'c-s1', c1.id]] as const) {
      const r = await readItems(token, siteRef);
      expect(r.status, `${c.name} / ${label}: read`).toBe(401);
      expect(r.body.code).toBe('SESSION_INVALID');
      expect(r.body.items).toBeUndefined();
      expect((await readFeed(token)).status).toBe(401);
      const w = await consume(token, siteRef, itemId);
      expect(w.status, `${c.name} / ${label}: write`).toBe(423);
      expect(w.body.code).toBe('RECOVERY_VERIFICATION_REQUIRED');
    }
    expect(await businessSnapshot(), 'refused mutations change no business data').toEqual(before);

    // a NEW exchange for the revoked tenant follows the contract (the manifest restored the restrictive state)
    const ex = await exchangeService(integ, { org: A.extOrg, ...BOTH });
    expect(ex.status, `${c.name}: exchange status`).toBe(c.fresh.status);
    if (c.fresh.code) expect(ex.body.code).toBe(c.fresh.code);
    if (ex.status === 200 && c.pending) await expectProbe(`${c.name} / new token (pending)`, ex.body.accessToken, 's1', a1.id, c.pending);
    else expect(ex.body.accessToken).toBeUndefined();

    // the UNRELATED tenant keeps READ access; its writes are 423 until the restore is verified
    const cTok = await serviceToken(integ2, { org: C.extOrg, ...BOTH_C });
    await expectProbe('unrelated tenant (pending)', cTok.token, 'c-s1', c1.id, WRITES_BLOCKED);
    expect(await businessSnapshot()).toEqual(before);

    // readiness reports the state without sensitive detail
    const ready = await api().get('/readyz');
    expect(ready.status).toBe(200);
    expect(ready.body.recovery).toBe('pending_verification');

    // verification gate passed -> writes work again where the contract allows them
    await markVerified({ stateFile });
    expect(readLedgerFile(stateFile)).toMatchObject({ kind: 'ok', ledger: { status: 'OK' } });
    await expectProbe('unrelated tenant (verified)', cTok.token, 'c-s1', c1.id, { read: 200, write: 200 });
    if (ex.status === 200 && c.verified) await expectProbe(`${c.name} / new token (verified)`, ex.body.accessToken, 's1', a1.id, c.verified);
    const oldWrite = await consume(first.token, 's1', a1.id);
    expect(oldWrite.status, 'a token revoked by the acknowledgement never comes back').toBe(401);
    expect((await readItems(first.token, 's1')).status).toBe(401);
    expect((await api().get('/readyz')).body.recovery).toBe('ok');
  });
});

// ── 2. consumed assertion (replay guard) ────────────────────────────────────
describe('restored consumed-assertion gap', () => {
  it('an assertion consumed after the restore point cannot be replayed after the acknowledgement', async () => {
    await serviceToken(integ, { org: A.extOrg, ...BOTH });
    await deploy();
    const backup = await takeBackup();

    const assertion = mintService(integ, { org: A.extOrg, ...BOTH });
    const claims = jwt.decode(assertion) as { jti: string };
    const first = await api().post('/api/integration/v1/token').send({ assertion });
    expect(first.status).toBe(200);
    expect((await api().post('/api/integration/v1/token').send({ assertion })).body.code, 'baseline: replay guard works').toBe('ASSERTION_REPLAYED');
    await marker(); // some later audited activity moved the watermark
    await heartbeatOnce();
    const manifest = await exportManifestFromLiveDatabase();

    await restoreBackup(backup);
    expect(await prisma.integrationReplayGuard.count({ where: { jti: { endsWith: claims.jti } } }), 'the restore lost the consumed-jti row').toBe(0);
    expect((await evaluateFence()).ok).toBe(false);

    await acknowledgeRestore({ reason: 'replay drill', manifest, stateFile });
    await sleep(1100);
    const replay = await api().post('/api/integration/v1/token').send({ assertion });
    expect(replay.status).toBe(401);
    expect(replay.body.accessToken).toBeUndefined();
    const rejected = await prisma.auditLog.findFirst({ where: { action: 'integration.service.token.rejected' }, orderBy: { createdAt: 'desc' } });
    expect((rejected?.metadata as { reason?: string } | null)?.reason).toBe('ISSUED_BEFORE_FENCE');
    // a legitimately fresh assertion passes the floor
    expect((await exchangeService(integ, { org: A.extOrg, ...BOTH })).status).toBe(200);
  });

  it('an unreadable ledger refuses every assertion (fail closed)', async () => {
    await deploy();
    writeFileSync(stateFile, '{not json');
    resetFenceCache();
    const r = await exchangeService(integ, { org: A.extOrg, ...BOTH });
    expect(r.status).toBe(401);
  });
});

// ── 3. DELEGATED sessions ───────────────────────────────────────────────────
describe('restored DELEGATED sessions', () => {
  it('a delegated (human) session revoked by link suspension does not come back; memberships stay disabled', async () => {
    const owner = await federatedToken(integ, { org: A.extOrg, orgRole: 'OWNER', sub: 'owner' });
    expect((await readItems(owner.token, 's1')).status).toBe(200);
    await deploy();
    const backup = await takeBackup();

    await suspendTenantLink(A.organizationId, integ.id, actor); // revokes DELEGATED sessions, disables the federated membership
    await heartbeatOnce();
    expect((await readItems(owner.token, 's1')).status).toBe(401);
    const manifest = await exportManifestFromLiveDatabase();
    expect(manifest.body.restrictive.disabledMemberships.length).toBeGreaterThan(0);

    await restoreBackup(backup);
    expect((await evaluateFence()).ok).toBe(false);
    __setFenceSettingsForTests({ mode: 'off' });
    expect((await readItems(owner.token, 's1')).status, 'without the fence the restored delegated session works again').toBe(200);
    __setFenceSettingsForTests({ mode: 'enforce', stateFile });
    resetFenceCache();

    await acknowledgeRestore({ reason: 'delegated drill', manifest, stateFile });
    await sleep(1100);
    const r = await readItems(owner.token, 's1');
    expect(r.status).toBe(401);
    const w = await consume(owner.token, 's1', a1.id);
    expect(w.status).toBe(423);
    expect(w.body.code).toBe('RECOVERY_VERIFICATION_REQUIRED');
    const ex = await exchange(integ, { org: A.extOrg, orgRole: 'OWNER', sub: 'owner' });
    expect(ex.status, 'F5(b): the DELEGATED exchange is closed while the restore is unverified').toBe(423);
    expect(ex.body.code).toBe('RECOVERY_VERIFICATION_REQUIRED');
    await markVerified({ stateFile });
    const ex2 = await exchange(integ, { org: A.extOrg, orgRole: 'OWNER', sub: 'owner' });
    expect(ex2.status, 'after verification the link suspension answers').toBe(403);
    expect(ex2.body.code).toBe('TENANT_SUSPENDED');
    expect((await prisma.integrationTenantLink.findFirstOrThrow({ where: { organizationId: A.organizationId } })).status).toBe('SUSPENDED');
    const m = await prisma.membership.findMany({ where: { organizationId: A.organizationId, status: 'DISABLED' } });
    expect(m.length).toBeGreaterThan(0);
  });
});

// ── 4. acknowledgement WITHOUT manifest = quarantine ────────────────────────
describe('acknowledgement without a manifest (quarantine)', () => {
  it('suspends every tenant link and disables service access: no integration access at all until the owner resumes each link', async () => {
    const svc = await serviceToken(integ, { org: A.extOrg, ...BOTH });
    const other = await serviceToken(integ2, { org: C.extOrg, ...BOTH_C });
    const del = await federatedToken(integ2, { org: C.extOrg, orgRole: 'OWNER', sub: 'owner' });
    await deploy();
    const backup = await takeBackup();
    // the authoritative database retired a key and suspended A; nobody exported a manifest before it was lost
    await prisma.integrationKey.updateMany({ where: { integrationId: integ.id, kid: 'k1' }, data: { status: 'RETIRED', retiredAt: new Date() } });
    await suspendTenantLink(A.organizationId, integ.id, actor);
    await heartbeatOnce();
    await restoreBackup(backup);
    expect((await evaluateFence()).ok).toBe(false);

    const ack = await acknowledgeRestore({ reason: 'no manifest available', stateFile });
    expect(ack.mode).toBe('QUARANTINE');
    expect(ack.quarantinedLinks).toBe(2);
    const links = await prisma.integrationTenantLink.findMany();
    expect(links.every((l) => l.status === 'SUSPENDED' && l.serviceAccessEnabled === false)).toBe(true);
    await sleep(1100);

    for (const [label, token, siteRef] of [['A service', svc.token, 's1'], ['C service', other.token, 'c-s1'], ['C delegated', del.token, 'c-s1']] as const) {
      expect((await readItems(token, siteRef)).status, `${label}: old token read`).toBe(401);
    }
    expect((await exchangeService(integ, { org: A.extOrg, ...BOTH })).status).toBe(403);
    const exC = await exchangeService(integ2, { org: C.extOrg, ...BOTH_C });
    expect(exC.status, 'even the never-revoked tenant gets nothing in quarantine').toBe(403);
    expect(exC.body.code).toBe('TENANT_SUSPENDED');
    expect((await exchange(integ2, { org: C.extOrg, orgRole: 'OWNER', sub: 'owner' })).status, 'F5(b): delegated exchange closed while pending').toBe(423);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'recovery.fence.acknowledged' } });
    expect(audit.metadata).toMatchObject({ mode: 'QUARANTINE', reason: 'no manifest available' });

    // the existing owner / operator resume path re-enables a verified tenant (link + service access), nothing else
    await resumeTenantLink(C.organizationId, integ2.id, actor);
    await setServiceAccess(C.organizationId, integ2.id, true, actor);
    const cTok = await serviceToken(integ2, { org: C.extOrg, ...BOTH_C });
    await expectProbe('resumed tenant C (pending)', cTok.token, 'c-s1', c1.id, WRITES_BLOCKED);
    expect((await exchangeService(integ, { org: A.extOrg, ...BOTH })).status, 'A stays quarantined').toBe(403);
    await markVerified({ stateFile });
    expect((await exchange(integ, { org: A.extOrg, orgRole: 'OWNER', sub: 'owner' })).status, 'after verification A is still suspended').toBe(403);
  });
});

// ── 5. manifest validation ──────────────────────────────────────────────────
describe('manifest checks', () => {
  it('a STALE manifest (older than the ledger) is refused and nothing is changed', async () => {
    const svc = await serviceToken(integ, { org: A.extOrg, ...BOTH });
    await deploy();
    const stale = await exportManifestFromLiveDatabase(); // exported from the database at an OLD point
    await marker(); // the backup is a little newer than that manifest, but older than the ledger
    const backup = await takeBackup();
    await suspendTenantLink(A.organizationId, integ.id, actor);
    await heartbeatOnce();
    await restoreBackup(backup);
    await expect(acknowledgeRestore({ reason: 'stale manifest', manifest: stale, stateFile })).rejects.toThrow(/MANIFEST_STALE/);
    const l = readLedgerFile(stateFile);
    expect(l.kind === 'ok' && l.ledger.ackInProgress === undefined && l.ledger.status === 'OK').toBe(true);
    expect((await prisma.authSession.findUniqueOrThrow({ where: { id: sidOf(svc.token) } })).revokedAt, 'no session was touched').toBeNull();
    expect((await evaluateFence()).ok).toBe(false);
  });

  it('a manifest exported from the RESTORED database itself is refused', async () => {
    await serviceToken(integ, { org: A.extOrg, ...BOTH });
    await deploy();
    const backup = await takeBackup();
    await suspendTenantLink(A.organizationId, integ.id, actor);
    await heartbeatOnce();
    await restoreBackup(backup);
    const own = await exportManifestFromLiveDatabase(); // now the restored database is the "source"
    await expect(acknowledgeRestore({ reason: 'self manifest', manifest: own, stateFile })).rejects.toThrow(/MANIFEST_FROM_RESTORED_DATABASE/);
    expect((await evaluateFence()).ok).toBe(false);
  });

  it('a manifest from a DIFFERENT database with the same watermark (pg_restore of the newest dump into a new database) is accepted', async () => {
    await serviceToken(integ, { org: A.extOrg, ...BOTH });
    await deploy();
    const live = await buildManifest(); // the live database; the "restore" below only changes the identity (new oid), nothing is lost
    const body = { ...live.body, source: { ...live.body.source, databaseOid: live.body.source.databaseOid + 1 } };
    const m: ManifestFile = { sha256: sha256Of(body), body };
    const l = readLedgerFile(stateFile);
    if (l.kind !== 'ok') throw new Error('ledger');
    writeLedgerFile(stateFile, { ...l.ledger, databaseOid: l.ledger.databaseOid + 1 }); // the ledger describes the OLD database, this one has another oid
    expect((await evaluateFence()).ok).toBe(false);
    const ack = await acknowledgeRestore({ reason: 'new database, current dump', manifest: m, stateFile });
    expect(ack.mode).toBe('MANIFEST');
    expect(await evaluateFence()).toMatchObject({ ok: true, action: 'OK', status: 'PENDING_VERIFICATION' });
  });

  it('a manifest is integrity-checked (tampering, pinned digest) and contains no secrets', async () => {
    await serviceToken(integ, { org: A.extOrg, ...BOTH });
    await deploy();
    await marker('platform.integration_key_retired');
    const m = await buildManifest();
    const file = path.join(dir, 'm.json');
    writeManifestFile(file, m);
    const text = readFileSync(file, 'utf8');
    for (const secret of ['BEGIN PUBLIC KEY', 'publicKeyPem', 'webhookSecret', 'whsec_', 'refreshTokenHash', 'passwordHash', integ.publicPem.slice(30, 60)]) expect(text).not.toContain(secret);
    expect(m.sha256).toBe(sha256Of(m.body));
    expect(() => loadManifestFile(file, 'a'.repeat(64))).toThrow(/pinned/);
    const tampered = JSON.parse(text) as ManifestFile;
    tampered.body.restrictive.inactiveUsers.push('evil');
    writeFileSync(file, JSON.stringify(tampered));
    expect(() => loadManifestFile(file)).toThrow(/integrity/);
    writeFileSync(file, '{}');
    expect(() => loadManifestFile(file)).toThrow(/invalid shape/);
  });

  it('applying a manifest is tighten-only (never loosens) and reports entities absent from the restored database as unmatched', async () => {
    await suspendTenantLink(A.organizationId, integ.id, actor); // the OLD point has the link SUSPENDED
    await serviceToken(integ2, { org: C.extOrg, ...BOTH_C });
    await deploy();
    const backup = await takeBackup();
    await resumeTenantLink(A.organizationId, integ.id, actor); // newer: link ACTIVE again (loosened on purpose)
    // newer entities that the restored database has never seen, in restrictive states
    const orphanClient = await prisma.integrationClient.create({ data: { kind: 'PARTNER', name: 'later', issuer: `https://later.test/${randomUUID()}`, status: 'DISABLED' } });
    const orphanKey = await prisma.integrationKey.create({ data: { integrationId: orphanClient.id, kid: 'x', publicKeyPem: integ.publicPem, status: 'RETIRED', retiredAt: new Date() } });
    await heartbeatOnce();
    const manifest = await exportManifestFromLiveDatabase();
    expect(manifest.body.restrictive.integrationClients.map((c) => c.id)).toContain(orphanClient.id);
    await restoreBackup(backup);
    const ack = await acknowledgeRestore({ reason: 'tighten only', manifest, stateFile });
    expect((await prisma.integrationTenantLink.findFirstOrThrow({ where: { organizationId: A.organizationId } })).status, 'never loosened').toBe('SUSPENDED');
    expect(ack.applied?.integrationClients?.unmatched).toBeGreaterThanOrEqual(1);
    expect(ack.applied?.integrationKeys?.unmatched).toBeGreaterThanOrEqual(1);
    void orphanKey;
  });

  it('applies restrictive state that only exists in the manifest (retired key, disabled user, closed org, suspended remote state, revoked API key)', async () => {
    const userOwner = await prisma.user.create({ data: { email: `u-${randomUUID()}@t.invalid`, name: 'U', passwordHash: null } });
    const apiKey = await prisma.apiKey.create({ data: { organizationId: A.organizationId, name: 'k', prefix: 'nsk_x', keyHash: randomUUID(), serviceUserId: userOwner.id, createdById: userOwner.id } });
    await deploy();
    const backup = await takeBackup();
    await prisma.integrationKey.updateMany({ where: { integrationId: integ.id }, data: { status: 'RETIRED', retiredAt: new Date() } });
    await prisma.user.update({ where: { id: userOwner.id }, data: { isActive: false } });
    await prisma.apiKey.update({ where: { id: apiKey.id }, data: { revokedAt: new Date() } });
    await prisma.organization.update({ where: { id: C.organizationId }, data: { status: 'CLOSED', closedAt: new Date() } });
    await prisma.integrationRemoteState.create({ data: { integrationId: integ.id, kind: 'SUBJECT', externalRef: 'sub-1', state: 'DISABLED', version: 3, reasonCode: 'user_disabled' } });
    await prisma.organizationSubscription.upsert({ where: { organizationId: A.organizationId }, create: { organizationId: A.organizationId, status: 'CANCELED' }, update: { status: 'CANCELED' } });
    await marker();
    await heartbeatOnce();
    const manifest = await exportManifestFromLiveDatabase();
    await restoreBackup(backup);
    await acknowledgeRestore({ reason: 'state drill', manifest, stateFile });
    expect((await prisma.integrationKey.findFirstOrThrow({ where: { integrationId: integ.id } })).status).toBe('RETIRED');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: userOwner.id } })).isActive).toBe(false);
    expect((await prisma.apiKey.findUniqueOrThrow({ where: { id: apiKey.id } })).revokedAt).not.toBeNull();
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: C.organizationId } })).status).toBe('CLOSED');
    expect(await prisma.integrationRemoteState.findFirst({ where: { externalRef: 'sub-1', state: 'DISABLED', version: 3 } })).not.toBeNull();
    expect((await prisma.organizationSubscription.findUniqueOrThrow({ where: { organizationId: A.organizationId } })).status).toBe('CANCELED');
  });
});

// ── 6. interrupted acknowledgement ──────────────────────────────────────────
describe('interrupted acknowledgement', () => {
  async function prepare() {
    await serviceToken(integ, { org: A.extOrg, ...BOTH });
    await deploy();
    const backup = await takeBackup();
    await suspendTenantLink(A.organizationId, integ.id, actor);
    await heartbeatOnce();
    const manifest = await exportManifestFromLiveDatabase();
    await restoreBackup(backup);
    return manifest;
  }

  it.each([[1], [2], [3]] as const)('a crash after step %i leaves the process refusing to start; the re-run completes with one audit row and one epoch increment', async (step) => {
    const manifest = await prepare();
    const epoch0 = (readLedgerFile(stateFile) as { ledger: { fenceEpoch: number } }).ledger.fenceEpoch;
    await expect(
      acknowledgeRestore({
        reason: 'interrupted',
        manifest,
        stateFile,
        afterStep: (s) => {
          if (s === step) throw new Error('simulated crash');
        },
      }),
    ).rejects.toThrow('simulated crash');

    const mid = readLedgerFile(stateFile);
    expect(mid.kind === 'ok' && mid.ledger.ackInProgress !== undefined && mid.ledger.status === 'OK').toBe(true);
    const refused = await evaluateFence();
    expect(refused.ok, `after a crash at step ${step} the database must still be refused (even when the ack rows lifted the watermark)`).toBe(false);
    if (!refused.ok) expect(refused.reasons.join(' ')).toContain('ACK_INCOMPLETE');
    // (the worker / api would refuse to start; writes would also be refused if something did start)
    resetFenceCache();
    const res = await api().post('/api/v1/auth/signup').send({});
    expect(res.status).toBe(423);

    // different parameters are not silently mixed into the unfinished acknowledgement
    await expect(acknowledgeRestore({ reason: 'interrupted', stateFile })).rejects.toThrow(/ACK_IN_PROGRESS_MISMATCH/);

    const done = await acknowledgeRestore({ reason: 'interrupted', manifest, stateFile });
    expect(done.resumed).toBe(true);
    expect(await prisma.auditLog.count({ where: { action: 'recovery.fence.acknowledged' } })).toBe(1);
    const fin = readLedgerFile(stateFile);
    expect(fin.kind === 'ok' && fin.ledger.fenceEpoch === epoch0 + 1 && fin.ledger.status === 'PENDING_VERIFICATION' && fin.ledger.ackInProgress === undefined).toBe(true);
    expect(await evaluateFence()).toMatchObject({ ok: true, action: 'OK', status: 'PENDING_VERIFICATION' });
    expect((await prisma.integrationTenantLink.findFirstOrThrow({ where: { organizationId: A.organizationId } })).status).toBe('SUSPENDED');

    // the same manifest is stale once the acknowledgement finished (the ledger moved on): a second run is refused, nothing is loosened
    await expect(acknowledgeRestore({ reason: 'again', manifest, stateFile })).rejects.toThrow(/MANIFEST_STALE/);
    expect((await prisma.integrationTenantLink.findFirstOrThrow({ where: { organizationId: A.organizationId } })).status).toBe('SUSPENDED');
  });
});

// ── 7. first boot, ledger problems, modes ───────────────────────────────────
describe('startup rules', () => {
  it('empty database + no ledger: allowed and initialised (trust on first use)', async () => {
    await resetDatabase();
    enforce();
    const v = await evaluateFence();
    expect(v).toMatchObject({ ok: true, mode: 'enforce', action: 'INIT_EMPTY_DB' });
    const r = await runStartupFence('norastock-api', { exit: () => expect.unreachable('must not exit') });
    expect(r.ok).toBe(true);
    const l = readLedgerFile(stateFile);
    expect(l.kind).toBe('ok');
    expect(await prisma.auditLog.count({ where: { action: 'recovery.ledger.initialized' } })).toBe(1);
    expect(await evaluateFence()).toMatchObject({ ok: true, action: 'OK', status: 'OK' });
  });

  it('a database that already holds data + no ledger is refused; `init` once adopts it', async () => {
    enforce();
    const v = await evaluateFence();
    expect(v).toMatchObject({ ok: false, code: 'RECOVERY_LEDGER_MISSING' });
    const lines: string[] = [];
    let code: number | undefined;
    await runStartupFence('norastock-worker', { exit: (c) => void (code = c), log: (l) => lines.push(l) });
    expect(code).toBe(1);
    expect(lines[0]).toContain('[FATAL] norastock-worker refuses to start: RECOVERY_LEDGER_MISSING');
    expect(readLedgerFile(stateFile).kind, 'no ledger is invented for a database with data').toBe('missing');
    await initializeLedger({ stateFile });
    expect(await evaluateFence()).toMatchObject({ ok: true, action: 'OK' });
    await expect(initializeLedger({ stateFile })).rejects.toThrow(/LEDGER_EXISTS/);
    await expect(initializeLedger({ stateFile, force: true })).resolves.toBeDefined();
  });

  it.each([
    ['garbage', 'not json at all'],
    ['empty file', ''],
    ['truncated', '{"v":1,"databaseOid":1,'],
    ['wrong shape', JSON.stringify({ v: 1, status: 'OK' })],
    ['unknown status', JSON.stringify({ v: 1, databaseOid: 1, systemIdentifier: '1', timelineId: 1, watermark: { auditLogCount: 0, auditLogMaxCreatedAt: null }, status: 'MAYBE', assertionNotBefore: null, fenceEpoch: 0, lastAckAt: null, lastHeartbeatAt: new Date().toISOString() })],
  ])('a corrupt ledger (%s) is refused, never re-initialised', async (_n, content) => {
    enforce();
    writeFileSync(stateFile, content);
    expect(await evaluateFence()).toMatchObject({ ok: false, code: 'RECOVERY_LEDGER_UNREADABLE' });
    await resetDatabase(); // even for an EMPTY database: a corrupt ledger must not be silently replaced
    expect(await evaluateFence()).toMatchObject({ ok: false, code: 'RECOVERY_LEDGER_UNREADABLE' });
    expect(readFileSync(stateFile, 'utf8')).toBe(content);
  });

  it('a different database (oid), cluster (system identifier) or timeline is detected', async () => {
    await deploy();
    const l = readLedgerFile(stateFile);
    if (l.kind !== 'ok') throw new Error('ledger');
    for (const [field, patch, expected] of [
      ['oid', { databaseOid: l.ledger.databaseOid + 1 }, 'DATABASE_OID_CHANGED'],
      ['system identifier', { systemIdentifier: '1234567890' }, 'SYSTEM_IDENTIFIER_CHANGED'],
      ['timeline', { timelineId: l.ledger.timelineId + 1 }, 'TIMELINE_CHANGED'],
    ] as const) {
      writeLedgerFile(stateFile, { ...l.ledger, ...patch });
      const v = await evaluateFence();
      expect(v.ok, field).toBe(false);
      if (!v.ok) expect(v.reasons.join(' ')).toContain(expected);
    }
  });

  it('mode off ignores the ledger entirely; mode enforce reads it', async () => {
    writeFileSync(stateFile, 'garbage');
    expect(await evaluateFence({ settings: { mode: 'off' } })).toEqual({ ok: true, mode: 'off' });
    expect((await evaluateFence({ settings: { mode: 'enforce' } })).ok).toBe(false);
    __setFenceSettingsForTests({ mode: 'off', stateFile });
    resetFenceCache();
    const res = await api().post('/api/v1/auth/login').send({ email: 'x@y.test', password: 'whatever-123' });
    expect(res.status, 'off: the write gate is a no-op').not.toBe(423);
    expect((await api().get('/readyz')).body.recovery).toBe('off');
  });

  it('the heartbeat advances the watermark, never moves it backwards and never overwrites a mismatch or an unfinished ack', async () => {
    await deploy();
    const w0 = (readLedgerFile(stateFile) as { ledger: { watermark: { auditLogCount: number } } }).ledger.watermark.auditLogCount;
    await marker();
    expect((await heartbeatOnce()).wrote).toBe(true);
    const w1 = (readLedgerFile(stateFile) as { ledger: { watermark: { auditLogCount: number } } }).ledger.watermark.auditLogCount;
    expect(w1).toBe(w0 + 1);
    // a mismatch (restored database) is reported and the ledger is left untouched
    const backupFile = readFileSync(stateFile, 'utf8');
    const tables = await takeBackup();
    await marker();
    await heartbeatOnce();
    const afterFirst = readFileSync(stateFile, 'utf8');
    await restoreBackup(tables);
    const hb = await heartbeatOnce();
    expect(hb.wrote).toBe(false);
    expect(hb.verdict.ok).toBe(false);
    // F2: the mismatch is recorded fail-closed (status + restoreDetected) but identity, watermark and high-water row are NEVER overwritten by the heartbeat
    const before = JSON.parse(afterFirst) as Record<string, unknown>;
    const after = JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
    expect(after.restoreDetected).toBeDefined();
    expect(after.status).toBe('PENDING_VERIFICATION');
    const strip = (l: Record<string, unknown>) => { const { status: _s, restoreDetected: _r, ...rest } = l; return rest; };
    expect(strip(after)).toEqual(strip(before));
    expect(afterFirst).not.toBe(backupFile);
    // directory holds no leftover temp or lock files
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp') || f.endsWith('.lock'))).toEqual([]);
  });
});

// ── 8. PENDING_VERIFICATION behaviour ───────────────────────────────────────
describe('PENDING_VERIFICATION', () => {
  async function pending() {
    await deploy();
    const backup = await takeBackup();
    await marker();
    await heartbeatOnce();
    const manifest = await exportManifestFromLiveDatabase(); // MANIFEST mode: password sign-in stays available (QUARANTINE refuses it, see the F3 tests)
    await restoreBackup(backup);
    await acknowledgeRestore({ reason: 'pending drill', manifest, stateFile });
  }

  it('refuses mutating requests, keeps reads, health, readiness, login and the assertion exchange open', async () => {
    await pending();
    expect((await api().get('/healthz')).status).toBe(200);
    const ready = await api().get('/readyz');
    expect(ready.status).toBe(200);
    expect(JSON.stringify(ready.body)).not.toMatch(/ledger|\.json|reason/i);
    const signup = await api().post('/api/v1/auth/signup').send({});
    expect(signup.status).toBe(423);
    expect(signup.body.code).toBe('RECOVERY_VERIFICATION_REQUIRED');
    for (const [method, url] of [['post', '/api/v1/inventory/items'], ['put', '/api/v1/inventory/items/x'], ['patch', '/api/v1/auth/me'], ['delete', '/api/v1/inventory/items/x'], ['post', '/api/integration/v1/consume'], ['post', '/api/integration/v1/provision']] as const) {
      const r = await api()[method](url).send({});
      expect(r.status, `${method} ${url}`).toBe(423);
      expect(r.body.code).toBe('RECOVERY_VERIFICATION_REQUIRED');
    }
    // login / refresh / logout are NOT blocked by the gate (they answer on their own merits)
    for (const url of ['/api/v1/auth/login', '/api/v1/auth/refresh', '/api/v1/auth/logout']) expect((await api().post(url).send({})).status, url).not.toBe(423);
    // F5(b): the federated / DELEGATED /token exchange (it creates identities and memberships) is closed; an assertion that is not a SERVICE assertion is treated as one
    expect((await api().post('/api/integration/v1/token').send({})).status).toBe(423);
    expect((await api().get('/api/v1/auth/me')).status).toBe(401); // reads reach authentication
  });

  it('an unreadable ledger at runtime fails closed for writes', async () => {
    await pending();
    writeFileSync(stateFile, 'broken');
    resetFenceCache();
    expect((await api().post('/api/v1/auth/signup').send({})).status).toBe(423);
    expect((await api().get('/readyz')).body.recovery).toBe('ledger_unavailable');
  });

  it('the outbox dispatcher delivers nothing until the restore is verified', async () => {
    await pending();
    const ev = await prisma.outboxEvent.create({ data: { organizationId: A.organizationId, siteId: A.s1, integrationId: integ.id, eventType: 'stock.low', aggregateType: 'item', aggregateId: a1.id, payload: {} } });
    expect(await dispatchOutboxBatch()).toEqual({ claimed: 0, delivered: 0, retried: 0, dead: 0 });
    const row = await prisma.outboxEvent.findUniqueOrThrow({ where: { id: ev.id } });
    expect(row).toMatchObject({ status: 'PENDING', attempts: 0 });
    await markVerified({ stateFile });
    expect((await dispatchOutboxBatch()).claimed).toBe(1);
  });

  it('markVerified refuses while the database does not match the ledger', async () => {
    await deploy();
    const backup = await takeBackup();
    await marker();
    await heartbeatOnce();
    await restoreBackup(backup);
    await expect(markVerified({ stateFile })).rejects.toThrow(/RESTORE_DETECTED/);
  });
});

// ── 9. identity read is available to the runtime role ───────────────────────
describe('database identity', () => {
  it('reads oid, system identifier, timeline and the audit watermark', async () => {
    const s = await readDbState();
    expect(s.databaseOid).toBeGreaterThan(0);
    expect(s.systemIdentifier).toMatch(/^\d+$/);
    expect(s.timelineId).toBeGreaterThanOrEqual(1);
    expect(s.watermark.auditLogCount).toBeGreaterThan(0);
    expect(s.integrationClientCount).toBe(2);
  });
});
