import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { AssertionTyp } from '@norastock/contracts';
import { peekAssertionTyp } from '../integration/assertions.js';
import { isRecoveryPending, isRestoreDetected, pendingAckMode } from './state.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Always answered, even with a detected restore: orchestration probes (they expose no data; /readyz reports `recovery`). */
const ALWAYS_OPEN_PATHS = new Set(['/healthz', '/readyz', '/metrics']);

const LOGIN_PATH = '/api/v1/auth/login';
const TOKEN_PATH = '/api/integration/v1/token';
/** Sign-out / refresh of a session stay available while pending (sign-in is separate: refused after a QUARANTINE acknowledgement). */
const SESSION_PATHS = new Set(['/api/v1/auth/logout', '/api/v1/auth/refresh']);

type Body = Record<string, unknown>;
const bodyOf = (req: Request): Body => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Body) : {});
const onlyKeys = (b: Body, allowed: string[], required: string[]) => Object.keys(b).every((k) => allowed.includes(k)) && required.every((k) => k in b);

/**
 * F5: mutations that can ONLY take access away stay available while a restore is unverified (an owner / operator must be able to tighten, never loosen).
 * Each one was read in its route handler: it sets a status to a more restrictive value, revokes a credential or revokes sessions - never the reverse.
 *   - owner: suspend an integration link; set service access to `enabled: false` only; revoke an API key; remove a member; disable a member (PATCH {status:'DISABLED'} only);
 *     revoke a pending invitation;
 *   - platform admin: retire an integration signing key; disable an integration (PATCH {status:'DISABLED'} only); suspend an organization (PATCH {status:'SUSPENDED'} only);
 *   - any user: sign out / refresh (SESSION_PATHS).
 */
export function isTightenOnlyRequest(req: Request): boolean {
  const p = req.path;
  const b = bodyOf(req);
  const m = req.method;
  if (m === 'POST') {
    if (/^\/api\/v1\/organizations\/[^/]+\/integrations\/[^/]+\/suspend$/.test(p)) return true;
    if (/^\/api\/v1\/organizations\/[^/]+\/integrations\/[^/]+\/service-access$/.test(p)) return onlyKeys(b, ['enabled'], ['enabled']) && b.enabled === false;
    if (/^\/api\/v1\/platform\/integrations\/[^/]+\/keys\/[^/]+\/retire$/.test(p)) return true;
    return false;
  }
  if (m === 'DELETE') {
    return /^\/api\/v1\/organizations\/[^/]+\/(api-keys|members|invitations)\/[^/]+$/.test(p);
  }
  if (m === 'PATCH') {
    if (/^\/api\/v1\/organizations\/[^/]+\/members\/[^/]+$/.test(p)) return onlyKeys(b, ['status'], ['status']) && b.status === 'DISABLED';
    if (/^\/api\/v1\/platform\/integrations\/[^/]+$/.test(p)) return onlyKeys(b, ['status'], ['status']) && b.status === 'DISABLED';
    if (/^\/api\/v1\/platform\/organizations\/[^/]+\/status$/.test(p)) return onlyKeys(b, ['status', 'reason'], ['status']) && b.status === 'SUSPENDED';
  }
  return false;
}

/** F5: only the SERVICE exchange of /token stays open while pending; the DELEGATED / federated one creates identities and memberships (writes) and answers 423. */
function isServiceTokenExchange(req: Request): boolean {
  const a = bodyOf(req).assertion;
  return typeof a === 'string' && peekAssertionTyp(a) === AssertionTyp.service;
}

/**
 * Restore-fence gate (before authentication).
 *  - restore detected at runtime (F2): everything except /healthz, /readyz, /metrics answers 503 RECOVERY_FENCE_ACTIVE - reads and writes, with or
 *    without credentials, because nothing the restored database says about who may do what can be trusted until `ack` runs;
 *  - PENDING_VERIFICATION / unfinished acknowledgement / unreadable ledger: every mutating request answers 423 RECOVERY_VERIFICATION_REQUIRED
 *    (session, API key, DELEGATED and SERVICE callers, unauthenticated endpoints) except sign-in (refused after a QUARANTINE acknowledgement),
 *    sign-out / refresh, the SERVICE token exchange and the tighten-only mutations above. Reads stay open.
 * Mode `off` (every non-production environment by default): no-op.
 */
export const recoveryWriteGate: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
  if (ALWAYS_OPEN_PATHS.has(req.path)) return next();
  if (isRestoreDetected()) {
    res.status(503).json({ error: 'A restore of the database was detected; the service is closed until the recovery acknowledgement', code: 'RECOVERY_FENCE_ACTIVE' });
    return;
  }
  if (SAFE_METHODS.has(req.method)) return next();
  if (!isRecoveryPending()) return next();
  const refuse = (error: string) => void res.status(423).json({ error, code: 'RECOVERY_VERIFICATION_REQUIRED' });
  if (req.path === LOGIN_PATH) {
    if (pendingAckMode() === 'QUARANTINE') return refuse('Sign-in is disabled until the restored system is verified (quarantine)');
    return next();
  }
  if (SESSION_PATHS.has(req.path)) return next();
  if (req.path === TOKEN_PATH) {
    if (isServiceTokenExchange(req)) return next();
    return refuse('The system was restored and is awaiting verification (federated token exchange is closed)');
  }
  if (isTightenOnlyRequest(req)) return next();
  return refuse('The system was restored and is awaiting verification (read-only)');
};
