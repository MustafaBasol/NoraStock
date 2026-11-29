/**
 * Custody-only test app: same relative mount order as src/routes/index.ts for the four routers this workstream owns
 * (batches → recall → custody → locations) behind `authenticate`, with the real error handler. Independent of other
 * workstreams' route files.
 */
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { errorHandler } from '../../../src/http/errors.js';
import { authenticate } from '../../../src/auth/authenticate.js';
import inventoryBatchesRoutes from '../../../src/routes/inventoryBatches.js';
import inventoryRecallRoutes from '../../../src/routes/inventoryRecall.js';
import inventoryCustodyRoutes from '../../../src/routes/inventoryCustody.js';
import inventoryLocationsRoutes from '../../../src/routes/inventoryLocations.js';
import type { AuthRequest } from '../../../src/auth/types.js';

let app: express.Express | null = null;

export function custodyApp(): express.Express {
  if (app) return app;
  const a = express();
  a.set('trust proxy', 1);
  a.use(express.json({ limit: '2mb' }));
  a.use(cookieParser());
  a.use((req: AuthRequest, _res, next) => {
    req.requestId = 'test';
    next();
  });
  const v1 = express.Router();
  v1.use(authenticate);
  v1.use(inventoryBatchesRoutes);
  v1.use(inventoryRecallRoutes);
  v1.use(inventoryCustodyRoutes);
  v1.use(inventoryLocationsRoutes);
  a.use('/api/v1', v1);
  a.use(errorHandler);
  app = a;
  return a;
}

export function api(token?: string) {
  const r = request(custodyApp());
  const wrap = (m: 'get' | 'post' | 'put' | 'patch' | 'delete') => (url: string) => {
    const t = r[m](`/api/v1${url}`);
    return token ? t.set('Authorization', `Bearer ${token}`) : t;
  };
  return { get: wrap('get'), post: wrap('post'), put: wrap('put'), patch: wrap('patch'), delete: wrap('delete') };
}
