/**
 * NoraMedi-managed access state (contract 1.4.0).
 *
 * NoraMedi is authoritative for whether ITS clinics (NoraStock sites) and ITS users (ExternalIdentity subjects) may use NoraStock through
 * the integration. The decision is stored per (integration, kind, externalRef) in IntegrationRemoteState, ordered by a per-target
 * monotonically increasing `version`, and enforced on EVERY request by the helpers below (no grace until a session expires).
 *
 * It never changes the NoraStock owner's state: IntegrationTenantLink.status, Organization.status, subscriptions/entitlements, native
 * memberships, native sessions and API keys are not touched, and another integration's rows are never read or written (every query is
 * scoped by the verified integration id). Revocation of already-issued sessions is a belt-and-braces step on top of the per-request checks.
 */
import { randomUUID } from 'node:crypto';
import type { IntegrationClient, Prisma } from '@prisma/client';
import type { RemoteSiteStateList, RemoteStateRequest, RemoteStateResponse } from '@norastock/contracts';
import prisma, { type Tx } from '../db.js';
import { conflict, forbidden } from '../http/errors.js';
import { writeAuditLogInTx } from '../audit/auditLog.js';

type Db = Pick<Tx, 'integrationRemoteState' | 'integrationSiteLink' | 'externalIdentity'> | typeof prisma;

export const SITE_KIND = 'SITE';
export const SUBJECT_KIND = 'SUBJECT';

// ── Enforcement helpers ─────────────────────────────────────────────────────

/** Subset of `siteIds` (NoraStock site ids) that NoraMedi has SUSPENDED for this integration. Scoped by integration; empty input -> empty set. */
export async function suspendedSiteIds(integrationId: string, siteIds: readonly string[], db: Db = prisma): Promise<Set<string>> {
  if (siteIds.length === 0) return new Set();
  const links = await db.integrationSiteLink.findMany({ where: { integrationId, siteId: { in: [...siteIds] } }, select: { siteId: true, externalSiteId: true } });
  if (links.length === 0) return new Set();
  const rows = await db.integrationRemoteState.findMany({
    where: { integrationId, kind: SITE_KIND, state: 'SUSPENDED', externalRef: { in: links.map((l) => l.externalSiteId) } },
    select: { externalRef: true },
  });
  const suspendedExternal = new Set(rows.map((r) => r.externalRef));
  return new Set(links.filter((l) => suspendedExternal.has(l.externalSiteId)).map((l) => l.siteId));
}

export async function isSiteSuspendedForIntegration(integrationId: string, siteId: string, db: Db = prisma): Promise<boolean> {
  return (await suspendedSiteIds(integrationId, [siteId], db)).has(siteId);
}

/** By NoraMedi subject (user id) — used by the assertion exchange before any local user row is written. */
export async function isSubjectDisabledByRef(integrationId: string, externalSubject: string, db: Db = prisma): Promise<boolean> {
  const row = await db.integrationRemoteState.findUnique({
    where: { integrationId_kind_externalRef: { integrationId, kind: SUBJECT_KIND, externalRef: externalSubject } },
    select: { state: true },
  });
  return row?.state === 'DISABLED';
}

/** By NoraStock user id: the user's ExternalIdentity of THIS integration -> its externalSubject -> SUBJECT row DISABLED. */
export async function isSubjectDisabled(integrationId: string, userId: string, db: Db = prisma): Promise<boolean> {
  const identities = await db.externalIdentity.findMany({ where: { integrationId, userId }, select: { externalSubject: true } });
  if (identities.length === 0) return false;
  const row = await db.integrationRemoteState.findFirst({
    where: { integrationId, kind: SUBJECT_KIND, state: 'DISABLED', externalRef: { in: identities.map((i) => i.externalSubject) } },
    select: { id: true },
  });
  return row !== null;
}

export type FederatedSiteLinkState = { siteId: string; suspended: boolean; active: boolean };

/**
 * Every IntegrationSiteLink of every integration through which `userId` is federated for `organizationId` (ExternalIdentity of the
 * integration AND the integration is linked to the organization), with: `suspended` = NoraMedi suspended that site, `active` = the tenant
 * link and the integration are ACTIVE. Native users (no ExternalIdentity) get an empty list, so their access is never affected.
 */
export async function federatedSiteLinkStates(userId: string, organizationId: string): Promise<FederatedSiteLinkState[]> {
  const rows = await prisma.$queryRaw<Array<{ siteId: string; suspended: boolean; active: boolean }>>`
    SELECT DISTINCT l."siteId" AS "siteId",
           (r."id" IS NOT NULL) AS "suspended",
           (t."status" = 'ACTIVE' AND c."status" = 'ACTIVE') AS "active"
      FROM "ExternalIdentity" e
      JOIN "IntegrationClient" c ON c."id" = e."integrationId"
      JOIN "IntegrationTenantLink" t ON t."integrationId" = e."integrationId" AND t."organizationId" = ${organizationId}
      JOIN "IntegrationSiteLink" l ON l."tenantLinkId" = t."id"
      LEFT JOIN "IntegrationRemoteState" r
        ON r."integrationId" = l."integrationId" AND r."kind" = 'SITE' AND r."externalRef" = l."externalSiteId" AND r."state" = 'SUSPENDED'
     WHERE e."userId" = ${userId}`;
  return rows;
}

/**
 * Subset of `userIds` that NoraMedi disabled (any integration the user is federated through) or that are federated for `organizationId` through an
 * integration that suspended `siteId`. Used by directories / custodian validation so such users are not offered or accepted as site staff.
 * Native users (no ExternalIdentity) are never returned.
 */
export async function usersBlockedAtSite(userIds: readonly string[], organizationId: string, siteId: string): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const rows = await prisma.$queryRaw<Array<{ userId: string }>>`
    SELECT DISTINCT e."userId" AS "userId"
      FROM "ExternalIdentity" e
     WHERE e."userId" = ANY(${[...userIds]}::text[])
       AND (
         EXISTS (SELECT 1 FROM "IntegrationRemoteState" r
                  WHERE r."integrationId" = e."integrationId" AND r."kind" = 'SUBJECT' AND r."externalRef" = e."externalSubject" AND r."state" = 'DISABLED')
         OR EXISTS (SELECT 1 FROM "IntegrationTenantLink" t
                      JOIN "IntegrationSiteLink" l ON l."tenantLinkId" = t."id" AND l."siteId" = ${siteId}
                      JOIN "IntegrationRemoteState" r ON r."integrationId" = l."integrationId" AND r."kind" = 'SITE' AND r."externalRef" = l."externalSiteId" AND r."state" = 'SUSPENDED'
                     WHERE t."integrationId" = e."integrationId" AND t."organizationId" = ${organizationId})
       )`;
  return new Set(rows.map((r) => r.userId));
}

/** Sites of `organizationId` at which a federated user is denied because NoraMedi suspended them (any integration the user is federated through). */
export function suspendedSitesOf(states: readonly FederatedSiteLinkState[]): Set<string> {
  return new Set(states.filter((s) => s.suspended).map((s) => s.siteId));
}

// ── State write (POST /state) ───────────────────────────────────────────────

type StateRow = { id: string; state: string; version: number; externalOrganizationId: string | null; reasonCode: string };

/**
 * Apply one state decision with version CAS inside ONE transaction. Outcomes: APPLIED (new row / higher version), DUPLICATE (same version +
 * same state), STALE (lower version; response carries the STORED state), 409 STATE_VERSION_CONFLICT (same version, different state),
 * 403 SITE_ORGANIZATION_MISMATCH (site bound to another NoraMedi organization; nothing written).
 */
export async function applyRemoteState(client: Pick<IntegrationClient, 'id'>, body: RemoteStateRequest): Promise<RemoteStateResponse> {
  const site = body.kind === 'site';
  const kind = site ? SITE_KIND : SUBJECT_KIND;
  const externalRef = site ? body.externalSiteId : body.externalSubject;
  const externalOrganizationId = site ? body.externalOrganizationId : null;

  if (site) {
    const link = await prisma.integrationSiteLink.findUnique({ where: { integrationId_externalSiteId: { integrationId: client.id, externalSiteId: externalRef } }, include: { tenantLink: { select: { externalOrganizationId: true } } } });
    if (link && link.tenantLink.externalOrganizationId !== body.externalOrganizationId) throw forbidden('SITE_ORGANIZATION_MISMATCH', 'The site belongs to another organization');
  }

  return prisma.$transaction(async (tx) => {
    // Insert-if-absent (serialises concurrent first writers on the unique key), then lock the row for the CAS.
    const inserted = await tx.$queryRaw<Array<{ id: string }>>`
      INSERT INTO "IntegrationRemoteState" ("id", "integrationId", "kind", "externalRef", "externalOrganizationId", "state", "version", "reasonCode", "updatedAt")
      VALUES (${randomUUID()}, ${client.id}, ${kind}, ${externalRef}, ${externalOrganizationId}, ${body.state}, ${body.version}, ${body.reasonCode}, now())
      ON CONFLICT ("integrationId", "kind", "externalRef") DO NOTHING
      RETURNING "id"`;
    let rowId: string;
    let previousVersion: number | null = null;
    if (inserted.length === 1) {
      rowId = inserted[0]!.id;
    } else {
      const locked = await tx.$queryRaw<StateRow[]>`
        SELECT "id", "state", "version", "externalOrganizationId", "reasonCode" FROM "IntegrationRemoteState"
         WHERE "integrationId" = ${client.id} AND "kind" = ${kind} AND "externalRef" = ${externalRef} FOR UPDATE`;
      const cur = locked[0];
      if (!cur) throw new Error('IntegrationRemoteState row vanished under lock');
      if (site && cur.externalOrganizationId !== externalOrganizationId) {
        // The row was bound (before the site was linked) to another organization. If the site is NOW linked under the organization of this request,
        // the live link is the authority: rebind the row (audited; the version CAS below still decides the state). Otherwise refuse.
        const live = await tx.integrationSiteLink.findUnique({ where: { integrationId_externalSiteId: { integrationId: client.id, externalSiteId: externalRef } }, include: { tenantLink: { select: { externalOrganizationId: true, organizationId: true } } } });
        if (!live || live.tenantLink.externalOrganizationId !== externalOrganizationId) throw forbidden('SITE_ORGANIZATION_MISMATCH', 'The site belongs to another organization');
        await tx.integrationRemoteState.update({ where: { id: cur.id }, data: { externalOrganizationId } });
        await writeAuditLogInTx(tx, {
          organizationId: live.tenantLink.organizationId,
          actorType: 'INTEGRATION',
          integrationId: client.id,
          action: 'integration.site.state.rebound',
          entityType: 'IntegrationRemoteState',
          entityId: cur.id,
          metadata: { version: cur.version, state: cur.state } as Prisma.InputJsonValue,
        });
      }
      if (body.version < cur.version) return { status: 'STALE' as const, kind: body.kind, state: cur.state, version: cur.version, sessionsRevoked: 0 };
      if (body.version === cur.version) {
        if (body.state === cur.state) return { status: 'DUPLICATE' as const, kind: body.kind, state: cur.state, version: cur.version, sessionsRevoked: 0 };
        throw conflict('STATE_VERSION_CONFLICT', 'The same version was already recorded with a different state');
      }
      await tx.integrationRemoteState.update({ where: { id: cur.id }, data: { state: body.state, version: body.version, reasonCode: body.reasonCode } });
      rowId = cur.id;
      previousVersion = cur.version;
    }

    let sessionsRevoked = 0;
    let organizationId: string | null = null;
    const now = new Date();
    if (site) {
      const link = await tx.integrationSiteLink.findUnique({ where: { integrationId_externalSiteId: { integrationId: client.id, externalSiteId: externalRef } }, include: { tenantLink: { select: { organizationId: true } } } });
      organizationId = link?.tenantLink.organizationId ?? null;
      if (body.state === 'SUSPENDED' && link) {
        // DELEGATED / FEDERATED sessions are cut by the per-request checks; SERVICE sessions are additionally revoked outright.
        sessionsRevoked = (await tx.authSession.updateMany({
          where: { integrationId: client.id, kind: 'SERVICE', revokedAt: null, serviceSiteIds: { has: link.siteId } },
          data: { revokedAt: now },
        })).count;
      }
    } else if (body.state === 'DISABLED' || body.revokeSessions) {
      const identities = await tx.externalIdentity.findMany({ where: { integrationId: client.id, externalSubject: externalRef }, select: { userId: true } });
      if (identities.length > 0) {
        sessionsRevoked = (await tx.authSession.updateMany({
          where: { integrationId: client.id, kind: { in: ['FEDERATED', 'DELEGATED'] }, revokedAt: null, userId: { in: identities.map((i) => i.userId) } },
          data: { revokedAt: now },
        })).count;
      }
    }

    await writeAuditLogInTx(tx, {
      organizationId,
      actorType: 'INTEGRATION',
      integrationId: client.id,
      action: site ? 'integration.site.state' : 'integration.subject.state',
      entityType: 'IntegrationRemoteState',
      entityId: rowId,
      // ids / codes only: no names, no e-mail
      metadata: { state: body.state, version: body.version, reasonCode: body.reasonCode, sessionsRevoked, previousVersion } as Prisma.InputJsonValue,
    });
    return { status: 'APPLIED' as const, kind: body.kind, state: body.state, version: body.version, sessionsRevoked };
  });
}

// ── State read (GET /state) ─────────────────────────────────────────────────

/** Every linked site of the integration's tenant link for `externalOrganizationId` (default ACTIVE / version 0) + unlinked SITE rows of that organization. Null = tenant not linked. */
export async function listRemoteSiteStates(integrationId: string, externalOrganizationId: string): Promise<RemoteSiteStateList | null> {
  const tenant = await prisma.integrationTenantLink.findUnique({ where: { integrationId_externalOrganizationId: { integrationId, externalOrganizationId } }, select: { id: true } });
  if (!tenant) return null;
  const siteLinks = await prisma.integrationSiteLink.findMany({ where: { integrationId, tenantLinkId: tenant.id }, select: { externalSiteId: true }, orderBy: { externalSiteId: 'asc' } });
  const linkedIds = siteLinks.map((l) => l.externalSiteId);
  const rows = await prisma.integrationRemoteState.findMany({
    where: { integrationId, kind: SITE_KIND, OR: [{ externalRef: { in: linkedIds } }, { externalOrganizationId }] },
    orderBy: { externalRef: 'asc' },
  });
  const byRef = new Map(rows.map((r) => [r.externalRef, r]));
  const sites: RemoteSiteStateList['sites'] = siteLinks.map((l) => {
    const r = byRef.get(l.externalSiteId);
    return { externalSiteId: l.externalSiteId, state: (r?.state as 'ACTIVE' | 'SUSPENDED' | undefined) ?? 'ACTIVE', version: r?.version ?? 0, linked: true };
  });
  const linked = new Set(linkedIds);
  for (const r of rows) {
    if (!linked.has(r.externalRef) && r.externalOrganizationId === externalOrganizationId) sites.push({ externalSiteId: r.externalRef, state: r.state as 'ACTIVE' | 'SUSPENDED', version: r.version, linked: false });
  }
  return { sites };
}
