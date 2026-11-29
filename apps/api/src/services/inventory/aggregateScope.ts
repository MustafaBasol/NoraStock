/**
 * aggregateScope.ts — NoraStock multi-site read scope for dashboard / analytics / reports.
 *
 * NoraStock addition (NoraMedi's inventory reads were single-clinic; its "all clinics" view was
 * resolved by utils/clinicScope.ts). A read route can be answered for:
 *
 *   - ONE site (default): exactly requireInventoryProPermission(perm) — `siteId` / `x-site-id`
 *     selector or the caller's single accessible site; and
 *   - the ORGANIZATION (`?scope=organization`, org from the `x-organization-id` header or
 *     `?organizationId`): every site where the caller holds `perm`, computed by
 *     `sitesWithInventoryPermission()` from Membership/SiteAccess rows (or the API key binding).
 *     A site the caller lacks the permission at is NEVER included, and a client-supplied id can
 *     never widen the set — ids are only selectors.
 *
 * Field-level gates (cost / supplier / expiry …) in aggregate mode are all-or-nothing: a gated
 * figure is returned only when the caller holds the gating permission at EVERY included site,
 * otherwise `null`. A sum over a subset of sites would silently misreport the aggregate.
 */
import type { NextFunction, RequestHandler, Response } from 'express';
import type { AuthRequest } from '../../auth/types.js';
import { requestedOrganizationId, resolveOrganization } from '../../tenancy/context.js';
import { hasFeature } from '../../entitlements/entitlements.js';
import { inventoryContext, requireInventoryProPermission, sitesWithInventoryPermission } from '../../middleware/inventoryAuth.js';
import { inventoryPermissionsForRole, type InventoryPermission } from '../../permissions/inventoryPermissions.js';
import type { StockRole } from '../../permissions/roles.js';
import { queryString } from '../../http/validate.js';
import { logger } from '../../logger.js';

export type InventoryReadScope = {
  organizationId: string;
  aggregate: boolean;
  /** Sites included in the read, each with the caller's role there. Never empty. */
  sites: Array<{ siteId: string; role: StockRole }>;
};

const scopes = new WeakMap<object, InventoryReadScope>();

export function inventoryReadScope(req: AuthRequest): InventoryReadScope {
  const s = scopes.get(req);
  if (!s) throw new Error('inventoryReadScope() called without requireInventoryProScope() on the route');
  return s;
}

export function scopeSiteIds(scope: InventoryReadScope): string[] {
  return scope.sites.map((s) => s.siteId);
}

/** True when `permission` is held at every site in the scope (single-site scope: at that site). */
export function scopeHasPermission(scope: InventoryReadScope, permission: InventoryPermission): boolean {
  return scope.sites.length > 0 && scope.sites.every((s) => inventoryPermissionsForRole(s.role).has(permission));
}

export function isAggregateRequest(req: AuthRequest): boolean {
  const v = queryString(req.query?.scope);
  return v === 'organization' || v === 'org' || v === 'all';
}

/**
 * Guard factory for Pro read routes that may be answered for one site or for the whole organization.
 * `required` is the route permission (checked per site; sites lacking it are dropped in aggregate mode).
 */
export function requireInventoryProScope(...required: InventoryPermission[]): RequestHandler {
  if (required.length === 0) throw new Error('requireInventoryProScope() needs at least one permission');
  const single = requireInventoryProPermission(...required);
  return (async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!isAggregateRequest(req)) {
      return single(req, res, (err?: unknown) => {
        if (err) return next(err);
        if (!res.headersSent) {
          const ctx = inventoryContext(req);
          scopes.set(req, { organizationId: ctx.organizationId, aggregate: false, sites: [{ siteId: ctx.siteId, role: ctx.role }] });
          next();
        }
      });
    }
    if (!req.user) return res.status(401).json({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
    try {
      const org = await resolveOrganization(req.user, requestedOrganizationId(req), req.method);
      if (!org.ok) return res.status(org.status).json({ error: org.error, code: org.code });
      const organizationId = org.ctx.organizationId;
      for (const feature of ['inventory', 'inventory.pro'] as const) {
        if (!(await hasFeature(organizationId, feature))) {
          return res.status(403).json({
            error: `The '${feature}' module is not enabled for this organization`,
            code: 'MODULE_NOT_ENTITLED',
            moduleKey: feature,
          });
        }
      }
      // Intersection over every required permission, per site.
      let sites: Array<{ siteId: string; role: StockRole }> | null = null;
      for (const perm of required) {
        const withPerm = await sitesWithInventoryPermission(req, organizationId, perm);
        sites = sites === null ? withPerm : sites.filter((s) => withPerm.some((w) => w.siteId === s.siteId));
      }
      if (!sites || sites.length === 0) {
        return res.status(403).json({ error: 'Forbidden: Insufficient inventory permissions', code: 'INVENTORY_PERMISSION_DENIED', required });
      }
      scopes.set(req, { organizationId, aggregate: true, sites });
      next();
    } catch (err) {
      logger.error({ err: (err as Error).message }, '[aggregateScope] authorization failed');
      res.status(503).json({ error: 'Inventory authorization unavailable', code: 'INVENTORY_AUTHZ_UNAVAILABLE' });
    }
  }) as RequestHandler;
}
