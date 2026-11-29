/**
 * Authenticated /api/v1 routes: link an EXISTING organization to an
 * integration (one-time code), list/suspend/resume integrations. OWNER only —
 * deliberately NOT available to federated sessions (an integration must not
 * be able to authorize further integrations) or API keys.
 */
import { Router, type NextFunction, type Response } from 'express';
import type { AuthRequest } from '../auth/types.js';
import prisma from '../db.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { resolveOrganization } from '../tenancy/context.js';
import { badRequest, forbidden, notFound } from '../http/errors.js';
import { getParam } from '../http/validate.js';
import { writeAuditLog, auditFromRequest } from '../audit/auditLog.js';
import { resumeTenantLink, setServiceAccess, suspendTenantLink } from './linkLifecycle.js';

const router = Router();
export const LINK_CODE_TTL_HOURS = 24;

async function requireOwner(req: AuthRequest) {
  if (!req.user || req.user.kind !== 'session' || req.user.federated) {
    throw forbidden('ORGANIZATION_ROLE_REQUIRED', 'Only an organization owner signed in natively may manage integrations');
  }
  const r = await resolveOrganization(req.user, getParam(req, 'id'), req.method);
  if (!r.ok) throw forbidden(r.code, r.error);
  if (r.ctx.role !== 'OWNER') throw forbidden('ORGANIZATION_ROLE_REQUIRED', 'Only an organization owner may manage integrations');
  return r.ctx;
}

const wrap = (fn: (req: AuthRequest, res: Response) => Promise<void>) => (req: AuthRequest, res: Response, next: NextFunction) => {
  fn(req, res).catch(next);
};

router.post(
  '/organizations/:id/integration-link-codes',
  wrap(async (req, res) => {
    const ctx = await requireOwner(req);
    const code = randomToken(24);
    const expiresAt = new Date(Date.now() + LINK_CODE_TTL_HOURS * 3_600_000);
    const row = await prisma.integrationLinkCode.create({
      data: { organizationId: ctx.organizationId, codeHash: sha256(code), createdById: req.user!.id, expiresAt },
    });
    await writeAuditLog({ ...auditFromRequest(req), organizationId: ctx.organizationId, action: 'integration.link_code.created', entityType: 'IntegrationLinkCode', entityId: row.id });
    res.status(201).json({ code, expiresAt: expiresAt.toISOString() });
  }),
);

router.get(
  '/organizations/:id/integrations',
  wrap(async (req, res) => {
    const ctx = await requireOwner(req);
    const links = await prisma.integrationTenantLink.findMany({
      where: { organizationId: ctx.organizationId },
      include: { integration: true, siteLinks: { include: { site: { select: { id: true, name: true } } } } },
      orderBy: { createdAt: 'asc' },
    });
    res.json({
      integrations: links.map((l) => ({
        integrationId: l.integrationId,
        name: l.integration.name,
        kind: l.integration.kind,
        status: l.integration.status === 'ACTIVE' ? l.status : 'DISABLED',
        linkStatus: l.status,
        serviceAccessEnabled: l.serviceAccessEnabled,
        externalOrganizationId: l.externalOrganizationId,
        linkedAt: l.createdAt.toISOString(),
        sites: l.siteLinks.map((s) => ({ siteId: s.siteId, name: s.site.name, externalSiteId: s.externalSiteId })),
      })),
    });
  }),
);

router.post(
  '/organizations/:id/integrations/:integrationId/suspend',
  wrap(async (req, res) => {
    const ctx = await requireOwner(req);
    const integrationId = getParam(req, 'integrationId');
    // Link → SUSPENDED, ALL sessions (FEDERATED and DELEGATED) of the integration held by this organization's members
    // revoked, federated memberships DISABLED (audited per membership).
    const out = await suspendTenantLink(ctx.organizationId, integrationId, auditFromRequest(req));
    if (!out.found) throw notFound('INTEGRATION_NOT_LINKED', 'Integration is not linked to this organization');
    res.json({ integrationId, status: 'SUSPENDED' });
  }),
);

/** Explicit, audited reactivation. Federated memberships re-enable on the user's next successful exchange. */
router.post(
  '/organizations/:id/integrations/:integrationId/resume',
  wrap(async (req, res) => {
    const ctx = await requireOwner(req);
    const integrationId = getParam(req, 'integrationId');
    const found = await resumeTenantLink(ctx.organizationId, integrationId, auditFromRequest(req));
    if (!found) throw notFound('INTEGRATION_NOT_LINKED', 'Integration is not linked to this organization');
    res.json({ integrationId, status: 'ACTIVE' });
  }),
);

/** Owner switch for the integration's SERVICE (background-operation) access to this organization. Body: { enabled: boolean }. */
router.post(
  '/organizations/:id/integrations/:integrationId/service-access',
  wrap(async (req, res) => {
    const ctx = await requireOwner(req);
    const integrationId = getParam(req, 'integrationId');
    const enabled = (req.body as { enabled?: unknown } | undefined)?.enabled;
    if (typeof enabled !== 'boolean') throw badRequest('INVALID_BODY', 'enabled (boolean) is required');
    const out = await setServiceAccess(ctx.organizationId, integrationId, enabled, auditFromRequest(req));
    if (!out.found) throw notFound('INTEGRATION_NOT_LINKED', 'Integration is not linked to this organization');
    res.json({ integrationId, serviceAccessEnabled: enabled, sessionsRevoked: out.sessionsRevoked });
  }),
);

export default router;
