/**
 * Support for the NoraMedi -> NoraStock migration DB tests. SYNTHETIC data only.
 *
 * Two disposable databases (both loopback, both with "test" in the name):
 *   source: MIGRATION_TEST_SOURCE_URL  (default postgresql://norastock:norastock_local@127.0.0.1:5432/noramedi_fixture_test)
 *           a database holding the NoraMedi schema (created from a copy of server/prisma/schema.prisma);
 *   target: DATABASE_URL               (norastock_test_i, NoraStock migrations applied with `prisma migrate deploy`).
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';

export const NORAMEDI_REPO = process.env.NORAMEDI_REPO ?? '/home/user/DisKlinikCRM';
export const EXPORT_SCRIPT = path.join(NORAMEDI_REPO, 'scripts/norastock-export/export.ts');
export const NORAMEDI_SCHEMA = process.env.NORAMEDI_SCHEMA_PATH ?? path.join(NORAMEDI_REPO, 'server/prisma/schema.prisma');
export const SOURCE_URL = process.env.MIGRATION_TEST_SOURCE_URL ?? 'postgresql://norastock:norastock_local@127.0.0.1:5432/noramedi_fixture_test';
export const TARGET_URL = process.env.DATABASE_URL ?? '';
/**
 * The exporter's effective-privilege preflight (NoraMedi scripts/norastock-export/export-privileges.ts) REFUSES an over-privileged source role, so the
 * export runs as the minimum-grant role `norastock_export_ro` created by NoraMedi's own export-role.sql (applied here by the superuser SOURCE_URL).
 * Throw-away password of the disposable fixture database (the same pattern as NoraMedi's cross-repo workflow).
 */
export const EXPORT_ROLE_SQL = path.join(NORAMEDI_REPO, 'scripts/norastock-export/export-role.sql');
const EXPORT_ROLE_PASSWORD = 'ci_export_ro_not_a_secret';
export const exportUrl = (): string => {
  if (!existsSync(EXPORT_ROLE_SQL)) return SOURCE_URL;
  const u = new URL(SOURCE_URL);
  u.username = 'norastock_export_ro';
  u.password = EXPORT_ROLE_PASSWORD;
  return u.toString();
};
export const API_ROOT = path.resolve(import.meta.dirname, '../../..');
export const REPO_ROOT = path.resolve(API_ROOT, '../..');
export const TSX = path.join(REPO_ROOT, 'node_modules/.bin/tsx');
export const PRISMA = path.join(REPO_ROOT, 'node_modules/.bin/prisma');
export const SUBJECT_KEY = 'synthetic-test-subject-ref-key-0123456789';
export const ISSUER = 'https://noramedi.synthetic.test';

export const prerequisitesPresent = (): boolean => existsSync(EXPORT_SCRIPT) && existsSync(NORAMEDI_SCHEMA);

export function assertDisposable(url: string, label: string): void {
  const ok = /@(127\.0\.0\.1|localhost)(:\d+)?\//.test(url) && /test/i.test(url);
  if (!ok) throw new Error(`${label} must be a loopback database whose name contains "test": ${url.replace(/:[^:@/]*@/, ':***@')}`);
}

export async function connect(url: string): Promise<pg.Client> {
  assertDisposable(url, 'database');
  // NUMERIC columns (oid 1700) arrive as text from node-pg; compare them as numbers like the double-precision source.
  const c = new pg.Client({ connectionString: url, types: { getTypeParser: ((oid: number, f?: 'text' | 'binary') => (oid === 1700 ? (v: string) => Number(v) : pg.types.getTypeParser(oid, f as 'text'))) as never } });
  await c.connect();
  return c;
}

// ───────────────────────────── source schema ─────────────────────────────

const KEEP_FK_TARGETS = new Set(['Organization', 'Clinic', 'User', 'InventoryItem', 'InventoryUnit', 'InventoryBatch', 'InventoryLocation', 'InventoryCustodyRecord', 'InventoryCustodyEvent', 'InventoryTransaction', 'InventoryCountSession', 'InventoryCountLine', 'Supplier', 'PurchaseInvoice', 'PurchaseInvoiceItem']);
const FIXTURE_TABLES = ['InventoryItem', 'InventoryUnit', 'InventoryBatch', 'InventoryLocation', 'InventoryCustodyRecord', 'InventoryCustodyEvent', 'InventoryTransaction', 'InventoryCountSession', 'InventoryCountLine', 'Supplier', 'SupplierTransaction', 'PurchaseInvoice', 'PurchaseInvoiceItem', 'AppointmentTypeMaterial', 'TreatmentPackageMaterial', 'UserClinic'];

/**
 * Builds the NoraMedi schema in the (empty) source database from a copy of server/prisma/schema.prisma using
 * `prisma migrate diff` (offline SQL generation) and applies it. Foreign keys to clinical tables (patients,
 * appointments, treatment cases, ...) are dropped IN THIS FIXTURE ONLY so synthetic inventory rows can reference opaque
 * clinical ids without seeding the clinical graph; inventory/org/user FKs stay.
 */
export async function ensureSourceSchema(): Promise<void> {
  const c = await connect(SOURCE_URL);
  try {
    const has = (await c.query(`SELECT to_regclass('public."InventoryItem"') AS t`)).rows[0]!.t;
    if (!has) {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'nm-fixture-'));
      mkdirSync(path.join(dir, 'prisma'));
      copyFileSync(NORAMEDI_SCHEMA, path.join(dir, 'prisma/schema.prisma'));
      writeFileSync(path.join(dir, 'prisma.config.mjs'), "export default { schema: 'prisma/schema.prisma', datasource: { url: process.env.DATABASE_URL } };\n");
      const r = spawnSync(PRISMA, ['migrate', 'diff', '--from-empty', '--to-schema', 'prisma/schema.prisma', '--script', '--config', 'prisma.config.mjs'], { cwd: dir, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, DATABASE_URL: SOURCE_URL } });
      if (r.status !== 0) throw new Error(`prisma migrate diff failed: ${r.stderr}`);
      await c.query(r.stdout);
    }
    const fks = (await c.query(
      `SELECT con.conname, cl.relname AS child, rl.relname AS parent FROM pg_constraint con
         JOIN pg_class cl ON cl.oid = con.conrelid JOIN pg_class rl ON rl.oid = con.confrelid
        WHERE con.contype = 'f' AND cl.relname = ANY($1)`,
      [FIXTURE_TABLES],
    )).rows;
    for (const fk of fks) if (!KEEP_FK_TARGETS.has(fk.parent)) await c.query(`ALTER TABLE "${fk.child}" DROP CONSTRAINT "${fk.conname}"`);
    if (existsSync(EXPORT_ROLE_SQL)) {
      // idempotent: the operator script itself, then the login attribute (the role is NOLOGIN by design in production)
      await c.query(readFileSync(EXPORT_ROLE_SQL, 'utf8'));
      await c.query(`ALTER ROLE norastock_export_ro LOGIN PASSWORD '${EXPORT_ROLE_PASSWORD}'`);
    }
  } finally {
    await c.end();
  }
}

export async function resetSource(): Promise<void> {
  const c = await connect(SOURCE_URL);
  try {
    await c.query('TRUNCATE "InventoryCustodyEvent","InventoryCustodyRecord","InventoryCountLine","InventoryCountSession","InventoryTransaction","PurchaseInvoiceItem","PurchaseInvoice","SupplierTransaction","Supplier","InventoryBatch","InventoryItem","InventoryLocation","InventoryUnit","AppointmentTypeMaterial","TreatmentPackageMaterial","UserClinic","User","Clinic","Organization" CASCADE');
  } finally {
    await c.end();
  }
}

// ───────────────────────────── target ─────────────────────────────

/**
 * Guard against a schema defect found while building this tooling: migration 20261129070000_integrity_guards allowed
 * InventoryItem.trackingType IN ('QUANTITY','LOT','SERIAL','LOT_SERIAL') while the ported code and every NoraMedi row use
 * 'SERIALIZED' (fixed upstream by 20261129080000_fix_tracking_type_check). On a database that still has the old constraint
 * this helper repairs the DISPOSABLE test DB only (and says so), so the suite fails for real reasons rather than on a stale
 * schema. It is a no-op once the fix migration is applied.
 */
export async function ensureTrackingTypeCheckAllowsSerialized(): Promise<{ patched: boolean }> {
  const c = await connect(TARGET_URL);
  try {
    const def = (await c.query(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'InventoryItem_trackingType_check'`)).rows[0]?.d as string | undefined;
    if (def && !def.includes('SERIALIZED')) {
      console.warn('[migration tests] InventoryItem_trackingType_check does not allow SERIALIZED: patching the disposable test DB only (foundation defect, see docs/migration).');
      await c.query('ALTER TABLE "InventoryItem" DROP CONSTRAINT "InventoryItem_trackingType_check"');
      await c.query(`ALTER TABLE "InventoryItem" ADD CONSTRAINT "InventoryItem_trackingType_check" CHECK ("trackingType" IN ('QUANTITY','LOT','SERIALIZED','SERIAL','LOT_SERIAL'))`);
      return { patched: true };
    }
    return { patched: false };
  } finally {
    await c.end();
  }
}

export async function resetTarget(): Promise<void> {
  const c = await connect(TARGET_URL);
  try {
    const rows = (await c.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`)).rows;
    await c.query(`TRUNCATE TABLE ${rows.map((r) => `"${r.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
  } finally {
    await c.end();
  }
}

export interface Provisioned {
  organizationId: string;
  integrationId: string;
  siteIdByClinic: Record<string, string>;
}

/** Provisions what the integration provisioning flow would: org, sites, IntegrationClient, tenant + site links. */
export async function provisionTarget(opts: { externalOrganizationId: string; clinics: Array<{ id: string; name: string }>; linkClinics?: string[]; link?: boolean }): Promise<Provisioned> {
  const c = await connect(TARGET_URL);
  try {
    const organizationId = randomUUID();
    const integrationId = randomUUID();
    await c.query(`INSERT INTO "Organization" (id, name, slug, "updatedAt") VALUES ($1,'Synthetic Org',$2,now())`, [organizationId, `synthetic-${organizationId.slice(0, 6)}`]);
    await c.query(`INSERT INTO "IntegrationClient" (id, kind, name, issuer, "updatedAt") VALUES ($1,'NORAMEDI','NoraMedi (synthetic)',$2,now())`, [integrationId, ISSUER]);
    const siteIdByClinic: Record<string, string> = {};
    const tenantLinkId = randomUUID();
    if (opts.link !== false) {
      await c.query(`INSERT INTO "IntegrationTenantLink" (id, "integrationId", "externalOrganizationId", "organizationId", "updatedAt") VALUES ($1,$2,$3,$4,now())`, [tenantLinkId, integrationId, opts.externalOrganizationId, organizationId]);
    }
    for (const cl of opts.clinics) {
      const siteId = randomUUID();
      siteIdByClinic[cl.id] = siteId;
      await c.query(`INSERT INTO "Site" (id, "organizationId", name, "updatedAt") VALUES ($1,$2,$3,now())`, [siteId, organizationId, cl.name]);
      if (opts.link !== false && (opts.linkClinics ?? opts.clinics.map((x) => x.id)).includes(cl.id)) {
        await c.query(`INSERT INTO "IntegrationSiteLink" (id, "integrationId", "tenantLinkId", "externalSiteId", "siteId") VALUES ($1,$2,$3,$4,$5)`, [randomUUID(), integrationId, tenantLinkId, cl.id, siteId]);
      }
    }
    return { organizationId, integrationId, siteIdByClinic };
  } finally {
    await c.end();
  }
}

/** Row counts of every inventory/user table in the target (proves a dry-run wrote nothing). */
export async function targetFootprint(): Promise<Record<string, number>> {
  const c = await connect(TARGET_URL);
  try {
    const tables = ['User', 'Membership', 'SiteAccess', 'ExternalIdentity', 'InventoryUnit', 'InventoryLocation', 'Supplier', 'InventoryItem', 'InventoryBatch', 'PurchaseInvoice', 'PurchaseInvoiceItem', 'InventoryTransaction', 'InventoryCountSession', 'InventoryCountLine', 'InventoryCustodyRecord', 'InventoryCustodyEvent', 'SupplierTransaction', 'AuditLog', 'ConsumptionKit', 'ConsumptionKitLine'];
    const out: Record<string, number> = {};
    for (const t of tables) out[t] = (await c.query(`SELECT count(*)::int AS n FROM "${t}"`)).rows[0]!.n;
    return out;
  } finally {
    await c.end();
  }
}

// ───────────────────────────── CLI helpers ─────────────────────────────

export function runTsx(script: string, args: string[], env: Record<string, string | undefined>, cwd = API_ROOT): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(TSX, [script, ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

export function runExport(args: string[], env: Record<string, string | undefined> = {}): { status: number | null; stdout: string; stderr: string } {
  return runTsx(EXPORT_SCRIPT, args, { NORAMEDI_EXPORT_DATABASE_URL: exportUrl(), NORASTOCK_SUBJECT_REF_KEY: SUBJECT_KEY, ...env }, NORAMEDI_REPO);
}

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
