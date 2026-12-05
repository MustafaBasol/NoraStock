/**
 * /api/integration/v1 — the machine API of integrated products.
 *  - provision / events: `Authorization: Assertion <provision jwt>` (system actor)
 *  - token / launch:      body carries a user assertion
 *  - everything else:     Bearer access token of a DELEGATED (token-exchange) session of THIS integration
 *    (native/password sessions and API keys are refused).
 * Tenant/site scope is always re-derived from IntegrationTenantLink/SiteLink +
 * Membership/SiteAccess; ids from the body/query are selectors only.
 */
import { z } from 'zod';
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import type { IntegrationClient, IntegrationTenantLink } from '@prisma/client';
import {
  AssertionTyp,
  CommitRequest,
  ConsumeRequest,
  InboundEventRequest,
  LaunchRequest,
  ProvisionRequest,
  RemoteStateRequest,
  ReleaseRequest,
  ReserveRequest,
  ReversalRequest,
  SubjectErasedPayload,
  TokenExchangeRequest,
  BATCH_LOOKUP_MAX_IDS,
  type BatchLookupResponse,
  type ItemLookupItem,
  type ItemLookupResponse,
  type ServiceScope,
  type MovementFeedResponse,
  ProcurementFeedQuery,
  type ProcurementFeedResponse,
  type TokenExchangeResponse,
} from '@norastock/contracts';
import prisma from '../db.js';
import { authenticate } from '../auth/authenticate.js';
import { issueServiceSession, issueSession } from '../auth/sessions.js';
import { recordServiceExchange } from '../observability/serviceSessionMetrics.js';
import type { AuthRequest } from '../auth/types.js';
import { forbidden, HttpError } from '../http/errors.js';
import { getParam, queryString } from '../http/validate.js';
import { writeAuditLog } from '../audit/auditLog.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { createRateLimiter } from '../platform/helpers.js';
import { checkInventoryAccessForSite } from '../middleware/inventoryAuth.js';
import { accessibleSites, requestedOrganizationId, SITE_HEADER } from '../tenancy/context.js';
import { hasFeature } from '../entitlements/entitlements.js';
import { inventoryPermissionsForRole } from '../permissions/inventoryPermissions.js';
import { sha256 } from '../lib/crypto.js';
import { assertionFromHeader, AssertionError, peekAssertionTyp, verifyProvisionAssertion } from './assertions.js';
import { applyRemoteState, isSiteSuspendedForIntegration, listRemoteSiteStates, suspendedSiteIds } from './remoteState.js';
import { buildMigrationAttestation } from './migrationAttestation.js';
import { buildRebaselineAttestation } from './rebaselineAttestation.js';
import { assertServiceLinkUsable, authenticateServiceAssertion } from './serviceIdentity.js';
import { authenticateAssertion } from './federation.js';
import { createLaunchCode } from './launch.js';
import { provisionTenant } from './provisioning.js';
import { hashSubjectRef, recordSubjectErasure } from './subjectErasure.js';
import { integrationSource } from './source.js';
import { StockError, projectMovementCost } from '../services/consumption/common.js';
import { consumeStock } from '../services/consumption/consume.js';
import { commitReservation, releaseReservation, reserveStock } from '../services/consumption/reservations.js';
import { reverseMovement } from '../services/consumption/reversal.js';
import { SCALE, subRound } from '../lib/decimalMath.js';
import { decodeProcurementCursor, readProcurementPage } from './procurementFeed.js';

const router = Router();

type IntReq = AuthRequest & { integration?: IntegrationClient; serviceLink?: IntegrationTenantLink };

const h =
  (fn: (req: IntReq, res: Response) => Promise<void>): RequestHandler =>
  (req, res, next) => {
    fn(req as IntReq, res).catch(next);
  };

export { integrationSource };

/**
 * L5: the assertion endpoints are unauthenticated, so garbage must not become unbounded append-only audit rows. Only a rejection
 * attributable to a KNOWN integration (the `iss` mapped to an IntegrationClient) is audited (and bounded by the IP limiter below);
 * everything else (unknown issuer, malformed token, bad alg/kid) is logged only.
 */
async function auditRejected(req: Request, err: unknown, action: string) {
  if (!(err instanceof AssertionError)) return;
  const requestId = (req as AuthRequest).requestId ?? null;
  if (!err.integrationId) {
    logger.warn({ action: `${action}.rejected`, reason: err.reason, ip: req.ip ?? null, requestId }, 'integration assertion rejected (unattributable)');
    return;
  }
  await writeAuditLog({ actorType: 'INTEGRATION', integrationId: err.integrationId, action: `${action}.rejected`, metadata: { reason: err.reason }, ip: req.ip ?? null, requestId });
}

/**
 * Per-client-IP budget of REJECTED (401) calls on the unauthenticated assertion endpoints (token / launch / provision / events).
 * Legitimate calls never count, so a product's steady traffic from one egress IP is unaffected; a spraying client is answered 429
 * before any key lookup / signature work. In-memory, per process (see docs/operations/rate-limiting).
 */
const assertionRejectLimiter = createRateLimiter({ max: config.INTEGRATION_RATE_PER_IP_MINUTE, windowMs: 60_000 });
export function __resetIntegrationRateLimiter(): void {
  assertionRejectLimiter.clear();
}
const assertionAbuseGuard: RequestHandler = (req, res, next) => {
  const key = req.ip ?? 'unknown';
  if (assertionRejectLimiter.isBlocked(key)) {
    res.setHeader('Retry-After', String(assertionRejectLimiter.retryAfterSeconds(key)));
    res.status(429).json({ error: 'Too many rejected requests. Try again later.', code: 'RATE_LIMITED' });
    return;
  }
  res.on('finish', () => {
    if (res.statusCode === 401) assertionRejectLimiter.hit(key);
  });
  next();
};
for (const path of ['/provision', '/events', '/state', '/migrations/attestation', '/migrations/rebaseline-attestation', '/token', '/launch']) router.use(path, assertionAbuseGuard);

// ── System calls ────────────────────────────────────────────────────────────
router.post(
  '/provision',
  h(async (req, res) => {
    const token = assertionFromHeader(req.headers.authorization);
    if (!token) throw new HttpError(401, 'ASSERTION_REQUIRED', 'Authorization: Assertion <jwt> required');
    const body = ProvisionRequest.parse(req.body);
    try {
      const { client } = await verifyProvisionAssertion(token);
      const out = await provisionTenant(client, body);
      res.status(out.created ? 201 : 200).json(out);
    } catch (e) {
      await auditRejected(req, e, 'integration.provision');
      throw e;
    }
  }),
);

router.post(
  '/events',
  h(async (req, res) => {
    const token = assertionFromHeader(req.headers.authorization);
    if (!token) throw new HttpError(401, 'ASSERTION_REQUIRED', 'Authorization: Assertion <jwt> required');
    const body = InboundEventRequest.parse(req.body);
    let client: IntegrationClient;
    try {
      client = (await verifyProvisionAssertion(token)).client;
    } catch (e) {
      await auditRejected(req, e, 'integration.event');
      throw e;
    }
    const payload = SubjectErasedPayload.parse(body.payload);
    let organizationId: string | null = null;
    if (payload.organizationRef) {
      const link = await prisma.integrationTenantLink.findUnique({
        where: { integrationId_externalOrganizationId: { integrationId: client.id, externalOrganizationId: payload.organizationRef } },
      });
      if (!link) throw forbidden('TENANT_NOT_LINKED', 'Organization is not linked to this integration');
      organizationId = link.organizationId;
    }
    // Scoped erasure → that organization; unscoped → every organization linked to this integration.
    const targetOrgIds = organizationId
      ? [organizationId]
      : (await prisma.integrationTenantLink.findMany({ where: { integrationId: client.id }, select: { organizationId: true } })).map((l) => l.organizationId);
    try {
      // Inbox de-dup row and erasure rows commit together: a retry can never see DUPLICATE without the erasure recorded.
      await prisma.$transaction(async (tx) => {
        await tx.inboxEvent.create({
          data: { integrationId: client.id, eventId: body.eventId, eventType: body.type, organizationId, status: 'PROCESSED', resultRef: hashSubjectRef(payload.subjectRef), processedAt: new Date() },
        });
        await recordSubjectErasure(targetOrgIds, payload.subjectRef, client.id, tx);
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') {
        res.json({ eventId: body.eventId, status: 'DUPLICATE' });
        return;
      }
      throw e;
    }
    await writeAuditLog({ organizationId, actorType: 'INTEGRATION', integrationId: client.id, action: 'integration.subject_erased', entityType: 'InboxEvent', entityId: body.eventId, metadata: { subjectHash: sha256(payload.subjectRef).slice(0, 12) } });
    res.status(202).json({ eventId: body.eventId, status: 'PROCESSED' });
  }),
);

// ── NoraMedi-managed access state (contract 1.4.0) ───────────────────────────
// Same auth as /events: a single-use provision assertion of the calling integration. Everything is scoped by that integration.
router.post(
  '/state',
  h(async (req, res) => {
    const token = assertionFromHeader(req.headers.authorization);
    if (!token) throw new HttpError(401, 'ASSERTION_REQUIRED', 'Authorization: Assertion <jwt> required');
    // Verify the assertion BEFORE parsing the body: an unauthenticated caller learns nothing about the schema (401 before 400).
    let client: IntegrationClient;
    try {
      client = (await verifyProvisionAssertion(token)).client;
    } catch (e) {
      await auditRejected(req, e, 'integration.state');
      throw e;
    }
    const body = RemoteStateRequest.parse(req.body);
    res.json(await applyRemoteState(client, body));
  }),
);

const StateListQuery = z.object({ externalOrganizationId: z.string().min(1).max(200) });
router.get(
  '/state',
  h(async (req, res) => {
    const token = assertionFromHeader(req.headers.authorization);
    if (!token) throw new HttpError(401, 'ASSERTION_REQUIRED', 'Authorization: Assertion <jwt> required');
    let client: IntegrationClient;
    try {
      client = (await verifyProvisionAssertion(token)).client;
    } catch (e) {
      await auditRejected(req, e, 'integration.state');
      throw e;
    }
    const q = StateListQuery.parse({ externalOrganizationId: queryString(req.query.externalOrganizationId) });
    const out = await listRemoteSiteStates(client.id, q.externalOrganizationId);
    if (!out) throw forbidden('TENANT_NOT_LINKED', 'Organization is not linked to this integration');
    res.json(out);
  }),
);

const AttestationQuery = z.object({
  externalOrganizationId: z.string().min(1).max(200),
  externalSiteId: z.string().min(1).max(200),
  runId: z.string().min(1).max(100).optional(),
});
router.get(
  '/migrations/attestation',
  h(async (req, res) => {
    const token = assertionFromHeader(req.headers.authorization);
    if (!token) throw new HttpError(401, 'ASSERTION_REQUIRED', 'Authorization: Assertion <jwt> required');
    let client: IntegrationClient;
    try {
      client = (await verifyProvisionAssertion(token)).client;
    } catch (e) {
      await auditRejected(req, e, 'integration.migration.attestation');
      throw e;
    }
    const q = AttestationQuery.parse({
      externalOrganizationId: queryString(req.query.externalOrganizationId),
      externalSiteId: queryString(req.query.externalSiteId),
      runId: queryString(req.query.runId),
    });
    res.json(await buildMigrationAttestation(client, q));
  }),
);

router.get(
  '/migrations/rebaseline-attestation',
  h(async (req, res) => {
    const token = assertionFromHeader(req.headers.authorization);
    if (!token) throw new HttpError(401, 'ASSERTION_REQUIRED', 'Authorization: Assertion <jwt> required');
    let client: IntegrationClient;
    try {
      client = (await verifyProvisionAssertion(token)).client;
    } catch (e) {
      await auditRejected(req, e, 'integration.migration.rebaseline_attestation');
      throw e;
    }
    const q = AttestationQuery.parse({
      externalOrganizationId: queryString(req.query.externalOrganizationId),
      externalSiteId: queryString(req.query.externalSiteId),
      runId: queryString(req.query.runId),
    });
    res.json(await buildRebaselineAttestation(client, q));
  }),
);

// ── User-bound: token exchange & launch ─────────────────────────────────────
router.post(
  '/token',
  h(async (req, res) => {
    const { assertion } = TokenExchangeRequest.parse(req.body);
    const ua = req.headers['user-agent'];
    const sessionMeta = { ip: req.ip ?? null, userAgent: typeof ua === 'string' ? ua : null };
    // SERVICE identity (v1.1): a product's durable background work authenticates as the product, never as a human.
    if (peekAssertionTyp(assertion) === AssertionTyp.service) {
      let sr;
      try {
        sr = await authenticateServiceAssertion(assertion);
      } catch (e) {
        await auditRejected(req, e, 'integration.service.token');
        throw e;
      }
      // NORASTOCK-012: reuses a live session with identical grants (never extended, revocation intact) or creates one + its operational event.
      const session = await issueServiceSession(sr.serviceUserId, {
        integrationId: sr.client.id,
        assertionKid: sr.kid,
        organizationId: sr.organizationId,
        service: { tenantLinkId: sr.tenantLinkId, siteIds: sr.siteIds, scopes: sr.scopes, actorRef: sr.actorRef },
        ...sessionMeta,
      });
      recordServiceExchange(session.reused ? 'session_reused' : 'session_created');
      // Per-exchange evidence for investigations without a database row per call (container log retention applies). No token, no assertion.
      logger.info({ evt: 'integration.service.token.exchange', integrationId: sr.client.id, organizationId: sr.organizationId, kid: sr.kid, sessionId: session.sessionId, reused: session.reused, ip: sessionMeta.ip }, 'service token exchange');
      const out: TokenExchangeResponse = {
        accessToken: session.accessToken,
        tokenType: 'Bearer',
        expiresIn: Math.min(session.expiresIn, Math.floor((session.refreshExpiresAt.getTime() - Date.now()) / 1000)),
        organizationId: sr.organizationId,
        siteId: sr.siteId,
        userId: sr.serviceUserId,
        tokenKind: 'service',
        scopes: sr.scopes,
      };
      res.json(out);
      return;
    }
    let r;
    try {
      r = await authenticateAssertion(assertion, 'integration.token.exchange');
    } catch (e) {
      await auditRejected(req, e, 'integration.token');
      throw e;
    }
    const session = await issueSession(r.userId, { kind: 'DELEGATED', integrationId: r.client.id, assertionKid: r.kid, ...sessionMeta });
    const out: TokenExchangeResponse = {
      accessToken: session.accessToken,
      tokenType: 'Bearer',
      expiresIn: session.expiresIn,
      organizationId: r.organizationId,
      siteId: r.siteId,
      userId: r.userId,
    };
    res.json(out);
  }),
);

router.post(
  '/launch',
  h(async (req, res) => {
    const body = LaunchRequest.parse(req.body);
    let r;
    try {
      r = await authenticateAssertion(body.assertion, 'integration.launch');
    } catch (e) {
      await auditRejected(req, e, 'integration.launch');
      throw e;
    }
    res.json(await createLaunchCode(r, body.returnPath));
  }),
);

// ── Bearer (federated session of this integration) ──────────────────────────
/**
 * authenticate → DELEGATED (human, server token exchange) or SERVICE (product background identity) session of an ACTIVE integration.
 * SERVICE sessions are additionally re-validated on EVERY request against live state: tenant link ACTIVE, per-link service access
 * enabled, organization not CLOSED, and (writes only) organization not SUSPENDED → 423 so the caller parks and retries later.
 */
const guard: RequestHandler[] = [
  authenticate as RequestHandler,
  (req, _res, next) => {
    const r = req as IntReq;
    const u = r.user;
    // Only DELEGATED sessions (server-side token exchange) and SERVICE sessions — a browser launch
    // session (FEDERATED) must never reach clinical consumption endpoints
    // directly: clinical authorization lives in the integrated product.
    if (!u || u.kind !== 'session' || !(u.delegated || u.service) || !u.integrationId) return next(forbidden('INTEGRATION_SESSION_REQUIRED', 'Only delegated or service integration sessions (token exchange) may call this endpoint'));
    (async () => {
      const client = await prisma.integrationClient.findUnique({ where: { id: u.integrationId! } });
      if (!client || client.status !== 'ACTIVE') throw forbidden('INTEGRATION_DISABLED', 'Integration is disabled');
      r.integration = client;
      if (u.service) {
        const link = await prisma.integrationTenantLink.findUnique({ where: { id: u.service.tenantLinkId } });
        if (!link || link.integrationId !== client.id) throw forbidden('TENANT_NOT_LINKED', 'Organization is not linked to this integration');
        assertServiceLinkUsable(link);
        const org = await prisma.organization.findUnique({ where: { id: link.organizationId }, select: { status: true } });
        if (!org || org.status === 'CLOSED') throw forbidden('ORGANIZATION_CLOSED', 'Organization is closed');
        if (org.status === 'SUSPENDED' && !SAFE_METHODS.has(r.method)) throw new HttpError(423, 'ORGANIZATION_SUSPENDED', 'Organization is suspended (read-only)');
        r.serviceLink = link;
      }
    })().then(() => next(), next);
  },
];

const SAFE_METHODS = new Set(['GET', 'HEAD']);

/**
 * Per-route scope gate. Human DELEGATED sessions are unaffected (their authority is the membership/SiteAccess role); a SERVICE
 * session needs the scope in its granted list. Routes with no service scope (reservation creation) pass `null` = humans only.
 */
function requireServiceScope(scope: ServiceScope | null): RequestHandler {
  return (req, _res, next) => {
    const u = (req as IntReq).user;
    if (!u?.service) return next();
    if (scope === null || !u.service.scopes.includes(scope)) return next(forbidden('SERVICE_SCOPE_DENIED', 'The service session is not granted the scope required by this endpoint'));
    next();
  };
}

type SiteScope = { organizationId: string; siteId: string; role: import('../permissions/roles.js').StockRole | null; permissions: ReadonlySet<import('../permissions/inventoryPermissions.js').InventoryPermission> };

/**
 * Resolve the site a bearer call acts on: body/query `siteRef` (external id) → `x-site-id` → the caller's single
 * accessible linked site. The site MUST be linked to THIS integration, its tenant link ACTIVE, and the user must
 * hold inventory.read there (membership/SiteAccess + `inventory` feature).
 */
async function resolveSite(req: IntReq, siteRef: string | undefined, required: Array<'inventory.read' | 'inventory.cost.read'> = ['inventory.read']): Promise<SiteScope> {
  const client = req.integration!;
  if (req.user!.service) return resolveServiceSite(req, siteRef, required);
  let link: { siteId: string; tenantLink: { organizationId: string; status: string } } | null = null;
  if (siteRef) {
    link = await prisma.integrationSiteLink.findUnique({ where: { integrationId_externalSiteId: { integrationId: client.id, externalSiteId: siteRef } }, include: { tenantLink: true } });
  } else {
    const hdr = req.headers[SITE_HEADER];
    if (typeof hdr === 'string' && hdr) {
      link = await prisma.integrationSiteLink.findUnique({ where: { integrationId_siteId: { integrationId: client.id, siteId: hdr } }, include: { tenantLink: true } });
    } else {
      const memberships = await prisma.membership.findMany({ where: { userId: req.user!.id, status: 'ACTIVE' }, select: { organizationId: true } });
      const links = await prisma.integrationSiteLink.findMany({
        where: { integrationId: client.id, tenantLink: { organizationId: { in: memberships.map((m) => m.organizationId) }, status: 'ACTIVE' } },
        include: { tenantLink: true },
      });
      const reachable: typeof links = [];
      for (const l of links) {
        const sites = await accessibleSites(req.user!, l.tenantLink.organizationId);
        if (sites.some((s) => s.siteId === l.siteId)) reachable.push(l);
      }
      if (reachable.length !== 1) throw new HttpError(400, 'SITE_SELECTION_REQUIRED', 'Specify siteRef');
      link = reachable[0]!;
    }
  }
  // Unlinked site / foreign site → same answer: no information about other tenants.
  if (!link) throw forbidden('SITE_NOT_LINKED', 'Site is not linked to this integration');
  if (link.tenantLink.status !== 'ACTIVE') throw forbidden('TENANT_SUSPENDED', 'The integration link for this organization is suspended');
  // NoraMedi-managed site state (contract 1.4.0), checked live on every request.
  if (await isSiteSuspendedForIntegration(client.id, link.siteId)) throw forbidden('SITE_SUSPENDED', 'The site is suspended by the integration');
  const check = await checkInventoryAccessForSite(req, link.siteId, required.length ? required : ['inventory.read']);
  if (!check.ok) throw new StockError(check.status, String(check.body.code ?? 'FORBIDDEN'), String(check.body.error ?? 'Forbidden'), check.body);
  return { organizationId: check.ctx.organizationId, siteId: check.ctx.siteId, role: check.ctx.role, permissions: check.ctx.permissions };
}

/**
 * Site resolution for a SERVICE session. The site must be in the session's asserted set AND still carry an IntegrationSiteLink of
 * THIS integration + THIS tenant link (re-checked live). Unlinked / foreign / not-asserted sites all give the same 403.
 */
async function resolveServiceSite(req: IntReq, siteRef: string | undefined, required: Array<'inventory.read' | 'inventory.cost.read'>): Promise<SiteScope> {
  const client = req.integration!;
  const svc = req.user!.service!;
  const hdr = req.headers[SITE_HEADER];
  let link;
  if (siteRef) link = await prisma.integrationSiteLink.findUnique({ where: { integrationId_externalSiteId: { integrationId: client.id, externalSiteId: siteRef } } });
  else if (typeof hdr === 'string' && hdr) link = await prisma.integrationSiteLink.findUnique({ where: { integrationId_siteId: { integrationId: client.id, siteId: hdr } } });
  else if (svc.siteIds.length === 1) link = await prisma.integrationSiteLink.findUnique({ where: { integrationId_siteId: { integrationId: client.id, siteId: svc.siteIds[0]! } } });
  else throw new HttpError(400, 'SITE_SELECTION_REQUIRED', 'Specify siteRef');
  if (!link || link.tenantLinkId !== svc.tenantLinkId || !svc.siteIds.includes(link.siteId)) throw forbidden('SITE_NOT_LINKED', 'Site is not linked to this integration');
  const tenant = req.serviceLink!;
  const site = await prisma.site.findUnique({ where: { id: link.siteId }, select: { organizationId: true, isActive: true } });
  if (!site || site.organizationId !== tenant.organizationId) throw forbidden('SITE_NOT_LINKED', 'Site is not linked to this integration');
  if (!site.isActive && !SAFE_METHODS.has(req.method)) throw new HttpError(423, 'SITE_INACTIVE', 'Site is inactive (read-only)');
  // NoraMedi-managed site state (contract 1.4.0): an already-issued token loses the site immediately.
  if (await isSiteSuspendedForIntegration(client.id, link.siteId)) throw forbidden('SITE_SUSPENDED', 'The site is suspended by the integration');
  if (!(await hasFeature(tenant.organizationId, 'inventory'))) throw forbidden('MODULE_NOT_ENTITLED', 'inventory module is not enabled');
  const permissions = new Set<import('../permissions/inventoryPermissions.js').InventoryPermission>(['inventory.read']);
  if (svc.scopes.includes('stock.cost.read')) permissions.add('inventory.cost.read');
  const missing = required.filter((p) => !permissions.has(p));
  if (missing.length > 0) throw forbidden('INVENTORY_PERMISSION_DENIED', 'Forbidden: Insufficient inventory permissions');
  return { organizationId: tenant.organizationId, siteId: link.siteId, role: null, permissions };
}

function actorOf(req: IntReq) {
  const svc = req.user!.service;
  if (svc) return { userId: req.user!.id, actorType: 'INTEGRATION_SERVICE' as const, integrationId: req.integration!.id, externalActorRef: svc.actorRef };
  return { userId: req.user!.id, actorType: 'INTEGRATION' as const, integrationId: req.integration!.id };
}

/** `external.source` must be this integration's own source key (spoofing another source would defeat reversal scoping). */
function assertOwnSource(client: IntegrationClient, source: string) {
  if (source !== integrationSource(client)) throw new StockError(400, 'EXTERNAL_SOURCE_MISMATCH', `external.source must be '${integrationSource(client)}'`, {});
}

router.post(
  '/consume',
  guard,
  requireServiceScope('stock.consume'),
  h(async (req, res) => {
    const body = ConsumeRequest.parse(req.body);
    assertOwnSource(req.integration!, body.external.source);
    const scope = await resolveSite(req, body.siteRef);
    res.json(
      projectMovementCost(await consumeStock({
        organizationId: scope.organizationId,
        siteId: scope.siteId,
        actor: actorOf(req),
        idempotencyKey: body.idempotencyKey,
        lines: body.lines,
        kitExternalKey: body.kitExternalKey,
        kitQuantity: body.kitQuantity,
        external: body.external,
        mode: body.insufficientStockMode,
        reason: body.reason,
        notes: body.notes,
      }), scope.permissions.has('inventory.cost.read')),
    );
  }),
);

router.post(
  '/reservations',
  guard,
  requireServiceScope(null),
  h(async (req, res) => {
    const body = ReserveRequest.parse(req.body);
    assertOwnSource(req.integration!, body.external.source);
    const scope = await resolveSite(req, body.siteRef);
    const out = await reserveStock({
      organizationId: scope.organizationId,
      siteId: scope.siteId,
      actor: actorOf(req),
      idempotencyKey: body.idempotencyKey,
      lines: body.lines,
      kitExternalKey: body.kitExternalKey,
      kitQuantity: body.kitQuantity,
      external: body.external,
      mode: body.insufficientStockMode,
      expiresInSeconds: body.expiresInSeconds,
    });
    res.status(out.replayed ? 200 : 201).json(out);
  }),
);

router.post(
  '/reservations/:groupId/commit',
  guard,
  requireServiceScope('stock.commit'),
  h(async (req, res) => {
    const body = CommitRequest.parse(req.body);
    const scope = await resolveSite(req, queryString(req.query.siteRef) ?? (typeof req.body?.siteRef === 'string' ? req.body.siteRef : undefined));
    res.json(
      projectMovementCost(
        await commitReservation({ organizationId: scope.organizationId, siteId: scope.siteId, groupId: getParam(req, 'groupId'), requiredSource: integrationSource(req.integration!), actor: actorOf(req), idempotencyKey: body.idempotencyKey }),
        scope.permissions.has('inventory.cost.read'),
      ),
    );
  }),
);

router.post(
  '/reservations/:groupId/release',
  guard,
  requireServiceScope('stock.release'),
  h(async (req, res) => {
    const body = ReleaseRequest.parse(req.body);
    const scope = await resolveSite(req, queryString(req.query.siteRef) ?? (typeof req.body?.siteRef === 'string' ? req.body.siteRef : undefined));
    res.json(
      await releaseReservation({ organizationId: scope.organizationId, siteId: scope.siteId, groupId: getParam(req, 'groupId'), requiredSource: integrationSource(req.integration!), actor: actorOf(req), idempotencyKey: body.idempotencyKey }),
    );
  }),
);

router.post(
  '/reversals',
  guard,
  requireServiceScope('stock.reverse'),
  h(async (req, res) => {
    const body = ReversalRequest.parse(req.body);
    const scope = await resolveSite(req, queryString(req.query.siteRef) ?? (typeof req.body?.siteRef === 'string' ? req.body.siteRef : undefined));
    res.json(
      await reverseMovement({ organizationId: scope.organizationId, siteId: scope.siteId, actor: actorOf(req), idempotencyKey: body.idempotencyKey, originalMovementId: body.originalMovementId, reason: body.reason, requiredSource: integrationSource(req.integration!) }),
    );
  }),
);

// ── Reads ───────────────────────────────────────────────────────────────────
router.get(
  '/items',
  guard,
  requireServiceScope('stock.read'),
  h(async (req, res) => {
    const scope = await resolveSite(req, queryString(req.query.siteRef));
    const q = queryString(req.query.q);
    const ids = (queryString(req.query.ids) ?? '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 200);
    const items = await prisma.inventoryItem.findMany({
      where: {
        siteId: scope.siteId,
        ...(ids.length ? { id: { in: ids } } : {}),
        ...(q ? { OR: [{ name: { contains: q, mode: 'insensitive' } }, { gtin: q }, { barcode: q }] } : {}),
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: 200,
    });
    const reserved = await prisma.stockReservation.groupBy({
      by: ['itemId'],
      where: { siteId: scope.siteId, itemId: { in: items.map((i) => i.id) }, status: 'ACTIVE', OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      _sum: { quantity: true },
    });
    const rmap = new Map(reserved.map((r) => [r.itemId, r._sum.quantity ?? 0]));
    const canCost = scope.permissions.has('inventory.cost.read');
    const out: ItemLookupResponse = {
      items: items.map((i) => ({
        id: i.id,
        name: i.name,
        category: i.category,
        trackingType: i.trackingType as ItemLookupItem['trackingType'],
        unit: i.unit,
        currentStock: i.currentStock,
        availableStock: subRound(i.currentStock, rmap.get(i.id) ?? 0, SCALE.quantity),
        unitCost: canCost ? i.unitCost : null,
        gtin: i.gtin,
        isActive: i.isActive,
        purchaseUnitId: i.purchaseUnitId,
        consumptionUnitId: i.consumptionUnitId,
        conversionFactor: i.conversionFactor,
        minimumStock: i.minimumStock,
        maximumStock: i.maximumStock,
        barcode: i.barcode,
        productIdScheme: i.productIdScheme,
        productIdValue: i.productIdValue,
      })),
    };
    res.json(out);
  }),
);

export function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(JSON.stringify([createdAt.toISOString(), id])).toString('base64url');
}
export function decodeCursor(c: string): { createdAt: Date; id: string } | null {
  try {
    const [iso, id] = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as [string, string];
    const d = new Date(iso);
    if (Number.isNaN(d.getTime()) || typeof id !== 'string' || id.length === 0 || id.length > 100) return null;
    return { createdAt: d, id };
  } catch {
    return null;
  }
}

/** Organization + linked-site scope shared by the read feeds (movements, batches, procurement): SERVICE = asserted still-linked sites; DELEGATED = linked AND accessible sites. */
async function resolveFeedScope(req: IntReq): Promise<{
  orgId: string;
  allowedSiteLinks: Array<{ siteId: string; externalSiteId: string }>;
  canCostAt: (siteId: string) => boolean;
}> {
    const client = req.integration!;
    const user = req.user!;
    let orgId: string;
    let allowedSiteLinks: Array<{ siteId: string; externalSiteId: string }>;
    let canCostAt: (siteId: string) => boolean;
    if (user.service) {
      // SERVICE: the organization is the session's own tenant link (re-validated by the guard); sites = the asserted set that is
      // still linked. Any x-organization-id selector is ignored — it can never select another tenant.
      const tenant = req.serviceLink!;
      orgId = tenant.organizationId;
      if (!(await hasFeature(orgId, 'inventory'))) throw forbidden('MODULE_NOT_ENTITLED', 'inventory module is not enabled');
      const siteLinks = await prisma.integrationSiteLink.findMany({ where: { integrationId: client.id, tenantLinkId: tenant.id, siteId: { in: user.service.siteIds } } });
      // Sites NoraMedi suspended drop out of the readable set (answered like an unlinked site: no existence oracle).
      const suspended = await suspendedSiteIds(client.id, siteLinks.map((l) => l.siteId));
      allowedSiteLinks = siteLinks.filter((l) => !suspended.has(l.siteId));
      const cost = user.service.scopes.includes('stock.cost.read');
      canCostAt = () => cost;
    } else {
      // Organization: explicit selector (verified below) or the caller's single linked organization.
      let selected = requestedOrganizationId(req);
      if (!selected) {
        const ms = await prisma.membership.findMany({ where: { userId: user.id, status: 'ACTIVE', organization: { tenantLinks: { some: { integrationId: client.id, status: 'ACTIVE' } } } }, select: { organizationId: true } });
        if (ms.length !== 1) throw new HttpError(400, 'ORGANIZATION_SELECTION_REQUIRED', 'Select an organization (x-organization-id)');
        selected = ms[0]!.organizationId;
      }
      orgId = selected;
      const tenant = await prisma.integrationTenantLink.findUnique({ where: { integrationId_organizationId: { integrationId: client.id, organizationId: orgId } } });
      if (!tenant) throw forbidden('TENANT_NOT_LINKED', 'Organization is not linked to this integration');
      if (tenant.status !== 'ACTIVE') throw forbidden('TENANT_SUSPENDED', 'The integration link for this organization is suspended');
      const orgRow = await prisma.organization.findUnique({ where: { id: orgId }, select: { status: true } });
      if (!orgRow || orgRow.status === 'CLOSED') throw forbidden('ORGANIZATION_CLOSED', 'Organization is closed');
      if (!(await hasFeature(orgId, 'inventory'))) throw forbidden('MODULE_NOT_ENTITLED', 'inventory module is not enabled');

      const siteLinks = await prisma.integrationSiteLink.findMany({ where: { integrationId: client.id, tenantLinkId: tenant.id } });
      const reach = new Map((await accessibleSites(user, orgId)).map((s) => [s.siteId, s.role]));
      const suspended = await suspendedSiteIds(client.id, siteLinks.map((l) => l.siteId));
      allowedSiteLinks = siteLinks.filter((l) => !suspended.has(l.siteId) && reach.has(l.siteId) && inventoryPermissionsForRole(reach.get(l.siteId)!).has('inventory.read'));
      canCostAt = (siteId) => inventoryPermissionsForRole(reach.get(siteId)!).has('inventory.cost.read');
    }
  return { orgId, allowedSiteLinks, canCostAt };
}

router.get(
  '/movements',
  guard,
  requireServiceScope('stock.read'),
  h(async (req, res) => {
    const client = req.integration!;
    const { allowedSiteLinks, canCostAt } = await resolveFeedScope(req);
    const allowed = allowedSiteLinks;
    const extBySite = new Map(allowed.map((l) => [l.siteId, l.externalSiteId]));

    const limit = Math.min(Math.max(Number(queryString(req.query.limit) ?? 100) || 100, 1), 500);
    const cursorRaw = queryString(req.query.cursor);
    const decoded = cursorRaw ? decodeCursor(cursorRaw) : null;
    if (cursorRaw && !decoded) throw new HttpError(400, 'INVALID_CURSOR', 'Invalid cursor');
    // Resume with an overlap window: createdAt is the inserting transaction's
    // start time, so a long transaction can commit rows "behind" a cursor the
    // consumer already passed. Re-reading the window is safe (consumers upsert
    // by movement id).
    const overlapSeconds = Math.min(Math.max(Number(queryString(req.query.overlapSeconds) ?? 0) || 0, 0), 3600);
    const cursor = decoded && overlapSeconds > 0
      ? { createdAt: new Date(decoded.createdAt.getTime() - overlapSeconds * 1000), id: '' }
      : decoded;
    const rows = await prisma.inventoryTransaction.findMany({
      where: {
        siteId: { in: allowed.map((l) => l.siteId) },
        ...(cursor ? { OR: [{ createdAt: { gt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { gt: cursor.id } }] } : {}),
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    const ownSource = integrationSource(client);
    const identities = await prisma.externalIdentity.findMany({ where: { integrationId: client.id, userId: { in: [...new Set(page.map((r) => r.performedById))] } } });
    const subjByUser = new Map(identities.map((i) => [i.userId, i.externalSubject]));
    const out: MovementFeedResponse = {
      movements: page.map((t) => {
        const canCost = canCostAt(t.siteId);
        // M3: a row written by ANOTHER integration (externalSource set and not ours) mirrors that product's external context into
        // referenceType/referenceId/reason; none of it may reach this caller. Native rows (no externalSource) keep theirs.
        const foreign = t.externalSource != null && t.externalSource !== ownSource;
        return {
          movementId: t.id,
          itemId: t.itemId,
          type: t.type as 'in' | 'out' | 'adjustment',
          quantity: t.quantity,
          unitCost: canCost ? t.unitCost : null,
          shortage: (t.notes ?? '').includes('[SHORTAGE'),
          createdAt: t.createdAt.toISOString(),
          siteId: t.siteId,
          externalSiteId: extBySite.get(t.siteId) ?? null,
          batchId: t.batchId,
          locationId: t.locationId,
          reason: foreign ? null : t.reason,
          referenceType: foreign ? null : t.referenceType,
          referenceId: foreign ? null : t.referenceId,
          // Another integration's (or native) external context / actor identity is never exposed through this feed.
          external: t.externalSource && t.externalSource === ownSource
            ? { source: t.externalSource, refType: t.externalRefType ?? undefined, refId: t.externalRefId ?? undefined, groupRef: t.externalGroupRef ?? undefined, serviceRef: t.externalServiceRef ?? undefined }
            : null,
          // A service-written row reports the originating human's opaque reference (act); human rows their external subject.
          performedByExternalSubject: t.externalSource === ownSource ? (t.externalActorRef ?? subjByUser.get(t.performedById) ?? null) : null,
          // v1.2 additive (feed actor / notes / unit). The human who acted, as THIS integration's subject, for every row that is not
          // another integration's: own-source service rows -> the `act` reference, otherwise the performer's external identity of this
          // integration (a native NoraStock user without one -> null). Another integration's row reveals neither actor nor notes.
          actorExternalSubject: foreign ? null : (t.externalSource === ownSource ? t.externalActorRef : null) ?? subjByUser.get(t.performedById) ?? null,
          notes: foreign ? null : t.notes,
          unitId: t.unitId,
          quantityInBaseUnit: t.quantityInBaseUnit,
        };
      }),
      nextCursor: rows.length > limit && page.length > 0 ? encodeCursor(page[page.length - 1]!.createdAt, page[page.length - 1]!.id) : null,
      hasMore: rows.length > limit,
      lastCursor: page.length > 0 ? encodeCursor(page[page.length - 1]!.createdAt, page[page.length - 1]!.id) : (cursorRaw ?? null),
    };
    res.json(out);
  }),
);

// GET /batches?ids=a,b,c (max 200) — lot/serial/expiry for batches referenced by the movement feed. Same site scope as the feed;
// ids outside the session's linked sites are silently absent (no existence oracle). Cost only with stock.cost.read / inventory.cost.read.
router.get(
  '/batches',
  guard,
  requireServiceScope('stock.read'),
  h(async (req, res) => {
    const { allowedSiteLinks, canCostAt } = await resolveFeedScope(req);
    const raw = (queryString(req.query.ids) ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    if (raw.length === 0) throw new HttpError(400, 'IDS_REQUIRED', 'ids is required');
    if (raw.length > BATCH_LOOKUP_MAX_IDS) throw new HttpError(400, 'TOO_MANY_IDS', `at most ${BATCH_LOOKUP_MAX_IDS} ids per request`);
    if (raw.some((x) => x.length > 100)) throw new HttpError(400, 'INVALID_IDS', 'invalid id');
    const ids = [...new Set(raw)];
    const extBySite = new Map(allowedSiteLinks.map((l) => [l.siteId, l.externalSiteId]));
    const rows = await prisma.inventoryBatch.findMany({
      where: { id: { in: ids }, siteId: { in: allowedSiteLinks.map((l) => l.siteId) } },
      include: { item: { select: { gtin: true } } },
      orderBy: { id: 'asc' },
    });
    const out: BatchLookupResponse = {
      batches: rows.map((b) => ({
        id: b.id,
        itemId: b.itemId,
        siteId: b.siteId,
        externalSiteId: extBySite.get(b.siteId) ?? null,
        lotNo: b.lotNo,
        serialNo: b.serialNo,
        expiryDate: b.expiryDate ? b.expiryDate.toISOString() : null,
        manufactureDate: b.manufactureDate ? b.manufactureDate.toISOString() : null,
        status: b.status,
        manufacturerBarcode: b.manufacturerBarcode,
        itemGtin: b.item.gtin,
        unitCost: canCostAt(b.siteId) ? b.unitCost : null,
        createdAt: b.createdAt.toISOString(),
        updatedAt: b.updatedAt.toISOString(),
      })),
    };
    res.json(out);
  }),
);

// GET /procurement?siteRef=&entity=suppliers|locations|purchaseInvoices|units|countSessions|custodyRecords&cursor=&limit=1..200&overlapSeconds=0..300 (contract v1.3.0).
// Same guard, service scope (stock.read) and organization/site scope as /movements (resolveFeedScope); the feed is per site:
// siteRef must be one of the caller's readable linked sites, otherwise 403 SITE_NOT_LINKED (unlinked / foreign / not asserted /
// not accessible all answer the same). Money fields only with the cost permission at that site (as the movement feed's unitCost).
router.get(
  '/procurement',
  guard,
  requireServiceScope('stock.read'),
  h(async (req, res) => {
    const { allowedSiteLinks, canCostAt } = await resolveFeedScope(req);
    const q = ProcurementFeedQuery.parse(req.query);
    const decoded = q.cursor ? decodeProcurementCursor(q.cursor) : null;
    if (q.cursor && !decoded) throw new HttpError(400, 'INVALID_CURSOR', 'Invalid cursor');
    if (!q.siteRef) throw new HttpError(400, 'SITE_SELECTION_REQUIRED', 'Specify siteRef');
    const link = allowedSiteLinks.find((l) => l.externalSiteId === q.siteRef);
    if (!link) throw forbidden('SITE_NOT_LINKED', 'Site is not linked to this integration');
    // Overlap window: the lower bound moves back by overlapSeconds and becomes inclusive of that instant (id '').
    const lowerBound = decoded && q.overlapSeconds > 0 ? { t: new Date(decoded.t.getTime() - q.overlapSeconds * 1000), i: '' } : decoded;
    const page = await readProcurementPage({ siteId: link.siteId, entity: q.entity, lowerBound, limit: q.limit, canCost: canCostAt(link.siteId) });
    const out: ProcurementFeedResponse = {
      entity: q.entity,
      rows: page.rows,
      nextCursor: page.lastCursor ?? q.cursor ?? null,
      hasMore: page.hasMore,
    };
    res.json(out);
  }),
);

// Contract-shaped errors: `{ error, code, ...extra }` (e.g. `shortages`, `items`).
router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (err instanceof StockError) {
    res.status(err.status).json({ error: err.message, code: err.code, ...err.body });
    return;
  }
  next(err);
});

export default router;
