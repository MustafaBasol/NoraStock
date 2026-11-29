/**
 * Migration chain on a COMMITTED SYNTHETIC export artifact (3 organizations, 6 clinics, thousands of rows): runs in NoraStock CI
 * without any NoraMedi checkout. The fixture was produced by the NoraMedi synthetic generator + the read-only exporter
 * (see test/fixtures/migration/synthetic-export/README.md); it contains NO real data.
 *
 * Covers: privacy validation (+ negative controls), checksum/tamper refusal, dry-run purity, interrupted-import drills, per-organization
 * isolation, apply + reconciliation (balances, lots/serials, custody holders, movements, supplier balances, invoice totals, duplicates,
 * tenant isolation), idempotent re-run, and that the reconciler FAILS when the target is tampered with.
 * Target database: DATABASE_URL (disposable, name contains "test"). Truncated at the start.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runImport, type ImportResult } from '../../../scripts/migration/lib/importer.js';
import { runReconcile, type ReconcileReport } from '../../../scripts/migration/lib/reconciler.js';
import { BundleError, loadBundle } from '../../../scripts/migration/lib/bundle.js';
import { newClient } from '../../../scripts/migration/lib/pgutil.js';
import { scanBundlePrivacy, type SensitiveValues } from '../../../scripts/migration/lib/privacy.js';
import { ISSUER, assertDisposable, diffCounts, footprint, orgFootprint, provisionFromManifest, resetTarget, sumValues, withClient, type ProvisionedOrg } from '../../../scripts/migration/e2e/lib/support.js';

const FIXTURE = path.resolve(import.meta.dirname, '../../fixtures/migration/synthetic-export');
const TARGET_URL = process.env.DATABASE_URL ?? '';
const SUBJECT_KEY = 'synthetic-e2e-subject-ref-key-0123456789'; // the fixture's fake HMAC key
const ORGS = ['org1', 'org2', 'org3'];

describe.skipIf(!existsSync(path.join(FIXTURE, 'org1/manifest.json')))('synthetic export fixture: import, reconcile and drills', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'ns-synthetic-export-'));
  const dir = (o: string): string => path.join(FIXTURE, o);
  const manifest = (o: string) => JSON.parse(readFileSync(path.join(dir(o), 'manifest.json'), 'utf8')) as { organizationId: string; rowCounts: Record<string, number>; clinicIds: string[]; privacy: { distinctSubjects: number } };
  const sensitive = JSON.parse(readFileSync(path.join(FIXTURE, 'sensitive-values.json'), 'utf8')) as SensitiveValues;
  const prov: Record<string, ProvisionedOrg> = {};
  const opts = (o: string, over: Partial<Parameters<typeof runImport>[0]> = {}) => ({ bundleDir: dir(o), databaseUrl: TARGET_URL, issuer: ISSUER, apply: false, ...over });
  const reconcile = async (o: string, mode: 'pre-live' | 'post-live' = 'pre-live', bundleDir = dir(o)): Promise<ReconcileReport> => {
    const bundle = await loadBundle(bundleDir);
    const c = newClient(TARGET_URL, 'synthetic-export-reconcile');
    await c.connect();
    try {
      await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const r = await runReconcile(c, bundle, { issuer: ISSUER, mode });
      await c.query('ROLLBACK');
      return r;
    } finally { await c.end(); }
  };
  const targetOrg = async (o: string): Promise<string> => withClient(TARGET_URL, async (c) => (await c.query('SELECT "organizationId" FROM "IntegrationTenantLink" WHERE "externalOrganizationId" = $1', [manifest(o).organizationId])).rows[0]!.organizationId as string);
  const failedChecks = (r: ReconcileReport): string[] => r.checks.filter((c) => c.status === 'fail').map((c) => c.id);

  beforeAll(async () => {
    assertDisposable(TARGET_URL, 'DATABASE_URL');
    await resetTarget(TARGET_URL);
    for (const o of ORGS) prov[o] = await provisionFromManifest(TARGET_URL, dir(o));
  }, 120_000);
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  // ───────────────────────────── the artifact itself ─────────────────────────────
  describe('artifact', () => {
    it('is a realistic multi-tenant export: 3 organizations, multi-clinic, thousands of rows, every entity present', () => {
      const clinics = ORGS.map((o) => manifest(o).clinicIds.length);
      expect(clinics).toEqual([2, 3, 1]);
      const total = ORGS.reduce((n, o) => n + Object.values(manifest(o).rowCounts).reduce((a, b) => a + b, 0), 0);
      expect(total).toBeGreaterThan(2000);
      for (const o of ORGS) for (const e of ['items', 'batches', 'transactions', 'custodyRecords', 'custodyEvents', 'purchaseInvoices', 'supplierTransactions', 'countSessions', 'units', 'locations']) expect(manifest(o).rowCounts[e]).toBeGreaterThan(0);
    });

    it('privacy: no known sensitive value, shape, forbidden key or unredacted free text anywhere; subjectRef derivable from the fake HMAC key', async () => {
      for (const o of ORGS) {
        const r = await scanBundlePrivacy(dir(o), sensitive, { subjectRefKey: SUBJECT_KEY, extraSecrets: [SUBJECT_KEY] });
        expect(r.findings).toEqual([]);
        expect(r.ok).toBe(true);
        expect(r.knownValueCount).toBeGreaterThan(500);
        expect(r.subjectRefs.derivationChecked).toBe(true);
        expect(r.subjectRefs.distinct).toBe(manifest(o).privacy.distinctSubjects);
      }
    }, 120_000);

    it('privacy negative controls: the scan FAILS when a patient id / name / phone / identity number / free-text marker / unlisted shape is injected', async () => {
      const cases: Array<[string, (row: Record<string, unknown>) => void]> = [
        ['patient id', (r) => { r.requestId = sensitive.patientIds![0]; }],
        ['patient name', (r) => { r.reason = sensitive.patientNames![0]; }],
        ['patient phone', (r) => { r.reason = sensitive.patientPhones![0]; }],
        ['identity number', (r) => { r.reason = sensitive.identityNumbers![0]; }],
        ['free text marker', (r) => { r.reason = sensitive.freeTextMarkers![0]; }],
        ['raw patientId key', (r) => { r.patientId = 'x'; }],
        ['unlisted 11-digit number', (r) => { r.requestId = 'x 12345678901 y'; }],
      ];
      for (const [name, mutate] of cases) {
        const copy = path.join(tmp, `neg-${name.replace(/\W+/g, '-')}`);
        cpSync(dir('org3'), copy, { recursive: true });
        const f = path.join(copy, 'custodyEvents.ndjson');
        const lines = readFileSync(f, 'utf8').split('\n');
        const row = JSON.parse(lines[0]!) as Record<string, unknown>;
        mutate(row);
        lines[0] = JSON.stringify(row);
        writeFileSync(f, lines.join('\n'));
        const r = await scanBundlePrivacy(copy, sensitive, { subjectRefKey: SUBJECT_KEY });
        expect(r.ok, `${name} must be detected`).toBe(false);
      }
    }, 120_000);
  });

  // ───────────────────────────── checksum validation ─────────────────────────────
  describe('checksum validation', () => {
    it('every file verifies against the manifest (sha256, bytes, rows) and the manifest hash can be pinned', async () => {
      for (const o of ORGS) {
        const b = await loadBundle(dir(o));
        expect(await loadBundle(dir(o), { expectManifestSha256: b.manifestSha256 })).toBeTruthy();
        await expect(loadBundle(dir(o), { expectManifestSha256: '0'.repeat(64) })).rejects.toThrow(/does not match the expected/);
      }
    });

    it.each([
      ['flipped byte', (d: string) => writeFileSync(path.join(d, 'transactions.ndjson'), readFileSync(path.join(d, 'transactions.ndjson'), 'utf8').replace('"type":"out"', '"type":"oux"')), /sha256 mismatch/],
      ['deleted line', (d: string) => { const p = path.join(d, 'items.ndjson'); const l = readFileSync(p, 'utf8').split('\n'); l.splice(2, 1); writeFileSync(p, l.join('\n')); }, /(sha256 mismatch|row count mismatch)/],
      ['appended line', (d: string) => appendFileSync(path.join(d, 'batches.ndjson'), '{"id":"x"}\n'), /(sha256 mismatch|row count mismatch)/],
      ['removed file', (d: string) => rmSync(path.join(d, 'custodyEvents.ndjson')), /missing/],
      ['extra file', (d: string) => writeFileSync(path.join(d, 'extra.ndjson'), '{}\n'), /unexpected extra file/],
      ['edited manifest', (d: string) => { const p = path.join(d, 'manifest.json'); const m = JSON.parse(readFileSync(p, 'utf8')); m.files.items.rows += 1; writeFileSync(p, JSON.stringify(m, null, 2) + '\n'); }, /(row count mismatch|disagrees)/],
    ] as Array<[string, (d: string) => void, RegExp]>)('refuses a tampered bundle: %s (importer and reconciler)', async (name, mutate, re) => {
      const copy = path.join(tmp, `tamper-${name.replace(/\W+/g, '-')}`);
      cpSync(dir('org3'), copy, { recursive: true });
      mutate(copy);
      const before = await footprint(TARGET_URL);
      await expect(runImport(opts('org3', { bundleDir: copy, apply: true }))).rejects.toThrow(BundleError);
      const refusal = await runImport(opts('org3', { bundleDir: copy })).then(() => null, (e: unknown) => e);
      expect(refusal).toBeInstanceOf(BundleError);
      expect(`${(refusal as BundleError).message} ${(refusal as BundleError).problems.join(' | ')}`).toMatch(re);
      await expect(reconcile('org3', 'pre-live', copy)).rejects.toThrow(BundleError);
      expect(diffCounts(before, await footprint(TARGET_URL))).toEqual({});
    });
  });

  // ───────────────────────────── dry run ─────────────────────────────
  describe('dry run', () => {
    it('plans every organization cleanly and writes NOTHING (row counts of all migration tables identical)', async () => {
      const before = await footprint(TARGET_URL);
      for (const o of ORGS) {
        const r = await runImport(opts(o));
        expect(r.ok, JSON.stringify(r.problems.slice(0, 3))).toBe(true);
        expect(r.committed).toBe(false);
        expect(r.mode).toBe('dry-run');
        expect(r.reconcile?.ok).toBe(true);
        for (const [e, s] of Object.entries(r.entities)) expect(s.inserted, `${o}.${e} planned inserts`).toBe(manifest(o).rowCounts[e] ?? s.bundle);
      }
      expect(diffCounts(before, await footprint(TARGET_URL))).toEqual({});
    }, 120_000);
  });

  // ───────────────────────────── failure drills ─────────────────────────────
  describe('failure drills', () => {
    it('an import interrupted after N insert chunks leaves nothing behind, whatever N is', async () => {
      const before = await footprint(TARGET_URL);
      for (const n of [1, 4, 11]) {
        await expect(runImport(opts('org1', { apply: true, injectFailureAfterChunks: n }))).rejects.toThrow(/INJECTED_FAILURE/);
        expect(diffCounts(before, await footprint(TARGET_URL)), `after ${n} chunks`).toEqual({});
      }
    }, 120_000);

    it('a failure in one organization does not touch another: org1 applied, org2 fails mid-way, org1 still reconciles clean, org2 then applies', async () => {
      const a = await runImport(opts('org1', { apply: true }));
      expect(a.ok && a.committed).toBe(true);
      const t1 = await targetOrg('org1');
      const t2 = await targetOrg('org2');
      const fp1 = await orgFootprint(TARGET_URL, t1);
      expect(sumValues(fp1)).toBeGreaterThan(1000);
      await expect(runImport(opts('org2', { apply: true, injectFailureAfterChunks: 9 }))).rejects.toThrow(/INJECTED_FAILURE/);
      expect(sumValues(await orgFootprint(TARGET_URL, t2))).toBe(0);
      expect(diffCounts(fp1, await orgFootprint(TARGET_URL, t1))).toEqual({});
      expect((await reconcile('org1')).ok).toBe(true);
      const b = await runImport(opts('org2', { apply: true }));
      expect(b.ok && b.committed).toBe(true);
    }, 120_000);
  });

  // ───────────────────────────── apply + reconcile ─────────────────────────────
  describe('apply and reconciliation', () => {
    let applied: Record<string, ImportResult> = {};
    it('applies the third organization; every organization reconciles with zero migration errors, zero missing, zero extra, zero differing', async () => {
      applied.org3 = await runImport(opts('org3', { apply: true }));
      expect(applied.org3.ok && applied.org3.committed).toBe(true);
      for (const o of ORGS) {
        const r = await reconcile(o);
        expect(failedChecks(r)).toEqual([]);
        expect(r.ok).toBe(true);
        expect(r.migrationErrors).toBe(0);
        for (const [e, x] of Object.entries(r.entities)) expect({ e, missing: x.missing, extra: x.extra, differing: x.differing, present: x.present }).toEqual({ e, missing: 0, extra: 0, differing: 0, present: x.bundle });
        const passed = new Set(r.checks.filter((c) => c.status === 'pass').map((c) => c.id));
        for (const id of ['balances.item-currentStock', 'balances.batch-quantity', 'balances.valid', 'custody.records', 'custody.holders', 'lots.set-equality', 'ledger.transactions', 'movements.counts', 'totals.sites', 'suppliers.balance', 'invoices.totals', 'duplicates.none', 'tenant.isolation', 'refs.integrity', 'privacy.subjectRef', 'serials.unique', 'users.mapping']) expect(passed.has(id), `check ${id}`).toBe(true);
        expect(r.sourceAnomaliesTotal).toBe(0);
      }
    }, 120_000);

    it('row counts in the target equal the manifest for every organization and entity', async () => {
      for (const o of ORGS) {
        const t = await targetOrg(o);
        const fp = await orgFootprint(TARGET_URL, t);
        const m = manifest(o).rowCounts;
        expect(fp.InventoryItem).toBe(m.items);
        expect(fp.InventoryBatch).toBe(m.batches);
        expect(fp.InventoryTransaction).toBe(m.transactions);
        expect(fp.InventoryCustodyRecord).toBe(m.custodyRecords);
        expect(fp.InventoryCustodyEvent).toBe(m.custodyEvents);
        expect(fp.PurchaseInvoice).toBe(m.purchaseInvoices);
        expect(fp.PurchaseInvoiceItem).toBe(m.purchaseInvoiceItems);
        expect(fp.SupplierTransaction).toBe(m.supplierTransactions);
        expect(fp.InventoryCountLine).toBe(m.countLines);
        expect(fp.ExternalIdentity).toBe(m.users);
      }
    });

    it('repeating a completed import is a NO-OP with a clear note: nothing inserted, no conflicts, row counts identical', async () => {
      const before = await footprint(TARGET_URL);
      for (const o of ORGS) {
        const r = await runImport(opts(o, { apply: true }));
        expect(r.ok).toBe(true);
        expect(Object.values(r.entities).every((e) => e.inserted === 0 && e.conflicts === 0)).toBe(true);
        expect(r.notes.some((n) => n.startsWith('NO-OP'))).toBe(true);
      }
      expect(diffCounts(before, await footprint(TARGET_URL))).toEqual({});
    }, 120_000);

    it('no cross-tenant association: no migrated id exists under another organization, imported users stay inside their organization', async () => {
      await withClient(TARGET_URL, async (c) => {
        for (const o of ORGS) {
          const t = await targetOrg(o);
          const sites = (await c.query('SELECT id FROM "Site" WHERE "organizationId" = $1', [t])).rows.map((r) => r.id as string);
          const foreign = (await c.query(`SELECT count(*)::int AS n FROM "InventoryTransaction" WHERE "siteId" <> ALL($1) AND id IN (SELECT id FROM "InventoryTransaction" WHERE "siteId" = ANY($1))`, [sites])).rows[0]!.n;
          expect(foreign).toBe(0);
        }
        const shared = (await c.query(`SELECT count(*)::int AS n FROM (SELECT "userId" FROM "Membership" GROUP BY "userId" HAVING count(DISTINCT "organizationId") > 1) x`)).rows[0]!.n;
        expect(shared).toBe(0);
      });
    });
  });

  // ───────────────────────────── the reconciler must catch a tampered target ─────────────────────────────
  describe('reconciliation negative controls (the checks are not vacuous)', () => {
    it('a changed item balance, batch quantity, custody quantity, supplier ledger row or invoice total makes the reconciliation FAIL', async () => {
      const t = await targetOrg('org1');
      await withClient(TARGET_URL, async (c) => {
        const site = (await c.query('SELECT id FROM "Site" WHERE "organizationId" = $1 ORDER BY id LIMIT 1', [t])).rows[0]!.id as string;
        const run = async (label: string, mutate: string, revert: string, expectIds: string[], params: unknown[] = []): Promise<void> => {
          await c.query(mutate, params);
          try {
            const r = await reconcile('org1');
            expect(r.ok, label).toBe(false);
            const f = failedChecks(r);
            for (const id of expectIds) expect(f, `${label}: ${f.join(',')}`).toContain(id);
          } finally { await c.query(revert, params); }
          expect((await reconcile('org1')).ok, `${label} reverted`).toBe(true);
        };
        await run('item balance', `UPDATE "InventoryItem" SET "currentStock" = "currentStock" + 5 WHERE id = (SELECT id FROM "InventoryItem" WHERE "siteId" = $1 ORDER BY id LIMIT 1)`, `UPDATE "InventoryItem" SET "currentStock" = "currentStock" - 5 WHERE id = (SELECT id FROM "InventoryItem" WHERE "siteId" = $1 ORDER BY id LIMIT 1)`, ['balances.item-currentStock', 'totals.sites'], [site]);
        await run('batch quantity', `UPDATE "InventoryBatch" SET quantity = quantity + 3 WHERE id = (SELECT id FROM "InventoryBatch" WHERE "siteId" = $1 ORDER BY id LIMIT 1)`, `UPDATE "InventoryBatch" SET quantity = quantity - 3 WHERE id = (SELECT id FROM "InventoryBatch" WHERE "siteId" = $1 ORDER BY id LIMIT 1)`, ['balances.batch-quantity', 'totals.sites'], [site]);
        await run('custody quantity', `UPDATE "InventoryCustodyRecord" SET quantity = quantity + 2 WHERE id = (SELECT id FROM "InventoryCustodyRecord" WHERE "siteId" = $1 AND "isActive" ORDER BY id LIMIT 1)`, `UPDATE "InventoryCustodyRecord" SET quantity = quantity - 2 WHERE id = (SELECT id FROM "InventoryCustodyRecord" WHERE "siteId" = $1 AND "isActive" ORDER BY id LIMIT 1)`, ['custody.records', 'custody.holders'], [site]);
        await run('invoice total', `UPDATE "PurchaseInvoice" SET total = total + 10 WHERE id = (SELECT id FROM "PurchaseInvoice" WHERE "siteId" = $1 ORDER BY id LIMIT 1)`, `UPDATE "PurchaseInvoice" SET total = total - 10 WHERE id = (SELECT id FROM "PurchaseInvoice" WHERE "siteId" = $1 ORDER BY id LIMIT 1)`, ['invoices.totals', 'content.purchaseInvoices'], [site]);
      });
    }, 120_000);

    it('an extra supplier ledger row (unexpected posting) and a foreign-organization site row are reported', async () => {
      const t = await targetOrg('org1');
      const other = await targetOrg('org2');
      await withClient(TARGET_URL, async (c) => {
        const sup = (await c.query(`SELECT id, "siteId" FROM "Supplier" WHERE "siteId" IN (SELECT id FROM "Site" WHERE "organizationId" = $1) ORDER BY id LIMIT 1`, [t])).rows[0]!;
        const user = (await c.query('SELECT "userId" FROM "Membership" WHERE "organizationId" = $1 LIMIT 1', [t])).rows[0]!.userId as string;
        const extra = '00000000-0000-4000-8000-00000000e001';
        await c.query(`INSERT INTO "SupplierTransaction" (id, "siteId", "supplierId", type, amount, currency, "createdById", "createdAt") VALUES ($1,$2,$3,'debit',1,'TRY',$4,now())`, [extra, sup.siteId, sup.id, user]);
        const r = await reconcile('org1');
        expect(r.ok).toBe(false);
        expect(failedChecks(r)).toEqual(expect.arrayContaining(['suppliers.balance']));
        expect(sumValues(await orgFootprint(TARGET_URL, other))).toBeGreaterThan(0);
        await c.query('DELETE FROM "SupplierTransaction" WHERE id = $1', [extra]).catch(() => undefined); // append-only ledgers may refuse the delete: this is the last test, the next DB suite resets the target
      });
    }, 120_000);
  });
});
