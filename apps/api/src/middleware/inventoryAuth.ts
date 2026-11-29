/**
 * Inventory authorization — NoraStock counterpart of NoraMedi
 * server/src/middleware/inventoryAuth.ts (@35fe2b53). Same contract for
 * handlers: `requireInventoryPermission(...)` on the route, then
 * `inventoryContext(req)` yields the resolved { siteId, role, permissions }.
 * Response codes are kept (INVENTORY_PERMISSION_DENIED, MODULE_NOT_ENTITLED,
 * INVENTORY_AUTHZ_UNAVAILABLE) so ported clients behave identically.
 */
import type { NextFunction, RequestHandler, Response } from 'express';
import prisma from '../db.js';
import type { AuthRequest, InventoryContext } from '../auth/types.js';
import { inventoryPermissionsForRole, type InventoryPermission } from '../permissions/inventoryPermissions.js';
import { accessibleSites, requestedOrganizationId, requestedSiteId, resolveSiteRole } from '../tenancy/context.js';
import { hasFeature } from '../entitlements/entitlements.js';
import type { FeatureKey } from '../entitlements/plans.js';
import { logger } from '../logger.js';
import type { StockRole } from '../permissions/roles.js';

async function defaultSiteId(req: AuthRequest): Promise<string | undefined> {
  const user = req.user!;
  let orgId = requestedOrganizationId(req) ?? (user.kind === 'api_key' ? user.apiKey!.organizationId : undefined);
  if (!orgId) {
    const ms = await prisma.membership.findMany({ where: { userId: user.id, status: 'ACTIVE' }, select: { organizationId: true }, take: 2 });
    if (ms.length !== 1) return undefined;
    orgId = ms[0]!.organizationId;
  }
  const sites = (await accessibleSites(user, orgId)).filter((s) => s.isActive);
  return sites.length === 1 ? sites[0]!.siteId : undefined;
}

export type CheckResult =
  | { ok: true; ctx: InventoryContext }
  | { ok: false; status: number; body: Record<string, unknown> };

export async function checkInventoryAccessForSite(
  req: AuthRequest,
  siteId: string,
  required: InventoryPermission[],
  feature: FeatureKey = 'inventory',
  method: string = req.method,
): Promise<CheckResult> {
  const r = await resolveSiteRole(req.user!, siteId, method);
  if (!r.ok) return { ok: false, status: r.status, body: { error: r.error, code: r.code } };
  if (!(await hasFeature(r.organizationId, 'inventory')) || (feature !== 'inventory' && !(await hasFeature(r.organizationId, feature)))) {
    return {
      ok: false,
      status: 403,
      body: { error: `The '${feature}' module is not enabled for this organization`, code: 'MODULE_NOT_ENTITLED', moduleKey: feature },
    };
  }
  const permissions = inventoryPermissionsForRole(r.role);
  const missing = required.filter((p) => !permissions.has(p));
  if (missing.length > 0) {
    return { ok: false, status: 403, body: { error: 'Forbidden: Insufficient inventory permissions', code: 'INVENTORY_PERMISSION_DENIED', required: missing } };
  }
  return { ok: true, ctx: { organizationId: r.organizationId, siteId: r.siteId, role: r.role, permissions, userId: req.user!.id } };
}

function build(required: InventoryPermission[], feature: FeatureKey, readOnly = false): RequestHandler {
  if (required.length === 0) throw new Error('requireInventoryPermission() needs at least one permission');
  return (async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user) return res.status(401).json({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
    try {
      const siteId = requestedSiteId(req) ?? (await defaultSiteId(req));
      if (!siteId) {
        return res.status(400).json({ error: 'Select a site (siteId)', code: 'SITE_SELECTION_REQUIRED' });
      }
      const result = await checkInventoryAccessForSite(req, siteId, required, feature, readOnly ? 'GET' : req.method);
      if (!result.ok) return res.status(result.status).json(result.body);
      req.inventoryContext = result.ctx;
      next();
    } catch (err) {
      // Prisma error messages embed query arguments: log name/code only.
      logger.error({ err: { name: (err as Error).name, code: (err as { code?: string }).code } }, '[inventoryAuth] authorization failed');
      res.status(503).json({ error: 'Inventory authorization unavailable', code: 'INVENTORY_AUTHZ_UNAVAILABLE' });
    }
  }) as RequestHandler;
}

/** Core inventory route guard (feature `inventory`). */
export function requireInventoryPermission(...required: InventoryPermission[]): RequestHandler {
  return build(required, 'inventory');
}

/**
 * Core inventory guard for a POST that only READS (its body carries a long id list that does not fit a query string).
 * Identical to requireInventoryPermission() — same site selector, membership/SiteAccess/API-key resolution, federation
 * block, entitlement and permission checks — except that the write-only gates (organization SUSPENDED, site inactive)
 * are evaluated as for a GET, so the endpoint stays readable exactly when the matching GET routes are. Never use it on a
 * handler that writes.
 */
export function requireInventoryReadPermission(...required: InventoryPermission[]): RequestHandler {
  return build(required, 'inventory', true);
}

/** Guard for Pro features (custody chain, lots/QR, analytics) — NoraMedi "Stok Pro". */
export function requireInventoryProPermission(...required: InventoryPermission[]): RequestHandler {
  return build(required, 'inventory.pro');
}

/** Guard for procurement (suppliers, purchase invoices). */
export function requireProcurementPermission(...required: InventoryPermission[]): RequestHandler {
  return build(required, 'procurement');
}

export function assertInventoryPermission(req: AuthRequest, permission: InventoryPermission): void {
  if (!req.inventoryContext?.permissions.has(permission)) {
    const err = new Error('Forbidden: Insufficient inventory permissions') as Error & { statusCode: number; code: string };
    err.statusCode = 403;
    err.code = 'INVENTORY_PERMISSION_DENIED';
    throw err;
  }
}

export function inventoryContext(req: AuthRequest): InventoryContext {
  if (!req.inventoryContext) throw new Error('inventoryContext() called without requireInventoryPermission() on the route');
  return req.inventoryContext;
}

/**
 * Organization-wide aggregate reads: the sites in the caller's organization
 * where they hold `permission` (feature-gated). Used by multi-site dashboards.
 */
export async function sitesWithInventoryPermission(
  req: AuthRequest,
  organizationId: string,
  permission: InventoryPermission,
): Promise<Array<{ siteId: string; role: StockRole }>> {
  if (!(await hasFeature(organizationId, 'inventory'))) return [];
  const sites = await accessibleSites(req.user!, organizationId);
  return sites.filter((s) => inventoryPermissionsForRole(s.role).has(permission)).map((s) => ({ siteId: s.siteId, role: s.role }));
}

/** Prisma `where` fragment for the resolved site. */
export function inventorySiteWhere(req: AuthRequest): { siteId: string } {
  return { siteId: inventoryContext(req).siteId };
}
