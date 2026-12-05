import prisma from '../db.js';
import type { AuditHighWater, Watermark } from './ledger.js';

export type DbState = {
  databaseOid: number;
  systemIdentifier: string;
  timelineId: number;
  watermark: Watermark;
  integrationClientCount: number;
  /** The newest AuditLog row (createdAt desc, id desc); null for an empty log. Optional so hand-built states in tests stay valid. */
  auditHighWater?: AuditHighWater | null;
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
  const [hw] = await db.$queryRaw<Array<{ id: string; createdAt: Date }>>`SELECT id, "createdAt" FROM "AuditLog" ORDER BY "createdAt" DESC, id DESC LIMIT 1`;
  const [clients] = await db.$queryRaw<Array<{ c: number }>>`SELECT count(*)::int AS c FROM "IntegrationClient"`;
  if (!ident || !audit || !clients) throw new Error('recovery: could not read database identity');
  return {
    databaseOid: Number(ident.databaseOid),
    systemIdentifier: String(ident.systemIdentifier),
    timelineId: Number(ident.timelineId),
    watermark: { auditLogCount: Number(audit.c), auditLogMaxCreatedAt: audit.m ? new Date(audit.m).toISOString() : null },
    integrationClientCount: Number(clients.c),
    auditHighWater: hw ? { id: String(hw.id), createdAt: new Date(hw.createdAt).toISOString() } : null,
  };
}

/** F1: does the AuditLog row the ledger remembers as the newest still exist? */
export async function auditRowExists(id: string, db: Db = prisma): Promise<boolean> {
  const rows = await db.$queryRaw<Array<{ one: number }>>`SELECT 1 AS one FROM "AuditLog" WHERE id = ${id} LIMIT 1`;
  return rows.length > 0;
}

/** F1: is there a `tenant.purged` row written AFTER `since` (ISO; null = any)? A purge legitimately deletes audit rows, including the remembered high-water row. */
export async function purgeRowNewerThan(since: string | null, db: Db = prisma): Promise<boolean> {
  const rows = since
    ? await db.$queryRaw<Array<{ one: number }>>`SELECT 1 AS one FROM "AuditLog" WHERE action = 'tenant.purged' AND "createdAt" > ${new Date(since)} LIMIT 1`
    : await db.$queryRaw<Array<{ one: number }>>`SELECT 1 AS one FROM "AuditLog" WHERE action = 'tenant.purged' LIMIT 1`;
  return rows.length > 0;
}
