/** Organization lifecycle: create, context, update, audit log, close. */
import { Router } from 'express';
import { z } from 'zod';
import type { OrganizationContextResponse, FeatureKeyName } from '@norastock/contracts';
import prisma from '../db.js';
import { config } from '../config.js';
import type { AuthRequest } from '../auth/types.js';
import { auditFromRequest, writeAuditLogInTx } from '../audit/auditLog.js';
import { forbidden, HttpError } from '../http/errors.js';
import { parse, queryString } from '../http/validate.js';
import { inventoryPermissionsForRole } from '../permissions/inventoryPermissions.js';
import { resolveFeatures } from '../entitlements/entitlements.js';
import { accessibleSites } from '../tenancy/context.js';
import { federatedSiteLinkStates, suspendedSitesOf } from '../integration/remoteState.js';
import { ADMIN_ROLES, requireNativeSession, requireOrgAccess, sessionPrincipal } from './common.js';
import { clampLimit, decodeCursor, encodeCursor, INDUSTRIES } from './helpers.js';
import { createOrganizationWithOwner } from './organizationFactory.js';

const router = Router();

const createSchema = z.object({
  name: z.string().trim().min(2).max(120),
  industry: z.enum(INDUSTRIES).optional(),
  locale: z.string().trim().min(2).max(10).optional(),
  currency: z.string().trim().length(3).toUpperCase().optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
});

router.post('/organizations', async (req: AuthRequest, res) => {
  const principal = sessionPrincipal(req);
  if (principal.federated) throw forbidden('FEDERATED_CANNOT_CREATE_ORGANIZATION', 'Federated accounts cannot create organizations');
  if (config.ALLOW_SELF_SIGNUP !== 'true' && !principal.isPlatformAdmin) {
    throw new HttpError(403, 'SIGNUP_DISABLED', 'Organization creation is disabled');
  }
  const body = parse(createSchema, req.body);
  const org = await prisma.$transaction(async (tx) => {
    const o = await createOrganizationWithOwner(tx, { userId: principal.id, ...body });
    await writeAuditLogInTx(tx, { ...auditFromRequest(req), organizationId: o.id, action: 'organization.created', entityType: 'Organization', entityId: o.id });
    return o;
  });
  res.status(201).json({ id: org.id, name: org.name, slug: org.slug, status: org.status, industry: org.industry });
});

router.get('/organizations/:id/context', async (req: AuthRequest, res) => {
  const ctx = await requireOrgAccess(req);
  const [org, sites, features, siteRows] = await Promise.all([
    prisma.organization.findUniqueOrThrow({ where: { id: ctx.organizationId } }),
    accessibleSites(req.user!, ctx.organizationId),
    resolveFeatures(ctx.organizationId),
    prisma.site.findMany({ where: { organizationId: ctx.organizationId }, select: { id: true, code: true } }),
  ]);
  const codes = new Map(siteRows.map((s) => [s.id, s.code]));
  const body: OrganizationContextResponse = {
    organization: {
      id: org.id,
      name: org.name,
      slug: org.slug,
      status: org.status,
      industry: org.industry,
      defaultLocale: org.defaultLocale,
      currency: org.currency,
      timezone: org.timezone,
    },
    membershipRole: ctx.role,
    features: features as Record<FeatureKeyName, boolean>,
    sites: sites.map((s) => ({
      id: s.siteId,
      name: s.name,
      code: codes.get(s.siteId) ?? null,
      isActive: s.isActive,
      role: s.role,
      permissions: [...inventoryPermissionsForRole(s.role)],
    })),
  };
  res.json(body);
});

const patchSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    industry: z.enum(INDUSTRIES).optional(),
    defaultLocale: z.string().trim().min(2).max(10).optional(),
    currency: z.string().trim().length(3).toUpperCase().optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' });

router.patch('/organizations/:id', async (req: AuthRequest, res) => {
  requireNativeSession(req);
  const ctx = await requireOrgAccess(req, ADMIN_ROLES);
  const body = parse(patchSchema, req.body);
  const { settings, ...rest } = body;
  const org = await prisma.$transaction(async (tx) => {
    const o = await tx.organization.update({
      where: { id: ctx.organizationId },
      data: { ...rest, ...(settings ? { settings: settings as object } : {}) },
    });
    await writeAuditLogInTx(tx, {
      ...auditFromRequest(req),
      organizationId: o.id,
      action: 'organization.updated',
      entityType: 'Organization',
      entityId: o.id,
      metadata: { fields: Object.keys(body) },
    });
    return o;
  });
  res.json({
    id: org.id,
    name: org.name,
    slug: org.slug,
    status: org.status,
    industry: org.industry,
    defaultLocale: org.defaultLocale,
    currency: org.currency,
    timezone: org.timezone,
    settings: org.settings,
  });
});

router.get('/organizations/:id/audit-logs', async (req: AuthRequest, res) => {
  const ctx = await requireOrgAccess(req, ADMIN_ROLES);
  const limit = clampLimit(req.query.limit, 50, 200);
  const cursor = decodeCursor(queryString(req.query.cursor));
  const action = queryString(req.query.action);
  const entityType = queryString(req.query.entityType);
  const suspendedHere = suspendedSitesOf(await federatedSiteLinkStates(req.user!.id, ctx.organizationId));
  const where = {
    organizationId: ctx.organizationId,
    // NoraMedi-suspended sites are invisible to a user federated through that integration: their per-site rows are not listed (org-level rows have siteId null).
    ...(suspendedHere.size > 0 ? { AND: [{ OR: [{ siteId: null }, { siteId: { notIn: [...suspendedHere] } }] }] } : {}),
    ...(action ? { action } : {}),
    ...(entityType ? { entityType } : {}),
    ...(cursor?.id && cursor.createdAt
      ? {
          OR: [
            { createdAt: { lt: new Date(cursor.createdAt) } },
            { createdAt: new Date(cursor.createdAt), id: { lt: cursor.id } },
          ],
        }
      : {}),
  };
  const rows = await prisma.auditLog.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit + 1 });
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  // Actor resolution for the Settings > Audit log page (it renders actorName / actorEmail). A name and e-mail are only disclosed for users who
  // are (or were) members of THIS organization; any other actor (platform admin, deleted membership, integration / system rows) stays
  // anonymous here and the row keeps its actorType / integrationId. The raw row fields are unchanged (additive response fields only).
  const actorIds = [...new Set(page.map((r) => r.actorUserId).filter((x): x is string => !!x))];
  const members = actorIds.length
    ? await prisma.membership.findMany({ where: { organizationId: ctx.organizationId, userId: { in: actorIds } }, select: { user: { select: { id: true, name: true, email: true } } } })
    : [];
  const actors = new Map(members.map((m) => [m.user.id, m.user]));
  res.json({
    items: page.map((r) => {
      const a = r.actorUserId ? actors.get(r.actorUserId) : undefined;
      return { ...r, actorName: a?.name ?? null, actorEmail: a?.email ?? null };
    }),
    nextCursor: rows.length > limit && last ? encodeCursor({ id: last.id, createdAt: last.createdAt.toISOString() }) : null,
  });
});

router.post('/organizations/:id/close', async (req: AuthRequest, res) => {
  requireNativeSession(req);
  const ctx = await requireOrgAccess(req, ['OWNER']);
  const body = parse(z.object({ confirmSlug: z.string().optional() }), req.body ?? {});
  const org = await prisma.organization.findUniqueOrThrow({ where: { id: ctx.organizationId } });
  if (body.confirmSlug !== undefined && body.confirmSlug !== org.slug) {
    throw new HttpError(400, 'CONFIRMATION_MISMATCH', 'confirmSlug does not match the organization slug');
  }
  const closed = await prisma.$transaction(async (tx) => {
    const o = await tx.organization.update({ where: { id: org.id }, data: { status: 'CLOSED', closedAt: new Date() } });
    await writeAuditLogInTx(tx, {
      ...auditFromRequest(req),
      organizationId: o.id,
      action: 'organization.closed',
      entityType: 'Organization',
      entityId: o.id,
      metadata: { previousStatus: org.status },
    });
    return o;
  });
  res.json({ id: closed.id, status: closed.status, closedAt: closed.closedAt });
});

export default router;
