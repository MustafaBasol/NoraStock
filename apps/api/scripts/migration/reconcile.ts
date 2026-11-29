#!/usr/bin/env tsx
/**
 * Reconcile a NoraStock database against a NoraMedi export bundle (read-only; also runs automatically inside import.ts).
 *
 *   cd apps/api
 *   NORASTOCK_IMPORT_DATABASE_URL=postgresql://... \
 *   ../../node_modules/.bin/tsx scripts/migration/reconcile.ts --bundle <dir> --integration-issuer <iss> \
 *     [--post-live] [--strict] [--json-out <file>] [--allow-remote-target]
 *
 * Exit codes: 0 clean (source anomalies are listed but do not fail), 1 migration mismatch, 2 usage/bundle error.
 */
import { writeFileSync } from 'node:fs';
import { parseCli } from './lib/args.js';
import { BundleError, loadBundle } from './lib/bundle.js';
import { databaseTarget, isLoopbackHost, newClient } from './lib/pgutil.js';
import { formatReconcileSummary, runReconcile } from './lib/reconciler.js';

async function main(): Promise<number> {
  const { flags, values } = parseCli(process.argv.slice(2), {
    booleans: ['--post-live', '--strict', '--allow-remote-target'],
    strings: ['--bundle', '--integration-issuer', '--expect-manifest-sha256', '--json-out'],
  });
  const bundleDir = values.get('--bundle');
  const issuer = values.get('--integration-issuer');
  if (!bundleDir) throw new Error('--bundle <dir> is required');
  if (!issuer) throw new Error('--integration-issuer <iss> is required');
  const databaseUrl = process.env.NORASTOCK_IMPORT_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('NORASTOCK_IMPORT_DATABASE_URL (or DATABASE_URL) is required');
  const t = databaseTarget(databaseUrl);
  if (!isLoopbackHost(t.host) && !flags.has('--allow-remote-target')) throw new Error(`Target database host ${t.host} is not loopback: pass --allow-remote-target`);

  const bundle = await loadBundle(bundleDir, { expectManifestSha256: values.get('--expect-manifest-sha256') });
  const client = newClient(databaseUrl, 'norastock-migration-reconcile');
  await client.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    const report = await runReconcile(client, bundle, { issuer, mode: flags.has('--post-live') ? 'post-live' : 'pre-live', strict: flags.has('--strict') });
    await client.query('ROLLBACK');
    console.log(formatReconcileSummary(report));
    const out = values.get('--json-out');
    if (out) writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
    return report.ok ? 0 : 1;
  } finally {
    await client.end();
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    if (e instanceof BundleError) {
      console.error(`bundle refused: ${e.message}`);
      for (const p of e.problems) console.error(`  - ${p}`);
    } else console.error(`reconcile failed: ${(e as Error).message}`);
    process.exit(2);
  },
);
