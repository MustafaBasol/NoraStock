/**
 * Authentication & self-service account routes (mounted BEFORE `authenticate`
 * in app.ts, so every protected route here calls `authenticate` itself).
 *
 * Refresh token: httpOnly cookie `ns_refresh` (SameSite=Strict, path
 * /api/v1/auth, Secure in production) + `x-norastock-csrf: 1` header on
 * refresh/logout. Passwords/tokens are never logged or audited.
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import type { MeResponse, SessionTokensResponse } from '@norastock/contracts';
import prisma from '../db.js';
import { config } from '../config.js';
import { authenticate } from '../auth/authenticate.js';
import type { AuthRequest } from '../auth/types.js';
import { hashPassword, validatePasswordStrength, verifyPassword } from '../auth/password.js';
import { issueSession, REFRESH_COOKIE, revokeSession, rotateRefreshToken, type IssuedSession } from '../auth/sessions.js';
import { auditFromRequest, writeAuditLog, writeAuditLogInTx } from '../audit/auditLog.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { badRequest, forbidden, HttpError, unauthorized } from '../http/errors.js';
import { parse } from '../http/validate.js';
import {
  clearRefreshCookie,
  requireCsrfHeader,
  sessionPrincipal,
  setRefreshCookie,
  toSessionUser,
} from './common.js';
import { sendMail } from './mail.js';
import { createRateLimiter, emailSchema, INDUSTRIES, isFederatedEmail, isReservedEmail } from './helpers.js';
import { createOrganizationWithOwner } from './organizationFactory.js';
import { redeemLaunchCode } from '../integration/launch.js';

const router = Router();

// ── rate limiters (in-memory, single process) ───────────────────────────────
const loginLimiter = createRateLimiter({ max: 10, windowMs: 15 * 60_000 });
/** Per-IP budget of FAILED logins across all emails (credential stuffing / email spraying). */
const loginIpLimiter = createRateLimiter({ max: 50, windowMs: 15 * 60_000 });
const signupLimiter = createRateLimiter({ max: 20, windowMs: 60 * 60_000 });
const resetLimiter = createRateLimiter({ max: 10, windowMs: 60 * 60_000 });

/** Test hook: clear all auth rate limiters. */
export function __resetAuthRateLimiters(): void {
  loginLimiter.clear();
  loginIpLimiter.clear();
  signupLimiter.clear();
  resetLimiter.clear();
}

// Constant-time-ish dummy so unknown emails cost the same as wrong passwords.
const DUMMY_HASH = '$2b$12$C6UzMDM.H6dfI/f/IKcEeO5pW2k8w6p1pCtYQ8m5rQWb9Qw0Zr1yS';

const passwordSchema = z.string().min(1).max(200);

function assertStrongPassword(password: string): void {
  const problems = validatePasswordStrength(password);
  if (problems.length > 0) throw badRequest('WEAK_PASSWORD', 'Password does not meet requirements', { problems });
}

function tooMany(res: import('express').Response, seconds: number): void {
  res.setHeader('Retry-After', String(seconds));
  res.status(429).json({ error: 'Too many attempts. Try again later.', code: 'RATE_LIMITED' });
}

function ipOf(req: Request): string {
  return req.ip ?? 'unknown';
}

function sessionResponse(
  issued: IssuedSession,
  user: { id: string; email: string; name: string; locale: string; isPlatformAdmin: boolean },
  federated: boolean,
): SessionTokensResponse {
  return { accessToken: issued.accessToken, expiresIn: issued.expiresIn, user: toSessionUser(user, federated) };
}

export function userAgentOf(req: Request): string | null {
  const ua = req.headers['user-agent'];
  return typeof ua === 'string' ? ua : null;
}

// ── signup ──────────────────────────────────────────────────────────────────
const signupSchema = z.object({
  name: z.string().trim().min(1).max(120),
  email: emailSchema,
  password: passwordSchema,
  organizationName: z.string().trim().min(2).max(120),
  industry: z.enum(INDUSTRIES).optional(),
  locale: z.string().trim().min(2).max(10).optional(),
});

router.post('/auth/signup', async (req: AuthRequest, res) => {
  if (config.ALLOW_SELF_SIGNUP !== 'true') throw new HttpError(403, 'SIGNUP_DISABLED', 'Self-service sign-up is disabled');
  const body = parse(signupSchema, req.body);
  // L2: the 409 EMAIL_TAKEN response is kept for UX (the account-enumeration oracle is accepted), but every signup
  // attempt — including those that end in EMAIL_TAKEN — counts against this per-IP budget (20/hour), so the oracle
  // cannot be used to mass-enumerate addresses.
  if (signupLimiter.isBlocked(ipOf(req))) return tooMany(res, signupLimiter.retryAfterSeconds(ipOf(req)));
  signupLimiter.hit(ipOf(req));
  if (isReservedEmail(body.email)) throw badRequest('EMAIL_NOT_ALLOWED', 'This email address cannot be used');
  assertStrongPassword(body.password);
  if (await prisma.user.findUnique({ where: { email: body.email }, select: { id: true } })) {
    throw new HttpError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
  }
  const passwordHash = await hashPassword(body.password);
  const user = await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({ data: { email: body.email, name: body.name, passwordHash, locale: body.locale ?? 'tr', lastLoginAt: new Date() } });
    const organization = await createOrganizationWithOwner(tx, {
      userId: user.id,
      name: body.organizationName,
      industry: body.industry,
      locale: body.locale,
    });
    await writeAuditLogInTx(tx, {
      ...auditFromRequest(req),
      actorUserId: user.id,
      organizationId: organization.id,
      action: 'auth.signup',
      entityType: 'User',
      entityId: user.id,
      metadata: { organizationId: organization.id },
    });
    return user;
  });
  const issued = await issueSession(user.id, { kind: 'PASSWORD', ip: req.ip, userAgent: userAgentOf(req) });
  setRefreshCookie(res, issued.refreshToken, issued.refreshExpiresAt);
  res.status(201).json(sessionResponse(issued, user, false));
});

// ── login ───────────────────────────────────────────────────────────────────
const loginSchema = z.object({ email: emailSchema, password: passwordSchema });

router.post('/auth/login', async (req: AuthRequest, res) => {
  const body = parse(loginSchema, req.body);
  const key = `${body.email}|${ipOf(req)}`;
  if (loginLimiter.isBlocked(key)) return tooMany(res, loginLimiter.retryAfterSeconds(key));
  if (loginIpLimiter.isBlocked(ipOf(req))) return tooMany(res, loginIpLimiter.retryAfterSeconds(ipOf(req)));
  const user = await prisma.user.findUnique({ where: { email: body.email } });
  // Federated / service / password-less accounts can never use password login.
  const eligible = !!user && user.isActive && !!user.passwordHash && !isFederatedEmail(user.email);
  const ok = await verifyPassword(body.password, eligible ? user.passwordHash! : DUMMY_HASH);
  if (!user || !eligible || !ok) {
    loginLimiter.hit(key);
    loginIpLimiter.hit(ipOf(req));
    void writeAuditLog({ ...auditFromRequest(req), actorUserId: user?.id ?? null, action: 'auth.login_failed', entityType: 'User', entityId: user?.id ?? null });
    throw unauthorized('INVALID_CREDENTIALS', 'Invalid email or password');
  }
  loginLimiter.reset(key);
  await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
  const issued = await issueSession(user.id, { kind: 'PASSWORD', ip: req.ip, userAgent: userAgentOf(req) });
  void writeAuditLog({ ...auditFromRequest(req), actorUserId: user.id, action: 'auth.login', entityType: 'User', entityId: user.id });
  setRefreshCookie(res, issued.refreshToken, issued.refreshExpiresAt);
  res.json(sessionResponse(issued, user, false));
});

// ── refresh / logout ────────────────────────────────────────────────────────
router.post('/auth/refresh', async (req: AuthRequest, res) => {
  requireCsrfHeader(req);
  const token = (req.cookies as Record<string, string> | undefined)?.[REFRESH_COOKIE];
  if (!token) throw unauthorized('REFRESH_TOKEN_MISSING', 'No refresh token');
  const rotated = await rotateRefreshToken(token);
  if (!rotated) {
    clearRefreshCookie(res);
    throw unauthorized('REFRESH_TOKEN_INVALID', 'Refresh token is invalid or expired');
  }
  const [user, session] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { id: rotated.userId } }),
    prisma.authSession.findUniqueOrThrow({ where: { id: rotated.sessionId }, select: { kind: true } }),
  ]);
  setRefreshCookie(res, rotated.refreshToken, rotated.refreshExpiresAt);
  res.json(sessionResponse(rotated, user, session.kind === 'FEDERATED'));
});

router.post('/auth/logout', async (req: AuthRequest, res) => {
  requireCsrfHeader(req);
  const token = (req.cookies as Record<string, string> | undefined)?.[REFRESH_COOKIE];
  if (token) {
    const session = await prisma.authSession.findUnique({ where: { refreshTokenHash: sha256(token) }, select: { id: true, userId: true } });
    if (session) {
      await revokeSession(session.id);
      void writeAuditLog({ ...auditFromRequest(req), actorUserId: session.userId, action: 'auth.logout', entityType: 'AuthSession', entityId: session.id });
    }
  }
  clearRefreshCookie(res);
  res.status(204).end();
});

// ── me ──────────────────────────────────────────────────────────────────────
router.get('/auth/me', authenticate, async (req: AuthRequest, res) => {
  const principal = sessionPrincipal(req);
  const memberships = await prisma.membership.findMany({
    where: { userId: principal.id, status: 'ACTIVE' },
    include: { organization: true },
    orderBy: { createdAt: 'asc' },
  });
  const body: MeResponse = {
    user: toSessionUser(principal, principal.federated === true),
    memberships: memberships.map((m) => ({
      organizationId: m.organizationId,
      organizationName: m.organization.name,
      organizationSlug: m.organization.slug,
      organizationStatus: m.organization.status,
      role: m.role,
      allSites: m.allSites,
    })),
  };
  res.json(body);
});

const patchMeSchema = z
  .object({ name: z.string().trim().min(1).max(120).optional(), locale: z.string().trim().min(2).max(10).optional() })
  .refine((v) => v.name !== undefined || v.locale !== undefined, { message: 'Nothing to update' });

router.patch('/auth/me', authenticate, async (req: AuthRequest, res) => {
  const principal = sessionPrincipal(req);
  const body = parse(patchMeSchema, req.body);
  const user = await prisma.$transaction(async (tx) => {
    const u = await tx.user.update({ where: { id: principal.id }, data: body });
    await writeAuditLogInTx(tx, { ...auditFromRequest(req), action: 'auth.profile_updated', entityType: 'User', entityId: u.id, metadata: { fields: Object.keys(body) } });
    return u;
  });
  res.json({ user: toSessionUser(user, principal.federated === true) });
});

const changePasswordSchema = z.object({ currentPassword: passwordSchema, newPassword: passwordSchema });

router.post('/auth/me/password', authenticate, async (req: AuthRequest, res) => {
  const principal = sessionPrincipal(req);
  if (principal.federated) throw forbidden('FEDERATED_NO_PASSWORD', 'Federated accounts have no password');
  const body = parse(changePasswordSchema, req.body);
  const user = await prisma.user.findUniqueOrThrow({ where: { id: principal.id } });
  if (!user.passwordHash || isFederatedEmail(user.email)) throw forbidden('FEDERATED_NO_PASSWORD', 'This account has no password');
  if (!(await verifyPassword(body.currentPassword, user.passwordHash))) throw unauthorized('INVALID_CREDENTIALS', 'Current password is incorrect');
  assertStrongPassword(body.newPassword);
  const passwordHash = await hashPassword(body.newPassword);
  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: user.id }, data: { passwordHash } });
    await tx.authSession.updateMany({ where: { userId: user.id, revokedAt: null, id: { not: principal.sessionId } }, data: { revokedAt: new Date() } });
    await writeAuditLogInTx(tx, { ...auditFromRequest(req), action: 'auth.password_changed', entityType: 'User', entityId: user.id });
  });
  res.status(204).end();
});

// ── password reset ──────────────────────────────────────────────────────────
const RESET_TTL_MS = 60 * 60_000;

router.post('/auth/password-reset/request', async (req: AuthRequest, res) => {
  const body = parse(z.object({ email: emailSchema }), req.body);
  const key = ipOf(req);
  // Always 202 — never reveal whether the address exists (also when throttled).
  if (!resetLimiter.isBlocked(key)) {
    resetLimiter.hit(key);
    const user = await prisma.user.findUnique({ where: { email: body.email } });
    if (user && user.isActive && user.passwordHash && !isFederatedEmail(user.email)) {
      const token = randomToken(32);
      await prisma.$transaction(async (tx) => {
        await tx.passwordResetToken.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: new Date() } });
        await tx.passwordResetToken.create({ data: { userId: user.id, tokenHash: sha256(token), expiresAt: new Date(Date.now() + RESET_TTL_MS) } });
        await writeAuditLogInTx(tx, { ...auditFromRequest(req), actorUserId: user.id, action: 'auth.password_reset_requested', entityType: 'User', entityId: user.id });
      });
      await sendMail({ to: user.email, template: 'password_reset', url: `${config.PUBLIC_BASE_URL}/reset-password/${token}`, locale: user.locale });
    }
  }
  res.status(202).json({ status: 'accepted' });
});

router.post('/auth/password-reset/confirm', async (req: AuthRequest, res) => {
  const body = parse(z.object({ token: z.string().min(10).max(200), newPassword: passwordSchema }), req.body);
  assertStrongPassword(body.newPassword);
  const tokenHash = sha256(body.token);
  const row = await prisma.passwordResetToken.findUnique({ where: { tokenHash }, include: { user: true } });
  if (!row || row.usedAt || row.expiresAt < new Date() || !row.user.isActive || !row.user.passwordHash || isFederatedEmail(row.user.email)) {
    throw badRequest('RESET_TOKEN_INVALID', 'Reset link is invalid or expired');
  }
  const passwordHash = await hashPassword(body.newPassword);
  await prisma.$transaction(async (tx) => {
    const claimed = await tx.passwordResetToken.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: new Date() } });
    if (claimed.count !== 1) throw badRequest('RESET_TOKEN_INVALID', 'Reset link is invalid or expired');
    await tx.user.update({ where: { id: row.userId }, data: { passwordHash } });
    await tx.authSession.updateMany({ where: { userId: row.userId, revokedAt: null }, data: { revokedAt: new Date() } });
    await writeAuditLogInTx(tx, { ...auditFromRequest(req), actorUserId: row.userId, action: 'auth.password_reset_completed', entityType: 'User', entityId: row.userId });
  });
  res.status(204).end();
});

// ── launch (integration code → session) ─────────────────────────────────────
router.post('/auth/launch', async (req: AuthRequest, res) => {
  const body = parse(z.object({ code: z.string().min(10).max(300) }), req.body);
  const launch = await redeemLaunchCode(body.code);
  if (!launch) throw unauthorized('LAUNCH_CODE_INVALID', 'Launch code is invalid, expired or already used');
  const user = await prisma.user.findUnique({ where: { id: launch.userId } });
  if (!user || !user.isActive) throw unauthorized('LAUNCH_CODE_INVALID', 'Launch code is invalid, expired or already used');
  const issued = await issueSession(user.id, { kind: 'FEDERATED', integrationId: launch.integrationId, ip: req.ip, userAgent: userAgentOf(req) });
  void writeAuditLog({
    ...auditFromRequest(req),
    actorUserId: user.id,
    actorType: 'INTEGRATION',
    integrationId: launch.integrationId,
    organizationId: launch.organizationId,
    siteId: launch.siteId,
    action: 'auth.launch',
    entityType: 'User',
    entityId: user.id,
  });
  setRefreshCookie(res, issued.refreshToken, issued.refreshExpiresAt);
  res.json({ ...sessionResponse(issued, user, true), organizationId: launch.organizationId, siteId: launch.siteId, returnPath: launch.returnPath });
});

export default router;
