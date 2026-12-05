/**
 * Tighten-only restore manifest.
 *
 * Exported from the NEWER / authoritative database (the live database BEFORE it is destroyed, or a scratch PITR to a later point) and
 * applied to the RESTORED database. It lists only RESTRICTIVE state (ids and states, never tokens, keys, hashes or personal data) and the
 * apply step can only move an entity from a more permissive to a less permissive state. Entities the restored database does not contain are
 * reported as `unmatched` (they cannot be re-created by a manifest), never as errors.
 *
 * Restrictive states (each mirrors an existing lifecycle code path):
 *  - IntegrationClient.status != ACTIVE            (platform disable)
 *  - IntegrationKey.status = RETIRED               (platform key retire route)
 *  - User.isActive = false                         (service identity / member deactivation)
 *  - IntegrationTenantLink status != ACTIVE or serviceAccessEnabled = false (owner suspend / service-access endpoints)
 *  - IntegrationSiteLink removed                   (unlinked clinic: restored site links not in the manifest's id set are removed)
 *  - effective entitlement denial per organization (OrganizationEntitlement.enabled = false, plan default, or a CANCELED subscription)
 *  - Organization.status SUSPENDED / CLOSED, and organizations purged by `tenant.purged` (applied as CLOSED; the purge itself must be re-run)
 *  - IntegrationRemoteState SITE SUSPENDED / SUBJECT DISABLED (NoraMedi-managed state)
 *  - revoked, unexpired AuthSession ids; revoked ApiKey ids; DISABLED Membership ids
 *  - F3 credentials / privileges: per user a sha256 FINGERPRINT of passwordHash (never the hash) + isPlatformAdmin; per membership role / allSites / siteIds.
 *    Apply: a fingerprint that differs forces a password reset (hash nulled), isPlatformAdmin true->false, a lower role (by ROLE_RANK), allSites true->false and
 *    SiteAccess rows the manifest does not list are removed. Nothing is ever raised.
 *  - F4: every listed membership / tenant link / signing key / client gets a protected AuditLog row (`recovery.fence.restriction_confirmed`) even when nothing
 *    changed, so federation (which reactivates a membership whose NEWEST audit row is the integration-suspension marker) can never undo a restriction the
 *    authoritative database holds. Memberships whose authoritative newest row IS the marker are listed in `reactivatableMemberships` and keep that property.
 *  - S4: strictly tighten-only: every state is validated against its enum and only moved to a MORE restrictive one (ACTIVE < SUSPENDED < REVOKED for links,
 *    ACTIVE < SUSPENDED < CLOSED for organizations); a state is never loosened, whatever the manifest says.
 */
import { createHash } from 'node:crypto';
import type { OrganizationStatus, Prisma } from '@prisma/client';
import { readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import type { Tx } from '../db.js';
import prisma from '../db.js';
import { MEMBER_SUSPENSION_MARKER } from '../integration/linkLifecycle.js';
import { ROLE_RANK, STOCK_ROLES } from '../permissions/roles.js';
import { resolveFeatures } from '../entitlements/entitlements.js';
import { FEATURE_KEYS } from '../entitlements/plans.js';
import { readDbState } from './dbState.js';
import { WatermarkSchema } from './ledger.js';

export const MANIFEST_KIND = 'norastock-restore-fence-manifest';

const ids = z.array(z.string().min(1).max(200));
/** Link states in increasing restrictiveness. REVOKED is reserved (no code path sets it today) so a future terminal state is tightened to, never from. */
const LINK_STATES = ['ACTIVE', 'SUSPENDED', 'REVOKED'] as const;
const LINK_RANK: Record<string, number> = { ACTIVE: 0, SUSPENDED: 1, REVOKED: 2 };
const ORG_RANK: Record<string, number> = { ACTIVE: 0, SUSPENDED: 1, CLOSED: 2 };
/** Every state whose restrictiveness is at least `target`'s: a row in one of these is NEVER touched. Anything else (including an unknown value) is tightened. */
const atLeast = (rank: Record<string, number>, target: string): string[] => Object.keys(rank).filter((k) => rank[k]! >= rank[target]!);
export const passwordFingerprint = (hash: string | null): string | null => (hash === null ? null : createHash('sha256').update(hash).digest('hex'));
export const ManifestBodySchema = z.object({
  v: z.literal(1),
  kind: z.literal(MANIFEST_KIND),
  createdAt: z.string(),
  source: z.object({ databaseOid: z.number().int(), systemIdentifier: z.string(), timelineId: z.number().int(), watermark: WatermarkSchema }),
  auditHighWater: z.object({ id: z.string().nullable(), createdAt: z.string().nullable() }),
  restrictive: z.object({
    integrationClients: z.array(z.object({ id: z.string(), status: z.enum(['DISABLED']) })),
    integrationKeys: ids,
    inactiveUsers: ids,
    tenantLinks: z.array(z.object({ id: z.string(), status: z.enum(LINK_STATES), serviceAccessEnabled: z.boolean() })),
    tenantLinkIds: ids,
    siteLinkIds: ids,
    entitlementDenials: z.array(z.object({ organizationId: z.string(), featureKey: z.string() })),
    canceledSubscriptions: ids,
    organizations: z.array(z.object({ id: z.string(), status: z.enum(['SUSPENDED', 'CLOSED']) })),
    purgedOrganizationIds: ids,
    remoteStates: z
      .array(z.object({ integrationId: z.string(), kind: z.enum(['SITE', 'SUBJECT']), externalRef: z.string(), state: z.enum(['SUSPENDED', 'DISABLED']), version: z.number().int() }))
      .refine((a) => a.every((s) => (s.kind === 'SITE' ? s.state === 'SUSPENDED' : s.state === 'DISABLED')), 'remoteStates: SITE is SUSPENDED, SUBJECT is DISABLED (restrictive states only)'),
    revokedSessions: ids,
    revokedApiKeys: ids,
    disabledMemberships: ids,
    /** F4: disabled memberships whose authoritative newest audit row is the integration-suspension marker (federation may reactivate them after the link resumes). */
    reactivatableMemberships: z.array(z.object({ id: z.string(), integrationId: z.string() })).default([]),
    /** F3 */
    credentials: z.array(z.object({ id: z.string(), passwordFingerprint: z.string().regex(/^[0-9a-f]{64}$/).nullable(), isPlatformAdmin: z.boolean() })).default([]),
    /** F3 */
    memberships: z.array(z.object({ id: z.string(), role: z.enum(STOCK_ROLES), allSites: z.boolean(), siteIds: ids })).default([]),
  }),
});
export type ManifestBody = z.infer<typeof ManifestBodySchema>;
export type ManifestFile = { sha256: string; body: ManifestBody };

export const sha256Of = (body: unknown) => createHash('sha256').update(JSON.stringify(body)).digest('hex');

/** Build the manifest from the database this process is connected to (read-only). */
export async function buildManifest(): Promise<ManifestFile> {
  const now = new Date();
  const source = await readDbState();
  const [clients, keys, users, links, siteLinks, orgs, subs, purged, remote, sessions, apiKeys, memberships, hw, allUsers, allMemberships] = await Promise.all([
    prisma.integrationClient.findMany({ where: { status: { not: 'ACTIVE' } }, select: { id: true, status: true } }),
    prisma.integrationKey.findMany({ where: { status: { not: 'ACTIVE' } }, select: { id: true } }),
    prisma.user.findMany({ where: { isActive: false }, select: { id: true } }),
    prisma.integrationTenantLink.findMany({ select: { id: true, status: true, serviceAccessEnabled: true } }),
    prisma.integrationSiteLink.findMany({ select: { id: true } }),
    prisma.organization.findMany({ select: { id: true, status: true } }),
    prisma.organizationSubscription.findMany({ where: { status: 'CANCELED' }, select: { organizationId: true } }),
    prisma.auditLog.findMany({ where: { action: 'tenant.purged', entityType: 'Organization' }, select: { entityId: true } }),
    prisma.integrationRemoteState.findMany({
      where: { OR: [{ kind: 'SITE', state: 'SUSPENDED' }, { kind: 'SUBJECT', state: 'DISABLED' }] },
      select: { integrationId: true, kind: true, externalRef: true, state: true, version: true },
    }),
    prisma.authSession.findMany({ where: { revokedAt: { not: null }, expiresAt: { gt: now } }, select: { id: true } }),
    prisma.apiKey.findMany({ where: { revokedAt: { not: null } }, select: { id: true } }),
    prisma.membership.findMany({ where: { status: 'DISABLED' }, select: { id: true } }),
    prisma.auditLog.findFirst({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true, createdAt: true } }),
    prisma.user.findMany({ select: { id: true, passwordHash: true, isPlatformAdmin: true } }),
    prisma.membership.findMany({ select: { id: true, role: true, allSites: true, siteAccess: { select: { siteId: true } } } }),
  ]);
  // F4: which disabled memberships may federation reactivate (newest audit row = the suspension marker)?
  const disabledIds = memberships.map((m) => m.id);
  const reactivatable: Array<{ id: string; integrationId: string }> = [];
  if (disabledIds.length > 0) {
    const rows = await prisma.auditLog.findMany({ where: { entityType: 'Membership', entityId: { in: disabledIds } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { entityId: true, action: true, metadata: true } });
    const seen = new Set<string>();
    for (const r of rows) {
      if (!r.entityId || seen.has(r.entityId)) continue;
      seen.add(r.entityId);
      const integrationId = ((r.metadata ?? {}) as { integrationId?: unknown }).integrationId;
      if (r.action === MEMBER_SUSPENSION_MARKER && typeof integrationId === 'string') reactivatable.push({ id: r.entityId, integrationId });
    }
  }

  const entitlementDenials: Array<{ organizationId: string; featureKey: string }> = [];
  for (const o of orgs) {
    const features = await resolveFeatures(o.id);
    for (const k of FEATURE_KEYS) if (features[k] !== true) entitlementDenials.push({ organizationId: o.id, featureKey: k });
  }

  const body: ManifestBody = {
    v: 1,
    kind: MANIFEST_KIND,
    createdAt: now.toISOString(),
    source: { databaseOid: source.databaseOid, systemIdentifier: source.systemIdentifier, timelineId: source.timelineId, watermark: source.watermark },
    auditHighWater: { id: hw?.id ?? null, createdAt: hw ? hw.createdAt.toISOString() : null },
    restrictive: {
      integrationClients: clients.map((c) => ({ id: c.id, status: c.status as 'DISABLED' })),
      integrationKeys: keys.map((k) => k.id),
      inactiveUsers: users.map((u) => u.id),
      tenantLinks: links.filter((l) => l.status !== 'ACTIVE' || !l.serviceAccessEnabled).map((l) => ({ id: l.id, status: l.status as (typeof LINK_STATES)[number], serviceAccessEnabled: l.serviceAccessEnabled })),
      tenantLinkIds: links.map((l) => l.id),
      siteLinkIds: siteLinks.map((l) => l.id),
      entitlementDenials,
      canceledSubscriptions: subs.map((s) => s.organizationId),
      organizations: orgs.filter((o) => o.status !== 'ACTIVE').map((o) => ({ id: o.id, status: o.status as 'SUSPENDED' | 'CLOSED' })),
      purgedOrganizationIds: [...new Set(purged.map((p) => p.entityId).filter((x): x is string => !!x))],
      remoteStates: remote.map((r) => ({ integrationId: r.integrationId, kind: r.kind as 'SITE' | 'SUBJECT', externalRef: r.externalRef, state: r.state as 'SUSPENDED' | 'DISABLED', version: r.version })),
      revokedSessions: sessions.map((s) => s.id),
      revokedApiKeys: apiKeys.map((k) => k.id),
      disabledMemberships: memberships.map((m) => m.id),
      reactivatableMemberships: reactivatable,
      credentials: allUsers.map((u) => ({ id: u.id, passwordFingerprint: passwordFingerprint(u.passwordHash), isPlatformAdmin: u.isPlatformAdmin })),
      memberships: allMemberships.map((m) => ({ id: m.id, role: m.role, allSites: m.allSites, siteIds: m.siteAccess.map((a) => a.siteId) })),
    },
  };
  return { sha256: sha256Of(body), body };
}

export function writeManifestFile(file: string, m: ManifestFile): void {
  writeFileSync(file, `${JSON.stringify(m, null, 2)}\n`, { mode: 0o600 });
}

/** Load + verify integrity (sha256 of the body) and, optionally, a pinned expected digest. Throws with a precise message otherwise. */
export function loadManifestFile(file: string, expectedSha256?: string): ManifestFile {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error('manifest is unreadable or not valid JSON');
  }
  const shell = z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), body: ManifestBodySchema }).safeParse(raw);
  if (!shell.success) throw new Error(`manifest has an invalid shape (${shell.error.issues.map((i) => i.path.join('.')).join(', ')})`);
  if (sha256Of(shell.data.body) !== shell.data.sha256) throw new Error('manifest integrity check failed (sha256 of the body does not match)');
  if (expectedSha256 && expectedSha256.toLowerCase() !== shell.data.sha256) throw new Error('manifest sha256 differs from the pinned --manifest-sha256');
  return shell.data;
}

/** F4: the protected audit row that records "the authoritative database holds this entity restricted" (a distinct action, NOT the member-suspension marker). */
function confirmRow(organizationId: string | null, integrationId: string | null, entityType: string, entityId: string, changed: boolean, at: Date): Prisma.AuditLogCreateManyInput {
  return { ...(organizationId ? { organizationId } : {}), ...(integrationId ? { integrationId } : {}), actorType: 'SYSTEM', action: RESTRICTION_CONFIRMED_ACTION, entityType, entityId, metadata: { changed, source: 'recovery.fence' }, createdAt: at };
}
export const RESTRICTION_CONFIRMED_ACTION = 'recovery.fence.restriction_confirmed';

export type CategoryReport = { listed: number; changed: number; unmatched: number };
export type ApplyReport = Record<string, CategoryReport>;

const cat = (listed: number, changed: number, matched: number): CategoryReport => ({ listed, changed, unmatched: Math.max(0, listed - matched) });

/**
 * Apply the manifest to the connected (restored) database inside ONE transaction. Tighten-only and idempotent: each statement only matches
 * rows that are still in the more permissive state, so a re-run changes nothing further.
 */
export async function applyManifest(tx: Tx, body: ManifestBody, now: Date = new Date()): Promise<ApplyReport> {
  const r = body.restrictive;
  const report: ApplyReport = {};

  // integration clients
  {
    const found = await tx.integrationClient.findMany({ where: { id: { in: r.integrationClients.map((c) => c.id) } }, select: { id: true } });
    let changed = 0;
    for (const c of r.integrationClients) changed += (await tx.integrationClient.updateMany({ where: { id: c.id, status: { not: c.status } }, data: { status: c.status, disabledAt: now } })).count;
    report.integrationClients = cat(r.integrationClients.length, changed, found.length);
  }
  // signing keys
  {
    const found = await tx.integrationKey.count({ where: { id: { in: r.integrationKeys } } });
    const upd = await tx.integrationKey.updateMany({ where: { id: { in: r.integrationKeys }, status: 'ACTIVE' }, data: { status: 'RETIRED', retiredAt: now } });
    report.integrationKeys = cat(r.integrationKeys.length, upd.count, found);
  }
  // deactivated users (service identities and members)
  {
    const found = await tx.user.count({ where: { id: { in: r.inactiveUsers } } });
    const upd = await tx.user.updateMany({ where: { id: { in: r.inactiveUsers }, isActive: true }, data: { isActive: false } });
    report.inactiveUsers = cat(r.inactiveUsers.length, upd.count, found);
  }
  // tenant links: suspended status / service access disabled
  {
    const found = await tx.integrationTenantLink.findMany({ where: { id: { in: r.tenantLinks.map((l) => l.id) } }, select: { id: true } });
    let changed = 0;
    for (const l of r.tenantLinks) {
      // S4: tighten from ANY less restrictive state (never touch one that is already at least as restrictive)
      if (l.status !== 'ACTIVE') changed += (await tx.integrationTenantLink.updateMany({ where: { id: l.id, status: { notIn: atLeast(LINK_RANK, l.status) } }, data: { status: l.status } })).count;
      if (!l.serviceAccessEnabled) changed += (await tx.integrationTenantLink.updateMany({ where: { id: l.id, serviceAccessEnabled: true }, data: { serviceAccessEnabled: false } })).count;
    }
    report.tenantLinks = cat(r.tenantLinks.length, changed, found.length);
  }
  // unlinked clinics: a restored site link of a KNOWN tenant link that the authoritative database no longer has
  {
    const del = await tx.integrationSiteLink.deleteMany({ where: { tenantLinkId: { in: r.tenantLinkIds }, id: { notIn: r.siteLinkIds } } });
    report.siteLinksRemoved = { listed: r.siteLinkIds.length, changed: del.count, unmatched: 0 };
  }
  // entitlements: effective denials
  {
    const byOrg = new Map<string, string[]>();
    for (const d of r.entitlementDenials) byOrg.set(d.organizationId, [...(byOrg.get(d.organizationId) ?? []), d.featureKey]);
    const orgIds = [...byOrg.keys()];
    const existing = new Set((await tx.organization.findMany({ where: { id: { in: orgIds } }, select: { id: true } })).map((o) => o.id));
    let changed = 0;
    for (const [orgId, keys] of byOrg) {
      if (!existing.has(orgId)) continue;
      const effective = await resolveFeatures(orgId);
      for (const key of keys) {
        const row = await tx.organizationEntitlement.findUnique({ where: { organizationId_featureKey: { organizationId: orgId, featureKey: key } } });
        if (row) {
          if (row.enabled) {
            await tx.organizationEntitlement.update({ where: { id: row.id }, data: { enabled: false } });
            changed++;
          }
        } else if ((effective as Record<string, boolean>)[key] === true) {
          await tx.organizationEntitlement.create({ data: { organizationId: orgId, featureKey: key, enabled: false, source: 'MANUAL' } });
          changed++;
        }
      }
    }
    report.entitlementDenials = cat(r.entitlementDenials.length, changed, r.entitlementDenials.filter((d) => existing.has(d.organizationId)).length);
    const found = await tx.organizationSubscription.count({ where: { organizationId: { in: r.canceledSubscriptions } } });
    const upd = await tx.organizationSubscription.updateMany({ where: { organizationId: { in: r.canceledSubscriptions }, status: { not: 'CANCELED' } }, data: { status: 'CANCELED' } });
    report.canceledSubscriptions = cat(r.canceledSubscriptions.length, upd.count, found);
  }
  // organizations
  {
    const wanted = [...r.organizations, ...r.purgedOrganizationIds.map((id) => ({ id, status: 'CLOSED' as const }))];
    const found = await tx.organization.count({ where: { id: { in: wanted.map((o) => o.id) } } });
    let changed = 0;
    for (const o of wanted) {
      if (o.status === 'CLOSED') changed += (await tx.organization.updateMany({ where: { id: o.id, status: { notIn: atLeast(ORG_RANK, 'CLOSED') as OrganizationStatus[] } }, data: { status: 'CLOSED', closedAt: now } })).count;
      else changed += (await tx.organization.updateMany({ where: { id: o.id, status: { notIn: atLeast(ORG_RANK, 'SUSPENDED') as OrganizationStatus[] } }, data: { status: 'SUSPENDED', suspendedAt: now } })).count;
    }
    report.organizations = cat(wanted.length, changed, found);
  }
  // NoraMedi-managed remote state
  {
    const integ = new Set((await tx.integrationClient.findMany({ where: { id: { in: [...new Set(r.remoteStates.map((s) => s.integrationId))] } }, select: { id: true } })).map((c) => c.id));
    let changed = 0;
    let matched = 0;
    for (const s of r.remoteStates) {
      if (!integ.has(s.integrationId)) continue;
      matched++;
      const cur = await tx.integrationRemoteState.findUnique({ where: { integrationId_kind_externalRef: { integrationId: s.integrationId, kind: s.kind, externalRef: s.externalRef } } });
      if (!cur) {
        await tx.integrationRemoteState.create({ data: { integrationId: s.integrationId, kind: s.kind, externalRef: s.externalRef, state: s.state, version: s.version, reasonCode: 'restore_fence' } });
        changed++;
      } else if (cur.state !== s.state) {
        await tx.integrationRemoteState.update({ where: { id: cur.id }, data: { state: s.state, version: Math.max(cur.version, s.version) } });
        changed++;
      }
    }
    report.remoteStates = cat(r.remoteStates.length, changed, matched);
  }
  // sessions / api keys / memberships
  {
    const found = await tx.authSession.count({ where: { id: { in: r.revokedSessions } } });
    const upd = await tx.authSession.updateMany({ where: { id: { in: r.revokedSessions }, revokedAt: null }, data: { revokedAt: now } });
    report.revokedSessions = cat(r.revokedSessions.length, upd.count, found);
  }
  {
    const found = await tx.apiKey.count({ where: { id: { in: r.revokedApiKeys } } });
    const upd = await tx.apiKey.updateMany({ where: { id: { in: r.revokedApiKeys }, revokedAt: null }, data: { revokedAt: now } });
    report.revokedApiKeys = cat(r.revokedApiKeys.length, upd.count, found);
  }
  // memberships (F4): disabled ones, with a protected audit row for EVERY listed one
  {
    const rows = await tx.membership.findMany({ where: { id: { in: r.disabledMemberships } }, select: { id: true, organizationId: true, userId: true, status: true } });
    const reactivatable = new Map(r.reactivatableMemberships.map((m) => [m.id, m.integrationId]));
    let changed = 0;
    const audit: Prisma.AuditLogCreateManyInput[] = [];
    for (const m of rows) {
      const integrationId = reactivatable.get(m.id);
      if (m.status === 'ACTIVE') {
        await tx.membership.update({ where: { id: m.id }, data: { status: 'DISABLED' } });
        changed++;
        // The authoritative database holds this membership disabled BY a link suspension: keep that property (federation reactivates it after the link resumes).
        if (integrationId) audit.push({ organizationId: m.organizationId, actorType: 'SYSTEM', integrationId, action: MEMBER_SUSPENSION_MARKER, entityType: 'Membership', entityId: m.id, metadata: { userId: m.userId, integrationId, source: 'recovery.fence' }, createdAt: now });
        else audit.push(confirmRow(m.organizationId, null, 'Membership', m.id, true, now));
      } else if (!integrationId) {
        // Already disabled in the restored database but disabled FOR GOOD in the authoritative one: bury any older suspension marker under a newer row,
        // so federation can never reactivate it. (A reactivatable one is left exactly as the restored history has it: never loosened.)
        audit.push(confirmRow(m.organizationId, null, 'Membership', m.id, false, now));
      }
    }
    if (audit.length > 0) await tx.auditLog.createMany({ data: audit });
    report.disabledMemberships = cat(r.disabledMemberships.length, changed, rows.length);
  }
  // F4: the other listed restrictions get their confirmation row too
  {
    const audit: Prisma.AuditLogCreateManyInput[] = [];
    const links = await tx.integrationTenantLink.findMany({ where: { id: { in: r.tenantLinks.map((l) => l.id) } }, select: { id: true, organizationId: true, integrationId: true } });
    for (const l of links) audit.push(confirmRow(l.organizationId, l.integrationId, 'IntegrationTenantLink', l.id, false, now));
    const keys = await tx.integrationKey.findMany({ where: { id: { in: r.integrationKeys } }, select: { id: true, integrationId: true } });
    for (const k of keys) audit.push(confirmRow(null, k.integrationId, 'IntegrationKey', k.id, false, now));
    const clients = await tx.integrationClient.findMany({ where: { id: { in: r.integrationClients.map((c) => c.id) } }, select: { id: true } });
    for (const c of clients) audit.push(confirmRow(null, c.id, 'IntegrationClient', c.id, false, now));
    if (audit.length > 0) await tx.auditLog.createMany({ data: audit });
    report.confirmationRows = { listed: links.length + keys.length + clients.length, changed: audit.length, unmatched: 0 };
  }
  // F3: credentials and privileges. Only ever lowered / removed.
  {
    let changed = 0;
    const users = await tx.user.findMany({ where: { id: { in: r.credentials.map((c) => c.id) } }, select: { id: true, passwordHash: true, isPlatformAdmin: true } });
    const byId = new Map(users.map((u) => [u.id, u]));
    for (const c of r.credentials) {
      const u = byId.get(c.id);
      if (!u) continue;
      const data: Prisma.UserUpdateManyMutationInput = {};
      // The password was changed / reset after the restore point: the restored hash is an OLD credential. Force a reset (the same "no password" state a federated user has).
      if (u.passwordHash !== null && passwordFingerprint(u.passwordHash) !== c.passwordFingerprint) data.passwordHash = null;
      if (u.isPlatformAdmin && !c.isPlatformAdmin) data.isPlatformAdmin = false;
      if (Object.keys(data).length > 0) {
        await tx.user.update({ where: { id: u.id }, data });
        changed++;
      }
    }
    report.credentials = cat(r.credentials.length, changed, users.length);
  }
  {
    let changed = 0;
    const rows = await tx.membership.findMany({ where: { id: { in: r.memberships.map((m) => m.id) } }, select: { id: true, role: true, allSites: true } });
    const byId = new Map(rows.map((m) => [m.id, m]));
    for (const m of r.memberships) {
      const cur = byId.get(m.id);
      if (!cur) continue;
      const data: Prisma.MembershipUpdateInput = {};
      if (ROLE_RANK[m.role] < ROLE_RANK[cur.role]) data.role = m.role;
      if (cur.allSites && !m.allSites) data.allSites = false;
      let touched = Object.keys(data).length > 0;
      if (touched) await tx.membership.update({ where: { id: cur.id }, data });
      const del = await tx.siteAccess.deleteMany({ where: { membershipId: cur.id, siteId: { notIn: m.siteIds } } });
      touched = touched || del.count > 0;
      if (touched) changed++;
    }
    report.memberships = cat(r.memberships.length, changed, rows.length);
  }
  return report;
}
