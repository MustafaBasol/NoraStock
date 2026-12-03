/**
 * NORASTOCK-011 SPEC-011-REBASELINE §2.4: the verified re-baseline against a REAL database. The organization is imported by the REAL importer
 * (which writes the A1 AuditLog row), its MigrationImportRun is removed (the "pre-attestation" state) and a historical baseline bundle is
 * derived from the same synthetic data. Every case asserts that NO business table was written (pg_stat_user_tables deltas + a byte fingerprint
 * of every row of every table except MigrationRebaselineRun / AuditLog).
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runImport } from '../../../scripts/migration/lib/importer.js';
import { runRebaseline, type RebaselineResult } from '../../../scripts/migration/lib/rebaseline.js';
import { revokeImportRun, revokeRebaselineRun } from '../../../scripts/migration/lib/importRun.js';
import { newClient } from '../../../scripts/migration/lib/pgutil.js';
import { API_ROOT, ISSUER, TARGET_URL, assertDisposable, connect, provisionTarget, resetTarget, runTsx, type Provisioned } from './support.js';
import { buildSyntheticBundle, type SyntheticBundle } from './syntheticBundle.js';

const ORG = 'nm-org-rb';
const CLINICS = [{ id: 'clinic-a', name: 'A' }, { id: 'clinic-b', name: 'B' }];
const CLI = path.join(API_ROOT, 'scripts/migration/rebaseline.ts');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tgt = async <T = Record<string, any>>(sql: string, params: unknown[] = []): Promise<T[]> => { // eslint-disable-line @typescript-eslint/no-explicit-any
  const c = await connect(TARGET_URL);
  try { return (await c.query(sql, params)).rows as T[]; } finally { await c.end(); }
};

let prov: Provisioned;
let imported: SyntheticBundle;
const toClean: Array<() => void> = [];
let userId: string;
afterAll(() => toClean.forEach((f) => f()));

/** Derives the historical baseline bundle (manifest.baseline added) from an existing bundle dir. */
function baselineOf(b: SyntheticBundle, over: { asOf?: string; baseline?: unknown } = {}): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ns-rb-bundle-'));
  const dir = path.join(root, 'bundle');
  mkdirSync(dir);
  for (const f of readdirSync(b.dir)) copyFileSync(path.join(b.dir, f), path.join(dir, f));
  const m = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  m.baseline = over.baseline === undefined ? { asOf: over.asOf ?? '2026-12-01T09:00:00.000Z', sourceKind: 'HISTORICAL_BACKUP', sourceEvidenceSha256: 'e'.repeat(64) } : over.baseline;
  if (m.baseline === null) delete m.baseline;
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2) + '\n');
  toClean.push(() => rmSync(root, { recursive: true, force: true }));
  return dir;
}

async function setup(opts: { keepRun?: boolean; skipImport?: boolean } = {}): Promise<void> {
  assertDisposable(TARGET_URL, 'DATABASE_URL (target)');
  await resetTarget();
  prov = await provisionTarget({ externalOrganizationId: ORG, clinics: CLINICS });
  imported = buildSyntheticBundle({ organizationId: ORG, clinicIds: CLINICS.map((c) => c.id) });
  toClean.push(imported.cleanup);
  if (!opts.skipImport) {
    const r = await runImport({ bundleDir: imported.dir, databaseUrl: TARGET_URL, issuer: ISSUER, apply: true });
    if (!r.ok || !r.committed) throw new Error('import failed');
    if (!opts.keepRun) await tgt('DELETE FROM "MigrationImportRun"');
  }
  userId = randomUUID();
  await tgt(`INSERT INTO "User" (id, email, name, "updatedAt") VALUES ($1, $2, 'U', now())`, [userId, `u-${userId}@test.norastock.invalid`]);
  await tgt(`INSERT INTO "Membership" (id, "organizationId", "userId", role, "allSites", "updatedAt") VALUES ($1,$2,$3,'OWNER',true,now())`, [randomUUID(), prov.organizationId, userId]);
  await sleep(1300);
}

const siteA = (): string => prov.siteIdByClinic['clinic-a']!;
const itemA = (i = 0): string => imported.ids['clinic-a']!.InventoryItem![i]!;

/** Audited native stock-out (the manual_stock_movement path) of `qty`; `ledgerQty` is what the item actually loses (default qty). */
async function nativeStockOut(itemId: string, qty: number, ledgerQty = qty): Promise<string> {
  const txId = randomUUID();
  await tgt(`INSERT INTO "InventoryTransaction" (id, "siteId", "itemId", type, quantity, "performedById") VALUES ($1,$2,$3,'out',$4,$5)`, [txId, siteA(), itemId, qty, userId]);
  await tgt(`UPDATE "InventoryItem" SET "currentStock" = "currentStock" - $2, "updatedAt" = now() WHERE id = $1`, [itemId, ledgerQty]);
  await tgt(
    `INSERT INTO "AuditLog" (id, "organizationId", "siteId", "actorUserId", action, "entityType", "entityId", metadata) VALUES ($1,$2,$3,$4,'inventory_manual_stock_movement','InventoryTransaction',$5,$6::jsonb)`,
    [randomUUID(), prov.organizationId, siteA(), userId, txId, JSON.stringify({ movementType: 'out', transactionId: txId, quantity: qty })],
  );
  return txId;
}

const BUSINESS_EXCLUDED = new Set(['_prisma_migrations', 'MigrationRebaselineRun', 'AuditLog']);
async function fingerprintAll(): Promise<string> {
  const c = await connect(TARGET_URL);
  try {
    const tables = (await c.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`)).rows.map((r) => r.tablename as string).filter((t) => !BUSINESS_EXCLUDED.has(t));
    const h = createHash('sha256');
    for (const t of tables) {
      h.update(`${t}\n`);
      for (const r of (await c.query(`SELECT to_jsonb(x)::text AS j FROM "${t}" x ORDER BY 1`)).rows) h.update(`${r.j}\n`);
    }
    return h.digest('hex');
  } finally { await c.end(); }
}
async function businessWrites(): Promise<Record<string, number>> {
  const rows = await tgt(`SELECT relname, n_tup_ins + n_tup_upd + n_tup_del AS n FROM pg_stat_user_tables WHERE schemaname = 'public'`);
  return Object.fromEntries(rows.filter((r) => !BUSINESS_EXCLUDED.has(r.relname)).map((r) => [r.relname, Number(r.n)]));
}

/** Runs the tool and proves it wrote nothing to any business table (stat deltas + byte fingerprint). */
async function run(dir: string, over: { apply?: boolean; reason?: string; hooks?: Parameters<typeof runRebaseline>[0]['hooks'] } = {}): Promise<RebaselineResult> {
  const fp = await fingerprintAll();
  const stats = await businessWrites();
  const res = await runRebaseline({ bundleDir: dir, databaseUrl: TARGET_URL, issuer: ISSUER, reason: over.reason ?? 'PRE_ATTESTATION_IMPORT', operatorRef: 'op.test:1', apply: over.apply ?? false, hooks: over.hooks });
  await sleep(1300);
  if (!over.hooks) {
    expect(await fingerprintAll()).toBe(fp);
    expect(await businessWrites()).toEqual(stats);
  }
  return res;
}
const refused = (r: RebaselineResult, code: string, exit: 1 | 2) => { expect(r.code).toBe(code); expect(r.ok).toBe(false); expect(r.exitCode).toBe(exit); expect(r.runId).toBeNull(); };

beforeEach(() => setup());

describe('success', () => {
  it('historical baseline without activity: dry-run verifies and writes nothing at all; apply records ONE run + ONE audit; idempotent re-run', async () => {
    const dir = baselineOf(imported);
    const auditsBefore = (await tgt('SELECT count(*)::int AS n FROM "AuditLog"'))[0]!.n;
    const dry = await run(dir);
    expect(dry).toMatchObject({ ok: true, code: null, exitCode: 0, recorded: false, runId: null });
    expect(await tgt('SELECT id FROM "MigrationRebaselineRun"')).toHaveLength(0);
    expect((await tgt('SELECT count(*)::int AS n FROM "AuditLog"'))[0]!.n).toBe(auditsBefore);

    const applied = await run(dir, { apply: true });
    expect(applied).toMatchObject({ ok: true, exitCode: 0, recorded: true });
    const runs = await tgt('SELECT * FROM "MigrationRebaselineRun"');
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ id: applied.runId, status: 'COMPLETED', reason: 'PRE_ATTESTATION_IMPORT', operatorRef: 'op.test:1', externalOrganizationId: ORG, organizationId: prov.organizationId, baselineSourceKind: 'HISTORICAL_BACKUP', originalManifestSha256: imported.manifestSha256 });
    expect(runs[0]!.currentFingerprintSha256).toBe(applied.fingerprintSha256);
    const audits = await tgt(`SELECT metadata FROM "AuditLog" WHERE action = 'migration.noramedi.rebaseline_recorded'`);
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits[0]!.metadata)).not.toMatch(/Synthetic|Depo |Clinic /); // counters and hashes only, never row values

    const again = await run(dir, { apply: true });
    expect(again).toMatchObject({ ok: true, recorded: false, runId: applied.runId });
    expect(await tgt('SELECT id FROM "MigrationRebaselineRun"')).toHaveLength(1);
    expect((await tgt(`SELECT count(*)::int AS n FROM "AuditLog" WHERE action = 'migration.noramedi.rebaseline_recorded'`))[0]!.n).toBe(1);
  });

  it('historical baseline plus legitimate audited activity (native stock-out) is verified; the activity is explained, not an error', async () => {
    await nativeStockOut(itemA(0), 3);
    await sleep(1300);
    const r = await run(baselineOf(imported), { apply: true });
    expect(r).toMatchObject({ ok: true, exitCode: 0, recorded: true });
    expect(r.counters!.nativeRows.InventoryTransaction).toBe(1);
    expect(r.counters!.explainedChanges.stock_movement).toBeGreaterThan(0);
  });

  it('a changed state is a NEW verified run (different fingerprint), the earlier run stays', async () => {
    const dir = baselineOf(imported);
    const first = await run(dir, { apply: true });
    await nativeStockOut(itemA(0), 1);
    await sleep(1300);
    const second = await run(dir, { apply: true });
    expect(second.recorded).toBe(true);
    expect(second.runId).not.toBe(first.runId);
    expect(await tgt('SELECT id FROM "MigrationRebaselineRun"')).toHaveLength(2);
  });
});

describe('bundle immutability and the CLI', () => {
  it('the bundle is never modified; --json-out is exclusive-create (wx); exit codes 0 / 1 / 2', async () => {
    const dir = baselineOf(imported);
    const snap = () => readdirSync(dir).sort().map((f) => `${f}:${createHash('sha256').update(readFileSync(path.join(dir, f))).digest('hex')}`).join('|');
    const before = snap();
    const out = path.join(mkdtempSync(path.join(os.tmpdir(), 'ns-rb-out-')), 'report.json');
    const env = { NORASTOCK_IMPORT_DATABASE_URL: TARGET_URL };
    const ok = runTsx(CLI, ['--bundle', dir, '--issuer', ISSUER, '--reason', 'PRE_ATTESTATION_IMPORT', '--operator', 'op.cli', '--dry-run', '--json-out', out], env);
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({ ok: true, code: null, exitCode: 0 });
    expect(JSON.parse(readFileSync(out, 'utf8')).ok).toBe(true);
    const again = runTsx(CLI, ['--bundle', dir, '--issuer', ISSUER, '--reason', 'PRE_ATTESTATION_IMPORT', '--operator', 'op.cli', '--dry-run', '--json-out', out], env);
    expect(again.status).not.toBe(0); // EEXIST: an existing report is never overwritten
    expect(snap()).toBe(before);
    // usage errors -> 1 ; refusal -> 1 ; verification failure -> 2
    expect(runTsx(CLI, ['--bundle', dir, '--issuer', ISSUER, '--reason', 'PRE_ATTESTATION_IMPORT', '--operator', 'op'], env).status).toBe(1); // neither mode
    expect(runTsx(CLI, ['--bundle', dir, '--issuer', ISSUER, '--reason', 'PRE_ATTESTATION_IMPORT', '--operator', 'op', '--apply', '--dry-run'], env).status).toBe(1);
    expect(runTsx(CLI, ['--bundle', dir, '--issuer', ISSUER, '--reason', 'WHATEVER', '--operator', 'op', '--dry-run'], env).status).toBe(1);
    expect(runTsx(CLI, ['--bundle', dir, '--issuer', ISSUER, '--reason', 'PRE_ATTESTATION_IMPORT', '--operator', 'two words', '--dry-run'], env).status).toBe(1);
    expect(runTsx(CLI, ['--bundle', imported.dir, '--issuer', ISSUER, '--reason', 'PRE_ATTESTATION_IMPORT', '--operator', 'op', '--dry-run'], env).status).toBe(1); // BUNDLE_NOT_BASELINE
    await tgt(`UPDATE "InventoryItem" SET "currentStock" = "currentStock" + 1 WHERE id = $1`, [itemA(0)]);
    const bad = runTsx(CLI, ['--bundle', dir, '--issuer', ISSUER, '--reason', 'PRE_ATTESTATION_IMPORT', '--operator', 'op', '--dry-run'], env);
    expect(bad.status).toBe(2);
    expect(JSON.parse(bad.stdout).code).toBe('REBASELINE_UNEXPLAINED_CHANGE');
  });
});

describe('refusals (each proves zero business-table writes)', () => {
  it('NO_ORIGINAL_IMPORT: no A1 import audit', async () => {
    await setup({ skipImport: true });
    refused(await run(baselineOf(imported)), 'REBASELINE_NO_ORIGINAL_IMPORT', 1);
  });
  it('BUNDLE_NOT_BASELINE: an ordinary (non-baseline) bundle, and a baseline with a wrong sourceKind', async () => {
    refused(await run(imported.dir), 'REBASELINE_BUNDLE_NOT_BASELINE', 1);
    refused(await run(baselineOf(imported, { baseline: { asOf: '2026-12-01T09:00:00.000Z', sourceKind: 'LIVE', sourceEvidenceSha256: 'e'.repeat(64) } })), 'REBASELINE_BUNDLE_NOT_BASELINE', 1);
  });
  it('BASELINE_AFTER_IMPORT: asOf later than the original import', async () => {
    refused(await run(baselineOf(imported, { asOf: '2099-01-01T00:00:00.000Z' })), 'REBASELINE_BASELINE_AFTER_IMPORT', 1);
  });
  it('BASELINE_COUNT_MISMATCH: the baseline row counts differ from what the original import inserted', async () => {
    const b = buildSyntheticBundle({ organizationId: ORG, clinicIds: ['clinic-a', 'clinic-b'], itemsPerClinic: 3 });
    toClean.push(b.cleanup);
    refused(await run(baselineOf(b)), 'REBASELINE_BASELINE_COUNT_MISMATCH', 2);
  });
  it('BASELINE_DIGEST_MISMATCH: same counts, different ids (rows missing AND extra)', async () => {
    const b = buildSyntheticBundle({ organizationId: ORG, clinicIds: ['clinic-a', 'clinic-b'], tag: 'other001' });
    toClean.push(b.cleanup);
    refused(await run(baselineOf(b)), 'REBASELINE_BASELINE_DIGEST_MISMATCH', 2);
  });
  it('MISSING_LEGACY_ROW: an imported row is gone from NoraStock', async () => {
    await tgt(`DELETE FROM "InventoryItem" WHERE id = $1`, [itemA(1)]);
    await sleep(1300);
    const r = await run(baselineOf(imported));
    refused(r, 'REBASELINE_MISSING_LEGACY_ROW', 2);
    expect(r.detail).toMatchObject({ entity: 'InventoryItem', id: itemA(1) });
  });
  it('IMMUTABLE_CHANGED: an immutable column of an imported row differs', async () => {
    await tgt(`UPDATE "InventoryLocation" SET "createdAt" = '2026-11-30T00:00:00.000Z' WHERE id = $1`, [imported.ids['clinic-a']!.InventoryLocation![0]]);
    await sleep(1300);
    const r = await run(baselineOf(imported));
    refused(r, 'REBASELINE_IMMUTABLE_CHANGED', 2);
    expect(r.detail).toMatchObject({ entity: 'InventoryLocation', field: 'createdAt' });
  });
  it('UNEXPLAINED_CHANGE: direct SQL quantity update with no audited write path', async () => {
    await tgt(`UPDATE "InventoryItem" SET "currentStock" = "currentStock" + 5, "updatedAt" = now() WHERE id = $1`, [itemA(0)]);
    await sleep(1300);
    const r = await run(baselineOf(imported));
    refused(r, 'REBASELINE_UNEXPLAINED_CHANGE', 2);
    expect(r.detail).toMatchObject({ entity: 'InventoryItem', id: itemA(0), field: 'currentStock' });
  });
  it('UNAUTHORIZED_ROW: an extra row with an OLD createdAt (looks imported, was not in the baseline)', async () => {
    await tgt(`INSERT INTO "InventoryItem" (id, "siteId", "organizationId", name, "createdAt", "updatedAt") VALUES ('old-extra-1', $1, $2, 'Old', '2026-12-01T09:30:00.000Z', now())`, [siteA(), prov.organizationId]);
    await sleep(1300);
    refused(await run(baselineOf(imported)), 'REBASELINE_UNAUTHORIZED_ROW', 2);
  });
  it('UNEXPLAINED_EXTRA: a native row without any audit', async () => {
    await tgt(`INSERT INTO "InventoryItem" (id, "siteId", "organizationId", name, "updatedAt") VALUES ('native-noaudit', $1, $2, 'Native', now())`, [siteA(), prov.organizationId]);
    await sleep(1300);
    const r = await run(baselineOf(imported));
    refused(r, 'REBASELINE_UNEXPLAINED_EXTRA', 2);
    expect(r.detail).toMatchObject({ id: 'native-noaudit' });
  });
  it('LEDGER_MISMATCH: audited movement of 3 but the item lost 2', async () => {
    await nativeStockOut(itemA(0), 3, 2);
    await sleep(1300);
    const r = await run(baselineOf(imported));
    refused(r, 'REBASELINE_LEDGER_MISMATCH', 2);
    expect(r.detail).toMatchObject({ entity: 'InventoryItem', field: 'currentStock' });
  });
  it('LEDGER_MISMATCH: wrong financial value (invoice total differs from the audited total)', async () => {
    const inv = randomUUID();
    const sup = imported.ids['clinic-a']!.Supplier![0]!;
    await tgt(`INSERT INTO "PurchaseInvoice" (id, "siteId", "supplierId", "invoiceNo", "invoiceDate", total, "createdById", "updatedAt") VALUES ($1,$2,$3,'F-1', now(), 90, $4, now())`, [inv, siteA(), sup, userId]);
    await tgt(`INSERT INTO "AuditLog" (id, "organizationId", "siteId", "actorUserId", action, "entityType", "entityId", metadata) VALUES ($1,$2,$3,$4,'purchase_invoice.create','PurchaseInvoice',$5,$6::jsonb)`, [randomUUID(), prov.organizationId, siteA(), userId, inv, JSON.stringify({ total: 100 })]);
    await sleep(1300);
    const r = await run(baselineOf(imported));
    refused(r, 'REBASELINE_LEDGER_MISMATCH', 2);
    expect(r.detail).toMatchObject({ entity: 'PurchaseInvoice', field: 'total' });
  });
  it('UNAUDITED_WRITE_PATH:excel_import fails closed: a native item of a site with an Excel-import summary audit cannot be told from a SQL insert', async () => {
    await tgt(`INSERT INTO "InventoryItem" (id, "siteId", "organizationId", name, "updatedAt") VALUES ('xl-item', $1, $2, 'Xl', now())`, [siteA(), prov.organizationId]);
    await tgt(`INSERT INTO "AuditLog" (id, "organizationId", "siteId", action, "entityType", "entityId", metadata) VALUES ($1,$2,$3,'inventory_import','Site',$3,'{"created":1}'::jsonb)`, [randomUUID(), prov.organizationId, siteA()]);
    await sleep(1300);
    refused(await run(baselineOf(imported)), 'REBASELINE_UNAUDITED_WRITE_PATH:excel_import', 2);
  });
  it('cross-tenant bundle: a bundle of another organization is refused (target not ready)', async () => {
    const other = buildSyntheticBundle({ organizationId: 'someone-else', clinicIds: ['clinic-a', 'clinic-b'] });
    toClean.push(other.cleanup);
    refused(await run(baselineOf(other)), 'REBASELINE_TARGET_NOT_READY', 1);
  });
  it('NOT_NEEDED: the organization already has a valid import run', async () => {
    await setup({ keepRun: true });
    refused(await run(baselineOf(imported)), 'REBASELINE_NOT_NEEDED', 1);
  });
  it('REASON_NOT_ALLOWED after a revoked import run unless the reason is RUN_RECORD_MISSING / ORIGINAL_BUNDLE_LOST; then allowed', async () => {
    await setup({ keepRun: true });
    const id = (await tgt('SELECT id FROM "MigrationImportRun"'))[0]!.id as string;
    const c = newClient(TARGET_URL, 'test-revoke');
    await c.connect();
    try { await revokeImportRun(c, id, 'DATA_ERROR'); } finally { await c.end(); }
    await sleep(1300);
    const dir = baselineOf(imported);
    refused(await run(dir, { reason: 'PRE_ATTESTATION_IMPORT' }), 'REBASELINE_REASON_NOT_ALLOWED', 1);
    expect((await run(dir, { reason: 'RUN_RECORD_MISSING' })).ok).toBe(true);
  });
  it('CONCURRENT_MUTATION: the state changes between verification and apply -> nothing recorded', async () => {
    const dir = baselineOf(imported);
    const r = await run(dir, { apply: true, hooks: { afterVerify: async () => { await nativeStockOut(itemA(0), 1); } } });
    refused(r, 'REBASELINE_CONCURRENT_MUTATION', 2);
    expect(await tgt('SELECT id FROM "MigrationRebaselineRun"')).toHaveLength(0);
    expect((await tgt(`SELECT count(*)::int AS n FROM "AuditLog" WHERE action = 'migration.noramedi.rebaseline_recorded'`))[0]!.n).toBe(0);
  });
});

describe('ledger replay (append-only ledger rows of unaudited paths: verified by replay, not by audit)', () => {
  const T0 = (): number => Date.now() + 5_000;
  const ts = (base: number, n: number): string => new Date(base + n * 50).toISOString();
  const insEvent = (o: { rec: string; type: string; from: string | null; to: string; qty: number; reason?: string | null; at: string; actor?: string; toCust?: string | null; fromCust?: string | null }) =>
    tgt(
      `INSERT INTO "InventoryCustodyEvent" (id, "siteId", "custodyRecordId", "itemId", type, "fromLocation", "toLocation", quantity, reason, "fromCustodianUserId", "toCustodianUserId", "actorUserId", "createdAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [randomUUID(), siteA(), o.rec, itemA(0), o.type, o.from, o.to, o.qty, o.reason ?? null, o.fromCust ?? null, o.toCust ?? null, o.actor ?? userId, o.at],
    );
  /** transfer (WAREHOUSE->STAFF), partial split (1 to PRACTITIONER), return (STAFF->WAREHOUSE) and consume - all WITHOUT override and without any audit row. */
  async function custodyScenario(o: { actor?: string; r1Location?: string } = {}): Promise<{ r1: string; r2: string }> {
    const base = T0();
    const r1 = randomUUID();
    const r2 = randomUUID();
    const rec = (id: string, qr: string, loc: string, qty: number, active: boolean, last: string) =>
      tgt(`INSERT INTO "InventoryCustodyRecord" (id, "siteId", "itemId", "qrCode", location, quantity, "isActive", "lastEventAt", "createdAt", "updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$8)`, [id, siteA(), itemA(0), qr, loc, qty, active, last]);
    await rec(r1, `qr-${r1}`, o.r1Location ?? 'WAREHOUSE', 3, true, ts(base, 4));
    await rec(r2, `qr-${r2}`, 'CONSUMED', 1, false, ts(base, 5));
    const A = o.actor;
    await insEvent({ rec: r1, type: 'RECEIVE', from: null, to: 'WAREHOUSE', qty: 4, at: ts(base, 0), actor: A });
    await insEvent({ rec: r1, type: 'TRANSFER', from: 'WAREHOUSE', to: 'STAFF', qty: 4, at: ts(base, 1), toCust: userId, actor: A });
    await insEvent({ rec: r1, type: 'TRANSFER', from: 'STAFF', to: 'STAFF', qty: 1, reason: `SPLIT_SOURCE:${r2}`, at: ts(base, 2), toCust: userId, fromCust: userId, actor: A });
    await insEvent({ rec: r2, type: 'TRANSFER', from: 'STAFF', to: 'PRACTITIONER', qty: 1, reason: `SPLIT_DEST:${r1}`, at: ts(base, 2), actor: A });
    await insEvent({ rec: r1, type: 'RETURN', from: 'STAFF', to: 'WAREHOUSE', qty: 3, at: ts(base, 4), fromCust: userId, actor: A });
    const consumeEv = randomUUID();
    await tgt(`INSERT INTO "InventoryCustodyEvent" (id, "siteId", "custodyRecordId", "itemId", type, "fromLocation", "toLocation", quantity, "actorUserId", "createdAt") VALUES ($1,$2,$3,$4,'CONSUME','PRACTITIONER','CONSUMED',1,$5,$6)`, [consumeEv, siteA(), r2, itemA(0), A ?? userId, ts(base, 5)]);
    await tgt(`INSERT INTO "InventoryTransaction" (id, "siteId", "itemId", type, quantity, "performedById", "referenceType", "referenceId", "createdAt") VALUES ($1,$2,$3,'out',1,$4,'CUSTODY_EVENT',$5,$6)`, [randomUUID(), siteA(), itemA(0), A ?? userId, consumeEv, ts(base, 5)]);
    await tgt(`UPDATE "InventoryItem" SET "currentStock" = "currentStock" - 1, "updatedAt" = now() WHERE id = $1`, [itemA(0)]);
    await sleep(1300);
    return { r1, r2 };
  }

  it('custody transfer, split, return and consume WITHOUT override (no audit row) are verified by replay', async () => {
    await custodyScenario();
    const r = await run(baselineOf(imported), { apply: true });
    expect(r).toMatchObject({ ok: true, exitCode: 0, recorded: true });
    const rows = await tgt('SELECT current FROM "MigrationRebaselineRun"');
    expect(rows[0]!.current.explainedBreakdown.ledgerReplay).toBeGreaterThan(0);
    expect(rows[0]!.current.explainedBreakdown.audit).toBe(0);
    expect(await tgt(`SELECT id FROM "AuditLog" WHERE action LIKE 'inventory_custody%'`)).toHaveLength(0);
  });
  it('a manual stock-in and a native default location (self-heal shape) are accepted; the breakdown is recorded', async () => {
    await tgt(`INSERT INTO "InventoryTransaction" (id, "siteId", "itemId", type, quantity, "performedById") VALUES ($1,$2,$3,'in',4,$4)`, [randomUUID(), siteA(), itemA(0), userId]);
    await tgt(`UPDATE "InventoryItem" SET "currentStock" = "currentStock" + 4, "updatedAt" = now() WHERE id = $1`, [itemA(0)]);
    await tgt(`INSERT INTO "InventoryLocation" (id, "siteId", name, "normalizedName", "isActive", "isDefault", "updatedAt") VALUES ($1,$2,'Main Warehouse','main warehouse',true,true,now())`, [randomUUID(), siteA()]);
    await sleep(1300);
    const r = await run(baselineOf(imported), { apply: true });
    expect(r).toMatchObject({ ok: true, exitCode: 0 });
    const b = (await tgt('SELECT current FROM "MigrationRebaselineRun"'))[0]!.current.explainedBreakdown;
    expect(b.selfHeal).toBe(1);
    expect(b.ledgerReplay).toBeGreaterThanOrEqual(1);
  });
  it('a self-heal lookalike that does not match the exact shape is refused', async () => {
    await tgt(`INSERT INTO "InventoryLocation" (id, "siteId", name, "normalizedName", "isActive", "isDefault", "updatedAt") VALUES ($1,$2,'Main Warehouse 2','main warehouse 2',true,true,now())`, [randomUUID(), siteA()]);
    await sleep(1300);
    refused(await run(baselineOf(imported)), 'REBASELINE_UNEXPLAINED_EXTRA', 2);
  });
  it('a forged ledger row with no valid actor (user without membership) is refused', async () => {
    const outsider = randomUUID();
    await tgt(`INSERT INTO "User" (id, email, name, "updatedAt") VALUES ($1,$2,'X',now())`, [outsider, `x-${outsider}@test.norastock.invalid`]);
    await tgt(`INSERT INTO "InventoryTransaction" (id, "siteId", "itemId", type, quantity, "performedById") VALUES ($1,$2,$3,'in',4,$4)`, [randomUUID(), siteA(), itemA(0), outsider]);
    await tgt(`UPDATE "InventoryItem" SET "currentStock" = "currentStock" + 4, "updatedAt" = now() WHERE id = $1`, [itemA(0)]);
    await sleep(1300);
    refused(await run(baselineOf(imported)), 'REBASELINE_UNEXPLAINED_EXTRA', 2);
  });
  it('a forged custody event / consume row with no valid actor is refused', async () => {
    const outsider = randomUUID();
    await tgt(`INSERT INTO "User" (id, email, name, "updatedAt") VALUES ($1,$2,'X',now())`, [outsider, `x-${outsider}@test.norastock.invalid`]);
    await custodyScenario({ actor: outsider });
    refused(await run(baselineOf(imported)), 'REBASELINE_UNEXPLAINED_EXTRA', 2);
  });
  it('a ledger row whose replay does not reproduce the current custody state is REBASELINE_LEDGER_MISMATCH', async () => {
    const { r1 } = await custodyScenario({ r1Location: 'STAFF' }); // events replay to WAREHOUSE
    const r = await run(baselineOf(imported));
    refused(r, 'REBASELINE_LEDGER_MISMATCH', 2);
    expect(r.detail).toMatchObject({ entity: 'InventoryCustodyRecord' });
    void r1;
  });
  it('a stock-in whose stock increment differs from the ledger row is LEDGER_MISMATCH', async () => {
    await tgt(`INSERT INTO "InventoryTransaction" (id, "siteId", "itemId", type, quantity, "performedById") VALUES ($1,$2,$3,'in',4,$4)`, [randomUUID(), siteA(), itemA(0), userId]);
    await tgt(`UPDATE "InventoryItem" SET "currentStock" = "currentStock" + 9, "updatedAt" = now() WHERE id = $1`, [itemA(0)]);
    await sleep(1300);
    refused(await run(baselineOf(imported)), 'REBASELINE_LEDGER_MISMATCH', 2);
  });
  it('a direct SQL custody record (location set with no event at all) is refused', async () => {
    await tgt(`INSERT INTO "InventoryCustodyRecord" (id, "siteId", "itemId", "qrCode", location, quantity, "updatedAt") VALUES ($1,$2,$3,'qr-sql','STAFF',2,now())`, [randomUUID(), siteA(), itemA(0)]);
    await sleep(1300);
    refused(await run(baselineOf(imported)), 'REBASELINE_UNEXPLAINED_EXTRA', 2);
  });
});

describe('revoke-run --kind rebaseline', () => {
  it('revokes with the closed reasons, audits once, idempotent; unknown reason refused', async () => {
    const r = await run(baselineOf(imported), { apply: true });
    const c = newClient(TARGET_URL, 'test-revoke');
    await c.connect();
    try {
      await expect(revokeRebaselineRun(c, r.runId!, 'nope')).rejects.toThrow(/--reason must be one of/);
      expect((await revokeRebaselineRun(c, r.runId!, 'DATA_ERROR')).changed).toBe(true);
      expect((await revokeRebaselineRun(c, r.runId!, 'SUPERSEDED')).changed).toBe(false);
    } finally { await c.end(); }
    expect((await tgt('SELECT status, "revokedReason" FROM "MigrationRebaselineRun"'))[0]).toMatchObject({ status: 'REVOKED', revokedReason: 'DATA_ERROR' });
    expect((await tgt(`SELECT count(*)::int AS n FROM "AuditLog" WHERE action = 'migration.noramedi.run_revoked' AND "entityId" = $1`, [r.runId]))[0]!.n).toBe(1);
    // the same verified state can no longer be re-recorded as COMPLETED
    const again = await run(baselineOf(imported), { apply: true });
    refused(again, 'REBASELINE_RUN_REVOKED', 1);
    const cli = runTsx(path.join(API_ROOT, 'scripts/migration/revoke-run.ts'), ['--run', r.runId!, '--reason', 'DATA_ERROR', '--kind', 'rebaseline'], { NORASTOCK_IMPORT_DATABASE_URL: TARGET_URL });
    expect(cli.stderr + cli.stdout).toMatch(/already REVOKED/);
    expect(cli.status).toBe(0);
    expect(cli.stdout).toMatch(/already REVOKED/);
  });
});
void existsSync;
