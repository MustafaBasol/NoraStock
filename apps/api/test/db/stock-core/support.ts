/**
 * Workstream A (stock core) test harness: a minimal app that mounts ONLY the
 * stock-core routers behind the real `authenticate` + error handler, in the
 * production mount order (inventory before inventoryUnits). Keeping it local
 * means these suites do not depend on other workstreams' routers compiling.
 */
import express from 'express';
import request from 'supertest';
import { authenticate } from '../../../src/auth/authenticate.js';
import { errorHandler } from '../../../src/http/errors.js';
import inventoryRoutes from '../../../src/routes/inventory.js';
import inventoryUnitsRoutes from '../../../src/routes/inventoryUnits.js';
import prisma from '../../../src/db.js';

let app: express.Express | null = null;
function stockApp() {
  if (app) return app;
  app = express();
  app.use(express.json());
  const v1 = express.Router();
  v1.use(authenticate);
  v1.use(inventoryRoutes);
  v1.use(inventoryUnitsRoutes);
  app.use('/api/v1', v1);
  app.use(errorHandler);
  return app;
}

export function sapi(token?: string) {
  const a = request(stockApp());
  const wrap = (m: 'get' | 'post' | 'put' | 'patch' | 'delete') => (url: string) => {
    const r = a[m](`/api/v1${url}`);
    return token ? r.set('Authorization', `Bearer ${token}`) : r;
  };
  return { get: wrap('get'), post: wrap('post'), put: wrap('put'), patch: wrap('patch'), delete: wrap('delete') };
}

export async function seedItem(
  organizationId: string,
  siteId: string,
  over: Partial<{
    name: string; category: string; unit: string; currentStock: number; minimumStock: number; maximumStock: number | null;
    unitCost: number | null; isActive: boolean; trackingType: string; supplier: string | null;
    purchaseUnitId: string | null; consumptionUnitId: string | null; conversionFactor: number | null;
  }> = {},
) {
  return prisma.inventoryItem.create({
    data: {
      organizationId,
      siteId,
      name: over.name ?? `Item ${Math.random().toString(36).slice(2, 8)}`,
      category: over.category ?? 'consumable',
      unit: over.unit ?? 'ml',
      currentStock: over.currentStock ?? 0,
      minimumStock: over.minimumStock ?? 0,
      maximumStock: over.maximumStock ?? null,
      unitCost: over.unitCost === undefined ? 5 : over.unitCost,
      isActive: over.isActive ?? true,
      trackingType: over.trackingType ?? 'QUANTITY',
      supplier: over.supplier ?? null,
      purchaseUnitId: over.purchaseUnitId ?? null,
      consumptionUnitId: over.consumptionUnitId ?? null,
      conversionFactor: over.conversionFactor ?? null,
    },
  });
}

export async function seedUnit(siteId: string, name: string, abbreviation: string, allowsFractionalQuantity = true) {
  return prisma.inventoryUnit.create({ data: { siteId, name, abbreviation, allowsFractionalQuantity } });
}

export const ALL_ROLES = [
  'OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF',
  'PRACTITIONER', 'ASSISTANT', 'FRONT_DESK', 'FINANCE', 'VIEWER',
] as const;
