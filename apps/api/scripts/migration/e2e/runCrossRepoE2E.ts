#!/usr/bin/env tsx
/**
 * Cross-repository migration E2E on SYNTHETIC data: NoraMedi (generator, exporter, adapter, projection sync) <-> NoraStock
 * (privacy scan, importer, reconciler, API). Everything runs against DISPOSABLE loopback databases.
 *
 *   cd apps/api
 *   ../../node_modules/.bin/tsx scripts/migration/e2e/runCrossRepoE2E.ts \
 *     --noramedi-repo /path/to/DisKlinikCRM \
 *     --noramedi-db-url postgresql://user:pw@127.0.0.1:5432/noramedi_migration_src   (NoraMedi schema applied: prisma migrate deploy)
 *     --norastock-db-url postgresql://user:pw@127.0.0.1:5432/norastock_test_migration (NoraStock migrations applied)
 *     [--noramedi-export-db-url postgresql://ro_role:pw@127.0.0.1:5432/noramedi_migration_src]  (the exporter's read-only role; NoraMedi's exporter
 *      refuses a superuser / writable DSN in its privilege preflight, so pass a role created from NoraMedi scripts/norastock-export/export-role.sql;
 *      default: --noramedi-db-url, which only works with an exporter that has no preflight)
 *     [--work-dir <dir>] [--api-port 4430] [--scale 1] [--seed 20261201] [--evidence-out <file.json>] [--skip-adapter]
 *
 * Phases (each recorded in the evidence JSON with timings; any failed phase makes the exit code 1):
 *   1 generate   2 export   3 privacy validation (+ negative controls)   4 checksum validation (+ tamper drills)
 *   5 provision  6 dry-run (never writes)   7 failure drills (injected failure, SIGKILL, per-org isolation)
 *   8 apply + standalone reconcile + repeat (no-op)   9 activation + post-activation operations + projection sync
 *   10 recovery / rollback (backup restore, runbook 9B)
 * --skip-adapter runs only the NoraStock-side phases (no NoraMedi adapter modules, no API server, SQL provisioning).
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { parseCli } from '../lib/args.js';
import {
  API_ROOT, ISSUER, TSX, assertDisposable, dbName, diffCounts, footprint, orgFootprint, provisionFromManifest, resetTarget, startKillable, runSync, runTsx, sumValues, withClient, withAdminClient, withDb,
} from './lib/support.js';

interface StepRecord { id: string; title: string; ok: boolean; ms: number; detail: Record<string, unknown> }
const steps: StepRecord[] = [];
let failed = 0;

async function step(id: string, title: string, fn: () => Promise<Record<string, unknown> | void>): Promise<boolean> {
  const t0 = Date.now();
  process.stdout.write(`[${id}] ${title} ... `);
  try {
    const detail = (await fn()) ?? {};
    steps.push({ id, title, ok: true, ms: Date.now() - t0, detail });
    console.log(`ok (${Date.now() - t0} ms)`);
    return true;
  } catch (e) {
    failed++;
    steps.push({ id, title, ok: false, ms: Date.now() - t0, detail: { error: (e as Error).message } });
    console.log(`FAILED: ${(e as Error).message}`);
    return false;
  }
}
function must(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg); }

async function main(): Promise<number> {
  const { flags, values } = parseCli(process.argv.slice(2), {
    booleans: ['--skip-adapter', '--keep-api'],
    strings: ['--noramedi-repo', '--noramedi-db-url', '--noramedi-export-db-url', '--norastock-db-url', '--work-dir', '--api-port', '--scale', '--seed', '--evidence-out', '--subject-ref-key'],
  });
  const repo = path.resolve(values.get('--noramedi-repo') ?? '');
  const nmUrl = values.get('--noramedi-db-url') ?? process.env.NORAMEDI_SYNTHETIC_DATABASE_URL ?? '';
  const nsUrl = values.get('--norastock-db-url') ?? process.env.DATABASE_URL ?? '';
  if (!values.get('--noramedi-repo') || !existsSync(path.join(repo, 'scripts/norastock-export/export.ts'))) throw new Error('--noramedi-repo must point to a NoraMedi checkout that contains scripts/norastock-export/export.ts');
  assertDisposable(nmUrl, '--noramedi-db-url');
  const nmExportUrl = values.get('--noramedi-export-db-url') ?? nmUrl;
  assertDisposable(nmExportUrl, '--noramedi-export-db-url');
  if (dbName(nmExportUrl) !== dbName(nmUrl)) throw new Error('--noramedi-export-db-url must point to the same database as --noramedi-db-url');
  assertDisposable(nsUrl, '--norastock-db-url');
  const work = path.resolve(values.get('--work-dir') ?? path.join(API_ROOT, '.e2e-work'));
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const port = Number(values.get('--api-port') ?? 4430);
  const scale = values.get('--scale') ?? '1';
  const seed = values.get('--seed') ?? '20261201';
  const skipAdapter = flags.has('--skip-adapter');
  const subjectKey = values.get('--subject-ref-key') ?? process.env.NORASTOCK_SUBJECT_REF_KEY ?? 'synthetic-e2e-subject-ref-key-0123456789';
  const nmTsx = path.join(repo, 'server/node_modules/.bin/tsx');
  const baseUrl = `http://127.0.0.1:${port}`;
  const stateFile = path.join(work, 'state.json');
  const keysDir = path.join(work, 'keys');
  const importScript = path.join(API_ROOT, 'scripts/migration/import.ts');
  const reconcileScript = path.join(API_ROOT, 'scripts/migration/reconcile.ts');
  const privacyScript = path.join(API_ROOT, 'scripts/migration/privacy-scan.ts');
  const nsEnv = { DATABASE_URL: nsUrl, NORASTOCK_IMPORT_DATABASE_URL: nsUrl };
  const nsDb = dbName(nsUrl);

  const nmEnv = {
    NORAMEDI_SYNTHETIC_DATABASE_URL: nmUrl, NORAMEDI_EXPORT_DATABASE_URL: nmExportUrl, NORAMEDI_SCAN_SOURCE_DATABASE_URL: nmUrl,
    NORASTOCK_E2E_DATABASE_URL: nsUrl, NORASTOCK_BASE_URL: baseUrl, NORASTOCK_SUBJECT_REF_KEY: subjectKey, NORASTOCK_E2E_KEYS_DIR: keysDir,
  };
  const nm = (script: string, args: string[], extra: Record<string, string | undefined> = {}) => runSync(nmTsx, [path.join(repo, script), ...args], { cwd: repo, env: { ...nmEnv, ...extra } });
  const adapter = (stepName: string, args: string[] = [], extra: Record<string, string | undefined> = {}) => nm('scripts/norastock-export/synthetic/adapterSteps.ts', [stepName, '--state', stateFile, ...args], extra);
  const evidence: Record<string, unknown> = { startedAt: new Date().toISOString(), skipAdapter, scale, seed, noramediDatabase: dbName(nmUrl), norastockDatabase: nsDb };

  let orgs: Array<{ id: string; name: string; clinics: Array<{ id: string; name: string }> }> = [];
  let summary: Record<string, any> = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
  const bundles: Record<string, string> = {};
  const manifests: Record<string, any> = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
  const sensitiveFile = path.join(work, 'sensitive-values.json');
  let api: ChildProcess | null = null;

  const stopApi = (): void => { if (api && !api.killed) api.kill('SIGTERM'); api = null; };
  process.on('exit', stopApi);

  // ── 1 generate ──────────────────────────────────────────────────────────────────────────────────────────────
  await step('1.generate', 'generate the synthetic NoraMedi dataset (deterministic seed)', async () => {
    const r = nm('scripts/norastock-export/synthetic/generate.ts', ['--i-understand-synthetic-only', '--reset', '--seed', seed, '--scale', scale, '--summary', path.join(work, 'summary.json'), '--sensitive-out', sensitiveFile]);
    must(r.status === 0, `generator failed: ${r.stderr.slice(0, 400)}`);
    summary = JSON.parse(readFileSync(path.join(work, 'summary.json'), 'utf8'));
    orgs = summary.orgs;
    evidence.generated = summary.counts;
    return { ms: r.ms, counts: summary.counts, orgs: orgs.map((o) => ({ clinics: o.clinics.length })) };
  });
  must(orgs.length >= 3, 'generator did not produce the organizations');

  // source integrity baseline (the migration must never modify NoraMedi tables)
  const sourceHash = async (): Promise<string> => withClient(nmUrl, async (c) => (await c.query(`SELECT md5(string_agg(h, ',' ORDER BY h)) AS h FROM (
      SELECT md5(string_agg(concat_ws('|', id, "itemId", type, quantity::text, "createdAt"::text), ',' ORDER BY id)) AS h FROM "InventoryTransaction" WHERE "clinicId" IN (SELECT id FROM "Clinic" WHERE "organizationId" = ANY($1))
      UNION ALL SELECT md5(string_agg(concat_ws('|', id, "currentStock"::text), ',' ORDER BY id)) FROM "InventoryItem" WHERE "organizationId" = ANY($1)
      UNION ALL SELECT md5(string_agg(concat_ws('|', id, location, quantity::text), ',' ORDER BY id)) FROM "InventoryCustodyRecord" WHERE "clinicId" IN (SELECT id FROM "Clinic" WHERE "organizationId" = ANY($1))) t`, [orgs.map((o) => o.id)])).rows[0]!.h as string);
  const baselineSourceHash = await sourceHash();

  // ── 2 export ────────────────────────────────────────────────────────────────────────────────────────────────
  for (const [i, o] of orgs.entries()) {
    await step(`2.export.org${i + 1}`, `export organization ${i + 1} (${o.clinics.length} clinic(s)) with the read-only exporter`, async () => {
      const out = path.join(work, 'bundles', `org${i + 1}`);
      const r = nm('scripts/norastock-export/export.ts', ['--organization-id', o.id, '--out', out, '--i-understand-this-is-read-only']);
      must(r.status === 0, `export failed: ${r.stderr.slice(0, 400)}`);
      bundles[o.id] = out;
      manifests[o.id] = JSON.parse(readFileSync(path.join(out, 'manifest.json'), 'utf8'));
      const m = manifests[o.id];
      return { ms: r.ms, rowCounts: m.rowCounts, distinctSubjects: m.privacy.distinctSubjects, manifestWarnings: m.warnings };
    });
  }
  must(Object.keys(bundles).length === orgs.length, 'export did not complete for every organization');

  // ── 3 privacy validation ────────────────────────────────────────────────────────────────────────────────────
  for (const [i, o] of orgs.entries()) {
    await step(`3.privacy.org${i + 1}`, `privacy scan of bundle ${i + 1}: known sensitive values (file + source DB) + shape detectors + structure + subjectRef derivation`, async () => {
      const out = path.join(work, `privacy-org${i + 1}.json`);
      const r = runTsx(privacyScript, ['--bundle', bundles[o.id]!, '--sensitive-values', sensitiveFile, '--source-from-database', '--json-out', out], { ...nmEnv, NORASTOCK_SUBJECT_REF_KEY: subjectKey });
      must(r.status === 0, `privacy scan reported a leak or failed: ${r.stdout.slice(-600)} ${r.stderr.slice(0, 200)}`);
      const rep = JSON.parse(readFileSync(out, 'utf8'));
      return { ms: r.ms, files: rep.files, bytesScanned: rep.bytesScanned, knownValues: rep.knownValueCount, findings: rep.findingsTotal, subjectRefs: rep.subjectRefs };
    });
  }
  await step('3.privacy.negative-controls', 'negative controls: the scan must FAIL on injected leaks (patient id, patient name, phone, identity number, appointment id, free text, password hash, raw patientId key)', async () => {
    const sens = JSON.parse(readFileSync(sensitiveFile, 'utf8'));
    const injections: Array<[string, (row: Record<string, unknown>) => void]> = [
      ['patient-id', (r) => { r.requestId = sens.patientIds[0]; }],
      ['patient-name', (r) => { r.reason = sens.patientNames[0]; }],
      ['patient-phone', (r) => { r.reason = sens.patientPhones[0]; }],
      ['identity-number', (r) => { r.reason = sens.identityNumbers[0]; }],
      ['appointment-id', (r) => { r.requestId = sens.appointmentIds[0]; }],
      ['free-text-marker', (r) => { r.reason = sens.freeTextMarkers[0]; }],
      ['password-hash', (r) => { r.reason = sens.secrets[0]; }],
      ['raw-patientId-key', (r) => { r.patientId = 'x'; }],
      ['unlisted-11-digit-number', (r) => { r.requestId = 'tc 12345678901 end'; }],
      ['unlisted-email-in-events', (r) => { r.requestId = 'someone@example.org'; }],
    ];
    const results: Record<string, boolean> = {};
    for (const [name, mutate] of injections) {
      const copy = path.join(work, 'neg', name);
      rmSync(copy, { recursive: true, force: true });
      cpSync(bundles[orgs[0]!.id]!, copy, { recursive: true });
      const file = path.join(copy, 'custodyEvents.ndjson');
      const lines = readFileSync(file, 'utf8').split('\n');
      const row = JSON.parse(lines[0]!) as Record<string, unknown>;
      mutate(row);
      lines[0] = JSON.stringify(row);
      writeFileSync(file, lines.join('\n'));
      const r = runTsx(privacyScript, ['--bundle', copy, '--sensitive-values', sensitiveFile], { ...nmEnv });
      results[name] = r.status === 1;
    }
    const missed = Object.entries(results).filter(([, v]) => !v).map(([k]) => k);
    must(missed.length === 0, `the privacy scan MISSED injected leaks: ${missed.join(', ')}`);
    return { injected: Object.keys(results).length, detected: Object.keys(results).length };
  });

  // ── 4 checksum validation ───────────────────────────────────────────────────────────────────────────────────
  await step('4.checksum.verify', 'every file of every bundle verifies against the manifest (sha256, bytes, row count) and the manifest hash can be pinned', async () => {
    const detail: Record<string, unknown> = {};
    for (const [i, o] of orgs.entries()) {
      const m = manifests[o.id];
      const files = Object.keys(m.files).length;
      const rows = Object.values(m.files as Record<string, { rows: number }>).reduce((n, f) => n + f.rows, 0);
      const r = runTsx(reconcileScript, ['--bundle', bundles[o.id]!, '--integration-issuer', ISSUER], nsEnv); // loads + verifies the bundle first (exit 2 = unusable)
      must(r.status !== 2, `bundle ${i + 1} failed verification: ${r.stderr.slice(0, 300)}`);
      detail[`org${i + 1}`] = { files, rows };
    }
    return detail;
  });
  const tamper = async (name: string, mutate: (dir: string) => void, expectMsg: RegExp): Promise<void> => {
    const dir = path.join(work, 'tamper', name);
    rmSync(dir, { recursive: true, force: true });
    cpSync(bundles[orgs[0]!.id]!, dir, { recursive: true });
    mutate(dir);
    const r = runTsx(importScript, ['--bundle', dir, '--integration-issuer', ISSUER], nsEnv);
    must(r.status === 2, `${name}: expected the importer to REFUSE (exit 2), got ${r.status}`);
    must(expectMsg.test(r.stderr), `${name}: unexpected refusal text: ${r.stderr.slice(0, 300)}`);
  };
  await step('4.checksum.tamper-drills', 'tamper drills: flipped byte, deleted line, appended line, removed file, extra file, edited manifest hash, wrong pinned manifest hash -> importer REFUSES (exit 2) and reconcile refuses too', async () => {
    const flip = (dir: string, file: string, from: string, to: string) => { const p = path.join(dir, file); writeFileSync(p, readFileSync(p, 'utf8').replace(from, to)); };
    await tamper('flipped-byte', (d) => flip(d, 'transactions.ndjson', '"type":"out"', '"type":"oux"'), /sha256 mismatch/);
    await tamper('deleted-line', (d) => { const p = path.join(d, 'items.ndjson'); const l = readFileSync(p, 'utf8').split('\n'); l.splice(3, 1); writeFileSync(p, l.join('\n')); }, /(sha256 mismatch|row count mismatch)/);
    await tamper('appended-line', (d) => appendFileSync(path.join(d, 'batches.ndjson'), '{"id":"x"}\n'), /(sha256 mismatch|row count mismatch)/);
    await tamper('removed-file', (d) => rmSync(path.join(d, 'custodyEvents.ndjson')), /missing/);
    await tamper('extra-file', (d) => writeFileSync(path.join(d, 'extra.ndjson'), '{}\n'), /unexpected extra file/);
    await tamper('manifest-edit', (d) => { const p = path.join(d, 'manifest.json'); const m = JSON.parse(readFileSync(p, 'utf8')); m.files.items.rows += 1; writeFileSync(p, JSON.stringify(m, null, 2) + '\n'); }, /(row count mismatch|disagrees)/);
    const dir = bundles[orgs[0]!.id]!;
    const wrong = runTsx(importScript, ['--bundle', dir, '--integration-issuer', ISSUER, '--expect-manifest-sha256', '0'.repeat(64)], nsEnv);
    must(wrong.status === 2 && /does not match the expected/.test(wrong.stderr), 'a wrong pinned manifest hash must be refused');
    const rec = runTsx(reconcileScript, ['--bundle', path.join(work, 'tamper', 'flipped-byte'), '--integration-issuer', ISSUER], nsEnv);
    must(rec.status === 2, 'reconcile must refuse a tampered bundle');
    return { drills: 8, allRefused: true };
  });

  // ── 5 target preparation ────────────────────────────────────────────────────────────────────────────────────
  await step('5.target.reset', 'reset the disposable NoraStock database', async () => { await resetTarget(nsUrl); });
  if (!skipAdapter) {
    await step('5.api.start', `start the NoraStock API on ${baseUrl}`, async () => {
      api = spawn(TSX, ['src/server.ts'], { cwd: API_ROOT, env: { ...process.env, ...nsEnv, PORT: String(port), NODE_ENV: 'development', LOG_LEVEL: 'warn', PUBLIC_BASE_URL: 'http://localhost:5174' }, stdio: 'ignore' });
      for (let i = 0; i < 120; i++) {
        try { const res = await fetch(`${baseUrl}/readyz`); if (res.ok) return { port }; } catch { /* not yet */ }
        await new Promise((r) => setTimeout(r, 250));
      }
      throw new Error('the NoraStock API did not become ready');
    });
    await step('5.provision', 'register the NoraMedi issuer and PROVISION every organization through the signed provision API (tenant + site links)', async () => {
      const reg = adapter('register-issuer');
      must(reg.status === 0, `register-issuer failed: ${reg.stderr.slice(0, 300)}`);
      for (const o of orgs) { const p = adapter('provision', ['--org', o.id]); must(p.status === 0, `provision failed: ${p.stderr.slice(0, 300)}`); }
      return { orgs: orgs.length };
    });
  } else {
    await step('5.provision', 'provision every organization (SQL, same rows as the provision API)', async () => {
      for (const o of orgs) await provisionFromManifest(nsUrl, bundles[o.id]!);
      return { orgs: orgs.length };
    });
  }

  const orgIdInTarget = async (externalId: string): Promise<string> => withClient(nsUrl, async (c) => (await c.query('SELECT "organizationId" FROM "IntegrationTenantLink" WHERE "externalOrganizationId" = $1', [externalId])).rows[0]!.organizationId as string);
  const manifestSha = (dir: string): string => createHash('sha256').update(readFileSync(path.join(dir, 'manifest.json'), 'utf8')).digest('hex');
  const importArgs = (dir: string, extra: string[] = []) => ['--bundle', dir, '--integration-issuer', ISSUER, '--expect-manifest-sha256', manifestSha(dir), ...extra];

  // ── 6 dry run ───────────────────────────────────────────────────────────────────────────────────────────────
  await step('6.dry-run', 'dry-run import of every organization: plan + reconciliation printed, NOTHING written (row counts of 24 tables identical before/after)', async () => {
    const before = await footprint(nsUrl);
    const detail: Record<string, unknown> = {};
    for (const [i, o] of orgs.entries()) {
      const out = path.join(work, `dry-run-org${i + 1}.json`);
      const r = runTsx(importScript, [...importArgs(bundles[o.id]!), '--json-out', out], nsEnv);
      must(r.status === 0, `dry-run ${i + 1} not clean: ${r.stdout.slice(-500)} ${r.stderr.slice(0, 200)}`);
      const res = JSON.parse(readFileSync(out, 'utf8'));
      must(res.committed === false && res.mode === 'dry-run', 'dry-run must not commit');
      detail[`org${i + 1}`] = { ms: r.ms, wouldInsert: Object.fromEntries(Object.entries(res.entities as Record<string, { inserted: number }>).map(([k, v]) => [k, v.inserted])), reconcileOk: res.reconcile?.ok, checks: res.reconcile?.checks.length };
    }
    const after = await footprint(nsUrl);
    const d = diffCounts(before, after);
    must(Object.keys(d).length === 0, `a dry-run wrote rows: ${JSON.stringify(d)}`);
    return { ...detail, footprintBefore: sumValues(before), footprintAfter: sumValues(after), tablesChecked: Object.keys(after).length };
  });

  // recovery point: a backup taken after provisioning and BEFORE the first apply (runbook section 2.4 / 9A)
  const preImport: { footprint: Record<string, number> | null; dump: string } = { footprint: null, dump: path.join(work, 'pre-import.dump') };
  await step('6.backup', 'take the pre-import backup (pg_dump) that the rollback drill restores later', async () => {
    preImport.footprint = await footprint(nsUrl);
    const d = runSync('pg_dump', ['--format=custom', '--file', preImport.dump, nsUrl]);
    must(d.status === 0, `pg_dump failed: ${d.stderr.slice(0, 200)}`);
    return { ms: d.ms, rows: sumValues(preImport.footprint) };
  });

  // ── 7 failure drills ────────────────────────────────────────────────────────────────────────────────────────
  const o1 = orgs[0]!; const o2 = orgs[1]!;
  await step('7.drill.injected-failure', 'interrupted import (failure injected after N insert chunks, inside the transaction) -> exit 2, nothing written, then a normal re-run succeeds', async () => {
    const before = await footprint(nsUrl);
    const detail: Record<string, unknown> = {};
    for (const n of [1, 5, 14]) {
      const r = runTsx(importScript, [...importArgs(bundles[o1.id]!), '--apply', '--confirm-database', nsDb, '--inject-failure-after-chunks', String(n)], nsEnv);
      must(r.status === 2 && /INJECTED_FAILURE/.test(r.stderr), `n=${n}: expected an injected failure, got ${r.status}: ${r.stderr.slice(0, 200)}`);
      const d = diffCounts(before, await footprint(nsUrl));
      must(Object.keys(d).length === 0, `n=${n}: an interrupted import left rows behind: ${JSON.stringify(d)}`);
      detail[`afterChunk${n}`] = 'rolled back, footprint identical';
    }
    return detail;
  });
  await step('7.drill.sigkill', 'interrupted import killed with SIGKILL while its transaction is open -> PostgreSQL rolls back, nothing written', async () => {
    const before = await footprint(nsUrl);
    const killer = startKillable(TSX, [importScript, ...importArgs(bundles[o2.id]!), '--apply', '--confirm-database', nsDb], { env: nsEnv });
    // poll for the importer's open transaction, then kill 200 ms later (mid-insert)
    const child = await withClient(nsUrl, async (c) => {
      for (let i = 0; i < 600; i++) {
        const r = (await c.query(`SELECT pid, now() - xact_start AS age FROM pg_stat_activity WHERE application_name = 'norastock-migration-import' AND xact_start IS NOT NULL`)).rows[0];
        if (r) return r.pid as number;
        await new Promise((res) => setTimeout(res, 15));
      }
      return null;
    });
    must(child !== null, 'could not observe the importer transaction');
    await new Promise((res) => setTimeout(res, 200));
    killer.kill9();
    const r = await killer.exited;
    must(r.signal === 'SIGKILL' || (r.code !== 0 && r.code !== null), `the importer was not interrupted (signal ${r.signal}, code ${r.code})`);
    await new Promise((res) => setTimeout(res, 500));
    const stuck = await withClient(nsUrl, async (c) => (await c.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = 'norastock-migration-import'`)).rows[0]!.n as number);
    const d = diffCounts(before, await footprint(nsUrl));
    must(Object.keys(d).length === 0, `a killed import left rows behind: ${JSON.stringify(d)}`);
    return { signal: r.signal, code: r.code, openBackendsAfter: stuck, footprint: 'identical' };
  });
  await step('7.drill.org-isolation', 'partial failure in one organization must not corrupt another: org1 applied, org2 fails mid-way -> org2 untouched, org1 still reconciles clean, org2 then imports normally', async () => {
    const a = runTsx(importScript, [...importArgs(bundles[o1.id]!), '--apply', '--confirm-database', nsDb, '--json-out', path.join(work, 'apply-org1.json')], nsEnv);
    must(a.status === 0, `org1 apply failed: ${a.stdout.slice(-400)} ${a.stderr.slice(0, 200)}`);
    const o1Target = await orgIdInTarget(o1.id); const o2Target = await orgIdInTarget(o2.id);
    const fp1 = await orgFootprint(nsUrl, o1Target);
    const b = runTsx(importScript, [...importArgs(bundles[o2.id]!), '--apply', '--confirm-database', nsDb, '--inject-failure-after-chunks', '9'], nsEnv);
    must(b.status === 2, 'org2 must fail');
    const fp2 = await orgFootprint(nsUrl, o2Target);
    must(sumValues(fp2) === 0, `the failed org2 import left rows: ${JSON.stringify(fp2)}`);
    const fp1After = await orgFootprint(nsUrl, o1Target);
    must(Object.keys(diffCounts(fp1, fp1After)).length === 0, 'org1 rows changed during the failed org2 import');
    const rec = runTsx(reconcileScript, ['--bundle', bundles[o1.id]!, '--integration-issuer', ISSUER], nsEnv);
    must(rec.status === 0, `org1 no longer reconciles clean: ${rec.stdout.slice(-300)}`);
    const c = runTsx(importScript, [...importArgs(bundles[o2.id]!), '--apply', '--confirm-database', nsDb, '--json-out', path.join(work, 'apply-org2.json')], nsEnv);
    must(c.status === 0, `org2 re-run failed: ${c.stdout.slice(-300)}`);
    return { org1Rows: sumValues(fp1), org2RowsAfterFailure: 0, org1Reconcile: 'clean', org2ReRun: 'applied' };
  });

  // ── 8 apply / reconcile / repeat ────────────────────────────────────────────────────────────────────────────
  const applyEvidence: Record<string, unknown> = {};
  await step('8.apply.remaining', 'apply the remaining organizations (one transaction each, in-transaction reconciliation must be clean)', async () => {
    for (const [i, o] of orgs.entries()) {
      if (o.id === o1.id || o.id === o2.id) continue;
      const out = path.join(work, `apply-org${i + 1}.json`);
      const r = runTsx(importScript, [...importArgs(bundles[o.id]!), '--apply', '--confirm-database', nsDb, '--json-out', out], nsEnv);
      must(r.status === 0, `apply org${i + 1} failed: ${r.stdout.slice(-300)} ${r.stderr.slice(0, 200)}`);
    }
  });
  await step('8.reconcile.standalone', 'independent reconciliation of every organization (per item/site balances, lot/serial quantities, custody holders, movements, supplier balances, invoice totals, duplicates, tenant isolation): zero migration errors', async () => {
    for (const [i, o] of orgs.entries()) {
      const out = path.join(work, `reconcile-org${i + 1}.json`);
      const r = runTsx(reconcileScript, ['--bundle', bundles[o.id]!, '--integration-issuer', ISSUER, '--json-out', out], nsEnv);
      must(r.status === 0, `reconcile org${i + 1} not clean: ${r.stdout.slice(-600)}`);
      const rep = JSON.parse(readFileSync(out, 'utf8'));
      const ap = JSON.parse(readFileSync(path.join(work, `apply-org${i + 1}.json`), 'utf8'));
      must(rep.ok && rep.migrationErrors === 0, 'migration errors');
      for (const [ent, e] of Object.entries(rep.entities as Record<string, { missing: number; extra: number; differing: number; bundle: number; present: number }>)) {
        must(e.missing === 0 && e.extra === 0 && e.differing === 0 && e.present === e.bundle, `${ent}: missing ${e.missing} extra ${e.extra} differing ${e.differing}`);
      }
      const required = ['balances.valid', 'suppliers.balance', 'invoices.totals', 'custody.holders', 'movements.counts', 'duplicates.none', 'tenant.isolation', 'totals.sites', 'lots.set-equality', 'refs.integrity', 'privacy.subjectRef'];
      for (const id of required) must(rep.checks.some((c: { id: string; status: string }) => c.id === id && c.status === 'pass'), `check ${id} did not pass`);
      applyEvidence[`org${i + 1}`] = {
        importMs: undefined, entities: Object.fromEntries(Object.entries(rep.entities as Record<string, { bundle: number }>).map(([k, v]) => [k, v.bundle])),
        checksPassed: rep.checks.filter((c: { status: string }) => c.status === 'pass').length, checksFailed: rep.checks.filter((c: { status: string }) => c.status === 'fail').length,
        sourceAnomalies: rep.sourceAnomaliesTotal, mappingAnomalies: ap.anomaliesTotal, users: ap.users,
      };
    }
    return applyEvidence;
  });
  await step('8.repeat.noop', 'repeating a completed apply is a NO-OP: every entity inserted 0, nothing changes (row counts identical), clear NO-OP note', async () => {
    const before = await footprint(nsUrl);
    for (const [i, o] of orgs.entries()) {
      const out = path.join(work, `repeat-org${i + 1}.json`);
      const r = runTsx(importScript, [...importArgs(bundles[o.id]!), '--apply', '--confirm-database', nsDb, '--json-out', out], nsEnv);
      must(r.status === 0, `repeat org${i + 1} failed`);
      const res = JSON.parse(readFileSync(out, 'utf8'));
      must(Object.values(res.entities as Record<string, { inserted: number; conflicts: number }>).every((e) => e.inserted === 0 && e.conflicts === 0), 'a repeated apply inserted or conflicted');
      must((res.notes as string[]).some((n) => n.startsWith('NO-OP')), 'missing NO-OP note');
    }
    const d = diffCounts(before, await footprint(nsUrl));
    must(Object.keys(d).length === 0, `a repeated apply changed rows: ${JSON.stringify(d)}`);
    return { footprint: 'identical', orgs: orgs.length };
  });
  await step('8.source.untouched', 'the NoraMedi source tables are byte-identical after export, import and reconciliation (the migration never writes to NoraMedi)', async () => {
    const now = await sourceHash();
    must(now === baselineSourceHash, 'NoraMedi inventory data changed during the migration');
    return { md5: now };
  });

  // ── 9 activation + post-activation + projection sync ────────────────────────────────────────────────────────
  if (!skipAdapter) {
    const snapshots: Record<string, string> = {};
    await step('9.snapshot', 'snapshot NoraMedi movements, balances and regulatory links before the activation', async () => {
      for (const [i, o] of orgs.entries()) { const out = path.join(work, `snapshot-org${i + 1}.json`); snapshots[o.id] = out; const r = adapter('snapshot', ['--org', o.id, '--out', out]); must(r.status === 0, `snapshot failed: ${r.stderr.slice(0, 300)}`); }
    });
    await step('9.activate', 'activation: NorastockClinicLink(active) + module entitlement for every clinic (synthetic NoraMedi DB)', async () => {
      for (const o of orgs) { const r = adapter('activate', ['--org', o.id]); must(r.status === 0, `activate failed: ${r.stderr.slice(0, 300)}`); }
    });
    for (const [i, o] of orgs.entries()) {
      await step(`9.ops.org${i + 1}`, `post-activation operations on MIGRATED data through the NoraStock API (consume, replay, reversal, reversal of a migrated movement, custody handover+accept, movement feed)`, async () => {
        const out = path.join(work, `ops-org${i + 1}.json`);
        const r = adapter('ops', ['--org', o.id, '--out', out]);
        must(r.status === 0, `ops failed: ${r.stderr.slice(0, 800)}`);
        const ev = JSON.parse(readFileSync(out, 'utf8'));
        return { ms: r.ms, assertions: ev.steps.length, newMovements: ev.newMovementIds.length };
      });
    }
    const st = JSON.parse(readFileSync(stateFile, 'utf8'));
    const issuerKid = st.kid as string;
    const syncEnv = {
      DATABASE_URL: nmUrl, NORASTOCK_INTEGRATION_ENABLED: 'true', NORASTOCK_BASE_URL: baseUrl, NORASTOCK_PUBLIC_URL: 'http://localhost:5174', NORASTOCK_ISSUER: ISSUER, NORASTOCK_KEY_ID: issuerKid,
      NORASTOCK_SIGNING_KEY_FILE: path.join(keysDir, 'signing.pem'), NORASTOCK_WEBHOOK_SECRET: 'synthetic-e2e-webhook-secret-0123456789', NORASTOCK_SUBJECT_REF_KEY: subjectKey,
    };
    const syncOut: Record<string, unknown> = {};
    await step('9.projection-sync', 'NoraMedi projection sync (existing norastockProjectionSync script) into the synthetic NoraMedi DB, twice (idempotent)', async () => {
      for (const n of [1, 2]) {
        const r = runSync(nmTsx, ['src/scripts/norastockProjectionSync.ts'], { cwd: path.join(repo, 'server'), env: syncEnv });
        must(r.status === 0, `projection sync run ${n} failed: ${r.stderr.slice(0, 500)} ${r.stdout.slice(-300)}`);
        syncOut[`run${n}`] = { ms: r.ms, summary: r.stdout.trim().split('\n').pop() };
      }
      return syncOut;
    });
    for (const [i, o] of orgs.entries()) {
      await step(`9.verify-sync.org${i + 1}`, 'verify the projection: migrated movements byte-identical, new movements projected by id, regulatory references resolve, item balances equal NoraStock', async () => {
        const r = adapter('verify-sync', ['--org', o.id, '--snapshot', snapshots[o.id]!, '--ops', path.join(work, `ops-org${i + 1}.json`), '--out', path.join(work, `verify-sync-org${i + 1}.json`)]);
        must(r.status === 0, `verify-sync failed: ${r.stderr.slice(0, 800)}`);
        const vs = JSON.parse(readFileSync(path.join(work, `verify-sync-org${i + 1}.json`), 'utf8'));
        return { checks: vs.checks.length, findings: vs.findings };
      });
    }
    // ── 9.privacy (NORASTOCK-003): deleted free text is never resurrected across the two systems ─────────────────────
    const privacyOut = path.join(work, 'privacy-org1.json');
    await step('9.privacy', 'privacy: retained migrated free text shown only while NoraStock does not own the field; a deletion in NoraStock or through NoraMedi is never resurrected (real NoraStock ownership API + real NoraMedi overlay/erasure), fail closed', async () => {
      const r = adapter('privacy', ['--org', o1.id, '--out', privacyOut], { DATABASE_URL: nmUrl });
      must(r.status === 0, `privacy failed: ${r.stderr.slice(0, 800)} ${r.stdout.slice(-300)}`);
      return { steps: JSON.parse(readFileSync(privacyOut, 'utf8')).steps.length };
    });
    await step('9.privacy.replay', 'privacy after a projection-sync re-run (replay): the deleted text is still absent on both sides and the NoraStock ownership marker survives', async () => {
      const s1 = runSync(nmTsx, ['src/scripts/norastockProjectionSync.ts'], { cwd: path.join(repo, 'server'), env: syncEnv });
      must(s1.status === 0, `projection sync re-run failed: ${s1.stderr.slice(0, 400)}`);
      const r = adapter('privacy-check', ['--in', privacyOut]);
      must(r.status === 0, `privacy-check failed: ${r.stderr.slice(0, 800)}`);
    });
    // ── 10 recovery / rollback ────────────────────────────────────────────────────────────────────────────────
    await step('10.rollback-B', 'runbook 9B: unlinking the clinics restores the NoraMedi legacy write paths (real guard), re-linking blocks them again', async () => {
      const r = adapter('rollback-b', ['--org', o1.id], { DATABASE_URL: nmUrl });
      must(r.status === 0, `rollback-b failed: ${r.stderr.slice(0, 500)} ${r.stdout.slice(-200)}`);
    });
  }
  await step('10.recovery.backup-restore', 'runbook 9A: restoring the PRE-import backup into a scratch database yields exactly the pre-import state (reconcile reports everything missing), and the import can then be re-applied cleanly', async () => {
    const scratch = `${nsDb}_rb`;
    await withAdminClient(nsUrl, async (c) => { await c.query(`DROP DATABASE IF EXISTS "${scratch}"`); await c.query(`CREATE DATABASE "${scratch}"`); });
    const restoreUrl = withDb(nsUrl, scratch);
    try {
      const r = runSync('pg_restore', ['--no-owner', '--dbname', restoreUrl, preImport.dump]);
      must(r.status === 0, `pg_restore failed: ${r.stderr.slice(0, 300)}`);
      const restored = await footprint(restoreUrl);
      must(Object.keys(diffCounts(preImport.footprint!, restored)).length === 0, `restored database differs from the pre-import state: ${JSON.stringify(diffCounts(preImport.footprint!, restored))}`);
      const live = await footprint(nsUrl);
      must(live.InventoryTransaction! > 0 && restored.InventoryTransaction === 0, 'the live database holds the migrated ledger, the restored one does not');
      const rec = runTsx(reconcileScript, ['--bundle', bundles[o1.id]!, '--integration-issuer', ISSUER], { DATABASE_URL: restoreUrl, NORASTOCK_IMPORT_DATABASE_URL: restoreUrl });
      must(rec.status === 1, `reconcile of the restored database must report the import as missing (exit 1), got ${rec.status}`);
      const reimport = runTsx(importScript, [...importArgs(bundles[o1.id]!), '--apply', '--confirm-database', scratch], { DATABASE_URL: restoreUrl, NORASTOCK_IMPORT_DATABASE_URL: restoreUrl });
      must(reimport.status === 0, `re-import into the restored database failed: ${reimport.stdout.slice(-300)}`);
      return { restoredRows: sumValues(restored), liveRows: sumValues(live), reconcileOfRestored: 'all rows missing (exit 1)', reImport: 'clean' };
    } finally {
      await withAdminClient(nsUrl, async (c) => { await c.query(`DROP DATABASE IF EXISTS "${scratch}"`); });
    }
  });

  // ── evidence ────────────────────────────────────────────────────────────────────────────────────────────────
  evidence.finishedAt = new Date().toISOString();
  evidence.steps = steps;
  evidence.ok = failed === 0;
  evidence.finalFootprint = await footprint(nsUrl).catch(() => null);
  const outFile = values.get('--evidence-out');
  if (outFile) writeFileSync(outFile, JSON.stringify(evidence, null, 2) + '\n');
  console.log(`\n${steps.filter((s) => s.ok).length}/${steps.length} phases passed${failed ? `, ${failed} FAILED` : ''}`);
  if (!flags.has('--keep-api')) stopApi();
  return failed === 0 ? 0 : 1;
}

main().then((c) => process.exit(c), (e) => { console.error(`runCrossRepoE2E failed: ${(e as Error).message}`); process.exit(2); });
