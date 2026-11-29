import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase, prisma } from '../../support/db.js';
import { createTenantWithRoles } from '../../support/factories.js';
import { api } from './_app.js';

describe('notifications', () => {
  beforeEach(resetDatabase);
  afterAll(() => prisma.$disconnect());

  async function setup() {
    const t = await createTenantWithRoles(['OWNER', 'VIEWER']);
    const mk = (userId: string, title: string, read = false, ageMs = 0) =>
      prisma.notification.create({
        data: { organizationId: t.org.id, userId, type: 'inventory.low_stock', title, readAt: read ? new Date() : null, createdAt: new Date(Date.now() - ageMs) },
      });
    return { ...t, mk };
  }

  it('lists only own notifications with unread filter, count and cursor pagination', async () => {
    const t = await setup();
    const me = t.members.OWNER;
    for (let i = 0; i < 5; i++) await t.mk(me.user.id, `mine ${i}`, i === 0, i * 1000);
    await t.mk(t.members.VIEWER.user.id, 'theirs');
    const all = await api(me.token).get('/api/v1/notifications?limit=3');
    expect(all.body.items).toHaveLength(3);
    expect(all.body.unreadCount).toBe(4);
    expect(all.body.items.every((n: { title: string }) => n.title.startsWith('mine'))).toBe(true);
    const next = await api(me.token).get(`/api/v1/notifications?limit=3&cursor=${all.body.nextCursor}`);
    expect(next.body.items).toHaveLength(2);
    expect(next.body.nextCursor).toBeNull();
    const unread = await api(me.token).get('/api/v1/notifications?unread=true');
    expect(unread.body.items).toHaveLength(4);
  });

  it('mark-read / read-all never touch another user rows; foreign id is 404', async () => {
    const t = await setup();
    const mine = await t.mk(t.members.OWNER.user.id, 'a');
    const theirs = await t.mk(t.members.VIEWER.user.id, 'b');
    expect((await api(t.members.OWNER.token).post(`/api/v1/notifications/${theirs.id}/read`)).status).toBe(404);
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: theirs.id } })).readAt).toBeNull();
    expect((await api(t.members.OWNER.token).post(`/api/v1/notifications/${mine.id}/read`)).status).toBe(204);
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: mine.id } })).readAt).not.toBeNull();
    await t.mk(t.members.OWNER.user.id, 'c');
    const r = await api(t.members.OWNER.token).post('/api/v1/notifications/read-all');
    expect(r.body.updated).toBe(1);
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: theirs.id } })).readAt).toBeNull();
    expect((await api().get('/api/v1/notifications')).status).toBe(401);
  });
});
