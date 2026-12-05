import type { NextFunction, Response } from 'express';
import prisma from '../db.js';
import { sha256 } from '../lib/crypto.js';
import { isSubjectDisabled } from '../integration/remoteState.js';
import { recordServiceRequest } from '../observability/serviceSessionMetrics.js';
import { verifyAccessToken } from './tokens.js';
import type { AuthRequest } from './types.js';

/** The ONLY URL space a SERVICE session may reach (further narrowed per route by scope). */
export const SERVICE_SESSION_URL_PREFIX = '/api/integration/v1/';

export const API_KEY_PREFIX = 'nsk_';

/** Allowed API key scopes. [] = full role permissions; 'read' (without 'write') = GET/HEAD only. */
export const API_KEY_SCOPES = ['read', 'write'] as const;
const SAFE_METHODS = new Set(['GET', 'HEAD']);

/** true when an API key with these scopes may call `method`. */
export function apiKeyScopeAllows(scopes: readonly string[], method: string): boolean {
  const readOnly = scopes.includes('read') && !scopes.includes('write');
  return !readOnly || SAFE_METHODS.has(method.toUpperCase());
}

function bearer(req: AuthRequest): string | null {
  const h = req.headers.authorization;
  if (typeof h !== 'string' || !h.startsWith('Bearer ')) return null;
  const t = h.slice(7).trim();
  return t.length > 0 ? t : null;
}

async function authenticateApiKey(req: AuthRequest, token: string): Promise<boolean> {
  const key = await prisma.apiKey.findUnique({ where: { keyHash: sha256(token) } });
  if (!key || key.revokedAt || (key.expiresAt && key.expiresAt < new Date())) return false;
  const user = await prisma.user.findUnique({ where: { id: key.serviceUserId } });
  if (!user || !user.isActive) return false;
  req.user = {
    id: user.id,
    email: user.email,
    name: user.name,
    locale: user.locale,
    isPlatformAdmin: false,
    kind: 'api_key',
    apiKey: { id: key.id, organizationId: key.organizationId, role: key.role, siteIds: key.siteIds, scopes: key.scopes },
  };
  // Best-effort usage stamp; never blocks the request.
  void prisma.apiKey.update({ where: { id: key.id }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
  return true;
}

/** Resolves the caller. Rejects revoked/expired sessions and disabled users on every request. */
export async function authenticate(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  const token = bearer(req);
  if (!token) {
    res.status(401).json({ error: 'Authentication required', code: 'UNAUTHORIZED' });
    return;
  }
  try {
    if (token.startsWith(API_KEY_PREFIX)) {
      if (await authenticateApiKey(req, token)) {
        if (!apiKeyScopeAllows(req.user!.apiKey!.scopes, req.method)) {
          res.status(403).json({ error: 'API key scope does not permit this request', code: 'API_KEY_SCOPE_DENIED' });
          return;
        }
        return next();
      }
      res.status(401).json({ error: 'Invalid API key', code: 'INVALID_API_KEY' });
      return;
    }
    const claims = verifyAccessToken(token);
    if (!claims) {
      res.status(401).json({ error: 'Invalid or expired token', code: 'TOKEN_INVALID' });
      return;
    }
    const session = await prisma.authSession.findUnique({ where: { id: claims.sid }, include: { user: true } });
    if (!session || session.userId !== claims.sub || session.revokedAt || session.expiresAt < new Date() || !session.user.isActive) {
      res.status(401).json({ error: 'Session is no longer valid', code: 'SESSION_INVALID' });
      return;
    }
    // A session issued by an integration dies with the integration (suspension/disable): no grace until expiry.
    if (session.integrationId) {
      const client = await prisma.integrationClient.findUnique({ where: { id: session.integrationId }, select: { status: true } });
      if (!client || client.status !== 'ACTIVE') {
        res.status(401).json({ error: 'Session is no longer valid', code: 'SESSION_INVALID' });
        return;
      }
      // L8: DELEGATED / SERVICE sessions live no longer than the key that vouched for them (retiring a key kills them at once).
      if (session.assertionKid) {
        const key = await prisma.integrationKey.findUnique({ where: { integrationId_kid: { integrationId: session.integrationId, kid: session.assertionKid } }, select: { status: true } });
        if (!key || key.status !== 'ACTIVE') {
          res.status(401).json({ error: 'Session is no longer valid', code: 'SESSION_INVALID' });
          return;
        }
      }
      // NoraMedi-managed subject state (contract 1.4.0): a human session (browser FEDERATED / server DELEGATED) of a subject NoraMedi disabled dies
      // on the very next request, not at expiry. SERVICE sessions have no human subject (cut by the per-site checks / revocation on site suspension).
      if ((session.kind === 'FEDERATED' || session.kind === 'DELEGATED') && (await isSubjectDisabled(session.integrationId, session.userId))) {
        res.status(401).json({ error: 'Session is no longer valid', code: 'SESSION_INVALID' });
        return;
      }
    }
    if (session.kind === 'SERVICE') {
      // Defence in depth on top of the missing membership: a service session is refused on every native route outright.
      if (!req.originalUrl.startsWith(SERVICE_SESSION_URL_PREFIX) || !session.integrationId || !session.tenantLinkId) {
        res.status(403).json({ error: 'Service sessions cannot call this endpoint', code: 'SERVICE_SESSION_SCOPE_DENIED' });
        return;
      }
      recordServiceRequest();
    }
    req.user = {
      id: session.user.id,
      email: session.user.email,
      name: session.user.name,
      locale: session.user.locale,
      isPlatformAdmin: session.user.isPlatformAdmin,
      kind: 'session',
      sessionId: session.id,
      federated: session.kind === 'FEDERATED' || session.kind === 'DELEGATED',
      delegated: session.kind === 'DELEGATED',
      integrationId: session.integrationId,
      ...(session.kind === 'SERVICE'
        ? { service: { tenantLinkId: session.tenantLinkId!, siteIds: session.serviceSiteIds, scopes: session.serviceScopes, actorRef: session.actorRef } }
        : {}),
    };
    next();
  } catch (err) {
    next(err);
  }
}

export function requirePlatformAdmin(req: AuthRequest, res: Response, next: NextFunction): void {
  if (!req.user || req.user.kind !== 'session' || !req.user.isPlatformAdmin || req.user.federated) {
    res.status(403).json({ error: 'Platform administrator access required', code: 'PLATFORM_ADMIN_REQUIRED' });
    return;
  }
  next();
}
