import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { isRecoveryPending } from './state.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Requests that stay available while a restore is unverified: signing in / out / refreshing a session, and the assertion token exchange
 * (an integrated product must still obtain read access; the tokens it gets are read-only through this very gate).
 */
const ALLOWED_WRITE_PATHS = new Set(['/api/v1/auth/login', '/api/v1/auth/logout', '/api/v1/auth/refresh', '/api/integration/v1/token']);

/**
 * While the boot ledger says PENDING_VERIFICATION (or is unreadable, fail closed) every mutating request is refused with
 * 423 RECOVERY_VERIFICATION_REQUIRED - session, API key, DELEGATED and SERVICE callers alike, and the unauthenticated mutating endpoints too.
 * Reads, health/readiness/metrics and the allow-listed sign-in paths stay open (same semantics as an organization SUSPENDED: reads 200, writes 423).
 * Mode `off` (every non-production environment by default): no-op.
 */
export const recoveryWriteGate: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
  if (SAFE_METHODS.has(req.method) || ALLOWED_WRITE_PATHS.has(req.path)) return next();
  if (!isRecoveryPending()) return next();
  res.status(423).json({ error: 'The system was restored and is awaiting verification (read-only)', code: 'RECOVERY_VERIFICATION_REQUIRED' });
};
