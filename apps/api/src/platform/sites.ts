/** Site (branch / clinic / store) administration. */
import { Router } from 'express';
import { z } from 'zod';
import prisma from '../db.js';
import type { AuthRequest } from '../auth/types.js';
import { auditFromRequest, writeAuditLogInTx } from '../audit/auditLog.js';
import { HttpError, notFound } from '../http/errors.js';
import { getParam, parse } from '../http/validate.js';
import { ADMIN_ROLES, requireNativeSession, requireOrgAccess } from './common.js';

const router = Router();

const siteFields = {
  name: z.string().trim().min(1).max(120),
  code: z.string().trim().min(1).max(32).nullable(),
  address: z.string().trim().max(300).nullable(),
  timezone: z.string().trim().min(1).max(64).nullable(),
};
const createSchema = z.object({ ...siteFields, code: siteFields.code.optional(), address: siteFields.address.optional(), timezone: siteFields.timezone.optional() });
const updateSchema = z
  .object({ name: siteFields.name.optional(), code: siteFields.code.optional(), address: siteFields.address.optional(), timezone: siteFields.timezone.optional() })
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' });

router.get('/organizations/:id/sites', async (req: AuthRequest, res) => {
  const ctx = await requireOrgAccess(req, ADMIN_ROLES);
  const sites = await prisma.site.findMany({ where: { organizationId: ctx.organizationId }, orderBy: { name: 'asc' } });
  res.json({ items: sites });
});

router.post('/organizations/:id/sites', async (req: AuthRequest, res) => {
  requireNativeSession(req);
  const ctx = await requireOrgAccess(req, ADMIN_ROLES);
  const body = parse(createSchema, req.body);
  const site = await prisma.$transaction(async (tx) => {
    const s = await tx.site.create({ data: { organizationId: ctx.organizationId, ...body } });
    await writeAuditLogInTx(tx, { ...auditFromRequest(req), organizationId: ctx.organizationId, siteId: s.id, action: 'site.created', entityType: 'Site', entityId: s.id });
    return s;
  });
  res.status(201).json(site);
});

async function ownSite(organizationId: string, siteId: string) {
  const site = await prisma.site.findFirst({ where: { id: siteId, organizationId } });
  if (!site) throw notFound('SITE_NOT_FOUND', 'Site not found');
  return site;
}

router.patch('/organizations/:id/sites/:siteId', async (req: AuthRequest, res) => {
  requireNativeSession(req);
  const ctx = await requireOrgAccess(req, ADMIN_ROLES);
  const body = parse(updateSchema, req.body);
  const site = await ownSite(ctx.organizationId, getParam(req, 'siteId'));
  const updated = await prisma.$transaction(async (tx) => {
    const s = await tx.site.update({ where: { id: site.id }, data: body });
    await writeAuditLogInTx(tx, {
      ...auditFromRequest(req),
      organizationId: ctx.organizationId,
      siteId: s.id,
      action: 'site.updated',
      entityType: 'Site',
      entityId: s.id,
      metadata: { fields: Object.keys(body) },
    });
    return s;
  });
  res.json(updated);
});

async function setActive(req: AuthRequest, active: boolean) {
  requireNativeSession(req);
  const ctx = await requireOrgAccess(req, ADMIN_ROLES);
  const site = await ownSite(ctx.organizationId, getParam(req, 'siteId'));
  return prisma.$transaction(async (tx) => {
    if (!active && site.isActive) {
      const others = await tx.site.count({ where: { organizationId: ctx.organizationId, isActive: true, id: { not: site.id } } });
      if (others === 0) throw new HttpError(409, 'LAST_ACTIVE_SITE', 'An organization needs at least one active site');
    }
    const s = await tx.site.update({ where: { id: site.id }, data: { isActive: active } });
    await writeAuditLogInTx(tx, {
      ...auditFromRequest(req),
      organizationId: ctx.organizationId,
      siteId: s.id,
      action: active ? 'site.activated' : 'site.deactivated',
      entityType: 'Site',
      entityId: s.id,
    });
    return s;
  });
}

router.post('/organizations/:id/sites/:siteId/deactivate', async (req: AuthRequest, res) => {
  res.json(await setActive(req, false));
});
router.post('/organizations/:id/sites/:siteId/activate', async (req: AuthRequest, res) => {
  res.json(await setActive(req, true));
});

export default router;
