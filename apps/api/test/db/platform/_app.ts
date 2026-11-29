/**
 * Platform-only test app: same mount order as src/app.ts (public routers →
 * authenticate → protected routers) but WITHOUT the inventory routers, so
 * platform suites do not depend on other workstreams' files. A probe route
 * guarded by `requireInventoryPermission` stands in for inventory endpoints.
 */
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { errorHandler } from '../../../src/http/errors.js';
import { authenticate } from '../../../src/auth/authenticate.js';
import { requireInventoryPermission, inventoryContext } from '../../../src/middleware/inventoryAuth.js';
import authRoutes from '../../../src/platform/auth.js';
import invitationsRoutes from '../../../src/platform/invitations.js';
import organizationsRoutes from '../../../src/platform/organizations.js';
import membersRoutes from '../../../src/platform/members.js';
import sitesRoutes from '../../../src/platform/sites.js';
import apiKeysRoutes from '../../../src/platform/apiKeys.js';
import notificationsRoutes from '../../../src/platform/notifications.js';
import platformAdminRoutes from '../../../src/platform/platformAdmin.js';
import dataExportRoutes from '../../../src/platform/dataExport.js';
import type { AuthRequest } from '../../../src/auth/types.js';

let app: express.Express | null = null;

export function platformApp(): express.Express {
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
  v1.use(authRoutes);
  v1.use(invitationsRoutes);
  v1.use(authenticate);
  v1.use(organizationsRoutes);
  v1.use(membersRoutes);
  v1.use(sitesRoutes);
  v1.use(apiKeysRoutes);
  v1.use(notificationsRoutes);
  v1.use(platformAdminRoutes);
  v1.use(dataExportRoutes);
  v1.get('/inventory-probe', requireInventoryPermission('inventory.read'), (req, res) => {
    const c = inventoryContext(req as AuthRequest);
    res.json({ siteId: c.siteId, role: c.role, userId: c.userId });
  });
  v1.post('/inventory-probe', requireInventoryPermission('inventory.adjust'), (req, res) => {
    res.json({ ok: true });
  });
  a.use('/api/v1', v1);
  a.use(errorHandler);
  app = a;
  return a;
}

export function api(token?: string) {
  const r = request(platformApp());
  const wrap = (m: 'get' | 'post' | 'put' | 'patch' | 'delete') => (url: string) => {
    const t = r[m](url);
    return token ? t.set('Authorization', `Bearer ${token}`) : t;
  };
  return { get: wrap('get'), post: wrap('post'), put: wrap('put'), patch: wrap('patch'), delete: wrap('delete') };
}
