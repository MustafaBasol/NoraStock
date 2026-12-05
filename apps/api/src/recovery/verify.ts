/**
 * Recovery verification gate (`recovery:fence verify`): the ONLY way (besides tests) to leave PENDING_VERIFICATION.
 *
 * Preconditions (a FenceError, nothing is read beyond the ledger / database identity and nothing is changed):
 *   - the boot ledger is readable, status PENDING_VERIFICATION, no unfinished acknowledgement, and the database matches the ledger;
 *   - the peer report passed integrity (pinned sha256, strict schema, no secret-like content) and is FRESH: generated strictly AFTER the ledger's
 *     lastAckAt (so it describes the peer after the restore, not before it), not in the future and not older than `maxReportAgeHours`.
 * Checks (all read-only; every finding is BLOCKING or INFO; any BLOCKING finding = nothing is changed, exit 1):
 *   A. NoraStock-side: migrations at the bundled head, ledger consistency, no revoked-session survivors, outbox sanity;
 *   B. link mapping in BOTH directions (peer clinic <-> NoraStock site/tenant link; an active link on one side without the other blocks unless the
 *      link is suspended / quarantined);
 *   C. peer cutover evidence runs exist in NoraStock and are not revoked;
 *   D. peer operations: DONE in the peer but absent from NoraStock (idempotency key / movement ids) = DONE_IN_PEER_MISSING_IN_NORASTOCK (BLOCKING,
 *      printed as an exact worklist); PENDING in the peer with a key NoraStock already holds = INFO (a replay answers `replayed: true`, zero extra deduction);
 *   E. the peer feed cursor of every clinic must not be AHEAD of NoraStock's newest movement of the site (the peer saw movements NoraStock no longer has).
 * Success: one protected AuditLog row `recovery.fence.verified` (counts only) and the ledger leaves PENDING_VERIFICATION. Idempotent and resumable.
 */
import type { Prisma } from '@prisma/client';
import prisma from '../db.js';
import { decodeCursor } from '../integration/movementCursor.js';
import { OUTBOX_LEASE_MS, OUTBOX_MAX_ATTEMPTS } from '../integration/outboxDispatcher.js';
import { checkReadiness, listBundledMigrations, DEFAULT_MIGRATIONS_DIR } from '../observability/readiness.js';
import { readDbState } from './dbState.js';
import { FenceError, markVerified, restoreReasons } from './fence.js';
import { readLedgerFile, type Ledger } from './ledger.js';
import type { PeerClinic, PeerOperation, PeerReportFile } from './peerReport.js';
import { fenceSettings } from './settings.js';

export type FindingSeverity = 'BLOCKING' | 'INFO';
export type Finding = { severity: FindingSeverity; code: string; subject?: string; detail: string };

export type WorklistEntry = {
  operationId: string;
  clinicId: string;
  kind: string;
  idempotencyKey: string;
  missingMovementIds: string[];
  missingNoraStockKeys: string[];
};

export type VerifyOptions = {
  peerReport: PeerReportFile;
  reason: string;
  stateFile?: string;
  now?: Date;
  /** Run every check and report, but never write (no audit row, the ledger stays PENDING_VERIFICATION). */
  dryRun?: boolean;
  maxReportAgeHours?: number;
  migrationsDir?: string;
  /** Test seam: called after the checks passed ('checked') and after the audit row was written ('audited'); a throw simulates an interruption. */
  afterStep?: (step: 'checked' | 'audited') => void | Promise<void>;
};

export type VerifyCounts = {
  peerClinics: number;
  noraStockLinks: number;
  peerOperations: number;
  doneOperationsChecked: number;
  doneInPeerMissingInNoraStock: number;
  pendingWithKeyInNoraStock: number;
  pendingAbsentInNoraStock: number;
  nonStockOperationsNotCrossChecked: number;
  evidenceRunsChecked: number;
  cursorsChecked: number;
  blocking: number;
  info: number;
};

export type VerifyResult = {
  ok: boolean;
  /** true only when the ledger actually left PENDING_VERIFICATION in THIS call. */
  verified: boolean;
  dryRun: boolean;
  evidenceSha256: string;
  fenceEpoch: number;
  findings: Finding[];
  worklist: WorklistEntry[];
  counts: VerifyCounts;
};

const STOCK_KINDS = new Set(['consume', 'commit', 'reversal', 'correction']);
const MANAGED_PEER_STATUSES = new Set(['linking', 'active', 'suspended']);
const CHUNK = 1000;
const MAX_BACKOFF_MS = 6 * 3_600_000 * 1.2 + 60_000;

const chunks = <T>(xs: T[], n = CHUNK): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
};

async function nonStockChecks(ledger: Ledger, now: Date, migrationsDir: string | undefined, findings: Finding[]): Promise<void> {
  const add = (severity: FindingSeverity, code: string, detail: string, subject?: string) => findings.push({ severity, code, detail, ...(subject ? { subject } : {}) });

  // 1. migrations at the bundled head (the same comparison /readyz uses)
  try {
    const bundled = listBundledMigrations(migrationsDir ?? DEFAULT_MIGRATIONS_DIR);
    const r = await checkReadiness(prisma, bundled);
    if (!r.ready) add('BLOCKING', 'NORASTOCK_MIGRATIONS_NOT_AT_HEAD', `migrations: ${r.reason}; pending=${r.pending.length} failed=${r.failed.length}${r.pending.length ? ` first=${r.pending[0]}` : ''}`);
    else if (r.ahead > 0) add('INFO', 'NORASTOCK_MIGRATIONS_AHEAD_OF_IMAGE', `${r.ahead} applied migration(s) are unknown to this image`);
  } catch (e) {
    add('BLOCKING', 'NORASTOCK_MIGRATIONS_UNCHECKABLE', `bundled migrations cannot be read (${(e as Error).message.slice(0, 120)})`);
  }

  // 2. no session that predates the acknowledgement may still be usable (the acknowledgement revokes every AuthSession)
  if (ledger.assertionNotBefore) {
    const survivors = await prisma.authSession.count({ where: { revokedAt: null, createdAt: { lt: new Date(ledger.assertionNotBefore) } } });
    if (survivors > 0) add('BLOCKING', 'SESSIONS_SURVIVED_ACKNOWLEDGEMENT', `${survivors} session(s) created before the acknowledgement are not revoked (re-run \`recovery:fence ack\`)`);
  }

  // 3. outbox sanity: no half-claimed / impossible rows (restored rows are re-delivered at-least-once once writes reopen; receivers dedupe by event id)
  const outboxStatuses = await prisma.outboxEvent.groupBy({ by: ['status'], _count: { _all: true } });
  const known = new Set(['PENDING', 'DISPATCHED', 'DEAD']);
  const odd = outboxStatuses.filter((s) => !known.has(s.status));
  if (odd.length > 0) add('BLOCKING', 'OUTBOX_UNKNOWN_STATUS', `outbox rows with an unknown status: ${odd.map((o) => `${o.status}=${o._count._all}`).join(', ')}`);
  const dispatchedNoTime = await prisma.outboxEvent.count({ where: { status: 'DISPATCHED', dispatchedAt: null } });
  if (dispatchedNoTime > 0) add('BLOCKING', 'OUTBOX_DISPATCHED_WITHOUT_TIMESTAMP', `${dispatchedNoTime} outbox row(s) are DISPATCHED without a dispatch time (partial claim)`);
  const exhausted = await prisma.outboxEvent.count({ where: { status: 'PENDING', attempts: { gte: OUTBOX_MAX_ATTEMPTS } } });
  if (exhausted > 0) add('BLOCKING', 'OUTBOX_EXHAUSTED_STILL_PENDING', `${exhausted} outbox row(s) exceeded the attempt cap but are still PENDING (partial failure handling)`);
  const implausible = await prisma.outboxEvent.count({
    where: { status: 'PENDING', OR: [{ nextAttemptAt: { gt: new Date(now.getTime() + MAX_BACKOFF_MS) } }, { attempts: 0, nextAttemptAt: { gt: new Date(now.getTime() + 2 * OUTBOX_LEASE_MS) } }] },
  });
  if (implausible > 0) add('BLOCKING', 'OUTBOX_NEXT_ATTEMPT_IMPLAUSIBLE', `${implausible} PENDING outbox row(s) are scheduled further out than a lease / the backoff cap allows (clock or restore anomaly)`);
  const pending = await prisma.outboxEvent.count({ where: { status: 'PENDING' } });
  if (pending > 0) add('INFO', 'RESTORED_PENDING_OUTBOX', `${pending} PENDING outbox event(s) will be (re)delivered at-least-once after writes reopen (receivers deduplicate by event id)`);
}

type NsLink = { externalSiteId: string; siteId: string; tenantLinkId: string; externalOrganizationId: string; organizationId: string; tenantStatus: string };

export async function verifyRecovery(o: VerifyOptions): Promise<VerifyResult> {
  const file = o.stateFile ?? fenceSettings().stateFile;
  const now = o.now ?? new Date();
  const reason = o.reason.trim();
  if (reason.length < 3) throw new FenceError('REASON_REQUIRED', '--reason is required (a few words: incident, restore point, operator)');

  // ── preconditions ──────────────────────────────────────────────────────────
  const read = readLedgerFile(file);
  if (read.kind !== 'ok') throw new FenceError('LEDGER_UNAVAILABLE', `boot ledger is ${read.kind}`);
  const ledger = read.ledger;
  if (ledger.ackInProgress) throw new FenceError('ACK_INCOMPLETE', 'the acknowledgement is unfinished; re-run `recovery:fence ack` first');
  if (ledger.status !== 'PENDING_VERIFICATION') throw new FenceError('NOT_PENDING_VERIFICATION', `the ledger status is ${ledger.status}; verification only applies after an acknowledged restore`);
  const mismatch = await restoreReasons(ledger, await readDbState());
  if (mismatch.length > 0) throw new FenceError('RESTORE_DETECTED', mismatch.join('; '));

  const report = o.peerReport.body;
  if (!ledger.lastAckAt) throw new FenceError('LEDGER_NO_ACK_TIMESTAMP', 'the ledger carries no acknowledgement time; re-run `recovery:fence ack`');
  const generated = Date.parse(report.generatedAt);
  if (!(generated > Date.parse(ledger.lastAckAt))) {
    throw new FenceError('PEER_REPORT_STALE', `the peer report was generated at ${report.generatedAt}, NOT after the acknowledgement (${ledger.lastAckAt}); regenerate it on the peer now`);
  }
  if (generated > now.getTime() + 5 * 60_000) throw new FenceError('PEER_REPORT_FROM_THE_FUTURE', `the peer report claims ${report.generatedAt}, which is in the future`);
  const maxAgeMs = (o.maxReportAgeHours ?? 24) * 3_600_000;
  if (now.getTime() - generated > maxAgeMs) throw new FenceError('PEER_REPORT_STALE', `the peer report is older than ${o.maxReportAgeHours ?? 24} h; regenerate it`);

  // ── checks ─────────────────────────────────────────────────────────────────
  const findings: Finding[] = [];
  const add = (severity: FindingSeverity, code: string, detail: string, subject?: string) => findings.push({ severity, code, detail, ...(subject ? { subject } : {}) });
  const worklist: WorklistEntry[] = [];
  const counts: VerifyCounts = {
    peerClinics: report.clinics.length, noraStockLinks: 0, peerOperations: report.operations.length, doneOperationsChecked: 0, doneInPeerMissingInNoraStock: 0,
    pendingWithKeyInNoraStock: 0, pendingAbsentInNoraStock: 0, nonStockOperationsNotCrossChecked: 0, evidenceRunsChecked: 0, cursorsChecked: 0, blocking: 0, info: 0,
  };

  await nonStockChecks(ledger, now, o.migrationsDir, findings);

  // B. link mapping, both directions
  const raw = await prisma.integrationSiteLink.findMany({
    where: { integration: { kind: 'NORAMEDI' } },
    select: { externalSiteId: true, siteId: true, tenantLink: { select: { id: true, externalOrganizationId: true, organizationId: true, status: true } } },
  });
  const nsLinks: NsLink[] = raw.map((l) => ({ externalSiteId: l.externalSiteId, siteId: l.siteId, tenantLinkId: l.tenantLink.id, externalOrganizationId: l.tenantLink.externalOrganizationId, organizationId: l.tenantLink.organizationId, tenantStatus: l.tenantLink.status }));
  counts.noraStockLinks = nsLinks.length;
  const nsBySite = new Map<string, NsLink[]>();
  for (const l of nsLinks) nsBySite.set(l.externalSiteId, [...(nsBySite.get(l.externalSiteId) ?? []), l]);
  if (report.window.operationsTruncated) add('BLOCKING', 'PEER_REPORT_TRUNCATED', 'the peer report was cut at its operation bound, so not every operation was exported; regenerate it with a higher --max-operations');
  const peerByClinic = new Map<string, PeerClinic>(report.clinics.map((c) => [c.clinicId, c]));
  if (peerByClinic.size !== report.clinics.length) add('BLOCKING', 'PEER_REPORT_DUPLICATE_CLINIC', 'the peer report lists the same clinic twice');
  if (report.clinics.length === 0 && nsLinks.some((l) => l.tenantStatus === 'ACTIVE')) {
    add('BLOCKING', 'PEER_REPORT_EMPTY_BUT_NORASTOCK_LINKED', 'the peer report lists no clinic but NoraStock holds ACTIVE links (wrong environment or an empty report)');
  }

  const mapped = new Map<string, NsLink>(); // peer clinicId -> the NoraStock site it maps to
  for (const c of report.clinics) {
    const managed = MANAGED_PEER_STATUSES.has(c.status);
    const candidates = nsBySite.get(c.clinicId) ?? [];
    const match = candidates.find((l) => l.externalOrganizationId === c.organizationExternalId) ?? candidates[0];
    if (!match) {
      if (managed && c.status === 'suspended') add('INFO', 'PEER_SUSPENDED_CLINIC_NO_NORASTOCK_LINK', 'the peer clinic is suspended and has no NoraStock link', c.clinicId);
      else if (managed) add('BLOCKING', 'PEER_CLINIC_NO_NORASTOCK_LINK', `the peer manages this clinic (status ${c.status}) but NoraStock has no site link for it`, c.clinicId);
      continue;
    }
    if (!managed) {
      if (match.tenantStatus === 'ACTIVE') add('BLOCKING', 'NORASTOCK_LINK_ACTIVE_PEER_NOT_MANAGED', `NoraStock holds an ACTIVE link but the peer link is ${c.status} (the peer released the clinic)`, c.clinicId);
      else add('INFO', 'NORASTOCK_LINK_INACTIVE_PEER_NOT_MANAGED', `NoraStock link ${match.tenantStatus}, peer link ${c.status}`, c.clinicId);
      continue;
    }
    const problems: string[] = [];
    if (match.externalOrganizationId !== c.organizationExternalId) problems.push('externalOrganizationId differs');
    if (c.norastockOrganizationId && c.norastockOrganizationId !== match.organizationId) problems.push('NoraStock organization id differs');
    if (c.norastockSiteId && c.norastockSiteId !== match.siteId) problems.push('NoraStock site id differs');
    if (problems.length > 0) add('BLOCKING', 'LINK_MAPPING_MISMATCH', problems.join('; '), c.clinicId);
    else mapped.set(c.clinicId, match);
    if (c.status === 'active' && match.tenantStatus !== 'ACTIVE') add('INFO', 'NORASTOCK_LINK_SUSPENDED_PEER_ACTIVE', `NoraStock link ${match.tenantStatus} (quarantine / suspension), peer link active: resume the link after verification`, c.clinicId);
  }
  for (const l of nsLinks) {
    if (peerByClinic.has(l.externalSiteId)) continue;
    if (l.tenantStatus === 'ACTIVE') add('BLOCKING', 'NORASTOCK_LINK_ACTIVE_NO_PEER_CLINIC', `NoraStock holds an ACTIVE link for site ${l.siteId} that the peer report does not list`, l.externalSiteId);
    else add('INFO', 'NORASTOCK_LINK_INACTIVE_NO_PEER_CLINIC', `NoraStock link ${l.tenantStatus} for a clinic the peer does not list`, l.externalSiteId);
  }

  // C. evidence runs
  for (const c of report.clinics) {
    const ev = c.evidence;
    if (!ev || ev.status !== 'valid') continue;
    if (!ev.runId) {
      if (ev.kind !== 'NO_LEGACY_INVENTORY') add('INFO', 'PEER_EVIDENCE_WITHOUT_RUN', `valid ${ev.kind} evidence carries no NoraStock run id (pre-attestation evidence)`, c.clinicId);
      continue;
    }
    counts.evidenceRunsChecked++;
    const imp = ev.kind !== 'MIGRATED_REBASELINED' ? await prisma.migrationImportRun.findUnique({ where: { id: ev.runId } }) : null;
    const reb = !imp && ev.kind !== 'MIGRATED_RECONCILED' ? await prisma.migrationRebaselineRun.findUnique({ where: { id: ev.runId } }) : null;
    const run = imp ?? reb;
    if (!run) {
      add('BLOCKING', 'EVIDENCE_RUN_MISSING', `peer ${ev.kind} evidence cites run ${ev.runId}, which NoraStock does not have (NoraStock restored to before the migration?)`, c.clinicId);
      continue;
    }
    if (run.status !== 'COMPLETED') add('BLOCKING', 'EVIDENCE_RUN_REVOKED', `run ${ev.runId} is ${run.status} in NoraStock while the peer evidence is still valid`, c.clinicId);
    if (run.externalOrganizationId !== c.organizationExternalId) add('BLOCKING', 'EVIDENCE_RUN_ORG_MISMATCH', `run ${ev.runId} belongs to another NoraMedi organization`, c.clinicId);
    const clinicsJson = Array.isArray(run.clinics) ? (run.clinics as Array<{ externalSiteId?: unknown }>) : [];
    if (!clinicsJson.some((x) => x && x.externalSiteId === c.clinicId)) add('BLOCKING', 'EVIDENCE_RUN_SITE_MISMATCH', `run ${ev.runId} does not cover this clinic`, c.clinicId);
  }

  // D. operations
  const stockDone: PeerOperation[] = [];
  const stockPending: PeerOperation[] = [];
  for (const op of report.operations) {
    if (!STOCK_KINDS.has(op.kind)) {
      counts.nonStockOperationsNotCrossChecked++;
      continue;
    }
    if (op.state === 'done') stockDone.push(op);
    else if (op.state === 'pending') stockPending.push(op);
    else add('INFO', 'PEER_OPERATION_NOT_ACTIVE', `peer operation is ${op.state} (parked / failed operations need the operator path on the peer, not this gate)`, op.id);
  }
  if (counts.nonStockOperationsNotCrossChecked > 0) {
    add('INFO', 'NON_STOCK_OPERATIONS_NOT_CROSS_CHECKED', `${counts.nonStockOperationsNotCrossChecked} peer operation(s) of non-stock kinds (state / erasure) are not checked by this gate; re-send / re-run them through their own paths`);
  }
  const allMovementIds = [...new Set(stockDone.flatMap((op) => op.movementIds))];
  const movementSite = new Map<string, string>();
  for (const part of chunks(allMovementIds)) {
    for (const r of await prisma.inventoryTransaction.findMany({ where: { id: { in: part } }, select: { id: true, siteId: true } })) movementSite.set(r.id, r.siteId);
  }
  const orgIds = [...new Set([...mapped.values()].map((l) => l.organizationId))];
  const allKeys = [...new Set([...stockDone, ...stockPending].flatMap((op) => op.norastockKeys))];
  const idemKeys = new Set<string>(); // `${organizationId}|${key}`
  for (const part of chunks(allKeys)) {
    for (const r of await prisma.idempotencyRecord.findMany({ where: { organizationId: { in: orgIds }, key: { in: part } }, select: { organizationId: true, key: true } })) idemKeys.add(`${r.organizationId}|${r.key}`);
  }
  for (const op of stockDone) {
    counts.doneOperationsChecked++;
    const link = mapped.get(op.clinicId);
    if (!link) {
      add('BLOCKING', 'OPERATION_CLINIC_NOT_MAPPED', `a DONE peer operation belongs to clinic ${op.clinicId}, which has no verified NoraStock mapping`, op.id);
      continue;
    }
    const missingMovements = op.movementIds.filter((m) => movementSite.get(m) !== link.siteId);
    const keyProven = op.norastockKeys.some((k) => idemKeys.has(`${link.organizationId}|${k}`));
    const missingKeys = op.movementIds.length === 0 && op.norastockKeys.length > 0 && !keyProven ? op.norastockKeys : [];
    if (missingMovements.length > 0 || missingKeys.length > 0) {
      counts.doneInPeerMissingInNoraStock++;
      worklist.push({ operationId: op.id, clinicId: op.clinicId, kind: op.kind, idempotencyKey: op.idempotencyKey, missingMovementIds: missingMovements, missingNoraStockKeys: missingKeys });
      add('BLOCKING', 'DONE_IN_PEER_MISSING_IN_NORASTOCK', `peer operation ${op.id} (${op.kind}, key ${op.idempotencyKey}) is DONE but NoraStock lacks ${missingMovements.length ? `movement(s) ${missingMovements.join(',')}` : `its idempotency record(s) ${missingKeys.join(',')}`}`, op.id);
    } else if (op.movementIds.length > 0 && op.norastockKeys.length > 0 && !keyProven) {
      add('INFO', 'IDEMPOTENCY_RECORD_ABSENT_LEDGER_PRESENT', 'the movements exist in the ledger but the request-level idempotency record is gone (expired / purged); the ledger key still blocks a second deduction', op.id);
    }
  }
  for (const op of stockPending) {
    const link = mapped.get(op.clinicId);
    const has = link ? op.norastockKeys.some((k) => idemKeys.has(`${link.organizationId}|${k}`)) : false;
    if (has) {
      counts.pendingWithKeyInNoraStock++;
      add('INFO', 'PENDING_IN_PEER_ALREADY_IN_NORASTOCK', `peer operation ${op.id} (key ${op.idempotencyKey}) is pending but NoraStock already holds its key: a re-drive answers replayed:true and deducts nothing more`, op.id);
    } else counts.pendingAbsentInNoraStock++;
  }

  // E. peer feed cursors
  for (const c of report.clinics) {
    const link = mapped.get(c.clinicId);
    const raw = c.feedCursor?.cursor;
    if (!link || !raw) continue;
    counts.cursorsChecked++;
    const d = decodeCursor(raw);
    if (!d) {
      add('BLOCKING', 'PEER_CURSOR_UNDECODABLE', 'the peer feed cursor cannot be decoded, so it cannot be compared with the NoraStock ledger', c.clinicId);
      continue;
    }
    const newest = await prisma.inventoryTransaction.findFirst({ where: { siteId: link.siteId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true, createdAt: true } });
    const ahead = !newest || d.createdAt.getTime() > newest.createdAt.getTime() || (d.createdAt.getTime() === newest.createdAt.getTime() && d.id > newest.id);
    if (ahead) {
      add('BLOCKING', 'PEER_CURSOR_AHEAD_OF_NORASTOCK', `the peer has read the movement feed up to ${d.createdAt.toISOString()} (${d.id}) but NoraStock's newest movement of the site is ${newest ? `${newest.createdAt.toISOString()} (${newest.id})` : 'none'}: the peer saw movements NoraStock no longer has`, c.clinicId);
    } else if (!(await prisma.inventoryTransaction.findFirst({ where: { id: d.id, siteId: link.siteId }, select: { id: true } }))) {
      add('BLOCKING', 'PEER_CURSOR_MOVEMENT_MISSING', `the movement the peer cursor points at (${d.id}) does not exist in the NoraStock ledger of the site`, c.clinicId);
    }
  }

  counts.blocking = findings.filter((f) => f.severity === 'BLOCKING').length;
  counts.info = findings.filter((f) => f.severity === 'INFO').length;
  const base = { dryRun: o.dryRun === true, evidenceSha256: o.peerReport.sha256, fenceEpoch: ledger.fenceEpoch, findings, worklist, counts };
  if (counts.blocking > 0) return { ok: false, verified: false, ...base };
  if (o.dryRun) return { ok: true, verified: false, ...base };

  // ── commit: one audit row per (epoch, report), then leave PENDING_VERIFICATION ─
  await o.afterStep?.('checked');
  const already = await prisma.auditLog.findFirst({
    where: { action: 'recovery.fence.verified', AND: [{ metadata: { path: ['fenceEpoch'], equals: ledger.fenceEpoch } }, { metadata: { path: ['evidenceSha256'], equals: o.peerReport.sha256 } }] },
    select: { id: true },
  });
  if (!already) {
    await prisma.auditLog.create({
      data: {
        actorType: 'SYSTEM',
        action: 'recovery.fence.verified',
        entityType: 'RecoveryLedger',
        metadata: {
          fenceEpoch: ledger.fenceEpoch,
          evidenceSha256: o.peerReport.sha256,
          reason: reason.slice(0, 500),
          peerGeneratedAt: report.generatedAt,
          counts: { ...counts },
        } as unknown as Prisma.InputJsonValue,
      },
    });
  }
  await o.afterStep?.('audited');
  await markVerified({ stateFile: file, audit: false, expectFenceEpoch: ledger.fenceEpoch });
  return { ok: true, verified: true, ...base };
}
