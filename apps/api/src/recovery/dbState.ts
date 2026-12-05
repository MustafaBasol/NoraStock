import prisma from '../db.js';
import type { Watermark } from './ledger.js';

export type DbState = {
  databaseOid: number;
  systemIdentifier: string;
  timelineId: number;
  watermark: Watermark;
  integrationClientCount: number;
};

type Db = Pick<typeof prisma, '$queryRaw'>;

/**
 * Identity + progress of the database this process is connected to.
 *  - databaseOid: pg_database.oid of the current database (a pg_restore into a NEW database differs);
 *  - systemIdentifier / timelineId: of the cluster (a physical restore / PITR promotes a new timeline; a foreign cluster differs);
 *  - watermark: (count, max createdAt) of the append-only AuditLog. Every revocation writes a protected AuditLog row, so the watermark only
 *    grows; a database with a LOWER watermark than the ledger remembers is an older state of the data.
 * All of it is readable by the DML-only runtime role (pg_control_* are not superuser-only).
 */
export async function readDbState(db: Db = prisma): Promise<DbState> {
  const [ident] = await db.$queryRaw<Array<{ databaseOid: number; systemIdentifier: string; timelineId: number }>>`
    SELECT (SELECT oid::int FROM pg_database WHERE datname = current_database()) AS "databaseOid",
           (SELECT system_identifier::text FROM pg_control_system()) AS "systemIdentifier",
           (SELECT timeline_id::int FROM pg_control_checkpoint()) AS "timelineId"`;
  const [audit] = await db.$queryRaw<Array<{ c: number; m: Date | null }>>`SELECT count(*)::int AS c, max("createdAt") AS m FROM "AuditLog"`;
  const [clients] = await db.$queryRaw<Array<{ c: number }>>`SELECT count(*)::int AS c FROM "IntegrationClient"`;
  if (!ident || !audit || !clients) throw new Error('recovery: could not read database identity');
  return {
    databaseOid: Number(ident.databaseOid),
    systemIdentifier: String(ident.systemIdentifier),
    timelineId: Number(ident.timelineId),
    watermark: { auditLogCount: Number(audit.c), auditLogMaxCreatedAt: audit.m ? new Date(audit.m).toISOString() : null },
    integrationClientCount: Number(clients.c),
  };
}
