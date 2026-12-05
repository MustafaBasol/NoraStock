import express, { type NextFunction, type Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import prisma from './db.js';
import { errorHandler, routeTemplateOf } from './http/errors.js';
import { authenticate } from './auth/authenticate.js';
import type { AuthRequest } from './auth/types.js';
import { INVENTORY_ROUTERS_IN_MOUNT_ORDER } from './routes/index.js';
import authRoutes from './platform/auth.js';
import organizationsRoutes from './platform/organizations.js';
import membersRoutes from './platform/members.js';
import sitesRoutes from './platform/sites.js';
import invitationsRoutes from './platform/invitations.js';
import apiKeysRoutes from './platform/apiKeys.js';
import notificationsRoutes from './platform/notifications.js';
import platformAdminRoutes from './platform/platformAdmin.js';
import dataExportRoutes from './platform/dataExport.js';
import integrationRoutes from './integration/integrationRoutes.js';
import integrationLinkCodeRoutes from './integration/linkCodeRoutes.js';
import { logger } from './logger.js';
import { metricsHandler, recordRequest } from './observability/metrics.js';
import { checkReadiness, DEFAULT_MIGRATIONS_DIR, listBundledMigrations } from './observability/readiness.js';
import { recoveryWriteGate } from './recovery/gate.js';
import { recoveryStateLabel } from './recovery/state.js';

export const API_VERSION = 'v1';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.TRUST_PROXY_HOPS);
  app.use(helmet());
  const origins = [config.WEB_ORIGIN, ...config.CORS_EXTRA_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)];
  app.use(cors({ origin: origins, credentials: true }));
  app.use(express.json({ limit: '2mb' }));
  app.use(cookieParser());

  app.use((req: AuthRequest, res: Response, next: NextFunction) => {
    const incoming = req.headers['x-request-id'];
    req.requestId = typeof incoming === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(incoming) ? incoming : randomUUID();
    res.setHeader('x-request-id', req.requestId);
    res.setHeader('x-norastock-api-version', API_VERSION);
    const started = Date.now();
    res.on('finish', () => {
      const ms = Date.now() - started;
      // Route TEMPLATE only (bounded cardinality, no ids in labels).
      const route = routeTemplateOf(req);
      recordRequest(req.method, route, res.statusCode, ms);
      if (config.NODE_ENV === 'test') return;
      logger.info({ requestId: req.requestId, method: req.method, route, status: res.statusCode, ms }, 'request');
    });
    next();
  });

  // Restore fence: while a restored database awaits verification every mutating request answers 423 (see recovery/gate.ts).
  app.use(recoveryWriteGate);

  // Liveness: the process is up and serving (no dependencies are touched).
  // Readiness: database reachable AND every migration bundled in this image is applied (no leaks of names/URLs).
  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok', version: config.BUILD_VERSION });
  });
  app.get('/metrics', (req, res) => void metricsHandler(req, res));
  let bundledMigrations: string[] | null = null;
  app.get('/readyz', async (_req, res) => {
    try {
      bundledMigrations ??= listBundledMigrations(DEFAULT_MIGRATIONS_DIR);
      const r = await checkReadiness(prisma, bundledMigrations);
      if (r.ready) return void res.json({ status: 'ready', version: config.BUILD_VERSION, migrations: r.applied, recovery: recoveryStateLabel() });
      res.status(503).json({ status: 'unavailable', reason: r.reason, pendingMigrations: r.pending.length });
    } catch {
      res.status(503).json({ status: 'unavailable', reason: 'readiness_check_failed' });
    }
  });

  const v1 = express.Router();
  // Public (unauthenticated) endpoints are declared inside these routers.
  v1.use(authRoutes);
  v1.use(invitationsRoutes);
  // Integration endpoints authenticate with signed assertions, not sessions.
  app.use('/api/integration/v1', integrationRoutes);

  v1.use(authenticate);
  v1.use(organizationsRoutes);
  v1.use(membersRoutes);
  v1.use(sitesRoutes);
  v1.use(apiKeysRoutes);
  v1.use(notificationsRoutes);
  v1.use(platformAdminRoutes);
  v1.use(dataExportRoutes);
  v1.use(integrationLinkCodeRoutes);
  for (const [, router] of INVENTORY_ROUTERS_IN_MOUNT_ORDER) v1.use(router);

  app.use(`/api/${API_VERSION}`, v1);
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' });
  });
  app.use(errorHandler);
  return app;
}
