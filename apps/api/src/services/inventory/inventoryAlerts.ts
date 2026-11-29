// Ported from NoraMedi server/src/services/inventoryAlerts.ts @35fe2b53 — upsert-by-externalId clinic notification replaced by notifySiteRoles(inventory.low_stock) + outbox 'stock.low'.
import prisma, { type Tx } from '../../db.js';
import { notifySiteRoles } from '../notifications.js';
import { enqueueOutboxEvent } from '../../integration/outbox.js';
import { logger } from '../../logger.js';

type PrismaLike = { inventoryItem: Tx['inventoryItem'] };

/** Roles notified when an item crosses its low-stock threshold (stock managers). */
export const LOW_STOCK_NOTIFY_ROLES = ['OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'WAREHOUSE_MANAGER'] as const;

type LowStockItem = { id: string; organizationId: string; name: string; unit: string; currentStock: number; minimumStock: number };

function isLow(item: LowStockItem | null): item is LowStockItem {
  return !!item && item.minimumStock > 0 && item.currentStock <= item.minimumStock;
}

/**
 * Enqueue the `stock.low` outbox event (ids only) INSIDE the business
 * transaction when the item is at/below a positive `minimumStock`. Does not
 * swallow errors: the outbox row must commit iff the movement did.
 */
export async function enqueueLowStockEvent(tx: Tx, siteId: string, itemId: string): Promise<boolean> {
  const item = await tx.inventoryItem.findFirst({ where: { id: itemId, siteId } });
  if (!isLow(item)) return false;
  await enqueueOutboxEvent(tx, {
    organizationId: item.organizationId,
    siteId,
    eventType: 'stock.low',
    aggregateType: 'inventory_item',
    aggregateId: item.id,
    payload: { itemId: item.id, currentStock: item.currentStock, minimumStock: item.minimumStock },
  });
  return true;
}

/**
 * In-app low-stock notification to the site's stock managers
 * (`inventory.low_stock`). Meant to run AFTER the movement committed
 * (a failing statement would poison an open Postgres transaction), and is
 * deliberately silent: a notification is not worth failing a movement over.
 */
export async function notifyLowStock(siteId: string, itemId: string, client?: Tx | PrismaLike): Promise<void> {
  try {
    const db = (client ?? prisma) as Tx;
    const item = await db.inventoryItem.findFirst({ where: { id: itemId, siteId } });
    if (!isLow(item)) return;
    await notifySiteRoles(
      {
        organizationId: item.organizationId,
        siteId,
        roles: LOW_STOCK_NOTIFY_ROLES,
        type: 'inventory.low_stock',
        title: `Dusuk stok: ${item.name}`,
        body: `Mevcut: ${item.currentStock} ${item.unit} (Min: ${item.minimumStock})`,
        data: { itemId: item.id, currentStock: item.currentStock, minimumStock: item.minimumStock },
      },
      db,
    );
  } catch (err) {
    logger.warn({ err: (err as Error).message }, '[inventoryAlerts] low-stock notification failed');
  }
}

/**
 * Convenience for callers that are NOT in a transaction (or accept same-client
 * semantics): notification + outbox event. Silent on failure, like NoraMedi's
 * checkAndNotifyLowStock.
 */
export async function checkAndNotifyLowStock(siteId: string, itemId: string, client?: Tx | PrismaLike): Promise<void> {
  try {
    const db = (client ?? prisma) as Tx;
    await enqueueLowStockEvent(db, siteId, itemId);
    await notifyLowStock(siteId, itemId, db);
  } catch (err) {
    logger.warn({ err: (err as Error).message }, '[inventoryAlerts] low-stock check failed');
  }
}
