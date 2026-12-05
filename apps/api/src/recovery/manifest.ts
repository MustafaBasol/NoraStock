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
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import type { Tx } from '../db.js';
import prisma from '../db.js';
import { resolveFeatures } from '../entitlements/entitlements.js';
import { FEATURE_KEYS } from '../entitlements/plans.js';
import { readDbState } from './dbState.js';
import { WatermarkSchema } from './ledger.js';

export const MANIFEST_KIND = 'norastock-restore-fence-manifest';

const ids = z.array(z.string().min(1).max(200));
export const ManifestBodySchema = z.object({
  v: z.literal(1),
  kind: z.literal(MANIFEST_KIND),
  createdAt: z.string(),
  source: z.object({ databaseOid: z.number().int(), systemIdentifier: z.string(), timelineId: z.number().int(), watermark: WatermarkSchema }),
  auditHighWater: z.object({ id: z.string().nullable(), createdAt: z.string().nullable() }),
  restrictive: z.object({
    integrationClients: z.array(z.object({ id: z.string(), status: z.string() })),
    integrationKeys: ids,
    inactiveUsers: ids,
    tenantLinks: z.array(z.object({ id: z.string(), status: z.string(), serviceAccessEnabled: z.boolean() })),
    tenantLinkIds: ids,
    siteLinkIds: ids,
    entitlementDenials: z.array(z.object({ organizationId: z.string(), featureKey: z.string() })),
    canceledSubscriptions: ids,
    organizations: z.array(z.object({ id: z.string(), status: z.enum(['SUSPENDED', 'CLOSED']) })),
    purgedOrganizationIds: ids,
    remoteStates: z.array(z.object({ integrationId: z.string(), kind: z.enum(['SITE', 'SUBJECT']), externalRef: z.string(), state: z.string(), version: z.number().int() })),
    revokedSessions: ids,
    revokedApiKeys: ids,
    disabledMemberships: ids,
  }),
});
export type ManifestBody = z.infer<typeof ManifestBodySchema>;
export type ManifestFile = { sha256: string; body: ManifestBody };

export const sha256Of = (body: unknown) => createHash('sha256').update(JSON.stringify(body)).digest('hex');

/** Build the manifest from the database this process is connected to (read-only). */
export async function buildManifest(): Promise<ManifestFile> {
  const now = new Date();
  const source = await readDbState();
  const [clients, keys, users, links, siteLinks, orgs, subs, purged, remote, sessions, apiKeys, memberships, hw] = await Promise.all([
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
  ]);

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
      integrationClients: clients.map((c) => ({ id: c.id, status: c.status })),
      integrationKeys: keys.map((k) => k.id),
      inactiveUsers: users.map((u) => u.id),
      tenantLinks: links.filter((l) => l.status !== 'ACTIVE' || !l.serviceAccessEnabled).map((l) => ({ id: l.id, status: l.status, serviceAccessEnabled: l.serviceAccessEnabled })),
      tenantLinkIds: links.map((l) => l.id),
      siteLinkIds: siteLinks.map((l) => l.id),
      entitlementDenials,
      canceledSubscriptions: subs.map((s) => s.organizationId),
      organizations: orgs.filter((o) => o.status !== 'ACTIVE').map((o) => ({ id: o.id, status: o.status as 'SUSPENDED' | 'CLOSED' })),
      purgedOrganizationIds: [...new Set(purged.map((p) => p.entityId).filter((x): x is string => !!x))],
      remoteStates: remote.map((r) => ({ integrationId: r.integrationId, kind: r.kind as 'SITE' | 'SUBJECT', externalRef: r.externalRef, state: r.state, version: r.version })),
      revokedSessions: sessions.map((s) => s.id),
      revokedApiKeys: apiKeys.map((k) => k.id),
      disabledMemberships: memberships.map((m) => m.id),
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
    for (const c of r.integrationClients) changed += (await tx.integrationClient.updateMany({ where: { id: c.id, status: 'ACTIVE' }, data: { status: c.status, disabledAt: now } })).count;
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
      if (l.status !== 'ACTIVE') changed += (await tx.integrationTenantLink.updateMany({ where: { id: l.id, status: 'ACTIVE' }, data: { status: l.status } })).count;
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
      if (o.status === 'CLOSED') changed += (await tx.organization.updateMany({ where: { id: o.id, status: { not: 'CLOSED' } }, data: { status: 'CLOSED', closedAt: now } })).count;
      else changed += (await tx.organization.updateMany({ where: { id: o.id, status: 'ACTIVE' }, data: { status: 'SUSPENDED', suspendedAt: now } })).count;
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
  {
    const found = await tx.membership.count({ where: { id: { in: r.disabledMemberships } } });
    const upd = await tx.membership.updateMany({ where: { id: { in: r.disabledMemberships }, status: 'ACTIVE' }, data: { status: 'DISABLED' } });
    report.disabledMemberships = cat(r.disabledMemberships.length, upd.count, found);
  }
  return report;
}
