/**
 * /api/integration/v1 — the machine API of integrated products.
 *  - provision / events: `Authorization: Assertion <provision jwt>` (system actor)
 *  - token / launch:      body carries a user assertion
 *  - everything else:     Bearer access token of a DELEGATED (token-exchange) session of THIS integration
 *    (native/password sessions and API keys are refused).
 * Tenant/site scope is always re-derived from IntegrationTenantLink/SiteLink +
 * Membership/SiteAccess; ids from the body/query are selectors only.
 */
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import type { IntegrationClient } from '@prisma/client';
import {
  CommitRequest,
  ConsumeRequest,
  InboundEventRequest,
  LaunchRequest,
  ProvisionRequest,
  ReleaseRequest,
  ReserveRequest,
  ReversalRequest,
  SubjectErasedPayload,
  TokenExchangeRequest,
  type ItemLookupResponse,
  type MovementFeedResponse,
  type TokenExchangeResponse,
} from '@norastock/contracts';
import prisma from '../db.js';
import { authenticate } from '../auth/authenticate.js';
import { issueSession } from '../auth/sessions.js';
import type { AuthRequest } from '../auth/types.js';
import { forbidden, HttpError } from '../http/errors.js';
import { getParam, queryString } from '../http/validate.js';
import { writeAuditLog } from '../audit/auditLog.js';
import { checkInventoryAccessForSite } from '../middleware/inventoryAuth.js';
import { accessibleSites, requestedOrganizationId, SITE_HEADER } from '../tenancy/context.js';
import { hasFeature } from '../entitlements/entitlements.js';
import { inventoryPermissionsForRole } from '../permissions/inventoryPermissions.js';
import { sha256 } from '../lib/crypto.js';
import { assertionFromHeader, AssertionError, verifyProvisionAssertion } from './assertions.js';
import { authenticateAssertion } from './federation.js';
import { createLaunchCode } from './launch.js';
import { provisionTenant } from './provisioning.js';
import { hashSubjectRef, recordSubjectErasure } from './subjectErasure.js';
import { StockError } from '../services/consumption/common.js';
import { consumeStock } from '../services/consumption/consume.js';
import { commitReservation, releaseReservation, reserveStock } from '../services/consumption/reservations.js';
import { reverseMovement } from '../services/consumption/reversal.js';

const router = Router();

type IntReq = AuthRequest & { integration?: IntegrationClient };

const h =
  (fn: (req: IntReq, res: Response) => Promise<void>): RequestHandler =>
  (req, res, next) => {
    fn(req as IntReq, res).catch(next);
  };

/** `source` written to InventoryTransaction.externalSource by / required for this integration. */
export function integrationSource(client: Pick<IntegrationClient, 'kind' | 'id'>): string {
  return client.kind === 'NORAMEDI' ? 'noramedi' : `partner-${client.id.slice(0, 8)}`;
}

async function auditRejected(req: Request, err: unknown, action: string) {
  if (err instanceof AssertionError) {
    await writeAuditLog({ actorType: 'INTEGRATION', action: `${action}.rejected`, metadata: { reason: err.reason }, ip: req.ip ?? null, requestId: (req as AuthRequest).requestId ?? null });
  }
}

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

// ── User-bound: token exchange & launch ─────────────────────────────────────
router.post(
  '/token',
  h(async (req, res) => {
    const { assertion } = TokenExchangeRequest.parse(req.body);
    let r;
    try {
      r = await authenticateAssertion(assertion, 'integration.token.exchange');
    } catch (e) {
      await auditRejected(req, e, 'integration.token');
      throw e;
    }
    const ua = req.headers['user-agent'];
    const session = await issueSession(r.userId, { kind: 'DELEGATED', integrationId: r.client.id, ip: req.ip ?? null, userAgent: typeof ua === 'string' ? ua : null });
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
/** authenticate → federated session of an ACTIVE integration. */
const guard: RequestHandler[] = [
  authenticate as RequestHandler,
  (req, _res, next) => {
    const r = req as IntReq;
    const u = r.user;
    // Only DELEGATED sessions (server-side token exchange) — a browser launch
    // session (FEDERATED) must never reach clinical consumption endpoints
    // directly: clinical authorization lives in the integrated product.
    if (!u || u.kind !== 'session' || !u.delegated || !u.integrationId) return next(forbidden('INTEGRATION_SESSION_REQUIRED', 'Only delegated integration sessions (token exchange) may call this endpoint'));
    prisma.integrationClient
      .findUnique({ where: { id: u.integrationId } })
      .then((client) => {
        if (!client || client.status !== 'ACTIVE') return next(forbidden('INTEGRATION_DISABLED', 'Integration is disabled'));
        r.integration = client;
        next();
      })
      .catch(next);
  },
];

type SiteScope = { organizationId: string; siteId: string; role: import('../permissions/roles.js').StockRole; permissions: ReadonlySet<import('../permissions/inventoryPermissions.js').InventoryPermission> };

/**
 * Resolve the site a bearer call acts on: body/query `siteRef` (external id) → `x-site-id` → the caller's single
 * accessible linked site. The site MUST be linked to THIS integration, its tenant link ACTIVE, and the user must
 * hold inventory.read there (membership/SiteAccess + `inventory` feature).
 */
async function resolveSite(req: IntReq, siteRef: string | undefined, required: Array<'inventory.read' | 'inventory.cost.read'> = ['inventory.read']): Promise<SiteScope> {
  const client = req.integration!;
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
  const check = await checkInventoryAccessForSite(req, link.siteId, required.length ? required : ['inventory.read']);
  if (!check.ok) throw new StockError(check.status, String(check.body.code ?? 'FORBIDDEN'), String(check.body.error ?? 'Forbidden'), check.body);
  return { organizationId: check.ctx.organizationId, siteId: check.ctx.siteId, role: check.ctx.role, permissions: check.ctx.permissions };
}

function actorOf(req: IntReq) {
  return { userId: req.user!.id, actorType: 'INTEGRATION' as const, integrationId: req.integration!.id };
}

/** `external.source` must be this integration's own source key (spoofing another source would defeat reversal scoping). */
function assertOwnSource(client: IntegrationClient, source: string) {
  if (source !== integrationSource(client)) throw new StockError(400, 'EXTERNAL_SOURCE_MISMATCH', `external.source must be '${integrationSource(client)}'`, {});
}

router.post(
  '/consume',
  guard,
  h(async (req, res) => {
    const body = ConsumeRequest.parse(req.body);
    assertOwnSource(req.integration!, body.external.source);
    const scope = await resolveSite(req, body.siteRef);
    res.json(
      await consumeStock({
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
      }),
    );
  }),
);

router.post(
  '/reservations',
  guard,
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
  h(async (req, res) => {
    const body = CommitRequest.parse(req.body);
    const scope = await resolveSite(req, queryString(req.query.siteRef) ?? (typeof req.body?.siteRef === 'string' ? req.body.siteRef : undefined));
    res.json(
      await commitReservation({ organizationId: scope.organizationId, siteId: scope.siteId, groupId: getParam(req, 'groupId'), requiredSource: integrationSource(req.integration!), actor: actorOf(req), idempotencyKey: body.idempotencyKey }),
    );
  }),
);

router.post(
  '/reservations/:groupId/release',
  guard,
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
        trackingType: i.trackingType as ItemLookupResponse['items'][number]['trackingType'],
        unit: i.unit,
        currentStock: i.currentStock,
        availableStock: i.currentStock - (rmap.get(i.id) ?? 0),
        unitCost: canCost ? i.unitCost : null,
        gtin: i.gtin,
        isActive: i.isActive,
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

router.get(
  '/movements',
  guard,
  h(async (req, res) => {
    const client = req.integration!;
    const user = req.user!;
    // Organization: explicit selector (verified below) or the caller's single linked organization.
    let orgId = requestedOrganizationId(req);
    if (!orgId) {
      const ms = await prisma.membership.findMany({ where: { userId: user.id, status: 'ACTIVE', organization: { tenantLinks: { some: { integrationId: client.id, status: 'ACTIVE' } } } }, select: { organizationId: true } });
      if (ms.length !== 1) throw new HttpError(400, 'ORGANIZATION_SELECTION_REQUIRED', 'Select an organization (x-organization-id)');
      orgId = ms[0]!.organizationId;
    }
    const tenant = await prisma.integrationTenantLink.findUnique({ where: { integrationId_organizationId: { integrationId: client.id, organizationId: orgId } } });
    if (!tenant) throw forbidden('TENANT_NOT_LINKED', 'Organization is not linked to this integration');
    if (tenant.status !== 'ACTIVE') throw forbidden('TENANT_SUSPENDED', 'The integration link for this organization is suspended');
    const orgRow = await prisma.organization.findUnique({ where: { id: orgId }, select: { status: true } });
    if (!orgRow || orgRow.status === 'CLOSED') throw forbidden('ORGANIZATION_CLOSED', 'Organization is closed');
    if (!(await hasFeature(orgId, 'inventory'))) throw forbidden('MODULE_NOT_ENTITLED', 'inventory module is not enabled');

    const siteLinks = await prisma.integrationSiteLink.findMany({ where: { integrationId: client.id, tenantLinkId: tenant.id } });
    const reach = new Map((await accessibleSites(user, orgId)).map((s) => [s.siteId, s.role]));
    const allowed = siteLinks.filter((l) => reach.has(l.siteId) && inventoryPermissionsForRole(reach.get(l.siteId)!).has('inventory.read'));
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
        const canCost = inventoryPermissionsForRole(reach.get(t.siteId)!).has('inventory.cost.read');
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
          reason: t.reason,
          referenceType: t.referenceType,
          referenceId: t.referenceId,
          // Another integration's (or native) external context / actor identity is never exposed through this feed.
          external: t.externalSource && t.externalSource === ownSource
            ? { source: t.externalSource, refType: t.externalRefType ?? undefined, refId: t.externalRefId ?? undefined, groupRef: t.externalGroupRef ?? undefined, serviceRef: t.externalServiceRef ?? undefined }
            : null,
          performedByExternalSubject: t.externalSource === ownSource ? (subjByUser.get(t.performedById) ?? null) : null,
        };
      }),
      nextCursor: rows.length > limit && page.length > 0 ? encodeCursor(page[page.length - 1]!.createdAt, page[page.length - 1]!.id) : null,
      hasMore: rows.length > limit,
      lastCursor: page.length > 0 ? encodeCursor(page[page.length - 1]!.createdAt, page[page.length - 1]!.id) : (cursorRaw ?? null),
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
