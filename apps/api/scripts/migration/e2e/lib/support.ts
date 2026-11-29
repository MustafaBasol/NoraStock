/**
 * Shared helpers of the cross-repo migration E2E driver and the fixture-based DB test. SYNTHETIC / DISPOSABLE databases only.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';

export const API_ROOT = path.resolve(import.meta.dirname, '../../../..');
export const REPO_ROOT = path.resolve(API_ROOT, '../..');
export const TSX = path.join(REPO_ROOT, 'node_modules/.bin/tsx');
export const PRISMA = path.join(REPO_ROOT, 'node_modules/.bin/prisma');
export const ISSUER = 'https://noramedi.synthetic.test';

export function assertDisposable(url: string, label: string): void {
  const ok = /@(127\.0\.0\.1|localhost)(:\d+)?\//.test(url) && /(test|migration_src|synthetic|fixture)/i.test(url);
  if (!ok) throw new Error(`${label} must be a loopback database whose name contains test / migration_src / synthetic / fixture: ${url.replace(/:[^:@/]*@/, ':***@')}`);
}

export const dbName = (url: string): string => decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
export const withDb = (url: string, db: string): string => { const u = new URL(url); u.pathname = `/${db}`; return u.toString(); };

export async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  assertDisposable(url, 'database');
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

/** Admin connection (maintenance database of the SAME loopback server) for CREATE/DROP DATABASE of scratch copies; the target itself must be disposable. */
export async function withAdminClient<T>(targetUrl: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  assertDisposable(targetUrl, 'database');
  const c = new pg.Client({ connectionString: withDb(targetUrl, 'postgres') });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

/** Truncates every table of the (disposable) NoraStock database except the migration history. */
export async function resetTarget(url: string): Promise<void> {
  await withClient(url, async (c) => {
    const rows = (await c.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`)).rows;
    await c.query(`TRUNCATE TABLE ${rows.map((r) => `"${r.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
  });
}

export const FOOTPRINT_TABLES = ['Organization', 'Site', 'User', 'Membership', 'SiteAccess', 'ExternalIdentity', 'IntegrationTenantLink', 'IntegrationSiteLink', 'InventoryUnit', 'InventoryLocation', 'Supplier', 'InventoryItem', 'InventoryBatch', 'PurchaseInvoice', 'PurchaseInvoiceItem', 'InventoryTransaction', 'InventoryCountSession', 'InventoryCountLine', 'InventoryCustodyRecord', 'InventoryCustodyEvent', 'SupplierTransaction', 'AuditLog', 'ConsumptionKit', 'ConsumptionKitLine'];

/** Row counts of every table the importer can touch (a dry run / refused / interrupted import must leave it unchanged). */
export async function footprint(url: string): Promise<Record<string, number>> {
  return withClient(url, async (c) => {
    const out: Record<string, number> = {};
    for (const t of FOOTPRINT_TABLES) out[t] = (await c.query(`SELECT count(*)::int AS n FROM "${t}"`)).rows[0]!.n as number;
    return out;
  });
}

/** Footprint restricted to one organization (its sites): what the importer wrote for it. */
export async function orgFootprint(url: string, organizationId: string): Promise<Record<string, number>> {
  return withClient(url, async (c) => {
    const sites = (await c.query('SELECT id FROM "Site" WHERE "organizationId" = $1', [organizationId])).rows.map((r) => r.id as string);
    const out: Record<string, number> = {};
    for (const t of ['InventoryUnit', 'InventoryLocation', 'Supplier', 'InventoryItem', 'InventoryBatch', 'PurchaseInvoice', 'PurchaseInvoiceItem', 'InventoryTransaction', 'InventoryCountSession', 'InventoryCountLine', 'InventoryCustodyRecord', 'InventoryCustodyEvent', 'SupplierTransaction']) {
      out[t] = (await c.query(`SELECT count(*)::int AS n FROM "${t}" WHERE "siteId" = ANY($1)`, [sites])).rows[0]!.n as number;
    }
    out.Membership = (await c.query('SELECT count(*)::int AS n FROM "Membership" WHERE "organizationId" = $1', [organizationId])).rows[0]!.n as number;
    out.ExternalIdentity = (await c.query('SELECT count(*)::int AS n FROM "ExternalIdentity" WHERE "organizationId" = $1', [organizationId])).rows[0]!.n as number;
    return out;
  });
}

export const sumValues = (o: Record<string, number>): number => Object.values(o).reduce((a, b) => a + b, 0);
export const diffCounts = (a: Record<string, number>, b: Record<string, number>): Record<string, number> => Object.fromEntries(Object.keys(b).filter((k) => a[k] !== b[k]).map((k) => [k, (b[k] ?? 0) - (a[k] ?? 0)]));

export interface ProvisionedOrg { organizationId: string; integrationId: string; siteIdByClinic: Record<string, string> }

/** SQL provisioning (what POST /api/integration/v1/provision produces): org, sites, integration client, tenant + site links. Idempotent per issuer. */
export async function provisionFromManifest(url: string, bundleDir: string, issuer = ISSUER): Promise<ProvisionedOrg> {
  const m = JSON.parse(readFileSync(path.join(bundleDir, 'manifest.json'), 'utf8')) as { organizationId: string; clinics: Array<{ id: string; name: string }> };
  return withClient(url, async (c) => {
    let client = (await c.query('SELECT id FROM "IntegrationClient" WHERE issuer = $1', [issuer])).rows[0];
    if (!client) {
      client = { id: randomUUID() };
      await c.query(`INSERT INTO "IntegrationClient" (id, kind, name, issuer, "updatedAt") VALUES ($1,'NORAMEDI','NoraMedi (synthetic)',$2,now())`, [client.id, issuer]);
    }
    const organizationId = randomUUID();
    await c.query(`INSERT INTO "Organization" (id, name, slug, "updatedAt") VALUES ($1,$2,$3,now())`, [organizationId, `Synthetic ${m.organizationId.slice(0, 8)}`, `synthetic-${organizationId.slice(0, 8)}`]);
    const tenantLinkId = randomUUID();
    await c.query(`INSERT INTO "IntegrationTenantLink" (id, "integrationId", "externalOrganizationId", "organizationId", "updatedAt") VALUES ($1,$2,$3,$4,now())`, [tenantLinkId, client.id, m.organizationId, organizationId]);
    const siteIdByClinic: Record<string, string> = {};
    for (const cl of m.clinics) {
      const siteId = randomUUID();
      siteIdByClinic[cl.id] = siteId;
      await c.query(`INSERT INTO "Site" (id, "organizationId", name, "updatedAt") VALUES ($1,$2,$3,now())`, [siteId, organizationId, cl.name]);
      await c.query(`INSERT INTO "IntegrationSiteLink" (id, "integrationId", "tenantLinkId", "externalSiteId", "siteId") VALUES ($1,$2,$3,$4,$5)`, [randomUUID(), client.id, tenantLinkId, cl.id, siteId]);
    }
    return { organizationId, integrationId: client.id as string, siteIdByClinic };
  });
}

export interface RunResult { status: number | null; stdout: string; stderr: string; ms: number }

export function runSync(cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}): RunResult {
  const t0 = Date.now();
  const r = spawnSync(cmd, args, { cwd: opts.cwd ?? API_ROOT, encoding: 'utf8', env: { ...process.env, ...opts.env }, maxBuffer: 256 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', ms: Date.now() - t0 };
}

export const runTsx = (script: string, args: string[], env: Record<string, string | undefined>, cwd = API_ROOT): RunResult => runSync(TSX, [script, ...args], { cwd, env });

/**
 * Starts a child process in its OWN process group so a crash can be simulated precisely: `kill9()` SIGKILLs the whole group
 * (tsx parent + node child), nothing else. `exited` resolves when the group leader exits.
 */
export function startKillable(cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}): { pid: number; kill9: () => void; exited: Promise<{ signal: NodeJS.Signals | null; code: number | null; ms: number }> } {
  const t0 = Date.now();
  const child: ChildProcess = spawn(cmd, args, { cwd: opts.cwd ?? API_ROOT, env: { ...process.env, ...opts.env }, stdio: 'ignore', detached: true });
  const exited = new Promise<{ signal: NodeJS.Signals | null; code: number | null; ms: number }>((resolve) => child.on('exit', (code, signal) => resolve({ code, signal, ms: Date.now() - t0 })));
  return { pid: child.pid!, kill9: () => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ } }, exited };
}
