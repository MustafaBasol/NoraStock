/** Organization members: list, role/site/status changes, removal. */
import { Router } from 'express';
import { z } from 'zod';
import { StockRole as StockRoleEnum } from '@prisma/client';
import prisma from '../db.js';
import type { AuthRequest } from '../auth/types.js';
import { auditFromRequest, writeAuditLogInTx } from '../audit/auditLog.js';
import { forbidden, HttpError, notFound } from '../http/errors.js';
import { getParam, parse } from '../http/validate.js';
import { canGrantRole } from '../permissions/roles.js';
import { ADMIN_ROLES, requireNativeSession, requireOrgAccess } from './common.js';
import { isFederatedEmail } from './helpers.js';
import {
  assertGrantableSiteRoles,
  assertSitesInOrganization,
  isOrgWideRole,
  lockOrganization,
  replaceSiteAccess,
} from './membershipOps.js';

const router = Router();

type MemberRow = Awaited<ReturnType<typeof loadMembers>>[number];

async function loadMembers(organizationId: string, membershipId?: string) {
  return prisma.membership.findMany({
    where: { organizationId, ...(membershipId ? { id: membershipId } : {}) },
    include: { user: { select: { id: true, email: true, name: true, lastLoginAt: true, isActive: true } }, siteAccess: true },
    orderBy: { createdAt: 'asc' },
  });
}

function view(m: MemberRow) {
  return {
    id: m.id,
    userId: m.userId,
    email: m.user.email,
    name: m.user.name,
    lastLoginAt: m.user.lastLoginAt,
    federated: isFederatedEmail(m.user.email),
    role: m.role,
    allSites: m.allSites || isOrgWideRole(m.role),
    status: m.status,
    sites: m.siteAccess.map((a) => ({ siteId: a.siteId, role: a.role })),
    createdAt: m.createdAt,
  };
}

router.get('/organizations/:id/members', async (req: AuthRequest, res) => {
  const ctx = await requireOrgAccess(req, ADMIN_ROLES);
  res.json({ items: (await loadMembers(ctx.organizationId)).map(view) });
});

const siteGrant = z.object({ siteId: z.string().min(1), role: z.enum(StockRoleEnum).optional() });
const patchSchema = z
  .object({
    role: z.enum(StockRoleEnum).optional(),
    allSites: z.boolean().optional(),
    sites: z.array(siteGrant).max(500).optional(),
    status: z.enum(['ACTIVE', 'DISABLED']).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' });

/** Throws LAST_OWNER when `membership` is the only ACTIVE OWNER. Call inside the org lock. */
async function assertNotLastOwner(tx: Parameters<typeof lockOrganization>[0], organizationId: string, membershipId: string) {
  const others = await tx.membership.count({ where: { organizationId, role: 'OWNER', status: 'ACTIVE', id: { not: membershipId } } });
  if (others === 0) throw new HttpError(409, 'LAST_OWNER', 'The last active OWNER cannot be demoted, disabled or removed');
}

router.patch('/organizations/:id/members/:membershipId', async (req: AuthRequest, res) => {
  const ctx = await requireOrgAccess(req, ADMIN_ROLES);
  const actor = requireNativeSession(req);
  const body = parse(patchSchema, req.body);
  const membershipId = getParam(req, 'membershipId');

  const updated = await prisma.$transaction(async (tx) => {
    await lockOrganization(tx, ctx.organizationId);
    const m = await tx.membership.findFirst({ where: { id: membershipId, organizationId: ctx.organizationId }, include: { siteAccess: true } });
    if (!m) throw notFound('MEMBER_NOT_FOUND', 'Member not found');
    const isSelf = m.userId === actor.id;

    if (isSelf) {
      if (body.role !== undefined && body.role !== m.role) throw forbidden('CANNOT_CHANGE_OWN_ROLE', 'You cannot change your own role');
      if (body.status !== undefined && body.status !== m.status) throw forbidden('CANNOT_CHANGE_OWN_STATUS', 'You cannot change your own status');
      if (body.allSites !== undefined && body.allSites !== m.allSites) throw forbidden('CANNOT_CHANGE_OWN_ACCESS', 'You cannot change your own site access');
    }
    if (!canGrantRole(ctx.role, m.role)) throw forbidden('ROLE_HIERARCHY', 'You cannot modify a member of equal or higher rank');
    const newRole = body.role ?? m.role;
    if (body.role !== undefined && body.role !== m.role && !canGrantRole(ctx.role, newRole)) {
      throw forbidden('ROLE_NOT_GRANTABLE', 'You cannot grant this role');
    }
    const newStatus = body.status ?? m.status;
    if (m.role === 'OWNER' && m.status === 'ACTIVE' && (newRole !== 'OWNER' || newStatus !== 'ACTIVE')) {
      await assertNotLastOwner(tx, ctx.organizationId, m.id);
    }

    const orgWide = isOrgWideRole(newRole);
    const newAllSites = orgWide ? true : (body.allSites ?? m.allSites);
    if (body.sites && newAllSites) throw new HttpError(400, 'SITES_WITH_ALL_SITES', 'Cannot list sites for an all-sites member');
    if (body.sites) {
      await assertSitesInOrganization(tx, ctx.organizationId, body.sites.map((s) => s.siteId));
      assertGrantableSiteRoles(ctx.role, newRole, body.sites);
    }

    await tx.membership.update({ where: { id: m.id }, data: { role: newRole, allSites: newAllSites, status: newStatus } });
    const ref = { id: m.id, organizationId: ctx.organizationId, userId: m.userId };
    if (newAllSites) {
      await tx.siteAccess.deleteMany({ where: { membershipId: m.id } });
    } else if (body.sites) {
      await replaceSiteAccess(tx, ref, newRole, body.sites);
    } else if (body.role !== undefined && body.role !== m.role) {
      // Role change without an explicit site list: existing grants follow the new role.
      assertGrantableSiteRoles(ctx.role, newRole, m.siteAccess.map((a) => ({ siteId: a.siteId })));
      await tx.siteAccess.updateMany({ where: { membershipId: m.id }, data: { role: newRole } });
    }

    if (newStatus === 'DISABLED' && m.status !== 'DISABLED') {
      await tx.siteAccess.deleteMany({ where: { membershipId: m.id } });
      const other = await tx.membership.count({ where: { userId: m.userId, status: 'ACTIVE', id: { not: m.id } } });
      if (other === 0) await tx.authSession.updateMany({ where: { userId: m.userId, revokedAt: null }, data: { revokedAt: new Date() } });
    }

    await writeAuditLogInTx(tx, {
      ...auditFromRequest(req),
      organizationId: ctx.organizationId,
      action: 'member.updated',
      entityType: 'Membership',
      entityId: m.id,
      metadata: {
        userId: m.userId,
        from: { role: m.role, allSites: m.allSites, status: m.status },
        to: { role: newRole, allSites: newAllSites, status: newStatus },
        ...(body.sites ? { sites: body.sites.map((s) => s.siteId) } : {}),
      },
    });
    return m.id;
  });
  const [row] = await loadMembers(ctx.organizationId, updated);
  res.json(view(row!));
});

router.delete('/organizations/:id/members/:membershipId', async (req: AuthRequest, res) => {
  const ctx = await requireOrgAccess(req, ADMIN_ROLES);
  const actor = requireNativeSession(req);
  const membershipId = getParam(req, 'membershipId');
  await prisma.$transaction(async (tx) => {
    await lockOrganization(tx, ctx.organizationId);
    const m = await tx.membership.findFirst({ where: { id: membershipId, organizationId: ctx.organizationId } });
    if (!m) throw notFound('MEMBER_NOT_FOUND', 'Member not found');
    if (m.userId === actor.id) throw forbidden('CANNOT_REMOVE_SELF', 'You cannot remove yourself');
    if (!canGrantRole(ctx.role, m.role)) throw forbidden('ROLE_HIERARCHY', 'You cannot remove a member of equal or higher rank');
    if (m.role === 'OWNER' && m.status === 'ACTIVE') await assertNotLastOwner(tx, ctx.organizationId, m.id);
    await tx.membership.update({ where: { id: m.id }, data: { status: 'DISABLED' } });
    await tx.siteAccess.deleteMany({ where: { membershipId: m.id } });
    const other = await tx.membership.count({ where: { userId: m.userId, status: 'ACTIVE', id: { not: m.id } } });
    if (other === 0) await tx.authSession.updateMany({ where: { userId: m.userId, revokedAt: null }, data: { revokedAt: new Date() } });
    await writeAuditLogInTx(tx, {
      ...auditFromRequest(req),
      organizationId: ctx.organizationId,
      action: 'member.removed',
      entityType: 'Membership',
      entityId: m.id,
      metadata: { userId: m.userId, role: m.role },
    });
  });
  res.status(204).end();
});

export default router;
