#!/usr/bin/env tsx
/**
 * Revoke a recorded NoraMedi import run (MigrationImportRun) so its attestation reports status REVOKED and NoraMedi refuses the
 * cutover evidence bound to it.
 *
 *   cd apps/api
 *   NORASTOCK_IMPORT_DATABASE_URL=postgresql://... \
 *   ../../node_modules/.bin/tsx scripts/migration/revoke-run.ts --run <runId> --reason DATA_ERROR|RE_MIGRATION_REQUIRED|OPERATOR_REQUEST|SUPERSEDED [--allow-remote-target]
 *
 * Idempotent; writes one audit row (migration.noramedi.run_revoked) the first time. Loopback targets only unless --allow-remote-target.
 */
import { parseCli } from './lib/args.js';
import { databaseTarget, isLoopbackHost, newClient } from './lib/pgutil.js';
import { RevokeError, revokeImportRun } from './lib/importRun.js';

async function main(): Promise<number> {
  const { flags, values } = parseCli(process.argv.slice(2), { booleans: ['--allow-remote-target'], strings: ['--run', '--reason'] });
  const runId = values.get('--run');
  const reason = values.get('--reason');
  if (!runId) throw new RevokeError('--run <id> is required');
  if (!reason) throw new RevokeError('--reason <CODE> is required');
  const databaseUrl = process.env.NORASTOCK_IMPORT_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!databaseUrl) throw new RevokeError('NORASTOCK_IMPORT_DATABASE_URL (or DATABASE_URL) is required');
  const t = databaseTarget(databaseUrl);
  if (!isLoopbackHost(t.host) && !flags.has('--allow-remote-target')) {
    throw new RevokeError(`Target database host ${t.host} is not loopback: pass --allow-remote-target (and see docs/migration/cutover-runbook.md: needs production authorization)`);
  }
  const client = newClient(databaseUrl, 'norastock-migration-revoke-run');
  await client.connect();
  try {
    const r = await revokeImportRun(client, runId, reason);
    console.log(r.changed ? `run ${runId} REVOKED (${reason})` : `run ${runId} was already REVOKED (${r.revokedReason ?? 'no reason recorded'}); nothing changed`);
    return 0;
  } finally {
    await client.end();
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`revoke-run failed: ${(e as Error).message}`);
    process.exit(2);
  },
);
