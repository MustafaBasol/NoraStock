/**
 * Tenant & site resolution — the single place that turns a caller into an
 * (organization, site, role) triple. Every identifier taken from the request
 * (header, query, body) is only a SELECTOR; access is always re-derived from
 * Membership/SiteAccess rows (or the API key's own binding). A caller can
 * never widen its scope by naming another tenant's id.
 */
import type { NextFunction, Response } from 'express';
import prisma from '../db.js';
import type { AuthPrincipal, AuthRequest, OrganizationContext } from '../auth/types.js';
import { ORG_WIDE_ROLES, type StockRole } from '../permissions/roles.js';
import { queryString } from '../http/validate.js';
import { allActiveSiteLinksSuspended, federatedSiteLinkStates, suspendedSitesOf } from '../integration/remoteState.js';

export const ORG_HEADER = 'x-organization-id';
export const SITE_HEADER = 'x-site-id';

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export type SiteRoleResult =
  | { ok: true; organizationId: string; siteId: string; role: StockRole; membershipId: string | null }
  | { ok: false; status: number; code: string; error: string };

function headerValue(req: AuthRequest, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** Requested site selector: query.siteId → body.siteId → x-site-id header. */
export function requestedSiteId(req: AuthRequest): string | undefined {
  const fromQuery = queryString(req.query?.siteId);
  if (fromQuery) return fromQuery;
  const body = req.body as Record<string, unknown> | undefined;
  if (body && typeof body.siteId === 'string' && body.siteId.length > 0) return body.siteId;
  return headerValue(req, SITE_HEADER);
}

export function requestedOrganizationId(req: AuthRequest): string | undefined {
  return headerValue(req, ORG_HEADER) ?? queryString(req.query?.organizationId);
}

function orgStatusGate(status: string, method: string): { status: number; code: string; error: string } | null {
  if (status === 'CLOSED') return { status: 403, code: 'ORGANIZATION_CLOSED', error: 'Organization is closed' };
  if (status === 'SUSPENDED' && UNSAFE.has(method)) {
    return { status: 423, code: 'ORGANIZATION_SUSPENDED', error: 'Organization is suspended (read-only)' };
  }
  return null;
}

/**
 * A user who is federated for an organization (holds an ExternalIdentity of an
 * integration that is linked to it) only keeps access while at least one such
 * link is ACTIVE on an ACTIVE integration. Suspending the tenant link or
 * disabling the integration therefore cuts access even for memberships that
 * still read ACTIVE. Native memberships (no ExternalIdentity link) are unaffected.
 */
export async function isFederationBlocked(userId: string, organizationId: string): Promise<boolean> {
  const links = await prisma.integrationTenantLink.findMany({
    where: { organizationId, integration: { identities: { some: { userId } } } },
    select: { status: true, integration: { select: { status: true } } },
  });
  if (links.length === 0) return false;
  if (!links.some((l) => l.status === 'ACTIVE' && l.integration.status === 'ACTIVE')) return true;
  // NoraMedi-managed site state (contract 1.4.0): when NoraMedi suspended EVERY site linked through the user's active links, the organization-level
  // access is cut as well (at least one site link must exist; an organization without linked sites is not affected).
  return allActiveSiteLinksSuspended(await federatedSiteLinkStates(userId, organizationId));
}

/** Effective role of `user` at `siteId`, or a denial. */
export async function resolveSiteRole(user: AuthPrincipal, siteId: string, method = 'GET'): Promise<SiteRoleResult> {
  const site = await prisma.site.findUnique({ where: { id: siteId }, include: { organization: true } });
  const deny = { ok: false as const, status: 403, code: 'SITE_ACCESS_DENIED', error: 'Access denied to requested site' };
  if (!site) return deny;
  const gate = orgStatusGate(site.organization.status, method);
  if (gate) return { ok: false, ...gate };
  if (!site.isActive && UNSAFE.has(method)) {
    return { ok: false, status: 423, code: 'SITE_INACTIVE', error: 'Site is inactive (read-only)' };
  }

  if (user.kind === 'api_key') {
    const key = user.apiKey!;
    if (key.organizationId !== site.organizationId) return deny;
    if (key.siteIds.length > 0 && !key.siteIds.includes(site.id)) return deny;
    return { ok: true, organizationId: site.organizationId, siteId: site.id, role: key.role, membershipId: null };
  }

  const membership = await prisma.membership.findUnique({
    where: { organizationId_userId: { organizationId: site.organizationId, userId: user.id } },
    include: { siteAccess: { where: { siteId: site.id } } },
  });
  if (!membership || membership.status !== 'ACTIVE') return deny;
  if (await isFederationBlocked(user.id, site.organizationId)) return deny;
  // NoraMedi-managed site state (contract 1.4.0): a user federated through integration I is denied at a site I suspended.
  if (suspendedSitesOf(await federatedSiteLinkStates(user.id, site.organizationId)).has(site.id)) return deny;
  if (ORG_WIDE_ROLES.has(membership.role) || membership.allSites) {
    return { ok: true, organizationId: site.organizationId, siteId: site.id, role: membership.role, membershipId: membership.id };
  }
  const access = membership.siteAccess[0];
  if (!access) return deny;
  return { ok: true, organizationId: site.organizationId, siteId: site.id, role: access.role, membershipId: membership.id };
}

/** Sites the caller can reach in `organizationId`, with the role at each. */
export async function accessibleSites(
  user: AuthPrincipal,
  organizationId: string,
): Promise<Array<{ siteId: string; name: string; role: StockRole; isActive: boolean }>> {
  let sites = await prisma.site.findMany({ where: { organizationId }, orderBy: { name: 'asc' } });
  if (user.kind === 'api_key') {
    const key = user.apiKey!;
    if (key.organizationId !== organizationId) return [];
    return sites
      .filter((s) => key.siteIds.length === 0 || key.siteIds.includes(s.id))
      .map((s) => ({ siteId: s.id, name: s.name, role: key.role, isActive: s.isActive }));
  }
  const membership = await prisma.membership.findUnique({
    where: { organizationId_userId: { organizationId, userId: user.id } },
    include: { siteAccess: true },
  });
  if (!membership || membership.status !== 'ACTIVE') return [];
  if (await isFederationBlocked(user.id, organizationId)) return [];
  const suspendedHere = suspendedSitesOf(await federatedSiteLinkStates(user.id, organizationId));
  if (suspendedHere.size > 0) sites = sites.filter((s) => !suspendedHere.has(s.id));
  if (ORG_WIDE_ROLES.has(membership.role) || membership.allSites) {
    return sites.map((s) => ({ siteId: s.id, name: s.name, role: membership.role, isActive: s.isActive }));
  }
  const bySite = new Map(membership.siteAccess.map((a) => [a.siteId, a.role]));
  return sites
    .filter((s) => bySite.has(s.id))
    .map((s) => ({ siteId: s.id, name: s.name, role: bySite.get(s.id)!, isActive: s.isActive }));
}

/** Resolve the organization context (membership) for org-level routes. */
export async function resolveOrganization(
  user: AuthPrincipal,
  organizationId: string | undefined,
  method = 'GET',
): Promise<{ ok: true; ctx: OrganizationContext } | { ok: false; status: number; code: string; error: string }> {
  if (user.kind === 'api_key') {
    const key = user.apiKey!;
    if (organizationId && organizationId !== key.organizationId) {
      return { ok: false, status: 403, code: 'ORGANIZATION_ACCESS_DENIED', error: 'Access denied to organization' };
    }
    const org = await prisma.organization.findUnique({ where: { id: key.organizationId } });
    if (!org) return { ok: false, status: 403, code: 'ORGANIZATION_ACCESS_DENIED', error: 'Access denied to organization' };
    const gate = orgStatusGate(org.status, method);
    if (gate) return { ok: false, ...gate };
    return { ok: true, ctx: { organizationId: key.organizationId, membershipId: null, role: key.role, allSites: key.siteIds.length === 0 } };
  }
  let orgId = organizationId;
  if (!orgId) {
    const active = await prisma.membership.findMany({ where: { userId: user.id, status: 'ACTIVE' }, select: { organizationId: true }, take: 2 });
    if (active.length !== 1) {
      return { ok: false, status: 400, code: 'ORGANIZATION_SELECTION_REQUIRED', error: 'Select an organization (x-organization-id)' };
    }
    orgId = active[0]!.organizationId;
  }
  const membership = await prisma.membership.findUnique({
    where: { organizationId_userId: { organizationId: orgId, userId: user.id } },
    include: { organization: true },
  });
  if (!membership || membership.status !== 'ACTIVE') {
    return { ok: false, status: 403, code: 'ORGANIZATION_ACCESS_DENIED', error: 'Access denied to organization' };
  }
  if (await isFederationBlocked(user.id, orgId)) {
    return { ok: false, status: 403, code: 'ORGANIZATION_ACCESS_DENIED', error: 'Access denied to organization' };
  }
  const gate = orgStatusGate(membership.organization.status, method);
  if (gate) return { ok: false, ...gate };
  return {
    ok: true,
    ctx: { organizationId: orgId, membershipId: membership.id, role: membership.role, allSites: membership.allSites || ORG_WIDE_ROLES.has(membership.role) },
  };
}

/** Middleware: attaches req.org. Optional role allow-list (membership role). */
export function requireOrganization(options: { roles?: readonly StockRole[] } = {}) {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required', code: 'UNAUTHORIZED' });
    try {
      const r = await resolveOrganization(req.user, requestedOrganizationId(req), req.method);
      if (!r.ok) return res.status(r.status).json({ error: r.error, code: r.code });
      if (options.roles && !options.roles.includes(r.ctx.role)) {
        return res.status(403).json({ error: 'Insufficient organization role', code: 'ORGANIZATION_ROLE_REQUIRED' });
      }
      req.org = r.ctx;
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function orgContext(req: AuthRequest): OrganizationContext {
  if (!req.org) throw new Error('orgContext() called without requireOrganization() on the route');
  return req.org;
}
