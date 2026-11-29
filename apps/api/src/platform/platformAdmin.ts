/**
 * Platform administration (flag `User.isPlatformAdmin`, interactive sessions
 * only): organizations, subscriptions, manual entitlements, integration
 * clients and their signing keys. Every change is audited as PLATFORM_ADMIN.
 */
import { Router } from 'express';
import { z } from 'zod';
import prisma from '../db.js';
import { config } from '../config.js';
import { requirePlatformAdmin } from '../auth/authenticate.js';
import type { AuthRequest } from '../auth/types.js';
import { auditFromRequest, writeAuditLogInTx, type AuditInput } from '../audit/auditLog.js';
import { PLAN_FEATURES, isFeatureKey } from '../entitlements/plans.js';
import { encryptSecret, randomToken } from '../lib/crypto.js';
import { badRequest, HttpError, notFound } from '../http/errors.js';
import { getParam, parse, queryString } from '../http/validate.js';
import { assertWebhookUrlAllowed } from '../lib/ssrf/egressPolicy.js';
import { revokeIntegrationSessions } from '../integration/linkLifecycle.js';
import { clampLimit, decodeCursor, encodeCursor, validatePublicKeyPem } from './helpers.js';

const router = Router();
router.use('/platform', requirePlatformAdmin);

function adminAudit(req: AuthRequest, input: Pick<AuditInput, 'action' | 'entityType' | 'entityId' | 'organizationId' | 'integrationId' | 'metadata'>): AuditInput {
  return { ...auditFromRequest(req), actorType: 'PLATFORM_ADMIN', ...input };
}

// ── organizations ───────────────────────────────────────────────────────────
router.get('/platform/organizations', async (req: AuthRequest, res) => {
  const search = queryString(req.query.search)?.trim();
  const status = queryString(req.query.status);
  const limit = clampLimit(req.query.limit, 50, 200);
  const cursor = decodeCursor(queryString(req.query.cursor));
  const rows = await prisma.organization.findMany({
    where: {
      ...(search ? { OR: [{ name: { contains: search, mode: 'insensitive' } }, { slug: { contains: search, mode: 'insensitive' } }] } : {}),
      ...(status === 'ACTIVE' || status === 'SUSPENDED' || status === 'CLOSED' ? { status } : {}),
    },
    orderBy: { id: 'asc' },
    ...(cursor?.id ? { cursor: { id: cursor.id }, skip: 1 } : {}),
    take: limit + 1,
    include: { subscription: true, _count: { select: { sites: true, memberships: true, apiKeys: true, items: true } } },
  });
  const page = rows.slice(0, limit);
  res.json({
    items: page.map((o) => ({
      id: o.id,
      name: o.name,
      slug: o.slug,
      status: o.status,
      industry: o.industry,
      createdAt: o.createdAt,
      suspendedAt: o.suspendedAt,
      closedAt: o.closedAt,
      subscription: o.subscription && {
        planCode: o.subscription.planCode,
        status: o.subscription.status,
        trialEndsAt: o.subscription.trialEndsAt,
        currentPeriodEnd: o.subscription.currentPeriodEnd,
      },
      counts: { sites: o._count.sites, members: o._count.memberships, apiKeys: o._count.apiKeys, items: o._count.items },
    })),
    nextCursor: rows.length > limit ? encodeCursor({ id: page[page.length - 1]!.id }) : null,
  });
});

async function orgOrThrow(id: string) {
  const org = await prisma.organization.findUnique({ where: { id } });
  if (!org) throw notFound('ORGANIZATION_NOT_FOUND', 'Organization not found');
  return org;
}

router.patch('/platform/organizations/:id/status', async (req: AuthRequest, res) => {
  const body = parse(z.object({ status: z.enum(['ACTIVE', 'SUSPENDED']), reason: z.string().trim().max(500).optional() }), req.body);
  const org = await orgOrThrow(getParam(req, 'id'));
  if (org.status === 'CLOSED') throw new HttpError(409, 'ORGANIZATION_CLOSED', 'A closed organization cannot be reactivated or suspended');
  const updated = await prisma.$transaction(async (tx) => {
    const o = await tx.organization.update({
      where: { id: org.id },
      data: { status: body.status, suspendedAt: body.status === 'SUSPENDED' ? (org.suspendedAt ?? new Date()) : null },
    });
    await writeAuditLogInTx(tx, adminAudit(req, {
      organizationId: o.id,
      action: body.status === 'SUSPENDED' ? 'platform.organization_suspended' : 'platform.organization_activated',
      entityType: 'Organization',
      entityId: o.id,
      metadata: { from: org.status, to: body.status, ...(body.reason ? { reason: body.reason } : {}) },
    }));
    return o;
  });
  res.json({ id: updated.id, status: updated.status, suspendedAt: updated.suspendedAt });
});

const subscriptionSchema = z.object({
  planCode: z.string().trim().min(1).max(64),
  status: z.enum(['TRIALING', 'ACTIVE', 'PAST_DUE', 'CANCELED']),
  trialEndsAt: z.coerce.date().nullable().optional(),
  currentPeriodEnd: z.coerce.date().nullable().optional(),
});

router.put('/platform/organizations/:id/subscription', async (req: AuthRequest, res) => {
  const body = parse(subscriptionSchema, req.body);
  if (!Object.prototype.hasOwnProperty.call(PLAN_FEATURES, body.planCode)) {
    throw badRequest('UNKNOWN_PLAN', 'Unknown planCode', { known: Object.keys(PLAN_FEATURES) });
  }
  const org = await orgOrThrow(getParam(req, 'id'));
  const sub = await prisma.$transaction(async (tx) => {
    const s = await tx.organizationSubscription.upsert({
      where: { organizationId: org.id },
      create: { organizationId: org.id, planCode: body.planCode, status: body.status, trialEndsAt: body.trialEndsAt ?? null, currentPeriodEnd: body.currentPeriodEnd ?? null },
      update: {
        planCode: body.planCode,
        status: body.status,
        ...(body.trialEndsAt !== undefined ? { trialEndsAt: body.trialEndsAt } : {}),
        ...(body.currentPeriodEnd !== undefined ? { currentPeriodEnd: body.currentPeriodEnd } : {}),
      },
    });
    await writeAuditLogInTx(tx, adminAudit(req, {
      organizationId: org.id,
      action: 'platform.subscription_set',
      entityType: 'OrganizationSubscription',
      entityId: s.id,
      metadata: { planCode: s.planCode, status: s.status },
    }));
    return s;
  });
  res.json(sub);
});

router.put('/platform/organizations/:id/entitlements/:featureKey', async (req: AuthRequest, res) => {
  const featureKey = getParam(req, 'featureKey');
  if (!isFeatureKey(featureKey)) throw badRequest('UNKNOWN_FEATURE', 'Unknown feature key');
  const body = parse(z.object({ enabled: z.boolean(), limitValue: z.number().int().min(0).nullable().optional() }), req.body);
  const org = await orgOrThrow(getParam(req, 'id'));
  const row = await prisma.$transaction(async (tx) => {
    const e = await tx.organizationEntitlement.upsert({
      where: { organizationId_featureKey: { organizationId: org.id, featureKey } },
      create: { organizationId: org.id, featureKey, enabled: body.enabled, limitValue: body.limitValue ?? null, source: 'MANUAL' },
      update: { enabled: body.enabled, ...(body.limitValue !== undefined ? { limitValue: body.limitValue } : {}), source: 'MANUAL' },
    });
    await writeAuditLogInTx(tx, adminAudit(req, {
      organizationId: org.id,
      action: 'platform.entitlement_set',
      entityType: 'OrganizationEntitlement',
      entityId: e.id,
      metadata: { featureKey, enabled: e.enabled, limitValue: e.limitValue },
    }));
    return e;
  });
  res.json(row);
});

// ── integration clients ─────────────────────────────────────────────────────
const clientView = (c: {
  id: string; kind: string; name: string; issuer: string; status: string; webhookUrl: string | null; scopes: string[];
  createdAt: Date; disabledAt: Date | null; keys?: Array<{ kid: string; status: string; createdAt: Date; retiredAt: Date | null }>;
}) => ({
  id: c.id, kind: c.kind, name: c.name, issuer: c.issuer, status: c.status, webhookUrl: c.webhookUrl, scopes: c.scopes,
  createdAt: c.createdAt, disabledAt: c.disabledAt,
  ...(c.keys ? { keys: c.keys.map((k) => ({ kid: k.kid, status: k.status, createdAt: k.createdAt, retiredAt: k.retiredAt })) } : {}),
});

function webhookUrlSchema() {
  // Shape only; scheme / userinfo / port / literal-IP / DNS policy is enforced by assertWebhookUrlAllowed
  // (clear 400 codes) and, authoritatively, again on every delivery.
  return z.string().max(500);
}

router.get('/platform/integrations', async (_req, res) => {
  const items = await prisma.integrationClient.findMany({ orderBy: { createdAt: 'desc' }, include: { keys: { orderBy: { createdAt: 'asc' } } } });
  res.json({ items: items.map(clientView) });
});

const createClientSchema = z.object({
  kind: z.enum(['NORAMEDI', 'PARTNER']),
  name: z.string().trim().min(1).max(120),
  issuer: z.string().trim().min(3).max(200),
  webhookUrl: webhookUrlSchema().optional(),
  scopes: z.array(z.string().trim().min(1).max(64)).max(50).default([]),
});

router.post('/platform/integrations', async (req: AuthRequest, res) => {
  const body = parse(createClientSchema, req.body);
  if (body.webhookUrl) await assertWebhookUrlAllowed(body.webhookUrl);
  const webhookSecret = `whsec_${randomToken(32)}`;
  const client = await prisma.$transaction(async (tx) => {
    const c = await tx.integrationClient.create({
      data: { kind: body.kind, name: body.name, issuer: body.issuer, webhookUrl: body.webhookUrl ?? null, scopes: body.scopes, webhookSecretEnc: encryptSecret(webhookSecret) },
    });
    await writeAuditLogInTx(tx, adminAudit(req, {
      integrationId: c.id,
      action: 'platform.integration_created',
      entityType: 'IntegrationClient',
      entityId: c.id,
      metadata: { kind: c.kind, issuer: c.issuer, scopes: c.scopes },
    }));
    return c;
  });
  // The plaintext webhook secret is shown exactly once.
  res.status(201).json({ ...clientView(client), webhookSecret });
});

const patchClientSchema = z
  .object({
    status: z.enum(['ACTIVE', 'DISABLED']).optional(),
    name: z.string().trim().min(1).max(120).optional(),
    webhookUrl: webhookUrlSchema().nullable().optional(),
    scopes: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' });

async function clientOrThrow(id: string) {
  const c = await prisma.integrationClient.findUnique({ where: { id } });
  if (!c) throw notFound('INTEGRATION_NOT_FOUND', 'Integration client not found');
  return c;
}

router.patch('/platform/integrations/:id', async (req: AuthRequest, res) => {
  const body = parse(patchClientSchema, req.body);
  if (body.webhookUrl) await assertWebhookUrlAllowed(body.webhookUrl);
  const c = await clientOrThrow(getParam(req, 'id'));
  const updated = await prisma.$transaction(async (tx) => {
    const u = await tx.integrationClient.update({
      where: { id: c.id },
      data: {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.webhookUrl !== undefined ? { webhookUrl: body.webhookUrl } : {}),
        ...(body.scopes !== undefined ? { scopes: body.scopes } : {}),
        ...(body.status !== undefined ? { status: body.status, disabledAt: body.status === 'DISABLED' ? new Date() : null } : {}),
      },
    });
    // Disabling an integration kills every FEDERATED and DELEGATED session it issued, immediately.
    const sessionsRevoked = body.status === 'DISABLED' ? await revokeIntegrationSessions(tx, c.id) : 0;
    await writeAuditLogInTx(tx, adminAudit(req, {
      integrationId: c.id,
      action: 'platform.integration_updated',
      entityType: 'IntegrationClient',
      entityId: c.id,
      metadata: { fields: Object.keys(body), ...(body.status ? { status: body.status } : {}), ...(sessionsRevoked ? { sessionsRevoked } : {}) },
    }));
    return u;
  });
  res.json(clientView(updated));
});

// Webhook secret rotation: a NEW secret is generated, stored encrypted, shown exactly once. There is no overlap window
// (the receiver verifies one secret): update the receiver immediately; in-flight deliveries retry with the new secret.
router.post('/platform/integrations/:id/webhook-secret/rotate', async (req: AuthRequest, res) => {
  const c = await clientOrThrow(getParam(req, 'id'));
  const webhookSecret = `whsec_${randomToken(32)}`;
  await prisma.$transaction(async (tx) => {
    await tx.integrationClient.update({ where: { id: c.id }, data: { webhookSecretEnc: encryptSecret(webhookSecret) } });
    await writeAuditLogInTx(tx, adminAudit(req, {
      integrationId: c.id,
      action: 'platform.integration_webhook_secret_rotated',
      entityType: 'IntegrationClient',
      entityId: c.id,
      metadata: {},
    }));
  });
  res.json({ id: c.id, webhookSecret });
});

router.post('/platform/integrations/:id/keys', async (req: AuthRequest, res) => {
  const body = parse(z.object({ kid: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/), publicKeyPem: z.string().min(50).max(10_000) }), req.body);
  const c = await clientOrThrow(getParam(req, 'id'));
  const check = validatePublicKeyPem(body.publicKeyPem);
  if (!check.ok) throw badRequest('INVALID_PUBLIC_KEY', check.reason);
  const key = await prisma.$transaction(async (tx) => {
    const k = await tx.integrationKey.create({ data: { integrationId: c.id, kid: body.kid, publicKeyPem: check.spkiPem } });
    await writeAuditLogInTx(tx, adminAudit(req, {
      integrationId: c.id,
      action: 'platform.integration_key_added',
      entityType: 'IntegrationKey',
      entityId: k.id,
      metadata: { kid: k.kid, type: check.type },
    }));
    return k;
  });
  res.status(201).json({ kid: key.kid, status: key.status, createdAt: key.createdAt });
});

router.post('/platform/integrations/:id/keys/:kid/retire', async (req: AuthRequest, res) => {
  const c = await clientOrThrow(getParam(req, 'id'));
  const kid = getParam(req, 'kid');
  const key = await prisma.integrationKey.findUnique({ where: { integrationId_kid: { integrationId: c.id, kid } } });
  if (!key) throw notFound('KEY_NOT_FOUND', 'Key not found');
  const retired = await prisma.$transaction(async (tx) => {
    const k = key.status === 'RETIRED' ? key : await tx.integrationKey.update({ where: { id: key.id }, data: { status: 'RETIRED', retiredAt: new Date() } });
    if (key.status !== 'RETIRED') {
      // L8: sessions minted from this key's assertions die with it (also re-checked on every request by `authenticate`).
      const revoked = await tx.authSession.updateMany({ where: { integrationId: c.id, assertionKid: kid, revokedAt: null }, data: { revokedAt: new Date() } });
      await writeAuditLogInTx(tx, adminAudit(req, { integrationId: c.id, action: 'platform.integration_key_retired', entityType: 'IntegrationKey', entityId: key.id, metadata: { kid, sessionsRevoked: revoked.count } }));
    }
    return k;
  });
  res.json({ kid: retired.kid, status: retired.status, retiredAt: retired.retiredAt });
});

export default router;
