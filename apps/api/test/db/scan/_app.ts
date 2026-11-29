/**
 * B2-local HTTP harness: mounts ONLY the B2 routers (count, scan, import) behind the real `authenticate`
 * middleware and error handler, at /api/v1 — so these suites do not depend on the other workstreams' routers
 * loading. Mount order/behaviour of the full app is covered by the orchestrator's integration run.
 */
import express from 'express';
import request from 'supertest';
import { authenticate } from '../../../src/auth/authenticate.js';
import { errorHandler } from '../../../src/http/errors.js';
import inventoryScanRoutes from '../../../src/routes/inventoryScan.js';
import inventoryCountRoutes from '../../../src/routes/inventoryCount.js';
import inventoryImportRoutes from '../../../src/routes/inventoryImport.js';

let app: express.Express | null = null;
function b2App() {
  if (app) return app;
  app = express();
  app.use(express.json({ limit: '2mb' }));
  const v1 = express.Router();
  v1.use(authenticate);
  for (const r of [inventoryScanRoutes, inventoryCountRoutes, inventoryImportRoutes]) v1.use(r);
  app.use('/api/v1', v1);
  app.use(errorHandler);
  return app;
}

export function api(token?: string) {
  const a = request(b2App());
  const wrap = (m: 'get' | 'post' | 'put' | 'patch' | 'delete') => (url: string) => {
    const r = a[m](url);
    return token ? r.set('Authorization', `Bearer ${token}`) : r;
  };
  return { get: wrap('get'), post: wrap('post'), put: wrap('put'), patch: wrap('patch'), delete: wrap('delete') };
}
