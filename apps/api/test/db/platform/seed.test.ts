import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { api } from './_app.js';

const API_DIR = resolve(import.meta.dirname, '../../..');
const TSX = resolve(API_DIR, '../../node_modules/.bin/tsx');

function runSeed(env: Record<string, string> = {}) {
  return spawnSync(TSX, ['prisma/seed.ts'], { cwd: API_DIR, env: { ...process.env, NODE_ENV: 'test', DEMO_PASSWORD: 'Seed-test-pass-1', ...env }, encoding: 'utf8' });
}

describe('demo seed', () => {
  beforeAll(async () => {
    await resetDatabase();
    const r = runSeed();
    expect(r.status, r.stderr).toBe(0);
  }, 120_000);
  afterAll(() => prisma.$disconnect());

  it('refuses NODE_ENV=production', () => {
    const r = runSeed({ NODE_ENV: 'production' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Refusing/);
  });

  it('is idempotent (second run changes nothing)', async () => {
    const before = await Promise.all([prisma.inventoryItem.count(), prisma.inventoryTransaction.count(), prisma.user.count(), prisma.organization.count()]);
    const r = runSeed();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/already present/);
    expect(await Promise.all([prisma.inventoryItem.count(), prisma.inventoryTransaction.count(), prisma.user.count(), prisma.organization.count()])).toEqual(before);
  }, 120_000);

  it('creates both demo organizations with the expected shape', async () => {
    const dental = await prisma.organization.findUniqueOrThrow({ where: { slug: 'nora-demo-dental' }, include: { sites: true, subscription: true } });
    expect(dental.industry).toBe('DENTAL');
    expect(dental.sites.map((s) => s.name).sort()).toEqual(['Merkez Klinik', 'Şube Klinik']);
    const retail = await prisma.organization.findUniqueOrThrow({ where: { slug: 'demo-retail-store' }, include: { sites: true } });
    expect(retail.industry).toBe('RETAIL');
    expect(retail.sites).toHaveLength(1);
    const items = await prisma.inventoryItem.count();
    expect(items).toBeGreaterThanOrEqual(25);
    const roles = await prisma.membership.findMany({ where: { organizationId: dental.id }, select: { role: true } });
    expect(new Set(roles.map((r) => r.role)).size).toBe(10);
    expect(await prisma.user.count({ where: { isPlatformAdmin: true } })).toBe(1);
    const tracking = await prisma.inventoryItem.groupBy({ by: ['trackingType'], _count: true });
    expect(tracking.map((t) => t.trackingType).sort()).toEqual(['LOT', 'QUANTITY', 'SERIALIZED']);
    const soon = await prisma.inventoryBatch.count({ where: { expiryDate: { lt: new Date(Date.now() + 30 * 86_400_000), gt: new Date() }, quantity: { gt: 0 } } });
    expect(soon).toBeGreaterThanOrEqual(1);
  });

  it('accounting invariants: stock = ledger = batches = live custody parcels; custody only for the pro org', async () => {
    const items = await prisma.inventoryItem.findMany({ include: { batches: true, site: { include: { organization: true } } } });
    const ledger = await prisma.inventoryTransaction.groupBy({ by: ['itemId', 'type'], _sum: { quantityInBaseUnit: true } });
    const net = new Map<string, number>();
    for (const g of ledger) net.set(g.itemId, (net.get(g.itemId) ?? 0) + (g.type === 'in' ? 1 : -1) * (g._sum.quantityInBaseUnit ?? 0));
    const parcels = await prisma.inventoryCustodyRecord.groupBy({ by: ['itemId'], where: { isActive: true }, _sum: { quantity: true } });
    const parcelSum = new Map(parcels.map((p) => [p.itemId, p._sum.quantity ?? 0]));
    for (const it of items) {
      expect(net.get(it.id) ?? 0, `${it.name}: ledger`).toBeCloseTo(it.currentStock, 6);
      if (it.trackingType !== 'QUANTITY') expect(it.batches.reduce((s, b) => s + b.quantity, 0), `${it.name}: batches`).toBeCloseTo(it.currentStock, 6);
      if (it.site.organization.slug === 'nora-demo-dental') expect(parcelSum.get(it.id) ?? 0, `${it.name}: custody`).toBeCloseTo(it.currentStock, 6);
      else {
        expect(parcelSum.has(it.id)).toBe(false);
        expect(it.batches).toHaveLength(0);
      }
    }
    expect(await prisma.inventoryCustodyEvent.count({ where: { type: 'CONSUME' } })).toBeGreaterThanOrEqual(1);
    const approved = await prisma.purchaseInvoice.findMany({ where: { status: 'approved' }, include: { items: true } });
    expect(approved.length).toBeGreaterThanOrEqual(2);
    for (const inv of approved) expect(inv.subtotal + inv.vatAmount).toBeCloseTo(inv.total, 2);
  });

  it('demo accounts can log in; platform admin reaches the admin API', async () => {
    const login = await api().post('/api/v1/auth/login').send({ email: 'owner@demo.norastock.local', password: 'Seed-test-pass-1' });
    expect(login.status).toBe(200);
    const me = await api(login.body.accessToken).get('/api/v1/auth/me');
    expect(me.body.memberships.map((m: { organizationSlug: string }) => m.organizationSlug).sort()).toEqual(['demo-retail-store', 'nora-demo-dental']);
    const admin = await api().post('/api/v1/auth/login').send({ email: 'admin@demo.norastock.local', password: 'Seed-test-pass-1' });
    expect((await api(admin.body.accessToken).get('/api/v1/platform/organizations')).status).toBe(200);
  });
});
