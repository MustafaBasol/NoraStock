/**
 * GET /inventory/custody/analytics/custodians and GET /inventory/custody/summary must resolve custodian display names
 * from User.name (NoraStock has no firstName/lastName), scoped to the site's own custody records.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase } from '../../support/db.js';
import { createMember, createSite } from '../../support/factories.js';
import { api } from './_app.js';
import { makeCustody, makeItem, makeWorld, withSite, type World } from './_helpers.js';

let w: World;
beforeEach(async () => {
  await resetDatabase();
  w = await makeWorld();
});

describe('custodian analytics names', () => {
  it('returns each custodian\'s name, ranked by active custody count, and never another site\'s custodian', async () => {
    const item = await makeItem(w);
    const ayse = w.m.dentist!;
    const mehmet = w.m.dentist2!;
    for (let i = 0; i < 2; i++) await makeCustody(w, item.id, { location: 'STAFF', custodianUserId: ayse.user.id });
    await makeCustody(w, item.id, { location: 'STAFF', custodianUserId: mehmet.user.id });

    // Another site of the same org with its own custodian: must not appear.
    const otherSite = await createSite(w.org.id);
    const stranger = await createMember(w.org.id, { role: 'PRACTITIONER', sites: [{ siteId: otherSite.id }], name: 'Stranger' });
    const otherItem = await makeItem({ org: w.org, site: otherSite });
    await makeCustody({ site: otherSite }, otherItem.id, { location: 'STAFF', custodianUserId: stranger.user.id });

    const res = await api(w.m.manager!.token).get('/inventory/custody/analytics/custodians').set(withSite(w));
    expect(res.status).toBe(200);
    expect(res.body.top).toEqual([
      { userId: ayse.user.id, name: 'dentist', count: 2 },
      { userId: mehmet.user.id, name: 'dentist2', count: 1 },
    ]);
    expect(res.body.totalCustodians).toBe(2);
    expect(JSON.stringify(res.body)).not.toContain('Stranger');
  });
});
