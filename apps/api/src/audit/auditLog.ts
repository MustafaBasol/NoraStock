import type { Prisma } from '@prisma/client';
import prisma, { type Tx } from '../db.js';
import type { AuthRequest } from '../auth/types.js';
import { logger } from '../logger.js';

export type AuditInput = {
  organizationId?: string | null;
  siteId?: string | null;
  actorUserId?: string | null;
  actorType?: 'USER' | 'INTEGRATION' | 'INTEGRATION_SERVICE' | 'SYSTEM' | 'PLATFORM_ADMIN' | 'API_KEY';
  integrationId?: string | null;
  action: string;
  entityType?: string | null;
  entityId?: string | null;
  metadata?: Prisma.InputJsonValue;
  ip?: string | null;
  userAgent?: string | null;
  requestId?: string | null;
};

export function auditFromRequest(req: AuthRequest): Pick<AuditInput, 'actorUserId' | 'actorType' | 'integrationId' | 'ip' | 'userAgent' | 'requestId'> {
  const ua = req.headers['user-agent'];
  return {
    actorUserId: req.user?.id ?? null,
    actorType: req.user?.kind === 'api_key' ? 'API_KEY' : req.user?.federated ? 'INTEGRATION' : 'USER',
    integrationId: req.user?.integrationId ?? null,
    ip: req.ip ?? null,
    userAgent: typeof ua === 'string' ? ua.slice(0, 300) : null,
    requestId: req.requestId ?? null,
  };
}

function data(input: AuditInput): Prisma.AuditLogUncheckedCreateInput {
  return {
    organizationId: input.organizationId ?? null,
    siteId: input.siteId ?? null,
    actorUserId: input.actorUserId ?? null,
    actorType: input.actorType ?? 'USER',
    integrationId: input.integrationId ?? null,
    action: input.action,
    entityType: input.entityType ?? null,
    entityId: input.entityId ?? null,
    metadata: input.metadata,
    ip: input.ip ?? null,
    userAgent: input.userAgent ?? null,
    requestId: input.requestId ?? null,
  };
}

/** Audit inside the business transaction — preferred for state changes. */
export async function writeAuditLogInTx(tx: Tx, input: AuditInput): Promise<void> {
  await tx.auditLog.create({ data: data(input) });
}

/** Out-of-transaction audit (security events such as login). Never throws. */
export async function writeAuditLog(input: AuditInput): Promise<void> {
  try {
    await prisma.auditLog.create({ data: data(input) });
  } catch (err) {
    logger.error({ err: (err as Error).message, action: input.action }, 'audit write failed');
  }
}
