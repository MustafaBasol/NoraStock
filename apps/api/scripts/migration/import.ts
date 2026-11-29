#!/usr/bin/env tsx
/**
 * NoraMedi -> NoraStock inventory import.
 *
 *   cd apps/api
 *   NORASTOCK_IMPORT_DATABASE_URL=postgresql://... \
 *   ../../node_modules/.bin/tsx scripts/migration/import.ts \
 *     --bundle <dir> --integration-issuer <iss> [--dry-run | --apply] [--confirm-database <name>] \
 *     [--expect-manifest-sha256 <hex>] [--inject-failure-after-chunks <n> (drill)] [--post-live] [--strict] [--recipes-as-kits] [--json-out <file>] [--allow-remote-target]
 *
 * Default is --dry-run: the whole import runs in one transaction (triggers enabled) and is ROLLED BACK after the plan and the
 * reconciliation are printed. --apply commits only when there are no conflicts/failures and the reconciliation is clean.
 * The target organization must already be provisioned and linked (IntegrationTenantLink + IntegrationSiteLink per clinic).
 */
import { writeFileSync } from 'node:fs';
import { parseCli } from './lib/args.js';
import { BundleError } from './lib/bundle.js';
import { formatImportSummary, runImport } from './lib/importer.js';
import { formatReconcileSummary } from './lib/reconciler.js';
import { databaseTarget, isLoopbackHost } from './lib/pgutil.js';

async function main(): Promise<number> {
  const { flags, values } = parseCli(process.argv.slice(2), {
    booleans: ['--dry-run', '--apply', '--post-live', '--strict', '--recipes-as-kits', '--allow-remote-target'],
    strings: ['--bundle', '--integration-issuer', '--confirm-database', '--expect-manifest-sha256', '--json-out', '--inject-failure-after-chunks'],
  });
  if (flags.has('--apply') && flags.has('--dry-run')) throw new Error('--apply and --dry-run are mutually exclusive');
  const bundleDir = values.get('--bundle');
  const issuer = values.get('--integration-issuer');
  if (!bundleDir) throw new Error('--bundle <dir> is required');
  if (!issuer) throw new Error('--integration-issuer <iss> is required');
  const databaseUrl = process.env.NORASTOCK_IMPORT_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('NORASTOCK_IMPORT_DATABASE_URL (or DATABASE_URL) is required');
  const apply = flags.has('--apply');

  const t = databaseTarget(databaseUrl);
  if (!isLoopbackHost(t.host) && !flags.has('--allow-remote-target')) {
    throw new Error(`Target database host ${t.host} is not loopback: pass --allow-remote-target (and see docs/migration/cutover-runbook.md: needs production authorization)`);
  }
  if (apply && values.get('--confirm-database') !== t.database) {
    throw new Error(`--apply requires --confirm-database ${t.database} (typed target database name)`);
  }

  const injectRaw = values.get('--inject-failure-after-chunks');
  const injectFailureAfterChunks = injectRaw === undefined ? undefined : Number(injectRaw);
  if (injectRaw !== undefined) {
    if (!Number.isInteger(injectFailureAfterChunks) || (injectFailureAfterChunks as number) < 1) throw new Error('--inject-failure-after-chunks must be a positive integer');
    if (flags.has('--allow-remote-target') || !isLoopbackHost(t.host)) throw new Error('--inject-failure-after-chunks is a failure-drill hook: loopback (disposable) targets only');
  }

  const result = await runImport({
    injectFailureAfterChunks,
    bundleDir,
    databaseUrl,
    issuer,
    apply,
    postLive: flags.has('--post-live'),
    strict: flags.has('--strict'),
    recipesAsKits: flags.has('--recipes-as-kits'),
    expectManifestSha256: values.get('--expect-manifest-sha256'),
  });
  console.log(formatImportSummary(result));
  if (result.reconcile) console.log('\n' + formatReconcileSummary(result.reconcile));
  const out = values.get('--json-out');
  if (out) writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
  return result.ok ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    if (e instanceof BundleError) {
      console.error(`bundle refused: ${e.message}`);
      for (const p of e.problems) console.error(`  - ${p}`);
    } else {
      console.error(`import failed: ${(e as Error).message}`);
    }
    process.exit(2);
  },
);
