/**
 * Outbox dispatcher (at-least-once, HMAC-signed webhooks).
 *
 * Claiming: `SELECT … FOR UPDATE SKIP LOCKED` inside a short transaction that
 * also LEASES the rows (nextAttemptAt = now + lease), so several workers never
 * deliver the same row concurrently and a crashed worker's rows become due
 * again when the lease lapses. Delivery happens outside the transaction.
 * Backoff: exponential with jitter; DEAD after MAX_ATTEMPTS failures.
 */
import type { WebhookEnvelope, WebhookEventType } from '@norastock/contracts';
import { INTEGRATION_CONTRACT_VERSION, WEBHOOK_EVENT_ID_HEADER, WEBHOOK_SIGNATURE_HEADER } from '@norastock/contracts';
import { signWebhook } from '@norastock/contracts/webhook-signature';
import prisma from '../db.js';
import { decryptSecret } from '../lib/crypto.js';
import { logger } from '../logger.js';

export const OUTBOX_MAX_ATTEMPTS = 12;
export const OUTBOX_DELIVERY_TIMEOUT_MS = 10_000;
export const OUTBOX_LEASE_MS = 60_000;
const BACKOFF_BASE_MS = 5_000;
const BACKOFF_CAP_MS = 6 * 3_600_000;

/** Delay before retry number `attempts` (1-based count of failures so far). jitter ∈ [0,1). */
export function computeBackoffMs(attempts: number, random: () => number = Math.random): number {
  const exp = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));
  return Math.round(exp * (0.8 + 0.4 * random()));
}

export type DispatchResult = { claimed: number; delivered: number; retried: number; dead: number };

type Fetch = typeof fetch;

async function claim(limit: number, now: Date) {
  return prisma.$transaction(async (tx) => {
    const ids = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "OutboxEvent"
      WHERE status = 'PENDING' AND "nextAttemptAt" <= ${now}
      ORDER BY "createdAt" ASC, id ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED`;
    if (ids.length === 0) return [];
    await tx.outboxEvent.updateMany({ where: { id: { in: ids.map((r) => r.id) } }, data: { nextAttemptAt: new Date(now.getTime() + OUTBOX_LEASE_MS) } });
    return tx.outboxEvent.findMany({ where: { id: { in: ids.map((r) => r.id) } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  });
}

type Row = Awaited<ReturnType<typeof claim>>[number];

async function deliver(row: Row, fetchImpl: Fetch): Promise<{ ok: true } | { ok: false; error: string; permanent?: boolean }> {
  if (!row.integrationId) return { ok: false, error: 'no_integration', permanent: true };
  const client = await prisma.integrationClient.findUnique({ where: { id: row.integrationId } });
  if (!client || client.status !== 'ACTIVE' || !client.webhookUrl || !client.webhookSecretEnc) {
    return { ok: false, error: 'integration_not_deliverable', permanent: true };
  }
  const tenant = await prisma.integrationTenantLink.findUnique({
    where: { integrationId_organizationId: { integrationId: client.id, organizationId: row.organizationId } },
  });
  if (!tenant || tenant.status !== 'ACTIVE') return { ok: false, error: 'tenant_link_inactive' };
  const siteLink = row.siteId ? await prisma.integrationSiteLink.findUnique({ where: { integrationId_siteId: { integrationId: client.id, siteId: row.siteId } } }) : null;

  const envelope: WebhookEnvelope = {
    id: row.id,
    type: row.eventType as WebhookEventType,
    occurredAt: row.createdAt.toISOString(),
    contractVersion: INTEGRATION_CONTRACT_VERSION,
    organizationRef: tenant.externalOrganizationId,
    siteRef: siteLink?.externalSiteId ?? null,
    data: (row.payload ?? {}) as Record<string, unknown>,
  };
  const body = JSON.stringify(envelope);
  let secret: string;
  try {
    secret = decryptSecret(client.webhookSecretEnc);
  } catch {
    return { ok: false, error: 'secret_undecryptable', permanent: true };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), OUTBOX_DELIVERY_TIMEOUT_MS);
  try {
    const res = await fetchImpl(client.webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [WEBHOOK_EVENT_ID_HEADER]: row.id, [WEBHOOK_SIGNATURE_HEADER]: signWebhook(secret, body), 'user-agent': 'NoraStock-Webhook/1' },
      body,
      signal: ctrl.signal,
      redirect: 'manual', // a redirect is never followed (SSRF / signature-forwarding hardening)
    });
    if (res.status >= 200 && res.status < 300) return { ok: true };
    return { ok: false, error: `http_${res.status}` };
  } catch (e) {
    return { ok: false, error: (e as Error).name === 'AbortError' ? 'timeout' : `network_${(e as { code?: string }).code ?? 'error'}` };
  } finally {
    clearTimeout(timer);
  }
}

export async function dispatchOutboxBatch(opts: { batchSize?: number; now?: Date; fetchImpl?: Fetch; random?: () => number } = {}): Promise<DispatchResult> {
  const now = opts.now ?? new Date();
  const rows = await claim(opts.batchSize ?? 25, now);
  const result: DispatchResult = { claimed: rows.length, delivered: 0, retried: 0, dead: 0 };
  for (const row of rows) {
    const r = await deliver(row, opts.fetchImpl ?? fetch);
    if (r.ok) {
      await prisma.outboxEvent.update({ where: { id: row.id }, data: { status: 'DISPATCHED', dispatchedAt: new Date(), attempts: row.attempts + 1, lastError: null } });
      result.delivered++;
      continue;
    }
    const attempts = row.attempts + 1;
    if (r.permanent || attempts >= OUTBOX_MAX_ATTEMPTS) {
      await prisma.outboxEvent.update({ where: { id: row.id }, data: { status: 'DEAD', attempts, lastError: r.error.slice(0, 500) } });
      logger.warn({ outboxId: row.id, error: r.error, attempts }, 'outbox event is DEAD');
      result.dead++;
    } else {
      await prisma.outboxEvent.update({
        where: { id: row.id },
        data: { attempts, lastError: r.error.slice(0, 500), nextAttemptAt: new Date(Date.now() + computeBackoffMs(attempts, opts.random)) },
      });
      result.retried++;
    }
  }
  return result;
}
