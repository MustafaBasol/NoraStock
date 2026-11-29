// Ported from NoraMedi server/src/services/inventory/custodyHistoryVisibility.ts @35fe2b53 — role names mapped (CLINIC_MANAGER→SITE_MANAGER, DENTIST→PRACTITIONER, …); VIEWER sees only its own legs via the existing default scope.
/**
 * custodyHistoryVisibility.ts — EPIC-05-UX-CONV-001D.
 *
 * Who may read WHICH slices of an InventoryCustodyRecord's append-only
 * InventoryCustodyEvent chain. Pure decision logic, no Prisma, no I/O — the
 * same rationale as custodyStateMachine.ts: an authorization rule this
 * consequential must be exhaustively unit-testable without a database.
 *
 * The custody chain is minimum-necessary data, not a general site feed.
 * `GET /api/inventory/custody/:id` previously returned the last 100 events of
 * ANY record in the caller's site to ANY holder of `inventory.location.read`
 * — so a dentist who carried one implant for ten minutes could read the whole
 * subsequent chain of that parcel (who else held it, who consumed it, on
 * which patient), long after leaving custody. This module is the fix.
 *
 * Three scopes, assigned by the caller's CLINIC-EFFECTIVE role:
 *
 *   FULL_SITE       OWNER / ORG_ADMIN / SITE_MANAGER
 *                     The accepted broad site-scoped view. Still site
 *                     scoped — never cross-site.
 *
 *   OPERATIONAL       WAREHOUSE_MANAGER / WAREHOUSE_STAFF
 *                     Running the warehouse IS reading the custody chain, so
 *                     these roles see the whole chain for a record in their
 *                     site — but patient identity is never selected for them
 *                     (mayViewSubjectLinkage is false for both), and no cost
 *                     figure is selected for anyone here.
 *
 *   PARTICIPANT_ONLY  PRACTITIONER / ASSISTANT
 *                     Only events this user actually took part in: they held
 *                     it before (fromCustodianUserId), they hold/received it
 *                     (toCustodianUserId), or they performed the movement
 *                     (actorUserId). A past holder therefore sees the leg
 *                     where they received it and the leg where they handed it
 *                     on, and NOTHING that happened to the parcel afterwards.
 *
 *   NONE              Any role holding neither inventory.location.read nor
 *                     inventory.assigned.read. Unreachable through the route,
 *                     whose requireInventoryPermission gate rejects first;
 *                     present so this function is total and fails closed.
 *
 * The scope is applied as a Prisma WHERE clause, not as a post-fetch filter:
 * a PARTICIPANT_ONLY caller's `take` budget must not be spent on rows they
 * may not see, and the rows must never be materialised in the first place.
 *
 * Patient linkage and cost remain separately gated and are NOT relaxed by any
 * scope here: patient identity by mayViewSubjectLinkage(role), cost by
 * `inventory.cost.read`. A wider history scope never widens either.
 */

import type { StockRole } from '../../utils/roles.js';

export const CUSTODY_HISTORY_SCOPES = ['FULL_SITE', 'OPERATIONAL', 'PARTICIPANT_ONLY', 'NONE'] as const;
export type CustodyHistoryScope = (typeof CUSTODY_HISTORY_SCOPES)[number];

/** The three participation fields that make an event visible to a participant. */
export const CUSTODY_PARTICIPATION_FIELDS = ['fromCustodianUserId', 'toCustodianUserId', 'actorUserId'] as const;

/**
 * The caller's history scope for their site-effective role.
 *
 * Deliberately role-based, not permission-based: `inventory.location.read` is
 * held by every operational role including PRACTITIONER and ASSISTANT, so gating on
 * it alone is exactly the over-permissive behaviour this module exists to fix.
 * Kept in lockstep with ROLE_INVENTORY_PERMISSIONS in utils/inventoryPermissions.ts.
 */
export function custodyHistoryScopeForRole(role: StockRole): CustodyHistoryScope {
  switch (role) {
    case 'OWNER':
    case 'ORG_ADMIN':
    case 'SITE_MANAGER':
      return 'FULL_SITE';
    case 'WAREHOUSE_MANAGER':
    case 'WAREHOUSE_STAFF':
      return 'OPERATIONAL';
    case 'PRACTITIONER':
    case 'ASSISTANT':
      return 'PARTICIPANT_ONLY';
    // FRONT_DESK and FINANCE hold neither location.read nor assigned.read.
    default:
      return 'NONE';
  }
}

/** A minimal event shape — only the participation fields matter here. */
export type CustodyParticipationEvent = {
  fromCustodianUserId?: string | null;
  toCustodianUserId?: string | null;
  actorUserId?: string | null;
};

/**
 * Did this user take part in this event — as the previous holder, the new
 * holder, or the actor who performed it?
 */
export function isCustodyParticipant(event: CustodyParticipationEvent, viewerUserId: string): boolean {
  if (!viewerUserId) return false;
  return (
    event.fromCustodianUserId === viewerUserId ||
    event.toCustodianUserId === viewerUserId ||
    event.actorUserId === viewerUserId
  );
}

/**
 * The extra Prisma `where` predicate for a scope, to be ANDed with the
 * record + site scoping the caller already applies.
 *
 * `null`  -> no additional restriction (the whole record's chain).
 * object  -> an OR over the participation fields.
 * `false` -> match nothing; the caller must return an empty history.
 */
export function custodyHistoryWhere(
  scope: CustodyHistoryScope,
  viewerUserId: string,
):
  | null
  | false
  | { OR: Array<{ fromCustodianUserId: string } | { toCustodianUserId: string } | { actorUserId: string }> } {
  switch (scope) {
    case 'FULL_SITE':
    case 'OPERATIONAL':
      return null;
    case 'PARTICIPANT_ONLY':
      if (!viewerUserId) return false;
      return {
        OR: [
          { fromCustodianUserId: viewerUserId },
          { toCustodianUserId: viewerUserId },
          { actorUserId: viewerUserId },
        ],
      };
    case 'NONE':
    default:
      return false;
  }
}

/**
 * In-memory equivalent of custodyHistoryWhere(), for callers that already hold
 * a materialised list (and for tests to assert the two agree).
 */
export function filterCustodyHistory<T extends CustodyParticipationEvent>(
  events: readonly T[],
  scope: CustodyHistoryScope,
  viewerUserId: string,
): T[] {
  switch (scope) {
    case 'FULL_SITE':
    case 'OPERATIONAL':
      return [...events];
    case 'PARTICIPANT_ONLY':
      return events.filter((e) => isCustodyParticipant(e, viewerUserId));
    case 'NONE':
    default:
      return [];
  }
}
