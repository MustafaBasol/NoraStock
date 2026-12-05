/**
 * Peer report (NoraMedi -> NoraStock) consumed by `recovery:fence verify` (docs/operations/restore-fence.md, section 7).
 *
 * Produced by the NORAMEDI operator script `server/src/scripts/norastockRecoveryPeerReport.ts` (read-only, no NoraStock network call) AFTER a
 * restore of either side. It carries ids, states and counters only (no patient data, no secrets). The file is a `{ sha256, body }` envelope exactly
 * like the restore manifest: the digest is over `JSON.stringify(body)` and is pinned on the CLI out of band.
 *
 * The schema is STRICT (unknown keys refused) and versioned (`v: 1`); a producer / consumer mismatch fails closed instead of being half understood.
 */
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { z } from 'zod';

export const PEER_REPORT_KIND = 'noramedi-norastock-recovery-peer-report';
export const PEER_REPORT_MAX_BYTES = 64 * 1024 * 1024;

const isoString = z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'invalid ISO timestamp');
const id = z.string().min(1).max(200);

const PeerEvidenceSchema = z
  .object({
    kind: z.string().min(1).max(60),
    status: z.string().min(1).max(30),
    runId: z.string().min(1).max(200).nullable(),
    evidenceClass: z.string().max(80).nullable(),
  })
  .strict();

const PeerClinicSchema = z
  .object({
    clinicId: id,
    organizationId: id,
    /** The id NoraMedi announced to NoraStock as externalOrganizationId. */
    organizationExternalId: id,
    norastockOrganizationId: id.nullable(),
    norastockSiteId: id.nullable(),
    /** NoraMedi NorastockClinicLink.status: linking | active | suspended | retired | unlinked */
    status: z.string().min(1).max(30),
    everManaged: z.boolean(),
    managedSince: isoString.nullable(),
    evidence: PeerEvidenceSchema.nullable(),
    /** The movement-feed pull cursor NoraMedi holds for the clinic (opaque base64url `[createdAt, id]` of the last movement it projected). */
    feedCursor: z.object({ cursor: z.string().max(500).nullable(), lastSyncedAt: isoString.nullable(), completeness: z.string().max(30) }).strict().nullable(),
  })
  .strict();

const PeerOperationSchema = z
  .object({
    id,
    clinicId: id,
    /** commit | consume | reversal | correction | (non-stock kinds: site_state, subject_state, subject_erasure ...) */
    kind: z.string().min(1).max(60),
    /** The NoraMedi business key of the operation (unique per clinic). */
    idempotencyKey: z.string().min(1).max(300),
    /** pending | parked | failed | done */
    state: z.enum(['pending', 'parked', 'failed', 'done']),
    /** Every idempotency key the operation may have used against NoraStock (consume key, commit key, reversal key ...). Empty for non-stock kinds. */
    norastockKeys: z.array(z.string().min(1).max(300)).max(200),
    /** Every NoraStock movement id the operation recorded (consume / commit movements, reversal + original movement id). */
    movementIds: z.array(id).max(5000),
    reservationGroupId: id.nullable(),
    updatedAt: isoString,
    completedAt: isoString.nullable(),
  })
  .strict();

export const PeerReportBodySchema = z
  .object({
    v: z.literal(1),
    kind: z.literal(PEER_REPORT_KIND),
    producer: z.literal('noramedi'),
    generatedAt: isoString,
    source: z
      .object({
        databaseOid: z.number().int().min(0),
        systemIdentifier: z.string().regex(/^\d+$/),
        timelineId: z.number().int().min(0),
        migrationsApplied: z.number().int().min(0),
        migrationsUnfinished: z.number().int().min(0),
      })
      .strict(),
    window: z.object({ terminalOperationDays: z.number().int().min(0).max(3650), operationsTruncated: z.boolean() }).strict(),
    clinics: z.array(PeerClinicSchema).max(20_000),
    operations: z.array(PeerOperationSchema).max(500_000),
  })
  .strict();

export type PeerReportBody = z.infer<typeof PeerReportBodySchema>;
export type PeerClinic = z.infer<typeof PeerClinicSchema>;
export type PeerOperation = z.infer<typeof PeerOperationSchema>;
export type PeerReportFile = { sha256: string; body: PeerReportBody };

export const peerReportSha256 = (body: unknown): string => createHash('sha256').update(JSON.stringify(body)).digest('hex');

const FORBIDDEN_KEY = /(secret|passw|token|private|pem|apikey|api_key|authorization|credential|signing)/i;
const FORBIDDEN_VALUE = /(-----BEGIN [A-Z ]*KEY-----|\bwhsec_[A-Za-z0-9_]+|\bBearer\s+[A-Za-z0-9._-]{10,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.)/;

/** Paths (as dotted strings) at which the body looks like it carries a secret: a credential-like key name or a PEM / token-shaped value. */
export function findSecretLikeContent(value: unknown, trail = '$'): string[] {
  const hits: string[] = [];
  if (typeof value === 'string') {
    if (FORBIDDEN_VALUE.test(value)) hits.push(`${trail} (secret-shaped value)`);
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => hits.push(...findSecretLikeContent(v, `${trail}[${i}]`)));
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEY.test(k)) hits.push(`${trail}.${k} (secret-like key)`);
      hits.push(...findSecretLikeContent(v, `${trail}.${k}`));
    }
  }
  return hits;
}

export class PeerReportError extends Error {
  constructor(public readonly code: string, message: string) {
    super(`${code}: ${message}`);
  }
}

/** Parse + verify an in-memory envelope: shape, digest, optional pinned digest, no secret-like content. */
export function parsePeerReport(raw: unknown, expectedSha256?: string): PeerReportFile {
  const shell = z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), body: PeerReportBodySchema }).strict().safeParse(raw);
  if (!shell.success) throw new PeerReportError('PEER_REPORT_SHAPE', `invalid shape (${shell.error.issues.slice(0, 5).map((i) => i.path.join('.') || '(root)').join(', ')})`);
  // The digest is over the body AS WRITTEN (insertion order of the file), not over the schema-reordered copy.
  const rawBody = (raw as { body?: unknown }).body;
  if (peerReportSha256(rawBody) !== shell.data.sha256) throw new PeerReportError('PEER_REPORT_TAMPERED', 'integrity check failed (sha256 of the body does not match)');
  if (expectedSha256 && expectedSha256.toLowerCase() !== shell.data.sha256) throw new PeerReportError('PEER_REPORT_DIGEST_MISMATCH', 'sha256 differs from the pinned --peer-report-sha256');
  const secrets = findSecretLikeContent(shell.data.body);
  if (secrets.length > 0) throw new PeerReportError('PEER_REPORT_SECRET_CONTENT', `refusing a report that looks like it carries secrets: ${secrets.slice(0, 3).join('; ')}`);
  return shell.data;
}

export function loadPeerReportFile(file: string, expectedSha256?: string): PeerReportFile {
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    throw new PeerReportError('PEER_REPORT_UNREADABLE', 'the file cannot be read');
  }
  if (size > PEER_REPORT_MAX_BYTES) throw new PeerReportError('PEER_REPORT_TOO_LARGE', `the file is larger than ${PEER_REPORT_MAX_BYTES} bytes`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new PeerReportError('PEER_REPORT_UNREADABLE', 'the file is not valid JSON');
  }
  return parsePeerReport(raw, expectedSha256);
}
