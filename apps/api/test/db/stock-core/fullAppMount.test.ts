import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { createTenantWithRoles } from '../../support/factories.js';
import { api } from '../../support/http.js';
import { seedItem } from './support.js';

// Smoke over the REAL app (all routers in INVENTORY_ROUTERS_IN_MOUNT_ORDER): the
// single-segment literals of inventory.ts must not be swallowed by a sibling
// router or by its own `/inventory/:id`.
describe('stock-core: real app mount', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  it('literal routes resolve to their handlers and /inventory/:id still resolves ids, under /api/v1', async () => {
    const { org, site, members } = await createTenantWithRoles(['OWNER']);
    const item = await seedItem(org.id, site.id, { currentStock: 2, minimumStock: 5, supplier: 'Acme' });
    const t = members.OWNER.token;
    const q = { siteId: site.id };
    expect((await api(t).get('/api/v1/inventory/alerts').query(q)).body).toHaveProperty('lowStockCount', 1);
    expect((await api(t).get('/api/v1/inventory/supplier-names').query(q)).body).toHaveProperty('suppliers');
    expect(Array.isArray((await api(t).get('/api/v1/inventory/transactions').query(q)).body)).toBe(true);
    expect((await api(t).get(`/api/v1/inventory/${item.id}`).query(q)).body.id).toBe(item.id);
    expect((await api(t).get('/api/v1/inventory-units').query(q)).status).toBe(200);
    const mv = await api(t).post(`/api/v1/inventory/${item.id}/transactions`).query(q).send({ type: 'out', quantity: 1, reason: 'usage' });
    expect(mv.status).toBe(201);
  });
});
