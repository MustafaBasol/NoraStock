/**
 * Restore-time authorization fence CLI (docs/operations/restore-fence.md).
 *
 *   npm run recovery:fence -- init [--force]
 *   npm run recovery:fence -- export-manifest --out <file>
 *   npm run recovery:fence -- ack [--manifest <file> [--manifest-sha256 <hex>]] --reason "<text>" [--restart] [--force-ledger-reset]
 *   npm run recovery:fence -- status
 *
 * Operates on the database of DATABASE_URL and the ledger at RECOVERY_STATE_FILE, whatever RECOVERY_FENCE_MODE says. Never prints secrets.
 * Exit code 0 = done, 1 = refused / failed, 2 = usage.
 */
import { pathToFileURL } from 'node:url';

type Args = { cmd: string; flags: Map<string, string | true> };

export function parseArgs(argv: string[]): Args {
  const [cmd = '', ...rest] = argv;
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith('--')) throw new Error(`unexpected argument: ${a}`);
    const eq = a.indexOf('=');
    if (eq > 0) flags.set(a.slice(2, eq), a.slice(eq + 1));
    else if (rest[i + 1] !== undefined && !rest[i + 1]!.startsWith('--')) flags.set(a.slice(2), rest[++i]!);
    else flags.set(a.slice(2), true);
  }
  return { cmd, flags };
}

const str = (v: string | true | undefined): string | undefined => (typeof v === 'string' ? v : undefined);

async function main(): Promise<number> {
  let parsed: Args;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
  const { cmd, flags } = parsed;
  const { default: prisma } = await import('../../src/db.js');
  const { fenceSettings } = await import('../../src/recovery/settings.js');
  const stateFile = fenceSettings().stateFile;
  try {
    if (cmd === 'init') {
      const { initializeLedger } = await import('../../src/recovery/fence.js');
      const l = await initializeLedger({ force: flags.get('force') === true, stateFile, actor: 'cli' });
      console.log(`boot ledger initialised at ${stateFile}`);
      console.log(`  databaseOid=${l.databaseOid} systemIdentifier=${l.systemIdentifier} timelineId=${l.timelineId}`);
      console.log(`  auditLog watermark: ${l.watermark.auditLogCount} rows, max createdAt ${l.watermark.auditLogMaxCreatedAt ?? 'none'}`);
      return 0;
    }
    if (cmd === 'export-manifest') {
      const out = str(flags.get('out'));
      if (!out) throw new Error('--out <file> is required');
      const { buildManifest, writeManifestFile } = await import('../../src/recovery/manifest.js');
      const m = await buildManifest();
      writeManifestFile(out, m);
      const r = m.body.restrictive;
      console.log(`manifest written to ${out}`);
      console.log(`  sha256 ${m.sha256}`);
      console.log(`  source: oid=${m.body.source.databaseOid} timeline=${m.body.source.timelineId} audit rows=${m.body.source.watermark.auditLogCount} max=${m.body.source.watermark.auditLogMaxCreatedAt ?? 'none'}`);
      console.log(
        `  restrictive: clients=${r.integrationClients.length} retiredKeys=${r.integrationKeys.length} inactiveUsers=${r.inactiveUsers.length} restrictedLinks=${r.tenantLinks.length} ` +
          `entitlementDenials=${r.entitlementDenials.length} orgs=${r.organizations.length} purgedOrgs=${r.purgedOrganizationIds.length} remoteStates=${r.remoteStates.length} ` +
          `revokedSessions=${r.revokedSessions.length} revokedApiKeys=${r.revokedApiKeys.length} disabledMemberships=${r.disabledMemberships.length}`,
      );
      console.log('  record the sha256 and pass it to `ack --manifest-sha256` on the restored database');
      return 0;
    }
    if (cmd === 'ack') {
      const reason = str(flags.get('reason'));
      if (!reason) throw new Error('--reason "<text>" is required');
      const manifestFile = str(flags.get('manifest'));
      const { loadManifestFile } = await import('../../src/recovery/manifest.js');
      const manifest = manifestFile ? loadManifestFile(manifestFile, str(flags.get('manifest-sha256'))) : undefined;
      const { acknowledgeRestore } = await import('../../src/recovery/ack.js');
      const r = await acknowledgeRestore({ reason, ...(manifest ? { manifest } : {}), stateFile, restart: flags.get('restart') === true, forceLedgerReset: flags.get('force-ledger-reset') === true });
      console.log(`recovery acknowledged (${r.resumed ? 'RESUMED' : 'new'} ack ${r.ackId})`);
      console.log(`  mode: ${r.mode}${r.mode === 'QUARANTINE' ? ' (NO manifest: every tenant link was suspended and service access disabled)' : ` (manifest ${r.manifestSha256})`}`);
      console.log(`  sessions revoked: ${r.sessionsRevoked}; assertionNotBefore=${r.assertionNotBefore}; fenceEpoch=${r.fenceEpoch}; baseline=${r.baseline}`);
      if (r.mode === 'QUARANTINE') console.log(`  quarantined tenant links: ${r.quarantinedLinks}`);
      if (r.applied) for (const [k, v] of Object.entries(r.applied)) console.log(`  ${k}: listed=${v.listed} changed=${v.changed} unmatched=${v.unmatched}`);
      console.log('  ledger status: PENDING_VERIFICATION (reads open, writes 423 RECOVERY_VERIFICATION_REQUIRED) - start api + worker, then run the verification gate');
      return 0;
    }
    if (cmd === 'status') {
      const { readLedgerFile } = await import('../../src/recovery/ledger.js');
      const { readDbState } = await import('../../src/recovery/dbState.js');
      const { compareToLedger } = await import('../../src/recovery/fence.js');
      const r = readLedgerFile(stateFile);
      const db = await readDbState();
      console.log(`ledger file: ${stateFile} -> ${r.kind}${r.kind === 'corrupt' ? ` (${r.reason})` : ''}`);
      console.log(`database: oid=${db.databaseOid} systemIdentifier=${db.systemIdentifier} timeline=${db.timelineId} auditRows=${db.watermark.auditLogCount} max=${db.watermark.auditLogMaxCreatedAt ?? 'none'} integrationClients=${db.integrationClientCount}`);
      if (r.kind === 'ok') {
        const l = r.ledger;
        console.log(`ledger: oid=${l.databaseOid} systemIdentifier=${l.systemIdentifier} timeline=${l.timelineId} auditRows=${l.watermark.auditLogCount} max=${l.watermark.auditLogMaxCreatedAt ?? 'none'}`);
        console.log(`status=${l.status} fenceEpoch=${l.fenceEpoch} assertionNotBefore=${l.assertionNotBefore ?? 'none'} lastAckAt=${l.lastAckAt ?? 'never'} lastHeartbeatAt=${l.lastHeartbeatAt}${l.ackInProgress ? ` ACK-IN-PROGRESS(${l.ackInProgress.id})` : ''}`);
        const reasons = compareToLedger(l, db);
        console.log(reasons.length === 0 ? 'comparison: CONSISTENT' : `comparison: MISMATCH\n  - ${reasons.join('\n  - ')}`);
        return reasons.length === 0 ? 0 : 1;
      }
      console.log(db.watermark.auditLogCount > 0 || db.integrationClientCount > 0 ? 'comparison: no usable ledger and the database holds data (run init on a known-good deployment, or ack after a restore)' : 'comparison: no ledger, empty database (first boot will initialise it)');
      return r.kind === 'missing' && db.watermark.auditLogCount === 0 && db.integrationClientCount === 0 ? 0 : 1;
    }
    console.error('usage: recovery:fence <init [--force] | export-manifest --out <file> | ack [--manifest <file>] --reason <text> | status>');
    return 2;
  } catch (e) {
    console.error(`recovery:fence ${cmd} failed: ${(e as Error).message}`);
    return 1;
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error((e as Error).message);
      process.exit(1);
    },
  );
}
