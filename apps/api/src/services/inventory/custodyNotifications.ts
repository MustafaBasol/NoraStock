// Ported from NoraMedi server/src/services/inventory/custodyNotifications.ts @35fe2b53 — createTargetedNotification → createNotification (externalId kept in data for retry-safety); recipient role from Membership/SiteAccess.
/**
 * custodyNotifications.ts — EPIC-05-NOTIF-001.
 *
 * Turns a SUCCESSFUL canonical custody transition into one targeted in-app
 * notification for the person who now has the parcels.
 *
 * ── Boundary ───────────────────────────────────────────────────────────────
 * This module is the inventory domain's only knowledge of notifications, and
 * it reaches the notification domain exclusively through its application
 * service (services/notifications.ts (createNotification)). It never imports
 * or touches `prisma.notification` — ADR-015 prohibits a direct cross-domain
 * repository shortcut.
 *
 * ── It never changes custody ───────────────────────────────────────────────
 * Nothing here mutates a custody record or writes an InventoryCustodyEvent.
 * The custody state machine remains the single authority; this is an
 * after-the-fact nudge. It is invoked only AFTER the transition's transaction
 * has committed, only for the parcels that actually succeeded, and it cannot
 * throw an infrastructure error back into the caller — a failed notification
 * must never roll back or fail a completed physical hand-off.
 *
 * ── Which transitions notify ───────────────────────────────────────────────
 * TRANSFER (warehouse -> staff) and HANDOVER (-> practitioner) only. Those are
 * the two flows with an unambiguous individual recipient who did not act
 * themselves. Deliberately silent:
 *   - accept: the recipient performed it; telling them what they just did is
 *     spam.
 *   - return (initiate/receive), consume, loss: the "recipient" is the
 *     warehouse as an organisation, not a person. The task contract asks for
 *     meaningful flows only, and a site-wide row would defeat the point of
 *     a targeted notification.
 * A batch is aggregated into ONE notification rather than one per parcel.
 *
 * ── KVKK / data minimisation ───────────────────────────────────────────────
 * The recipient may be WAREHOUSE_STAFF or an ASSISTANT courier, roles with no
 * patient or cost permission whatsoever. The body therefore carries ONLY
 * inventory facts: how many parcels, and the item names of the things now in
 * their hands. Never a patient name, never a treatment, never a quantity of
 * money, never a unit cost. notificationService.assertMinimalPayload() is a
 * second, runtime backstop over exactly that.
 *
 * ── Destination is role-aware, not kind-aware (EPIC-05-UX-CONV-001 hotfix) ──
 * `WAREHOUSE_STAFF` is a legitimate TRANSFER recipient (the transfer target
 * picker lists any site staff member — see CustodyTransferModal.tsx), but
 * WAREHOUSE_STAFF's permission matrix (server/src/utils/inventoryPermissions.ts)
 * deliberately does NOT hold `inventory.assigned.read`: US-05.5 designs "my
 * custody" as the practitioner/courier's personal holding view (PRACTITIONER,
 * ASSISTANT), while a warehouse role's operational view of what it holds is
 * the Custody Board (`inventory.location.read`, which every custody-visible
 * role holds). Linking every recipient to `/inventory/my-custody` therefore
 * 404/403'd for a WAREHOUSE_STAFF recipient — a contract mismatch between the
 * notification and the permission matrix, not a bug in either one alone.
 * `custodyNotificationLinkForRole()` resolves it structurally: send the
 * recipient to their own custody list when they can actually open it, and to
 * the shared board when they hold `inventory.location.read` instead. This is
 * deliberately NOT keyed off `CustodyAssignmentKind` — a TRANSFER recipient
 * can hold `assigned.read` (e.g. a PRACTITIONER) and a future flow could hand a
 * HANDOVER to a role that doesn't, so the decision must follow the
 * recipient's actual permission.
 *
 * ── The exhaustive third tier (PR #555 controller review) ──────────────────
 * The picker that feeds a TRANSFER
 * (services/users/clinicStaffDirectory.ts) is DELIBERATELY not role-filtered
 * — its header comment and assertCustodianInSite() in custodyService.ts
 * agree the only recipient rule is "active in this site", never a role
 * check. That means FRONT_DESK and FINANCE are legal recipients too, and
 * neither holds `inventory.assigned.read` OR `inventory.location.read` — the
 * two-tier logic above sent them to the Custody Board, which 403'd exactly
 * like the WAREHOUSE_STAFF bug this hotfix already fixed once. Widening
 * either permission to "fix" the navigation would violate minimum-privilege
 * for a role that never asked for inventory custody visibility (see
 * RECEPTIONIST_PERMISSIONS / BILLING_PERMISSIONS in inventoryPermissions.ts).
 * Instead, a role holding neither permission is sent to
 * `GET /inventory/custody/assigned-to-me/:id` — an ownership-scoped detail
 * route (routes/inventoryCustody.ts) that requires no inventory.* permission
 * at all, only that the caller IS the record's custodianUserId. It is picked
 * per NOTIFICATION, not per parcel: a batch is one notification (see above),
 * so one representative record id (the lexicographically first of the
 * succeeded ids, matching custodyNotificationExternalId's own sort) is
 * embedded in the link.
 * An unresolved role (the recipient lost site access entirely) now also
 * falls through to this same ownership-scoped link rather than the board:
 * unlike the board or "my custody" list, this route never depends on role or
 * permission, only on the caller matching the record's custodianUserId, so it
 * cannot 403 for a reason a role-based fallback could.
 */

import prisma from '../../db.js';
import { safeErrorFields } from '../../utils/safeError.js';
import { createNotification } from '../notifications.js';
import { ORG_WIDE_ROLES, type StockRole } from '../../permissions/roles.js';
import { hasInventoryPermission } from '../../permissions/inventoryPermissions.js';

/** The custody flows that produce a targeted notification. */
export type CustodyAssignmentKind = 'TRANSFER' | 'HANDOVER';

/** Where a recipient holding `inventory.assigned.read` is sent — their own custody list. */
export const CUSTODY_NOTIFICATION_LINK = '/inventory/my-custody';

/**
 * Where a recipient WITHOUT `inventory.assigned.read` but WITH
 * `inventory.location.read` is sent instead — the shared Custody Board
 * (WAREHOUSE_STAFF/WAREHOUSE_MANAGER today).
 */
export const CUSTODY_BOARD_LINK = '/inventory/custody';

/**
 * Where a recipient holding NEITHER inventory permission is sent — an
 * ownership-scoped single-record detail route (FRONT_DESK/FINANCE today).
 * Never a permission-gated surface: `routes/inventoryCustody.ts`'s
 * `assigned-to-me/:id` handler authorizes purely on
 * `custodianUserId === caller`, so this link cannot 403 for lacking a role
 * permission the way the two links above can.
 */
export const CUSTODY_ASSIGNMENT_DETAIL_LINK_PREFIX = '/inventory/custody/assigned-to-me/';

/**
 * Pure decision: which link a recipient with this resolved canonical role
 * should be sent to, for this specific batch of succeeded custody record ids.
 *
 * `role` is `null` when it could not be resolved (e.g. the recipient no
 * longer has access to the site) — that now ALSO falls through to the
 * ownership-scoped detail link, since that route's authorization does not
 * depend on role or permission at all and therefore cannot 403 the way the
 * two role-gated links can.
 */
export function custodyNotificationLinkForRole(
  role: StockRole | null,
  custodyRecordIds: readonly string[],
): string {
  if (role && hasInventoryPermission(role, 'inventory.assigned.read')) {
    return CUSTODY_NOTIFICATION_LINK;
  }
  if (role && hasInventoryPermission(role, 'inventory.location.read')) {
    return CUSTODY_BOARD_LINK;
  }
  const [firstId] = [...custodyRecordIds].sort();
  return firstId ? `${CUSTODY_ASSIGNMENT_DETAIL_LINK_PREFIX}${firstId}` : CUSTODY_BOARD_LINK;
}

/**
 * Resolves the recipient's OWN effective canonical role for this site —
 * mirrors middleware/inventoryAuth.ts's requireInventoryPermission() branch
 * resolution, but for a user who is not the current request's caller.
 * Never throws; a resolution failure returns null and the caller fails to the
 * wider-audience link via custodyNotificationLinkForRole().
 */
async function resolveRecipientCanonicalRole(
  recipientUserId: string,
  siteId: string,
): Promise<StockRole | null> {
  const site = await prisma.site.findUnique({ where: { id: siteId }, select: { organizationId: true } });
  if (!site) return null;
  const membership = await prisma.membership.findUnique({
    where: { organizationId_userId: { organizationId: site.organizationId, userId: recipientUserId } },
    include: { siteAccess: { where: { siteId } } },
  });
  if (!membership || membership.status !== 'ACTIVE') return null;
  if (ORG_WIDE_ROLES.has(membership.role) || membership.allSites) return membership.role;
  return membership.siteAccess[0]?.role ?? null;
}

/** How many item names to name explicitly before collapsing into a count. */
export const MAX_NAMED_ITEMS = 2;

/**
 * Deterministic, retry-safe idempotency key.
 *
 * Built from the kind, the recipient, and the SORTED parcel ids, so a retried
 * request produces a byte-identical key and the upsert collapses it into the
 * same row instead of spamming. Sorting matters: the same assignment must not
 * yield two keys because the client happened to send the ids in another order.
 *
 * The recipient is part of the key, so re-assigning the same parcels to a
 * DIFFERENT person is a different key and therefore a different notification —
 * a targeted row can never change hands.
 */
export function custodyNotificationExternalId(
  kind: CustodyAssignmentKind,
  recipientUserId: string,
  custodyRecordIds: readonly string[],
): string {
  const sorted = [...custodyRecordIds].sort().join(',');
  return `custody-assign-${kind}-${recipientUserId}-${sorted}`;
}

/**
 * The notification body. Pure, so its data-minimisation properties are
 * unit-testable without a database.
 */
export function composeCustodyAssignmentBody(args: {
  kind: CustodyAssignmentKind;
  itemNames: readonly string[];
  parcelCount: number;
}): { title: string; subtitle: string | null } {
  const verb = args.kind === 'HANDOVER' ? 'Teslim bekliyor' : 'Yeni zimmet';
  const title =
    args.parcelCount === 1
      ? `${verb}: 1 parca`
      : `${verb}: ${args.parcelCount} parca`;

  const unique = [...new Set(args.itemNames.filter((n) => typeof n === 'string' && n.trim().length > 0))];
  if (unique.length === 0) return { title, subtitle: null };

  const named = unique.slice(0, MAX_NAMED_ITEMS).join(', ');
  const remaining = unique.length - Math.min(unique.length, MAX_NAMED_ITEMS);
  const subtitle = remaining > 0 ? `${named} +${remaining} kalem` : named;
  return { title, subtitle };
}

/**
 * Deliver the notification for a committed assignment.
 *
 * Callers pass ONLY the custody record ids whose transition SUCCEEDED. If that
 * list is empty nothing is sent — a failed transition never notifies.
 * Self-assignment is silent: an actor who moved parcels to themselves does not
 * need telling.
 *
 * Returns the notification id, or null when nothing was sent for any reason.
 * Never throws.
 */
export async function notifyCustodyAssignment(args: {
  siteId: string;
  recipientUserId: string;
  actorUserId: string;
  kind: CustodyAssignmentKind;
  succeededCustodyRecordIds: readonly string[];
}): Promise<{ id: string } | null> {
  try {
    const ids = args.succeededCustodyRecordIds;
    if (!args.siteId || !args.recipientUserId || ids.length === 0) return null;
    if (args.recipientUserId === args.actorUserId) return null;

    // Item names for the parcels now in the recipient's hands. Site-scoped
    // like every other read in this domain. Only `name` is selected — no cost
    // column is fetched, so this read cannot become a cost side channel.
    const rows = await prisma.inventoryCustodyRecord.findMany({
      where: { id: { in: [...ids] }, siteId: args.siteId },
      select: { item: { select: { name: true } } },
    });
    const itemNames = rows.map((r) => r.item?.name).filter((n): n is string => typeof n === 'string');

    const { title, subtitle } = composeCustodyAssignmentBody({
      kind: args.kind,
      itemNames,
      parcelCount: ids.length,
    });

    const recipientRole = await resolveRecipientCanonicalRole(args.recipientUserId, args.siteId);
    const link = custodyNotificationLinkForRole(recipientRole, ids);

    const site = await prisma.site.findUnique({ where: { id: args.siteId }, select: { organizationId: true } });
    if (!site) return null;
    const externalId = custodyNotificationExternalId(args.kind, args.recipientUserId, ids);

    // Retry-safe: a retried request collapses into the notification already sent for the same (kind, recipient, parcel ids).
    // (NoraMedi's createTargetedNotification upserted on externalId; NoraStock's notification table has no such unique key,
    // so the externalId lives in `data` and is looked up before creating.)
    const existing = await prisma.notification.findFirst({
      where: {
        organizationId: site.organizationId,
        userId: args.recipientUserId,
        type: 'inventory_custody_assigned',
        data: { path: ['externalId'], equals: externalId },
      },
      select: { id: true },
    });
    if (existing) return existing;

    await createNotification({
      organizationId: site.organizationId,
      siteId: args.siteId,
      userId: args.recipientUserId,
      type: 'inventory_custody_assigned',
      title,
      body: subtitle,
      data: { externalId, link },
    });
    return await prisma.notification.findFirst({
      where: { organizationId: site.organizationId, userId: args.recipientUserId, type: 'inventory_custody_assigned', data: { path: ['externalId'], equals: externalId } },
      select: { id: true },
      orderBy: { createdAt: 'desc' },
    });
  } catch (err) {
    // A notification must never surface as a custody failure.
    console.error('Custody assignment notification failed:', safeErrorFields(err));
    return null;
  }
}
