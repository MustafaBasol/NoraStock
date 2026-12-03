// Ported from NoraMedi server/src/routes/users.ts (GET /users/clinic-staff, /users/handover-targets,
// /users/clinic-custody-directory) + services/users/clinicStaffDirectory.ts @35fe2b53 — membership/site-access based
// directory of the RESOLVED site (inventoryContext), same permission gates and role filters, names only (no PII).
/**
 * Site member directories backing the custody pickers. Paths are kept for UI compatibility.
 *
 * Who appears: users with an ACTIVE, non-disabled account and an ACTIVE membership that reaches the resolved site —
 * OWNER / ORG_ADMIN / `allSites` members count for every site of the organization, everyone else needs a SiteAccess
 * row for this site. Members of other sites/organizations never appear. API-key service users
 * (`@service.norastock.invalid`) are never offered. The effective role of a candidate is the role they hold AT this
 * site (membership role for org-wide, SiteAccess role otherwise).
 *
 *  - GET /users/clinic-staff        gate `inventory.transfer.create`; transfer-target picker: excludes candidates whose
 *    effective role holds `inventory.handover.receive` (those go through the handover action) and `excludeUserId`.
 *  - GET /users/handover-targets    gate `inventory.handover.create`; only candidates whose effective role holds
 *    `inventory.handover.receive` (derived from the permission matrix, never a hardcoded role name).
 *  - GET /users/clinic-custody-directory  gate `inventory.location.read`; every member, undifferentiated by role.
 *
 * Response: `[{ id, name, firstName, lastName }]` — NoraStock users have one display `name`; `firstName` mirrors it and
 * `lastName` is '' so ported UI that renders `${firstName} ${lastName}` keeps working.
 */
import express, { type Response } from 'express';
import prisma from '../db.js';
import type { AuthRequest } from '../auth/types.js';
import { requireInventoryProPermission, inventoryContext } from '../middleware/inventoryAuth.js';
import { hasInventoryPermission } from '../permissions/inventoryPermissions.js';
import { ORG_WIDE_ROLES, type StockRole } from '../permissions/roles.js';
import { SERVICE_EMAIL_DOMAIN } from '../platform/helpers.js';
import { queryString } from '../http/validate.js';
import { usersBlockedAtSite } from '../integration/remoteState.js';

const router = express.Router();

export interface SiteDirectoryEntry {
  id: string;
  name: string;
  firstName: string;
  lastName: string;
}

interface Candidate extends SiteDirectoryEntry {
  effectiveRole: StockRole;
}

async function listSiteMembersWithEffectiveRole(organizationId: string, siteId: string): Promise<Candidate[]> {
  const memberships = await prisma.membership.findMany({
    where: {
      organizationId,
      status: 'ACTIVE',
      user: { isActive: true, NOT: { email: { endsWith: `@${SERVICE_EMAIL_DOMAIN}` } } },
      OR: [{ allSites: true }, { role: { in: [...ORG_WIDE_ROLES] } }, { siteAccess: { some: { siteId, organizationId } } }],
    },
    select: {
      role: true,
      allSites: true,
      user: { select: { id: true, name: true } },
      siteAccess: { where: { siteId, organizationId }, select: { role: true } },
    },
    orderBy: { user: { name: 'asc' } },
  });
  const out: Candidate[] = [];
  // NoraMedi-managed state (contract 1.4.0): disabled subjects and users federated through an integration that suspended this site are not listed.
  const blocked = await usersBlockedAtSite(memberships.map((m) => m.user.id), organizationId, siteId);
  for (const m of memberships) {
    if (blocked.has(m.user.id)) continue;
    const effectiveRole = ORG_WIDE_ROLES.has(m.role) || m.allSites ? m.role : m.siteAccess[0]?.role;
    if (!effectiveRole) continue;
    out.push({ id: m.user.id, name: m.user.name, firstName: m.user.name, lastName: '', effectiveRole });
  }
  return out;
}

const project = ({ id, name, firstName, lastName }: Candidate): SiteDirectoryEntry => ({ id, name, firstName, lastName });
const canReceiveHandover = (c: Candidate) => hasInventoryPermission(c.effectiveRole, 'inventory.handover.receive');

router.get('/users/clinic-staff', requireInventoryProPermission('inventory.transfer.create'), async (req: AuthRequest, res: Response) => {
  try {
    const ctx = inventoryContext(req);
    const excludeUserId = queryString(req.query.excludeUserId);
    const candidates = await listSiteMembersWithEffectiveRole(ctx.organizationId, ctx.siteId);
    res.json(candidates.filter((c) => c.id !== excludeUserId).filter((c) => !canReceiveHandover(c)).map(project));
  } catch {
    res.status(500).json({ error: 'Failed to fetch site staff directory' });
  }
});

router.get('/users/handover-targets', requireInventoryProPermission('inventory.handover.create'), async (req: AuthRequest, res: Response) => {
  try {
    const ctx = inventoryContext(req);
    const candidates = await listSiteMembersWithEffectiveRole(ctx.organizationId, ctx.siteId);
    res.json(candidates.filter(canReceiveHandover).map(project));
  } catch {
    res.status(500).json({ error: 'Failed to fetch handover targets' });
  }
});

router.get('/users/clinic-custody-directory', requireInventoryProPermission('inventory.location.read'), async (req: AuthRequest, res: Response) => {
  try {
    const ctx = inventoryContext(req);
    res.json((await listSiteMembersWithEffectiveRole(ctx.organizationId, ctx.siteId)).map(project));
  } catch {
    res.status(500).json({ error: 'Failed to fetch custody directory' });
  }
});

export default router;
