// Ported from NoraMedi server/src/services/inventory/custodyLinkageVisibility.ts @35fe2b53 — NoraMedi's clinical-record visibility
// checks (patient / case / procedure / appointment) are REMOVED: NoraStock stores opaque external references and validates only their
// shape. Who may READ linkage back stays gated by mayViewSubjectLinkage(role) (custody history / recall routes).
/**
 * custodyLinkageVisibility.ts — shape validation of the opaque linkage fields a custody CONSUME may carry.
 *
 * NoraStock never stores patient identity. An integrated product (e.g. NoraMedi) validates its own references BEFORE calling and
 * passes them through opaquely:
 *   subjectRef        pseudonymous subject (e.g. a patient token) — never resolvable by NoraStock
 *   externalSource    producing system (e.g. 'noramedi')
 *   externalRefType   kind of the referenced record (e.g. 'treatment_procedure')
 *   externalRefId     its opaque id
 *   externalGroupRef  opaque grouping (e.g. treatment case / work order)
 *   externalVisitRef  opaque visit / appointment reference
 *
 * This module adds NO authorization policy. `inventory.consume` authorizes drawing stock down; reading the linkage back is gated
 * separately by `mayViewSubjectLinkage` (OWNER / ORG_ADMIN / SITE_MANAGER / PRACTITIONER / FRONT_DESK / FINANCE; never
 * WAREHOUSE_*, ASSISTANT or VIEWER).
 */
import type { AuthPrincipal } from '../../auth/types.js';
import type { StockRole } from '../../utils/roles.js';

export const LINKAGE_FIELDS = [
  'subjectRef',
  'externalSource',
  'externalRefType',
  'externalRefId',
  'externalGroupRef',
  'externalVisitRef',
] as const;
export type LinkageField = (typeof LINKAGE_FIELDS)[number];

export const MAX_LINKAGE_REF_LENGTH = 200;

export type ConsumeLinkageRefs = { [K in LinkageField]?: string | null };

export type ConsumeLinkageVisibility =
  | { ok: true }
  | { ok: false; refused: 'LINKAGE'; field: LinkageField };

/** null/undefined/'' → absent. A non-string, or a string longer than 200 chars, is invalid. */
function shapeOk(v: unknown): boolean {
  if (v === undefined || v === null) return true;
  return typeof v === 'string' && v.length <= MAX_LINKAGE_REF_LENGTH;
}

/**
 * Pure shape check: every present linkage field must be a string of at most 200 characters. Returns the first offending
 * field. Empty strings are treated as absent by `normalizeLinkageRefs`.
 */
export function validateLinkageShape(linkage: Record<string, unknown>): { ok: true } | { ok: false; field: LinkageField } {
  for (const field of LINKAGE_FIELDS) {
    if (!shapeOk(linkage[field])) return { ok: false, field };
  }
  return { ok: true };
}

/** Trim and drop empties so the store holds `null` for "not provided". Assumes `validateLinkageShape` passed. */
export function normalizeLinkageRefs(linkage: Record<string, unknown>): Record<LinkageField, string | null> {
  const out = {} as Record<LinkageField, string | null>;
  for (const field of LINKAGE_FIELDS) {
    const v = linkage[field];
    const t = typeof v === 'string' ? v.trim() : '';
    out[field] = t.length > 0 ? t : null;
  }
  return out;
}

/**
 * Drop-in counterpart of NoraMedi's checkConsumeLinkageVisibility: with no clinical records to judge, the only refusal is a malformed
 * (non-string / over-long) reference. Never touches the database.
 */
export async function checkConsumeLinkageVisibility(
  _user: NonNullable<{ id: AuthPrincipal['id'] }>,
  _actor: { siteId: string; organizationId: string; actorUserId: string; actorRole: StockRole },
  linkage: Record<string, unknown>,
): Promise<ConsumeLinkageVisibility> {
  const shape = validateLinkageShape(linkage);
  if (!shape.ok) return { ok: false, refused: 'LINKAGE', field: shape.field };
  return { ok: true };
}
