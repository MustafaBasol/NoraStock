/**
 * Transactional outbox — enqueue INSIDE the business transaction so an event
 * exists iff the change committed. Dispatch (HMAC-signed webhooks, retries,
 * backoff, DEAD after max attempts) is done by the worker (integration/outboxDispatcher.ts).
 * Payloads: opaque ids only, no personal data.
 */
import type { Prisma } from '@prisma/client';
import type { Tx } from '../db.js';
import type { WebhookEventType } from '@norastock/contracts';

export type OutboxInput = {
  organizationId: string;
  siteId?: string | null;
  eventType: WebhookEventType;
  aggregateType: string;
  aggregateId: string;
  payload: Prisma.InputJsonValue;
};

/**
 * Fan-out: one row per ACTIVE integration linked to the organization that has
 * a webhook URL. No linked integration → nothing is enqueued (standalone tenants).
 */
export async function enqueueOutboxEvent(tx: Tx, input: OutboxInput): Promise<number> {
  const links = await tx.integrationTenantLink.findMany({
    where: { organizationId: input.organizationId, status: 'ACTIVE', integration: { status: 'ACTIVE', webhookUrl: { not: null } } },
    select: { integrationId: true },
  });
  for (const link of links) {
    await tx.outboxEvent.create({
      data: {
        organizationId: input.organizationId,
        siteId: input.siteId ?? null,
        integrationId: link.integrationId,
        eventType: input.eventType,
        aggregateType: input.aggregateType,
        aggregateId: input.aggregateId,
        payload: input.payload,
      },
    });
  }
  return links.length;
}
