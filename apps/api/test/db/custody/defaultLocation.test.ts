/**
 * "At most one default storage location per site" is enforced by a PARTIAL UNIQUE INDEX in NoraMedi
 * (InventoryLocation_one_default_per_clinic). NoraStock's migrations do not carry it yet (change request to the orchestrator:
 *   CREATE UNIQUE INDEX "InventoryLocation_one_default_per_site" ON "InventoryLocation"("siteId") WHERE "isDefault" = true;).
 * This suite is skipped — NOT passed — until that index exists in the database under test, and then proves the swap race handling.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { resetDatabase } from '../../support/db.js';
import { api } from './_app.js';
import { makeWorld, prisma, withSite, type World } from './_helpers.js';

async function hasPartialUniqueDefaultIndex(): Promise<boolean> {
  const rows = await prisma.$queryRaw<Array<{ indexdef: string }>>`SELECT indexdef FROM pg_indexes WHERE tablename = 'InventoryLocation'`;
  return rows.some((r) => /UNIQUE/i.test(r.indexdef) && /isDefault/.test(r.indexdef) && /WHERE/i.test(r.indexdef));
}

describe('default location swap race', () => {
  let w: World;
  beforeEach(async () => {
    await resetDatabase();
    w = await makeWorld();
  });

  it('concurrent swaps to different targets leave exactly one default and never a raw 500', async (ctx) => {
    if (!(await hasPartialUniqueDefaultIndex())) ctx.skip();
    const mk = (n: string) => api(w.m.manager!.token).post('/inventory/locations').set(withSite(w)).send({ name: n });
    const [a, b, c] = [await mk('A'), await mk('B'), await mk('C')];
    const swaps = await Promise.all([a, b, c].map((x) => api(w.m.manager!.token).post(`/inventory/locations/${x.body.id}/default`).set(withSite(w))));
    expect(swaps.every((r) => r.status === 200 || (r.status === 409 && r.body.code === 'LOCATION_DEFAULT_CONFLICT'))).toBe(true);
    expect(await prisma.inventoryLocation.count({ where: { siteId: w.siteId, isDefault: true } })).toBe(1);
  });
});
