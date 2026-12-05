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

export type ServiceGrants = { tenantLinkId: string; siteIds: string[]; scopes: string[]; actorRef: string | null };

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');

/**
 * A live SERVICE session may be reused ONLY when it carries exactly the grants this exchange would create: same service identity
 * (userId), integration, tenant link, signing key, site set, scope set and opaque actor reference, not revoked, and with at least
 * `minRemainingMs` of lifetime left. Anything else (a tightened scope set, a different actor, a rotated key) creates a new session.
 */
export function canReuseServiceSession(
  session: { kind: string; userId: string; integrationId: string | null; tenantLinkId: string | null; assertionKid: string | null; serviceSiteIds: string[]; serviceScopes: string[]; actorRef: string | null; revokedAt: Date | null; expiresAt: Date },
  want: { userId: string; integrationId: string; assertionKid: string } & ServiceGrants,
  nowMs: number,
  minRemainingMs: number,
): boolean {
  return (
    session.kind === 'SERVICE' &&
    session.revokedAt === null &&
    session.userId === want.userId &&
    session.integrationId === want.integrationId &&
    session.tenantLinkId === want.tenantLinkId &&
    session.assertionKid === want.assertionKid &&
    session.actorRef === want.actorRef &&
    sameSet(session.serviceSiteIds, want.siteIds) &&
    sameSet(session.serviceScopes, want.scopes) &&
    session.expiresAt.getTime() - nowMs >= minRemainingMs
  );
}

export const OPERATIONAL_EVENT_SERVICE_SESSION_ESTABLISHED = 'integration.service.session.established';

export type IssuedServiceSession = Omit<IssuedSession, 'refreshToken'> & { reused: boolean; /** created by the lock-timeout fallback (no find-or-create serialization) */ fallback?: boolean };

/**
 * NORASTOCK-012. Issue the access token of a SERVICE exchange, reusing a live session with IDENTICAL grants instead of minting a
 * row per call. Nothing about authorization changes: the assertion was fully verified by the caller (signature, kid, replay guard,
 * link, entitlement, sites) before this point; the session expiry is never extended; the access token never outlives the session;
 * revoking the session (link suspension, key retirement, site suspension) kills every token issued from it; authenticate() still
 * re-checks the session, the integration client and the key on every request.
 * A NEW session writes ONE operational audit event in the same transaction (reuse writes none: the grants are unchanged).
 */
type ServiceIssueOpts = { integrationId: string; assertionKid: string; ip?: string | null; userAgent?: string | null; service: ServiceGrants; organizationId: string };
type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

const OPERATIONAL_COUNTER_SESSION_REUSED = 'integration.service.session.reused';

async function findReusable(tx: Tx, userId: string, opts: ServiceIssueOpts, nowMs: number, minRemainingMs: number) {
  const candidates = await tx.authSession.findMany({
    where: {
      userId, kind: 'SERVICE', revokedAt: null, integrationId: opts.integrationId, tenantLinkId: opts.service.tenantLinkId, assertionKid: opts.assertionKid,
      actorRef: opts.service.actorRef, // equality (IS NULL for no actor): sessions of other actors can never crowd the candidate list
      expiresAt: { gte: new Date(nowMs + minRemainingMs) },
    },
    orderBy: { expiresAt: 'desc' },
    take: 25,
  });
  return candidates.find((s) => canReuseServiceSession(s, { userId, integrationId: opts.integrationId, assertionKid: opts.assertionKid, ...opts.service }, nowMs, minRemainingMs));
}

async function createServiceSession(tx: Tx, userId: string, opts: ServiceIssueOpts, fallback = false): Promise<IssuedServiceSession> {
  const refreshToken = randomToken(48);
  const expiresAt = new Date(Date.now() + SERVICE_SESSION_TTL_MINUTES * 60_000);
  const created = await tx.authSession.create({
    data: {
      userId,
      kind: 'SERVICE',
      integrationId: opts.integrationId,
      assertionKid: opts.assertionKid,
      tenantLinkId: opts.service.tenantLinkId,
      serviceSiteIds: opts.service.siteIds,
      serviceScopes: opts.service.scopes,
      actorRef: opts.service.actorRef,
      refreshTokenHash: sha256(refreshToken), // never returned: SERVICE sessions are not refreshable
      ip: opts.ip ?? null,
      userAgent: opts.userAgent?.slice(0, 300) ?? null,
      expiresAt,
    },
  });
  await tx.operationalAuditEvent.create({
    data: {
      // The event row IS the per-session security summary: id = session id (primary-key lookup, no extra index), one row per CREATED
      // session. A reuse updates this row in place (reuseCount / lastReusedAt / bounded distinct reuseIps), so the durable trace stays
      // bounded by the number of sessions, never by the number of exchanges.
      id: created.id,
      organizationId: opts.organizationId,
      siteId: opts.service.siteIds[0] ?? null,
      integrationId: opts.integrationId,
      actorUserId: userId,
      action: OPERATIONAL_EVENT_SERVICE_SESSION_ESTABLISHED,
      entityType: 'IntegrationTenantLink',
      entityId: opts.service.tenantLinkId,
      // Investigation fields (no token, no assertion): which key vouched for it, from where, for which grants.
      metadata: {
        sessionId: created.id, kid: opts.assertionKid, scopes: opts.service.scopes, sites: opts.service.siteIds.length, siteIds: opts.service.siteIds, onBehalfOf: opts.service.actorRef,
        ip: opts.ip ?? null, userAgent: opts.userAgent?.slice(0, 120) ?? null, expiresAt: expiresAt.toISOString(), reuseCount: 0,
        ...(fallback ? { fallback: true } : {}),
      },
    },
  });
  return { accessToken: signAccessToken({ sub: userId, sid: created.id, amr: 'fed' }), expiresIn: config.ACCESS_TOKEN_TTL_SECONDS, sessionId: created.id, refreshExpiresAt: expiresAt, reused: false, ...(fallback ? { fallback: true } : {}) };
}

/**
 * NORASTOCK-012. Issue the access token of a SERVICE exchange, reusing a live session with IDENTICAL grants instead of minting a
 * row per call. Nothing about authorization changes: the assertion was fully verified by the caller (signature, kid, replay guard,
 * link, entitlement, sites) before this point; the session expiry is never extended; the access token never outlives the session;
 * revoking the session (link suspension, key retirement, site suspension) kills every token issued from it; authenticate() still
 * re-checks the session, the integration client and the key on every request.
 * A NEW session writes ONE operational audit event in the same transaction. A reuse writes a per-day counter row (rollup) and the
 * caller logs a structured line, so a stolen-key exchange that rides an existing session is still countable and attributable by log.
 * find-or-create runs under a transaction-scoped advisory lock keyed by (service identity, link, key): identical concurrent exchanges
 * are serialized (one session, not a herd). The wait is bounded by lock_timeout; on timeout the exchange simply creates its own
 * session (a duplicate row is harmless) instead of failing or holding a pool connection.
 */
export async function issueServiceSession(userId: string, opts: ServiceIssueOpts): Promise<IssuedServiceSession> {
  if (config.SERVICE_SESSION_REUSE !== 'on') return prisma.$transaction((tx) => createServiceSession(tx, userId, opts));
  const minRemainingMs = config.SERVICE_SESSION_REUSE_MIN_REMAINING_SECONDS * 1000;
  try {
    return await prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '1500ms'`);
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`norastock:svc-session:${userId}|${opts.service.tenantLinkId}|${opts.assertionKid}`}, 0))`;
        const nowMs = Date.now();
        const hit = await findReusable(tx, userId, opts, nowMs, minRemainingMs);
        if (!hit) return createServiceSession(tx, userId, opts);
        const remainingSeconds = Math.floor((hit.expiresAt.getTime() - nowMs) / 1000);
        const ttl = Math.max(1, Math.min(config.ACCESS_TOKEN_TTL_SECONDS, remainingSeconds));
        await tx.$executeRaw`
          INSERT INTO "OperationalAuditRollup" (day, "organizationId", "integrationId", action, "eventCount", "firstAt", "lastAt")
          VALUES ((now() AT TIME ZONE 'UTC')::date, ${opts.organizationId}, ${opts.integrationId}, ${OPERATIONAL_COUNTER_SESSION_REUSED}, 1, now(), now())
          ON CONFLICT (day, "organizationId", "integrationId", action) DO UPDATE SET "eventCount" = "OperationalAuditRollup"."eventCount" + 1, "lastAt" = now()`;
        // Durable per-session summary (bounded: one row per session, <= 5 distinct reuse IPs): how often, when last, from where.
        const ip = opts.ip ?? null;
        await tx.$executeRaw`
          UPDATE "OperationalAuditEvent" SET metadata = jsonb_set(jsonb_set(jsonb_set(coalesce(metadata, '{}'::jsonb),
            '{reuseCount}', to_jsonb(coalesce((metadata->>'reuseCount')::int, 0) + 1)),
            '{lastReusedAt}', to_jsonb(to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))),
            '{reuseIps}', CASE WHEN ${ip}::text IS NULL OR coalesce(metadata->'reuseIps', '[]'::jsonb) @> to_jsonb(${ip}::text) OR jsonb_array_length(coalesce(metadata->'reuseIps', '[]'::jsonb)) >= 5
              THEN coalesce(metadata->'reuseIps', '[]'::jsonb) ELSE coalesce(metadata->'reuseIps', '[]'::jsonb) || to_jsonb(${ip}::text) END)
          WHERE id = ${hit.id} AND action = ${OPERATIONAL_EVENT_SERVICE_SESSION_ESTABLISHED}`;
        return { accessToken: signAccessToken({ sub: userId, sid: hit.id, amr: 'fed' }, ttl), expiresIn: ttl, sessionId: hit.id, refreshExpiresAt: hit.expiresAt, reused: true };
      },
      { maxWait: 3000, timeout: 8000 },
    );
  } catch (err) {
    // lock_timeout (55P03) / interactive-transaction timeout: fall back to an independent create (never a failed exchange).
    const code = (err as { code?: string; meta?: { code?: string } }).code;
    const pgCode = (err as { meta?: { code?: string } }).meta?.code;
    if (code === 'P2028' || code === 'P2034' || pgCode === '55P03' || /lock timeout|55P03/i.test((err as Error).message ?? '')) {
      return prisma.$transaction((tx) => createServiceSession(tx, userId, opts, true));
    }
    throw err;
  }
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
