import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { logger } from '../logger.js';

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message?: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message ?? code);
  }
}

export const badRequest = (code: string, message?: string, details?: Record<string, unknown>) =>
  new HttpError(400, code, message, details);
export const unauthorized = (code = 'UNAUTHORIZED', message = 'Authentication required') => new HttpError(401, code, message);
export const forbidden = (code = 'FORBIDDEN', message = 'Forbidden', details?: Record<string, unknown>) =>
  new HttpError(403, code, message, details);
export const notFound = (code = 'NOT_FOUND', message = 'Not found') => new HttpError(404, code, message);
export const conflict = (code: string, message?: string, details?: Record<string, unknown>) =>
  new HttpError(409, code, message, details);

type StatusError = Error & { statusCode?: number; status?: number; code?: string; details?: unknown };

/**
 * Route TEMPLATE for logs/metrics (`/api/v1/invitations/:token/accept`), never the concrete path: invitation / reset / launch tokens
 * travel in URL paths and must not reach the logs. Unmatched requests log the constant `unmatched`.
 */
export function routeTemplateOf(req: Pick<Request, 'baseUrl' | 'route'>): string {
  const p = (req.route as { path?: unknown } | undefined)?.path;
  return typeof p === 'string' ? `${req.baseUrl ?? ''}${p}` : 'unmatched';
}

/** Express error handler. Response shape: { error, code, details? } (NoraMedi-compatible). */
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  if (res.headersSent) return;
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({ error: 'Validation failed', code: 'VALIDATION_ERROR', details: { issues: err.issues } });
    return;
  }
  const e = err as StatusError;
  const status = e?.statusCode ?? e?.status;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    res.status(status).json({ error: e.message, code: e.code ?? 'REQUEST_ERROR', ...(e.details ? { details: e.details } : {}) });
    return;
  }
  // Prisma unique violation → 409 without leaking internals.
  if ((e as { code?: string })?.code === 'P2002') {
    res.status(409).json({ error: 'Duplicate record', code: 'DUPLICATE' });
    return;
  }
  const message = String(e?.message ?? '');
  if (message.includes('NS_CROSS_SITE_REFERENCE') || message.includes('NS_CROSS_TENANT_REFERENCE')) {
    res.status(400).json({ error: 'Referenced record is outside the current site', code: 'CROSS_SITE_REFERENCE' });
    return;
  }
  // Prisma messages embed query arguments (emails, tokens, ids): log name/code only, never the raw message.
  const ctorName = (e as { constructor?: { name?: string } })?.constructor?.name ?? '';
  const isPrisma = String(e?.name).startsWith('PrismaClient') || ctorName.startsWith('PrismaClient') || typeof (e as { clientVersion?: unknown })?.clientVersion === 'string';
  const errInfo = isPrisma
    ? { name: ctorName.startsWith('PrismaClient') ? ctorName : e?.name, code: (e as { code?: string }).code }
    : { name: e?.name, message: e?.message, code: (e as { code?: string })?.code };
  logger.error({ err: errInfo, route: routeTemplateOf(req), method: req.method, requestId: (req as { requestId?: string }).requestId }, 'unhandled error');
  res.status(500).json({ error: 'Internal server error', code: 'INTERNAL_ERROR' });
}
