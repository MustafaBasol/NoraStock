/** Custody assignment notifications: targeted, inventory facts only, retry-safe, never blocking the hand-off. */
import { beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase } from '../../support/db.js';
import { api } from './_app.js';
import { makeCustody, makeItem, makeWorld, prisma, withSite, type World } from './_helpers.js';

let w: World;
beforeEach(async () => {
  await resetDatabase();
  w = await makeWorld();
});
const post = (who: string, path: string, body: Record<string, unknown> = {}) => api(w.m[who]!.token).post(path).set(withSite(w)).send(body);

describe('custody assignment notifications', () => {
  it('a transfer and a handover each notify exactly the new holder, with role-aware links and no patient/cost data', async () => {
    const item = await makeItem(w, { name: 'Implant Kit' });
    const a = await makeCustody(w, item.id, {});
    await post('whManager', '/inventory/custody/transfer', { custodyRecordIds: [a.id], toCustodianUserId: w.m.staff!.user.id });
    const toStaff = await prisma.notification.findMany({ where: { userId: w.m.staff!.user.id } });
    expect(toStaff).toHaveLength(1);
    expect(toStaff[0]).toMatchObject({ type: 'inventory_custody_assigned', organizationId: w.org.id, siteId: w.siteId });
    expect(toStaff[0]!.body).toBe('Implant Kit');
    expect((toStaff[0]!.data as { link: string }).link).toBe('/inventory/custody'); // WAREHOUSE_STAFF has no assigned.read

    await post('staff', '/inventory/custody/handover', { custodyRecordIds: [a.id], toPractitionerUserId: w.m.dentist!.user.id });
    const toDentist = await prisma.notification.findMany({ where: { userId: w.m.dentist!.user.id } });
    expect(toDentist).toHaveLength(1);
    expect((toDentist[0]!.data as { link: string }).link).toBe('/inventory/my-custody');
    expect(JSON.stringify(toDentist[0])).not.toMatch(/unitCost|subjectRef|patient/i);
    // nobody else was notified
    expect(await prisma.notification.count()).toBe(2);
  });

  it('a self-assignment is silent', async () => {
    const item = await makeItem(w);
    const rec = await makeCustody(w, item.id, {});
    await post('whManager', '/inventory/custody/transfer', { custodyRecordIds: [rec.id], toCustodianUserId: w.m.whManager!.user.id });
    expect(await prisma.notification.count()).toBe(0);
  });
});
