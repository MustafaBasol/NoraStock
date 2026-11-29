/**
 * End-to-end NoraMedi -> NoraStock migration tests (SYNTHETIC data only).
 *
 *   source DB  noramedi_fixture_test  — NoraMedi schema (copy of server/prisma/schema.prisma), seeded by ./seed.ts
 *   target DB  $DATABASE_URL          — NoraStock (norastock_test_i), migrations applied with `prisma migrate deploy`
 *
 * Orchestrates: exporter (CLI, in the NoraMedi repo) -> importer (dry-run, apply) -> reconcile (library + CLI).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runImport } from '../../../scripts/migration/lib/importer.js';
import { runReconcile } from '../../../scripts/migration/lib/reconciler.js';
import { loadBundle } from '../../../scripts/migration/lib/bundle.js';
import { newClient } from '../../../scripts/migration/lib/pgutil.js';
import { syntheticEmail } from '../../../scripts/migration/lib/mapping.js';
import {
  API_ROOT, ISSUER, SOURCE_URL, SUBJECT_KEY, TARGET_URL, assertDisposable, connect, ensureSourceSchema, ensureTrackingTypeCheckAllowsSerialized,
  prerequisitesPresent, provisionTarget, resetSource, resetTarget, runExport, runTsx, targetFootprint, type Provisioned,
} from './support.js';
import { IDS, id, seedNoraMedi } from './seed.js';

const IMPORT_CLI = path.join(API_ROOT, 'scripts/migration/import.ts');
const RECONCILE_CLI = path.join(API_ROOT, 'scripts/migration/reconcile.ts');
const ACK = '--i-understand-this-is-read-only';
const TABLES = ['InventoryUnit', 'InventoryLocation', 'Supplier', 'InventoryItem', 'InventoryBatch', 'PurchaseInvoice', 'PurchaseInvoiceItem', 'InventoryTransaction', 'InventoryCountSession', 'InventoryCountLine', 'InventoryCustodyRecord', 'InventoryCustodyEvent', 'SupplierTransaction'];
const CLINICS = [{ id: IDS.c1, name: 'Site One' }, { id: IDS.c2, name: 'Site Two' }];

describe.skipIf(!prerequisitesPresent())('NoraMedi -> NoraStock migration (synthetic fixtures)', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'ns-migration-test-'));
  let bundleDir = '';
  let manifestSha = '';
  let prov: Provisioned;

  const importOpts = (over: Partial<Parameters<typeof runImport>[0]> = {}) => ({ bundleDir, databaseUrl: TARGET_URL, issuer: ISSUER, apply: false, ...over });
  const cliEnv = { NORASTOCK_IMPORT_DATABASE_URL: TARGET_URL };
  const tgt = async <T = Record<string, any>>(sql: string, params: unknown[] = []): Promise<T[]> => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const c = await connect(TARGET_URL);
    try { return (await c.query(sql, params)).rows as T[]; } finally { await c.end(); }
  };
  const src = async <T = Record<string, any>>(sql: string, params: unknown[] = []): Promise<T[]> => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const c = await connect(SOURCE_URL);
    try { return (await c.query(sql, params)).rows as T[]; } finally { await c.end(); }
  };
  async function freshTarget(opts: Parameters<typeof provisionTarget>[0] = { externalOrganizationId: IDS.org, clinics: CLINICS }): Promise<void> {
    await resetTarget();
    prov = await provisionTarget(opts);
  }
  const reconcileLib = async (mode: 'pre-live' | 'post-live' = 'pre-live', dir = bundleDir) => {
    const bundle = await loadBundle(dir);
    const c = newClient(TARGET_URL, 'migration-test-reconcile');
    await c.connect();
    try {
      await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const r = await runReconcile(c, bundle, { issuer: ISSUER, mode });
      await c.query('ROLLBACK');
      return r;
    } finally { await c.end(); }
  };

  beforeAll(async () => {
    assertDisposable(TARGET_URL, 'DATABASE_URL (target)');
    assertDisposable(SOURCE_URL, 'MIGRATION_TEST_SOURCE_URL');
    await ensureSourceSchema();
    await ensureTrackingTypeCheckAllowsSerialized();
    await resetSource();
    const c = await connect(SOURCE_URL);
    try { await seedNoraMedi(c); } finally { await c.end(); }
    bundleDir = path.join(tmp, 'bundle');
    const r = runExport(['--organization-id', IDS.org, '--out', bundleDir, ACK]);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    manifestSha = JSON.parse(r.stdout).manifestSha256;
  }, 180_000);

  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  // ────────────────────────────── exporter ──────────────────────────────
  describe('exporter', () => {
    it('refuses to run without the read-only acknowledgement flag', () => {
      const r = runExport(['--organization-id', IDS.org, '--out', path.join(tmp, 'x1')]);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/--i-understand-this-is-read-only/);
      expect(existsSync(path.join(tmp, 'x1'))).toBe(false);
    });

    it('refuses to run without NORASTOCK_SUBJECT_REF_KEY or NORAMEDI_EXPORT_DATABASE_URL', () => {
      const noKey = runExport(['--organization-id', IDS.org, '--out', path.join(tmp, 'x2'), ACK], { NORASTOCK_SUBJECT_REF_KEY: '' });
      expect(noKey.status).not.toBe(0);
      expect(noKey.stderr).toMatch(/NORASTOCK_SUBJECT_REF_KEY/);
      const noDsn = runExport(['--organization-id', IDS.org, '--out', path.join(tmp, 'x3'), ACK], { NORAMEDI_EXPORT_DATABASE_URL: '' });
      expect(noDsn.status).not.toBe(0);
      expect(noDsn.stderr).toMatch(/NORAMEDI_EXPORT_DATABASE_URL/);
      expect(existsSync(path.join(tmp, 'x2'))).toBe(false);
    });

    it('refuses an unknown organization and a clinic outside the organization', () => {
      const a = runExport(['--organization-id', id('no-such-org'), '--out', path.join(tmp, 'x4'), ACK]);
      expect(a.status).not.toBe(0);
      expect(a.stderr).toMatch(/not found/);
      const b = runExport(['--organization-id', IDS.org, '--clinic-ids', id('foreign-clinic'), '--out', path.join(tmp, 'x5'), ACK]);
      expect(b.status).not.toBe(0);
      expect(b.stderr).toMatch(/not in organization/);
    });

    it('exports every entity with row counts equal to the source, and sha256 per file', async () => {
      const bundle = await loadBundle(bundleDir, { expectManifestSha256: manifestSha });
      const m = bundle.manifest;
      const counts: Record<string, string> = {
        units: 'InventoryUnit', locations: 'InventoryLocation', suppliers: 'Supplier', items: 'InventoryItem', batches: 'InventoryBatch',
        purchaseInvoices: 'PurchaseInvoice', purchaseInvoiceItems: 'PurchaseInvoiceItem', transactions: 'InventoryTransaction',
        custodyRecords: 'InventoryCustodyRecord', custodyEvents: 'InventoryCustodyEvent', countSessions: 'InventoryCountSession', countLines: 'InventoryCountLine',
        supplierTransactions: 'SupplierTransaction',
      };
      for (const [entity, table] of Object.entries(counts)) {
        const n = (await src(`SELECT count(*)::int AS n FROM "${table}"`))[0]!.n;
        expect(m.rowCounts[entity], entity).toBe(n);
        expect(m.files[entity]!.sha256).toMatch(/^[0-9a-f]{64}$/);
      }
      expect(m.rowCounts.clinics).toBe(2);
      expect(m.rowCounts.recipes).toBe(3);
      expect(m.source.databaseNameSha256).toMatch(/^[0-9a-f]{64}$/);
      // independent SQL aggregates carried by the manifest
      expect(m.reconciliation.perItem[IDS.itemQty]!.currentStock).toBe(88.5);
      expect(m.reconciliation.perItem[IDS.itemLot]!.batchQuantitySum).toBe(35);
      expect(m.reconciliation.perItem[IDS.itemLot]!.custodyQuantityByLocation).toEqual({ WAREHOUSE: 30, STAFF: 5 });
      expect(m.reconciliation.perSite[IDS.c1]!.transactionCount).toBe(10);
    });

    it('exports only referenced users, and only id/name/email', async () => {
      const lines = readFileSync(path.join(bundleDir, 'users.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(lines.map((u) => u.id).sort()).toEqual([IDS.uManager, IDS.uPractitioner, IDS.uWarehouse].sort());
      for (const u of lines) expect(Object.keys(u).sort()).toEqual(['email', 'id', 'name']);
      for (const f of readdirSync(bundleDir)) {
        const text = readFileSync(path.join(bundleDir, f), 'utf8');
        expect(text, f).not.toContain('una.unreferenced@synthetic.test');
        expect(text, f).not.toContain(IDS.uUnreferenced);
        expect(text, f).not.toContain('passwordHash');
      }
    });

    it('never exports a raw patient id; subjectRef is the HMAC pseudonym', () => {
      for (const f of readdirSync(bundleDir)) {
        const text = readFileSync(path.join(bundleDir, f), 'utf8');
        expect(text, f).not.toContain(IDS.patient1);
        expect(text, f).not.toContain(IDS.patient2);
        if (f !== 'manifest.json') expect(text, f).not.toContain('"patientId"');
      }
      const events = readFileSync(path.join(bundleDir, 'custodyEvents.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      const consume = events.find((e) => e.id === IDS.evConsume)!;
      const expected = 'nm1_' + createHmac('sha256', SUBJECT_KEY).update(`${IDS.org}:${IDS.patient1}`).digest('hex').slice(0, 40);
      expect(consume.subjectRef).toBe(expected);
      expect(consume.appointmentId).toBeNull(); // data minimisation: the exporter never reads appointmentId (NoraMedi security review M6)
      expect(events.filter((e) => e.subjectRef).length).toBe(1);
    });

    it('leaves the source database untouched (read-only snapshot)', async () => {
      const snap = async () => (await src(`SELECT md5(string_agg(t::text, '|' ORDER BY id)) AS h FROM "InventoryTransaction" t UNION ALL SELECT md5(string_agg(t::text, '|' ORDER BY id)) FROM "InventoryItem" t UNION ALL SELECT md5(string_agg(t::text, '|' ORDER BY id)) FROM "InventoryCustodyEvent" t`)).map((r) => r.h);
      const before = await snap();
      const r = runExport(['--organization-id', IDS.org, '--out', path.join(tmp, 'again'), ACK]);
      expect(r.status).toBe(0);
      expect(await snap()).toEqual(before);
      // an export of the same snapshot is byte-identical per file (deterministic ordering/serialization)
      const a = JSON.parse(readFileSync(path.join(tmp, 'again/manifest.json'), 'utf8')).files;
      const b = JSON.parse(readFileSync(path.join(bundleDir, 'manifest.json'), 'utf8')).files;
      expect(a).toEqual(b);
    }, 60_000);

    it('free-text notes are never exported; a raw patient id in an exported column aborts the export', async () => {
      const c = await connect(SOURCE_URL);
      try {
        // (1) notes are redacted at source (NoraMedi security review M6): a patient id there never reaches the bundle.
        await c.query(`UPDATE "InventoryTransaction" SET notes = $1 WHERE id = $2`, [`patient ${IDS.patient1} was here`, IDS.txManual]);
        const okOut = path.join(tmp, 'notes-redacted');
        const ok = runExport(['--organization-id', IDS.org, '--out', okOut, ACK]);
        expect(ok.status).toBe(0);
        for (const f of readdirSync(okOut)) expect(readFileSync(path.join(okOut, f), 'utf8')).not.toContain(IDS.patient1);
        // (2) the leak guard still aborts when a raw patient id appears in a column that IS exported.
        await c.query(`UPDATE "InventoryTransaction" SET reason = $1 WHERE id = $2`, [`patient ${IDS.patient1}`, IDS.txManual]);
        const r = runExport(['--organization-id', IDS.org, '--out', path.join(tmp, 'leak'), ACK]);
        expect(r.status).not.toBe(0);
        expect(r.stderr).toMatch(/PATIENT LEAK GUARD/);
        expect(existsSync(path.join(tmp, 'leak/manifest.json'))).toBe(false);
      } finally {
        await c.query(`UPDATE "InventoryTransaction" SET notes = 'extra gloves', reason = 'treatment_use' WHERE id = $1`, [IDS.txManual]);
        await c.end();
      }
    }, 60_000);

    it('--clinic-ids restricts the bundle to those clinics', async () => {
      const out = path.join(tmp, 'subset');
      const r = runExport(['--organization-id', IDS.org, '--clinic-ids', IDS.c2, '--out', out, ACK]);
      expect(r.status).toBe(0);
      const b = await loadBundle(out);
      expect(b.manifest.clinicIds).toEqual([IDS.c2]);
      expect(b.manifest.rowCounts.items).toBe(1);
      expect(b.manifest.rowCounts.transactions).toBe(1);
      expect(b.manifest.rowCounts.custodyEvents).toBe(0);
    }, 60_000);
  });

  // ────────────────────────────── importer refusals ──────────────────────────────
  describe('importer preconditions', () => {
    it('refuses a bundle whose clinic has no IntegrationSiteLink (nothing written)', async () => {
      await freshTarget({ externalOrganizationId: IDS.org, clinics: CLINICS, linkClinics: [IDS.c1] });
      const before = await targetFootprint();
      const r = await runImport(importOpts({ apply: true }));
      expect(r.ok).toBe(false);
      expect(r.committed).toBe(false);
      expect(r.problems.some((p) => p.message.includes(IDS.c2) && /IntegrationSiteLink/.test(p.message))).toBe(true);
      expect(await targetFootprint()).toEqual(before);
    });

    it('refuses when the organization is not linked/provisioned', async () => {
      await freshTarget({ externalOrganizationId: IDS.org, clinics: CLINICS, link: false });
      const r = await runImport(importOpts({ apply: true }));
      expect(r.ok).toBe(false);
      expect(r.problems[0]!.message).toMatch(/IntegrationTenantLink/);
      expect((await targetFootprint()).InventoryItem).toBe(0);
    });

    it('refuses an unknown integration issuer', async () => {
      await freshTarget();
      const r = await runImport(importOpts({ issuer: 'https://unknown.example.test' }));
      expect(r.ok).toBe(false);
      expect(r.problems[0]!.message).toMatch(/issuer/);
    });

    it('refuses a tampered bundle (file checksum) and an extra file; pinned manifest hash is enforced', async () => {
      await freshTarget();
      const bad = path.join(tmp, 'tampered');
      cpSync(bundleDir, bad, { recursive: true });
      const f = path.join(bad, 'items.ndjson');
      writeFileSync(f, readFileSync(f, 'utf8').replace('"currentStock":88.5', '"currentStock":99.5'));
      await expect(runImport(importOpts({ bundleDir: bad, apply: true }))).rejects.toThrow(/Bundle verification failed/);
      await expect(loadBundle(bad)).rejects.toMatchObject({ problems: expect.arrayContaining([expect.stringMatching(/items: sha256 mismatch/)]) });
      expect((await targetFootprint()).InventoryItem).toBe(0);

      const extra = path.join(tmp, 'extra');
      cpSync(bundleDir, extra, { recursive: true });
      appendFileSync(path.join(extra, 'transactions.ndjson'), '{"id":"forged"}\n');
      await expect(loadBundle(extra)).rejects.toThrow(/verification failed/);
      writeFileSync(path.join(extra, 'transactions.ndjson'), readFileSync(path.join(bundleDir, 'transactions.ndjson')));
      writeFileSync(path.join(extra, 'smuggled.ndjson'), '{}\n');
      await expect(loadBundle(extra)).rejects.toMatchObject({ problems: expect.arrayContaining([expect.stringMatching(/unexpected extra file/)]) });

      await expect(loadBundle(bundleDir, { expectManifestSha256: '0'.repeat(64) })).rejects.toThrow(/does not match the expected/);
      const cli = runTsx(IMPORT_CLI, ['--bundle', bad, '--integration-issuer', ISSUER], cliEnv);
      expect(cli.status).toBe(2);
      expect(cli.stderr).toMatch(/bundle refused/);
    });
  });

  // ────────────────────────────── dry-run ──────────────────────────────
  describe('dry-run', () => {
    it('runs the full plan + reconciliation and writes nothing', async () => {
      await freshTarget();
      const before = await targetFootprint();
      const r = await runImport(importOpts());
      expect(r.mode).toBe('dry-run');
      expect(r.committed).toBe(false);
      expect(r.problemsTotal).toBe(0);
      expect(r.ok).toBe(true);
      expect(r.reconcile!.ok).toBe(true);
      expect(r.entities.transactions).toMatchObject({ bundle: 11, inserted: 11, identical: 0, conflicts: 0, failed: 0 });
      expect(r.entities.items!.inserted).toBe(5);
      expect(r.users).toMatchObject({ bundle: 3, created: 3, identitiesCreated: 3, membershipsCreated: 3 });
      expect(await targetFootprint()).toEqual(before);
      expect((await tgt('SELECT count(*)::int AS n FROM "ExternalIdentity"'))[0]!.n).toBe(0);
    });

    it('the CLI defaults to dry-run (exit 0) and --apply demands the typed database name', async () => {
      await freshTarget();
      const dry = runTsx(IMPORT_CLI, ['--bundle', bundleDir, '--integration-issuer', ISSUER], cliEnv);
      expect(dry.status).toBe(0);
      expect(dry.stdout).toMatch(/DRY-RUN \(rolled back, nothing written\)/);
      expect(dry.stdout).toMatch(/RECONCILIATION: CLEAN/);
      expect((await targetFootprint()).InventoryItem).toBe(0);
      const noConfirm = runTsx(IMPORT_CLI, ['--bundle', bundleDir, '--integration-issuer', ISSUER, '--apply'], cliEnv);
      expect(noConfirm.status).toBe(2);
      expect(noConfirm.stderr).toMatch(/--confirm-database/);
      const both = runTsx(IMPORT_CLI, ['--bundle', bundleDir, '--integration-issuer', ISSUER, '--apply', '--dry-run'], cliEnv);
      expect(both.status).toBe(2);
      const remote = runTsx(IMPORT_CLI, ['--bundle', bundleDir, '--integration-issuer', ISSUER], { NORASTOCK_IMPORT_DATABASE_URL: 'postgresql://u:p@db.example.test:5432/norastock' });
      expect(remote.status).toBe(2);
      expect(remote.stderr).toMatch(/--allow-remote-target/);
      expect((await targetFootprint()).InventoryItem).toBe(0);
    });

    it('a failing reconciliation/conflict rolls the apply back as well', async () => {
      await freshTarget();
      // a native row already in a migrated site makes the pre-live reconciliation fail (extra rows) -> nothing is committed
      const c = await connect(TARGET_URL);
      try {
        await c.query(`INSERT INTO "InventoryUnit" (id, "siteId", name, abbreviation, "updatedAt") VALUES ($1,$2,'Native','nat',now())`, [id('native-unit'), prov.siteIdByClinic[IDS.c1]]);
      } finally { await c.end(); }
      const r = await runImport(importOpts({ apply: true }));
      expect(r.ok).toBe(false);
      expect(r.committed).toBe(false);
      expect(r.reconcile!.checks.find((x) => x.id === 'extras.units')!.status).toBe('fail');
      expect((await targetFootprint()).InventoryItem).toBe(0);
    });
  });

  // ────────────────────────────── apply + verification ──────────────────────────────
  describe('apply', () => {
    beforeAll(async () => {
      await freshTarget();
      const r = await runImport(importOpts({ apply: true }));
      expect(r.problems).toEqual([]);
      expect(r.ok).toBe(true);
      expect(r.committed).toBe(true);
    }, 120_000);

    it('preserves every source id 1:1 (movement ids included)', async () => {
      for (const t of TABLES) {
        const s = (await src(`SELECT id FROM "${t}" ORDER BY id`)).map((r) => r.id);
        const d = (await tgt(`SELECT id FROM "${t}" ORDER BY id`)).map((r) => r.id);
        expect(d, t).toEqual(s);
      }
    });

    it('keeps every movement identical in id/type/quantity/createdAt (ms precision) and balances equal', async () => {
      const sql = `SELECT id, type, quantity, to_char("createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS') AS ts, "itemId", "batchId", "locationId", "unitCost", "idempotencyKey", reason FROM "InventoryTransaction" ORDER BY id`;
      expect(await tgt(sql)).toEqual(await src(sql));
      const items = `SELECT id, "currentStock" FROM "InventoryItem" ORDER BY id`;
      expect(await tgt(items)).toEqual(await src(items));
      const batches = `SELECT id, quantity, "receivedQuantity", status, "lotNo", "serialNo" FROM "InventoryBatch" ORDER BY id`;
      expect(await tgt(batches)).toEqual(await src(batches));
      const custody = `SELECT id, quantity, location, "isActive" FROM "InventoryCustodyRecord" ORDER BY id`;
      expect(await tgt(custody)).toEqual(await src(custody));
    });

    it('maps clinicId -> siteId and clinical refs -> external* (externalSource noramedi)', async () => {
      const t = Object.fromEntries((await tgt(`SELECT * FROM "InventoryTransaction"`)).map((r) => [r.id, r]));
      expect(t[IDS.txRecipe]).toMatchObject({ siteId: prov.siteIdByClinic[IDS.c1], externalSource: 'noramedi', externalRefType: 'treatment_procedure', externalRefId: IDS.proc1, externalGroupRef: IDS.case1, externalServiceRef: IDS.service1, referenceType: 'PROCEDURE', referenceId: IDS.proc1, idempotencyKey: 'noramedi:c1:procedure:procedure-1:completion', kitId: null });
      expect(t[IDS.txPackage]).toMatchObject({ externalRefType: 'package_application', externalRefId: IDS.packApp1, externalServiceRef: IDS.package1, referenceType: 'PROCEDURE', referenceId: IDS.proc2 });
      expect(t[IDS.txIn]).toMatchObject({ externalSource: null, externalRefType: null, externalGroupRef: null, externalServiceRef: null });
      expect(t[IDS.txReversal]).toMatchObject({ referenceType: 'TREATMENT_MATERIAL_REVERSAL', referenceId: IDS.txManual });
      expect(t[IDS.c2Tx]!.siteId).toBe(prov.siteIdByClinic[IDS.c2]); // same idempotency key as clinic 1, other site
      expect(t[IDS.txRecipe]!.performedById).toBe(IDS.uPractitioner); // user ids are preserved when created
      const ev = (await tgt(`SELECT * FROM "InventoryCustodyEvent" WHERE id = $1`, [IDS.evConsume]))[0]!;
      expect(ev).toMatchObject({ externalSource: 'noramedi', externalRefType: 'treatment_procedure', externalRefId: IDS.proc1, externalGroupRef: IDS.case1, externalVisitRef: null });
      expect(ev.subjectRef).toMatch(/^nm1_[0-9a-f]{40}$/);
      const session = (await tgt(`SELECT "scopeType" FROM "InventoryCountSession"`))[0]!;
      expect(session.scopeType).toBe('SITE');
      const inv = (await tgt(`SELECT "documentKey", status, "approvedById" FROM "PurchaseInvoice"`))[0]!;
      expect(inv.documentKey).toBeNull();
      expect(inv.status).toBe('approved');
      const line = (await tgt(`SELECT "serialNumbers" FROM "PurchaseInvoiceItem"`))[0]!;
      expect(line.serialNumbers).toEqual(['SN-0001', 'SN-0002', 'SN-0003']);
      const item = (await tgt(`SELECT "organizationId", "maximumStock", "trackingType" FROM "InventoryItem" WHERE id = $1`, [IDS.itemSerial]))[0]!;
      expect(item).toMatchObject({ organizationId: prov.organizationId, maximumStock: null, trackingType: 'SERIALIZED' });
    });

    it('federates users with the synthetic email, VIEWER membership, allSites=false and no SiteAccess', async () => {
      const ids = await tgt(`SELECT e."externalSubject", u.email, u.name, u."passwordHash", m.role, m."allSites", m.status FROM "ExternalIdentity" e JOIN "User" u ON u.id = e."userId" JOIN "Membership" m ON m."userId" = u.id AND m."organizationId" = e."organizationId" ORDER BY e."externalSubject"`);
      expect(ids.map((r) => r.externalSubject).sort()).toEqual([IDS.uManager, IDS.uPractitioner, IDS.uWarehouse].sort());
      for (const r of ids) {
        expect(r.email).toBe(syntheticEmail(ISSUER, r.externalSubject, prov.integrationId));
        expect(r.email).toMatch(/^[0-9a-f]{24}@[0-9a-f]{8}\.federated\.invalid$/);
        expect(r.passwordHash).toBeNull();
        expect(r).toMatchObject({ role: 'VIEWER', allSites: false, status: 'ACTIVE' });
      }
      expect((await tgt('SELECT count(*)::int AS n FROM "SiteAccess"'))[0]!.n).toBe(0);
      // no real email address of a NoraMedi user is persisted anywhere in the target users
      expect((await tgt(`SELECT count(*)::int AS n FROM "User" WHERE email LIKE '%synthetic.test'`))[0]!.n).toBe(0);
      expect((await tgt(`SELECT count(*)::int AS n FROM "AuditLog" WHERE action = 'migration.noramedi.import'`))[0]!.n).toBe(1);
    });

    it('stores no raw patient id in ANY text/json column of the NoraStock database', async () => {
      const c = await connect(TARGET_URL);
      try {
        const cols = (await c.query(`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND data_type IN ('text','character varying','json','jsonb','ARRAY')`)).rows;
        expect(cols.length).toBeGreaterThan(100);
        const needles = [IDS.patient1, IDS.patient2];
        for (const { table_name, column_name } of cols) {
          const n = (await c.query(`SELECT count(*)::int AS n FROM "${table_name}" WHERE EXISTS (SELECT 1 FROM unnest($1::text[]) p WHERE strpos("${column_name}"::text, p) > 0)`, [needles])).rows[0]!.n;
          expect(n, `${table_name}.${column_name}`).toBe(0);
        }
      } finally { await c.end(); }
      for (const f of readdirSync(bundleDir)) expect(readFileSync(path.join(bundleDir, f), 'utf8')).not.toContain(IDS.patient1);
    }, 120_000);

    it('the import records no KVKK free-text ownership marker (INSERT only; NoraMedi keeps overlaying migrated fields)', async () => {
      expect((await tgt('SELECT count(*)::int AS n FROM "FreeTextOwnership"'))[0]!.n).toBe(0);
      // the migrated rows exist and their free text is NULL (the overlay's precondition)
      expect((await tgt('SELECT count(*)::int AS n FROM "InventoryItem"'))[0]!.n).toBeGreaterThan(0);
      expect((await tgt('SELECT count(*)::int AS n FROM "InventoryItem" WHERE notes IS NOT NULL'))[0]!.n).toBe(0);
    });

    it('reconciliation is clean; source anomalies are reported separately and do not fail it', async () => {
      const r = await reconcileLib();
      expect(r.ok).toBe(true);
      expect(r.migrationErrors).toBe(0);
      expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
      for (const name of ['balances.item-currentStock', 'balances.batch-quantity', 'custody.records', 'ledger.transactions', 'ledger.custodyEvents', 'lots.set-equality', 'serials.unique', 'refs.integrity', 'privacy.subjectRef', 'totals.sites', 'bundle.aggregates', 'users.mapping']) {
        expect(r.checks.find((c) => c.id === name)?.status, name).toBe('pass');
      }
      expect(r.sourceAnomaliesTotal).toBe(1);
      expect(r.sourceAnomalies[0]).toMatchObject({ code: 'SOURCE_CUSTODY_EXCEEDS_STOCK', id: `item:${IDS.itemQty2}` });
      expect(r.entities.transactions).toMatchObject({ bundle: 11, present: 11, missing: 0, extra: 0, identical: 11 });
    });

    it('the reconcile CLI exits 0 when clean and writes a JSON report', async () => {
      const out = path.join(tmp, 'reconcile.json');
      const r = runTsx(RECONCILE_CLI, ['--bundle', bundleDir, '--integration-issuer', ISSUER, '--json-out', out], cliEnv);
      expect(r.status).toBe(0);
      expect(r.stdout).toMatch(/RECONCILIATION: CLEAN/);
      expect(r.stdout).toMatch(/SOURCE ANOMALIES/);
      expect(JSON.parse(readFileSync(out, 'utf8'))).toMatchObject({ ok: true, mode: 'pre-live' });
    });

    it('a second apply is a no-op (existing ids skipped, nothing overwritten, no new audit row)', async () => {
      const before = await targetFootprint();
      const r = await runImport(importOpts({ apply: true }));
      expect(r.ok).toBe(true);
      expect(r.committed).toBe(true);
      for (const [name, s] of Object.entries(r.entities)) {
        expect(s.inserted, name).toBe(0);
        expect(s.conflicts, name).toBe(0);
        expect(s.identical, name).toBe(s.bundle);
      }
      expect(r.users).toMatchObject({ created: 0, identitiesCreated: 0, membershipsCreated: 0, existing: 3 });
      expect(await targetFootprint()).toEqual(before);
    });

    it('DB triggers stay enabled: cross-site references fail loudly, ledgers are append-only', async () => {
      const c = await connect(TARGET_URL);
      try {
        await expect(
          c.query(`INSERT INTO "InventoryTransaction" (id, "siteId", "itemId", type, quantity, "performedById") VALUES ($1,$2,$3,'in',1,$4)`, [id('x-site'), prov.siteIdByClinic[IDS.c2], IDS.itemQty, IDS.uManager]),
        ).rejects.toThrow(/NS_CROSS_SITE_REFERENCE/);
        await expect(c.query(`UPDATE "InventoryTransaction" SET quantity = 1 WHERE id = $1`, [IDS.txIn])).rejects.toThrow(/NS_APPEND_ONLY/);
        await expect(c.query(`DELETE FROM "InventoryCustodyEvent" WHERE id = $1`, [IDS.evConsume])).rejects.toThrow(/NS_APPEND_ONLY/);
      } finally { await c.end(); }
    });

    it('detects a deliberately corrupted batch quantity and item stock (CLI exits 1), then recovers', async () => {
      const c = await connect(TARGET_URL);
      try {
        await c.query(`UPDATE "InventoryBatch" SET quantity = quantity + 1 WHERE id = $1`, [IDS.lotA]);
        const r = await reconcileLib();
        expect(r.ok).toBe(false);
        expect(r.checks.find((x) => x.id === 'balances.batch-quantity')).toMatchObject({ status: 'fail', count: 1 });
        expect(r.checks.find((x) => x.id === 'totals.sites')!.status).toBe('fail');
        const cli = runTsx(RECONCILE_CLI, ['--bundle', bundleDir, '--integration-issuer', ISSUER], cliEnv);
        expect(cli.status).toBe(1);
        expect(cli.stdout).toMatch(/MISMATCH/);
        await c.query(`UPDATE "InventoryBatch" SET quantity = quantity - 1 WHERE id = $1`, [IDS.lotA]);

        await c.query(`UPDATE "InventoryItem" SET "currentStock" = "currentStock" + 0.5 WHERE id = $1`, [IDS.itemQty]);
        const r2 = await reconcileLib();
        expect(r2.checks.find((x) => x.id === 'balances.item-currentStock')).toMatchObject({ status: 'fail', count: 1 });
        await c.query(`UPDATE "InventoryItem" SET "currentStock" = "currentStock" - 0.5 WHERE id = $1`, [IDS.itemQty]);

        await c.query(`UPDATE "InventoryCustodyRecord" SET location = 'STAFF', "custodianUserId" = NULL WHERE id = $1`, [IDS.custLotA]);
        const r3 = await reconcileLib();
        expect(r3.checks.find((x) => x.id === 'custody.records')).toMatchObject({ status: 'fail' });
        await c.query(`UPDATE "InventoryCustodyRecord" SET location = 'WAREHOUSE' WHERE id = $1`, [IDS.custLotA]);
      } finally { await c.end(); }
      expect((await reconcileLib()).ok).toBe(true);
    });

    it('detects a missing movement; re-applying repairs it (ledger rows are insert-only)', async () => {
      const c = await connect(TARGET_URL);
      try {
        // the audited purge path is the only way to delete a ledger row
        await c.query('BEGIN');
        await c.query(`SET LOCAL norastock.ledger_purge = 'on'`);
        await c.query(`DELETE FROM "InventoryTransaction" WHERE id = $1`, [IDS.txIn]);
        await c.query('COMMIT');
      } finally { await c.end(); }
      const r = await reconcileLib();
      expect(r.ok).toBe(false);
      expect(r.checks.find((x) => x.id === 'counts.transactions')).toMatchObject({ status: 'fail' });
      expect(r.checks.find((x) => x.id === 'totals.sites')!.status).toBe('fail');
      const repair = await runImport(importOpts({ apply: true }));
      expect(repair.committed).toBe(true);
      expect(repair.entities.transactions).toMatchObject({ inserted: 1, identical: 10, conflicts: 0 });
      expect((await reconcileLib()).ok).toBe(true);
    });

    it('post-live: live writes fail the pre-live comparison but pass --post-live (ledger still verified)', async () => {
      const c = await connect(TARGET_URL);
      try {
        await c.query(`UPDATE "InventoryItem" SET "currentStock" = "currentStock" - 1 WHERE id = $1`, [IDS.itemQty]); // a live consumption
        expect((await reconcileLib('pre-live')).ok).toBe(false);
        const post = await reconcileLib('post-live');
        expect(post.ok).toBe(true);
        expect(post.checks.find((x) => x.id === 'balances.item-currentStock')!.status).toBe('info');
        const cli = runTsx(RECONCILE_CLI, ['--bundle', bundleDir, '--integration-issuer', ISSUER, '--post-live'], cliEnv);
        expect(cli.status).toBe(0);
        // a second import after go-live is still safe: identity fields match, balances are NOT overwritten
        const again = await runImport(importOpts({ apply: true, postLive: true }));
        expect(again.ok).toBe(true);
        expect(Object.values(again.entities).every((s) => s.inserted === 0 && s.conflicts === 0)).toBe(true);
        expect((await tgt(`SELECT "currentStock" FROM "InventoryItem" WHERE id = $1`, [IDS.itemQty]))[0]!.currentStock).toBe(87.5);
        await c.query(`UPDATE "InventoryItem" SET "currentStock" = "currentStock" + 1 WHERE id = $1`, [IDS.itemQty]);
      } finally { await c.end(); }
      expect((await reconcileLib()).ok).toBe(true);
    });

    it('a bundle whose content differs for an existing id is a conflict (reported, never overwritten)', async () => {
      const s = await connect(SOURCE_URL);
      let dir2 = path.join(tmp, 'bundle2');
      try {
        await s.query(`UPDATE "InventoryTransaction" SET quantity = 11 WHERE id = $1`, [IDS.txRecipe]);
        const r = runExport(['--organization-id', IDS.org, '--out', dir2, ACK]);
        expect(r.status).toBe(0);
      } finally {
        await s.query(`UPDATE "InventoryTransaction" SET quantity = 10 WHERE id = $1`, [IDS.txRecipe]);
        await s.end();
      }
      const before = await targetFootprint();
      const res = await runImport(importOpts({ bundleDir: dir2, apply: true }));
      expect(res.ok).toBe(false);
      expect(res.committed).toBe(false);
      expect(res.entities.transactions!.conflicts).toBe(1);
      expect(res.problems.find((p) => p.kind === 'conflict')).toMatchObject({ entity: 'transactions', id: IDS.txRecipe });
      expect(res.problems[0]!.message).toMatch(/quantity/);
      expect((await tgt(`SELECT quantity FROM "InventoryTransaction" WHERE id = $1`, [IDS.txRecipe]))[0]!.quantity).toBe(10);
      expect(await targetFootprint()).toEqual(before);
    }, 60_000);
  });

  // ────────────────────────────── scope / options ──────────────────────────────
  describe('scope and options', () => {
    beforeEach(() => freshTarget({ externalOrganizationId: IDS.org, clinics: CLINICS }));

    it('imports a --clinic-ids subset when only that clinic is linked', async () => {
      const subset = path.join(tmp, 'subset');
      expect(existsSync(subset)).toBe(true);
      await freshTarget({ externalOrganizationId: IDS.org, clinics: CLINICS, linkClinics: [IDS.c2] });
      const r = await runImport(importOpts({ bundleDir: subset, apply: true }));
      expect(r.problems).toEqual([]);
      expect(r.ok).toBe(true);
      expect((await tgt(`SELECT count(*)::int AS n FROM "InventoryItem"`))[0]!.n).toBe(1);
      expect((await tgt(`SELECT count(*)::int AS n FROM "InventoryTransaction" WHERE id = $1`, [IDS.c2Tx]))[0]!.n).toBe(1);
    });

    it('--recipes-as-kits seeds non-optional ON_TREATMENT_COMPLETED recipes as ConsumptionKits (idempotent)', async () => {
      const r = await runImport(importOpts({ apply: true, recipesAsKits: true }));
      expect(r.ok).toBe(true);
      expect(r.kits).toEqual({ created: 2, skipped: 0 });
      const kits = await tgt(`SELECT k."externalKey", l."itemId", l.quantity FROM "ConsumptionKit" k JOIN "ConsumptionKitLine" l ON l."kitId" = k.id ORDER BY k."externalKey"`);
      expect(kits).toEqual([
        { externalKey: IDS.service1, itemId: IDS.itemQty, quantity: 10 },
        { externalKey: `package:${IDS.package1}`, itemId: IDS.itemQty, quantity: 3 },
      ]);
      const again = await runImport(importOpts({ apply: true, recipesAsKits: true }));
      expect(again.kits).toEqual({ created: 0, skipped: 2 });
    });

    it('adopts a pre-existing federated user (ExternalIdentity) instead of creating a second one, and never changes its role', async () => {
      const c = await connect(TARGET_URL);
      const existingUser = id('preexisting-user');
      try {
        await c.query(`INSERT INTO "User" (id, email, name, "updatedAt") VALUES ($1,$2,'Already federated',now())`, [existingUser, syntheticEmail(ISSUER, IDS.uManager, prov.integrationId)]);
        await c.query(`INSERT INTO "ExternalIdentity" (id, "integrationId", "externalSubject", "userId", "organizationId") VALUES ($1,$2,$3,$4,$5)`, [id('ei'), prov.integrationId, IDS.uManager, existingUser, prov.organizationId]);
        await c.query(`INSERT INTO "Membership" (id, "organizationId", "userId", role, "allSites", "updatedAt") VALUES ($1,$2,$3,'OWNER',true,now())`, [id('mem'), prov.organizationId, existingUser]);
      } finally { await c.end(); }
      const r = await runImport(importOpts({ apply: true }));
      expect(r.ok).toBe(true);
      expect(r.users).toMatchObject({ existing: 1, created: 2 });
      expect((await tgt(`SELECT role, "allSites" FROM "Membership" WHERE "userId" = $1`, [existingUser]))[0]).toEqual({ role: 'OWNER', allSites: true });
      // the movement performed by the manager now points at the existing federated user
      expect((await tgt(`SELECT "performedById" FROM "InventoryTransaction" WHERE id = $1`, [IDS.txIn]))[0]!.performedById).toBe(existingUser);
      expect((await reconcileLib()).ok).toBe(true);
    });
  });
});
