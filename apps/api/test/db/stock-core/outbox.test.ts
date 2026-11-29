import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { createTenantWithRoles } from '../../support/factories.js';
import { sapi, seedItem } from './support.js';
import { linkAllSites } from '../../support/integrationLinks.js';

describe('stock-core: transactional outbox (stock.movement.recorded / stock.low)', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  async function link(organizationId: string, opts: { webhookUrl: string | null; status?: string; clientStatus?: string }) {
    const client = await prisma.integrationClient.create({
      data: { kind: 'NORAMEDI', name: 'NoraMedi test', issuer: `iss-${Math.random().toString(36).slice(2)}`, webhookUrl: opts.webhookUrl, status: opts.clientStatus ?? 'ACTIVE' },
    });
    const tl = await prisma.integrationTenantLink.create({
      data: { integrationId: client.id, externalOrganizationId: `ext-${Math.random().toString(36).slice(2)}`, organizationId, status: opts.status ?? 'ACTIVE' },
    });
    await linkAllSites(client.id, tl.id, organizationId);
    return client;
  }

  it('writes one stock.movement.recorded row per movement iff an ACTIVE integration link with a webhookUrl exists', async () => {
    const { org, site, members } = await createTenantWithRoles(['OWNER']);
    const client = await link(org.id, { webhookUrl: 'https://noramedi.example.test/hooks' });
    const item = await seedItem(org.id, site.id, { currentStock: 10 });
    const res = await sapi(members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'out', quantity: 3, reason: 'usage' });
    expect(res.status).toBe(201);
    const events = await prisma.outboxEvent.findMany({ where: { eventType: 'stock.movement.recorded' } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      organizationId: org.id, siteId: site.id, integrationId: client.id, aggregateType: 'inventory_transaction', aggregateId: res.body.transaction.id,
    });
    expect(events[0]!.payload).toEqual({ movementId: res.body.transaction.id, itemId: item.id, type: 'out', quantity: 3 });
  });

  it('item create with opening stock enqueues the opening movement; every movement type is covered', async () => {
    const { org, site, members } = await createTenantWithRoles(['OWNER']);
    await link(org.id, { webhookUrl: 'https://noramedi.example.test/hooks' });
    const created = await sapi(members.OWNER.token).post('/inventory').query({ siteId: site.id }).send({ name: 'N', category: 'c', unit: 'piece', currentStock: 7 });
    expect(created.status).toBe(201);
    const openingTx = await prisma.inventoryTransaction.findFirstOrThrow({ where: { itemId: created.body.id } });
    await sapi(members.OWNER.token).post(`/inventory/${created.body.id}/transactions`).query({ siteId: site.id }).send({ type: 'in', quantity: 2 });
    await sapi(members.OWNER.token).post(`/inventory/${created.body.id}/transactions`).query({ siteId: site.id }).send({ type: 'adjustment', quantity: 5 });
    const events = await prisma.outboxEvent.findMany({ where: { eventType: 'stock.movement.recorded' }, orderBy: { createdAt: 'asc' } });
    expect(events.map((e) => (e.payload as { type: string }).type)).toEqual(['in', 'in', 'adjustment']);
    expect((events[0]!.payload as { movementId: string }).movementId).toBe(openingTx.id);
    // every ledger row has exactly one event
    const ledger = await prisma.inventoryTransaction.count({ where: { itemId: created.body.id } });
    expect(ledger).toBe(events.length);
  });

  it('no outbox row without a link, with a link lacking webhookUrl, with a suspended link, or with a disabled client', async () => {
    const { org, site, members } = await createTenantWithRoles(['OWNER']);
    const item = await seedItem(org.id, site.id, { currentStock: 50 });
    const move = () => sapi(members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'out', quantity: 1, reason: 'usage' });
    expect((await move()).status).toBe(201);
    expect(await prisma.outboxEvent.count()).toBe(0);
    await link(org.id, { webhookUrl: null });
    await move();
    expect(await prisma.outboxEvent.count()).toBe(0);
    await link(org.id, { webhookUrl: 'https://x.example.test/h', status: 'SUSPENDED' });
    await move();
    expect(await prisma.outboxEvent.count()).toBe(0);
    await link(org.id, { webhookUrl: 'https://y.example.test/h', clientStatus: 'DISABLED' });
    await move();
    expect(await prisma.outboxEvent.count()).toBe(0);
  });

  it('a link of ANOTHER organization never receives this tenant\'s events', async () => {
    const a = await createTenantWithRoles(['OWNER']);
    const b = await createTenantWithRoles(['OWNER']);
    await link(b.org.id, { webhookUrl: 'https://b.example.test/h' });
    const item = await seedItem(a.org.id, a.site.id, { currentStock: 5 });
    await sapi(a.members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: a.site.id }).send({ type: 'out', quantity: 1, reason: 'usage' });
    expect(await prisma.outboxEvent.count()).toBe(0);
  });

  it('a refused or failed movement enqueues nothing (outbox exists iff the change committed)', async () => {
    const { org, site, members } = await createTenantWithRoles(['OWNER', 'VIEWER']);
    await link(org.id, { webhookUrl: 'https://noramedi.example.test/hooks' });
    const item = await seedItem(org.id, site.id, { currentStock: 2 });
    const insufficient = await sapi(members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'out', quantity: 5, reason: 'usage' });
    expect(insufficient.status).toBe(400);
    const denied = await sapi(members.VIEWER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'in', quantity: 1 });
    expect(denied.status).toBe(403);
    expect(await prisma.outboxEvent.count()).toBe(0);
  });

  it('an idempotent replay does not enqueue a second event', async () => {
    const { org, site, members } = await createTenantWithRoles(['OWNER']);
    await link(org.id, { webhookUrl: 'https://noramedi.example.test/hooks' });
    const item = await seedItem(org.id, site.id, { currentStock: 10 });
    const body = { type: 'out', quantity: 2, reason: 'usage', requestId: 'replay-key-001' };
    await sapi(members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send(body);
    const again = await sapi(members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send(body);
    expect(again.body.replayed).toBe(true);
    expect(await prisma.outboxEvent.count({ where: { eventType: 'stock.movement.recorded' } })).toBe(1);
  });

  it('stock.low is enqueued in the same transaction when a movement leaves the item at/below its minimum', async () => {
    const { org, site, members } = await createTenantWithRoles(['OWNER']);
    await link(org.id, { webhookUrl: 'https://noramedi.example.test/hooks' });
    const item = await seedItem(org.id, site.id, { currentStock: 6, minimumStock: 5 });
    await sapi(members.OWNER.token).post(`/inventory/${item.id}/transactions`).query({ siteId: site.id }).send({ type: 'out', quantity: 2, reason: 'usage' });
    const low = await prisma.outboxEvent.findMany({ where: { eventType: 'stock.low' } });
    expect(low).toHaveLength(1);
    expect(low[0]).toMatchObject({ aggregateType: 'inventory_item', aggregateId: item.id });
    expect(low[0]!.payload).toEqual({ itemId: item.id, currentStock: 4, minimumStock: 5 });
    // not low -> no stock.low
    const fine = await seedItem(org.id, site.id, { currentStock: 100, minimumStock: 5 });
    await sapi(members.OWNER.token).post(`/inventory/${fine.id}/transactions`).query({ siteId: site.id }).send({ type: 'out', quantity: 1, reason: 'usage' });
    expect(await prisma.outboxEvent.count({ where: { eventType: 'stock.low' } })).toBe(1);
  });
});
