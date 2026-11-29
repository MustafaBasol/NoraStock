/**
 * Invitations. Mounted BEFORE `authenticate`: admin routes call `authenticate`
 * explicitly; the preview and accept endpoints are public (the token is the
 * credential). Tokens are stored hashed; the plaintext accept URL is returned
 * exactly once, at creation.
 */
import { Router } from 'express';
import { z } from 'zod';
import { StockRole as StockRoleEnum } from '@prisma/client';
import type { SessionTokensResponse } from '@norastock/contracts';
import prisma from '../db.js';
import { config } from '../config.js';
import { authenticate } from '../auth/authenticate.js';
import type { AuthRequest } from '../auth/types.js';
import { verifyAccessToken } from '../auth/tokens.js';
import { hashPassword, validatePasswordStrength } from '../auth/password.js';
import { issueSession } from '../auth/sessions.js';
import { auditFromRequest, writeAuditLogInTx } from '../audit/auditLog.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { badRequest, forbidden, HttpError, notFound, unauthorized } from '../http/errors.js';
import { getParam, parse } from '../http/validate.js';
import { canGrantRole } from '../permissions/roles.js';
import { ADMIN_ROLES, requireNativeSession, requireOrgAccess, setRefreshCookie, toSessionUser } from './common.js';
import { emailSchema, isFederatedEmail, isReservedEmail, maskEmail } from './helpers.js';
import { cancelPendingEmails, enqueueEmail, kickEmailOutbox } from './emailOutbox.js';
import { assertGrantableSiteRoles, assertSitesInOrganization, isOrgWideRole, lockOrganization, replaceSiteAccess } from './membershipOps.js';

const router = Router();
const INVITATION_TTL_MS = 7 * 86_400_000;
const HOUR_MS = 3_600_000;

/**
 * The plaintext accept URL is returned to the inviting admin ONLY for log/memory mail providers outside production (local
 * development and tests: no mailbox to open). With a real provider the link exists solely in the mail to the invitee — otherwise an
 * admin could accept an invitation for an address they do not own and mint an e-mail-verified account for it (M10).
 */
export function invitationAcceptUrlExposed(): boolean {
  return config.NODE_ENV !== 'production' && config.MAIL_PROVIDER !== 'smtp';
}

const rateLimited = (what: 'organization' | 'inviter') =>
  new HttpError(429, 'INVITATION_RATE_LIMITED', `Too many invitations sent by this ${what} in the last hour. Try again later.`);

const createSchema = z.object({
  email: emailSchema,
  role: z.enum(StockRoleEnum),
  allSites: z.boolean().optional(),
  siteIds: z.array(z.string().min(1)).max(500).optional(),
});

router.post('/organizations/:id/invitations', authenticate, async (req: AuthRequest, res) => {
  requireNativeSession(req);
  const ctx = await requireOrgAccess(req, ADMIN_ROLES);
  const body = parse(createSchema, req.body);
  if (config.REQUIRE_VERIFIED_EMAIL === 'true') {
    const inviter = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { emailVerifiedAt: true } });
    if (!inviter?.emailVerifiedAt) throw forbidden('EMAIL_NOT_VERIFIED', 'Verify your e-mail address before inviting people');
  }
  if (isReservedEmail(body.email)) throw badRequest('EMAIL_NOT_ALLOWED', 'This email address cannot be invited');
  if (!canGrantRole(ctx.role, body.role)) throw forbidden('ROLE_NOT_GRANTABLE', 'You cannot grant this role');
  const orgWide = isOrgWideRole(body.role);
  const allSites = orgWide ? true : (body.allSites ?? false);
  const siteIds = allSites ? [] : [...new Set(body.siteIds ?? [])];
  if (!allSites && siteIds.length === 0) throw badRequest('SITES_REQUIRED', 'Select at least one site (or allSites)');
  if (body.allSites && body.siteIds?.length) throw badRequest('SITES_WITH_ALL_SITES', 'Cannot list sites together with allSites');

  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);
  const org = await prisma.organization.findUniqueOrThrow({ where: { id: ctx.organizationId } });
  const invitation = await prisma.$transaction(async (tx) => {
    // M1: hourly caps on invitation mails (serialised per organization so parallel requests cannot overshoot).
    await lockOrganization(tx, ctx.organizationId);
    const since = new Date(Date.now() - HOUR_MS);
    if ((await tx.invitation.count({ where: { organizationId: ctx.organizationId, createdAt: { gt: since } } })) >= config.INVITATION_RATE_PER_ORG_HOUR) throw rateLimited('organization');
    if ((await tx.invitation.count({ where: { invitedById: req.user!.id, createdAt: { gt: since } } })) >= config.INVITATION_RATE_PER_INVITER_HOUR) throw rateLimited('inviter');
    await assertSitesInOrganization(tx, ctx.organizationId, siteIds);
    if (siteIds.length) assertGrantableSiteRoles(ctx.role, body.role, siteIds.map((siteId) => ({ siteId })));
    const existingUser = await tx.user.findUnique({ where: { email: body.email }, select: { id: true } });
    if (existingUser) {
      const m = await tx.membership.findUnique({ where: { organizationId_userId: { organizationId: ctx.organizationId, userId: existingUser.id } } });
      if (m?.status === 'ACTIVE') throw new HttpError(409, 'ALREADY_MEMBER', 'This person is already a member');
    }
    // A newer invitation supersedes older pending ones for the same address.
    const superseded = await tx.invitation.findMany({ where: { organizationId: ctx.organizationId, email: body.email, acceptedAt: null, revokedAt: null }, select: { id: true } });
    await cancelPendingEmails(tx, superseded.map((i) => `invitation:${i.id}`), 'superseded');
    await tx.invitation.updateMany({
      where: { organizationId: ctx.organizationId, email: body.email, acceptedAt: null, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    const inv = await tx.invitation.create({
      data: {
        organizationId: ctx.organizationId,
        email: body.email,
        role: body.role,
        allSites,
        siteIds,
        tokenHash: sha256(token),
        invitedById: req.user!.id,
        expiresAt,
      },
    });
    const mail = await enqueueEmail(tx, {
      dedupeKey: `invitation:${inv.id}`,
      template: 'invitation',
      to: body.email,
      locale: org.defaultLocale,
      url: `${config.PUBLIC_BASE_URL}/invite/${token}`,
      context: { organizationName: org.name, role: body.role },
      organizationId: ctx.organizationId,
      expiresAt,
    });
    // The recipient already received the per-address security-mail maximum: roll back (the superseded invitation survives).
    if (!mail.queued && mail.reason === 'rate_limited') throw rateLimited('organization');
    await writeAuditLogInTx(tx, {
      ...auditFromRequest(req),
      organizationId: ctx.organizationId,
      action: 'invitation.created',
      entityType: 'Invitation',
      entityId: inv.id,
      metadata: { role: body.role, allSites, siteIds },
    });
    return inv;
  });
  kickEmailOutbox();
  res.status(201).json({
    id: invitation.id,
    email: invitation.email,
    role: invitation.role,
    allSites: invitation.allSites,
    siteIds: invitation.siteIds,
    expiresAt: invitation.expiresAt,
    ...(invitationAcceptUrlExposed() ? { acceptUrl: `${config.PUBLIC_BASE_URL}/invite/${token}` } : {}),
  });
});

router.get('/organizations/:id/invitations', authenticate, async (req: AuthRequest, res) => {
  const ctx = await requireOrgAccess(req, ADMIN_ROLES);
  const now = new Date();
  const rows = await prisma.invitation.findMany({
    where: { organizationId: ctx.organizationId },
    orderBy: { createdAt: 'desc' },
    take: 200,
  });
  res.json({
    items: rows.map((i) => ({
      id: i.id,
      email: i.email,
      role: i.role,
      allSites: i.allSites,
      siteIds: i.siteIds,
      expiresAt: i.expiresAt,
      createdAt: i.createdAt,
      status: i.acceptedAt ? 'ACCEPTED' : i.revokedAt ? 'REVOKED' : i.expiresAt < now ? 'EXPIRED' : 'PENDING',
    })),
  });
});

router.delete('/organizations/:id/invitations/:invitationId', authenticate, async (req: AuthRequest, res) => {
  requireNativeSession(req);
  const ctx = await requireOrgAccess(req, ADMIN_ROLES);
  const id = getParam(req, 'invitationId');
  await prisma.$transaction(async (tx) => {
    const inv = await tx.invitation.findFirst({ where: { id, organizationId: ctx.organizationId } });
    if (!inv) throw notFound('INVITATION_NOT_FOUND', 'Invitation not found');
    if (inv.acceptedAt) throw new HttpError(409, 'INVITATION_ACCEPTED', 'Invitation was already accepted');
    if (!inv.revokedAt) {
      await tx.invitation.update({ where: { id }, data: { revokedAt: new Date() } });
      await cancelPendingEmails(tx, [`invitation:${id}`], 'revoked');
      await writeAuditLogInTx(tx, { ...auditFromRequest(req), organizationId: ctx.organizationId, action: 'invitation.revoked', entityType: 'Invitation', entityId: id });
    }
  });
  res.status(204).end();
});

// ── public: preview + accept ────────────────────────────────────────────────
async function findUsable(token: string) {
  const inv = await prisma.invitation.findUnique({ where: { tokenHash: sha256(token) }, include: { organization: true } });
  if (!inv || inv.acceptedAt || inv.revokedAt || inv.expiresAt < new Date()) {
    throw notFound('INVITATION_INVALID', 'Invitation is invalid, expired or already used');
  }
  return inv;
}

router.get('/invitations/:token', async (req, res) => {
  const inv = await findUsable(getParam(req, 'token'));
  const existing = await prisma.user.findUnique({ where: { email: inv.email }, select: { id: true } });
  res.json({
    organizationName: inv.organization.name,
    role: inv.role,
    emailMasked: maskEmail(inv.email),
    expiresAt: inv.expiresAt,
    accountExists: !!existing,
  });
});

/** Optional Bearer (session tokens only): returns the user id or null. */
async function bearerUserId(req: AuthRequest): Promise<string | null> {
  const h = req.headers.authorization;
  if (typeof h !== 'string' || !h.startsWith('Bearer ')) return null;
  const claims = verifyAccessToken(h.slice(7).trim());
  if (!claims) return null;
  const session = await prisma.authSession.findUnique({ where: { id: claims.sid }, include: { user: true } });
  if (!session || session.userId !== claims.sub || session.revokedAt || session.expiresAt < new Date() || !session.user.isActive) return null;
  // Defence in depth: a SERVICE (product background) identity is never a person accepting an invitation.
  if (session.kind === 'SERVICE') return null;
  return session.userId;
}

const acceptSchema = z.object({ name: z.string().trim().min(1).max(120).optional(), password: z.string().max(200).optional() });

router.post('/invitations/:token/accept', async (req: AuthRequest, res) => {
  const token = getParam(req, 'token');
  const body = parse(acceptSchema, req.body ?? {});
  const inv = await findUsable(token);
  if (inv.organization.status === 'CLOSED') throw new HttpError(403, 'ORGANIZATION_CLOSED', 'Organization is closed');
  if (inv.organization.status === 'SUSPENDED') throw new HttpError(423, 'ORGANIZATION_SUSPENDED', 'Organization is suspended (read-only)');

  const existing = await prisma.user.findUnique({ where: { email: inv.email } });
  let passwordHash: string | null = null;
  if (existing) {
    const callerId = await bearerUserId(req);
    if (!callerId) throw unauthorized('LOGIN_REQUIRED', 'Sign in with the invited account to accept this invitation');
    if (callerId !== existing.id) throw forbidden('INVITATION_EMAIL_MISMATCH', 'This invitation was issued to a different account');
    if (!existing.isActive || isFederatedEmail(existing.email)) throw forbidden('ACCOUNT_NOT_ELIGIBLE', 'This account cannot accept invitations');
  } else {
    if (!body.name || !body.password) throw badRequest('NAME_AND_PASSWORD_REQUIRED', 'name and password are required for a new account');
    const problems = validatePasswordStrength(body.password);
    if (problems.length) throw badRequest('WEAK_PASSWORD', 'Password does not meet requirements', { problems });
    passwordHash = await hashPassword(body.password);
  }

  const user = await prisma.$transaction(async (tx) => {
    const claimed = await tx.invitation.updateMany({ where: { id: inv.id, acceptedAt: null, revokedAt: null }, data: { acceptedAt: new Date() } });
    if (claimed.count !== 1) throw notFound('INVITATION_INVALID', 'Invitation is invalid, expired or already used');
    await lockOrganization(tx, inv.organizationId);
    const u =
      existing ??
      (await tx.user.create({
        data: { email: inv.email, name: body.name!, passwordHash, emailVerifiedAt: new Date(), lastLoginAt: new Date() },
      }));
    const orgWide = isOrgWideRole(inv.role);
    const allSites = orgWide || inv.allSites;
    const prior = await tx.membership.findUnique({ where: { organizationId_userId: { organizationId: inv.organizationId, userId: u.id } } });
    const m = prior
      ? await tx.membership.update({ where: { id: prior.id }, data: { role: inv.role, allSites, status: 'ACTIVE' } })
      : await tx.membership.create({ data: { organizationId: inv.organizationId, userId: u.id, role: inv.role, allSites } });
    if (allSites) {
      await tx.siteAccess.deleteMany({ where: { membershipId: m.id } });
    } else {
      await assertSitesInOrganization(tx, inv.organizationId, inv.siteIds);
      await replaceSiteAccess(tx, { id: m.id, organizationId: inv.organizationId, userId: u.id }, inv.role, inv.siteIds.map((siteId) => ({ siteId })));
    }
    await writeAuditLogInTx(tx, {
      ...auditFromRequest(req),
      actorUserId: u.id,
      organizationId: inv.organizationId,
      action: 'invitation.accepted',
      entityType: 'Invitation',
      entityId: inv.id,
      metadata: { role: inv.role, newAccount: !existing },
    });
    return u;
  });
  const issued = await issueSession(user.id, { kind: 'PASSWORD', ip: req.ip, userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null });
  setRefreshCookie(res, issued.refreshToken, issued.refreshExpiresAt);
  const out: SessionTokensResponse & { organizationId: string } = {
    accessToken: issued.accessToken,
    expiresIn: issued.expiresIn,
    user: toSessionUser(user, false),
    organizationId: inv.organizationId,
  };
  res.status(201).json(out);
});

export default router;
