/**
 * Recovery verification gate (`recovery:fence verify`, docs/operations/restore-fence.md section 7) against a REAL PostgreSQL database and REAL
 * issued tokens. "Restore to an older point" is simulated at SQL level exactly as in restoreFence.test.ts (scratch-schema copy + revert); the
 * NoraMedi side is a synthetic PEER REPORT built from real NoraStock API results (movement ids and idempotency keys), never from a mock of the verifier.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { __resetIntegrationRateLimiter } from '../../../src/integration/integrationRoutes.js';
import { encodeCursor } from '../../../src/integration/movementCursor.js';
import { resumeTenantLink, setServiceAccess } from '../../../src/integration/linkLifecycle.js';
import { __setFenceSettingsForTests } from '../../../src/recovery/settings.js';
import { resetFenceCache } from '../../../src/recovery/state.js';
import { evaluateFence, heartbeatOnce, initializeLedger, markVerified, FenceError } from '../../../src/recovery/fence.js';
import { acknowledgeRestore } from '../../../src/recovery/ack.js';
import { buildManifest, loadManifestFile, writeManifestFile, type ManifestFile } from '../../../src/recovery/manifest.js';
import { readLedgerFile, writeLedgerFile } from '../../../src/recovery/ledger.js';
import { PEER_REPORT_KIND, PeerReportError, parsePeerReport, peerReportSha256, type PeerClinic, type PeerOperation, type PeerReportBody, type PeerReportFile } from '../../../src/recovery/peerReport.js';
import { verifyRecovery, type VerifyResult } from '../../../src/recovery/verify.js';
import { createIntegration, createItem, exchangeService, serviceToken, type TestIntegration } from '../integration/helpers.js';

const SCOPES = ['stock.consume', 'stock.commit', 'stock.release', 'stock.reverse', 'stock.read'];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ext = (refId: string = randomUUID()) => ({ source: 'noramedi', refType: 'treatment_procedure', refId, groupRef: 'case-1', serviceRef: 'svc-1' });

let integ: TestIntegration;
let A: { extOrg: string; organizationId: string; s1: string; s2: string };
let a1: { id: string };
let a2: { id: string };
let dir: string;
let stateFile: string;
const BOTH = () => ({ org: A.extOrg, sites: ['s1', 's2'], scopes: SCOPES });

beforeEach(async () => {
  await resetDatabase();
  __resetIntegrationRateLimiter();
  dir = mkdtempSync(path.join(tmpdir(), 'ns-verify-'));
  stateFile = path.join(dir, 'boot-ledger.json');
  __setFenceSettingsForTests({ mode: 'off', stateFile });
  resetFenceCache();
  integ = await createIntegration({ webhookUrl: 'http://127.0.0.1:9/hook', webhookSecret: 'whsec_test' });
  const { provisionTenant } = await import('../integration/helpers.js');
  A = await provisionTenant(integ);
  a1 = await createItem(A.s1, A.organizationId, { currentStock: 100 });
  a2 = await createItem(A.s2, A.organizationId, { currentStock: 100 });
});
afterEach(async () => {
  __setFenceSettingsForTests(null);
  resetFenceCache();
  rmSync(dir, { recursive: true, force: true });
  await prisma.$executeRawUnsafe('DROP SCHEMA IF EXISTS fence_snap CASCADE');
});
afterAll(() => prisma.$disconnect());

// ── "backup" and "restore" at SQL level (same as restoreFence.test.ts) ──────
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
const marker = () => prisma.auditLog.create({ data: { actorType: 'SYSTEM', action: 'test.revocation' } }).then(() => undefined);
function enforce(): void {
  __setFenceSettingsForTests({ mode: 'enforce', stateFile });
  resetFenceCache();
}
async function exportManifestFromLiveDatabase(): Promise<ManifestFile> {
  const m = await buildManifest();
  const file = path.join(dir, `manifest-${randomUUID().slice(0, 6)}.json`);
  writeManifestFile(file, m);
  return loadManifestFile(file, m.sha256);
}

// ── NoraStock API probes ────────────────────────────────────────────────────
type Cons = { status: number; body: { replayed?: boolean; movements?: Array<{ movementId: string; createdAt: string }>; code?: string } };
const consume = async (token: string, siteRef: string, itemId: string, key: string): Promise<Cons> => {
  const r = await api(token).post('/api/integration/v1/consume').send({ siteRef, external: ext(key), idempotencyKey: key, lines: [{ itemId, quantity: 1 }] });
  return { status: r.status, body: r.body };
};
const freshService = async (): Promise<string> => {
  await sleep(1100); // the acknowledgement refuses assertions issued before it (millisecond floor)
  return (await serviceToken(integ, BOTH())).token;
};
const stockOf = async (id: string) => Number((await prisma.inventoryItem.findUniqueOrThrow({ where: { id } })).currentStock);
const ledgerRowsFor = (key: string) => prisma.inventoryTransaction.count({ where: { idempotencyKey: { startsWith: `consume:${key}:` } } });
const verifiedAudits = () => prisma.auditLog.count({ where: { action: 'recovery.fence.verified' } });

// ── peer report builder ─────────────────────────────────────────────────────
const clinicRow = (clinicId: 's1' | 's2' | string, over: Partial<PeerClinic> = {}): PeerClinic => ({
  clinicId,
  organizationId: 'nm-org-1',
  organizationExternalId: A.extOrg,
  norastockOrganizationId: A.organizationId,
  norastockSiteId: clinicId === 's1' ? A.s1 : clinicId === 's2' ? A.s2 : null,
  status: 'active',
  everManaged: true,
  managedSince: '2026-12-01T00:00:00.000Z',
  evidence: null,
  feedCursor: null,
  ...over,
});
const opRow = (over: Partial<PeerOperation> & { idempotencyKey: string }): PeerOperation => ({
  id: over.id ?? `op-${randomUUID().slice(0, 8)}`,
  clinicId: 's1',
  kind: 'consume',
  state: 'done',
  norastockKeys: [over.idempotencyKey],
  movementIds: [],
  reservationGroupId: null,
  updatedAt: '2026-12-05T10:00:00.000Z',
  completedAt: '2026-12-05T10:00:01.000Z',
  ...over,
});
function mkReport(o: { clinics?: PeerClinic[]; operations?: PeerOperation[]; generatedAt?: Date; mutate?: (b: PeerReportBody) => void } = {}): PeerReportFile {
  const ledger = readLedgerFile(stateFile);
  const ackAt = ledger.kind === 'ok' && ledger.ledger.lastAckAt ? Date.parse(ledger.ledger.lastAckAt) : Date.now();
  const body: PeerReportBody = {
    v: 1,
    kind: PEER_REPORT_KIND,
    producer: 'noramedi',
    generatedAt: (o.generatedAt ?? new Date(ackAt + 2000)).toISOString(),
    source: { databaseOid: 1, systemIdentifier: '1', timelineId: 1, migrationsApplied: 1, migrationsUnfinished: 0 },
    window: { terminalOperationDays: 30, operationsTruncated: false },
    clinics: o.clinics ?? [clinicRow('s1'), clinicRow('s2')],
    operations: o.operations ?? [],
  };
  o.mutate?.(body);
  return parsePeerReport(JSON.parse(JSON.stringify({ sha256: peerReportSha256(body), body })));
}
const verify = (peerReport: PeerReportFile, over: Partial<Parameters<typeof verifyRecovery>[0]> = {}): Promise<VerifyResult> =>
  verifyRecovery({ peerReport, reason: 'cross-system drill', stateFile, ...over });
const codes = (r: VerifyResult, severity: 'BLOCKING' | 'INFO') => r.findings.filter((f) => f.severity === severity).map((f) => f.code);
const status = () => {
  const r = readLedgerFile(stateFile);
  return r.kind === 'ok' ? r.ledger.status : r.kind;
};

/** First deployment, optional pre-backup / post-backup activity, then the restore to the backup point and the acknowledgement (with the manifest of the newer state). */
async function restoredWorld(o: { pre?: (tok: string) => Promise<void>; post?: (tok: string) => Promise<void> } = {}): Promise<void> {
  await initializeLedger({ stateFile });
  enforce();
  const tok = (await serviceToken(integ, BOTH())).token;
  await o.pre?.(tok);
  const backup = await takeBackup();
  await o.post?.(tok);
  await marker();
  await heartbeatOnce();
  const manifest = await exportManifestFromLiveDatabase();
  await restoreBackup(backup);
  expect((await evaluateFence()).ok, 'startup refuses the restored database').toBe(false);
  await acknowledgeRestore({ reason: 'cross-system drill', manifest, stateFile });
  expect(status()).toBe('PENDING_VERIFICATION');
}

describe('verify: compatible recovery points (both sides restored together)', () => {
  it('passes, reopens writes, and replays of every original key deduct nothing more', async () => {
    let k1 = '';
    let m1: string[] = [];
    const K1 = `noramedi:s1:procedure:${randomUUID()}:completion`;
    const K2 = `noramedi:s1:procedure:${randomUUID()}:completion`;
    await restoredWorld({
      pre: async (tok) => {
        const r = await consume(tok, 's1', a1.id, K1);
        expect(r.status).toBe(200);
        m1 = r.body.movements!.map((m) => m.movementId);
        const r2 = await consume(tok, 's1', a1.id, K2);
        expect(r2.status).toBe(200);
        k1 = K1;
      },
    });
    expect(k1).toBe(K1);
    const stockAfterRestore = await stockOf(a1.id);
    expect(stockAfterRestore).toBe(98);

    // writes are closed before verification
    const tokPending = await freshService();
    const pendingWrite = await consume(tokPending, 's1', a1.id, K1);
    expect(pendingWrite.status).toBe(423);
    expect((pendingWrite.body as { code?: string }).code).toBe('RECOVERY_VERIFICATION_REQUIRED');

    const done = opRow({ idempotencyKey: K1, movementIds: m1 });
    const pendingKnown = opRow({ idempotencyKey: K2, state: 'pending' }); // peer still thinks K2 is open, NoraStock already holds it
    const pendingNew = opRow({ idempotencyKey: `noramedi:s1:procedure:${randomUUID()}:completion`, state: 'pending' });
    const report = mkReport({ operations: [done, pendingKnown, pendingNew] });

    const dry = await verify(report, { dryRun: true });
    expect(dry.ok).toBe(true);
    expect(dry.verified).toBe(false);
    expect(status()).toBe('PENDING_VERIFICATION');
    expect(await verifiedAudits()).toBe(0);

    const r = await verify(report);
    expect(codes(r, 'BLOCKING')).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.verified).toBe(true);
    expect(codes(r, 'INFO')).toContain('PENDING_IN_PEER_ALREADY_IN_NORASTOCK');
    expect(r.counts).toMatchObject({ doneOperationsChecked: 1, pendingWithKeyInNoraStock: 1, pendingAbsentInNoraStock: 1, doneInPeerMissingInNoraStock: 0 });
    expect(status()).toBe('OK');
    expect(await verifiedAudits()).toBe(1);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'recovery.fence.verified' } });
    const meta = audit.metadata as { evidenceSha256: string; counts: Record<string, number> };
    expect(meta.evidenceSha256).toBe(report.sha256);
    expect(JSON.stringify(meta)).not.toMatch(/whsec_|BEGIN|Bearer/);
    expect((await api().get('/readyz')).body.recovery).toBe('ok');

    // writes reopen; the replay of every ORIGINAL key is a no-op
    const tok = await freshService();
    const rows = await prisma.inventoryTransaction.count();
    const keys = await prisma.idempotencyRecord.count();
    for (const k of [K1, K2]) {
      const rep = await consume(tok, 's1', a1.id, k);
      expect(rep.status).toBe(200);
      expect(rep.body.replayed).toBe(true);
    }
    expect(await stockOf(a1.id)).toBe(stockAfterRestore);
    expect(await prisma.inventoryTransaction.count()).toBe(rows);
    expect(await prisma.idempotencyRecord.count()).toBe(keys);
    // the still-pending operation executes exactly once
    const fresh = pendingNew.idempotencyKey;
    expect((await consume(tok, 's1', a1.id, fresh)).body.replayed).toBe(false);
    expect((await consume(tok, 's1', a1.id, fresh)).body.replayed).toBe(true);
    expect(await ledgerRowsFor(fresh)).toBe(1);
    expect(await stockOf(a1.id)).toBe(stockAfterRestore - 1);
  });
});

describe('verify: NoraStock restored OLDER than the peer (DONE_IN_PEER_MISSING_IN_NORASTOCK)', () => {
  it('blocks with an exact worklist, changes nothing, passes after the peer ops are reset to pending, and the same key then executes exactly once', async () => {
    const K = `noramedi:s1:procedure:${randomUUID()}:completion`;
    let movement = '';
    await restoredWorld({
      post: async (tok) => {
        const r = await consume(tok, 's1', a1.id, K);
        expect(r.status).toBe(200);
        movement = r.body.movements![0]!.movementId;
      },
    });
    expect(await ledgerRowsFor(K)).toBe(0);
    expect(await stockOf(a1.id)).toBe(100);

    const peerDone = opRow({ id: 'op-K', idempotencyKey: K, movementIds: [movement] });
    const blocked = await verify(mkReport({ operations: [peerDone] }));
    expect(blocked.ok).toBe(false);
    expect(blocked.verified).toBe(false);
    expect(codes(blocked, 'BLOCKING')).toContain('DONE_IN_PEER_MISSING_IN_NORASTOCK');
    expect(blocked.worklist).toEqual([{ operationId: 'op-K', clinicId: 's1', kind: 'consume', idempotencyKey: K, missingMovementIds: [movement], missingNoraStockKeys: [] }]);
    // nothing changed: still pending, no audit row, writes still closed
    expect(status()).toBe('PENDING_VERIFICATION');
    expect(await verifiedAudits()).toBe(0);
    const tokPending = await freshService();
    expect((await consume(tokPending, 's1', a1.id, K)).status).toBe(423);

    // operator resets the op to pending on the peer and regenerates the report
    const ok = await verify(mkReport({ operations: [{ ...peerDone, state: 'pending', movementIds: [], completedAt: null }] }));
    expect(ok.ok).toBe(true);
    expect(ok.verified).toBe(true);
    expect(codes(ok, 'INFO')).not.toContain('PENDING_IN_PEER_ALREADY_IN_NORASTOCK');
    const tok = await freshService();
    expect((await consume(tok, 's1', a1.id, K)).body.replayed).toBe(false);
    expect((await consume(tok, 's1', a1.id, K)).body.replayed).toBe(true);
    expect(await ledgerRowsFor(K)).toBe(1);
    expect(await stockOf(a1.id)).toBe(99);
  });

  it('a DONE operation without recorded movements whose idempotency record is absent is blocked by key', async () => {
    await restoredWorld();
    const r = await verify(mkReport({ operations: [opRow({ id: 'op-nokey', idempotencyKey: 'noramedi:s1:never-seen', movementIds: [] })] }));
    expect(codes(r, 'BLOCKING')).toEqual(['DONE_IN_PEER_MISSING_IN_NORASTOCK']);
    expect(r.worklist[0]).toMatchObject({ operationId: 'op-nokey', missingNoraStockKeys: ['noramedi:s1:never-seen'], missingMovementIds: [] });
  });

  it('a movement that exists but belongs to another site does not satisfy the operation', async () => {
    let m2 = '';
    const K = `noramedi:s2:${randomUUID()}`;
    await restoredWorld({
      pre: async (tok) => {
        const r = await consume(tok, 's2', a2.id, K);
        m2 = r.body.movements![0]!.movementId;
      },
    });
    const r = await verify(mkReport({ operations: [opRow({ id: 'op-x', clinicId: 's1', idempotencyKey: K, movementIds: [m2] })] }));
    expect(codes(r, 'BLOCKING')).toContain('DONE_IN_PEER_MISSING_IN_NORASTOCK');
  });
});

describe('verify: link mapping, in both directions', () => {
  it('a peer clinic that NoraStock does not have blocks; a suspended one is only INFO', async () => {
    await restoredWorld();
    const blocked = await verify(mkReport({ clinics: [clinicRow('s1'), clinicRow('s2'), clinicRow('ghost', { norastockSiteId: null })] }));
    expect(codes(blocked, 'BLOCKING')).toEqual(['PEER_CLINIC_NO_NORASTOCK_LINK']);
    const ok = await verify(mkReport({ clinics: [clinicRow('s1'), clinicRow('s2'), clinicRow('ghost', { status: 'suspended', norastockSiteId: null })] }), { dryRun: true });
    expect(ok.ok).toBe(true);
    expect(codes(ok, 'INFO')).toContain('PEER_SUSPENDED_CLINIC_NO_NORASTOCK_LINK');
  });

  it('a NoraStock link the peer does not list blocks while ACTIVE and is INFO once the link is suspended / quarantined', async () => {
    await restoredWorld();
    const onlyS1 = mkReport({ clinics: [clinicRow('s1')] });
    const blocked = await verify(onlyS1, { dryRun: true });
    expect(codes(blocked, 'BLOCKING')).toEqual(['NORASTOCK_LINK_ACTIVE_NO_PEER_CLINIC']);
    expect(blocked.findings.find((f) => f.code === 'NORASTOCK_LINK_ACTIVE_NO_PEER_CLINIC')?.subject).toBe('s2');
    await prisma.integrationTenantLink.updateMany({ where: { organizationId: A.organizationId }, data: { status: 'SUSPENDED' } });
    const ok = await verify(mkReport({ clinics: [clinicRow('s1')] }), { dryRun: true });
    expect(codes(ok, 'BLOCKING')).toEqual([]);
    expect(codes(ok, 'INFO')).toContain('NORASTOCK_LINK_INACTIVE_NO_PEER_CLINIC');
  });

  it('mismatching ids block (another organization / site id)', async () => {
    await restoredWorld();
    const r1 = await verify(mkReport({ clinics: [clinicRow('s1', { organizationExternalId: 'someone-else' }), clinicRow('s2')] }), { dryRun: true });
    expect(codes(r1, 'BLOCKING')).toEqual(['LINK_MAPPING_MISMATCH']);
    const r2 = await verify(mkReport({ clinics: [clinicRow('s1', { norastockSiteId: randomUUID() }), clinicRow('s2')] }), { dryRun: true });
    expect(codes(r2, 'BLOCKING')).toEqual(['LINK_MAPPING_MISMATCH']);
  });

  it('a peer that released the clinic while NoraStock still has it ACTIVE blocks', async () => {
    await restoredWorld();
    const r = await verify(mkReport({ clinics: [clinicRow('s1', { status: 'retired' }), clinicRow('s2')] }), { dryRun: true });
    expect(codes(r, 'BLOCKING')).toEqual(['NORASTOCK_LINK_ACTIVE_PEER_NOT_MANAGED']);
  });

  it('a report from another environment (nothing maps) is refused and nothing is changed', async () => {
    await restoredWorld();
    const foreign = mkReport({ clinics: [clinicRow('x1', { norastockSiteId: null, norastockOrganizationId: null }), clinicRow('x2', { norastockSiteId: null, norastockOrganizationId: null })] });
    const r = await verify(foreign);
    expect(r.ok).toBe(false);
    expect(codes(r, 'BLOCKING')).toEqual(expect.arrayContaining(['PEER_CLINIC_NO_NORASTOCK_LINK', 'NORASTOCK_LINK_ACTIVE_NO_PEER_CLINIC']));
    const empty = await verify(mkReport({ clinics: [] }));
    expect(codes(empty, 'BLOCKING')).toContain('PEER_REPORT_EMPTY_BUT_NORASTOCK_LINKED');
    expect(status()).toBe('PENDING_VERIFICATION');
    expect(await verifiedAudits()).toBe(0);
  });
});

describe('verify: cutover evidence runs', () => {
  const runFor = async (over: Record<string, unknown> = {}) => {
    const link = await prisma.integrationTenantLink.findFirstOrThrow({ where: { organizationId: A.organizationId } });
    return prisma.migrationImportRun.create({
      data: {
        integrationId: integ.id, tenantLinkId: link.id, organizationId: A.organizationId, externalOrganizationId: A.extOrg, manifestSha256: randomUUID().replace(/-/g, '').padEnd(64, '0'),
        formatVersion: 1, exporterVersion: 'test', exportedAt: new Date(), targetSchemaMigration: 'x', reconcileMode: 'pre-live', reconcileChecks: 1,
        clinics: [{ externalSiteId: 's1', siteId: A.s1, tables: {} }], ...over,
      },
    });
  };
  const evidence = (runId: string | null, kind = 'MIGRATED_RECONCILED') => ({ kind, status: 'valid', runId, evidenceClass: 'ORIGINAL_IMPORT' });

  it('a run NoraStock has passes; a missing, revoked, foreign-organization or other-site run blocks', async () => {
    const good = await runFor();
    const revoked = await runFor({ status: 'REVOKED', revokedAt: new Date(), revokedReason: 'DATA_ERROR' });
    const foreignOrg = await runFor({ externalOrganizationId: 'another-org' });
    const otherSite = await runFor({ clinics: [{ externalSiteId: 's2', siteId: A.s2, tables: {} }] });
    await restoredWorld();
    const ok = await verify(mkReport({ clinics: [clinicRow('s1', { evidence: evidence(good.id) }), clinicRow('s2')] }), { dryRun: true });
    expect(ok.ok).toBe(true);
    expect(ok.counts.evidenceRunsChecked).toBe(1);
    for (const [run, code] of [
      [revoked.id, 'EVIDENCE_RUN_REVOKED'],
      [randomUUID(), 'EVIDENCE_RUN_MISSING'],
      [foreignOrg.id, 'EVIDENCE_RUN_ORG_MISMATCH'],
      [otherSite.id, 'EVIDENCE_RUN_SITE_MISMATCH'],
    ] as const) {
      const r = await verify(mkReport({ clinics: [clinicRow('s1', { evidence: evidence(run) }), clinicRow('s2')] }), { dryRun: true });
      expect(codes(r, 'BLOCKING'), code).toEqual([code]);
    }
    // a peer-REVOKED evidence row is not the gate's business; NO_LEGACY_INVENTORY carries no run
    const quiet = await verify(mkReport({ clinics: [clinicRow('s1', { evidence: { ...evidence(randomUUID()), status: 'revoked' } }), clinicRow('s2', { evidence: evidence(null, 'NO_LEGACY_INVENTORY') })] }), { dryRun: true });
    expect(quiet.ok).toBe(true);
  });
});

describe('verify: peer feed cursor', () => {
  it('blocks a cursor AHEAD of the newest NoraStock movement, accepts the newest, flags a vanished movement', async () => {
    let newest!: { movementId: string; createdAt: string };
    await restoredWorld({
      pre: async (tok) => {
        await consume(tok, 's1', a1.id, `k-${randomUUID()}`);
        const r = await consume(tok, 's1', a1.id, `k-${randomUUID()}`);
        newest = r.body.movements![0]!;
      },
    });
    const at = (iso: string, id: string) => ({ cursor: encodeCursor(new Date(iso), id), lastSyncedAt: null, completeness: 'OK' });
    const mk = (c1: ReturnType<typeof at> | null, c2: ReturnType<typeof at> | null = null) => mkReport({ clinics: [clinicRow('s1', { feedCursor: c1 }), clinicRow('s2', { feedCursor: c2 })] });

    expect((await verify(mk(at(newest.createdAt, newest.movementId)), { dryRun: true })).ok).toBe(true);
    const later = new Date(Date.parse(newest.createdAt) + 3_600_000).toISOString();
    const ahead = await verify(mk(at(later, 'zzz')), { dryRun: true });
    expect(codes(ahead, 'BLOCKING')).toEqual(['PEER_CURSOR_AHEAD_OF_NORASTOCK']);
    // same instant, greater id = also ahead
    const sameInstant = await verify(mk(at(newest.createdAt, `${newest.movementId}z`)), { dryRun: true });
    expect(codes(sameInstant, 'BLOCKING')).toEqual(['PEER_CURSOR_AHEAD_OF_NORASTOCK']);
    // a site without any movement while the peer holds a cursor
    const noMovements = await verify(mk(null, at(newest.createdAt, 'ghost-movement')), { dryRun: true });
    expect(codes(noMovements, 'BLOCKING')).toEqual(['PEER_CURSOR_AHEAD_OF_NORASTOCK']);
    const earlier = new Date(Date.parse(newest.createdAt) - 3_600_000).toISOString();
    const vanished = await verify(mk(at(earlier, 'ghost-movement')), { dryRun: true });
    expect(codes(vanished, 'BLOCKING')).toEqual(['PEER_CURSOR_MOVEMENT_MISSING']);
    const garbage = await verify(mk({ cursor: 'not-a-cursor', lastSyncedAt: null, completeness: 'OK' }), { dryRun: true });
    expect(codes(garbage, 'BLOCKING')).toEqual(['PEER_CURSOR_UNDECODABLE']);
  });
});

describe('verify: peer report integrity and freshness', () => {
  it('refuses a tampered, mis-pinned, secret-bearing, unknown-field, stale, future and too old report; nothing changes', async () => {
    await restoredWorld();
    const good = mkReport();
    const raw = JSON.parse(JSON.stringify(good)) as { sha256: string; body: PeerReportBody };

    const tampered = JSON.parse(JSON.stringify(raw)) as typeof raw;
    tampered.body.operations.push(opRow({ idempotencyKey: 'sneaky' }));
    expect(() => parsePeerReport(tampered)).toThrow(/PEER_REPORT_TAMPERED/);
    expect(() => parsePeerReport(raw, 'a'.repeat(64))).toThrow(/PEER_REPORT_DIGEST_MISMATCH/);
    expect(parsePeerReport(raw, good.sha256.toUpperCase()).sha256).toBe(good.sha256);

    const withSecret = JSON.parse(JSON.stringify(raw)) as typeof raw;
    withSecret.body.operations.push(opRow({ idempotencyKey: '-----BEGIN PRIVATE KEY-----abc' }));
    withSecret.sha256 = peerReportSha256(withSecret.body);
    expect(() => parsePeerReport(withSecret)).toThrow(PeerReportError);
    expect(() => parsePeerReport(withSecret)).toThrow(/PEER_REPORT_SECRET_CONTENT/);

    const extra = JSON.parse(JSON.stringify(raw)) as { sha256: string; body: Record<string, unknown> };
    extra.body.webhookSecret = 'x';
    extra.sha256 = peerReportSha256(extra.body);
    expect(() => parsePeerReport(extra)).toThrow(/PEER_REPORT_SHAPE/);
    const wrongVersion = JSON.parse(JSON.stringify(raw)) as { sha256: string; body: Record<string, unknown> };
    wrongVersion.body.v = 2;
    wrongVersion.sha256 = peerReportSha256(wrongVersion.body);
    expect(() => parsePeerReport(wrongVersion)).toThrow(/PEER_REPORT_SHAPE/);

    const ack = Date.parse((readLedgerFile(stateFile) as { ledger: { lastAckAt: string } }).ledger.lastAckAt);
    await expect(verify(mkReport({ generatedAt: new Date(ack - 1000) }))).rejects.toMatchObject({ message: expect.stringContaining('PEER_REPORT_STALE') });
    await expect(verify(mkReport({ generatedAt: new Date(ack) }))).rejects.toMatchObject({ message: expect.stringContaining('PEER_REPORT_STALE') });
    await expect(verify(mkReport({ generatedAt: new Date(Date.now() + 3_600_000) }))).rejects.toMatchObject({ message: expect.stringContaining('PEER_REPORT_FROM_THE_FUTURE') });
    await expect(verify(good, { now: new Date(Date.now() + 48 * 3_600_000) })).rejects.toMatchObject({ message: expect.stringContaining('PEER_REPORT_STALE') });
    await expect(verify(good, { reason: 'x' })).rejects.toMatchObject({ message: expect.stringContaining('REASON_REQUIRED') });
    expect(status()).toBe('PENDING_VERIFICATION');
    expect(await verifiedAudits()).toBe(0);
  });

  it('refuses unless the ledger is PENDING_VERIFICATION, with no unfinished acknowledgement and a matching database', async () => {
    await initializeLedger({ stateFile });
    enforce();
    await expect(verify(mkReport())).rejects.toBeInstanceOf(FenceError); // status OK: nothing to verify
    await expect(verify(mkReport())).rejects.toMatchObject({ message: expect.stringContaining('NOT_PENDING_VERIFICATION') });

  });

  it('refuses while an acknowledgement is unfinished', async () => {
    await restoredWorld();
    const l = readLedgerFile(stateFile);
    if (l.kind !== 'ok') throw new Error('ledger');
    writeLedgerFile(stateFile, { ...l.ledger, ackInProgress: { id: 'ack-unfinished-1', startedAt: new Date().toISOString(), reason: 'x', mode: 'QUARANTINE', manifestSha256: null } });
    resetFenceCache();
    await expect(verify(mkReport())).rejects.toMatchObject({ message: expect.stringContaining('ACK_INCOMPLETE') });
  });
});

describe('verify: NoraStock-side checks', () => {
  it('blocks on migrations not at the bundled head, surviving old sessions and half-claimed outbox rows', async () => {
    await restoredWorld();
    const report = mkReport();
    expect((await verify(report, { dryRun: true })).ok).toBe(true);

    const bogus = mkdtempSync(path.join(tmpdir(), 'ns-mig-'));
    try {
      const { mkdirSync } = await import('node:fs');
      mkdirSync(path.join(bogus, '29990101000000_not_applied'));
      const m = await verify(report, { dryRun: true, migrationsDir: bogus });
      expect(codes(m, 'BLOCKING')).toEqual(['NORASTOCK_MIGRATIONS_NOT_AT_HEAD']);
    } finally {
      rmSync(bogus, { recursive: true, force: true });
    }

    const sess = await freshService(); // a session created after the acknowledgement is fine ...
    expect(sess).toBeTruthy();
    expect((await verify(report, { dryRun: true })).ok).toBe(true);
    const l = readLedgerFile(stateFile);
    if (l.kind !== 'ok') throw new Error('ledger');
    writeLedgerFile(stateFile, { ...l.ledger, assertionNotBefore: new Date(Date.now() + 3_600_000).toISOString() }); // ... one that predates the acknowledgement is not
    const surv = await verify(report, { dryRun: true });
    expect(codes(surv, 'BLOCKING')).toEqual(['SESSIONS_SURVIVED_ACKNOWLEDGEMENT']);
    writeLedgerFile(stateFile, l.ledger);

    await prisma.outboxEvent.create({ data: { organizationId: A.organizationId, eventType: 'stock.test', aggregateType: 'T', aggregateId: 'a', payload: {}, status: 'DISPATCHED' } });
    await prisma.outboxEvent.create({ data: { organizationId: A.organizationId, eventType: 'stock.test', aggregateType: 'T', aggregateId: 'b', payload: {}, status: 'PENDING', attempts: 99 } });
    await prisma.outboxEvent.create({ data: { organizationId: A.organizationId, eventType: 'stock.test', aggregateType: 'T', aggregateId: 'c', payload: {}, status: 'PENDING', nextAttemptAt: new Date(Date.now() + 30 * 3_600_000) } });
    const ob = await verify(report, { dryRun: true });
    expect(codes(ob, 'BLOCKING').sort()).toEqual(['OUTBOX_DISPATCHED_WITHOUT_TIMESTAMP', 'OUTBOX_EXHAUSTED_STILL_PENDING', 'OUTBOX_NEXT_ATTEMPT_IMPLAUSIBLE']);
    expect(status()).toBe('PENDING_VERIFICATION');
  });
});

describe('verify: interruption and idempotence', () => {
  it('an interruption before or after the audit row never reopens writes early; the re-run completes with exactly one audit row', async () => {
    await restoredWorld();
    const report = mkReport();
    const tok = await freshService();
    const K = `noramedi:s1:${randomUUID()}`;

    await expect(verify(report, { afterStep: (s) => { if (s === 'checked') throw new Error('crash after checks'); } })).rejects.toThrow('crash after checks');
    expect(status()).toBe('PENDING_VERIFICATION');
    expect(await verifiedAudits()).toBe(0);
    expect((await consume(tok, 's1', a1.id, K)).status).toBe(423);

    await expect(verify(report, { afterStep: (s) => { if (s === 'audited') throw new Error('crash after audit'); } })).rejects.toThrow('crash after audit');
    expect(status(), 'the audit row alone does not reopen writes').toBe('PENDING_VERIFICATION');
    expect(await verifiedAudits()).toBe(1);
    expect((await consume(tok, 's1', a1.id, K)).status).toBe(423);

    const done = await verify(report);
    expect(done.verified).toBe(true);
    expect(status()).toBe('OK');
    expect(await verifiedAudits(), 'the resumed run does not write a second row').toBe(1);
    expect((await consume(tok, 's1', a1.id, K)).status).toBe(200);

    // a re-run after completion is refused, not repeated
    await expect(verify(report)).rejects.toMatchObject({ message: expect.stringContaining('NOT_PENDING_VERIFICATION') });
    expect(await verifiedAudits()).toBe(1);
  });

  it('a newer acknowledgement between the checks and the switch is refused (fence epoch changed)', async () => {
    await restoredWorld();
    const l = readLedgerFile(stateFile);
    if (l.kind !== 'ok') throw new Error('ledger');
    await expect(markVerified({ stateFile, audit: false, expectFenceEpoch: l.ledger.fenceEpoch + 1 })).rejects.toMatchObject({ message: expect.stringContaining('FENCE_EPOCH_CHANGED') });
    expect(status()).toBe('PENDING_VERIFICATION');
  });

  it('after a QUARANTINE acknowledgement verification passes but the quarantined links stay suspended until an owner resumes them', async () => {
    await initializeLedger({ stateFile });
    enforce();
    await marker();
    await acknowledgeRestore({ reason: 'no manifest available', stateFile }); // QUARANTINE
    const report = mkReport();
    const r = await verify(report);
    expect(r.verified).toBe(true);
    expect(codes(r, 'INFO')).toContain('NORASTOCK_LINK_SUSPENDED_PEER_ACTIVE');
    const link = await prisma.integrationTenantLink.findFirstOrThrow({ where: { organizationId: A.organizationId } });
    expect(link.status).toBe('SUSPENDED');
    expect((await exchangeService(integ, BOTH())).status, 'federation / service access stays cut').not.toBe(200);
    await resumeTenantLink(A.organizationId, integ.id, { actorType: 'SYSTEM' });
    await setServiceAccess(A.organizationId, integ.id, true, { actorType: 'SYSTEM' });
    await sleep(1100);
    expect((await exchangeService(integ, BOTH())).status).toBe(200);
  });
});
