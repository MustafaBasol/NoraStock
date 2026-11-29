/**
 * Organization API keys (feature `api.access`, OWNER/ORG_ADMIN). Each key is
 * backed by a dedicated service user so ledger rows written through it are
 * attributable. The plaintext (`nsk_…`) is returned exactly once.
 */
import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { StockRole as StockRoleEnum } from '@prisma/client';
import prisma from '../db.js';
import type { AuthRequest } from '../auth/types.js';
import { API_KEY_PREFIX, API_KEY_SCOPES } from '../auth/authenticate.js';
import { auditFromRequest, writeAuditLogInTx } from '../audit/auditLog.js';
import { hasFeature } from '../entitlements/entitlements.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { badRequest, forbidden, HttpError, notFound } from '../http/errors.js';
import { getParam, parse } from '../http/validate.js';
import { canGrantRole } from '../permissions/roles.js';
import { ADMIN_ROLES, requireNativeSession, requireOrgAccess, sessionPrincipal } from './common.js';
import { SERVICE_EMAIL_DOMAIN } from './helpers.js';
import { assertSitesInOrganization, isOrgWideRole } from './membershipOps.js';

const router = Router();

async function requireApiAccess(req: AuthRequest, opts: { mutate?: boolean } = {}) {
  if (opts.mutate) requireNativeSession(req);
  else sessionPrincipal(req);
  const ctx = await requireOrgAccess(req, ADMIN_ROLES);
  if (!(await hasFeature(ctx.organizationId, 'api.access'))) {
    throw new HttpError(403, 'MODULE_NOT_ENTITLED', "The 'api.access' module is not enabled for this organization", { moduleKey: 'api.access' });
  }
  return ctx;
}

const createSchema = z.object({
  name: z.string().trim().min(1).max(100),
  role: z.enum(StockRoleEnum),
  siteIds: z.array(z.string().min(1)).max(500).default([]),
  /** [] = full role permissions; 'read' = GET/HEAD only (enforced in authenticate). Unknown scopes are rejected. */
  scopes: z.array(z.enum(API_KEY_SCOPES)).max(API_KEY_SCOPES.length).default([]),
  expiresAt: z.coerce.date().optional(),
});

function view(k: {
  id: string; name: string; prefix: string; role: string; siteIds: string[]; scopes: string[]; createdById: string;
  lastUsedAt: Date | null; expiresAt: Date | null; revokedAt: Date | null; createdAt: Date;
}) {
  return {
    id: k.id, name: k.name, prefix: k.prefix, role: k.role, siteIds: k.siteIds, scopes: k.scopes, createdById: k.createdById,
    lastUsedAt: k.lastUsedAt, expiresAt: k.expiresAt, revokedAt: k.revokedAt, createdAt: k.createdAt,
  };
}

router.get('/organizations/:id/api-keys', async (req: AuthRequest, res) => {
  const ctx = await requireApiAccess(req);
  const keys = await prisma.apiKey.findMany({ where: { organizationId: ctx.organizationId }, orderBy: { createdAt: 'desc' } });
  res.json({ items: keys.map(view) });
});

router.post('/organizations/:id/api-keys', async (req: AuthRequest, res) => {
  const ctx = await requireApiAccess(req, { mutate: true });
  const body = parse(createSchema, req.body);
  if (isOrgWideRole(body.role)) throw badRequest('API_KEY_ROLE_NOT_ALLOWED', 'API keys cannot hold OWNER or ORG_ADMIN');
  if (!canGrantRole(ctx.role, body.role)) throw forbidden('ROLE_NOT_GRANTABLE', 'You cannot grant this role');
  if (body.expiresAt && body.expiresAt <= new Date()) throw badRequest('EXPIRES_IN_PAST', 'expiresAt must be in the future');
  const siteIds = [...new Set(body.siteIds)];

  const id = randomUUID();
  const plaintext = `${API_KEY_PREFIX}${randomToken(32)}`;
  const key = await prisma.$transaction(async (tx) => {
    await assertSitesInOrganization(tx, ctx.organizationId, siteIds);
    const serviceUser = await tx.user.create({
      data: { email: `apikey-${id}@${SERVICE_EMAIL_DOMAIN}`, name: `API key: ${body.name}`, passwordHash: null, isActive: true },
    });
    const k = await tx.apiKey.create({
      data: {
        id,
        organizationId: ctx.organizationId,
        name: body.name,
        prefix: plaintext.slice(0, API_KEY_PREFIX.length + 8),
        keyHash: sha256(plaintext),
        role: body.role,
        serviceUserId: serviceUser.id,
        scopes: [...new Set(body.scopes)],
        siteIds,
        createdById: req.user!.id,
        expiresAt: body.expiresAt ?? null,
      },
    });
    await writeAuditLogInTx(tx, {
      ...auditFromRequest(req),
      organizationId: ctx.organizationId,
      action: 'api_key.created',
      entityType: 'ApiKey',
      entityId: k.id,
      metadata: { name: k.name, role: k.role, siteIds, expiresAt: k.expiresAt?.toISOString() ?? null },
    });
    return k;
  });
  res.status(201).json({ ...view(key), key: plaintext });
});

router.delete('/organizations/:id/api-keys/:keyId', async (req: AuthRequest, res) => {
  const ctx = await requireApiAccess(req, { mutate: true });
  const keyId = getParam(req, 'keyId');
  await prisma.$transaction(async (tx) => {
    const k = await tx.apiKey.findFirst({ where: { id: keyId, organizationId: ctx.organizationId } });
    if (!k) throw notFound('API_KEY_NOT_FOUND', 'API key not found');
    if (k.revokedAt) return;
    await tx.apiKey.update({ where: { id: k.id }, data: { revokedAt: new Date() } });
    await tx.user.update({ where: { id: k.serviceUserId }, data: { isActive: false } });
    await writeAuditLogInTx(tx, { ...auditFromRequest(req), organizationId: ctx.organizationId, action: 'api_key.revoked', entityType: 'ApiKey', entityId: k.id, metadata: { name: k.name } });
  });
  res.status(204).end();
});

export default router;
