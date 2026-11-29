/**
 * KVKK/GDPR erasure of an opaque subject reference under APPEND-ONLY ledgers.
 *
 * InventoryCustodyEvent (and AuditLog/InventoryTransaction) reject UPDATE and
 * DELETE by trigger, and the only bypass (`norastock.ledger_purge`) allows
 * DELETE only — erasing a ref by nulling it is therefore impossible, and
 * deleting custody events would destroy recall/traceability evidence.
 * Chosen approach (crypto-shredding-by-redaction): the erasure is RECORDED as
 * an InboxEvent(eventType 'subject.erased', resultRef = sha256(subjectRef),
 * organizationId = scoped org or NULL = every org linked to the integration)
 * and EVERY reader/exporter of `subjectRef` must pass it through
 * `redactSubjectRef(ref, await loadErasedSubjectHashes(organizationId))`,
 * returning null for erased refs. The raw ref stays in the append-only row
 * (opaque, pseudonymous, no identity) but is never served again; the hash
 * lookup is the only thing the erasure record contains.
 * Recommended hardening (schema change, see report): a dedicated
 * `SubjectErasure(organizationId, subjectHash, erasedAt)` table with an index.
 */
import { createHash } from 'node:crypto';
import prisma from '../db.js';

export const SUBJECT_ERASED_EVENT = 'subject.erased';

export function hashSubjectRef(subjectRef: string): string {
  return createHash('sha256').update(`subject:${subjectRef}`).digest('hex');
}

export async function loadErasedSubjectHashes(organizationId: string): Promise<Set<string>> {
  const links = await prisma.integrationTenantLink.findMany({ where: { organizationId }, select: { integrationId: true } });
  const rows = await prisma.inboxEvent.findMany({
    where: {
      eventType: SUBJECT_ERASED_EVENT,
      status: 'PROCESSED',
      resultRef: { not: null },
      OR: [{ organizationId }, { organizationId: null, integrationId: { in: links.map((l) => l.integrationId) } }],
    },
    select: { resultRef: true },
  });
  return new Set(rows.map((r) => r.resultRef!));
}

/** null for an erased (or empty) ref. Apply in every read, export and webhook projection of subjectRef. */
export function redactSubjectRef(subjectRef: string | null | undefined, erased: ReadonlySet<string>): string | null {
  if (!subjectRef) return null;
  return erased.has(hashSubjectRef(subjectRef)) ? null : subjectRef;
}
