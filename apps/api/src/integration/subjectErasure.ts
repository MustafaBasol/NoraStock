/**
 * KVKK/GDPR erasure of an opaque subject reference under APPEND-ONLY ledgers.
 *
 * InventoryCustodyEvent (and AuditLog/InventoryTransaction) reject UPDATE and
 * DELETE by trigger, so erasing a ref by nulling it is impossible and deleting
 * custody events would destroy recall/traceability evidence. Approach
 * (crypto-shredding-by-redaction): each erasure is RECORDED as a row of the
 * dedicated `SubjectErasure(organizationId, subjectHash, integrationId)` table
 * (unique per organization+hash, so recording is idempotent) and EVERY
 * reader/exporter of `subjectRef` passes it through
 * `redactSubjectRef(ref, await loadErasedSubjectHashes(organizationId))`,
 * which returns null for erased refs. The raw ref stays in the append-only row
 * (opaque, pseudonymous, no identity) but is never served again.
 * An erasure without an organization scope fans out to every organization
 * linked to the integration (one row per organization).
 */
import { createHash } from 'node:crypto';
import prisma, { type Tx } from '../db.js';

export const SUBJECT_ERASED_EVENT = 'subject.erased';

export function hashSubjectRef(subjectRef: string): string {
  return createHash('sha256').update(`subject:${subjectRef}`).digest('hex');
}

/** Idempotently record an erasure for each organization id. Returns the number of NEW rows. */
export async function recordSubjectErasure(organizationIds: readonly string[], subjectRef: string, integrationId: string | null, db: Pick<Tx, 'subjectErasure'> = prisma): Promise<number> {
  if (organizationIds.length === 0) return 0;
  const subjectHash = hashSubjectRef(subjectRef);
  const res = await db.subjectErasure.createMany({
    data: organizationIds.map((organizationId) => ({ organizationId, subjectHash, integrationId })),
    skipDuplicates: true,
  });
  return res.count;
}

export async function loadErasedSubjectHashes(organizationId: string): Promise<Set<string>> {
  const rows = await prisma.subjectErasure.findMany({ where: { organizationId }, select: { subjectHash: true } });
  return new Set(rows.map((r) => r.subjectHash));
}

/** null for an erased (or empty) ref. Apply in every read, export and webhook projection of subjectRef. */
export function redactSubjectRef(subjectRef: string | null | undefined, erased: ReadonlySet<string>): string | null {
  if (!subjectRef) return null;
  return erased.has(hashSubjectRef(subjectRef)) ? null : subjectRef;
}

export async function isSubjectErased(organizationId: string, subjectRef: string | null | undefined): Promise<boolean> {
  if (!subjectRef) return false;
  const row = await prisma.subjectErasure.findUnique({
    where: { organizationId_subjectHash: { organizationId, subjectHash: hashSubjectRef(subjectRef) } },
    select: { id: true },
  });
  return row !== null;
}
