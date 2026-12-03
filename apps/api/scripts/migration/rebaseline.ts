#!/usr/bin/env tsx
/**
 * Verified re-baseline of an organization already authoritative in NoraStock that has no MigrationImportRun (SPEC-011-REBASELINE §2).
 *
 *   cd apps/api
 *   NORASTOCK_IMPORT_DATABASE_URL=postgresql://... \
 *   ../../node_modules/.bin/tsx scripts/migration/rebaseline.ts \
 *     --bundle <reconstructed baseline bundle dir> --issuer <iss> --reason PRE_ATTESTATION_IMPORT|ORIGINAL_BUNDLE_LOST|RUN_RECORD_MISSING \
 *     --operator <ref> (--dry-run | --apply) [--sensitive-values <json>] [--expect-manifest-sha256 <hex>] [--json-out <file>] [--allow-remote-target]
 *
 * Exactly one of --dry-run / --apply. The tool runs NO INSERT/UPDATE/DELETE on any business table; --apply writes one MigrationRebaselineRun and
 * one AuditLog row (migration.noramedi.rebaseline_recorded). Output is JSON (closed codes, ids, counters; never row values).
 * Exit 0 = ok / recorded, 1 = refused or usage error, 2 = verification failed.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { parseCli } from './lib/args.js';
import { databaseTarget, isLoopbackHost } from './lib/pgutil.js';
import type { SensitiveValues } from './lib/privacy.js';
import { REBASELINE_CODES } from './lib/rebaselineSpec.js';
import { exitCodeFor, runRebaseline, validateRebaselineArgs, type RebaselineResult } from './lib/rebaseline.js';

function usageFailure(field: string, detail?: string): never {
  const out: Partial<RebaselineResult> & { detail: unknown } = { ok: false, code: REBASELINE_CODES.USAGE, detail: { field, ...(detail ? { message: detail } : {}) }, exitCode: 1 };
  console.log(JSON.stringify(out));
  process.exit(1);
}

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseCli(process.argv.slice(2), {
      booleans: ['--dry-run', '--apply', '--allow-remote-target'],
      strings: ['--bundle', '--issuer', '--reason', '--operator', '--sensitive-values', '--expect-manifest-sha256', '--json-out'],
    });
  } catch (e) {
    return usageFailure('argv', (e as Error).message);
  }
  const { flags, values } = parsed;
  if (flags.has('--apply') === flags.has('--dry-run')) usageFailure('mode', 'exactly one of --dry-run / --apply is required');
  const bundleDir = values.get('--bundle');
  const issuer = values.get('--issuer');
  if (!bundleDir) usageFailure('bundle');
  if (!issuer) usageFailure('issuer');
  try {
    validateRebaselineArgs(values.get('--reason'), values.get('--operator'));
  } catch (e) {
    return usageFailure(((e as { detail?: { field?: string } }).detail?.field) ?? 'args');
  }
  const databaseUrl = process.env.NORASTOCK_IMPORT_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!databaseUrl) usageFailure('database', 'NORASTOCK_IMPORT_DATABASE_URL (or DATABASE_URL) is required');
  const t = databaseTarget(databaseUrl);
  if (!isLoopbackHost(t.host) && !flags.has('--allow-remote-target')) usageFailure('database', `target host ${t.host} is not loopback: pass --allow-remote-target (see docs/migration/rebaseline.md)`);
  let sensitiveValues: SensitiveValues | undefined;
  const sv = values.get('--sensitive-values');
  if (sv) sensitiveValues = JSON.parse(readFileSync(sv, 'utf8')) as SensitiveValues;

  const result = await runRebaseline({
    bundleDir, databaseUrl, issuer, reason: values.get('--reason')!, operatorRef: values.get('--operator')!, apply: flags.has('--apply'),
    sensitiveValues, expectManifestSha256: values.get('--expect-manifest-sha256'),
  });
  const json = JSON.stringify(result, null, 2);
  console.log(json);
  const out = values.get('--json-out');
  // `wx`: an existing report is never overwritten (evidence immutability)
  if (out) writeFileSync(out, json + '\n', { flag: 'wx' });
  return exitCodeFor(result.code);
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.log(JSON.stringify({ ok: false, code: 'REBASELINE_INTERNAL_ERROR', detail: { message: (e as Error).message.split('\n')[0] }, exitCode: 2 }));
    process.exit(2);
  },
);
