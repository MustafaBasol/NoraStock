import pg from 'pg';

export type Rec = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Minimal query surface shared by pg.Client and a pg.PoolClient. */
export interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Rec[]; rowCount: number | null }>;
}

/** `timestamp(3) without time zone` is UTC by convention (Prisma): always read it back as canonical ISO text. */
function iso1114(v: string): string {
  return new Date(v.replace(' ', 'T') + 'Z').toISOString();
}

/** NUMERIC (oid 1700) arrives as text from node-pg; the importer/reconciler compare quantities as JS numbers (NUMERIC(20,6) is exact in a double up to 15 significant digits). */
function parseNumeric(v: string): number {
  return Number(v);
}

export function newClient(connectionString: string, applicationName: string): pg.Client {
  return new pg.Client({
    connectionString,
    application_name: applicationName,
    types: {
      getTypeParser: ((oid: number, format?: 'text' | 'binary') => (oid === 1114 ? iso1114 : oid === 1700 ? parseNumeric : pg.types.getTypeParser(oid, format as 'text'))) as never,
    },
  });
}

export function databaseTarget(url: string): { host: string; database: string } {
  const u = new URL(url);
  return { host: u.hostname, database: decodeURIComponent(u.pathname.replace(/^\//, '')) };
}

export function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

export const chunk = <T>(arr: T[], n: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
};
