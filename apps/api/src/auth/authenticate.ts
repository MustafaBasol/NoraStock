import type { NextFunction, Response } from 'express';
import prisma from '../db.js';
import { sha256 } from '../lib/crypto.js';
import { verifyAccessToken } from './tokens.js';
import type { AuthRequest } from './types.js';

export const API_KEY_PREFIX = 'nsk_';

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
      if (await authenticateApiKey(req, token)) return next();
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
