/**
 * Restore-time authorization fence CLI (docs/operations/restore-fence.md).
 *
 *   npm run recovery:fence -- init [--force]
 *   npm run recovery:fence -- export-manifest --out <file>
 *   npm run recovery:fence -- ack [--manifest <file> --manifest-sha256 <hex>] --reason "<text>" [--restart] [--force-ledger-reset]
 *   npm run recovery:fence -- verify --peer-report <file> --peer-report-sha256 <hex> --reason "<text>" [--dry-run] [--max-report-age-hours <n>]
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

/** S3: a manifest is applied to a restored (untrusted) database, so its digest must be pinned out of band (printed by `export-manifest` on the authoritative side). */
export function assertManifestPinned(manifestFile: string | undefined, pinned: string | undefined): void {
  if (manifestFile && !pinned) throw new Error('--manifest-sha256 <hex> is required with --manifest (the digest printed by export-manifest, recorded out of band)');
  if (!manifestFile && pinned) throw new Error('--manifest-sha256 was given without --manifest');
  if (pinned && !/^[0-9a-fA-F]{64}$/.test(pinned)) throw new Error('--manifest-sha256 must be a 64-character hex digest');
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
          `revokedSessions=${r.revokedSessions.length} revokedApiKeys=${r.revokedApiKeys.length} disabledMemberships=${r.disabledMemberships.length} credentials=${r.credentials.length} memberships=${r.memberships.length}`,
      );
      console.log('  record the sha256 and pass it to `ack --manifest-sha256` on the restored database');
      return 0;
    }
    if (cmd === 'ack') {
      const reason = str(flags.get('reason'));
      if (!reason) throw new Error('--reason "<text>" is required');
      const manifestFile = str(flags.get('manifest'));
      const { loadManifestFile } = await import('../../src/recovery/manifest.js');
      const pinned = str(flags.get('manifest-sha256'));
      // S3: a manifest is applied to a restored (untrusted) database: its digest must be pinned out of band, taken from the export on the authoritative side.
      assertManifestPinned(manifestFile, pinned);
      const manifest = manifestFile ? loadManifestFile(manifestFile, pinned) : undefined;
      const { acknowledgeRestore } = await import('../../src/recovery/ack.js');
      const r = await acknowledgeRestore({ reason, ...(manifest ? { manifest } : {}), stateFile, restart: flags.get('restart') === true, forceLedgerReset: flags.get('force-ledger-reset') === true });
      console.log(`recovery acknowledged (${r.resumed ? 'RESUMED' : 'new'} ack ${r.ackId})`);
      console.log(`  mode: ${r.mode}${r.mode === 'QUARANTINE' ? ' (NO manifest: every tenant link was suspended and service access disabled)' : ` (manifest ${r.manifestSha256})`}`);
      console.log(`  invalidated: passwordResetTokens=${r.invalidated.passwordResetTokens} linkCodes=${r.invalidated.linkCodes} invitations=${r.invalidated.invitations}`);
      console.log(`  sessions revoked: ${r.sessionsRevoked}; assertionNotBefore=${r.assertionNotBefore}; fenceEpoch=${r.fenceEpoch}; baseline=${r.baseline}`);
      if (r.mode === 'QUARANTINE') console.log(`  quarantined tenant links: ${r.quarantinedLinks}; password hashes nulled: ${r.passwordsNulled} (users sign in again through the password-reset flow, platform administrators through bootstrap:admin; password sign-in answers 423 until verification)`);
      if (r.applied) for (const [k, v] of Object.entries(r.applied)) console.log(`  ${k}: listed=${v.listed} changed=${v.changed} unmatched=${v.unmatched}`);
      console.log('  ledger status: PENDING_VERIFICATION (reads open, writes 423 RECOVERY_VERIFICATION_REQUIRED) - start api + worker, generate the peer report on NoraMedi, then run `verify`');
      return 0;
    }
    if (cmd === 'verify') {
      const reason = str(flags.get('reason'));
      if (!reason) throw new Error('--reason "<text>" is required');
      const reportFile = str(flags.get('peer-report'));
      if (!reportFile) throw new Error('--peer-report <file> is required (generate it on NoraMedi: npm run norastock:recovery-peer-report)');
      const pin = str(flags.get('peer-report-sha256'));
      if (!pin) throw new Error('--peer-report-sha256 <hex> is required (the digest printed by the generator, recorded out of band)');
      const maxAge = str(flags.get('max-report-age-hours'));
      const { loadPeerReportFile } = await import('../../src/recovery/peerReport.js');
      const peerReport = loadPeerReportFile(reportFile, pin);
      const { verifyRecovery } = await import('../../src/recovery/verify.js');
      const r = await verifyRecovery({ peerReport, reason, stateFile, dryRun: flags.get('dry-run') === true, ...(maxAge ? { maxReportAgeHours: Number(maxAge) } : {}) });
      const c = r.counts;
      console.log(`peer report ${r.evidenceSha256} (generated ${peerReport.body.generatedAt}); fenceEpoch=${r.fenceEpoch}`);
      console.log(`  peer clinics=${c.peerClinics} noraStockLinks=${c.noraStockLinks} peerOperations=${c.peerOperations} doneChecked=${c.doneOperationsChecked} evidenceRuns=${c.evidenceRunsChecked} cursors=${c.cursorsChecked}`);
      for (const f of r.findings) console.log(`  [${f.severity}] ${f.code}${f.subject ? ` (${f.subject})` : ''}: ${f.detail}`);
      if (!r.ok) {
        console.log(`VERIFICATION BLOCKED: ${c.blocking} blocking finding(s), ${c.info} info. NOTHING was changed; the system stays PENDING_VERIFICATION (writes 423).`);
        if (r.worklist.length > 0) {
          console.log('WORKLIST - DONE_IN_PEER_MISSING_IN_NORASTOCK: reset these NoraMedi operations to pending (same idempotency key, resultJson cleared, outbox event re-published), then regenerate the peer report and re-run verify:');
          for (const w of r.worklist) console.log(`  operation ${w.operationId} clinic ${w.clinicId} kind ${w.kind} key ${w.idempotencyKey}${w.missingMovementIds.length ? ` missingMovements ${w.missingMovementIds.join(',')}` : ''}${w.missingNoraStockKeys.length ? ` missingKeys ${w.missingNoraStockKeys.join(',')}` : ''}`);
        }
        return 1;
      }
      if (r.dryRun) console.log('DRY RUN: every check passed; nothing was written (still PENDING_VERIFICATION). Re-run without --dry-run to leave it.');
      else console.log('VERIFIED: recovery.fence.verified audited; ledger status OK - writes are open again (links suspended / quarantined by the acknowledgement stay so until an owner resumes them).');
      return 0;
    }
    if (cmd === 'status') {
      const { readLedgerFile } = await import('../../src/recovery/ledger.js');
      const { readDbState } = await import('../../src/recovery/dbState.js');
      const { restoreReasons } = await import('../../src/recovery/fence.js');
      const r = readLedgerFile(stateFile);
      const db = await readDbState();
      console.log(`ledger file: ${stateFile} -> ${r.kind}${r.kind === 'corrupt' ? ` (${r.reason})` : ''}`);
      console.log(`database: oid=${db.databaseOid} systemIdentifier=${db.systemIdentifier} timeline=${db.timelineId} auditRows=${db.watermark.auditLogCount} max=${db.watermark.auditLogMaxCreatedAt ?? 'none'} integrationClients=${db.integrationClientCount}`);
      if (r.kind === 'ok') {
        const l = r.ledger;
        console.log(`ledger: oid=${l.databaseOid} systemIdentifier=${l.systemIdentifier} timeline=${l.timelineId} auditRows=${l.watermark.auditLogCount} max=${l.watermark.auditLogMaxCreatedAt ?? 'none'}`);
        console.log(`status=${l.status} fenceEpoch=${l.fenceEpoch} assertionNotBefore=${l.assertionNotBefore ?? 'none'} lastAckAt=${l.lastAckAt ?? 'never'} lastHeartbeatAt=${l.lastHeartbeatAt}${l.ackInProgress ? ` ACK-IN-PROGRESS(${l.ackInProgress.id})` : ''}${l.ackMode ? ` ackMode=${l.ackMode}` : ''}`);
        if (l.restoreDetected) console.log(`RESTORE DETECTED AT RUNTIME ${l.restoreDetected.at}: ${l.restoreDetected.reasons.join(' | ')}`);
        const reasons = await restoreReasons(l, db);
        console.log(reasons.length === 0 ? 'comparison: CONSISTENT' : `comparison: MISMATCH\n  - ${reasons.join('\n  - ')}`);
        return reasons.length === 0 ? 0 : 1;
      }
      console.log(db.watermark.auditLogCount > 0 || db.integrationClientCount > 0 ? 'comparison: no usable ledger and the database holds data (run init on a known-good deployment, or ack after a restore)' : 'comparison: no ledger, empty database (first boot will initialise it)');
      return r.kind === 'missing' && db.watermark.auditLogCount === 0 && db.integrationClientCount === 0 ? 0 : 1;
    }
    console.error('usage: recovery:fence <init [--force] | export-manifest --out <file> | ack [--manifest <file>] --reason <text> | verify --peer-report <file> --peer-report-sha256 <hex> --reason <text> [--dry-run] | status>');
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
