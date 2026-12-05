/**
 * NORASTOCK-012 operator entry point for the retention jobs (the worker runs the same code on a timer).
 *
 *   tsx scripts/ops/retention.ts --dry-run              # counts what WOULD be deleted, records the run, deletes nothing
 *   tsx scripts/ops/retention.ts                        # one bounded run (RETENTION_MAX_BATCHES_PER_RUN batches per job)
 *   tsx scripts/ops/retention.ts --max-batches 200      # a larger single run (first cleanup of an old backlog); still lease-protected
 *
 * Output: one JSON summary line (counts only, no row data). Exit code 1 if a job failed. Safe to run beside the worker: a run
 * that finds a live lease is reported as `skipped`.
 */
import { pathToFileURL } from 'node:url';

export function parseArgs(argv: string[]): { dryRun: boolean; maxBatches?: number } {
  const dryRun = argv.includes('--dry-run');
  const i = argv.indexOf('--max-batches');
  let maxBatches: number | undefined;
  if (i >= 0) {
    maxBatches = Number(argv[i + 1]);
    if (!Number.isInteger(maxBatches) || maxBatches < 1 || maxBatches > 100_000) throw new Error('--max-batches must be an integer between 1 and 100000');
  }
  return { dryRun, maxBatches };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const { runRetention } = await import('../../src/retention/runRetention.js');
  const { default: prisma } = await import('../../src/db.js');
  try {
    const tick = await runRetention(args);
    console.log(JSON.stringify({ at: new Date().toISOString(), dryRun: args.dryRun, ...tick }));
    if ('error' in tick.serviceSessions || 'error' in tick.operationalAudit) process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error((e as Error).message);
    process.exitCode = 1;
  });
}
