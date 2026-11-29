// NoraStock adapter for NoraMedi's audit call shape (utils/auditLog.ts writeAuditLog / writeAuditLogInTx with `actorRole` and
// `description` columns). NoraStock's AuditLog keeps both inside `metadata` (actorRole, description); everything else maps 1:1.
import type { Prisma } from '@prisma/client';
import type { Tx } from '../../db.js';
import type { AuthRequest } from '../../auth/types.js';
import { auditFromRequest, writeAuditLog, writeAuditLogInTx as writeAuditLogInTxBase, type AuditInput } from '../../audit/auditLog.js';

export type LegacyAuditInput = Omit<AuditInput, 'metadata'> & {
  actorRole?: string | null;
  description?: string | null;
  metadata?: Record<string, unknown>;
};

function toAuditInput(input: LegacyAuditInput): AuditInput {
  const { actorRole, description, metadata, ...rest } = input;
  return {
    ...rest,
    metadata: {
      ...(metadata ?? {}),
      ...(actorRole ? { actorRole } : {}),
      ...(description ? { description } : {}),
    } as Prisma.InputJsonValue,
  };
}

/** In the business transaction; NOT swallowing — a failed audit write rolls the mutation back. */
export async function writeAuditLogInTx(tx: Tx | Prisma.TransactionClient, input: LegacyAuditInput): Promise<void> {
  await writeAuditLogInTxBase(tx as Tx, toAuditInput(input));
}

/** Out of transaction (never throws, same as NoraMedi's writeAuditLog); request metadata (ip, UA, requestId) is attached. */
export async function writeAuditLogForRequest(req: AuthRequest, input: LegacyAuditInput): Promise<void> {
  await writeAuditLog({ ...auditFromRequest(req), ...toAuditInput(input) });
}
