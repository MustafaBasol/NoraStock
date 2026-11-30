import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDatabase } from '../../support/db.js';
import { apply, DemoTenantRefusedError, demoSlug, plan, SYNTHETIC_ITEMS, type DemoTenantOptions } from '../../../scripts/tenant/lib/demoTenant.js';

const API_DIR = resolve(import.meta.dirname, '../../..');
const TSX = resolve(API_DIR, '../../node_modules/.bin/tsx');
const ISSUER = 'https://noramedi.demo.test';
const NM_ORG = 'nm-org-demo-0001';
const NM_SITE = 'nm-site-demo-0001';

const opts: DemoTenantOptions = { integrationIssuer: ISSUER, noramediOrganizationId: NM_ORG, noramediSiteId: NM_SITE, operator: 'ops@example.test' };

async function counts() {
  const [org, site, item, tx, user, audit, link, unit, supplier, key] = await Promise.all([
    prisma.organization.count(), prisma.site.count(), prisma.inventoryItem.count(), prisma.inventoryTransaction.count(), prisma.user.count(),
    prisma.auditLog.count(), prisma.integrationTenantLink.count(), prisma.inventoryUnit.count(), prisma.supplier.count(), prisma.integrationKey.count(),
  ]);
  return { org, site, item, tx, user, audit, link, unit, supplier, key };
}

function cli(args: string[]) {
  return spawnSync(TSX, ['scripts/tenant/provisionDemoTenant.ts', ...args], { cwd: API_DIR, env: { ...process.env, NODE_ENV: 'test' }, encoding: 'utf8' });
}
const baseArgs = ['--integration-issuer', ISSUER, '--noramedi-organization-id', NM_ORG, '--noramedi-site-id', NM_SITE, '--operator', 'ops@example.test'];

describe('demo tenant provisioning', () => {
  let clientId = '';
  let bystander = { orgId: '', siteId: '' };

  beforeAll(async () => {
    await resetDatabase();
    const c = await prisma.integrationClient.create({ data: { kind: 'NORAMEDI', name: 'NoraMedi (test)', issuer: ISSUER, scopes: ['stock.read'] } });
    clientId = c.id;
    // A pre-existing, unrelated, real-looking tenant that must never be touched.
    const org = await prisma.organization.create({ data: { name: 'Real Clinic', slug: 'real-clinic' } });
    const site = await prisma.site.create({ data: { organizationId: org.id, name: 'Real Site' } });
    bystander = { orgId: org.id, siteId: site.id };
  });
  afterAll(() => prisma.$disconnect());

  it('dry run (CLI default, no --confirm) writes nothing and prints the plan', async () => {
    const before = await counts();
    const r = cli(baseArgs);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/DRY RUN/);
    expect(r.stdout).toMatch(/provision-tenant/);
    expect(r.stdout).toMatch(/nothing was written/);
    expect(await counts()).toEqual(before);
    expect((await plan(opts)).status).toBe('changes');
    expect(await counts()).toEqual(before);
  }, 60_000);

  it('refuses invalid input and an unknown integration client without writing', async () => {
    const before = await counts();
    await expect(plan({ ...opts, operator: '' })).rejects.toBeInstanceOf(DemoTenantRefusedError);
    await expect(plan({ ...opts, integrationIssuer: 'https://unknown.example' })).rejects.toThrow(/No integration client/);
    await expect(plan({ ...opts, publicKeyPem: 'x' })).rejects.toThrow(/together/);
    expect(await counts()).toEqual(before);
  });

  it('apply creates exactly one demo org + site + link and synthetic data', async () => {
    const before = await counts();
    const s = await apply(opts);
    expect(s.changed).toBe(true);
    expect(s.slug).toBe(demoSlug(clientId, NM_ORG));
    const after = await counts();
    expect(after.org).toBe(before.org + 1);
    expect(after.site).toBe(before.site + 1);
    expect(after.link).toBe(before.link + 1);
    expect(after.item).toBe(SYNTHETIC_ITEMS.length);
    expect(after.tx).toBe(SYNTHETIC_ITEMS.length);
    expect(after.supplier).toBe(1);

    const org = await prisma.organization.findUniqueOrThrow({ where: { id: s.organizationId }, include: { sites: true, subscription: true, tenantLinks: true } });
    expect(org.slug).toMatch(/^demo-nm-[0-9a-f]{12}$/);
    expect(org.name).toContain('[DEMO]');
    expect(org.sites).toHaveLength(1);
    expect(org.sites[0]!.id).toBe(s.siteId);
    expect(org.tenantLinks[0]!.externalOrganizationId).toBe(NM_ORG);
    expect(org.tenantLinks[0]!.serviceAccessEnabled).toBe(true);
    const siteLink = await prisma.integrationSiteLink.findUniqueOrThrow({ where: { integrationId_externalSiteId: { integrationId: clientId, externalSiteId: NM_SITE } } });
    expect(siteLink.siteId).toBe(s.siteId);
    expect(await prisma.membership.count({ where: { organizationId: org.id } })).toBe(0);

    // Synthetic and internally consistent: stock = ledger; every item is demo-named with a GS1 internal-use GTIN.
    const items = await prisma.inventoryItem.findMany({ where: { organizationId: org.id }, include: { batches: true } });
    for (const it of items) {
      expect(it.name).toMatch(/^DEMO Synthetic /);
      expect(it.gtin).toMatch(/^299/);
      const ledger = await prisma.inventoryTransaction.aggregate({ where: { itemId: it.id }, _sum: { quantityInBaseUnit: true } });
      expect(ledger._sum.quantityInBaseUnit).toBeCloseTo(it.currentStock, 6);
      if (it.trackingType === 'LOT') expect(it.batches.reduce((a, b) => a + b.quantity, 0)).toBeCloseTo(it.currentStock, 6);
    }
  }, 60_000);

  it('creates no user with a password (only the non-login service user) and no membership', async () => {
    expect(await prisma.user.count({ where: { passwordHash: { not: null } } })).toBe(0);
    const users = await prisma.user.findMany();
    expect(users).toHaveLength(1);
    expect(users[0]!.email).toMatch(/@service\.norastock\.invalid$/);
    expect(await prisma.membership.count()).toBe(0);
  });

  it('writes audit rows with the explicit operator as actor reference', async () => {
    const org = await prisma.organization.findFirstOrThrow({ where: { slug: { startsWith: 'demo-nm-' } } });
    const rows = await prisma.auditLog.findMany({ where: { organizationId: org.id, action: { startsWith: 'demo_tenant.' } }, orderBy: { createdAt: 'asc' } });
    expect(rows.map((r) => r.action).sort()).toEqual(['demo_tenant.data_seeded', 'demo_tenant.provisioned']);
    for (const r of rows) {
      expect(r.actorType).toBe('SYSTEM');
      expect(r.integrationId).toBe(clientId);
      expect((r.metadata as { operator: string }).operator).toBe('ops@example.test');
    }
    expect(await prisma.auditLog.count({ where: { organizationId: org.id, action: 'integration.tenant.provisioned' } })).toBe(1);
  });

  it('second apply is a no-op (nothing written, no audit rows)', async () => {
    const before = await counts();
    const p = await plan(opts);
    expect(p.status).toBe('noop');
    const s = await apply(opts);
    expect(s.changed).toBe(false);
    expect(await counts()).toEqual(before);
    const r = cli([...baseArgs, '--confirm']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/No changes/);
    expect(await counts()).toEqual(before);
  }, 60_000);

  it('does not touch any other organization', async () => {
    const org = await prisma.organization.findUniqueOrThrow({ where: { id: bystander.orgId }, include: { sites: true, subscription: true } });
    expect(org.slug).toBe('real-clinic');
    expect(org.sites.map((s) => s.id)).toEqual([bystander.siteId]);
    expect(org.subscription).toBeNull();
    expect(await prisma.auditLog.count({ where: { organizationId: bystander.orgId } })).toBe(0);
    expect(await prisma.inventoryItem.count({ where: { organizationId: bystander.orgId } })).toBe(0);
    expect(await prisma.integrationTenantLink.count({ where: { organizationId: bystander.orgId } })).toBe(0);
  });

  it('refuses when the deterministic slug exists but is not a demo tenant (no link)', async () => {
    const other = { ...opts, noramediOrganizationId: 'nm-org-other-0002', noramediSiteId: 'nm-site-other-0002' };
    await prisma.organization.create({ data: { name: 'Squatter', slug: demoSlug(clientId, other.noramediOrganizationId) } });
    const before = await counts();
    await expect(apply(other)).rejects.toThrow(/not linked to this NoraMedi organization id/);
    expect(await counts()).toEqual(before);
  });

  it('refuses when the NoraMedi organization is already linked to a non-demo tenant', async () => {
    const realOrgId = 'nm-org-real-0003';
    await prisma.integrationTenantLink.create({ data: { integrationId: clientId, externalOrganizationId: realOrgId, organizationId: bystander.orgId, serviceAccessEnabled: true } });
    const before = await counts();
    const o = { ...opts, noramediOrganizationId: realOrgId, noramediSiteId: 'nm-site-real-0003' };
    await expect(plan(o)).rejects.toThrow(/NOT a demo tenant/);
    await expect(apply(o)).rejects.toThrow(/NOT a demo tenant/);
    expect(await counts()).toEqual(before);
    const r = cli(['--integration-issuer', ISSUER, '--noramedi-organization-id', realOrgId, '--noramedi-site-id', 'nm-site-real-0003', '--operator', 'ops@example.test', '--confirm']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/REFUSED/);
    expect(await counts()).toEqual(before);
  }, 60_000);

  it('refuses an external site id already linked to another tenant', async () => {
    const realSite = await prisma.integrationTenantLink.findFirstOrThrow({ where: { organizationId: bystander.orgId } });
    await prisma.integrationSiteLink.create({ data: { integrationId: clientId, tenantLinkId: realSite.id, externalSiteId: 'nm-site-taken', siteId: bystander.siteId } });
    const before = await counts();
    await expect(apply({ ...opts, noramediOrganizationId: 'nm-org-new-0004', noramediSiteId: 'nm-site-taken' })).rejects.toThrow(/already linked to a different tenant/);
    expect(await counts()).toEqual(before);
  });

  it('registers a public key once (idempotent) and refuses a conflicting key id', async () => {
    const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const withKey = { ...opts, publicKeyPem: pem, kid: 'demo-kid-1' };
    expect((await plan(withKey)).actions.map((a) => a.kind)).toEqual(['register-key']);
    const s = await apply(withKey);
    expect(s.changed).toBe(true);
    expect(await prisma.integrationKey.count({ where: { integrationId: clientId, kid: 'demo-kid-1' } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: 'demo_tenant.integration_key_registered' } })).toBe(1);
    const before = await counts();
    expect((await apply(withKey)).changed).toBe(false);
    expect(await counts()).toEqual(before);
    const pem2 = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
    await expect(apply({ ...opts, publicKeyPem: pem2, kid: 'demo-kid-1' })).rejects.toThrow(/different key/);
    // file-based CLI path
    const dir = mkdtempSync(join(tmpdir(), 'demo-key-'));
    writeFileSync(join(dir, 'k.pem'), pem);
    const r = cli([...baseArgs, '--public-key-file', join(dir, 'k.pem'), '--kid', 'demo-kid-1']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/noop/);
  }, 60_000);
});
