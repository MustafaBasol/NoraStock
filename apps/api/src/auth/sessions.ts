import { SERVICE_SESSION_MAX_MINUTES } from '@norastock/contracts';
import prisma from '../db.js';
import { config } from '../config.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { isSubjectDisabled } from '../integration/remoteState.js';
import { signAccessToken } from './tokens.js';

export const REFRESH_COOKIE = 'ns_refresh';
export const REFRESH_COOKIE_PATH = '/api/v1/auth';
/** Federated sessions are short: the integrated product re-launches/exchanges as needed. */
export const FEDERATED_SESSION_TTL_HOURS = 12;
/** Delegated (token-exchange) sessions: access token only, short-lived. */
export const DELEGATED_SESSION_TTL_MINUTES = 30;
/** Service (background-operation) sessions: access token only, short-lived, never refreshable. */
export const SERVICE_SESSION_TTL_MINUTES = SERVICE_SESSION_MAX_MINUTES;

export type IssuedSession = { accessToken: string; refreshToken: string; expiresIn: number; sessionId: string; refreshExpiresAt: Date };

export async function issueSession(
  userId: string,
  opts: {
    kind: 'PASSWORD' | 'FEDERATED' | 'DELEGATED' | 'SERVICE';
    integrationId?: string | null;
    ip?: string | null;
    userAgent?: string | null;
    /** DELEGATED / SERVICE: kid of the key whose assertion created this session (re-validated on every request). */
    assertionKid?: string | null;
    /** SERVICE only. */
    service?: { tenantLinkId: string; siteIds: string[]; scopes: string[]; actorRef: string | null };
  },
): Promise<IssuedSession> {
  const refreshToken = randomToken(48);
  // DELEGATED = server-to-server token exchange (/api/integration/v1/token):
  // the product's backend acts for its user; the browser never holds it.
  const refreshExpiresAt =
    opts.kind === 'SERVICE'
      ? new Date(Date.now() + SERVICE_SESSION_TTL_MINUTES * 60_000)
      : opts.kind === 'DELEGATED'
      ? new Date(Date.now() + DELEGATED_SESSION_TTL_MINUTES * 60_000)
      : opts.kind === 'FEDERATED'
      ? new Date(Date.now() + FEDERATED_SESSION_TTL_HOURS * 3_600_000)
      : new Date(Date.now() + config.REFRESH_TOKEN_TTL_DAYS * 86_400_000);
  const session = await prisma.authSession.create({
    data: {
      userId,
      kind: opts.kind,
      integrationId: opts.integrationId ?? null,
      assertionKid: opts.assertionKid ?? null,
      ...(opts.kind === 'SERVICE' && opts.service
        ? { tenantLinkId: opts.service.tenantLinkId, serviceSiteIds: opts.service.siteIds, serviceScopes: opts.service.scopes, actorRef: opts.service.actorRef }
        : {}),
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
  if (!session) {
    // A hash we rotated away earlier = the old token is being replayed (theft): revoke every session of that user.
    const stale = await prisma.refreshTokenTombstone.findUnique({ where: { hash } });
    if (stale) await revokeAllSessions(stale.userId);
    return null;
  }
  if (session.revokedAt) {
    await prisma.authSession.updateMany({ where: { userId: session.userId, revokedAt: null }, data: { revokedAt: new Date() } });
    return null;
  }
  if (session.kind === 'DELEGATED' || session.kind === 'SERVICE') return null; // never refreshable
  if (session.expiresAt < new Date() || !session.user.isActive) return null;
  // Defence in depth (authenticate() already refuses it): a federated session whose NoraMedi subject is disabled is never rotated.
  if (session.kind === 'FEDERATED' && session.integrationId && (await isSubjectDisabled(session.integrationId, session.userId))) return null;
  const next = randomToken(48);
  const rotatedOk = await prisma.$transaction(async (tx) => {
    const updated = await tx.authSession.updateMany({
      where: { id: session.id, refreshTokenHash: hash, revokedAt: null },
      data: { refreshTokenHash: sha256(next), lastUsedAt: new Date() },
    });
    if (updated.count !== 1) return false; // concurrent rotation lost the race
    // Retire the old hash so a later replay is detectable (pruned after the refresh TTL by the worker).
    await tx.refreshTokenTombstone.create({ data: { hash, sessionId: session.id, userId: session.userId } });
    return true;
  });
  if (!rotatedOk) return null;
  const accessToken = signAccessToken({ sub: session.userId, sid: session.id, amr: session.kind === 'PASSWORD' ? 'pwd' : 'fed' });
  return { accessToken, refreshToken: next, expiresIn: config.ACCESS_TOKEN_TTL_SECONDS, sessionId: session.id, refreshExpiresAt: session.expiresAt, userId: session.userId };
}

export async function revokeSession(sessionId: string): Promise<void> {
  await prisma.authSession.updateMany({ where: { id: sessionId, revokedAt: null }, data: { revokedAt: new Date() } });
}

/** Tombstones older than the longest refresh lifetime can no longer match a live token. */
export async function pruneRefreshTombstones(now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - config.REFRESH_TOKEN_TTL_DAYS * 86_400_000);
  return (await prisma.refreshTokenTombstone.deleteMany({ where: { createdAt: { lt: cutoff } } })).count;
}

export async function revokeAllSessions(userId: string): Promise<void> {
  await prisma.authSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
}
