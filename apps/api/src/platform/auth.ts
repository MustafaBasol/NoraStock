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
import type { Tx } from '../db.js';
import { config } from '../config.js';
import { authenticate } from '../auth/authenticate.js';
import type { AuthRequest } from '../auth/types.js';
import { hashPassword, validatePasswordStrength, verifyPassword } from '../auth/password.js';
import { issueSession, REFRESH_COOKIE, revokeSession, rotateRefreshToken, type IssuedSession } from '../auth/sessions.js';
import { auditFromRequest, writeAuditLog, writeAuditLogInTx } from '../audit/auditLog.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { badRequest, forbidden, HttpError, unauthorized } from '../http/errors.js';
import { parse } from '../http/validate.js';
import { withMinimumDuration } from '../lib/timing.js';
import {
  clearRefreshCookie,
  requireCsrfHeader,
  sessionPrincipal,
  setRefreshCookie,
  toSessionUser,
} from './common.js';
import { cancelPendingEmails, enqueueEmail, kickEmailOutbox, MailRateLimitedError, securityMailBudgetAvailable } from './emailOutbox.js';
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
/** E-mail verification resend: per client IP and per user (limits come from MAIL_RATE_PER_IP_HOUR / recipient budget). */
const verifyIpLimiter = createRateLimiter({ max: config.MAIL_RATE_PER_IP_HOUR, windowMs: 60 * 60_000 });
const verifyUserLimiter = createRateLimiter({ max: config.MAIL_RATE_PER_RECIPIENT_HOUR, windowMs: 60 * 60_000 });

/** Test hook: clear all auth rate limiters. */
export function __resetAuthRateLimiters(): void {
  loginLimiter.clear();
  loginIpLimiter.clear();
  signupLimiter.clear();
  resetLimiter.clear();
  verifyIpLimiter.clear();
  verifyUserLimiter.clear();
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

// ── e-mail verification helpers ─────────────────────────────────────────────
const VERIFY_TTL_MS = 24 * 3_600_000;

/**
 * Invalidate older unused verification tokens, store a fresh hashed one and enqueue the message
 * (all in the caller's transaction). The raw token only ever exists inside the encrypted outbox URL.
 */
async function queueVerificationEmail(tx: Tx, user: { id: string; email: string; locale: string }): Promise<boolean> {
  // L4: when the mail would be rate-limited, keep the user's existing unused token and mint nothing.
  if (!(await securityMailBudgetAvailable(tx, user.email))) return false;
  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + VERIFY_TTL_MS);
  const old = await tx.emailVerificationToken.findMany({ where: { userId: user.id, usedAt: null }, select: { id: true } });
  await cancelPendingEmails(tx, old.map((t) => `email_verification:${t.id}`), 'superseded');
  await tx.emailVerificationToken.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: new Date() } });
  const row = await tx.emailVerificationToken.create({ data: { userId: user.id, tokenHash: sha256(token), expiresAt } });
  const res = await enqueueEmail(tx, {
    dedupeKey: `email_verification:${row.id}`,
    template: 'email_verification',
    to: user.email,
    locale: user.locale,
    url: `${config.PUBLIC_BASE_URL}/verify-email/${token}`,
    expiresAt,
  });
  // Lost a race against another request for the same address: undo (restores the old tokens) rather than leave a mail-less token.
  if (!res.queued && res.reason === 'rate_limited') throw new MailRateLimitedError();
  return res.queued;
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
    await queueVerificationEmail(tx, user);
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
  kickEmailOutbox();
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
    user: toSessionUser({ ...principal, emailVerifiedAt: (await prisma.user.findUnique({ where: { id: principal.id }, select: { emailVerifiedAt: true } }))?.emailVerifiedAt }, principal.federated === true),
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
    // A password change invalidates every outstanding reset link.
    await tx.passwordResetToken.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: new Date() } });
    await writeAuditLogInTx(tx, { ...auditFromRequest(req), action: 'auth.password_changed', entityType: 'User', entityId: user.id });
  });
  res.status(204).end();
});

// ── password reset ──────────────────────────────────────────────────────────
const RESET_TTL_MS = 60 * 60_000;

router.post('/auth/password-reset/request', async (req: AuthRequest, res) => {
  const body = parse(z.object({ email: emailSchema }), req.body);
  const key = ipOf(req);
  // Always 202 — never reveal whether the address exists (also when throttled). L9: the DB/mail work of an existing account is
  // several times slower than the unknown-address path, so every response is padded to a common floor.
  await withMinimumDuration(config.PASSWORD_RESET_MIN_RESPONSE_MS, async () => {
    if (resetLimiter.isBlocked(key)) return;
    resetLimiter.hit(key);
    const user = await prisma.user.findUnique({ where: { email: body.email } });
    if (user && user.isActive && user.passwordHash && !isFederatedEmail(user.email)) {
      const token = randomToken(32);
      const queued = await prisma
        .$transaction(async (tx) => {
          // L4: a rate-limited mail must not invalidate the user's still-valid reset link nor create a new (mail-less) token.
          if (!(await securityMailBudgetAvailable(tx, user.email))) return false;
          const old = await tx.passwordResetToken.findMany({ where: { userId: user.id, usedAt: null }, select: { id: true } });
          await cancelPendingEmails(tx, old.map((t) => `password_reset:${t.id}`), 'superseded');
          await tx.passwordResetToken.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: new Date() } });
          const expiresAt = new Date(Date.now() + RESET_TTL_MS);
          const row = await tx.passwordResetToken.create({ data: { userId: user.id, tokenHash: sha256(token), expiresAt } });
          const res = await enqueueEmail(tx, {
            dedupeKey: `password_reset:${row.id}`,
            template: 'password_reset',
            to: user.email,
            locale: user.locale,
            url: `${config.PUBLIC_BASE_URL}/reset-password/${token}`,
            expiresAt,
          });
          if (!res.queued && res.reason === 'rate_limited') throw new MailRateLimitedError(); // lost a race: roll back, old link survives
          await writeAuditLogInTx(tx, { ...auditFromRequest(req), actorUserId: user.id, action: 'auth.password_reset_requested', entityType: 'User', entityId: user.id });
          return true;
        })
        .catch((e) => {
          if (e instanceof MailRateLimitedError) return false;
          throw e;
        });
      if (queued) kickEmailOutbox();
    }
  });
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
    // Receiving the reset link proves control of the mailbox.
    await tx.user.update({ where: { id: row.userId }, data: { passwordHash, ...(row.user.emailVerifiedAt ? {} : { emailVerifiedAt: new Date() }) } });
    await tx.passwordResetToken.updateMany({ where: { userId: row.userId, usedAt: null }, data: { usedAt: new Date() } });
    await tx.authSession.updateMany({ where: { userId: row.userId, revokedAt: null }, data: { revokedAt: new Date() } });
    await writeAuditLogInTx(tx, { ...auditFromRequest(req), actorUserId: row.userId, action: 'auth.password_reset_completed', entityType: 'User', entityId: row.userId });
  });
  res.status(204).end();
});

// ── e-mail verification ─────────────────────────────────────────────────────
/** Resend the verification e-mail for the signed-in user. Always 202 (no state is revealed). */
router.post('/auth/email-verification/request', authenticate, async (req: AuthRequest, res) => {
  const principal = sessionPrincipal(req);
  const ipKey = ipOf(req);
  if (verifyIpLimiter.isBlocked(ipKey) || verifyUserLimiter.isBlocked(principal.id)) {
    return tooMany(res, Math.max(verifyIpLimiter.retryAfterSeconds(ipKey), verifyUserLimiter.retryAfterSeconds(principal.id)));
  }
  verifyIpLimiter.hit(ipKey);
  verifyUserLimiter.hit(principal.id);
  // Federated / delegated users are verified by the integrated product's assertion.
  if (!principal.federated) {
    const user = await prisma.user.findUnique({ where: { id: principal.id } });
    if (user && user.isActive && !user.emailVerifiedAt && !isReservedEmail(user.email)) {
      await prisma.$transaction((tx) => queueVerificationEmail(tx, user)).catch((e) => {
        if (!(e instanceof MailRateLimitedError)) throw e;
      });
      kickEmailOutbox();
    }
  }
  res.status(202).json({ status: 'accepted' });
});

router.post('/auth/email-verification/confirm', async (req: AuthRequest, res) => {
  const body = parse(z.object({ token: z.string().min(10).max(200) }), req.body);
  const row = await prisma.emailVerificationToken.findUnique({ where: { tokenHash: sha256(body.token) }, include: { user: true } });
  if (!row || row.usedAt || row.expiresAt < new Date() || !row.user.isActive) {
    throw badRequest('EMAIL_VERIFICATION_TOKEN_INVALID', 'Verification link is invalid or expired');
  }
  await prisma.$transaction(async (tx) => {
    const claimed = await tx.emailVerificationToken.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: new Date() } });
    if (claimed.count !== 1) throw badRequest('EMAIL_VERIFICATION_TOKEN_INVALID', 'Verification link is invalid or expired');
    if (!row.user.emailVerifiedAt) await tx.user.update({ where: { id: row.userId }, data: { emailVerifiedAt: new Date() } });
    await writeAuditLogInTx(tx, { ...auditFromRequest(req), actorUserId: row.userId, action: 'auth.email_verified', entityType: 'User', entityId: row.userId });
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
