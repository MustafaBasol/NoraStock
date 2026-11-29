import prisma from '../db.js';
import { config } from '../config.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { signAccessToken } from './tokens.js';

export const REFRESH_COOKIE = 'ns_refresh';
export const REFRESH_COOKIE_PATH = '/api/v1/auth';
/** Federated sessions are short: the integrated product re-launches/exchanges as needed. */
export const FEDERATED_SESSION_TTL_HOURS = 12;
/** Delegated (token-exchange) sessions: access token only, short-lived. */
export const DELEGATED_SESSION_TTL_MINUTES = 30;

export type IssuedSession = { accessToken: string; refreshToken: string; expiresIn: number; sessionId: string; refreshExpiresAt: Date };

export async function issueSession(
  userId: string,
  opts: { kind: 'PASSWORD' | 'FEDERATED' | 'DELEGATED'; integrationId?: string | null; ip?: string | null; userAgent?: string | null },
): Promise<IssuedSession> {
  const refreshToken = randomToken(48);
  // DELEGATED = server-to-server token exchange (/api/integration/v1/token):
  // the product's backend acts for its user; the browser never holds it.
  const refreshExpiresAt =
    opts.kind === 'DELEGATED'
      ? new Date(Date.now() + DELEGATED_SESSION_TTL_MINUTES * 60_000)
      : opts.kind === 'FEDERATED'
      ? new Date(Date.now() + FEDERATED_SESSION_TTL_HOURS * 3_600_000)
      : new Date(Date.now() + config.REFRESH_TOKEN_TTL_DAYS * 86_400_000);
  const session = await prisma.authSession.create({
    data: {
      userId,
      kind: opts.kind,
      integrationId: opts.integrationId ?? null,
      refreshTokenHash: sha256(refreshToken),
      ip: opts.ip ?? null,
      userAgent: opts.userAgent?.slice(0, 300) ?? null,
      expiresAt: refreshExpiresAt,
    },
  });
  const accessToken = signAccessToken({ sub: userId, sid: session.id, amr: opts.kind === 'PASSWORD' ? 'pwd' : 'fed' });
  return { accessToken, refreshToken, expiresIn: config.ACCESS_TOKEN_TTL_SECONDS, sessionId: session.id, refreshExpiresAt };
}

/**
 * Rotate a refresh token (single use). Reuse of an already-rotated token
 * revokes every session of that user (token-theft response).
 */
export async function rotateRefreshToken(refreshToken: string): Promise<(IssuedSession & { userId: string }) | null> {
  const hash = sha256(refreshToken);
  const session = await prisma.authSession.findUnique({ where: { refreshTokenHash: hash }, include: { user: true } });
  if (!session) return null;
  if (session.revokedAt) {
    await prisma.authSession.updateMany({ where: { userId: session.userId, revokedAt: null }, data: { revokedAt: new Date() } });
    return null;
  }
  if (session.kind === 'DELEGATED') return null; // never refreshable
  if (session.expiresAt < new Date() || !session.user.isActive) return null;
  const next = randomToken(48);
  const updated = await prisma.authSession.updateMany({
    where: { id: session.id, refreshTokenHash: hash, revokedAt: null },
    data: { refreshTokenHash: sha256(next), lastUsedAt: new Date() },
  });
  if (updated.count !== 1) return null; // concurrent rotation lost the race
  const accessToken = signAccessToken({ sub: session.userId, sid: session.id, amr: session.kind === 'PASSWORD' ? 'pwd' : 'fed' });
  return { accessToken, refreshToken: next, expiresIn: config.ACCESS_TOKEN_TTL_SECONDS, sessionId: session.id, refreshExpiresAt: session.expiresAt, userId: session.userId };
}

export async function revokeSession(sessionId: string): Promise<void> {
  await prisma.authSession.updateMany({ where: { id: sessionId, revokedAt: null }, data: { revokedAt: new Date() } });
}

export async function revokeAllSessions(userId: string): Promise<void> {
  await prisma.authSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
}
