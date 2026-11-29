/**
 * Resolution of the (pre-provisioned) NoraStock tenant a bundle is imported into. The importer NEVER creates
 * organizations, sites or links: those are provisioned by the integration (POST /api/integration/v1/provision or an
 * integration link code). A clinic without an IntegrationSiteLink refuses the whole import.
 */
import type { Bundle } from './bundle.js';
import type { Queryable, Rec } from './pgutil.js';

export interface TargetInfo {
  integrationId: string;
  issuer: string;
  tenantLinkId: string;
  organizationId: string;
  siteIdByClinic: Map<string, string>;
  siteIds: string[];
}

export class TargetError extends Error {
  constructor(message: string, public readonly problems: string[]) {
    super(message);
  }
}

export async function resolveTarget(db: Queryable, bundle: Bundle, issuer: string): Promise<TargetInfo> {
  const problems: string[] = [];
  const client = (await db.query('SELECT id, kind, status FROM "IntegrationClient" WHERE issuer = $1', [issuer])).rows[0];
  if (!client) throw new TargetError('Integration issuer not registered', [`no IntegrationClient with issuer ${issuer}`]);
  if (client.status !== 'ACTIVE') problems.push(`IntegrationClient ${client.id} is ${client.status}`);
  if (client.kind !== 'NORAMEDI') problems.push(`IntegrationClient kind is ${client.kind}, expected NORAMEDI`);

  const link = (await db.query(
    'SELECT id, "organizationId", status FROM "IntegrationTenantLink" WHERE "integrationId" = $1 AND "externalOrganizationId" = $2',
    [client.id, bundle.manifest.organizationId],
  )).rows[0];
  if (!link) throw new TargetError('Target organization is not provisioned/linked', [...problems, `no IntegrationTenantLink for externalOrganizationId ${bundle.manifest.organizationId} under issuer ${issuer}`]);
  if (link.status !== 'ACTIVE') problems.push(`IntegrationTenantLink ${link.id} is ${link.status}`);

  const org = (await db.query('SELECT id, status FROM "Organization" WHERE id = $1', [link.organizationId])).rows[0];
  if (!org) problems.push(`organization ${link.organizationId} not found`);
  else if (org.status !== 'ACTIVE') problems.push(`organization ${org.id} is ${org.status} (must be ACTIVE for an import)`);

  const siteLinks = (await db.query(
    `SELECT l."externalSiteId", l."siteId", l."tenantLinkId", s."organizationId" AS "siteOrg", s."isActive"
       FROM "IntegrationSiteLink" l JOIN "Site" s ON s.id = l."siteId"
      WHERE l."integrationId" = $1 AND l."externalSiteId" = ANY($2)`,
    [client.id, bundle.manifest.clinicIds],
  )).rows as Rec[];
  const siteIdByClinic = new Map<string, string>();
  for (const clinicId of bundle.manifest.clinicIds) {
    const l = siteLinks.find((x) => x.externalSiteId === clinicId);
    if (!l) {
      problems.push(`clinic ${clinicId} has no IntegrationSiteLink (provision/link it first)`);
      continue;
    }
    if (l.tenantLinkId !== link.id || l.siteOrg !== link.organizationId) problems.push(`clinic ${clinicId} is linked to a site of another organization`);
    if (!l.isActive) problems.push(`site ${l.siteId} (clinic ${clinicId}) is inactive`);
    siteIdByClinic.set(clinicId, l.siteId);
  }
  if (new Set(siteIdByClinic.values()).size !== siteIdByClinic.size) problems.push('two clinics resolve to the same site');
  if (problems.length) throw new TargetError('Target is not ready for this bundle', problems);
  return {
    integrationId: client.id,
    issuer,
    tenantLinkId: link.id,
    organizationId: link.organizationId,
    siteIdByClinic,
    siteIds: [...siteIdByClinic.values()],
  };
}

/** Existing NoraMedi-user -> NoraStock-user mapping (ExternalIdentity.externalSubject = NoraMedi user id). */
export async function lookupUserMap(db: Queryable, target: TargetInfo, sourceUserIds: string[]): Promise<Map<string, { userId: string; organizationId: string }>> {
  const map = new Map<string, { userId: string; organizationId: string }>();
  if (sourceUserIds.length === 0) return map;
  const rows = (await db.query(
    'SELECT "externalSubject", "userId", "organizationId" FROM "ExternalIdentity" WHERE "integrationId" = $1 AND "externalSubject" = ANY($2)',
    [target.integrationId, sourceUserIds],
  )).rows;
  for (const r of rows) map.set(r.externalSubject, { userId: r.userId, organizationId: r.organizationId });
  return map;
}
