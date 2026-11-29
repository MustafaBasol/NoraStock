/**
 * Integration link lifecycle: suspension, resumption, integration-wide
 * session revocation. Kept in one module so the owner route
 * (linkCodeRoutes) and platform admin (integration disable) apply the same
 * rules.
 *
 * Suspension of a tenant link:
 *  - status → SUSPENDED (federation/launch/token/feed refuse it),
 *  - every FEDERATED and DELEGATED session of that integration held by a member
 *    of the organization is revoked,
 *  - the organization's federated memberships (users with an ExternalIdentity
 *    of this integration) are set DISABLED, each with an audit marker row
 *    `member.disabled_by_integration_suspension`.
 * Reactivation is explicit: `resumeTenantLink` (owner, audited) flips the link
 * back to ACTIVE; a later successful assertion exchange re-enables a DISABLED
 * federated membership ONLY when its latest audit row is that suspension marker
 * (see `reactivateIfSuspendedByIntegration`) — a membership an administrator
 * disabled or removed stays disabled.
 */
import type { Tx } from '../db.js';
import prisma from '../db.js';
import { writeAuditLogInTx, type AuditInput } from '../audit/auditLog.js';

export const MEMBER_SUSPENSION_MARKER = 'member.disabled_by_integration_suspension';
export const MEMBER_REACTIVATION_MARKER = 'member.reactivated_by_integration';

type Actor = Pick<AuditInput, 'actorUserId' | 'actorType' | 'integrationId' | 'ip' | 'userAgent' | 'requestId'>;

/** Revoke every non-revoked session (FEDERATED and DELEGATED) of `integrationId`, optionally only for `userIds`. */
export async function revokeIntegrationSessions(tx: Pick<Tx, 'authSession'>, integrationId: string, userIds?: string[]): Promise<number> {
  const res = await tx.authSession.updateMany({
    where: { integrationId, revokedAt: null, kind: { in: ['FEDERATED', 'DELEGATED', 'SERVICE'] }, ...(userIds ? { userId: { in: userIds } } : {}) },
    data: { revokedAt: new Date() },
  });
  return res.count;
}

/** Revoke every live SERVICE session bound to one tenant link (service sessions are not tied to a member). */
export async function revokeServiceSessions(tx: Pick<Tx, 'authSession'>, tenantLinkId: string): Promise<number> {
  return (await tx.authSession.updateMany({ where: { tenantLinkId, kind: 'SERVICE', revokedAt: null }, data: { revokedAt: new Date() } })).count;
}

/** Per-link switch for SERVICE (background) access. Disabling revokes the link's live service sessions at once. */
export async function setServiceAccess(organizationId: string, integrationId: string, enabled: boolean, actor: Actor): Promise<{ found: boolean; sessionsRevoked: number }> {
  return prisma.$transaction(async (tx) => {
    const link = await tx.integrationTenantLink.findUnique({ where: { integrationId_organizationId: { integrationId, organizationId } } });
    if (!link) return { found: false, sessionsRevoked: 0 };
    await tx.integrationTenantLink.update({ where: { id: link.id }, data: { serviceAccessEnabled: enabled } });
    const sessionsRevoked = enabled ? 0 : await revokeServiceSessions(tx, link.id);
    await writeAuditLogInTx(tx, {
      ...actor,
      organizationId,
      action: enabled ? 'integration.service_access.enabled' : 'integration.service_access.disabled',
      entityType: 'IntegrationTenantLink',
      entityId: link.id,
      metadata: { integrationId, sessionsRevoked },
    });
    return { found: true, sessionsRevoked };
  });
}

export async function suspendTenantLink(organizationId: string, integrationId: string, actor: Actor): Promise<{ found: boolean; membershipsDisabled: number; sessionsRevoked: number }> {
  return prisma.$transaction(async (tx) => {
    const link = await tx.integrationTenantLink.findUnique({ where: { integrationId_organizationId: { integrationId, organizationId } } });
    if (!link) return { found: false, membershipsDisabled: 0, sessionsRevoked: 0 };
    await tx.integrationTenantLink.update({ where: { id: link.id }, data: { status: 'SUSPENDED' } });

    const members = await tx.membership.findMany({ where: { organizationId }, select: { id: true, userId: true, status: true } });
    const memberUserIds = members.map((m) => m.userId);
    const sessionsRevoked =
      (await revokeIntegrationSessions(tx, integrationId, memberUserIds)) + (await revokeServiceSessions(tx, link.id));

    const identities = await tx.externalIdentity.findMany({ where: { integrationId, userId: { in: memberUserIds } }, select: { userId: true } });
    const federated = new Set(identities.map((i) => i.userId));
    const toDisable = members.filter((m) => federated.has(m.userId) && m.status === 'ACTIVE');
    for (const m of toDisable) {
      await tx.membership.update({ where: { id: m.id }, data: { status: 'DISABLED' } });
      await writeAuditLogInTx(tx, { ...actor, organizationId, action: MEMBER_SUSPENSION_MARKER, entityType: 'Membership', entityId: m.id, metadata: { userId: m.userId, integrationId } });
    }
    await writeAuditLogInTx(tx, {
      ...actor,
      organizationId,
      action: 'integration.link.suspended',
      entityType: 'IntegrationTenantLink',
      entityId: integrationId,
      metadata: { membershipsDisabled: toDisable.length, sessionsRevoked },
    });
    return { found: true, membershipsDisabled: toDisable.length, sessionsRevoked };
  });
}

export async function resumeTenantLink(organizationId: string, integrationId: string, actor: Actor): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const link = await tx.integrationTenantLink.findUnique({ where: { integrationId_organizationId: { integrationId, organizationId } } });
    if (!link) return false;
    if (link.status !== 'ACTIVE') {
      await tx.integrationTenantLink.update({ where: { id: link.id }, data: { status: 'ACTIVE' } });
      await writeAuditLogInTx(tx, { ...actor, organizationId, action: 'integration.link.resumed', entityType: 'IntegrationTenantLink', entityId: integrationId });
    }
    return true;
  });
}

/**
 * Called by federation with an ACTIVE link: a DISABLED membership is re-enabled
 * only if it was disabled by the suspension of this very integration link
 * (latest audit row for the membership is the suspension marker). Audited.
 */
export async function reactivateIfSuspendedByIntegration(
  tx: Tx,
  membership: { id: string; organizationId: string; userId: string; status: string },
  integrationId: string,
): Promise<boolean> {
  if (membership.status === 'ACTIVE') return true;
  const latest = await tx.auditLog.findFirst({
    where: { organizationId: membership.organizationId, entityType: 'Membership', entityId: membership.id },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { action: true, integrationId: true, metadata: true },
  });
  const meta = (latest?.metadata ?? {}) as { integrationId?: string };
  if (!latest || latest.action !== MEMBER_SUSPENSION_MARKER || meta.integrationId !== integrationId) return false;
  await tx.membership.update({ where: { id: membership.id }, data: { status: 'ACTIVE' } });
  await writeAuditLogInTx(tx, {
    organizationId: membership.organizationId,
    actorType: 'INTEGRATION',
    integrationId,
    action: MEMBER_REACTIVATION_MARKER,
    entityType: 'Membership',
    entityId: membership.id,
    metadata: { userId: membership.userId },
  });
  return true;
}
