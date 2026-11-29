import type { IntegrationClient } from '@prisma/client';

/** `source` written to InventoryTransaction.externalSource by / required for this integration. */
export function integrationSource(client: Pick<IntegrationClient, 'kind' | 'id'>): string {
  return client.kind === 'NORAMEDI' ? 'noramedi' : `partner-${client.id.slice(0, 8)}`;
}
