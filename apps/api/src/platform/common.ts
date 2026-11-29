/** Shared guards for platform routers. */
import type { Response } from 'express';
import type { AuthPrincipal, AuthRequest, OrganizationContext } from '../auth/types.js';
import { forbidden, HttpError } from '../http/errors.js';
import { getParam } from '../http/validate.js';
import { resolveOrganization } from '../tenancy/context.js';
import type { StockRole } from '../permissions/roles.js';
import { REFRESH_COOKIE, REFRESH_COOKIE_PATH } from '../auth/sessions.js';
import { config } from '../config.js';
import type { SessionUser } from '@norastock/contracts';

/** Interactive (password/federated) user only — API keys are refused. */
export function sessionPrincipal(req: AuthRequest): AuthPrincipal {
  const u = req.user;
  if (!u) throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
  if (u.kind !== 'session') throw forbidden('API_KEY_NOT_ALLOWED', 'This endpoint is not available to API keys');
  return u;
}

/**
 * Native (password) interactive session only. FEDERATED (browser launch) and
 * DELEGATED (token exchange) sessions are issued by an integrated product for
 * its own users; organization lifecycle / administration (close, API keys,
 * invitations, member changes, export, site and organization updates) is
 * managed in that product, so those sessions get 403 NATIVE_SESSION_REQUIRED.
 * Read-only context endpoints do not call this.
 */
export function requireNativeSession(req: AuthRequest): AuthPrincipal {
  const u = sessionPrincipal(req);
  if (u.federated) throw forbidden('NATIVE_SESSION_REQUIRED', 'This operation requires a native NoraStock session');
  return u;
}

/**
 * Resolve `/organizations/:id/...` against the caller's membership (respects
 * suspended = read-only, closed = 403) and optionally require a role.
 */
export async function requireOrgAccess(req: AuthRequest, roles?: readonly StockRole[]): Promise<OrganizationContext> {
  if (!req.user) throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
  const r = await resolveOrganization(req.user, getParam(req, 'id'), req.method);
  if (!r.ok) throw new HttpError(r.status, r.code, r.error);
  if (roles && !roles.includes(r.ctx.role)) throw forbidden('ORGANIZATION_ROLE_REQUIRED', 'Insufficient organization role');
  return r.ctx;
}

export const ADMIN_ROLES: readonly StockRole[] = ['OWNER', 'ORG_ADMIN'];

export function toSessionUser(
  user: { id: string; email: string; name: string; locale: string; isPlatformAdmin: boolean; emailVerifiedAt?: Date | null },
  federated: boolean,
): SessionUser {
  // FEDERATED / DELEGATED users are verified by the integrated product's assertion.
  return { id: user.id, email: user.email, name: user.name, locale: user.locale, isPlatformAdmin: user.isPlatformAdmin, federated, emailVerified: federated || !!user.emailVerifiedAt };
}

export function setRefreshCookie(res: Response, refreshToken: string, expiresAt: Date): void {
  res.cookie(REFRESH_COOKIE, refreshToken, {
    httpOnly: true,
    secure: config.NODE_ENV === 'production',
    sameSite: 'strict',
    path: REFRESH_COOKIE_PATH,
    expires: expiresAt,
  });
}

export function clearRefreshCookie(res: Response): void {
  res.clearCookie(REFRESH_COOKIE, { httpOnly: true, secure: config.NODE_ENV === 'production', sameSite: 'strict', path: REFRESH_COOKIE_PATH });
}

export const CSRF_HEADER = 'x-norastock-csrf';

export function requireCsrfHeader(req: AuthRequest): void {
  if (req.headers[CSRF_HEADER] !== '1') throw forbidden('CSRF_HEADER_REQUIRED', `Missing ${CSRF_HEADER} header`);
}
